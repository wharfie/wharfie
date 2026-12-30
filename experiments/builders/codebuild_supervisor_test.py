"""Supervisor and image faults with an injected engine and store. No Docker, network or role."""

import base64
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import codebuild_supervisor as cloud
from codebuild_image import pinned, stage as stage_image
from codebuild_proof import Local
from dispatch import CHECK, MAX_REPLY, check_receipt, decode, encode
from worker import DISPATCH, FIXTURE, MIB, TARGET, sha


ARN = 'arn:aws:codebuild:us-east-1:111111111111:build/wharfie-proof:00000000-0000-0000-0000-000000000001'
BINARY = dict(kind=['bin'], name='count-words', crate_types=['bin'], src_path='/source/src/main.rs')
SUCCESS = ([dict(reason='compiler-artifact', target=BINARY, features=['resident'], fresh=False,
                 filenames=[f'/work/target/{TARGET}/debug/count-words']),
            dict(reason='build-finished', success=True)], 0)
BROKEN = ([dict(reason='compiler-message', target=BINARY, message=dict(
                level='error', message='no method named `lun`', code=dict(code='E0599'),
                spans=[dict(file_name='src/main.rs', is_primary=True, line_start=7, column_start=9)])),
           dict(reason='build-finished', success=False)], 101)


class Files(dict):
    """Object storage by key, with the supervisor's three operations."""

    def get(self, key, limit):
        data = self[key]
        assert len(data) <= limit
        return data

    def exists(self, key):
        return key in self

    def put_once(self, key, data):
        assert key not in self, 'the role must never replace an object'
        self[key] = data


class Engine:
    """A clean private daemon, or one that fails at a named step."""

    def __init__(self, fail=None):
        self.fail, self.steps = fail, []

    def step(self, name):
        self.steps.append(name)
        if self.fail == name:
            raise subprocess.TimeoutExpired('docker', 30)
        return True

    def start(self, timeout):
        self.start_budget = timeout
        return self.step('start')

    def load(self, _, timeout):
        self.load_budget = timeout
        return self.step('load')

    def clear(self):
        return self.step('clear')


class Unusable(cloud.Engine):
    """Inject a private daemon that exits or hangs before it answers info."""

    def __init__(self, script='exit 1'):
        self.script, self.asked = script, []

    def docker(self, *args, **_):
        self.asked.append(args[0])
        raise subprocess.CalledProcessError(1, 'docker')

    def start(self, timeout):
        daemon = subprocess.Popen(['/bin/sh', '-c', self.script])
        with patch.object(cloud, 'delegate'), \
                patch('codebuild_supervisor.subprocess.Popen', return_value=daemon):
            super().start(min(timeout, 1))


class Child:
    """Run the real unprivileged half in this process, against Cargo output replayed by /bin/sh."""

    def __init__(self, root, output, before=None):
        self.root, self.output, self.before, self.code = root, output, before, None

    def wait(self, timeout=None):
        if self.code is None:
            if self.before:
                self.before(self.root)
            events, status = self.output
            path = self.root / 'events'
            path.write_bytes(b''.join(encode(event) + b'\n' for event in events))
            popen = subprocess.Popen
            replay = ['/bin/sh', '-c', 'cat "$1"; exit "$2"', 'sh', str(path), str(status)]
            with patch.object(cloud, 'qualify') as qualify, \
                    patch('worker.subprocess.check_output', return_value='d' * 64), \
                    patch('worker.subprocess.Popen', side_effect=lambda _, **kw: popen(replay, **kw)):
                cloud.work(self.root)
                self.qualified = qualify.called
            self.code = 0
        return self.code

    def poll(self):
        return self.code

    def kill(self):
        self.code = -9


