"""Offline host-kit cases. No Docker engine, compiler, sshd or private key."""

import base64
from contextlib import closing, redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from dispatch import encode
from host import bundle, prepare
from host.placement import PROBE, preflight, probe
from hetzner import lease_test
from supervisor import Supervisor
from worker import BUILD, CHECK, DISPATCH, TARGET, sha


KEY = b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(range(32))
PUBLIC = 'ssh-ed25519 ' + base64.b64encode(KEY).decode()
PIN = 'SHA256:' + base64.b64encode(hashlib.sha256(KEY).digest()).decode().rstrip('=')
IMAGE = '1a' * 32
SEED = 'b7' * 32
BASE = 'docker.io/library/buildpack-deps@sha256:' + '4' * 64
MI_CHECK = 'marginal-intelligence/mi-check-v2'
# Synthetic metadata, not a fetchable graph. Preserve comments and line endings.
MI_FILES = {
    'Cargo.toml': (b'[package]\r\nname = "marginal-intelligence"\r\nversion = "0.2.0"\r\n'
                   b'edition = "2024"\r\n[[bin]]\r\nname = "mi"\r\npath = "dispatcher/src/main.rs"\r\n'),
    'Cargo.lock': b'# approved\nversion = 4\n',
}
PROJECT = dict(package='marginal-intelligence', bin='mi',
               manifest=hashlib.sha256(MI_FILES['Cargo.toml']).hexdigest(),
               lock=hashlib.sha256(MI_FILES['Cargo.lock']).hexdigest())


