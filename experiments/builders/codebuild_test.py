"""Offline CodeBuild protocol fixtures. No cloud SDK, setup or credentials."""

from copy import deepcopy
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import codebuild
from codebuild import CodeBuild
from codebuild_port import Port
from codebuild_supervisor_test import BROKEN, SUCCESS, Engine, Files, Unusable, fixture_request, simulate
from dispatch import MAX_REPLY, decode, encode
import provision
from provision import ProviderError, Setup
from serverless.provision_test import ACCOUNT, Fake, NAME, OPEN
from worker import FIXTURE, MIB, TARGET


CLIENT = Path(__file__).resolve().parent / 'client/target/debug/wharfie-builder'
BUILD = NAME + ':00000000-0000-0000-0000-000000000001'
BUILDSPEC = decode(provision.TEMPLATE.read_bytes())['Resources']['Project']['Properties']['Source']['BuildSpec']


def described(params, key=BUILD):
    """The BatchGetBuilds fields that the controller relies on."""
    off = dict(status='DISABLED')
    return dict(id=key, arn=f'arn:aws:codebuild:us-east-1:{ACCOUNT}:build/{key}', projectName=NAME,
                buildComplete=False, buildStatus='IN_PROGRESS', queuedTimeoutInMinutes=5, timeoutInMinutes=5,
                serviceRole=f'arn:aws:iam::{ACCOUNT}:role/{NAME}-supervisor',
                cache=dict(type='NO_CACHE'),
                source=dict(type='NO_SOURCE', buildspec=BUILDSPEC), logs=dict(cloudWatchLogs=off, s3Logs=off),
                environment=dict(image=params['imageOverride'], type='LINUX_CONTAINER', privilegedMode=True,
                                 computeType='BUILD_GENERAL1_MEDIUM', imagePullCredentialsType='SERVICE_ROLE',
                                 environmentVariables=params['environmentVariablesOverride']))