def simulate(env, files, output=SUCCESS, *, engine=None, before=None, clock=time.time, child=Child):
    """One whole supervisor run, with the same inputs that StartBuild and CodeBuild would give it."""
    env = dict(env, CODEBUILD_BUILD_ARN=env.get('CODEBUILD_BUILD_ARN', ARN), AWS_REGION='us-east-1',
               CODEBUILD_START_TIME=str(int(time.time() * 1000)))
    with tempfile.TemporaryDirectory() as root:
        return cloud.supervise(cloud.launch(env), files, engine or Engine(),
                               lambda path: child(path, output, before), Path(root), clock)


def fixture_request(profile):
    """A locked request and its blobs for Python-only protocol tests."""
    source = {name: (FIXTURE / name).read_bytes()
              for name in ('Cargo.lock', 'Cargo.toml', 'src/app.json', 'src/main.rs')}
    files = {name: dict(sha256=sha(data), size=len(data), mode=420) for name, data in source.items()}
    plan = dict(recipe=CHECK, policy=DISPATCH, placement='serverless', expires=int(time.time()) + 600,
                profile=profile, manifest=dict(bytes=sum(map(len, source.values())), files=files,
                                               excluded=['e' * 64]))
    return encode(plan), {sha(data): data for data in source.values()}


