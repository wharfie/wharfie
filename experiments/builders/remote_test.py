"""Run the native client and independent exchange processes without a network or Docker."""

import base64
from concurrent.futures import ThreadPoolExecutor
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from artifact.receive import HEADER, LOADER, PROGRAM
from dispatch import decode, encode, pack
from remote import Host
from supervisor import Supervisor
from worker import FIXTURE, MIB, TARGET, sha


HERE = Path(__file__).resolve().parent
CLIENT = HERE / 'client/target/debug/wharfie-builder'
KEY = b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(32)


def example_elf():
    size = 5 * MIB
    offset = HEADER.size + 2 * PROGRAM.size
    header = HEADER.pack(b'\x7fELF\x02\x01\x01', 3, 62, 1, 256, HEADER.size, 0, 0,
                         HEADER.size, PROGRAM.size, 2, 0, 0, 0)
    loader = PROGRAM.pack(3, 0, offset, 0, 0, len(LOADER), len(LOADER), 1)
    text = PROGRAM.pack(1, 5, 0, 0, 0, size, size, 4096)
    return (header + loader + text + LOADER).ljust(size, b'\0')


class Dispatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.server = self.root / 'service'
        self.server.mkdir(mode=0o700)
        self.app = self.root / 'app'
        shutil.copytree(FIXTURE, self.app, ignore=shutil.ignore_patterns('target'))
        (self.app / '.env.private').write_bytes(b'private-marker')
        self.state = self.root / '.wharfie-builder'
        self.state.mkdir(mode=0o700)
        profile = dict(destination='SHA256:' + sha(KEY), image='a' * 64, target=TARGET,
                       max_seconds=300, max_bytes=MIB, micros_per_second=0)
        self.config = dict(placement='host-forge', profile=profile, slots=1, builds=True)
        (self.server / 'config.json').write_bytes(encode(self.config))
        (self.state / 'host-forge.json').write_bytes(encode(profile))
        cfg = dict(user='worker', host='example.invalid', slots=1, builds=True,
                   identity=str(self.root / 'test'), public_key='ssh-ed25519 ' + base64.b64encode(KEY).decode())
        (self.state / 'host-forge.ssh.json').write_bytes(encode(cfg))
        self.service = Supervisor(self.server, initialize=True)
        self.addCleanup(self.service.db.close)
        self.service.tick()
        popen = subprocess.Popen

        def loopback(argv, **kwargs):
            self.assertEqual(argv[-1], 'wharfie-builder-host exchange')
            return popen([sys.executable, '-B', HERE / 'supervisor.py', self.server, 'exchange'], **kwargs)

        self.channel = loopback

    def record(self, name='Job', recipe='check', placement=('--host', 'forge'), dispatch=True):
        subprocess.check_call([CLIENT, recipe, *placement, '--submission', name,
                               *(['--for-dispatch'] if dispatch else [])],
                              cwd=self.app, env={'HOME': str(self.root), 'PATH': ''},
                              stdout=subprocess.DEVNULL)
        return Host(self.state, name)

    def test_dispatch_requires_a_separate_authorization_and_no_placement_fallback(self):
        with self.assertRaisesRegex(ValueError, 'not authorized'):
            self.record(dispatch=False)
        profile = dict(self.config['profile'], destination='111111111111/us-east-1')
        (self.state / 'serverless.json').write_bytes(encode(profile))
        with self.assertRaisesRegex(ValueError, 'no fallback'):
            self.record('other', placement=('--remote',))

    def test_policy_drift_and_revocation_block_before_source(self):
        host = self.record()
        with patch('remote.subprocess.Popen', side_effect=self.channel), patch('remote.pack') as packer:
            host.config['slots'] = 2
            with self.assertRaises(ValueError):
                host.request('submit')
            host.config['slots'] = 1
            self.service.ledger.retire(revoke=True)
            with self.assertRaises(ValueError):
                host.request('submit')
            packer.assert_not_called()
            self.assertEqual(host.request('inspect')['state'], 'unknown')

    def test_lost_reply_and_cancel_before_delayed_admission(self):
        first, second = self.record(), self.record('second')
        data = pack(first.job, first.receipt, first.profile, first.placement)
        self.assertNotIn(b'.env.private', data)
        self.assertNotIn(base64.b64encode(b'private-marker'), data)
        self.service.exchange(io.BytesIO(data + b'\n'), io.BytesIO())  # discard acknowledgement
        delayed = pack(second.job, second.receipt, second.profile, second.placement)
        shutil.rmtree(self.app)
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            new = Host(self.state, 'Job')
            attempt = new.request('inspect')['attempt']
            self.assertEqual(new.request('submit')['attempt'], attempt)
            self.assertEqual(second.request('cancel')['state'], 'cancelled')
            self.assertEqual(new.request('cancel')['releases'], 1)
            self.assertEqual(self.service.admit(delayed)['state'], 'cancelled')
        self.assertEqual(self.service.tick(), [])
        self.assertIsNone(self.service.db.execute('SELECT packet FROM payloads').fetchone())

    def test_only_one_client_can_occupy_the_last_slot(self):
        gate = threading.Barrier(2)

        def send(host):
            svc = Supervisor(self.server)
            try:
                data = pack(host.job, host.receipt, host.profile, host.placement)
                gate.wait(5)
                return svc.admit(data)['state']
            except ValueError as exc:
                return str(exc)
            finally:
                svc.db.close()

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(send, [self.record(), self.record('two')]))
        self.assertCountEqual(results, ['queued', 'placement unavailable'])

    def test_damaged_packet_cannot_reserve_or_execute(self):
        host = self.record()
        packet = decode(pack(host.job, host.receipt, host.profile, host.placement))
        packet['blobs'][next(iter(packet['blobs']))] = 'YQ=='
        with self.assertRaisesRegex(ValueError, 'wrong blob'):
            self.service.admit(encode(packet))
        self.assertEqual(self.service.tick(), [])

    def test_restart_holds_until_exact_removal_and_source_cleanup(self):
        host = self.record()
        row = self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))
        attempt = row['attempt']
        with patch('worker.subprocess.check_output', side_effect=['d' * 64, TimeoutError()]), \
                patch('worker.subprocess.Popen'), patch('worker.consume', return_value='success'), \
                self.assertRaises(TimeoutError):
            self.service.execute(attempt)
        svc = Supervisor(self.server)
        self.addCleanup(svc.db.close)
        self.assertEqual(svc.inspect('Job', host.digest, True)['state'], 'stopping')
        self.assertEqual(svc.ledger.inspect('Job')['releases'], 0)
        with patch('supervisor.subprocess.check_output', return_value='d' * 64) as remove:
            svc.recover()
            svc.recover()
            remove.assert_called_once_with(['docker', 'rm', '-f', 'd' * 64], text=True, timeout=30)
        self.assertEqual(svc.ledger.inspect('Job')['state'], 'cancelled')
        self.assertEqual(svc.ledger.inspect('Job')['releases'], 1)

    def link(self, cancel=False):
        host = self.record(recipe='build')
        row = self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))
        binary = example_elf()
        output = f'/work/target/{TARGET}/release/count-words'
        target = dict(kind=['bin'], name='count-words', crate_types=['bin'], src_path='/source/src/main.rs')
        artifact = dict(reason='compiler-artifact', target=target, executable=output,
                        features=['resident'], fresh=False, filenames=[output])
        events = self.root / 'events'
        with events.open('wb') as stream:
            stream.write(encode(artifact) + b'\n{"reason":"build-finished","success":true}\n')
            stream.write(b'wharfie-executable-v1\n')
            for i in range(0, len(binary), 49152):
                stream.write(base64.b64encode(binary[i:i + 49152]) + b'\n')
        popen = subprocess.Popen

        def docker(command, **_):
            if command[1] == 'create':
                self.assertIn('build', command)
                self.assertIn('release', command)
            elif cancel:
                self.service.inspect('Job', host.digest, True)
            return 'd' * 64

        with patch('worker.subprocess.check_output', side_effect=docker), \
                patch('worker.subprocess.Popen', side_effect=lambda _, **kw: popen(['/bin/cat', events], **kw)):
            self.service.execute(row['attempt'])
        return host, binary

    def test_only_the_current_link_can_be_downloaded(self):
        host, binary = self.link()
        dest = self.root / 'executable'
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            receipt = host.download(dest)
            self.assertEqual(receipt['sha256'], sha(binary))
            self.assertEqual(dest.read_bytes(), binary)
            self.service.db.execute('UPDATE payloads SET expires=?', (time.time() - 1,))
            self.service.tick()
            with self.assertRaisesRegex(ValueError, 'no live executable'):
                host.download(self.root / 'expired')
            self.assertEqual(host.request('inspect')['outcome'], 'success')

    def test_cancel_after_link_beats_publication(self):
        host, _ = self.link(cancel=True)
        row = self.service.inspect('Job', host.digest)
        self.assertEqual(row['state'], 'cancelled')
        self.assertNotIn('artifact', row)
        self.assertEqual(tuple(self.service.db.execute('SELECT packet,artifact FROM payloads').fetchone()),
                         (None, None))


if __name__ == '__main__':
    unittest.main()