class Installed(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.root = self.home / 'service'
        self.key = self.home / 'host.pub'
        self.key.write_text(PUBLIC + ' comment-not-for-export\n')
        self.kit = self.home / 'installed kit'
        self.tools = self.kit / 'experiments/builders'
        self.app = self.kit / 'test/fixtures/apps/builder-count-words'
        self.register = self.tools / 'host/register.py'
        built = self.home / 'dist'
        self.digest = self.cli(HERE / 'bundle.py', '--output', built).strip().decode()
        built.rename(self.kit)

    def cli(self, script, *args, body=b'', command='', refused=False):
        # No inherited module search paths, executables or current checkout required.
        result = subprocess.run([sys.executable, '-E', '-S', '-B', script, *args],
                                env={'PATH': '', 'HOME': str(self.home), 'SSH_ORIGINAL_COMMAND': command},
                                input=body, capture_output=True, cwd=self.home, timeout=10)
        self.assertEqual(result.returncode, int(refused), result.stderr)
        self.assertNotIn(b'Traceback', result.stderr)
        return result.stdout

    def init(self, *extra, name='forge', root=None, refused=False):
        return self.cli(self.register, 'init', name, '--root', root or self.root,
                        '--host-key', self.key, '--fingerprint', PIN, '--image', IMAGE,
                        '--host', 'forge.example.org', '--port', '2202', '--user', 'builder',
                        *extra, refused=refused)

    def export(self, name='forge', refused=False):
        output = self.home / f'{name}.json'
        self.cli(self.register, 'export', name, '--root', self.root, '--output', output,
                 refused=refused)
        if not refused:
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            return json.loads(output.read_bytes())

    def exchange(self, packet, refused=False):
        lines = self.cli(self.tools / 'supervisor.py', self.root, 'exchange',
                         body=encode(packet) + b'\n', refused=refused).splitlines()
        self.assertEqual(len(lines), 1 if refused else 2)
        if not refused:
            return json.loads(lines[1])

    def test_reproducible_closed_file_set_and_independent_checksums(self):
        other = self.home / 'second'
        old = os.umask(0o077)
        try:
            self.assertEqual(bundle.assemble(other), self.digest)
        finally:
            os.umask(old)
        self.cli(HERE / 'bundle.py', '--output', self.kit, refused=True)
        sums = (self.kit / 'SHA256SUMS').read_bytes()
        self.assertEqual(hashlib.sha256(sums).hexdigest(), self.digest)
        entries = {}
        for line in sums.decode().splitlines():
            checksum, path = line.split('  ')
            entries[path] = checksum
            self.assertEqual(hashlib.sha256((self.kit / path).read_bytes()).hexdigest(), checksum)
            self.assertEqual((self.kit / path).stat().st_mode, (other / path).stat().st_mode)
        self.assertEqual(set(entries), {'README.md', 'LICENSE'} |
                         {f'experiments/builders/{p}' for p in (
                             'artifact/receive.py', 'worker.py', 'supervisor.py', 'benchmark.py',
                             'dispatch.py', 'host/placement.py', 'host/Hostfile', 'host/bundle.py',
                             'host/prepare.py', 'host/register.py', 'host/timing.py', 'host/wharfie-builder.service')} |
                         {f'test/fixtures/apps/builder-count-words/{p}' for p in (
                             'Cargo.lock', 'Cargo.toml', 'src/main.rs', 'src/app.json', '.gitignore')})
        verify = (self.tools / 'host/bundle.py', '--verify', self.kit)
        self.assertEqual(self.cli(*verify).strip().decode(), self.digest)
        self.cli(self.tools / 'host/prepare.py', 'build', '--help')
        (self.kit / 'extra').touch()
        self.cli(*verify, refused=True)
        (self.kit / 'extra').unlink()
        (self.kit / 'README.md').write_text('changed')
        self.cli(*verify, refused=True)
        (self.kit / 'README.md').unlink()
        (self.kit / 'README.md').symlink_to(other / 'README.md')
        self.cli(*verify, refused=True)

    def test_private_one_time_registration_matches_forced_probe(self):
        self.init('--seed', SEED, '--slots', '3', '--max-seconds', '321',
                  '--max-bytes', '90000', '--micros-per-second', '42')
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o700)
        for path in ('jobs.sqlite', 'config.json', 'endpoint.json'):
            self.assertEqual((self.root / path).stat().st_mode & 0o777, 0o600)
        self.init(refused=True)
        self.export('other', refused=True)
        profile = dict(destination=PIN, target=TARGET, max_seconds=321, max_bytes=90000,
                       image=IMAGE, micros_per_second=42)
        expected = dict(schemaVersion=1, host='forge.example.org', user='builder', port=2202,
                        public_key=PUBLIC, profile=profile, placement='host-forge', slots=3,
                        builds=False, seed=SEED)
        self.assertEqual(self.export(), expected)
        self.export(refused=True)
        answer = json.loads(self.cli(self.tools / 'supervisor.py', self.root, 'exchange', command=PROBE))
        self.assertEqual(answer['state'], 'offline')
        self.assertEqual(answer['recipes'], [CHECK])
        preflight('forge', dict(expected, recipe=CHECK), hashlib.sha256(KEY).digest(), answer, control=True)
        self.assertEqual((answer['slots'], answer['seed']), (3, SEED))
        self.assertEqual(bundle.verify(self.kit), self.digest)

    def test_registered_pair_in_installed_kit_export_probe_and_exchange(self):
        directory = self.home / 'approved pair'
        directory.mkdir()
        for name, data in MI_FILES.items():
            (directory / name).write_bytes(data)
        cutoff = int(time.time()) + 7200
        self.init('--marginal', directory, '--admit-until', '1', refused=True)
        init = json.loads(self.init('--marginal', directory, '--slots', '1', '--seed', SEED,
                                    '--admit-until', str(cutoff)))
        profile = dict(destination=PIN, target=TARGET, image=IMAGE, max_bytes=2**20,
                       max_seconds=900, micros_per_second=0)
        config = dict(placement='host-forge', slots=1, builds=False, profile=profile,
                      seed=SEED, project=PROJECT)
        self.assertEqual(json.loads((self.root / 'config.json').read_bytes()), config)
        (directory / 'Cargo.lock').unlink()  # export and exchange use only the ledger-bound policy
        exported = self.export()
        self.assertEqual(exported, dict(schemaVersion=2, host='forge.example.org', port=2202,
                                        user='builder', public_key=PUBLIC, **config))
        greeting = dict(protocol=2, recipe=MI_CHECK, recipes=[MI_CHECK], project=PROJECT, state='offline',
                        architecture='x86_64', system='Linux', target=TARGET, image=IMAGE,
                        isolation='private-no-network-v1', rust='1.100.1', cargo='1.100.1', gcc='13.3.0',
                        glibc='2.39', slots=1, placement='host-forge', profile=profile, seed=SEED)
        self.assertEqual(init, greeting)
        supervisor = self.tools / 'supervisor.py'

        def source_free(argv, **kwargs):
            self.assertEqual(argv[-1], PROBE)
            self.assertEqual(argv[argv.index('-p') + 1], '2202')
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            data = self.cli(supervisor, self.root, 'exchange', command=PROBE)
            return subprocess.CompletedProcess(argv, 0, data)

        pin, observed = probe(exported['host'], exported['user'], self.home / 'identity', PUBLIC,
                              call=source_free, port=exported['port'])
        self.assertEqual(observed, greeting)
        self.assertFalse(preflight('forge', exported, pin, observed, control=True)['sourceTransferred'])
        with self.assertRaises(ValueError):
            preflight('forge', exported, pin, observed)
        for change in (dict(project=None), dict(project=dict(PROJECT, lock='0' * 64)),
                       dict(slots=True), dict(seed=None), dict(protocol=1), dict(recipes=[MI_CHECK, CHECK]),
                       dict(profile=dict(profile, micros_per_second=False)), dict(extra=None)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                preflight('forge', exported, pin, observed | change, control=True)
        service = Supervisor(self.root)
        with closing(service.db):
            self.assertEqual(service.admit_until, cutoff)
            service.tick()
            preflight('forge', exported, pin, service.status())
        source = MI_FILES | {'dispatcher/src/main.rs': b'fn main() {}',
                             'dispatcher/crew.example.json': b'{}', 'dispatcher/src/sub/mod.rs': b''}
        files = {p: dict(sha256=sha(data), mode=420, size=len(data)) for p, data in sorted(source.items())}
        manifest = dict(files=files, excluded=[sha(b'[]')], bytes=sum(map(len, source.values())))
        plan = dict(policy='operator-dispatch/registered-source-v2', recipe=MI_CHECK, project=PROJECT,
                    placement='host-forge', profile=profile, seed=SEED, manifest=manifest,
                    expires=int(time.time()) + 600)
        request = encode(plan)
        receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission='Edit', digest=sha(request),
                       state='recorded', placement='host-forge')
        packet = dict(request=request.decode(), receipt=receipt,
                      blobs={sha(b): base64.b64encode(b).decode() for b in source.values()})
        timing = self.root / 'timing'
        self.assertFalse(timing.exists())
        timing.mkdir(mode=0o700)
        admitted = self.exchange(packet)
        self.assertEqual(admitted['state'], 'queued')
        evidence = timing / (admitted['attempt'] + '-admit.json')
        original = evidence.read_bytes()
        sample = json.loads(original)
        self.assertEqual(sample['requestDigest'], receipt['digest'])
        self.assertEqual(sample['sourceDigest'], sha(encode(manifest)))
        self.assertEqual(list(sample['pointsUs']), ['admit', 'validated', 'reserved', 'admitted'])
        self.assertEqual(evidence.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(b'Cargo.toml', original)
        self.assertEqual(self.exchange(packet), admitted)
        self.assertEqual(evidence.read_bytes(), original)
        refused = dict(packet, receipt=dict(receipt, submission='Other'))
        busy = self.exchange(refused)
        self.assertEqual(busy['state'], 'busy')
        control = dict(op='cancel', attempt=None, digest=receipt['digest'])
        self.assertEqual(self.exchange(dict(control, submission='Edit'))['state'], 'cancelled')
        self.assertEqual(self.exchange(refused), busy)
        self.assertEqual(self.exchange(dict(control, submission='Other')), dict(busy, diagnostics=[]))
        self.assertEqual(list(timing.iterdir()), [evidence])
        self.assertEqual(bundle.verify(self.kit), self.digest)

    def test_marginal_requires_two_bounded_regular_files_before_init(self):
        directory = self.home / 'metadata'
        directory.mkdir()
        (directory / 'Cargo.toml').write_bytes(MI_FILES['Cargo.toml'])
        lock = directory / 'Cargo.lock'
        self.init('--marginal', directory, refused=True)
        for install in (lambda: lock.symlink_to(self.key), lambda: os.link(self.key, lock),
                        lambda: os.mkfifo(lock), lambda: lock.write_bytes(b''),
                        lambda: lock.write_bytes(b'x' * (4 * 1024 * 1024 + 1))):
            install()
            self.init('--marginal', directory, refused=True)
            self.assertFalse(self.root.exists())
            lock.unlink()
        lock.write_bytes(MI_FILES['Cargo.lock'] + b'# another reviewed pair\n')
        changed = json.loads(self.init('--marginal', directory))
        self.assertEqual(changed['project'], dict(PROJECT, lock=sha(lock.read_bytes())))
        self.assertIsNone(changed['seed'])
        self.assertNotIn('seed', self.export())

    def test_registered_inspection_releases_snapshot_and_wakes_on_new_evidence(self):
        for name, data in MI_FILES.items():
            (self.home / name).write_bytes(data)
        self.init('--marginal', self.home)
        service, writer = Supervisor(self.root), Supervisor(self.root)
        with closing(service.db), closing(writer.db):
            digest = 'a' * 64
            key = 'Edit'
            receipt = dict(submission=key, digest=digest, placement=service.placement)
            row = writer.ledger.reserve(receipt, int(time.time()) + 600)
            attempt = row['attempt']
            self.assertTrue(writer.ledger.claim(key, attempt))
            with patch('supervisor.INSPECT_WAIT', 0):
                self.assertEqual(service.wait_inspect(key, digest)['state'], 'claimed')

            def change(_):
                self.assertFalse(service.db.in_transaction)
                writer.db.execute('INSERT INTO diagnostics VALUES(?,?)', (attempt, b'{}'))

            with patch('supervisor.time.sleep', side_effect=change) as sleep:
                self.assertEqual(service.wait_inspect(key, digest)['diagnostics'], [{}])
                sleep.assert_called_once()
                writer.db.execute('DELETE FROM diagnostics')
                sleep.side_effect = lambda _: writer.inspect(key, digest, cancel=True)
                held = service.wait_inspect(key, digest)
                self.assertEqual((held['state'], held['releases']), ('stopping', 0))
                self.assertEqual(sleep.call_count, 2)
                writer.ledger.settle(key, attempt, 'worker-error', stopped=True)
                self.assertEqual(service.wait_inspect(key, digest)['state'], 'cancelled')
                self.assertEqual(service.wait_inspect('missing', digest)['state'], 'unknown')
                self.assertEqual(sleep.call_count, 2)

    def test_registered_drain_keeps_receipt_horizon_after_payload_pruning(self):
        directory = self.home / 'metadata'
        directory.mkdir()
        for name, data in MI_FILES.items():
            (directory / name).write_bytes(data)
        self.init('--marginal', directory)
        service = Supervisor(self.root)
        with closing(service.db):
            deadline = int(time.time()) + 600
            receipt = dict(submission='Edit', digest='b' * 64, placement=service.placement)
            attempt = service.ledger.reserve(receipt, deadline)['attempt']
            self.assertTrue(service.ledger.claim('Edit', attempt))
            service.ledger.settle('Edit', attempt, 'compile-error', stopped=True)
            service.ledger.retire()
        # Only the terminal metadata survived. It is too early to delete.
        ready = json.loads(self.cli(self.register, 'drained', '--root', self.root))
        self.assertEqual(ready['last_receipt_expiry'], deadline + 86400)

    def test_revocation_stays_revoked_and_requires_physical_settlement_and_retention(self):
        for name, data in MI_FILES.items():
            (self.home / name).write_bytes(data)
        self.init('--marginal', self.home)
        service = Supervisor(self.root)
        drain = (self.register, 'drained', '--root', self.root)
        with closing(service.db):
            deadline = int(time.time()) + 600
            for key in ('done', 'live'):
                row = service.ledger.reserve(dict(submission=key, digest=sha(key.encode()),
                                                  placement=service.placement), deadline)
                self.assertTrue(service.ledger.claim(key, row['attempt']))
            done = service.ledger.inspect('done')['attempt']
            service.ledger.settle('done', done, 'success', stopped=True)
            service.db.execute('INSERT INTO payloads(attempt,receipt,expires) VALUES(?,?,?)',
                               (done, b'receipt', deadline + 86400))
            service.ledger.retire(revoke=True)
            service.ledger.retire()
            self.assertIsNone(service.db.execute('SELECT receipt FROM payloads').fetchone()[0])
            self.cli(*drain, refused=True)
            service.ledger.settle('live', row['attempt'], 'worker-error', stopped=True)
            left = self.root / 'source-left'
            left.mkdir()
            self.cli(*drain, refused=True)
            left.rmdir()
            for _ in range(2):
                service.ledger.retire()
                self.assertEqual(json.loads(self.cli(*drain)), dict(
                    placement=service.placement, state='revoked', outstanding=0,
                    last_receipt_expiry=deadline + 86400))
                self.assertEqual(service.ledger.inspect('live')['state'], 'cancelled')

    def test_wrong_key_endpoint_limits_and_unapproved_cargo_never_initialize(self):
        for flag, bad in [('--fingerprint', 'SHA256:' + sha(KEY)), ('--fingerprint', PIN + '='),
                          ('--host', '127.0.0.999'), ('--host', 'host..example'), ('--port', '65536'),
                          ('--user', '-agent'), ('--user', 'root'), ('--slots', '33'), ('--max-bytes', '16777217'),
                          ('--max-seconds', '901'), ('--micros-per-second', '-1'),
                          ('--seed', 'F' * 64), ('--image', 'latest')]:
            with self.subTest(flag=flag):
                self.init(f'{flag}={bad}', refused=True)
                self.assertFalse(self.root.exists())
        self.init(name='Forge', refused=True)
        for bad in [PUBLIC + '\n' + PUBLIC, 'ssh-rsa AAAA', 'ssh-ed25519 ' + 'A' * 68]:
            self.key.write_text(bad)
            self.init(refused=True)
        self.key.write_text(PUBLIC)
        lock = self.app / 'Cargo.lock'
        lock.write_bytes(lock.read_bytes() + b'\n')
        self.init(refused=True)
        self.assertFalse(self.root.exists())

    def test_refuse_export_if_ledger_policy_or_saved_endpoint_drifts(self):
        self.init()
        endpoint = self.root / 'endpoint.json'
        original = endpoint.read_bytes()
        endpoint.write_bytes(encode(dict(json.loads(original), identity='/laptop')))
        self.export(refused=True)
        endpoint.write_bytes(original)
        config = self.root / 'config.json'
        config.write_bytes(encode(dict(json.loads(config.read_bytes()), slots=1)))
        self.export(refused=True)
        self.assertFalse((self.home / 'forge.json').exists())

    def packet(self, key, recipe=CHECK, extra=b''):
        source = {p: (self.app / p).read_bytes()
                  for p in ('Cargo.lock', 'Cargo.toml', 'src/app.json', 'src/main.rs')}
        source['Cargo.lock'] += extra
        files = {p: dict(size=len(data), sha256=sha(data), mode=420) for p, data in source.items()}
        manifest = dict(files=files, excluded=[sha(b'[]')], bytes=sum(map(len, source.values())))
        request = encode(dict(policy=DISPATCH, recipe=recipe, placement='host-forge',
                              profile=self.profile, manifest=manifest, expires=int(time.time()) + 600))
        receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission=key,
                       digest=sha(request), state='recorded', placement='host-forge')
        return dict(receipt=receipt, request=request.decode(),
                    blobs={sha(b): base64.b64encode(b).decode() for b in source.values()})

    def test_rotate_only_after_settlement_and_keep_original_control(self):
        self.init('--host', '192.0.2.1')
        exported = self.export()
        self.assertNotIn('seed', exported)
        self.profile = exported['profile']
        old = Supervisor(self.root)
        self.addCleanup(old.db.close)
        new = self.home / 'next'

        def successor(refused, name='next'):
            self.init('--after', self.root, '--image', '3' * 64, name=name, root=new, refused=refused)
            self.assertEqual(new.exists(), not refused)

        successor(True)
        old.tick()  # Simulated heartbeat; only exchanges run. No launcher.
        self.exchange(self.packet('link', BUILD), refused=True)
        self.exchange(self.packet('changed', extra=b'\n'), refused=True)
        finished = self.exchange(self.packet('done'))
        self.assertTrue(old.ledger.claim('done', finished['attempt']))
        # Model a live receipt already published on the original host.
        expiry = finished['deadline'] + 86400
        receipt = dict(kind='wharfie.builder.check.v1', attempt=finished['attempt'])

        def publish(db, row):
            db.execute('UPDATE payloads SET receipt=?,expires=? WHERE attempt=?',
                       (encode(receipt), expiry, row['attempt']))

        old.ledger.settle('done', finished['attempt'], 'success', stopped=True, publish=publish)
        live = self.exchange(self.packet('live'))
        queued = self.exchange(self.packet('queued'))
        self.assertTrue(old.ledger.claim('live', live['attempt']))
        self.cli(self.tools / 'supervisor.py', self.root, 'drain')
        self.assertEqual(old.ledger.inspect('queued')['state'], 'cancelled')
        successor(True)
        control = dict(submission='live', digest=live['digest'])
        self.assertEqual(self.exchange(dict(control, op='cancel'))['state'], 'stopping')
        successor(True)
        old.ledger.settle('live', live['attempt'], 'worker-error', stopped=True)
        staged = self.root / ('source-' + live['attempt'] + '-left')
        staged.mkdir()
        successor(True)
        staged.rmdir()
        successor(True, 'forge')
        ready = json.loads(self.cli(self.register, 'drained', '--root', self.root))
        self.assertEqual(ready['last_receipt_expiry'], expiry)
        ledger = self.root / 'jobs.sqlite'
        before = ledger.read_bytes()
        successor(False)
        self.assertEqual(ledger.read_bytes(), before)
        self.assertEqual(old.status()['state'], 'draining')
        self.assertEqual(old.profile['image'], IMAGE)
        self.assertEqual(old.ledger.inspect('queued')['attempt'], queued['attempt'])
        done = self.exchange(dict(op='inspect', submission='done', digest=finished['digest']))
        self.assertEqual(done['check'], receipt)
        row = self.exchange(dict(control, op='inspect'))
        self.assertEqual((row['attempt'], row['state'], row['releases']), (live['attempt'], 'cancelled', 1))
        # The original v1 check service still has a retention horizon
        # after revocation erases the receipt and tick removes its payload.
        for operation in ('revoke', 'drain'):
            self.cli(self.tools / 'supervisor.py', self.root, operation)
            old.tick()
            self.assertNotIn('check', self.exchange(dict(op='inspect', submission='done',
                                                         digest=finished['digest'])))
            self.assertEqual(json.loads(self.cli(self.register, 'drained', '--root', self.root)),
                             dict(placement='host-forge', state='revoked', outstanding=0,
                                  last_receipt_expiry=expiry))
        other = Supervisor(new)
        with closing(other.db):
            self.assertEqual(other.placement, 'host-next')
            self.assertIsNone(other.ledger.inspect('live'))