class Supervision(unittest.TestCase):
    def setUp(self):
        request, blobs = fixture_request(dict(destination='111111111111/us-east-1', image='b' * 64,
                                              target=TARGET, max_seconds=300, max_bytes=MIB,
                                              micros_per_second=2))
        self.plan = decode(request)
        receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission='first',
                       placement='serverless', digest=sha(request), state='recorded')
        self.payload = encode(dict(request=request.decode(), receipt=receipt, blobs={
            digest: base64.b64encode(data).decode() for digest, data in blobs.items()}))
        self.dispatch = sha(f'first:{sha(request)}'.encode())
        self.env = dict(WF_DISPATCH=self.dispatch, WF_REQUEST=sha(request), WF_WORKER='b' * 64,
                        WF_BUCKET='private-fixture')
        self.files = Files({self.dispatch + '/input': self.payload})

    def run_build(self, *args, **kwargs):
        env = dict(self.env, **kwargs.pop('env', {}))
        status = simulate(env, self.files, *args, **kwargs)
        return status, decode(self.files.pop(env['WF_DISPATCH'] + '/result'))

    def test_reports_the_actual_evidence_for_a_pass_and_a_compile_error(self):
        status, reply = self.run_build()
        job = reply['job']
        self.assertEqual((status, reply['stopped'], reply['reason'], reply['build']), (0, True, None, ARN))
        self.assertEqual((job['state'], job['outcome'], job['releases']), ('complete', 'success', 1))
        self.assertIs(check_receipt(self.plan, job)['fresh'], False)
        status, reply = self.run_build(BROKEN)
        job = reply['job']
        self.assertEqual((status, job['outcome'], job['check']['exit_code']), (0, 'compile-error', 101))
        self.assertIsNone(check_receipt(self.plan, job)['fresh'])
        event, = job['diagnostics']
        self.assertEqual((event['path'], event['line'], event['code'], event['attempt']),
                         ('src/main.rs', 7, 'E0599', job['attempt']))

    def test_no_result_is_inferred_from_an_exit_status(self):
        for output in [([], 0), ([], 101), (SUCCESS[0], 1), (BROKEN[0], 0)]:
            _, reply = self.run_build(output)
            self.assertEqual(reply['job']['outcome'], 'worker-error')
            self.assertNotIn('check', reply['job'])

    def test_a_packet_for_another_launch_never_starts_the_engine(self):
        for env in [dict(WF_REQUEST='0' * 64), dict(WF_WORKER='c' * 64), dict(WF_SEED='d' * 64),
                    dict(CODEBUILD_BUILD_ARN=ARN.replace('1' * 12, '2' * 12))]:
            engine = Engine()
            status, reply = self.run_build(env=env, engine=engine)
            self.assertEqual((status, reply['job'], reply['reason']), (1, None, 'supervisor-error'))
            self.assertEqual(engine.steps, ['clear'])
        self.files['0' * 64 + '/input'] = self.payload
        self.assertIsNone(self.run_build(env=dict(WF_DISPATCH='0' * 64))[1]['job'])
        for env in [dict(WF_WORKER='latest'), dict(WF_BUCKET='a.b'), dict(CODEBUILD_BUILD_ARN='local')]:
            with self.assertRaisesRegex(ValueError, 'unexpected launch'):
                simulate(dict(self.env, **env), self.files)

    def test_cancellation_and_deadline_use_the_worker_marker(self):
        self.files[self.dispatch + '/cancel'] = b'cancel'
        children = []
        # A real child may run immediately, before its parent's first poll.
        class EagerChild(Child):
            def __init__(self, *args):
                super().__init__(*args)
                self.wait()
                children.append(self)

        engine = Engine()
        status, reply = self.run_build(child=EagerChild, engine=engine)
        self.assertEqual((status, reply['reason'], reply['job']['state'], reply['job']['outcome']),
                         (0, 'cancelled', 'cancelled', None))
        del self.files[self.dispatch + '/cancel']
        status, reply = self.run_build(clock=lambda: time.time() + 300 - cloud.RESERVE + 1,
                                       child=EagerChild, engine=engine)
        self.assertEqual((status, reply['reason'], reply['job']['state']), (0, 'deadline', 'cancelled'))
        self.assertEqual(engine.steps, ['clear', 'clear'])
        self.assertEqual([child.qualified for child in children], [False, False])

    def test_slow_start_reduces_the_archive_load_budget(self):
        engine = Engine()
        status, _ = self.run_build(engine=engine, clock=lambda: time.time() + (200 if engine.steps else 170))
        self.assertEqual(status, 0)
        self.assertTrue(0 < engine.load_budget <= 25 < engine.start_budget <= 55)

    def test_a_hung_worker_is_killed_before_the_provider_timeout(self):
        child = Mock()
        child.wait.side_effect = [subprocess.TimeoutExpired('work', 5)] * 3 + [-9]
        with tempfile.TemporaryDirectory() as job:
            reason = cloud.watch(child, Path(job), lambda: False, 100,
                                 Mock(side_effect=[99, 99, 100, 120, 100 + cloud.GRACE]))
            self.assertTrue((Path(job) / 'cancelled').exists())
        self.assertEqual(reason, 'deadline')
        child.kill.assert_called_once()
        self.assertLess(cloud.GRACE, cloud.RESERVE)

    def test_an_unconfirmed_engine_never_reports_a_stop(self):
        status, reply = self.run_build(engine=Engine('clear'))
        self.assertEqual((status, reply['stopped'], reply['job']['outcome']), (1, False, 'success'))
        engine = Engine('load')
        status, reply = self.run_build(engine=engine)
        self.assertEqual((status, reply['stopped'], reply['job']), (1, True, None))
        self.assertEqual(engine.steps, ['start', 'load', 'clear'])

    def test_startup_failure_requires_daemon_exit_before_stop_credit(self):
        for script in ('exit 1', 'exec sleep 60'):
            engine = Unusable(script)
            try:
                status, reply = self.run_build(engine=engine)
                self.assertEqual((status, reply['stopped'], reply['job'], reply['reason']),
                                 (1, True, None, 'supervisor-error'))
                self.assertIsNotNone(engine.process.poll())
                self.assertLessEqual(set(engine.asked), {'info'})
            finally:
                if engine.process and engine.process.poll() is None:
                    engine.process.kill()
                    engine.process.wait()
        engine = Unusable()
        engine.starting, engine.process = True, Mock()
        engine.process.wait.side_effect = subprocess.TimeoutExpired('dockerd', 30)
        with self.assertRaises(subprocess.TimeoutExpired):
            engine.clear()
        engine.starting = False
        with self.assertRaises(subprocess.CalledProcessError):
            engine.clear()

    def test_expired_or_oversized_work_is_reported_without_a_job(self):
        def expired(root):
            raise ValueError(f'private path {root}')

        _, reply = self.run_build(before=expired)
        self.assertEqual((reply['job'], reply['reason']), (None, 'supervisor-error'))
        self.assertNotIn('private path', str(reply))
        with patch.object(cloud, 'MAX_REPLY', 512):
            _, reply = self.run_build(BROKEN)
        self.assertIsNone(reply['job'])
        self.assertLess(len(encode(reply)), MAX_REPLY)

    def test_engine_clears_every_container_and_proves_absence(self):
        engine = cloud.Engine()
        self.assertTrue(engine.clear())  # never started
        engine.process = Mock()
        replies = {('ps', '-aq', '--no-trunc'): ['one\ntwo', ''], ('rm', '-f', 'one', 'two'): ['']}
        with patch.object(engine, 'docker', side_effect=lambda *a, **_: replies[a].pop(0)):
            self.assertTrue(engine.clear())
        engine.process.wait.assert_called_once()
        with patch.object(engine, 'docker', return_value='one'), \
                self.assertRaisesRegex(ValueError, 'container remains'):
            engine.clear()

    def test_engine_without_enforced_limits_is_refused(self):
        info = dict(ID='engine', MemoryLimit=True, SwapLimit=True, CpuCfsQuota=True, PidsLimit=True,
                    SecurityOptions=['name=seccomp,profile=builtin'])
        for change in [dict(), dict(SwapLimit=False), dict(PidsLimit=None), dict(SecurityOptions=[])]:
            engine = cloud.Engine()
            process = Mock()
            process.poll.return_value = None
            with patch.object(cloud, 'delegate'), patch('codebuild_supervisor.time.sleep'), \
                    patch('codebuild_supervisor.subprocess.Popen', return_value=process) as start, \
                    patch.object(engine, 'docker', side_effect=[
                        subprocess.CalledProcessError(1, 'docker'), encode(dict(info, **change)).decode()]):
                if change:
                    with self.assertRaisesRegex(ValueError, 'isolation limits'):
                        engine.start()
                else:
                    engine.start()
            self.assertFalse([k for k in start.call_args.kwargs['env'] if k.startswith('AWS_')])


