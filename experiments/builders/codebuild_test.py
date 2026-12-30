"""Offline CodeBuild protocol fixtures. No cloud SDK, setup or credentials."""

from copy import deepcopy
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from codebuild import CodeBuild
from dispatch import decode, encode
from worker import FIXTURE, MIB, TARGET


CLIENT = Path(__file__).resolve().parent / 'client/target/debug/wharfie-builder'


class Protocol(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.state = root / '.wharfie-builder'
        self.state.mkdir(mode=0o700)
        profile = dict(destination='111111111111/us-east-1', image='b' * 64, target=TARGET,
                       max_seconds=300, max_bytes=MIB, micros_per_second=2)
        self.config = dict(supervisor='a' * 64, project='fixture', bucket='fixture-input',
                           slots=1, allowance=1200, minimum=60, quantum=60)
        (self.state / 'serverless.json').write_bytes(encode(profile))
        (self.state / 'codebuild.json').write_bytes(encode(self.config))
        app = root / 'app'
        shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
        for key in ('first', 'second'):
            subprocess.check_call([CLIENT, 'check', '--remote', '--for-dispatch', '--submission', key],
                                  cwd=app, env={'HOME': str(root), 'PATH': ''}, stdout=subprocess.DEVNULL)
        self.port = Mock()
        self.port.start_build.side_effect = self.start

    def controller(self, key='first', **kwargs):
        instance = CodeBuild(self.state, key, **kwargs)
        self.addCleanup(instance.ledger.db.close)
        return instance

    def start(self, **params):
        self.assertEqual(params['autoRetryLimitOverride'], 0)
        self.assertEqual(params['timeoutInMinutesOverride'], 5)
        self.assertEqual(params['queuedTimeoutInMinutesOverride'], 5)
        self.assertEqual(self.port.put_once.call_args.args[1], params['idempotencyToken'] + '/input')
        self.build = dict(id='fixture:one', arn='arn:aws:codebuild:us-east-1:111111111111:build/fixture:one',
                          projectName='fixture', buildComplete=False, buildStatus='IN_PROGRESS',
                          queuedTimeoutInMinutes=5, timeoutInMinutes=5,
                          environment=dict(image=params['imageOverride'], type='LINUX_CONTAINER',
                                           computeType='BUILD_GENERAL1_MEDIUM',
                                           environmentVariables=params['environmentVariablesOverride']))
        self.port.list_builds_for_project.return_value = dict(ids=['fixture:one'])
        self.port.batch_get_builds.return_value = dict(builds=[self.build])
        return dict(build=self.build)

    def test_preview_does_not_create_a_budget_or_transfer(self):
        controller = self.controller(preview_only=True)
        self.assertEqual(controller.preview()['maxComputeMicros'], 600)
        with self.assertRaises(ValueError):
            controller.submit(self.port)
        self.assertFalse((self.state / 'codebuild.sqlite').exists())
        self.assertEqual(self.port.mock_calls, [])

    def test_seeded_serverless_preview_requires_the_registered_digest(self):
        seed = 'd' * 64
        subprocess.check_call([CLIENT, 'check', '--remote', '--for-dispatch', '--seed', seed,
                               '--submission', 'seeded'], cwd=self.state.parent / 'app',
                              env={'HOME': str(self.state.parent), 'PATH': ''}, stdout=subprocess.DEVNULL)
        with self.assertRaises(ValueError):
            self.controller('seeded', preview_only=True)
        (self.state / 'codebuild.json').write_bytes(encode(dict(self.config, seed=seed)))
        self.assertEqual(self.controller('seeded', preview_only=True).preview()['seed'], seed)

    def test_lost_start_beyond_token_lifetime_and_independent_stop(self):
        first = self.controller()

        def lost(**params):
            self.start(**params)
            raise TimeoutError

        self.port.start_build.side_effect = lost
        with self.assertRaises(TimeoutError):
            first.submit(self.port)
        self.assertEqual(first.submit(self.port)['status'], 'unknown')
        self.port.start_build.assert_called_once()
        self.port.put_once.assert_called_once()
        inventory = self.port.list_builds_for_project
        inventory.side_effect = [dict(ids=[]), dict(ids=[], nextToken='later'), dict(ids=['fixture:one'])]
        with patch('time.time', return_value=first.plan['expires'] + 3600):
            recovered = self.controller()
            with self.assertRaisesRegex(ValueError, 'missing or ambiguous'):
                recovered.recover(self.port)
            row = recovered.recover(self.port, cancel=True)
        inventory.assert_called_with(projectName='fixture', nextToken='later')
        inventory.side_effect = None
        self.port.stop_build.assert_called_once_with(id='fixture:one')
        self.assertEqual((row['status'], row['micros']), ('accepted', 600))
        self.build.update(buildComplete=True, buildStatus='STOPPED')
        proof = dict(arn=self.build['arn'], dispatch=row['dispatch'], stopped=True,
                     objects=[], uploads=[], logs=[])
        for wrong in [dict(stopped=False), dict(dispatch='stale'), dict(uploads=['incomplete']),
                      dict(objects=['input']), dict(logs=['stream'])]:
            self.port.inventory.return_value = proof | wrong
            with self.assertRaisesRegex(ValueError, 'unconfirmed'):
                recovered.recover(self.port)
        with self.assertRaisesRegex(ValueError, 'slot'):
            self.controller('second').submit(self.port)
        self.port.inventory.return_value = proof
        self.assertEqual(recovered.recover(self.port)['status'], 'stopped')
        self.assertEqual(recovered.recover(self.port)['micros'], 600)
        self.port.start_build.assert_called_once()

    def test_wrong_or_duplicate_inventory_never_authorizes_stop(self):
        controller = self.controller()
        controller.submit(self.port)
        bad = deepcopy(self.build)
        bad['environment']['image'] = 'another-image'
        other = dict(self.build, id='fixture:two', arn=self.build['arn'].replace(':one', ':two'))
        for ids, builds in [(['fixture:one'], [bad]), (['fixture:one'], []),
                            (['fixture:one', 'fixture:two'], [self.build, other])]:
            self.port.list_builds_for_project.return_value = dict(ids=ids)
            self.port.batch_get_builds.return_value = dict(builds=builds)
            with self.assertRaises(ValueError):
                controller.recover(self.port, cancel=True)
        self.port.stop_build.assert_not_called()
        self.port.inventory.assert_not_called()

    def test_reject_reserved_batch_debug_and_retry_builds(self):
        controller = self.controller()
        controller.submit(self.port)
        for change in [dict(buildBatchArn='batch'), dict(autoRetryConfig=dict(autoRetryNumber=1)),
                       dict(debugSession=dict(sessionEnabled=True)),
                       dict(environment=dict(self.build['environment'], fleet=dict(fleetArn='reserved')))]:
            self.port.batch_get_builds.return_value = dict(builds=[self.build | change])
            with self.assertRaisesRegex(ValueError, 'unverified CodeBuild identity'):
                controller.recover(self.port, cancel=True)
        self.port.stop_build.assert_not_called()
        self.port.inventory.assert_not_called()

    def test_staging_interruption_keeps_the_reservation_and_policy(self):
        first = self.controller()
        self.port.put_once.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            first.submit(self.port)
        self.assertEqual(self.controller().submit(self.port)['status'], 'unknown')
        self.port.put_once.assert_called_once()
        self.port.start_build.assert_not_called()
        config = self.state / 'codebuild.json'
        config.write_bytes(encode(dict(decode(config.read_bytes()), project='elsewhere')))
        with self.assertRaisesRegex(ValueError, 'policy differs'):
            self.controller()

    def test_cancel_during_staging_fences_a_later_start(self):
        """A cancel that finds no build yet must not let the staged upload launch one."""
        first = self.controller()

        def staging(*_):
            self.port.list_builds_for_project.return_value = dict(ids=[])
            with self.assertRaisesRegex(ValueError, 'missing or ambiguous'):
                self.controller().recover(self.port, cancel=True)

        self.port.put_once.side_effect = staging
        try:
            first.submit(self.port)
        except ValueError as error:
            self.assertIn('cancelled during staging', str(error))
        self.port.put_once.assert_called_once()
        self.port.start_build.assert_not_called()
        self.assertEqual(first.ledger.inspect('first')['status'], 'unknown')


if __name__ == '__main__':
    unittest.main()