class Images(unittest.TestCase):
    def test_marginal_build_and_qualify_use_the_same_metadata_and_synthetic_source(self):
        container = 'c' * 64
        popen = subprocess.Popen
        created = []
        builds = []
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            for name, data in MI_FILES.items():
                (directory / name).write_bytes(data)
            (directory / 'dispatcher').mkdir()
            (directory / 'dispatcher/crew.example.json').write_bytes(b'private')
            (directory / 'build.rs').write_bytes(b'not part of the approved inputs')

            def run(argv, **kwargs):
                if argv[1] == 'build':
                    builds.append(argv)
                    self.assertIn('MARGINAL=1', argv)
                    self.assertEqual(argv[argv.index('--target') + 1], 'seeded')
                    context = Path(argv[-1])
                    self.assertEqual({p.name: p.read_bytes() for p in context.iterdir()},
                                     MI_FILES | {'Dockerfile': (HERE / 'Hostfile').read_bytes()})
                    recipe = (context / 'Dockerfile').read_text().replace('\\\n', '')
                    self.assertIn('>dispatcher/src/main.rs', recipe)
                    self.assertIn('cargo check --frozen --package marginal-intelligence --bin mi', recipe)
                    self.assertIn('cargo clean --frozen --package marginal-intelligence', recipe)
                    Path(argv[argv.index('--iidfile') + 1]).write_text('sha256:' + IMAGE)
                    (directory / 'Cargo.lock').write_bytes(b'drift after context creation')
                else:
                    self.assertEqual(argv[:2], ['docker', 'run'])
                    self.assertIn('--network=none', argv)
                    self.assertIn('sha256:' + IMAGE, argv)
                    self.assertIn(PROJECT['manifest'] + '  /source/Cargo.toml', argv[-1])
                    self.assertIn(PROJECT['lock'] + '  /source/Cargo.lock', argv[-1])
                return subprocess.CompletedProcess(argv, 0)

            def docker(argv, **kwargs):
                if argv[1] == 'run':
                    self.assertIn('--network=none', argv)
                    self.assertEqual(argv[-1], '/dependencies.tar')
                    return SEED + '  /dependencies.tar\n'
                if argv[1] == 'create':
                    created.append('tar -xf /dependencies.tar' in ' '.join(argv))
                    self.assertIn('--network=none', argv)
                    self.assertNotIn('--features', argv)
                    self.assertNotIn('--no-default-features', argv)
                    self.assertEqual(argv[argv.index('--bin') + 1], 'mi')
                    mount = argv[argv.index('--mount') + 1]
                    source = Path(mount.split('src=')[1].split(',')[0])
                    self.assertEqual({p.relative_to(source).as_posix(): p.read_bytes()
                                      for p in source.rglob('*') if p.is_file()},
                                     MI_FILES | {'dispatcher/crew.example.json': b'{}',
                                                 'dispatcher/src/main.rs': b'fn main() {}\n'})
                else:
                    self.assertEqual(argv, ['docker', 'rm', '-f', container])
                return container

            def start(argv, **kwargs):
                self.assertEqual(argv, ['docker', 'start', '-a', container])
                events = [dict(reason='compiler-artifact', fresh=False, features=[],
                               package_id='path+file:///source#marginal-intelligence@0.2.0',
                               manifest_path='/source/Cargo.toml',
                               profile=dict(opt_level='0', test=False, debug_assertions=True),
                               filenames=[f'/work/target/{TARGET}/debug/deps/libmi-123.rmeta'],
                               target=dict(kind=['bin'], crate_types=['bin'], name='mi', edition='2024',
                                           src_path='/source/dispatcher/src/main.rs')),
                          dict(reason='build-finished', success=True)]
                if reuse:
                    events.insert(0, dict(reason='compiler-artifact', fresh=True,
                                          package_id='git+https://github.com/wharfie/wharfie.git?rev='
                                                     'f1c396428850b2c00190f431dba2e8acb0d7d942#wharfie-app@0.1.0',
                                          target=dict(kind=['lib'], name='wharfie_app')))
                script = 'print(' + repr('\n'.join(map(json.dumps, events))) + ')'
                return popen([sys.executable, '-B', '-c', script], **kwargs)

            def cli(*args):
                out = io.StringIO()
                with patch.object(sys, 'argv', ['prepare.py', *args, '--marginal', str(directory)]), \
                        patch.dict(os.environ), redirect_stdout(out):
                    prepare.main()
                return json.loads(out.getvalue())

            self.addCleanup(os.umask, os.umask(0o077))
            with patch('platform.system', return_value='Linux'), patch('platform.machine', return_value='x86_64'), \
                    patch('os.getuid', return_value=1001), patch('subprocess.run', side_effect=run), \
                    patch('subprocess.check_output', side_effect=docker), patch('subprocess.Popen', side_effect=start):
                reuse = True
                self.assertEqual(cli('build', '--kit-pins', '--seeded'), dict(image=IMAGE, seed=SEED, project=PROJECT))
                (directory / 'Cargo.lock').write_bytes(MI_FILES['Cargo.lock'])
                reuse = False
                self.assertEqual(cli('qualify', '--image', IMAGE), dict(image=IMAGE, project=PROJECT))
                with self.assertRaisesRegex(ValueError, 'seeded offline check failed'):
                    cli('qualify', '--image', IMAGE, '--seed', SEED)
                self.assertEqual(len(builds), 1)
                self.assertEqual(created, [False, True, False, False, True])

    def test_only_approved_metadata_and_recipe_sent_to_docker(self):
        def build(argv, **kwargs):
            self.assertEqual(argv[:2], ['docker', 'build'])
            self.assertIn('BASE=' + BASE, argv)
            self.assertIn('RUST_SHA256=' + IMAGE, argv)
            self.assertIn('CMAKE_SHA256=' + SEED, argv)
            self.assertEqual(argv[argv.index('--target') + 1], 'seeded')
            context = Path(argv[-1])
            self.assertEqual({p.name for p in context.iterdir()}, {'Dockerfile', 'Cargo.lock', 'Cargo.toml'})
            bundle.approved(context)
            recipe = (context / 'Dockerfile').read_text().replace('\\\n', '')
            network = [line for line in recipe.splitlines()
                       if line.startswith('RUN ') and not line.startswith('RUN --network=none ')]
            self.assertEqual(len(network), 2)
            self.assertEqual(network[0].count('sha256sum -c -'), 2)
            self.assertIn('cargo fetch --locked --target ' + TARGET, network[1])
            self.assertNotIn('cargo check', ''.join(network))
            self.assertIn('fn main() {}', recipe)
            self.assertIn('cargo check --frozen', recipe)
            Path(argv[argv.index('--iidfile') + 1]).write_text('sha256:' + IMAGE)

        with tempfile.TemporaryDirectory() as tmp, patch.object(prepare, 'FIXTURE', Path(tmp).resolve()), \
                patch('subprocess.run', side_effect=build), patch('subprocess.check_output') as checksum:
            for name, data in bundle.approved(bundle.ROOT / bundle.STARTER).items():
                (prepare.FIXTURE / name).write_bytes(data)
            (prepare.FIXTURE / 'private').touch()
            checksum.return_value = SEED + '  /dependencies.tar\n'
            self.assertEqual(prepare.build(BASE, IMAGE, SEED, True), (IMAGE, SEED))
            self.assertIn('--network=none', checksum.call_args.args[0])
            self.assertIn('sha256:' + IMAGE, checksum.call_args.args[0])

    def test_no_fetch_on_floating_pins_or_graph_changes(self):
        with patch('subprocess.run') as docker:
            for pins in [('buildpack-deps:noble', IMAGE, SEED), (BASE.replace('.', '-'), IMAGE, SEED),
                         (BASE, '', SEED), (BASE, IMAGE, 'TAG')]:
                with self.assertRaises(ValueError):
                    prepare.build(*pins, False)
            with tempfile.TemporaryDirectory() as tmp, patch.object(prepare, 'FIXTURE', Path(tmp).resolve()):
                files = bundle.approved(bundle.ROOT / bundle.STARTER)
                for altered in files:
                    for name, data in files.items():
                        (prepare.FIXTURE / name).write_bytes(data + (b'\n' if name == altered else b''))
                    with self.assertRaisesRegex(ValueError, 'unapproved'):
                        prepare.build(BASE, IMAGE, SEED, False)
            docker.assert_not_called()

    def test_qualification_runs_isolated_cold_and_requires_observed_seed_reuse(self):
        created = []
        container = '5' * 64

        def docker(argv, **kwargs):
            if argv[1] == 'create':
                created.append(argv)
                for expected in ('--network=none', '--pull=never', '--read-only', 'sha256:' + IMAGE,
                                 'check', '--frozen', '--jobs', TARGET):
                    self.assertIn(expected, argv)
                mount = argv[argv.index('--mount') + 1]
                source = Path(mount.split('src=')[1].split(',')[0])
                self.assertEqual((source / 'src/main.rs').read_bytes(), b'fn main() {}\n')
                self.assertEqual((source / 'src/app.json').read_bytes(), b'{}')
            else:
                self.assertEqual(argv, ['docker', 'rm', '-f', container])
            return container

        popen = subprocess.Popen

        def start(argv, **kwargs):
            self.assertEqual(argv, ['docker', 'start', '-a', container])
            events = [dict(reason='compiler-artifact', fresh=False, features=['resident'],
                           filenames=[f'/work/target/{TARGET}/debug/deps/count_words.rmeta'],
                           target=dict(kind=['bin'], crate_types=['bin'], name='count-words',
                                       src_path='/source/src/main.rs')),
                      dict(reason='build-finished', success=True)]
            if reuse:
                events.insert(0, dict(reason='compiler-artifact', fresh=True,
                                      target=dict(kind=['lib'], name='wharfie_app')))
            return popen([sys.executable, '-B', '-c', 'print(' + repr('\n'.join(map(json.dumps, events))) + ')'],
                         **kwargs)

        with patch('subprocess.run') as toolchain, patch('subprocess.check_output', side_effect=docker), \
                patch('subprocess.Popen', side_effect=start), patch('os.getuid', return_value=1001):
            toolchain.return_value.returncode = 0
            reuse = False
            self.assertEqual(prepare.check(IMAGE, None), dict(image=IMAGE))
            self.assertEqual(len(created), 1)
            with self.assertRaisesRegex(ValueError, 'seeded offline check failed'):
                prepare.check(IMAGE, SEED)
            reuse = True
            self.assertEqual(prepare.check(IMAGE, SEED), dict(image=IMAGE, seed=SEED))
            self.assertEqual(['tar -xf /dependencies.tar' in ' '.join(argv) for argv in created],
                             [False, False, True, False, True])
            self.assertIn(SEED, ' '.join(toolchain.call_args.args[0]))
            toolchain.return_value.returncode = 66
            with self.assertRaisesRegex(ValueError, 'unavailable-input'):
                prepare.check(IMAGE, SEED)
            self.assertEqual(len(created), 5)


def load_tests(loader, tests, pattern):
    tests.addTests(loader.loadTestsFromModule(lease_test))
    return tests


if __name__ == '__main__':
    unittest.main()
