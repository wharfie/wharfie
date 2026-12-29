"""Diagnostic I/O failures must not alter proof or child/cleanup authority."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ops
import template
from test_supervisor import supervisor, MemoryEvidenceClient, absence_files


class DiagnosticIsolationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='wharfie-diagnostic-isolation-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        root_patch = patch.object(supervisor, 'ROOT', self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        supervisor.STOP.clear()
        supervisor.STOP_REASON = None
        supervisor.STOP_RECORD = None
        self.addCleanup(supervisor.STOP.clear)
        self.config = {'campaignId': 'fixture-campaign', 'specSha256': 'a' * 64,
                       'stopAt': time.time() + 80 * 3600, 'soakHours': 72,
                       'bucket': 'fixture-never-contacted'}
        self.client = MemoryEvidenceClient()
        self.campaign = supervisor.Campaign(
            self.config, supervisor.Evidence(self.config, self.client), 'fixture-no-real-token', creator=True)
        self.label = 'soak-aws'
        self.addCleanup(self.close_logs)

    def close_logs(self):
        logger = supervisor.logging.getLogger(self.label)
        for handler in list(logger.handlers):
            logger.removeHandler(handler)
            handler.close()

    def test_event_disk_failure_is_nonthrowing(self):
        with patch.object(supervisor, 'atomic_json', side_effect=OSError('fixture-full-disk')):
            self.assertFalse(self.campaign.event(self.label, 'child-started', pid=42))

    def test_first_post_spawn_failure_terminates_and_reaps_child(self):
        for missing_process in (False, True):
            with self.subTest(missing_process=missing_process):
                child = Mock(pid=4242, stdout=io.BytesIO())
                with patch.object(supervisor.subprocess, 'Popen', return_value=child), \
                     patch.object(self.campaign, 'event', side_effect=OSError('injected-event-failure')), \
                     patch.object(supervisor.os, 'killpg', side_effect=ProcessLookupError if missing_process else None) as kill:
                    with self.assertRaisesRegex(OSError, 'injected-event-failure'):
                        self.campaign.invoke(self.label, ['--resume'])
                kill.assert_called_once_with(4242, supervisor.signal.SIGTERM)
                child.wait.assert_called_once_with(timeout=900)
                self.assertTrue(child.stdout.closed)

    def test_stalled_health_export_cannot_delay_real_child_deadline_or_accumulate_workers(self):
        started, release = threading.Event(), threading.Event()
        calls = []
        def blocked():
            calls.append(1)
            started.set()
            release.wait(10)
        runner = self.root / 'runner.py'
        runner.write_text('import time\ntime.sleep(30)\n')
        self.campaign.deadline = time.time() + 0.25
        self.campaign.monotonic_deadline = time.monotonic() + 0.25
        began = time.monotonic()
        with patch.object(self.campaign, 'export_controller', side_effect=blocked), \
             patch.object(supervisor, 'NODE', sys.executable), \
             patch.object(supervisor, 'RUNNER', str(runner)), \
             patch.object(supervisor, 'HARNESS', str(self.root)):
            try:
                self.assertEqual(self.campaign.invoke(self.label, ['--resume']), 124)
                self.assertLess(time.monotonic() - began, 4)
                self.assertTrue(started.is_set())
                worker = self.campaign.diagnostic_thread
                for _ in range(100):
                    self.assertFalse(self.campaign.schedule_diagnostics())
                self.assertIs(self.campaign.diagnostic_thread, worker)
                self.assertTrue(worker.daemon)
                self.assertEqual(calls, [1])
                events = supervisor.read_json(self.root / (self.label + '-observer.json'))['events']
                termination = next(item for item in events if item['event'] == 'child-term-requested')
                self.assertEqual(termination['reason'], 'operation-deadline')
                self.assertEqual(events[-1]['exitCode'], -15)
            finally:
                release.set()
                if self.campaign.diagnostic_thread:
                    self.campaign.diagnostic_thread.join(2)

    def test_optional_log_export_failure_preserves_required_manifest(self):
        run = supervisor.safe_relative_run(self.label)
        run.mkdir(parents=True)
        supervisor.atomic_json(run / 'report.json', {'status': 'passed'})
        self.campaign.event(self.label, 'child-exited', exitCode=0)
        self.client.fail_once_suffix = '/observer.json'
        with patch.object(self.campaign, 'export_logs', side_effect=OSError('fixture-log-failure')):
            self.campaign.export_run(self.label)
        manifest = json.loads(self.client.objects['fixture-campaign/runs/soak-aws/export.json'])
        self.assertEqual([entry['key'] for entry in manifest['files']],
                         ['fixture-campaign/runs/soak-aws/report.json'])
        self.assertEqual(manifest['optionalDiagnosticsUnavailable'], ['observer.json', 'diagnostics.tar.gz'])

    def test_guest_maintenance_export_failure_preserves_required_manifest(self):
        run = supervisor.safe_relative_run(self.label)
        run.mkdir(parents=True)
        supervisor.atomic_json(run / 'report.json', {'status': 'passed'})
        supervisor.atomic_json(run / 'guest-maintenance.json', {'status': 'unavailable'})
        self.client.fail_once_suffix = '/guest-maintenance.json'
        self.campaign.export_run(self.label)
        manifest = json.loads(self.client.objects['fixture-campaign/runs/soak-aws/export.json'])
        self.assertIn('guest-maintenance.json', manifest['optionalDiagnosticsUnavailable'])
        self.assertIn('fixture-campaign/runs/soak-aws/report.json', [entry['key'] for entry in manifest['files']])

    def test_required_report_failure_still_prevents_manifest(self):
        run = supervisor.safe_relative_run(self.label)
        run.mkdir(parents=True)
        supervisor.atomic_json(run / 'report.json', {'status': 'passed'})
        self.client.fail_once_suffix = '/report.json'
        with self.assertRaisesRegex(RuntimeError, 'injected-export-failure'):
            self.campaign.export_run(self.label)
        self.assertNotIn('fixture-campaign/runs/soak-aws/export.json', self.client.objects)

    def test_finish_exports_terminal_summary_without_waiting_for_health(self):
        started, release = threading.Event(), threading.Event()
        def blocked():
            started.set()
            release.wait(10)
            raise OSError('fixture-diagnostic-failure')
        with patch.object(self.campaign, 'export_controller', side_effect=blocked):
            try:
                began = time.monotonic()
                self.assertEqual(self.campaign.finish(), 0)
                self.assertLess(time.monotonic() - began, 1)
                self.assertTrue(started.wait(1))
                summary = json.loads(self.client.objects['fixture-campaign/supervisor.json'])
                self.assertEqual(summary['status'], 'failed')
                self.assertTrue(self.campaign.diagnostic_thread.is_alive())
            finally:
                release.set()
                self.campaign.diagnostic_thread.join(2)

    def operator_fixture(self, diagnostics):
        operator = ops.Operator.__new__(ops.Operator)
        operator.ownership = {'guestDeploymentIds': []}
        operator.root, operator.config = self.root, {**self.config, 'operationsFiles': {
            name: ops.sha256(ops.HERE / name) for name in [
                *template.RUNTIME_FILES, 'wharfie-soak.service', 'policy.py', 'template.py', 'ops.py']}}
        operator.identity = Mock()
        operator.delete_controller = Mock()
        files = {'fixture-campaign/runs/soak-aws/' + name: json.dumps(value).encode()
                 for name, value in absence_files('aws').items()}
        manifest = {'campaignId': 'fixture-campaign', 'label': self.label, 'files': [
            {'key': key, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
            for key, data in files.items()]}
        manifest['files'].append({'key': 'fixture-campaign/runs/soak-aws/diagnostics.tar.gz',
                                  'size': 42, 'sha256': 'b' * 64})
        summary = {**self.config, 'status': 'failed', 'runs': {
            self.label: {'cleanupVerifiedAbsent': True, 'proofExported': True}}}
        def remote(suffix, optional=False):
            if suffix == 'supervisor.json':
                return summary
            if suffix.endswith('/export.json'):
                return manifest
            self.assertEqual(suffix, 'supervisor-diagnostics.json')
            self.assertTrue(optional)
            if isinstance(diagnostics, Exception):
                raise diagnostics
            return diagnostics
        def aws(service, action, request, **options):
            if action == 'list-objects-v2':
                self.assertEqual(options['extra'], ('--no-paginate',))
                keys = [key for key in self.client.objects if key.startswith(request['Prefix'])]
                return {'KeyCount': len(keys[:1]), 'IsTruncated': len(keys) > 1,
                        'Contents': [{'Key': key} for key in keys[:1]]}
            self.assertEqual((service, action), ('s3api', 'get-object'))
            if request['Key'] not in files:
                # A corrupt downloaded diagnostic must not become evidence.
                Path(options['extra'][0]).write_bytes(b'corrupt diagnostic')
                return {}
            Path(options['extra'][0]).write_bytes(files[request['Key']])
            return {}
        operator.remote_json, operator.aws = remote, Mock(side_effect=aws)
        return operator

    def campaign_operator(self):
        operator = self.operator_fixture(None)
        def remote(suffix, optional=False):
            data = self.client.objects.get('fixture-campaign/' + suffix)
            if data is None:
                if optional:
                    return None
                raise ops.AwsError('s3api', 'get-object', 254)
            return json.loads(data)
        original = operator.aws
        def download(service, action, request, **options):
            if action != 'get-object':
                return original(service, action, request, **options)
            self.assertEqual(service, 's3api')
            Path(options['extra'][0]).write_bytes(self.client.objects[request['Key']])
            return {}
        operator.remote_json, operator.aws = remote, download
        return operator

    def refused_soak(self):
        self.campaign.deadline = time.time() + 72 * 3600
        with patch.object(self.campaign, 'invoke') as invoke:
            result = self.campaign.run_one(self.label)
        invoke.assert_not_called()
        self.assertIs(result['neverLaunched'], True)
        self.assertEqual(result['status'], 'failed')
        self.assertNotIn('proofExported', result)
        self.assertEqual(self.campaign.finish(), 0)
        self.campaign.diagnostic_thread.join(2)
        return self.campaign_operator()

    def test_prelaunch_refusal_survives_replay_and_allows_audited_teardown(self):
        operator = self.refused_soak()
        replay = supervisor.Campaign(self.config, self.campaign.evidence, None, creator=False)
        with patch.object(replay, 'invoke') as invoke:
            self.assertEqual(replay.run(), 0)
            with self.assertRaisesRegex(RuntimeError, 'repair-requires-launched-run'):
                replay.repair_cleanup(self.label)
        replay.diagnostic_thread.join(2)
        invoke.assert_not_called()
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
            operator.teardown()
        self.assertEqual(ops.read_json(self.root / 'collection.json')['files'], [])
        self.assertEqual(replay.state['status'], 'failed')
        operator.delete_controller.assert_called_once_with(allowed_guest_ids=set())

    def test_credential_refusal_still_collects_and_audits_the_launched_rehearsal(self):
        self.config.update(controllerIpv4='192.0.2.15', sourceCommit='b' * 40)
        label = 'rehearsal-aws'
        run_dir = supervisor.safe_relative_run(label)
        run_dir.mkdir(parents=True)
        for name, value in absence_files('aws').items():
            supervisor.atomic_json(run_dir / name, value)
        supervisor.atomic_json(run_dir / 'soak-progress.json', {'complete': True})
        self.campaign.token_source = Mock(side_effect=TimeoutError('private failure'))
        with patch.object(supervisor.subprocess, 'Popen') as popen:
            self.assertEqual(self.campaign.run(), 0)
        self.campaign.diagnostic_thread.join(2)
        popen.assert_not_called()
        summary = self.campaign.state
        self.assertEqual(summary['status'], 'failed')
        self.assertEqual(summary['runs'][label]['status'], 'passed')
        self.assertIs(summary['runs']['rehearsal-hetzner']['neverLaunched'], True)
        self.assertNotIn('private failure', json.dumps(summary))
        operator = self.campaign_operator()
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
            operator.teardown()
        operator.delete_controller.assert_called_once_with(allowed_guest_ids=None)
        (self.root / 'collected' / label / 'retirement.json').unlink()
        with self.assertRaisesRegex(RuntimeError, 'independent-guest-audit-not-absent'):
            operator.teardown()
        operator.delete_controller.assert_called_once_with(allowed_guest_ids=None)

    def test_guest_maintenance_reaches_the_collected_review_directory(self):
        label = 'rehearsal-aws'
        run_dir = supervisor.safe_relative_run(label)
        run_dir.mkdir(parents=True)
        files = absence_files('aws')
        for name, value in files.items():
            supervisor.atomic_json(run_dir / name, value)
        supervisor.atomic_json(run_dir / 'soak-progress.json', {'complete': True})
        # The runner writes indented JSON; the exact bytes must survive.
        receipt = (json.dumps({'kind': 'wharfie.live-deployment.guest-maintenance',
                               'runId': 'fixture-run', 'status': 'unavailable',
                               'reason': 'command-failed'}, indent=2) + '\n').encode()
        (run_dir / 'guest-maintenance.json').write_bytes(receipt)
        self.assertEqual(self.campaign.run_one(label)['status'], 'passed')
        operator = self.refused_soak()
        operator.ownership = {'guestDeploymentIds': [files['run.json']['deploymentInstanceId']],
                              'pendingGuestDeploymentIds': []}
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        collected = self.root / 'collected' / label / 'guest-maintenance.json'
        self.assertEqual(collected.read_bytes(), receipt)
        self.assertIn((label, 'guest-maintenance.json', hashlib.sha256(receipt).hexdigest()),
                      [(entry['label'], entry['name'], entry['sha256'])
                       for entry in ops.read_json(self.root / 'collection.json')['files']])
        self.client.objects['fixture-campaign/runs/' + label + '/guest-maintenance.json'] = b'corrupt'
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
            operator.teardown()
        self.assertFalse(collected.exists())
        self.assertIn(label + '/guest-maintenance.json',
                      ops.read_json(self.root / 'collection.json')['optionalDiagnosticsUnavailable'])

    def test_any_local_approval_entry_contradicts_a_prelaunch_refusal(self):
        operator = self.refused_soak()
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        receipt = self.root / (self.label + '-approval.json')
        for data in (b'{"campaignId":"fixture-campaign"}', b'{', None):
            with self.subTest(data=data):
                if data is None:
                    receipt.symlink_to(self.root / 'missing')
                else:
                    receipt.write_bytes(data)
                for action in (operator.collect, operator.teardown):
                    with self.assertRaisesRegex(RuntimeError, 'invalid-never-launched-evidence'):
                        action()
                receipt.unlink()
        operator.delete_controller.assert_not_called()

    def test_never_launched_aws_rehearsal_refuses_pending_or_authorized_ownership(self):
        supervisor.request_stop('signal-SIGTERM', 15)
        self.assertEqual(self.campaign.run(), 0)
        self.campaign.diagnostic_thread.join(2)
        self.assertTrue(self.campaign.state['runs']['rehearsal-aws']['neverLaunched'])
        operator = self.campaign_operator()
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        for field in ('guestDeploymentIds', 'pendingGuestDeploymentIds'):
            with self.subTest(field=field):
                operator.ownership = {'guestDeploymentIds': [], field: ['wsnd1_' + 'A' * 43]}
                for action in (operator.collect, operator.teardown):
                    with self.assertRaisesRegex(ops.Refusal, 'conflicting-never-launched-evidence'):
                        action()
        operator.delete_controller.assert_not_called()

    def test_never_launched_soak_refuses_unattributed_ids_even_without_approval(self):
        operator = self.refused_soak()
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        for field in ('guestDeploymentIds', 'pendingGuestDeploymentIds'):
            for ids in (['wsnd1_' + 'A' * 43], ['wsnd1_' + 'B' * 43], None, 'invalid'):
                with self.subTest(field=field, ids=ids):
                    operator.ownership = {'guestDeploymentIds': [], field: ids}
                    for action in (operator.collect, operator.teardown):
                        with self.assertRaises(ops.Refusal):
                            action()
        operator.delete_controller.assert_not_called()

    def refused_soak_after_rehearsal(self):
        label = 'rehearsal-aws'
        directory = supervisor.safe_relative_run(label)
        directory.mkdir(parents=True)
        files = absence_files('aws')
        for name, value in files.items():
            supervisor.atomic_json(directory / name, value)
        supervisor.atomic_json(directory / 'soak-progress.json', {'complete': True})
        self.assertEqual(self.campaign.run_one(label)['status'], 'passed')
        operator = self.refused_soak()
        rehearsal = files['run.json']['deploymentInstanceId']
        return operator, rehearsal

    def test_refused_soak_allows_only_the_hash_listed_aws_rehearsal_id(self):
        operator, rehearsal = self.refused_soak_after_rehearsal()
        other = 'wsnd1_' + 'A' * 42 + 'E'
        matching = {'guestDeploymentIds': [rehearsal], 'pendingGuestDeploymentIds': [rehearsal]}
        operator.ownership = matching
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
            operator.teardown()
        operator.delete_controller.assert_called_once_with(allowed_guest_ids={rehearsal})
        operator.delete_controller.reset_mock()
        for field in matching:
            for ids in ([other], [rehearsal, other], [rehearsal, rehearsal]):
                with self.subTest(field=field, ids=ids):
                    operator.ownership = {**matching, field: ids}
                    for action in (operator.collect, operator.teardown):
                        with self.assertRaises(ops.Refusal):
                            action()
        # A matching file left by the previous collection is no authority.
        operator.ownership = matching
        key = 'fixture-campaign/runs/rehearsal-aws/export.json'
        export = json.loads(self.client.objects[key])
        export['files'] = [item for item in export['files'] if not item['key'].endswith('/retirement.json')]
        self.client.objects[key] = json.dumps(export).encode()
        with self.assertRaisesRegex(ops.Refusal, 'conflicting-never-launched-evidence'):
            operator.collect()
        operator.delete_controller.assert_not_called()

    def deletion_fixture(self, operator):
        """Exercise the real deletion gate, stopping at the first fake delete request."""
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        del operator.delete_controller
        operator.ownership.update(stackId='fixture-stack', outputs={}, controllerVolumeIds=['vol-test'])
        original = operator.aws
        def aws(service, action, request, **options):
            if (service, action) == ('cloudformation', 'delete-stack'):
                raise RuntimeError('fixture-delete-dispatched')
            return original(service, action, request, **options)
        operator.aws = Mock(side_effect=aws)

    def stack_with_ids(self, *values):
        return {'StackStatus': 'UPDATE_COMPLETE', 'Parameters': [
            {'ParameterKey': 'GuestDeploymentIds', 'ParameterValue': value} for value in values]}

    def test_never_launched_rehearsal_reconciles_stack_even_with_empty_local_ids(self):
        supervisor.request_stop('signal-SIGTERM', 15)
        self.assertEqual(self.campaign.run(), 0)
        self.campaign.diagnostic_thread.join(2)
        operator = self.campaign_operator()
        self.deletion_fixture(operator)
        empty = self.stack_with_ids('UNAUTHORIZED')
        authorized = self.stack_with_ids('wsnd1_' + 'A' * 43)
        for stacks in ([authorized], [empty, authorized], [self.stack_with_ids()],
                       [self.stack_with_ids('UNAUTHORIZED', 'UNAUTHORIZED')],
                       [self.stack_with_ids('wsnd1_' + 'B' * 43)], [self.stack_with_ids(None)]):
            with self.subTest(stacks=stacks):
                operator.stack = Mock(side_effect=stacks)
                with self.assertRaises(ops.Refusal):
                    operator.teardown()
                self.assertFalse(any(call.args[1] == 'delete-stack' for call in operator.aws.call_args_list))
        operator.stack = Mock(return_value=empty)
        with self.assertRaisesRegex(RuntimeError, 'fixture-delete-dispatched'):
            operator.teardown()

    def test_never_launched_soak_checks_stack_against_retired_rehearsal_at_delete(self):
        operator, rehearsal = self.refused_soak_after_rehearsal()
        self.deletion_fixture(operator)
        other = 'wsnd1_' + 'A' * 42 + 'E'
        matching = self.stack_with_ids(rehearsal)
        for value in (other, rehearsal + ',' + other):
            with self.subTest(value=value):
                operator.stack = Mock(side_effect=[matching, self.stack_with_ids(value)])
                with self.assertRaisesRegex(ops.Refusal, 'conflicting-never-launched-evidence'):
                    operator.teardown()
                self.assertFalse(any(call.args[1] == 'delete-stack' for call in operator.aws.call_args_list))
        operator.stack = Mock(return_value=matching)
        with self.assertRaisesRegex(RuntimeError, 'fixture-delete-dispatched'):
            operator.teardown()

    def test_missing_export_needs_exact_uncontradicted_prelaunch_evidence(self):
        operator = self.refused_soak()
        key = 'fixture-campaign/supervisor.json'
        original = self.client.objects[key]
        for change in (None, {'neverLaunched': 1}, {'provider': 'hetzner'}, {'label': 'rehearsal-aws'},
                       {'status': 'passed'}, {'proofExported': True}, {'observerExitCode': 1},
                       {'manualInventoryRequired': True}, {'failureReason': 'outcome-not-saved'}):
            with self.subTest(change=change):
                summary = json.loads(original)
                outcome = summary['runs'][self.label]
                if change is None:
                    outcome.pop('neverLaunched')
                else:
                    outcome.update(change)
                self.client.objects[key] = json.dumps(summary).encode()
                with self.assertRaises((ops.Refusal, ops.AwsError)):
                    operator.collect()
                self.assertFalse((self.root / 'collection.json').exists())
        self.client.objects[key] = original
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        for conflict in ('runs/soak-aws/recovery.tar.gz', 'gates/soak-aws/request.json'):
            self.client.objects['fixture-campaign/' + conflict] = b'{}'
            for action in (operator.collect, operator.teardown):
                with self.assertRaisesRegex(RuntimeError, 'conflicting-never-launched-evidence'):
                    action()
            del self.client.objects['fixture-campaign/' + conflict]
        operator.aws = Mock(return_value={})
        with self.assertRaisesRegex(RuntimeError, 'conflicting-never-launched-evidence'):
            operator.teardown()
        operator.delete_controller.assert_not_called()

    def test_missing_failed_or_foreign_optional_diagnostics_do_not_block_collect_or_teardown(self):
        for diagnostics in (None, OSError('fixture-download-failure'), {'campaignId': 'foreign'}):
            with self.subTest(diagnostics=type(diagnostics).__name__):
                operator = self.operator_fixture(diagnostics)
                with contextlib.redirect_stdout(io.StringIO()):
                    operator.collect()
                    operator.teardown()
                collection = ops.read_json(self.root / 'collection.json')
                self.assertIsNone(collection['diagnosticsSha256'])
                self.assertEqual(len(collection['files']), 3)
                self.assertEqual(collection['optionalDiagnosticsUnavailable'],
                    ['soak-aws/diagnostics.tar.gz', 'supervisor-diagnostics.json'])
                self.assertFalse((self.root / 'collected/soak-aws/diagnostics.tar.gz').exists())
                operator.delete_controller.assert_called_once_with(allowed_guest_ids=None)

    def test_present_valid_health_diagnostics_are_hashed(self):
        operator = self.operator_fixture({'campaignId': 'fixture-campaign', 'diskAvailableBytes': 1})
        with contextlib.redirect_stdout(io.StringIO()):
            operator.collect()
        collection = ops.read_json(self.root / 'collection.json')
        self.assertEqual(collection['diagnosticsSha256'],
                         ops.sha256(self.root / 'collected/supervisor-diagnostics.json'))

    def test_required_download_failure_blocks_collection_and_teardown_authority(self):
        operator = self.operator_fixture(None)
        operator.aws = Mock(side_effect=OSError('fixture-required-download-failure'))
        with self.assertRaisesRegex(OSError, 'fixture-required-download-failure'):
            operator.collect()
        self.assertFalse((self.root / 'collection.json').exists())
        operator.delete_controller.assert_not_called()


if __name__ == '__main__':
    unittest.main()