class Recorded(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.state = root / '.wharfie-builder'
        self.state.mkdir(mode=0o700)
        profile = dict(destination=f'{ACCOUNT}/us-east-1', image='b' * 64, target=TARGET,
                       max_seconds=300, max_bytes=MIB, micros_per_second=2)
        self.config = dict(supervisor='a' * 64, project=NAME, bucket='fixture-input',
                           slots=1, allowance=1200, minimum=60, quantum=60)
        (self.state / 'serverless.json').write_bytes(encode(profile))
        (self.state / 'codebuild.json').write_bytes(encode(self.config))
        self.record(root, profile)

    def record(self, root, profile):
        app = root / 'app'
        shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
        for key in ('first', 'second'):
            subprocess.check_call([CLIENT, 'check', '--remote', '--for-dispatch', '--submission', key],
                                  cwd=app, env={'HOME': str(root), 'PATH': ''}, stdout=subprocess.DEVNULL)

    def controller(self, key='first', **kwargs):
        instance = CodeBuild(self.state, key, **kwargs)
        self.addCleanup(instance.ledger.db.close)
        return instance


class Protocol(Recorded):
    def setUp(self):
        super().setUp()
        self.port = Mock()
        self.port.start_build.side_effect = self.start
        self.port.result.return_value = None
        self.port.uploaded.return_value = True
        self.port.inventory.side_effect = lambda arn, dispatch: dict(
            arn=arn, dispatch=dispatch, objects=[], uploads=[], logs=[])

    def start(self, **params):
        self.assertEqual(params['autoRetryLimitOverride'], 0)
        self.assertEqual(params['timeoutInMinutesOverride'], 5)
        self.assertEqual(params['queuedTimeoutInMinutesOverride'], 5)
        self.assertEqual(self.port.put_once.call_args.args[1], params['idempotencyToken'] + '/input')
        self.build = described(params)
        self.port.list_builds_for_project.return_value = dict(ids=[BUILD])
        self.port.batch_get_builds.return_value = dict(builds=[self.build])
        return dict(build=self.build)

    def receipt(self, row, **changes):
        return encode(dict(kind='wharfie.builder.codebuild-result.v1', build=self.build['arn'], stopped=True,
                           dispatch=row['dispatch'], reason='supervisor-error', job=None) | changes)

    def test_preview_does_not_create_a_budget_or_transfer(self):
        controller = self.controller(preview_only=True)
        self.assertEqual(controller.preview()['maxComputeMicros'], 600)
        with self.assertRaises(ValueError):
            controller.submit(self.port)
        self.assertFalse((self.state / 'codebuild.sqlite').exists())
        self.assertEqual(self.port.mock_calls, [])

    def test_live_operations_stop_at_the_committed_gate(self):
        with patch('subprocess.run') as run, patch('pathlib.Path.home', return_value=self.state.parent):
            for op in ('submit', 'inspect', 'cancel'):
                with patch('sys.argv', ['codebuild.py', 'first', '--live', op, '--profile', 'operator']), \
                        self.assertRaisesRegex(ValueError, 'not-now'):
                    codebuild.main()
            with self.assertRaisesRegex(ValueError, 'not-now'):
                Port(self.state, profile='operator')
        run.assert_not_called()
        self.assertFalse((self.state / 'codebuild.sqlite').exists())

    def test_seeded_serverless_preview_requires_the_registered_digest(self):
        seed = 'd' * 64
        subprocess.check_call([CLIENT, 'check', '--remote', '--for-dispatch', '--seed', seed,
                               '--submission', 'seeded'], cwd=self.state.parent / 'app',
                              env={'HOME': str(self.state.parent), 'PATH': ''}, stdout=subprocess.DEVNULL)
        with self.assertRaises(ValueError):
            self.controller('seeded', preview_only=True)
        (self.state / 'codebuild.json').write_bytes(encode(dict(self.config, seed=seed)))
        self.assertEqual(self.controller('seeded', preview_only=True).preview()['seed'], seed)

    def test_unready_setup_reserves_nothing(self):
        self.port.ready.side_effect = ValueError('setup is not ready')
        with self.assertRaisesRegex(ValueError, 'not ready'):
            self.controller().submit(self.port)
        self.assertIsNone(self.controller().ledger.inspect('first'))
        self.port.put_once.assert_not_called()

    def test_lost_start_beyond_token_lifetime_and_independent_stop(self):
        first = self.controller()

        def lost(**params):
            self.start(**params)
            raise TimeoutError

        self.port.start_build.side_effect = lost
        with self.assertRaises(TimeoutError):
            first.submit(self.port)
        self.assertEqual(first.submit(self.port)['status'], 'launching')
        self.port.start_build.assert_called_once()
        self.port.put_once.assert_called_once()
        inventory = self.port.list_builds_for_project
        inventory.side_effect = [dict(ids=[]), dict(ids=[], nextToken='later'), dict(ids=[BUILD])]
        with patch('time.time', return_value=first.plan['expires'] + 3600):
            recovered = self.controller()
            with self.assertRaisesRegex(ValueError, 'missing or ambiguous'):
                recovered.recover(self.port, cancel=True)
            # The request to stop precedes the lookup, so an invisible launch still finds it.
            self.port.cancel.assert_called_once_with(first.ledger.inspect('first')['dispatch'])
            row = recovered.recover(self.port, cancel=True, force=True)
        inventory.assert_called_with(projectName=NAME, nextToken='later')
        inventory.side_effect = None
        self.port.stop_build.assert_called_once_with(id=BUILD)
        self.assertEqual((row['status'], row['micros'], row['pending']), ('accepted', 600, ['build']))
        self.port.result.assert_not_called()

        self.build.update(buildComplete=True, buildStatus='STOPPED')
        # A terminal provider status alone, without the supervisor's receipt, holds the slot.
        row = recovered.recover(self.port)
        self.assertEqual((row['status'], row['pending'], row['result']), ('accepted', ['stop receipt'], None))
        self.assertNotIn('result', self.port.discard.call_args.args[1])
        self.port.result.return_value = self.receipt(row)
        for left in ('objects', 'uploads', 'logs'):
            self.port.inventory.side_effect = lambda arn, dispatch: dict(
                dict(arn=arn, dispatch=dispatch, objects=[], uploads=[], logs=[]), **{left: ['x']})
            row = recovered.recover(self.port)
            self.assertEqual((row['status'], row['pending']), ('accepted', [left]))
        self.port.inventory.side_effect = lambda arn, _: dict(
            arn=arn, dispatch='stale', objects=[], uploads=[], logs=[])
        with self.assertRaisesRegex(ValueError, 'another build'):
            recovered.recover(self.port)
        with self.assertRaisesRegex(ValueError, 'slot'):
            self.controller('second').submit(self.port)
        self.port.inventory.side_effect = lambda arn, dispatch: dict(
            arn=arn, dispatch=dispatch, objects=[], uploads=[], logs=[])
        self.assertEqual(recovered.recover(self.port)['status'], 'stopped')
        self.assertEqual(recovered.recover(self.port)['micros'], 600)
        self.port.start_build.assert_called_once()

    def test_supervisor_that_cannot_confirm_its_stop_holds_the_slot(self):
        controller = self.controller()
        row = controller.submit(self.port)
        self.build.update(buildComplete=True, buildStatus='FAILED')
        self.port.result.return_value = self.receipt(row, stopped=False)
        self.assertEqual(controller.recover(self.port)['pending'], ['stop receipt'])
        # The first reply is final. A replaced object cannot upgrade it.
        self.port.result.return_value = self.receipt(row)
        self.assertEqual(controller.recover(self.port)['status'], 'accepted')
        self.port.result.assert_called_once()

    def test_wrong_or_duplicate_inventory_never_authorizes_stop(self):
        controller = self.controller()
        controller.submit(self.port)
        bad = deepcopy(self.build)
        bad['environment']['image'] = 'another-image'
        other = dict(self.build, id=BUILD[:-1] + '2', arn=self.build['arn'][:-1] + '2')
        for ids, builds in [([BUILD], [bad]), ([BUILD], []), ([BUILD, other['id']], [self.build, other])]:
            self.port.list_builds_for_project.return_value = dict(ids=ids)
            self.port.batch_get_builds.return_value = dict(builds=builds)
            with self.assertRaises(ValueError):
                controller.recover(self.port, cancel=True, force=True)
        self.port.stop_build.assert_not_called()
        self.port.inventory.assert_not_called()

    def test_reject_builds_with_any_changed_isolation_or_identity(self):
        controller = self.controller()
        controller.submit(self.port)
        env = self.build['environment']
        logged = dict(self.build['logs'], cloudWatchLogs=dict(status='ENABLED'))
        for change in [dict(buildBatchArn='batch'), dict(autoRetryConfig=dict(autoRetryNumber=1)),
                       dict(debugSession=dict(sessionEnabled=True)), dict(logs=logged),
                       dict(serviceRole=f'arn:aws:iam::{ACCOUNT}:role/Administrator'),
                       dict(source=dict(type='NO_SOURCE', buildspec='version: 0.2')),
                       dict(environment=dict(env, privilegedMode=False)),
                       dict(environment=dict(env, fleet=dict(fleetArn='reserved')))]:
            self.port.batch_get_builds.return_value = dict(builds=[self.build | change])
            with self.subTest(change), self.assertRaisesRegex(ValueError, 'unverified CodeBuild identity'):
                controller.recover(self.port, cancel=True, force=True)
        self.port.stop_build.assert_not_called()
        self.port.inventory.assert_not_called()

    def test_staging_interruption_is_released_only_by_cancel_and_cleanup(self):
        first = self.controller()
        self.port.put_once.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            first.submit(self.port)
        self.assertEqual(self.controller().submit(self.port)['status'], 'unknown')
        self.port.put_once.assert_called_once()
        with self.assertRaisesRegex(ValueError, 'launch was not requested'):
            first.recover(self.port)
        empty = self.port.inventory.side_effect
        self.port.inventory.side_effect = lambda arn, dispatch: dict(empty(arn, dispatch), objects=['input'])
        row = first.recover(self.port, cancel=True)
        self.assertEqual((row['status'], row['pending'], row['micros']), ('withdrawn', ['objects'], 600))
        self.port.inventory.side_effect = empty
        row = first.recover(self.port)
        self.assertEqual((row['status'], row['micros']), ('expired', 0))
        self.assertEqual(self.controller().ledger.submit(
            'first', (first.job / 'request').read_bytes(), self.fail)['status'], 'expired')
        self.port.start_build.assert_not_called()
        self.port.list_builds_for_project.assert_not_called()
        config = self.state / 'codebuild.json'
        config.write_bytes(encode(dict(decode(config.read_bytes()), project='wharfie-elsewhere')))
        with self.assertRaisesRegex(ValueError, 'policy differs'):
            self.controller()

    def test_cancel_during_staging_fences_a_later_start(self):
        """A cancel that beats the launch record must keep the staged upload from launching."""
        first = self.controller()
        self.port.uploaded.return_value = False

        def staging(*_):
            row = self.controller().recover(self.port, cancel=True)
            self.assertEqual((row['status'], row['pending'], row['micros']),
                             ('withdrawing', ['upload confirmation'], 600))
            self.port.discard.assert_not_called()
            with self.assertRaisesRegex(ValueError, 'slot'):
                self.controller('second').submit(self.port)
            (first.job / 'cancelled').unlink()  # the ledger alone must still fence it

        self.port.put_once.side_effect = staging
        with self.assertRaisesRegex(ValueError, 'no longer unknown'):
            first.submit(self.port)
        self.port.put_once.assert_called_once()
        self.port.start_build.assert_not_called()
        self.port.uploaded.return_value = True
        first.recover(self.port)
        self.port.discard.assert_called_once()
        self.assertEqual(first.ledger.inspect('first')['status'], 'expired')


class Cloud(Fake):
    """Add builds, objects and logs to the setup fake. Object bytes stay in memory."""

    def __init__(self):
        super().__init__()
        self.objects, self.builds, self.build, self.streams = Files(), {}, None, None

    def put_object(self, params):
        assert params['IfNoneMatch'] == '*' and params['ExpectedBucketOwner'] == ACCOUNT
        assert Path(params['body']).stat().st_mode & 0o077 == 0
        if params['Key'] in self.objects:
            raise ProviderError('PreconditionFailed', 'exists')
        self.objects[params['Key']] = Path(params['body']).read_bytes()
        return dict(ChecksumSHA256=params['ChecksumSHA256'])

    def get_object(self, params):
        if params['Key'] not in self.objects:
            raise ProviderError('NoSuchKey', 'missing')
        Path(params['outfile']).write_bytes(self.objects[params['Key']][:MAX_REPLY + 1])
        return {}

    def head_object(self, params):
        assert params['ExpectedBucketOwner'] == ACCOUNT and params['ChecksumMode'] == 'ENABLED'
        if params['Key'] not in self.objects:
            raise ProviderError('404', 'missing')
        return dict(ChecksumSHA256=codebuild.checksum(self.objects[params['Key']]))

    def delete_object(self, params):
        self.objects.pop(params['Key'], None)
        return {}

    def list_object_versions(self, params):
        return dict(IsTruncated=False, Versions=[
            dict(Key=key) for key in self.objects if key.startswith(params.get('Prefix', ''))])

    def start_build(self, params):
        self.build = described(params, f'{BUILD[:-1]}{len(self.builds)}')
        self.builds[self.build['id']] = self.build
        return dict(build=self.build)

    def stop_build(self, params):
        self.builds[params['id']].update(buildComplete=True, buildStatus='STOPPED')
        return {}

    def list_builds(self, _):
        return dict(ids=list(self.builds))

    list_builds_for_project = list_builds

    def batch_get_builds(self, params):
        return dict(builds=[self.builds[key] for key in params['ids']])

    def describe_log_streams(self, params):
        assert params == dict(logGroupName='/aws/codebuild/' + NAME,
                              logStreamNamePrefix=self.build['id'].split(':')[1])
        if self.streams is None:
            raise ProviderError('ResourceNotFoundException', 'missing')
        return dict(logStreams=[s for s in self.streams
                                if s['logStreamName'].startswith(params['logStreamNamePrefix'])])

    def run(self, output=SUCCESS, **kwargs):
        env = {v['name']: v['value'] for v in self.build['environment']['environmentVariables']}
        status = simulate(dict(env, CODEBUILD_BUILD_ARN=self.build['arn']), self.objects, output, **kwargs)
        self.build.update(buildComplete=True, buildStatus='FAILED' if status else 'SUCCEEDED')


class Connected(Recorded):
    def setUp(self):
        super().setUp()
        self.cloud = Cloud()
        self.setup = Setup(self.state, self.cloud)
        self.addCleanup(self.setup.db.close)
        self.assertTrue(self.setup.setup(self.setup.digest)['ready'])
        self.port = self.connect()

    def connect(self):
        port = Port(self.state, self.cloud)
        self.addCleanup(port.setup.db.close)
        return port


class Offline(Connected):
    """Faults across the controller and setup ledgers, without the native recorder."""

    def record(self, root, profile):
        request, blobs = fixture_request(profile)
        job = self.state / 'job-first'
        job.mkdir(mode=0o700)
        (job / 'blobs').mkdir(mode=0o700)
        (job / 'request').write_bytes(request)
        for digest, data in blobs.items():
            (job / 'blobs' / digest).write_bytes(data)

    def test_submission_preview_requires_a_provisionable_plan(self):
        for change in (dict(slots=3), dict(project='other'), dict(allowance=599)):
            (self.state / 'codebuild.json').write_bytes(encode(dict(self.config, **change)))
            with self.subTest(change), self.assertRaises(ValueError):
                self.controller(preview_only=True).preview()
        self.assertFalse((self.state / 'codebuild.sqlite').exists())

    def test_launch_must_use_the_reviewed_snapshot_even_if_config_is_restored(self):
        config = self.state / 'codebuild.json'
        config.write_bytes(encode(dict(self.config, supervisor='f' * 64)))
        controller = self.controller()
        config.write_bytes(encode(self.config))
        with self.assertRaisesRegex(ValueError, 'configuration changed'):
            controller.submit(self.port)
        self.assertIsNone(controller.ledger.inspect('first'))
        self.assertEqual((self.cloud.count('put-object'), self.cloud.count('start-build')), (0, 0))
        # The rejected plan must not pin an empty budget. Once a reservation exists,
        # even an already-open ledger with a different plan must refuse it.
        self.assertEqual(self.controller().submit(self.port)['status'], 'accepted')
        with self.assertRaisesRegex(ValueError, 'policy differs'):
            controller.recover(self.port)
        self.assertEqual(self.cloud.count('start-build'), 1)

    def test_stale_port_cannot_clean_another_bucket(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run()
        config = self.state / 'codebuild.json'
        config.write_bytes(encode(dict(self.config, bucket='another-bucket')))
        stale = self.connect()
        config.write_bytes(encode(self.config))
        with self.assertRaisesRegex(ValueError, 'configuration changed'):
            controller.recover(stale)
        self.assertEqual(self.cloud.count('delete-object'), 0)

    def test_teardown_requires_even_the_last_settled_build(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run()
        self.assertEqual(controller.recover(self.port)['status'], 'stopped')
        self.cloud.builds.clear()
        with self.assertRaisesRegex(ValueError, 'incomplete build inventory'):
            self.setup.teardown(self.setup.digest)
        self.assertEqual(self.cloud.count('delete-stack'), 0)
        self.cloud.builds[self.cloud.build['id']] = self.cloud.build
        self.assertEqual(self.setup.teardown(self.setup.digest)['state'], 'closed')

    def test_conflicting_terminal_observations_never_publish_a_cached_pass(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run()
        self.cloud.uploads = [dict(UploadId='partial')]
        self.assertEqual(controller.recover(self.port)['pending'], ['uploads'])
        self.assertEqual(self.cloud.objects, {})
        self.cloud.uploads = []
        for status in ('FAILED', 'SUCCEEDED'):
            self.cloud.build['buildStatus'] = status
            with self.assertRaisesRegex(ValueError, 'conflicting terminal'):
                self.controller().recover(self.connect())
        self.assertEqual(controller.ledger.inspect('first')['status'], 'accepted')

    def test_failed_outer_status_and_original_stop_evidence_survive_reconnect(self):
        controller = self.controller()
        row = controller.submit(self.port)
        self.cloud.run()
        original = self.cloud.objects[row['dispatch'] + '/result']
        self.cloud.build['buildStatus'] = 'FAILED'
        controller.recover(self.port)
        report = self.controller().recover(Mock())
        self.assertEqual((report['status'], report['provider'], report['result']['job']),
                         ('stopped', 'FAILED', None))
        self.assertEqual(controller.ledger.result(row['dispatch']), original)

    def test_engine_start_failure_retains_charge_but_allows_teardown_after_exit(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run(engine=Unusable())
        report = controller.recover(self.port)
        self.assertEqual((report['status'], report['provider'], report['micros'], report['result']['job']),
                         ('stopped', 'FAILED', 600, None))
        self.assertEqual(self.setup.teardown(self.setup.digest)['state'], 'closed')

    def test_invalid_terminal_evidence_keeps_the_result_and_slot_but_not_source(self):
        controller = self.controller()
        row = controller.submit(self.port)
        self.cloud.run()
        key = row['dispatch'] + '/result'
        correct = decode(self.cloud.objects[key])
        job = correct['job']
        event = dict(submission='first', attempt=job['attempt'], digest=row['digest'],
                     sourceDigest=job['check']['source'], path='src/main.rs',
                     line=1, column=1, code='E0599', message='compile error')
        for invalid in (encode(dict(correct, job=dict(job, diagnostics=[event]))),
                        encode(dict(correct, job=dict(job, check=dict(job['check'], extra='wrong')))),
                        b'{}', b'x' * (MAX_REPLY + 1)):
            self.cloud.objects[key] = invalid
            with self.assertRaises(ValueError):
                controller.recover(self.port)
            self.assertEqual(list(self.cloud.objects), [key])
            self.assertIsNone(controller.ledger.result(row['dispatch']))
            self.assertEqual(controller.ledger.inspect('first')['status'], 'accepted')

    def test_unapproved_storage_or_compute_blocks_launch_and_recovery(self):
        controller = self.controller()
        project = self.cloud.live['project']
        with patch.dict(project, fileSystemLocations=[dict(type='EFS')]), \
                self.assertRaisesRegex(ValueError, 'not ready'):
            controller.submit(self.port)
        with patch.dict(project['environment'], dockerServer=dict(computeType='BUILD_GENERAL1_MEDIUM')), \
                self.assertRaisesRegex(ValueError, 'not ready'):
            controller.submit(self.port)
        self.assertEqual(self.cloud.count('put-object'), 0)
        controller.submit(self.port)
        env = self.cloud.build['environment']
        for change in (dict(cache=dict(type='S3')), dict(artifacts=dict(location='unapproved')),
                       dict(secondaryArtifacts=[dict(location='unapproved')]),
                       dict(fileSystemLocations=[dict(type='EFS')]), dict(vpcConfig=dict(vpcId='other')),
                       dict(environment=dict(env, imagePullCredentialsType='CODEBUILD'))):
            with self.subTest(change), patch.dict(self.cloud.build, change), \
                    self.assertRaisesRegex(ValueError, 'unverified CodeBuild identity'):
                controller.recover(self.port, cancel=True, force=True)
        self.assertEqual((self.cloud.count('stop-build'), self.cloud.count('delete-object')), (0, 0))

    def test_default_log_inventory_cannot_clear_an_alternate_log_destination(self):
        controller = self.controller()
        logs = self.cloud.live['project']['logsConfig']
        with patch.dict(logs['cloudWatchLogs'], streamName='other'), \
                self.assertRaisesRegex(ValueError, 'not ready'):
            controller.submit(self.port)
        controller.submit(self.port)
        self.cloud.run()
        logs = self.cloud.build['logs']
        for change in (dict(groupName='other-group'), dict(streamName='different-prefix'),
                       dict(s3LogsArn='arn:aws:s3:::other')):
            with self.subTest(change), patch.dict(logs, change), \
                    self.assertRaisesRegex(ValueError, 'unverified CodeBuild identity'):
                controller.recover(self.port)
        self.assertEqual(controller.ledger.inspect('first')['status'], 'accepted')
        self.assertEqual(self.cloud.count('delete-object'), 0)
        logs.update(groupName='/aws/codebuild/' + NAME, streamName=self.cloud.build['id'].split(':')[1])
        self.cloud.streams = [dict(logStreamName=logs['streamName'])]
        self.assertEqual(controller.recover(self.port)['pending'], ['logs'])
        self.cloud.streams = [dict(logStreamName='unrelated')]
        self.assertEqual(controller.recover(self.port)['status'], 'stopped')


class Vertical(Connected):
    """Controller, port and supervisor together. Only the provider and Docker are fake."""

    def test_edit_to_verified_result_to_empty_teardown(self):
        for key, output, outcome, code in [('first', BROKEN, 'compile-error', 101),
                                           ('second', SUCCESS, 'success', 0)]:
            controller = self.controller(key)
            row = controller.submit(self.port)
            self.assertEqual(list(self.cloud.objects), [row['dispatch'] + '/input'])
            self.assertEqual(controller.recover(self.port)['pending'], ['build'])
            self.cloud.run(output)
            report = controller.recover(self.port)
            job = report['result']['job']
            self.assertEqual((report['status'], report['provider'], job['outcome'], job['check']['exit_code']),
                             ('stopped', 'SUCCEEDED', outcome, code))
            self.assertEqual(self.cloud.objects, {})
            # The verified reply outlives the object and needs no provider to read again.
            self.assertEqual(self.controller(key).recover(Mock())['result'], report['result'])
        self.assertEqual(self.cloud.count('start-build'), 2)
        self.assertEqual(self.setup.teardown(self.setup.digest)['state'], 'closed')

    def test_teardown_cannot_race_a_ready_but_not_yet_reserved_submission(self):
        ready = self.port.ready

        def race(digest):
            ready(digest)
            with self.assertRaisesRegex(ValueError, 'controller busy'):
                self.setup.teardown(self.setup.digest)

        with patch.object(self.port, 'ready', side_effect=race):
            self.controller().submit(self.port)
        self.assertEqual(self.cloud.count('delete-stack'), 0)

    def test_source_never_enters_a_command_or_build_configuration(self):
        self.controller().submit(self.port)
        source = (FIXTURE / 'src/main.rs').read_text()
        sent = repr(self.cloud.calls)
        for line in filter(lambda text: len(text) > 20, source.splitlines()):
            self.assertNotIn(line.strip(), sent)
        names = {v['name'] for v in self.cloud.build['environment']['environmentVariables']}
        self.assertEqual(names, {'WF_DISPATCH', 'WF_REQUEST', 'WF_BUCKET', 'WF_WORKER'})
        self.assertEqual([p for p in self.state.iterdir() if p.name.startswith('tmp')], [])

    def test_every_lost_reply_resolves_without_a_second_launch(self):
        for operation in ('put-object', 'start-build', 'get-object', 'delete-object'):
            with self.subTest(operation):
                key = f'{operation}-lost'
                shutil.copytree(self.state / 'job-first', self.state / f'job-{key}')
                (self.state / 'codebuild.sqlite').unlink(missing_ok=True)  # a fresh allowance
                before = self.cloud.count('start-build')
                controller = self.controller(key)
                self.cloud.lose = operation
                if operation in ('put-object', 'start-build'):
                    with self.assertRaises(TimeoutError):
                        controller.submit(self.port)
                    controller.submit(self.port)
                else:
                    controller.submit(self.port)
                if operation == 'put-object':
                    self.assertEqual(controller.recover(self.port, cancel=True)['status'], 'expired')
                    self.assertEqual(self.cloud.builds, {})
                else:
                    self.cloud.run()
                    if operation != 'start-build':
                        with self.assertRaises(TimeoutError):
                            controller.recover(self.port)
                    report = controller.recover(self.port)
                    self.assertEqual((report['status'], report['result']['job']['outcome']),
                                     ('stopped', 'success'))
                    self.assertEqual(self.cloud.count('start-build'), before + 1)
                self.assertEqual(self.cloud.objects, {})

    def test_wrong_results_are_refused_and_kept(self):
        controller = self.controller()
        row = controller.submit(self.port)
        self.cloud.run()
        key = row['dispatch'] + '/result'
        actual = decode(self.cloud.objects[key])
        job = actual['job']
        for wrong in [dict(build=actual['build'][:-1] + '9'), dict(dispatch='0' * 64), dict(stopped=1),
                      dict(job=dict(job, releases=True)), dict(job=dict(job, extra='unexpected')),
                      dict(reason='cancelled'), dict(job=dict(job, state='stopping', releases=0)),
                      dict(kind='other'), dict(extra=1), dict(job=dict(job, attempt='0' * 32)),
                      dict(job=dict(job, digest='0' * 64)), dict(job=dict(job, submission='second')),
                      dict(job=dict(job, check=dict(job['check'], fresh=True))),
                      dict(job=dict(job, outcome='compile-error')), dict(job=dict(job, state='cancelled')),
                      dict(job={k: v for k, v in job.items() if k != 'check'}),
                      dict(job=dict(job, diagnostics=[dict(path='src/main.rs')]))]:
            self.cloud.objects[key] = encode(dict(actual, **wrong))
            with self.subTest(wrong), self.assertRaises((ValueError, KeyError)):
                controller.recover(self.port)
        self.cloud.objects[key] = b' ' * (MAX_REPLY + 1)
        with self.assertRaisesRegex(ValueError, 'oversized'):
            controller.recover(self.port)
        self.assertIn(key, self.cloud.objects)
        self.assertEqual(controller.ledger.inspect('first')['status'], 'accepted')
        self.assertIsNone(controller.ledger.result(row['dispatch']))
        self.cloud.objects[key] = encode(actual)
        self.assertEqual(controller.recover(self.port)['status'], 'stopped')

    def test_failed_provider_never_publishes_a_passing_check(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run()
        self.cloud.build['buildStatus'] = 'FAILED'
        report = controller.recover(self.port)
        self.assertEqual((report['status'], report['result']['job']), ('stopped', None))
        self.assertIsNone(self.controller().recover(Mock())['result']['job'])

    def test_late_upload_must_match_before_delete_and_release(self):
        controller = self.controller()
        self.cloud.lose = 'put-object'
        with self.assertRaises(TimeoutError):
            controller.submit(self.port)
        key, packet = self.cloud.objects.popitem()
        self.assertEqual(controller.recover(self.port, cancel=True)['pending'], ['upload confirmation'])
        self.cloud.objects[key] = b'another input'
        with self.assertRaisesRegex(ValueError, 'unverified staged input'):
            controller.recover(self.port)
        self.assertEqual(self.cloud.count('delete-object'), 0)
        self.cloud.objects[key] = packet
        self.cloud.lose = 'delete-object'
        with self.assertRaises(TimeoutError):
            controller.recover(self.port)
        self.assertEqual(self.controller().recover(self.port)['status'], 'expired')
        self.assertEqual((self.cloud.objects, self.cloud.count('start-build')), ({}, 0))

    def test_cancel_reaches_the_supervisor_and_leaves_nothing(self):
        controller = self.controller()
        row = controller.submit(self.port)
        for _ in range(2):  # an acknowledged or lost cancel can be repeated
            controller.recover(self.port, cancel=True)
        self.assertIn(row['dispatch'] + '/cancel', self.cloud.objects)
        self.cloud.run()
        report = controller.recover(self.port)
        self.assertEqual((report['status'], report['micros'], report['result']['job']['state']),
                         ('stopped', 600, 'cancelled'))
        self.assertEqual((self.cloud.objects, self.cloud.count('stop-build')), ({}, 0))

    def test_forced_stop_or_unstopped_engine_blocks_teardown(self):
        controller = self.controller()
        row = controller.submit(self.port)
        # A late result from the same attempt must not change the provider's STOPPED status.
        env = {v['name']: v['value'] for v in self.cloud.build['environment']['environmentVariables']}
        simulate(dict(env, CODEBUILD_BUILD_ARN=self.cloud.build['arn']), self.cloud.objects,
                 engine=Engine('clear'))
        key = row['dispatch'] + '/result'
        late = self.cloud.objects.pop(key)
        self.assertIs(decode(late)['stopped'], False)
        report = controller.recover(self.port, cancel=True, force=True)
        self.assertEqual((report['pending'], self.cloud.count('stop-build')), (['build'], 1))
        report = controller.recover(self.port)
        self.assertEqual((report['status'], report['provider'], report['pending']),
                         ('accepted', 'STOPPED', ['stop receipt']))
        self.assertEqual(self.cloud.objects, {})  # source is removed even without a stop receipt
        with self.assertRaisesRegex(ValueError, 'unsettled'):
            self.setup.teardown(self.setup.digest)
        self.cloud.objects[key] = late
        self.assertEqual(controller.recover(self.port)['pending'], ['stop receipt'])

    def test_a_refused_launch_is_never_reported_as_released(self):
        controller = self.controller()
        refused = ProviderError('AccountLimitExceededException', 'refused')
        with patch.object(self.cloud, 'start_build', side_effect=refused), self.assertRaises(ProviderError):
            controller.submit(self.port)
        with self.assertRaisesRegex(ValueError, 'missing or ambiguous launch'):
            controller.recover(self.port, cancel=True)
        self.assertEqual(controller.ledger.inspect('first')['status'], 'launching')
        with self.assertRaisesRegex(ValueError, 'unsettled'):
            self.setup.teardown(self.setup.digest)

    def test_unexpected_logs_or_uploads_hold_the_slot(self):
        controller = self.controller()
        controller.submit(self.port)
        self.cloud.run()
        self.cloud.streams = [dict(logStreamName=self.cloud.build['id'].split(':')[1])]
        self.cloud.uploads = [dict(UploadId='partial')]
        pending = controller.recover(self.port)
        self.assertEqual(pending['pending'], ['uploads', 'logs'])
        self.assertIsNone(pending['result'])
        self.cloud.streams, self.cloud.uploads = [], []
        self.assertEqual(controller.recover(self.port)['status'], 'stopped')

    def test_drift_blocks_launch_and_foreign_ownership_blocks_recovery(self):
        controller = self.controller()
        for resource, change in [(self.cloud.live['project'], dict(projectVisibility='PUBLIC_READ')),
                                 (self.cloud.lifecycle, dict(Rules=[])),
                                 (self.cloud.versioning, dict(Status='Enabled')),
                                 (self.cloud.live['role']['Role'], dict(AssumeRolePolicyDocument={})),
                                 (self.cloud.policy, dict(PolicyDocument={}))]:
            with patch.dict(resource, change), self.assertRaisesRegex(ValueError, 'not ready'):
                controller.submit(self.connect())
        self.assertEqual((self.cloud.objects, controller.ledger.inspect('first')), ({}, None))
        controller.submit(self.port)
        self.cloud.run()
        with patch.dict(self.cloud.lifecycle, dict(Rules=[])):  # drift alone must not strand cleanup
            self.connect().owned(controller.setup_digest)
        for fault in [patch.object(self.cloud, 'account', '2' * 12),
                      patch.dict(self.cloud.live['bucket'], dict(TagSet=[])),
                      patch.dict(self.cloud.found, dict(Tags=[]))]:
            with fault, self.assertRaises(ValueError):
                controller.recover(self.connect(), cancel=True, force=True)
        self.assertEqual((self.cloud.count('stop-build'), self.cloud.count('delete-object')), (0, 0))
        self.assertEqual(controller.ledger.inspect('first')['status'], 'accepted')

    def test_object_bytes_travel_by_file(self):
        reply = Mock(returncode=0, stdout='{}')
        with patch.dict(provision.GATE, OPEN), patch('subprocess.run', return_value=reply) as run:
            aws = provision.Aws('operator', 'us-east-1')
            aws('s3api', 'put-object', body='/private/input', Key='k')
            aws('s3api', 'get-object', outfile='/private/result', Key='k')
        put, get = (call.args[0] for call in run.call_args_list)
        self.assertEqual(put[-4:], ['--cli-input-json', '{"Key":"k"}', '--body', '/private/input'])
        self.assertEqual(get[-3:], ['--cli-input-json', '{"Key":"k"}', '/private/result'])


if __name__ == '__main__':
    unittest.main()
