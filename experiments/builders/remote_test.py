"""Run the native client and independent exchange processes without a network or Docker."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
import fcntl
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
from unittest.mock import Mock, patch

from artifact.receive import HEADER, LOADER, PROGRAM, receive
from dispatch import BUILD, check_receipt, decode, encode, identity, job_path, pack, recording
from host.placement import preflight, probe
from remote import Host
from ssh_proof import register
from supervisor import Supervisor
from worker import CHECK, DISPATCH, FIXTURE, MIB, TARGET, sha, snapshot


HERE = Path(__file__).resolve().parent
CLIENT = HERE / 'client/target/debug/wharfie-builder'
KEY = b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + bytes(32)


def example_elf(size=5 * MIB):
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
        self.service.db.execute("UPDATE service SET engine='original'")
        self.service.engine = Mock(return_value='original')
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

    def client(self, *args):
        return subprocess.run([CLIENT, *args], cwd=self.app, env={'HOME': str(self.root), 'PATH': ''},
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def recorded(self, *args):
        result = self.client(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return decode(result.stdout)

    def placements(self):
        profile = dict(self.config['profile'], destination='111111111111/us-east-1')
        (self.state / 'serverless.json').write_bytes(encode(profile))
        return ('--host', 'forge'), ('--remote',)

    def add(self, name, data=b''):
        path = self.app / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def assert_dispatch_refused(self, placements, reason):
        before = sorted(self.state.iterdir())
        for placement in placements:
            for recipe in ('check', 'build'):
                for args in (('plan', recipe), (recipe, '--submission', 'refused')):
                    with self.subTest(args=args, placement=placement):
                        result = self.client(*args, *placement, '--for-dispatch')
                        self.assertEqual((result.returncode, result.stdout), (1, b''))
                        self.assertIn(reason, result.stderr)
                        self.assertEqual(sorted(self.state.iterdir()), before)

    def test_source_the_worker_refuses_never_becomes_a_dispatch_plan_or_job(self):
        placements = self.placements()
        for i, name in enumerate(['src/words.generated.rs', 'src/gen.v1/words.rs',
                                  'src/a/gen.v1/b/words.rs', 'src/part.rs/mod.rs',
                                  'src/two words.rs', 'src/a/b+c.rs']):
            with self.subTest(name=name):
                self.add(name)
                # An ordinary recording still accepts the name. Its real bytes
                # show that the worker's own rule refuses the same path.
                key = f'local-{i}'
                receipt = self.recorded('check', '--host', 'forge', '--submission', key)
                job = self.state / ('job-' + key)
                self.assertIn(name, decode((job / 'request').read_bytes())['manifest']['files'])
                with self.assertRaisesRegex(ValueError, 'unsupported source path'):
                    snapshot(job, receipt, self.config['profile'], 'host-forge')
                self.assert_dispatch_refused(placements, b'unsupported source path')
                top = self.app / 'src' / Path(name).parts[1]
                shutil.rmtree(top) if top.is_dir() else top.unlink()

    def test_dispatch_and_worker_share_the_same_path_limits(self):
        placements = self.placements()
        wide = 'src/' + 'd' * 255 + '/'
        longest = wide + 'e' * 251 + '/' + 'f' * 252 + '.rs'  # containing directory: 511
        deepest = 'src/' + 'n/' * 30 + 'x.rs'  # 31 slashes
        names = {'src/words_generated.rs', 'src/a-b/_/9.rs', longest, deepest}
        for name in names:
            self.add(name)
        for i, placement in enumerate(placements):
            for recipe in ('check', 'build'):
                with self.subTest(placement=placement, recipe=recipe):
                    key = f'{recipe}-{i}'
                    plan = self.recorded('plan', recipe, *placement, '--for-dispatch')
                    self.recorded(recipe, *placement, '--for-dispatch', '--plan', plan['digest'],
                                  '--submission', key)
                    job, receipt, plan = recording(self.state, key)
                    self.assertLessEqual(names, plan['manifest']['files'].keys())
                    pack(job, receipt, plan['profile'], plan['placement'])  # the worker accepts it
        host = Host(self.state, 'build-0')
        packet = decode(pack(host.job, host.receipt, host.profile, host.placement))
        for old, new in [(longest, wide + 'e' * 252 + '/x.rs'),
                         (deepest, 'src/' + 'n/' * 31 + 'x.rs')]:
            with self.subTest(new=new):
                # One past the limit fails at the receiver, even in a forged request...
                plan = decode(packet['request'])
                files = plan['manifest']['files']
                files[new] = files.pop(old)
                plan['manifest']['files'] = dict(sorted(files.items()))
                request = encode(plan)
                forged = dict(packet, request=request.decode(),
                              receipt=dict(packet['receipt'], digest=sha(request)))
                with self.assertRaisesRegex(ValueError, 'unsupported source path'):
                    self.service.admit(encode(forged))
                # ...and in the recorder, before anything is saved.
                self.add(new)
                self.assert_dispatch_refused(placements, b'deep input tree')
                (self.app / new).unlink()
                (self.app / new).parent.rmdir()
        self.service.tick()  # the many client runs above can outlast one heartbeat
        self.assertEqual(self.service.admit(encode(packet))['state'], 'queued')

    def test_excluded_names_do_not_block_dispatch_or_leave_the_laptop(self):
        marker = b'excluded-marker'
        names = ['src/private.generated.rs', 'src/scratch.v1/words.rs', 'src/credentials.old.rs',
                 'src/.hidden.rs', 'src/notes.v1/words.txt']
        for name in names:
            self.add(name, marker)
        self.add('.gitignore', b'/target/\n/src/private.generated.rs\n/src/scratch.v1/\n')
        self.add('src/words_generated.rs')
        plan = self.recorded('plan', 'check', '--host', 'forge', '--for-dispatch')
        self.assertLessEqual({'src/private.generated.rs', 'src/scratch.v1', 'src/credentials.old.rs',
                              'src/.hidden.rs', 'src/notes.v1/words.txt'}, set(plan['localExclusions']))
        host = self.record()
        self.assertEqual(set(host.plan['manifest']['files']),
                         {'Cargo.toml', 'Cargo.lock', 'src/app.json', 'src/main.rs',
                          'src/words_generated.rs'})
        data = pack(host.job, host.receipt, host.profile, host.placement)
        for private in [marker, base64.b64encode(marker), b'private.generated', b'scratch.v1',
                        b'credentials.old', b'.hidden', b'notes.v1']:
            self.assertNotIn(private, data)
        self.assertEqual(self.service.admit(data)['state'], 'queued')

    def test_dispatch_requires_a_separate_authorization_and_no_placement_fallback(self):
        with self.assertRaisesRegex(ValueError, 'not authorized'):
            self.record(dispatch=False)
        profile = dict(self.config['profile'], destination='111111111111/us-east-1')
        (self.state / 'serverless.json').write_bytes(encode(profile))
        with self.assertRaisesRegex(ValueError, 'no fallback'):
            self.record('other', placement=('--remote',))

    def test_forced_command_probe_returns_only_the_greeting(self):
        def forced_command(argv, **options):
            self.assertEqual(options['stdin'], subprocess.DEVNULL)
            reply = io.BytesIO()
            with patch.dict(os.environ, SSH_ORIGINAL_COMMAND=argv[-1]):
                self.service.exchange(io.BytesIO(), reply)
            return subprocess.CompletedProcess(argv, 0, reply.getvalue())

        cfg = decode((self.state / 'host-forge.ssh.json').read_bytes())
        pin, greeting = probe(cfg['host'], cfg['user'], Path(cfg['identity']), cfg['public_key'],
                              call=forced_command)
        request = dict(placement='host-forge', profile=self.config['profile'], recipe=CHECK)
        self.assertFalse(preflight('forge', request, pin, greeting)['sourceTransferred'])
        with self.assertRaisesRegex(ValueError, 'incomplete request'):
            self.service.exchange(io.BytesIO(), io.BytesIO())
        self.assertEqual(self.service.tick(), [])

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

    def test_unregistered_seed_is_refused_on_both_ends(self):
        host = self.record(placement=('--host', 'forge', '--seed', 'c' * 64))
        with patch('remote.subprocess.Popen', side_effect=self.channel), patch('remote.pack') as packer:
            with self.assertRaisesRegex(ValueError, 'seed changed'):
                host.request('submit')
            packer.assert_not_called()
        with self.assertRaisesRegex(ValueError, 'wrong dependency seed'):
            self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))
        self.assertEqual(self.service.tick(), [])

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

    def test_inspection_binds_the_observed_check_to_the_winner(self):
        host = self.record()
        row = self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))
        output = f'/work/target/{TARGET}/debug/count-words'
        target = dict(kind=['bin'], name='count-words', crate_types=['bin'], src_path='/source/src/main.rs')
        artifact = dict(reason='compiler-artifact', target=target, features=['resident'],
                        fresh=False, filenames=[output])
        events = self.root / 'events'
        events.write_bytes(encode(artifact) + b'\n{"reason":"build-finished","success":true}\n')
        popen = subprocess.Popen
        with patch('worker.subprocess.check_output', return_value='d' * 64), \
                patch('worker.subprocess.Popen', side_effect=lambda _, **kw: popen(['/bin/cat', events], **kw)):
            self.service.execute(row['attempt'])
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            winner = host.request('inspect')
            self.assertNotIn('artifact', winner)
            receipt = check_receipt(host.plan, winner)
            for wrong in [dict(attempt='stale'), dict(digest='other'), dict(fresh=True),
                          dict(exit_code=False), dict(reused_dependency=True), dict(seed='wrong')]:
                with self.assertRaises(ValueError):
                    check_receipt(host.plan, dict(winner, check=receipt | wrong))
            self.service.ledger.retire(revoke=True)
            self.assertNotIn('check', host.request('inspect'))

    def fixture_host(self, recipe=CHECK):
        """Write fixture bytes directly for supervisor faults independent of the recorder."""
        job = job_path(self.state, 'Job')
        job.mkdir(mode=0o700)
        (job / 'blobs').mkdir(mode=0o700)
        files = {}
        for name in ('Cargo.lock', 'Cargo.toml', 'src/app.json', 'src/main.rs'):
            data = (self.app / name).read_bytes()
            files[name] = dict(sha256=sha(data), mode=0o644, size=len(data))
            (job / 'blobs' / sha(data)).write_bytes(data)
        manifest = dict(files=files, excluded=[sha(b'[]')], bytes=sum(f['size'] for f in files.values()))
        plan = dict(recipe=recipe, policy=DISPATCH, placement='host-forge', profile=self.config['profile'],
                    manifest=manifest, expires=int(time.time()) + 600)
        (job / 'request').write_bytes(encode(plan))
        return Host(self.state, 'Job')

    def queued_fixture(self, recipe=CHECK):
        host = self.fixture_host(recipe)
        return host, self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))

    def test_bad_configuration_cannot_create_a_service_ledger(self):
        invalid = [dict(extra=True), dict(seed='wrong'), dict(seed=None)]
        for fields in [dict(image='A' * 64), dict(destination='bad'), dict(max_seconds=True),
                       dict(max_seconds=901), dict(max_bytes=0), dict(micros_per_second=2**32)]:
            invalid.append(dict(profile=self.config['profile'] | fields))
        for i, changes in enumerate(invalid):
            service = self.root / f'bad-{i}'
            service.mkdir(mode=0o700)
            (service / 'config.json').write_bytes(encode(self.config | changes))
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, 'bad host policy'):
                Supervisor(service, initialize=True)
            self.assertFalse((service / 'jobs.sqlite').exists())

    def test_inspect_refuses_contradictory_checks_and_stale_diagnostics(self):
        host, row = self.queued_fixture()
        result = identity(host.plan, host.key, row['attempt'])
        check = dict(result, kind='wharfie.builder.check.v1', digest=host.digest, seed=None,
                     exit_code=101, fresh=None, reused_dependency=False)
        event = dict(submission=host.key, attempt=row['attempt'], digest=host.digest,
                     path='src/main.rs', sourceDigest=result['source'], line=7, column=9,
                     code='E0599', message='no method named `lun`')
        winner = dict(row, state='complete', outcome='compile-error', releases=1,
                      check=check, diagnostics=[event])

        def answer(reply):
            stream = io.BytesIO(encode(reply) + b'\n')
            with patch.object(host, 'exchange', return_value=nullcontext((stream, None))):
                return host.request('inspect')

        self.assertEqual(answer(winner)['check'], check)
        invalid = [dict(submission='other'), dict(placement='host-other'), dict(digest='0' * 64),
                   dict(state='unknown'), dict(state='cancelled', outcome=None), dict(releases=True),
                   dict(releases=0), dict(artifact={}), dict(diagnostics=[]),
                   dict(outcome='success', check=dict(check, fresh=False, exit_code=0))]
        invalid.extend(dict(check=check | change) for change in
                       [dict(fresh=True), dict(attempt='c' * 32), dict(reused_dependency=True), dict(extra=1)])
        invalid.extend(dict(diagnostics=[event | change]) for change in
                       [dict(attempt='c' * 32), dict(sourceDigest='0' * 64), dict(path='src/other.rs')])
        for wrong in invalid:
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                answer(winner | wrong)

    def test_offline_and_unacknowledged_cancel_fence_late_uploads(self):
        host = self.fixture_host()
        delayed = pack(host.job, host.receipt, host.profile, host.placement)
        self.service.db.execute('UPDATE service SET heartbeat=0')
        with self.assertRaisesRegex(ValueError, 'inactive placement'):
            self.service.admit(delayed)
        with patch('remote.subprocess.Popen', side_effect=OSError('no route')), self.assertRaises(OSError):
            host.request('cancel')
        again = Host(self.state, host.key)
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            self.assertEqual(again.request('inspect')['state'], 'unknown')
            first = again.request('cancel')
            self.assertEqual((first['state'], first['releases']), ('cancelled', 1))
            self.assertEqual(again.request('cancel'), first)
            self.service.tick()
            with self.assertRaisesRegex(ValueError, 'withdrawn'):
                again.request('submit')
        self.assertEqual(self.service.admit(delayed)['state'], 'cancelled')

    def test_restart_keeps_unconfirmed_claim_and_excludes_a_second_daemon(self):
        _, row = self.queued_fixture()
        with patch('worker.subprocess.check_output', side_effect=TimeoutError('create')), \
                self.assertRaises(TimeoutError):
            self.service.execute(row['attempt'])
        with (self.server / 'daemon.lock').open('a') as lock, \
                patch('supervisor.platform.system', return_value='Linux'), \
                patch('supervisor.platform.machine', return_value='x86_64'), \
                patch('supervisor.subprocess.check_output', return_value=b'[]') as docker:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.service.serve()
            self.service.engine.assert_not_called()
            self.service.recover('original')
            docker.assert_called_once_with(['docker', 'container', 'inspect', 'wf-' + row['attempt']],
                                           timeout=30)
        current = self.service.ledger.inspect('Job')
        self.assertEqual((current['state'], current['releases']), ('claimed', 0))

    def test_lost_creation_requires_original_engine_label_mount_and_exact_removal(self):
        _, row = self.queued_fixture()
        attempt = row['attempt']
        container = 'd' * 64
        with patch('worker.subprocess.check_output', side_effect=TimeoutError('create')) as creation, \
                self.assertRaises(TimeoutError):
            self.service.execute(attempt)
        args = creation.call_args.args[0]
        label, value = args[args.index('--label') + 1].split('=')
        source = args[args.index('--mount') + 1].split('src=')[1].split(',')[0]
        mount = dict(Type='bind', Source=source, Destination='/source', RW=False)
        info = dict(Id=container, Name='/wf-' + attempt, Image='sha256:' + self.config['profile']['image'],
                    State=dict(Status='created', Running=False), Config=dict(Labels={label: value}),
                    Mounts=[mount])
        service = Supervisor(self.server)
        self.addCleanup(service.db.close)
        service.engine = Mock(return_value='original')
        with patch('supervisor.subprocess.check_output') as docker:
            service.recover('other')
            docker.assert_not_called()
            for bad in (dict(info, Config=dict(Labels={label: 'other'})),
                        dict(info, Mounts=[dict(mount, Source=source + '-changed')]),
                        dict(info, State=dict(Status='running', Running=True)),
                        dict(info, Image='other'), dict(info, Id=container[:12])):
                docker.return_value = encode([bad])
                service.recover('original')
                self.assertIsNone(service.held()[0]['container'])
            self.assertTrue(all(c.args[0][1] == 'container' for c in docker.call_args_list))
            docker.side_effect = [encode([info]), TimeoutError('rm')]
            service.recover('original')
            self.assertEqual(service.held()[0]['container'], container)
            self.assertEqual(service.ledger.inspect('Job')['releases'], 0)
            docker.side_effect = [container]
            service.recover('original')
            service.recover('original')
            self.assertEqual(docker.call_args.args[0], ['docker', 'rm', '-f', container])
        settled = service.ledger.inspect('Job')
        self.assertEqual((settled['outcome'], settled['releases']), ('worker-error', 1))
        self.assertEqual(service.held(), [])

    def test_changed_engine_cannot_start_under_the_old_identity(self):
        _, row = self.queued_fixture()
        self.service.engine.return_value = 'replacement'
        with patch('worker.subprocess.check_output', return_value='d' * 64), \
                patch('worker.subprocess.Popen') as start, patch('worker.consume'), \
                self.assertRaisesRegex(ValueError, 'wrong Docker engine'):
            self.service.execute(row['attempt'])
        start.assert_not_called()
        self.assertEqual(self.service.ledger.inspect('Job')['outcome'], 'worker-error')

    def test_aborted_proof_reconciles_recorded_container_before_losing_ledger(self):
        service = self.root / 'proof'
        service.mkdir(mode=0o700)
        profile = self.config['profile']
        container = 'd' * 64
        with patch('supervisor.subprocess.check_output', side_effect=['original', container]) as docker, \
                self.assertRaisesRegex(RuntimeError, 'proof interrupted'), \
                register(service, self.state, profile['destination'], profile['image'], None, 2) as (_, svc):
            receipt = dict(submission='lost', digest='c' * 64, placement='host-forge')
            attempt = svc.ledger.reserve(receipt, int(time.time()) + 600)['attempt']
            self.assertTrue(svc.ledger.claim('lost', attempt))
            svc.db.execute("INSERT INTO payloads(attempt,container,engine) VALUES(?,?,'original')",
                           (attempt, container))
            staged = service / ('source-' + attempt + '-stage')
            staged.mkdir()
            raise RuntimeError('proof interrupted')
        self.assertFalse(staged.exists())
        self.assertEqual(docker.call_args.args[0], ['docker', 'rm', '-f', container])
        reopened = Supervisor(service)
        self.addCleanup(reopened.db.close)
        result = reopened.ledger.inspect('lost')
        self.assertEqual((result['attempt'], result['state'], result['releases']),
                         (attempt, 'cancelled', 1))

    @unittest.skipIf(os.getuid() == 0, 'requires ordinary directory permissions')
    def test_restart_must_confirm_inventory_and_engine_before_releasing(self):
        _, row = self.queued_fixture()
        attempt = row['attempt']
        self.assertTrue(self.service.ledger.claim('Job', attempt))
        self.service.db.execute("UPDATE payloads SET container=?,engine='original' WHERE attempt=?",
                                ('d' * 64, attempt))
        staged = self.server / ('source-' + attempt + '-partial')
        staged.mkdir()
        svc = Supervisor(self.server)
        self.addCleanup(svc.db.close)
        svc.inspect('Job', row['digest'], cancel=True)
        with patch('supervisor.subprocess.check_output', return_value=''), \
                patch.object(svc, 'engine', return_value='replacement') as engine:
            # The engine changed after startup; an empty listing there proves nothing.
            svc.recover('original')
            self.assertEqual(svc.ledger.inspect('Job')['releases'], 0)
            self.assertTrue(staged.exists())
            engine.return_value = 'original'
            # Search and update the ledger, but fail to enumerate staged sources.
            self.server.chmod(0o300)
            try:
                svc.recover('original')
            finally:
                self.server.chmod(0o700)
            self.assertEqual(svc.ledger.inspect('Job')['releases'], 0)
            self.assertTrue(staged.exists())
            svc.recover('original')
        self.assertFalse(staged.exists())
        result = svc.ledger.inspect('Job')
        self.assertEqual((result['attempt'], result['state'], result['releases']),
                         (attempt, 'cancelled', 1))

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
            svc.recover('original')
            svc.recover('original')
            remove.assert_called_once_with(['docker', 'rm', '-f', 'd' * 64], text=True, timeout=30)
        self.assertEqual(svc.ledger.inspect('Job')['state'], 'cancelled')
        self.assertEqual(svc.ledger.inspect('Job')['releases'], 1)

    def test_lost_removal_reply_is_resolved_only_on_the_original_engine(self):
        host = self.record()

        class Stop(Exception):
            pass

        def serve(engine, listed='', status=0):
            def docker(command, **_):
                if command[1] == 'info':
                    return engine + '\n'
                if command[1] == 'rm':
                    if status:
                        raise subprocess.CalledProcessError(status, command)
                    return ''  # current CLI: a missing ID is not an error for rm -f
                self.assertEqual(command, ['docker', 'ps', '-aq', '--no-trunc', '--filter',
                                           'id=' + 'd' * 64])
                return listed

            svc = Supervisor(self.server)
            try:
                with patch('supervisor.platform.system', return_value='Linux'), \
                        patch('supervisor.platform.machine', return_value='x86_64'), \
                        patch('supervisor.qualify'), patch('supervisor.time.sleep', side_effect=Stop), \
                        patch('supervisor.subprocess.check_output', side_effect=docker), \
                        self.assertRaises(Stop):
                    svc.serve()
                row = svc.ledger.inspect('Job')
                return row and (row['state'], row['outcome'], row['releases'])
            finally:
                svc.db.close()

        self.assertIsNone(serve('original'))
        row = self.service.admit(pack(host.job, host.receipt, host.profile, host.placement))
        with patch('worker.subprocess.check_output', return_value='d' * 64), \
                patch('worker.subprocess.Popen'), patch('worker.consume', return_value='success'), \
                patch('worker.Ledger.settle', side_effect=OSError('crash after removal')), \
                self.assertRaisesRegex(OSError, 'crash after removal'):
            self.service.execute(row['attempt'])
        held = ('claimed', None, 0)
        self.assertEqual(serve('other'), held)
        self.assertEqual(serve('other'), held)  # a later engine must not adopt the old attempt
        with self.assertRaisesRegex(ValueError, 'missing Docker engine'):
            serve('')
        self.assertEqual(self.service.ledger.inspect('Job')['releases'], 0)
        self.assertEqual(serve('original', listed='d' * 64), held)
        self.assertEqual(serve('original', status=1), ('complete', 'worker-error', 1))

    def test_discarded_source_is_erased_by_every_process(self):
        # Large, incompressible text spans overflow pages, unlike the small fixture.
        text = '// ' + ''.join(sha(str(i).encode()) for i in range(4096)) + '\n'
        with (self.app / 'src/main.rs').open('a') as stream:
            stream.write(text)
        host = self.record()
        data = pack(host.job, host.receipt, host.profile, host.placement)
        self.service.admit(data)
        database = self.server / 'jobs.sqlite'
        samples = [data[i:i + 64] for i in range(len(data) // 4, len(data) // 2, 8192)]
        self.assertTrue(any(s in database.read_bytes() for s in samples))
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            self.assertEqual(host.request('cancel')['state'], 'cancelled')
        self.assertFalse(any(s in database.read_bytes() for s in samples))

    def download_fixture(self):
        host, row = self.queued_fixture(BUILD)
        attempt = row['attempt']
        self.assertTrue(self.service.ledger.claim('Job', attempt))
        binary = example_elf(4096)
        receipt = dict(identity(host.plan, host.key, attempt), kind='wharfie.builder.executable.v1',
                       size=len(binary), sha256=sha(binary), expires=int(time.time()) + 900)

        def publish(db, winner):
            db.execute('UPDATE payloads SET artifact=?,receipt=?,expires=? WHERE attempt=?',
                       (binary, encode(receipt), receipt['expires'], winner['attempt']))

        self.service.ledger.settle('Job', attempt, 'success', stopped=True, publish=publish)
        return host, binary, self.service.inspect(host.key, host.digest)

    def test_revoke_after_receipt_lookup_prevents_reading_bytes(self):
        host, _, winner = self.download_fixture()
        inspect = self.service.inspect
        database = self.server / 'jobs.sqlite'
        self.assertIn(LOADER, database.read_bytes())

        def revoke(*args):
            current = inspect(*args)
            self.assertEqual(current['artifact'], winner['artifact'])
            self.service.ledger.retire(revoke=True)
            return current

        request = encode(dict(op='download', submission='Job', digest=host.digest, attempt=winner['attempt']))
        reply = io.BytesIO()
        with patch.object(self.service, 'inspect', side_effect=revoke), \
                self.assertRaisesRegex(ValueError, 'artifact unavailable'):
            self.service.exchange(io.BytesIO(request + b'\n'), reply)
        self.assertEqual(reply.getvalue().split(b'\n', 1)[1], b'')
        self.assertNotIn(LOADER, database.read_bytes())
        self.assertEqual(tuple(self.service.db.execute('SELECT artifact,receipt FROM payloads').fetchone()),
                         (None, None))

    def test_invalid_destination_stops_before_download(self):
        host, binary, winner = self.download_fixture()
        expected = identity(host.plan, host.key, winner['attempt'])
        for dest in [self.root / '..', Path(''), str(self.root) + os.sep]:
            stream = io.BytesIO(binary)
            with self.subTest(dest=dest), patch.object(host, 'exchange') as channel:
                with self.assertRaisesRegex(ValueError, 'invalid destination'):
                    host.download(dest)
                with self.assertRaisesRegex(ValueError, 'invalid destination'):
                    receive(stream, winner['artifact'], expected, lambda: winner['artifact'], dest)
                channel.assert_not_called()
                self.assertEqual(stream.tell(), 0)

    def test_download_rechecks_terminal_attempt_before_placement(self):
        host, binary, winner = self.download_fixture()
        destination = self.root / 'moved'

        @contextmanager
        def transfer(*_):
            yield io.BytesIO(binary), Mock(wait=Mock(return_value=0))

        for change in (dict(state='cancelled', outcome=None), dict(attempt='f' * 32), dict(releases=0)):
            with self.subTest(change=change), patch.object(host, 'exchange', transfer), \
                    patch.object(host, 'request', side_effect=[winner, winner, winner | change]), \
                    self.assertRaisesRegex(ValueError, 'no live executable'):
                host.download(destination)
            self.assertFalse(destination.exists())
            self.assertFalse(list(self.root.glob('.receive-*')))
        with patch.object(host, 'exchange', transfer), patch.object(host, 'request', return_value=winner):
            self.assertEqual(host.download(destination), winner['artifact'])
            self.assertEqual(destination.read_bytes(), binary)
            with self.assertRaises(FileExistsError):
                host.download(destination)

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

    def test_finished_link_survives_drain_and_restart_but_not_revocation(self):
        host, binary = self.link()
        with patch('remote.subprocess.Popen', side_effect=self.channel):
            self.service.db.execute('UPDATE service SET heartbeat=0')
            self.assertEqual(self.service.status()['state'], 'offline')
            host.download(self.root / 'offline')
            self.service.ledger.retire()
            host.download(self.root / 'draining')
            self.assertEqual((self.root / 'draining').read_bytes(), binary)
            with self.assertRaisesRegex(ValueError, 'ineligible'):
                host.request('submit')
            self.service.ledger.retire(revoke=True)
            with self.assertRaisesRegex(ValueError, 'no live executable'):
                host.download(self.root / 'revoked')
            with self.assertRaises(ValueError), host.exchange(
                    'download', self.service.ledger.inspect('Job')['attempt']) as (stream, _):
                self.assertEqual(stream.read(1), b'')
        self.assertFalse((self.root / 'revoked').exists())

    def test_cancel_after_link_beats_publication(self):
        host, _ = self.link(cancel=True)
        row = self.service.inspect('Job', host.digest)
        self.assertEqual(row['state'], 'cancelled')
        self.assertNotIn('artifact', row)
        self.assertEqual(tuple(self.service.db.execute('SELECT packet,artifact FROM payloads').fetchone()),
                         (None, None))


if __name__ == '__main__':
    unittest.main()