class Store(unittest.TestCase):
    def setUp(self):
        role = dict(AccessKeyId='key', SecretAccessKey='secret', Token='token')
        self.store = cloud.Storage(dict(region='us-east-1', account='1' * 12, bucket='private-fixture'),
                                   lambda: role)

    def test_signature_matches_the_published_s3_example(self):
        headers = {'host': 'examplebucket.s3.amazonaws.com', 'range': 'bytes=0-9',
                   'x-amz-date': '20130524T000000Z'}
        signed = cloud.sign('GET', '/test.txt', headers, b'', 'us-east-1', 'AKIAIOSFODNN7EXAMPLE',
                            'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
        self.assertTrue(signed['authorization'].endswith(
            'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'))

    def test_result_is_conditional_and_survives_a_lost_reply(self):
        for replies, accepted in [([200], True), ([412], False), ([403], False), ([500, 412], True),
                                  ([TimeoutError(), 412], True), ([TimeoutError(), 200], True),
                                  ([ValueError('no role data'), 200], True), ([KeyError('Token'), 412], False),
                                  ([TimeoutError()] * 3, False)]:
            effects = [r if isinstance(r, Exception) else (r, b'') for r in replies]
            with self.subTest(replies), patch.object(self.store, 'call', side_effect=effects) as call:
                if accepted:
                    self.store.put_once('d/result', b'{}')
                else:
                    with self.assertRaises(ValueError):
                        self.store.put_once('d/result', b'{}')
                self.assertEqual(call.call_count, len(replies))
                self.assertEqual({c.kwargs['if-none-match'] for c in call.call_args_list}, {'*'})

    def test_reads_are_bounded_and_a_missing_cancel_is_not_a_cancel(self):
        with patch.object(self.store, 'call', return_value=(200, b'12345')):
            with self.assertRaisesRegex(ValueError, 'oversized'):
                self.store.get('d/input', 4)
        for reply in [dict(return_value=(403, b'')), dict(side_effect=TimeoutError)]:
            with patch.object(self.store, 'call', **reply):
                self.assertFalse(self.store.exists('d/cancel'))


class Image(unittest.TestCase):
    def test_proof_removes_the_exact_supervisor_and_volume_on_timeout(self):
        container = 'b' * 64
        port = Local(Path('bucket'), 'image')
        with self.assertRaisesRegex(TimeoutError, 'lost launch reply'):
            port.start_build(environmentVariablesOverride=[], timeoutInMinutesOverride=15,
                             imageOverride='image')
        with patch('codebuild_proof.subprocess.check_output', return_value=container) as docker, \
                patch('codebuild_proof.subprocess.run',
                      side_effect=subprocess.TimeoutExpired('start', 1000)) as start, \
                self.assertRaises(subprocess.TimeoutExpired):
            port.execute()
        self.assertEqual(docker.call_args_list[0].args[0][:2], ['docker', 'create'])
        self.assertEqual(start.call_args.args[0], ['docker', 'start', '-a', container])
        self.assertEqual(docker.call_args.args[0], ['docker', 'rm', '-f', '-v', container])

    def archive(self, path, *, tags=None, name=None, os='linux'):
        config = encode(dict(os=os, architecture='amd64', rootfs={}))
        name = name or 'blobs/sha256/' + sha(config)
        with tarfile.open(path, 'w') as tar:
            for member, data in [(name, config), ('manifest.json', encode(
                    [dict(Config=name, RepoTags=tags, Layers=[])]))]:
                info = tarfile.TarInfo(member)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return sha(config)

    def test_only_an_untagged_content_addressed_linux_worker_is_embedded(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'worker.tar'
            digest = self.archive(path)
            self.assertEqual(pinned(path), digest)
            for change in [dict(tags=['worker:latest']), dict(os='darwin'), dict(name='config.json'),
                           dict(name='blobs/sha256/' + '0' * 64)]:
                self.archive(path, **change)
                with self.subTest(change), self.assertRaises(ValueError):
                    pinned(path)

    def test_context_contains_only_the_reviewed_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            context = Path(directory) / 'context'
            with self.assertRaisesRegex(ValueError, 'not a tag'):
                stage_image('worker:latest', context)
            old = os.umask(0o077)
            try:
                with patch('codebuild_image.subprocess.check_call',
                           side_effect=lambda command, **_: self.archive(command[3])) as save:
                    digest = stage_image('sha256:' + 'f' * 64, context)
            finally:
                os.umask(old)
            self.assertEqual(save.call_args.args[0][-1], 'sha256:' + 'f' * 64)
            home = context / 'wharfie'
            self.assertFalse(context.stat().st_mode & 0o077)
            for path in [home, *home.rglob('*')]:
                if path.is_dir():
                    self.assertTrue(path.stat().st_mode & 0o001, path)
            self.assertEqual((home / 'worker').read_text().strip(), digest)
            self.assertTrue((home / 'codebuild-supervisor').stat().st_mode & 0o111)
            self.assertEqual({p.name for p in (home / 'experiments/builders').rglob('*.py')},
                             {'benchmark.py', 'codebuild_supervisor.py', 'dispatch.py', 'receive.py',
                              'worker.py'})
            # The staged tree must import on its own, without provider or controller code.
            subprocess.check_call(['python3', '-E', '-s', '-B', '-c', 'import codebuild_supervisor'],
                                  cwd=home / 'experiments/builders')


if __name__ == '__main__':
    unittest.main()
