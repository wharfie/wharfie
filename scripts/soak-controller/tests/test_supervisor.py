"""Local-only supervisor regressions: no SDK, network, or real credentials."""
import contextlib
import hashlib
import inspect
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
import sys
from unittest.mock import Mock, patch


MODULE_PATH = Path(__file__).resolve().parents[1] / 'supervisor.py'
ROOT_DIR = MODULE_PATH.parent


def ops_latch_parent():
    return REAL_RUNTIME_LATCH.parent
SPEC = importlib.util.spec_from_file_location('supervisor_under_test', MODULE_PATH)
supervisor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(supervisor)
REAL_RUNTIME_LATCH = supervisor.RUNTIME_LATCH
TOKEN = 'fixture-hetzner-token-not-a-real-credential'
LABELS_FOR_TEST = ('rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner')


def absence_files(provider, run=None):
    """Model the runner's durable removal authority after a successful audit."""
    run = run or {'provider': provider, 'runId': 'fixture-run', 'deploymentId': 'acceptance-fixture-run',
                  'placement': 'us-east-2' if provider == 'aws' else 'fsn1',
                  'applyAttempted': True, 'deploymentInstanceId': 'wsnd1_' + 'A' * 43}
    binding = {key: run[key] for key in ('runId', 'deploymentId', 'deploymentInstanceId', 'provider')}
    binding['runStateId'] = supervisor.run_state_id(run)
    roles = (('instance', 'rootVolume', 'securityGroup') if run['provider'] == 'aws'
             else ('firewall', 'primaryIp', 'server'))
    cleanup = {'kind': 'wharfie.live-deployment.cleanup', 'schemaVersion': 1, 'status': 'absent',
               'reason': None, 'provider': run['provider'], 'deploymentInstanceId': run['deploymentInstanceId'],
               'resources': [{'role': role, 'status': 'absent'} for role in roles],
               'inventory': [{'role': role, 'status': 'absent', 'count': 0} for role in roles]}
    return {'run.json': run,
            'retirement.json': {'format': 'wharfie.live-deployment.retirement.v1',
                                'binding': binding, 'cleanup': cleanup},
            'report.json': {'status': 'passed', 'workspaceRemoved': True, 'provider': provider, 'cleanup': cleanup}}


def retire(run_dir):
    files = absence_files(run_dir.name.split('-')[-1], supervisor.read_json(run_dir / 'run.json'))
    supervisor.atomic_json(run_dir / 'retirement.json', files['retirement.json'])
    return files['report.json']['cleanup']


class MemoryBody(io.BytesIO):
    def iter_chunks(self, size):
        while chunk := self.read(size):
            yield chunk


class MemoryEvidenceClient:
    """Exercise real evidence hashing/readback against an in-memory transport."""
    def __init__(self):
        self.objects = {}
        self.puts = []
        self.gets = []
        self.fail_once_suffix = None

    def put_object(self, **request):
        key = request['Key']
        self.puts.append(key)
        if self.fail_once_suffix and key.endswith(self.fail_once_suffix):
            self.fail_once_suffix = None
            raise RuntimeError('injected-export-failure')
        data = request['Body'].read()
        if len(data) != request['ContentLength']:
            raise AssertionError('incorrect content length')
        if request['ServerSideEncryption'] != 'AES256':
            raise AssertionError('missing archive encryption request')
        if hashlib.sha256(data).hexdigest() != request['Metadata']['sha256']:
            raise AssertionError('incorrect evidence digest')
        self.objects[key] = data
        return {}

    def get_object(self, **request):
        self.gets.append(request['Key'])
        return {'Body': MemoryBody(self.objects[request['Key']])}


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='wharfie-supervisor-test-')
        self.addCleanup(self.temporary.cleanup)
        self.parent = Path(self.temporary.name).resolve()
        self.root = self.parent / 'controller'
        self.root.mkdir(mode=0o700)
        self.root_patch = patch.object(supervisor, 'ROOT', self.root)
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)
        supervisor.STOP.clear()
        supervisor.STOP_REASON = None
        supervisor.STOP_RECORD = None
        self.addCleanup(supervisor.STOP.clear)
        self.config = {
            'campaignId': 'fixture-campaign',
            'specSha256': 'a' * 64,
            'sourceCommit': 'b' * 40,
            'stopAt': time.time() + 80 * 3600, 'soakHours': 72,
            'controllerIpv4': '192.0.2.15',
            'bucket': 'fixture-bucket-never-contacted',
        }
        self.client = MemoryEvidenceClient()
        self.evidence = supervisor.Evidence(self.config, self.client)
        # Any accidental child process or SDK entry is a test failure.
        self.process_patch = patch.object(
            supervisor.subprocess, 'Popen', side_effect=AssertionError('unexpected subprocess'))
        self.process_patch.start()
        self.addCleanup(self.process_patch.stop)
        self.addCleanup(self.close_logs)

    def close_logs(self):
        # Python caches named loggers across tests. Detach this fixture's
        # handlers before its temporary controller directory disappears.
        for label in LABELS_FOR_TEST:
            logger = supervisor.logging.getLogger(label)
            for handler in list(logger.handlers):
                if getattr(handler, 'baseFilename', None) == str(self.root / (label + '.log')):
                    logger.removeHandler(handler)
                    handler.close()

    def campaign(self, creator=True):
        # The first process for this state directory; restarts pass creator=False.
        campaign = supervisor.Campaign(self.config, self.evidence, TOKEN, creator=creator)
        def settle_diagnostics():
            if campaign.diagnostic_thread is not None:
                campaign.diagnostic_thread.join(2)
                self.assertFalse(campaign.diagnostic_thread.is_alive())
        self.addCleanup(settle_diagnostics)
        return campaign

    def test_waits_until_anchored_tick_without_launching_or_exporting_busy_work(self):
        campaign = self.campaign()
        label = 'soak-aws'
        clock = [time.time()]
        began = clock[0]
        campaign.monotonic_deadline = clock[0] + 76 * 3600
        started = int(clock[0] * 1000)
        self.write(supervisor.safe_relative_run(label) / 'soak.json', {
            'startedAt': started, 'endAt': started + 259200000, 'intervalMs': 900000,
            'completed': [{}], 'pending': None, 'complete': False,
        })
        waits = []
        def wait(seconds):
            waits.append(seconds)
            clock[0] += seconds
        with patch.object(supervisor.time, 'time', side_effect=lambda: clock[0]), \
             patch.object(supervisor.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(supervisor.STOP, 'wait', side_effect=wait):
            campaign.wait_for_tick(label)
        self.assertAlmostEqual(clock[0], started / 1000 + 900)
        self.assertGreater(clock[0] - began, 899)
        self.assertTrue(waits and max(waits) <= 5)
        self.assertEqual(self.client.puts, [])

    def test_wait_interrupt_preserves_first_cancellation_reason(self):
        campaign = self.campaign()
        label = 'soak-aws'
        started = int(time.time() * 1000)
        self.write(supervisor.safe_relative_run(label) / 'soak.json', {
            'startedAt': started, 'endAt': started + 259200000, 'intervalMs': 900000,
            'completed': [{}], 'pending': None, 'complete': False,
        })
        def stop(_seconds):
            supervisor.request_stop('signal', 15)
            supervisor.request_stop('full-build-start-deadline')
        with patch.object(supervisor.STOP, 'wait', side_effect=stop):
            with self.assertRaisesRegex(RuntimeError, 'campaign-stop-during-wait'):
                campaign.wait_for_tick(label)
        self.assertEqual(supervisor.STOP_REASON['cause'], 'signal')
        self.assertEqual(supervisor.STOP_REASON['signal'], 15)

    @contextlib.contextmanager
    def signal_handlers(self):
        """Install the service's real handlers, self-pipe and watcher; restore after."""
        previous = {sig: signal.getsignal(sig) for sig in supervisor.SIGNAL_CAUSES}
        watcher = supervisor.install_signal_handlers()
        try:
            yield watcher
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
            read_fd, write_fd = supervisor.SIGNAL_PIPE
            supervisor.SIGNAL_PIPE = None
            supervisor.FIRST_SIGNAL = None
            os.close(write_fd)
            watcher.join(5)
            os.close(read_fd)

    def test_signal_handler_records_a_fixed_signal_reason(self):
        for signum, cause in ((signal.SIGTERM, 'signal-SIGTERM'), (signal.SIGINT, 'signal-SIGINT'),
                              (signal.SIGHUP, 'signal-SIGHUP')):
            with self.subTest(cause=cause), self.signal_handlers():
                supervisor.STOP.clear()
                supervisor.STOP_REASON = None
                supervisor.stop_for_signal(signum, None)
                self.assertTrue(supervisor.STOP.wait(5))
                self.assertEqual(supervisor.STOP_REASON['cause'], cause)
                self.assertEqual(supervisor.STOP_REASON['signal'], int(signum))
                # Only the first signal is the cause.
                supervisor.stop_for_signal(signal.SIGINT if signum != signal.SIGINT else signal.SIGTERM, None)
                self.assertEqual(supervisor.STOP_REASON['cause'], cause)
        self.assertIn('install_signal_handlers()', inspect.getsource(supervisor.main))

    def test_signal_during_full_build_wait_wins_before_watcher_runs(self):
        campaign = self.campaign()

        def run_one(label):
            if label != 'soak-aws':
                return {'status': 'passed'}
            supervisor.stop_for_signal(signal.SIGTERM)
            supervisor.STOP.wait(5)
            return {'status': 'failed'}

        with self.signal_handlers(), patch.object(supervisor, 'consume_signal'), \
             patch.object(campaign, 'run_one', side_effect=run_one), patch.object(supervisor.time, 'sleep'):
            self.assertEqual(campaign.run(), 0)
        summary = supervisor.read_json(campaign.state_path)
        self.assertEqual(summary['status'], 'failed')
        self.assertEqual(summary['stopReason']['cause'], 'signal-SIGTERM')
        self.assertEqual(summary['stopReason']['signal'], int(signal.SIGTERM))

    def test_signal_just_before_finish_is_reconciled_without_the_watcher(self):
        campaign = self.campaign()
        for label in LABELS_FOR_TEST:
            self.saved_outcome(campaign, label, passed=True, settled=True)
        with self.signal_handlers(), patch.object(supervisor, 'consume_signal'), \
             patch.object(campaign, 'settle_labels', side_effect=lambda _: supervisor.stop_for_signal(signal.SIGTERM)):
            self.assertEqual(campaign.conclude(), 0)
        summary = json.loads(self.client.objects['fixture-campaign/supervisor.json'])
        self.assertEqual(summary['status'], 'failed')
        self.assertEqual(summary['stopReason']['cause'], 'signal-SIGTERM')
        self.assertEqual(summary['stopReason']['signal'], int(signal.SIGTERM))

    def test_first_of_two_signals_before_consumption_is_the_cause(self):
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        # Non-blocking, so a handler that never wrote fails here instead of hanging.
        os.set_blocking(read_fd, False)
        with patch.object(supervisor, 'SIGNAL_PIPE', (read_fd, write_fd)):
            try:
                supervisor.stop_for_signal(signal.SIGINT, None)
                supervisor.stop_for_signal(signal.SIGTERM, None)
                # The watcher consumes only after both arrived.
                supervisor.consume_signal()
            finally:
                supervisor.FIRST_SIGNAL = None
        self.assertEqual(supervisor.STOP_REASON['cause'], 'signal-SIGINT')
        self.assertEqual(os.read(read_fd, 64), b'\0\0')

    def test_stop_is_set_before_its_record_is_written(self):
        # Writing may be slow (fsync); launches must already be inhibited.
        seen = []
        with patch.object(supervisor, 'write_stop_record', side_effect=lambda _reason: seen.append(supervisor.STOP.is_set())):
            supervisor.request_stop('full-build-start-deadline')
        self.assertEqual(seen, [True])

    def test_signal_handler_never_takes_the_stop_event_lock(self):
        # The handler can run while the main thread holds STOP's condition lock
        # inside Event.wait or Event.set; it must still return.
        script = (
            'import importlib.util, signal, sys\n'
            'spec = importlib.util.spec_from_file_location("s", sys.argv[1])\n'
            's = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)\n'
            's.install_signal_handlers()\n'
            'with s.STOP._cond:\n'
            '    s.stop_for_signal(signal.SIGTERM, None)\n'
            'print("handler-returned", flush=True)\n'
            'print(s.STOP.wait(5), s.STOP_REASON["cause"])\n')
        self.process_patch.stop()
        result = subprocess.run([sys.executable, '-c', script, str(MODULE_PATH)], capture_output=True,
                                text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), ['handler-returned', 'True', 'signal-SIGTERM'])

    def test_real_signal_during_a_main_thread_wait_stops_with_its_cause(self):
        campaign = self.campaign()
        label = 'rehearsal-aws'
        # The next tick is 5 s away, so a stop that never wakes the wait fails
        # this test quickly instead of hanging it.
        started = int(time.time() * 1000) - 900000 + 5000
        self.write(supervisor.safe_relative_run(label) / 'soak.json', {
            'startedAt': started, 'endAt': started + 2 * 900000 + 300000, 'intervalMs': 900000,
            'completed': [{}], 'pending': None, 'complete': False,
        })
        with self.signal_handlers():
            timer = threading.Timer(0.5, os.kill, (os.getpid(), signal.SIGTERM))
            timer.start()
            began = time.monotonic()
            try:
                with self.assertRaises(supervisor.CampaignStopped) as raised:
                    campaign.wait_for_tick(label)
            finally:
                timer.cancel()
        self.assertLess(time.monotonic() - began, 4)
        self.assertEqual(raised.exception.cause, 'signal-SIGTERM')
        # Persisted when observed, before any settlement.
        self.assertEqual(supervisor.read_json(campaign.state_path)['stopReason']['cause'], 'signal-SIGTERM')

    def running_rehearsal(self, label='rehearsal-aws'):
        run_dir = self.run_fixture(label)
        self.write(run_dir / 'report.json', {'status': 'running', 'workspaceRemoved': False,
                                             'cleanup': {'status': 'unknown'}})
        started = int(time.time() * 1000)
        self.write(run_dir / 'soak.json', {'startedAt': started, 'endAt': started + 3600000,
                                           'intervalMs': 900000, 'completed': [{}], 'pending': None,
                                           'complete': False})
        return run_dir

    def reset_process(self):
        """A fresh supervisor process: no stop requested in memory."""
        supervisor.STOP.clear()
        supervisor.STOP_REASON = None

    def finished_diagnostics(self, campaign):
        # finish() deliberately does not wait for its optional daemon. A real
        # restart cannot share the old process's writer or its temporary file.
        campaign.diagnostic_thread.join(5)
        self.assertFalse(campaign.diagnostic_thread.is_alive())
        return json.loads(self.client.objects['fixture-campaign/supervisor-diagnostics.json'])

    def test_signal_stop_reason_reaches_the_outcome_and_survives_a_restarted_run(self):
        # 2026-11-27: needrestart restarted the service during a soak wait. The
        # restarted supervisor finished again and erased the recorded reason.
        label = 'soak-aws'
        run_dir = self.running_rehearsal(label)
        campaign = self.campaign()
        saved_at_cleanup = []

        def clean(_label, _arguments, cleanup=False):
            self.assertTrue(cleanup)
            # The campaign cause is on disk before any cleanup or export.
            saved_at_cleanup.append(supervisor.read_json(campaign.state_path).get('stopReason'))
            self.cleanup_success(run_dir)
            return 0

        def signalled(_seconds):
            supervisor.request_stop('signal-SIGTERM', 15)

        with patch.object(campaign, 'export_observation'), \
             patch.object(campaign, 'invoke', side_effect=clean), \
             patch.object(supervisor.STOP, 'wait', side_effect=signalled):
            outcome = campaign.run_one(label)
        self.assertEqual(saved_at_cleanup[0]['cause'], 'signal-SIGTERM')
        self.assertEqual(outcome['status'], 'failed')
        self.assertEqual(outcome['failureType'], 'CampaignStopped')
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')
        self.assertTrue(outcome['cleanupVerifiedAbsent'])
        self.assertEqual(campaign.finish(), 0)
        self.assertTrue(self.finished_diagnostics(campaign)['processStopRequested'])
        first = supervisor.read_json(campaign.state_path)
        self.assertEqual(first['stopReason']['cause'], 'signal-SIGTERM')
        self.assertEqual(first['stopReason']['signal'], 15)

        # The restarted process was never asked to stop. It enters through run().
        self.reset_process()
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke:
            self.assertEqual(restarted.run(), 0)
        invoke.assert_not_called()
        diagnostics = self.finished_diagnostics(restarted)
        for summary in (supervisor.read_json(restarted.state_path),
                        json.loads(self.client.objects['fixture-campaign/supervisor.json'])):
            self.assertEqual(summary['stopReason'], first['stopReason'])
            self.assertEqual((summary['finishedAt'], summary['status']), (first['finishedAt'], 'failed'))
            self.assertEqual(summary['runs'], first['runs'])
            self.assertEqual(summary['replays'], 1)
        # The post-restart diagnostics keep the campaign cause.
        self.assertEqual(diagnostics['pid'], os.getpid())
        self.assertEqual(diagnostics['stopReason'], first['stopReason'])
        self.assertEqual(diagnostics['status'], 'failed')
        # The restarted process itself saw no stop; the campaign's cause is kept.
        self.assertFalse(diagnostics['processStopRequested'])
        self.assertNotIn('stopRequested', diagnostics)

    def test_terminal_campaign_restart_never_launches_a_missing_run(self):
        # Finished failed: rehearsals passed, the AWS soak failed with progress
        # and an unexported proof, and the Hetzner soak never started.
        campaign = self.campaign()
        for label in ('rehearsal-aws', 'rehearsal-hetzner'):
            self.saved_outcome(campaign, label, passed=True, settled=True)
        run_dir = self.run_fixture('soak-aws')
        self.cleanup_success(run_dir)
        campaign.state['runs']['soak-aws'] = {
            'provider': 'aws', 'label': 'soak-aws', 'status': 'failed', 'cleanupVerifiedAbsent': True,
            'proofExported': False, 'settlementAttempts': 1}
        campaign.state.update(status='failed', finishedAt=1795760500.0)
        campaign.save()
        restarted = self.campaign(creator=False)
        exports = []

        def slow_export(label, recovery=False):
            exports.append(label)
            time.sleep(0.5)

        with patch.object(restarted, 'invoke') as invoke, \
             patch.object(restarted, 'export_run', side_effect=slow_export):
            self.assertEqual(restarted.run(), 0)
        invoke.assert_not_called()
        self.assertEqual(exports, ['soak-aws'])
        state = supervisor.read_json(restarted.state_path)
        self.assertNotIn('soak-hetzner', state['runs'])
        self.assertFalse(supervisor.safe_relative_run('soak-hetzner').exists())
        self.assertEqual((state['status'], state['finishedAt']), ('failed', 1795760500.0))
        self.assertTrue(state['runs']['soak-aws']['proofExported'])

    def test_stop_latched_before_finish_survives_restart_and_allows_only_settlement(self):
        label = 'rehearsal-aws'
        run_dir = self.running_rehearsal(label)
        campaign = self.campaign()

        def dies_during_cleanup(_label, _arguments, cleanup=False):
            raise SystemExit(143)

        def interrupted(_seconds):
            supervisor.request_stop('signal-SIGINT', 2)

        # Restart before settlement completes: the process dies in cleanup.
        with patch.object(campaign, 'export_observation'), \
             patch.object(campaign, 'invoke', side_effect=dies_during_cleanup), \
             patch.object(supervisor.STOP, 'wait', side_effect=interrupted), \
             self.assertRaises(SystemExit):
            campaign.run_one(label)
        saved = supervisor.read_json(campaign.state_path)
        self.assertEqual(saved['stopReason']['cause'], 'signal-SIGINT')
        self.assertNotIn('finishedAt', saved)
        original = saved['stopReason']

        self.reset_process()
        restarted = self.campaign(creator=False)
        calls = []

        def clean(request_label, arguments, cleanup=False):
            calls.append((request_label, arguments, cleanup))
            self.cleanup_success(run_dir)
            return 0

        with patch.object(restarted, 'invoke', side_effect=clean):
            self.assertEqual(restarted.run(), 0)
        self.assertEqual(calls, [(label, ['--cleanup', str(run_dir)], True)])
        state = supervisor.read_json(restarted.state_path)
        # The first process's stop, not the restart's latched copy of it.
        self.assertEqual(state['stopReason'], original)
        self.assertEqual(state['status'], 'failed')
        self.assertEqual(set(state['runs']), {label})
        self.assertTrue(state['runs'][label]['cleanupVerifiedAbsent'])
        self.assertTrue(state['runs'][label]['proofExported'])

        # Restart after settlement is saved but before finish: nothing to do.
        del state['finishedAt'], state['status']
        supervisor.atomic_json(restarted.state_path, state)
        self.reset_process()
        again = self.campaign(creator=False)
        with patch.object(again, 'invoke') as invoke:
            self.assertEqual(again.run(), 0)
        invoke.assert_not_called()
        final = supervisor.read_json(again.state_path)
        self.assertEqual(final['stopReason']['cause'], 'signal-SIGINT')
        self.assertEqual(final['status'], 'failed')
        self.assertEqual(final['runs'], state['runs'])

    def test_stop_seen_only_by_an_export_retry_is_saved_before_cleanup(self):
        label = 'soak-aws'
        run_dir = self.running_rehearsal(label)
        campaign = self.campaign()
        saved_at_cleanup = []
        exports = []

        def export(_label, recovery=False):
            exports.append(recovery)
            if len(exports) == 1:
                raise RuntimeError('injected-export-failure')

        def stopped_during_backoff(_seconds):
            supervisor.request_stop('signal-SIGTERM', 15)
            return True

        def clean(_label, _arguments, cleanup=False):
            saved_at_cleanup.append(supervisor.read_json(campaign.state_path).get('stopReason'))
            self.cleanup_success(run_dir)
            return 0

        with patch.object(campaign, 'export_run', side_effect=export), \
             patch.object(campaign, 'invoke', side_effect=clean), \
             patch.object(campaign, 'wait_for_tick', side_effect=AssertionError('no wait after a stop')), \
             patch.object(supervisor.STOP, 'wait', side_effect=stopped_during_backoff):
            outcome = campaign.run_one(label)
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')
        self.assertEqual(saved_at_cleanup[0]['cause'], 'signal-SIGTERM')
        self.assertTrue(outcome['proofExported'])

    def test_one_failed_settlement_summary_upload_preserves_a_passing_campaign(self):
        campaign = self.campaign()
        for label in LABELS_FOR_TEST:
            self.run_fixture(label, passed=True, workspace=False)
        self.client.fail_once_suffix = '/supervisor.json'
        with patch.object(supervisor.STOP, 'wait', return_value=False) as wait:
            self.assertEqual(campaign.run(), 0)
        wait.assert_called_once_with(15)
        key = 'fixture-campaign/supervisor.json'
        self.assertEqual(self.client.puts.count(key), 6)
        self.assertEqual(json.loads(self.client.objects[key])['status'], 'passed')

    def test_summary_readback_retries_are_bounded_and_terminal_export_is_mandatory(self):
        campaign = self.campaign()
        label = 'rehearsal-aws'
        self.run_fixture(label, passed=True, workspace=False)
        original = self.client.get_object
        def corrupt(**request):
            if request['Key'].endswith('/supervisor.json'):
                return {'Body': MemoryBody(b'wrong')}
            return original(**request)

        with patch.object(self.client, 'get_object', side_effect=corrupt), \
             patch.object(supervisor.STOP, 'wait', return_value=False) as wait:
            with self.assertRaisesRegex(RuntimeError, 'proof-readback-mismatch'):
                campaign.run()
            self.assertEqual([call.args[0] for call in wait.call_args_list], [15, 30, 60])
            self.assertEqual(self.client.puts.count('fixture-campaign/supervisor.json'), 4)
            with self.assertRaisesRegex(RuntimeError, 'proof-readback-mismatch'):
                campaign.finish()
        self.assertEqual(supervisor.read_json(campaign.state_path)['status'], 'failed')

    def test_summary_retries_after_run_deadline_release_lock_and_export_latest_state(self):
        campaign = self.campaign()
        campaign.deadline = time.time() - 1
        campaign.monotonic_deadline = time.monotonic() - 1
        original = self.client.get_object
        def readback(**request):
            if len(self.client.puts) < 4:
                raise TimeoutError()
            return original(**request)

        def wait(seconds):
            self.assertFalse(campaign.lock.locked())
            campaign.put_outcome('soak-hetzner', {'status': 'failed', 'completedRuns': seconds})
            return False

        with patch.object(self.client, 'get_object', side_effect=readback), \
             patch.object(supervisor.STOP, 'wait', side_effect=wait) as waits:
            campaign.export_settlement_summary('soak-aws')
        self.assertEqual([call.args[0] for call in waits.call_args_list], [15, 30, 60])
        summary = json.loads(self.client.objects['fixture-campaign/supervisor.json'])
        self.assertEqual(summary['runs']['soak-hetzner']['completedRuns'], 60)

    def test_summary_retry_cannot_start_inside_reserve_after_delay_or_past_allowance(self):
        campaign = self.campaign()
        for case in ('reserve', 'delayed-wake', 'slow-request', 'signal'):
            wall, mono = [1800000000], [100]
            self.config['stopAt'] = wall[0] + supervisor.CLEANUP_RESERVE + (10 if case == 'reserve' else 700)
            def upload(*args):
                if case == 'slow-request':
                    mono[0] += supervisor.EXPORT_RETRY_ALLOWANCE - 10
                raise TimeoutError('summary upload failed')
            def wait(_seconds):
                if case == 'delayed-wake':
                    wall[0] += 701
                return case == 'signal'
            with self.subTest(case=case), patch.object(supervisor.time, 'time', side_effect=lambda: wall[0]), \
                 patch.object(supervisor.time, 'monotonic', side_effect=lambda: mono[0]), \
                 patch.object(self.evidence, 'put_file', side_effect=upload) as put, \
                 patch.object(supervisor.STOP, 'wait', side_effect=wait) as waits, \
                 self.assertRaisesRegex(TimeoutError, 'summary upload failed'):
                campaign.export_settlement_summary('soak-aws')
            put.assert_called_once()
            self.assertEqual(waits.call_count, 1 if case in ('delayed-wake', 'signal') else 0)

    def test_stop_during_the_final_export_survives_a_failed_summary_upload(self):
        # A passed rehearsal; the stop arrives during its final export, after
        # settlement began, and the summary upload then fails.
        label = 'rehearsal-aws'
        self.run_fixture(label, passed=True, workspace=False)
        campaign = self.campaign()
        real_put = self.evidence.put_file

        def summary_fails(name, *args, **kwargs):
            if name == 'supervisor.json':
                raise RuntimeError('injected-summary-failure')
            return real_put(name, *args, **kwargs)

        def stopped_during_export(_label, recovery=False):
            supervisor.request_stop('signal-SIGINT', 2)

        with patch.object(campaign, 'export_run', side_effect=stopped_during_export), \
             patch.object(self.evidence, 'put_file', side_effect=summary_fails), \
             patch.object(campaign, 'invoke') as invoke, self.assertRaises(RuntimeError):
            campaign.run()
        invoke.assert_not_called()
        self.assertNotIn('stopReason', supervisor.read_json(campaign.state_path))
        record = supervisor.read_json(supervisor.stop_record_path(self.config['specSha256']))
        self.assertEqual((record['cause'], record['specSha256']), ('signal-SIGINT', self.config['specSha256']))

        self.reset_process()
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke:
            self.assertEqual(restarted.run(), 0)
        invoke.assert_not_called()
        state = supervisor.read_json(restarted.state_path)
        self.assertEqual(state['stopReason']['cause'], 'signal-SIGINT')
        self.assertEqual(set(state['runs']), {label})
        self.assertEqual(state['status'], 'failed')

    def test_failed_export_of_one_label_never_starves_cleanup_of_another(self):
        campaign = self.campaign()
        supervisor.request_stop('signal-SIGTERM', 15)
        campaign.record_stop()
        aws = self.run_fixture('soak-aws')
        self.cleanup_success(aws)
        campaign.state['runs']['soak-aws'] = {'provider': 'aws', 'label': 'soak-aws', 'status': 'failed',
                                               'cleanupVerifiedAbsent': True, 'proofExported': False,
                                               'settlementAttempts': 3}
        hetzner = self.run_fixture('soak-hetzner')
        campaign.state['runs']['soak-hetzner'] = {'provider': 'hetzner', 'label': 'soak-hetzner',
                                                   'status': 'failed', 'settlementAttempts': 0}
        campaign.save()
        real_put = self.evidence.put_file

        def summary_fails(name, *args, **kwargs):
            if name == 'supervisor.json':
                raise RuntimeError('injected-summary-failure')
            return real_put(name, *args, **kwargs)

        cleanups = []

        def clean(label, arguments, cleanup=False):
            cleanups.append(label)
            self.cleanup_success(hetzner)
            return 0

        for restart in range(3):
            with self.subTest(restart=restart):
                self.reset_process()
                restarted = self.campaign(creator=False)
                with patch.object(restarted, 'invoke', side_effect=clean), \
                     patch.object(self.evidence, 'put_file', side_effect=summary_fails), \
                     self.assertRaises(RuntimeError):
                    restarted.run()
                # The first restart already cleaned the Hetzner guest.
                self.assertEqual(cleanups, ['soak-hetzner'])
                self.assertFalse((hetzner / 'workspace').exists())
                state = supervisor.read_json(restarted.state_path)
                self.assertTrue(state['runs']['soak-hetzner']['cleanupVerifiedAbsent'])
                self.assertNotIn('rehearsal-aws', state['runs'])

    def test_replay_with_an_outstanding_run_export_exits_non_zero(self):
        campaign = self.campaign()
        supervisor.request_stop('signal-SIGTERM', 15)
        campaign.record_stop()
        run_dir = self.run_fixture('soak-aws')
        self.cleanup_success(run_dir)
        campaign.state['runs']['soak-aws'] = {'provider': 'aws', 'label': 'soak-aws', 'status': 'failed',
                                               'cleanupVerifiedAbsent': True, 'proofExported': False,
                                               'settlementAttempts': 0}
        campaign.save()
        self.reset_process()
        restarted = self.campaign(creator=False)
        # The run export keeps failing; the summary upload succeeds.
        with patch.object(restarted, 'export_run', side_effect=RuntimeError('injected-export-failure')), \
             patch.object(supervisor.time, 'sleep'), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        self.assertIn('fixture-campaign/supervisor.json', self.client.objects)

    def test_terminal_null_stop_reason_is_kept_when_the_replay_is_signalled(self):
        campaign = self.campaign()
        for label in LABELS_FOR_TEST:
            self.saved_outcome(campaign, label, passed=True, settled=True)
        self.assertEqual(campaign.finish(), 0)
        self.assertFalse(self.finished_diagnostics(campaign)['processStopRequested'])
        first = supervisor.read_json(campaign.state_path)
        self.assertIsNone(first['stopReason'])
        self.reset_process()
        restarted = self.campaign(creator=False)
        supervisor.request_stop('signal-SIGHUP', 1)
        self.assertEqual(restarted.run(), 0)
        diagnostics = self.finished_diagnostics(restarted)
        restarted.record_stop()
        final = supervisor.read_json(restarted.state_path)
        self.assertIsNone(final['stopReason'])
        self.assertEqual((final['status'], final['finishedAt']), ('passed', first['finishedAt']))
        self.assertIsNone(diagnostics['stopReason'])
        self.assertEqual(diagnostics['processStopReason']['cause'], 'signal-SIGHUP')
        # Nor does a later restart adopt the replay's own stop record.
        self.reset_process()
        again = self.campaign(creator=False)
        self.assertEqual(again.run(), 0)
        self.assertIsNone(supervisor.read_json(again.state_path)['stopReason'])

    def settled_rehearsals_and_aws_soak(self, campaign):
        for label in ('rehearsal-aws', 'rehearsal-hetzner'):
            self.saved_outcome(campaign, label, passed=True, settled=True)
        aws = self.run_fixture('soak-aws')
        self.cleanup_success(aws)
        campaign.state['runs']['soak-aws'] = {'provider': 'aws', 'label': 'soak-aws', 'status': 'failed',
                                               'cleanupVerifiedAbsent': True, 'proofExported': True,
                                               'settlementAttempts': 1}
        campaign.save()

    def cleanup_recorder(self, calls, succeed=True):
        def clean(label, arguments, cleanup=False):
            calls.append((label, arguments[0], cleanup))
            if succeed and arguments[0] == '--cleanup':
                self.cleanup_success(supervisor.safe_relative_run(label))
            return 0 if succeed else 1
        return clean

    def clear_root(self):
        for path in self.root.iterdir():
            shutil.rmtree(path) if path.is_dir() else path.unlink()

    def test_crash_between_settlements_cleans_the_surviving_guest_on_first_start(self):
        # The process died while the Hetzner soak ran: its workspace exists
        # without a saved outcome. No stop, no terminal summary.
        for succeed in (False, True):
            with self.subTest(cleanup_succeeds=succeed):
                self.clear_root()
                campaign = self.campaign()
                self.settled_rehearsals_and_aws_soak(campaign)
                hetzner = self.run_fixture('soak-hetzner')
                self.reset_process()
                restarted = self.campaign(creator=False)
                calls = []
                with patch.object(restarted, 'invoke', side_effect=self.cleanup_recorder(calls, succeed)), \
                     patch.object(supervisor.time, 'sleep'):
                    if succeed:
                        self.assertEqual(restarted.run(), 0)
                    else:
                        # An unsettled existing workspace keeps the exit non-zero.
                        with self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
                            restarted.run()
                if restarted.diagnostic_thread is not None:
                    restarted.diagnostic_thread.join(5)
                self.assertTrue(calls)
                self.assertTrue(all(call == ('soak-hetzner', '--cleanup', True) for call in calls))
        self.assertFalse((hetzner / 'workspace').exists())
        state = supervisor.read_json(restarted.state_path)
        self.assertEqual(state['runs']['soak-hetzner']['failureReason'], 'outcome-not-saved')
        self.assertTrue(state['runs']['soak-hetzner']['cleanupVerifiedAbsent'])

    def test_observed_signal_inhibits_dispatch_before_the_stop_is_persisted(self):
        # The stop arrives during the AWS rehearsal's export; the record's
        # directory fsync is slow. The Hetzner rehearsal must not start.
        label = 'rehearsal-aws'
        self.run_fixture(label, passed=True, workspace=False)
        campaign = self.campaign()
        release = threading.Event()
        real_write = supervisor.write_stop_record
        def slow_write(reason):
            release.wait(10)
            real_write(reason)
        calls = []
        with self.signal_handlers(), \
             patch.object(supervisor, 'write_stop_record', side_effect=slow_write), \
             patch.object(campaign, 'export_run', side_effect=lambda *_a, **_k: supervisor.stop_for_signal(signal.SIGINT)), \
             patch.object(campaign, 'invoke', side_effect=self.cleanup_recorder(calls)):
            try:
                self.assertEqual(campaign.run(), 0)
            finally:
                release.set()
        self.assertFalse([call for call in calls if call[1] != '--cleanup'])
        self.assertFalse(supervisor.safe_relative_run('rehearsal-hetzner').exists())
        hetzner = supervisor.read_json(campaign.state_path)['runs']['rehearsal-hetzner']
        self.assertEqual((hetzner['failureType'], hetzner['stopReason']), ('CampaignStopped', 'signal-SIGINT'))
        self.assertIs(hetzner['neverLaunched'], True)

    def test_signal_before_the_campaign_exists_still_prevents_a_launch(self):
        # SIGTERM arrived during startup, before Campaign existed. The stop
        # record is bound first, so it is still written for the next start.
        self.assertLess(inspect.getsource(supervisor.main).index('bind_stop_record'),
                        inspect.getsource(supervisor.main).index('install_signal_handlers()'))
        self.assertNotIn('get_parameter', inspect.getsource(supervisor.main).split('def fetch_token')[0])
        campaign = self.campaign()
        self.saved_outcome(campaign, 'rehearsal-aws', passed=True, settled=True)
        self.reset_process()
        supervisor.bind_stop_record(self.config['specSha256'])
        with self.signal_handlers():
            os.kill(os.getpid(), signal.SIGTERM)
            self.assertTrue(supervisor.STOP.wait(5))
            restarted = self.campaign(creator=False)
            with patch.object(restarted, 'invoke') as invoke:
                self.assertEqual(restarted.run(), 0)
        invoke.assert_not_called()
        self.assertTrue(supervisor.stop_record_path(self.config['specSha256']).exists())

    def create_calls(self, calls):
        return [call for call in calls if call[1] != '--cleanup']

    def test_first_process_on_a_fresh_state_directory_creates_normally(self):
        self.assertTrue(supervisor.claim_first_start(self.config['specSha256']))
        campaign = self.campaign(creator=True)
        calls = []
        def runner(label, arguments, cleanup=False):
            calls.append((label, arguments[0], cleanup, '--output-dir' in arguments))
            return 1
        # This child returned without leaving *any* evidence. It launched,
        # so the missing directory cannot by itself authorize settlement.
        with patch.object(campaign, 'invoke', side_effect=runner), patch.object(supervisor.time, 'sleep'), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            campaign.run()
        self.assertEqual(calls[0], ('rehearsal-aws', '--provider', False, True))
        self.assertNotIn('neverLaunched', campaign.state['runs']['rehearsal-aws'])

    def test_spawn_exception_and_lost_outcome_do_not_prove_no_child_started(self):
        label = 'rehearsal-aws'
        campaign = self.campaign()
        with patch.object(supervisor.subprocess, 'Popen', side_effect=OSError('uncertain spawn')), \
             patch.object(supervisor.time, 'sleep'), patch.object(campaign, 'settle', side_effect=SystemExit), \
             self.assertRaises(SystemExit):
            campaign.run_one(label)
        restarted = self.campaign(creator=False)
        with patch.object(supervisor.time, 'sleep'), self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        outcome = restarted.state['runs'][label]
        self.assertNotIn('neverLaunched', outcome)
        self.assertEqual(outcome['failureReason'], 'launch-outcome-unknown')
        self.assertEqual(restarted.state['status'], 'failed')

    def test_restart_without_a_directory_stays_uncertain_even_after_spawn(self):
        label = 'soak-hetzner'
        campaign = self.campaign()
        campaign.put_outcome(label, {'label': label, 'provider': 'hetzner', 'status': 'running'})
        supervisor.request_stop('signal-SIGINT', 2)
        self.reset_process()
        for _ in range(2):
            restarted = self.campaign(creator=False)
            with patch.object(supervisor.time, 'sleep'), patch.object(restarted, 'invoke') as invoke, \
                 self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
                restarted.run()
            invoke.assert_not_called()
            outcome = json.loads(self.client.objects['fixture-campaign/supervisor.json'])['runs'][label]
            self.assertEqual(outcome['failureReason'], 'launch-outcome-unknown')
            self.assertEqual(outcome['stopReason'], 'signal-SIGINT')
            self.assertEqual(outcome['status'], 'failed')
            self.assertNotIn('neverLaunched', outcome)
            self.assertFalse(supervisor.cleanup_settled(outcome))

    def test_prior_directory_cannot_be_exempted_by_a_stop_or_later_disappearance(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign()
        def stopped():
            shutil.rmtree(run_dir)
            return 'campaign-stop'
        with patch.object(supervisor, 'stop_observed', return_value=True), \
             patch.object(campaign, 'campaign_cause', side_effect=stopped), \
             patch.object(supervisor.time, 'sleep'):
            result = campaign.run_one(label)
        self.assertNotIn('neverLaunched', result)
        self.assertTrue(campaign.unsettled(label))

    def test_only_the_first_start_claims_the_campaign(self):
        spec = self.config['specSha256']
        self.assertTrue(supervisor.claim_first_start(spec))
        marker = json.loads((self.root / 'first-start.json').read_text())
        self.assertEqual((marker['specSha256'], marker['pid']), (spec, os.getpid()))
        self.assertFalse(supervisor.claim_first_start(spec))
        self.assertFalse(supervisor.claim_first_start('b' * 64))
        # Any failure to create or make it durable is cleanup-only too.
        (self.root / 'first-start.json').unlink()
        for target, error in (('open', OSError('injected-open')), ('fsync', OSError('injected-fsync'))):
            with self.subTest(failure=target):
                with patch.object(supervisor.os, target, side_effect=error):
                    self.assertFalse(supervisor.claim_first_start(spec))
                (self.root / 'first-start.json').unlink(missing_ok=True)
        source = inspect.getsource(supervisor.main)
        self.assertLess(source.index('startup_creator('), source.index('bind_stop_record('))
        self.assertLess(source.index('startup_creator('), source.index('install_signal_handlers()'))
        self.assertIn('creator=creator', source)
        self.assertIn('not options.repair_cleanup and startup_creator', source)
        latches = inspect.getsource(supervisor.startup_creator)
        self.assertLess(latches.index('claim_runtime_latch()'), latches.index('claim_first_start('))

    def test_a_failed_marker_create_still_leaves_the_campaign_claimed(self):
        import errno
        spec = self.config['specSha256']
        real_open = os.open
        def no_space(path, *args, **kwargs):
            if str(path).endswith('first-start.json'):
                raise OSError(errno.ENOSPC, 'injected-no-space')
            return real_open(path, *args, **kwargs)
        # The reviewer's case: the marker create fails, and that process runs
        # cleanup-only and records a terminal summary without any marker.
        with patch.object(supervisor.os, 'open', side_effect=no_space):
            self.assertFalse(supervisor.claim_first_start(spec))
        self.assertFalse((self.root / 'first-start.json').exists())
        first = self.campaign(creator=False)
        self.assertEqual(first.run(), 0)
        first.diagnostic_thread.join(5)
        self.assertEqual(supervisor.read_json(first.state_path)['status'], 'failed')
        # Its own summary is prior activity: the next start is not a creator.
        self.assertFalse(supervisor.claim_first_start(spec))
        self.assertFalse((self.root / 'first-start.json').exists())

    def test_a_first_process_that_wrote_nothing_leaves_the_campaign_unclaimed(self):
        import errno
        spec = self.config['specSha256']
        # Bootstrap's layout: empty run and home directories, and the lock.
        (self.root / 'runs').mkdir()
        (self.root / 'homes/aws').mkdir(parents=True)
        (self.root / 'supervisor.lock').touch()
        with patch.object(supervisor.os, 'open', side_effect=OSError(errno.ENOSPC, 'injected-no-space')):
            self.assertFalse(supervisor.claim_first_start(spec))
        # Nothing happened, so the next process legitimately creates.
        self.assertTrue(supervisor.claim_first_start(spec))

    def test_any_prior_activity_or_read_error_prevents_a_claim(self):
        spec = self.config['specSha256']
        self.assertTrue(supervisor.no_prior_activity())
        for name, make in (('run directory', lambda: (self.root / 'runs/rehearsal-aws').mkdir(parents=True)),
                           ('unexpected run entry', lambda: (self.root / 'runs/stray').mkdir(parents=True)),
                           ('summary', lambda: (self.root / 'supervisor.json').write_text('{}')),
                           ('stop record', lambda: supervisor.stop_record_path(spec).write_text('{}')),
                           ('unreadable summary', lambda: (self.root / 'supervisor.json.unreadable').write_text('x')),
                           ('diagnostics', lambda: (self.root / 'soak-aws.log').write_text('x'))):
            with self.subTest(name=name):
                self.clear_root()
                make()
                self.assertFalse(supervisor.claim_first_start(spec))
                self.assertFalse((self.root / 'first-start.json').exists())
        self.clear_root()
        with patch.object(supervisor.os, 'scandir', side_effect=PermissionError('injected')):
            self.assertFalse(supervisor.claim_first_start(spec))

    def test_spawn_failures_spend_no_cleanup_attempt_and_a_later_start_cleans(self):
        import errno
        hetzner = self.run_fixture('soak-hetzner')
        self.campaign()
        spawns = []
        def no_process(*_args, **_kwargs):
            spawns.append(1)
            raise OSError(errno.EAGAIN, 'injected-resource-unavailable')
        self.process_patch.stop()
        self.reset_process()
        restarted = self.campaign(creator=False)
        with patch.object(supervisor.subprocess, 'Popen', side_effect=no_process), \
             patch.object(supervisor.time, 'sleep'), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        restarted.diagnostic_thread.join(5)
        outcome = supervisor.read_json(restarted.state_path)['runs']['soak-hetzner']
        self.assertGreaterEqual(len(spawns), 3)
        self.assertEqual(outcome.get('settlementAttempts', 0), 0)
        self.assertEqual(outcome['spawnFailureType'], 'BlockingIOError')
        self.assertTrue((hetzner / 'workspace').exists())
        # A healthy activation still has every attempt.
        self.reset_process()
        healthy = self.campaign(creator=False)
        calls = []
        with patch.object(healthy, 'invoke', side_effect=self.cleanup_recorder(calls)):
            self.assertEqual(healthy.run(), 0)
        self.assertEqual(calls, [('soak-hetzner', '--cleanup', True)])
        outcome = supervisor.read_json(healthy.state_path)['runs']['soak-hetzner']
        self.assertEqual(outcome['settlementAttempts'], 1)
        self.assertFalse((hetzner / 'workspace').exists())

    def runtime_latch(self):
        """A stand-in for /run/wharfie-soak on another directory."""
        runtime = self.parent / 'run-wharfie-soak'
        runtime.mkdir(exist_ok=True)
        latch = patch.object(supervisor, 'RUNTIME_LATCH', runtime / 'started')
        latch.start()
        self.addCleanup(latch.stop)
        return runtime / 'started'

    def creator_token(self):
        supervisor.creator_token_path(self.config['specSha256']).write_text(self.config['specSha256'])

    def bootstrap_state_layout(self):
        # Exactly what bootstrap and its `npm ci` (HOME is this directory)
        # leave before the first supervisor start.
        for path in ('runs', 'homes/aws', 'homes/hetzner', '.npm/_cacache/index-v5/00', '.npm/_logs', '.cache'):
            (self.root / path).mkdir(parents=True, exist_ok=True)
        (self.root / '.npm/_logs/2026-11-27T05_00_00_000Z-debug-0.log').write_text('npm log')
        (self.root / '.npm/_update-notifier-last-checked').write_text('')
        (self.root / 'supervisor.lock').touch()
        self.creator_token()

    def test_first_start_after_a_real_bootstrap_is_the_creator(self):
        self.runtime_latch()
        self.bootstrap_state_layout()
        self.assertTrue(supervisor.startup_creator(self.config['specSha256']))
        # Bootstrap creates only these entries in the state directory, and
        # none of them is a supervisor artifact.
        bootstrap = (ROOT_DIR / 'bootstrap.sh').read_text()
        created = bootstrap[bootstrap.index('install -d -m 0700 -o wharfie-soak'):].split('\n', 3)[:3]
        created = ' '.join(created).split()
        state = sorted(path[len('/var/lib/wharfie-soak/'):] for path in created
                       if path.startswith('/var/lib/wharfie-soak/'))
        self.assertEqual(state, ['homes', 'homes/aws', 'homes/hetzner', 'runs'])
        self.assertFalse(any(supervisor.is_supervisor_artifact(name.split('/')[0]) for name in state))
        for npm_name in ('.npm', '.cache', '.config', 'homes', 'supervisor.lock'):
            self.assertFalse(supervisor.is_supervisor_artifact(npm_name))

    def test_a_start_while_the_state_disk_is_full_still_latches_the_boot(self):
        import errno
        latch = self.runtime_latch()
        spec = self.config['specSha256']
        self.creator_token()
        real_open = os.open
        def state_disk_full(path, *args, **kwargs):
            if str(path).startswith(str(self.root)):
                raise OSError(errno.ENOSPC, 'injected-no-space')
            return real_open(path, *args, **kwargs)
        # The reviewer's case: SIGTERM arrives while the state disk is full;
        # neither the marker nor the stop record can be written.
        def full_atomic_write(path, value):
            raise OSError(errno.ENOSPC, 'injected-no-space')
        with patch.object(supervisor.os, 'open', side_effect=state_disk_full), \
             patch.object(supervisor, 'atomic_json', side_effect=full_atomic_write):
            self.assertFalse(supervisor.startup_creator(spec))
            supervisor.bind_stop_record(spec)
            with patch('sys.stdout', new_callable=io.StringIO):
                supervisor.request_stop('signal-SIGTERM', 15)
        # The token was spent all the same: an unlink needs no free space.
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertTrue(latch.exists())
        # Capacity returns; the next start in this boot is still cleanup-only.
        self.reset_process()
        self.assertFalse(supervisor.startup_creator(spec))
        # The reviewer's reboot case: a reboot clears /run, capacity is back,
        # and nothing is written in the state directory. Still no creator.
        self.clear_root()
        latch.unlink()
        self.assertFalse(supervisor.startup_creator(spec))

    def test_each_latch_alone_prevents_a_creator(self):
        spec = self.config['specSha256']
        latch = self.runtime_latch()
        # No token: cleanup-only, even on an empty state directory.
        self.assertFalse(supervisor.startup_creator(spec))
        self.assertTrue(latch.exists())
        self.clear_root()
        latch.unlink()
        self.creator_token()
        self.assertTrue(supervisor.startup_creator(spec))
        # A reboot clears /run; the durable marker still applies.
        latch.unlink()
        self.creator_token()
        self.assertFalse(supervisor.startup_creator(spec))
        # The in-boot latch cannot be created: cleanup-only, but the durable
        # marker is still claimed.
        self.clear_root()
        latch.unlink()
        latch.parent.rmdir()
        self.creator_token()
        # The in-boot latch cannot be created: cleanup-only, and the claim
        # stops there, leaving the token and the marker untouched.
        self.assertFalse(supervisor.startup_creator(spec))
        self.assertTrue(supervisor.creator_token_path(spec).exists())
        self.assertFalse((self.root / 'first-start.json').exists())
        unit = (ROOT_DIR / 'wharfie-soak.service').read_text()
        for line in ('RuntimeDirectory=wharfie-soak\n', 'RuntimeDirectoryPreserve=yes\n'):
            self.assertIn(line, unit)
        self.assertEqual(str(ops_latch_parent()), '/run/wharfie-soak')

    def test_a_failed_token_unlink_leaves_the_boot_latched(self):
        # The reviewer's case: the state directory is briefly unwritable, so
        # the unlink fails; a same-boot retry once it is writable again finds
        # the latch and creates nothing, though the token is still there.
        import errno
        latch = self.runtime_latch()
        spec = self.config['specSha256']
        self.creator_token()
        with patch.object(supervisor.os, 'unlink', side_effect=PermissionError(errno.EACCES, 'injected')):
            self.assertFalse(supervisor.startup_creator(spec))
        self.assertTrue(latch.exists())
        self.assertTrue(supervisor.creator_token_path(spec).exists())
        self.assertFalse(supervisor.startup_creator(spec))
        self.assertTrue(supervisor.creator_token_path(spec).exists())
        self.assertFalse((self.root / 'first-start.json').exists())
        latches = inspect.getsource(supervisor.startup_creator)
        self.assertLess(latches.index('claim_runtime_latch()'), latches.index('consume_creator_token('))

    def test_concurrent_first_starts_give_exactly_one_creator(self):
        # Each competing process unlinks the same token; separate processes,
        # so the latches and marker race for real.
        self.runtime_latch()
        self.creator_token()
        script = (
            'import importlib.util, sys\n'
            'from pathlib import Path\n'
            'spec = importlib.util.spec_from_file_location("s", sys.argv[1])\n'
            's = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)\n'
            's.ROOT = Path(sys.argv[2]); s.RUNTIME_LATCH = Path(sys.argv[3])\n'
            'print(s.startup_creator(sys.argv[4]))\n')
        self.process_patch.stop()
        processes = [subprocess.Popen([sys.executable, '-c', script, str(MODULE_PATH), str(self.root),
                                       str(supervisor.RUNTIME_LATCH), self.config['specSha256']],
                                      stdout=subprocess.PIPE, text=True) for _ in range(8)]
        results = [process.communicate(timeout=60)[0].strip() for process in processes]
        self.assertEqual(sorted(results), ['False'] * 7 + ['True'])

    def test_competing_start_cannot_finish_between_token_unlink_and_creator_claim(self):
        self.runtime_latch()
        self.creator_token()
        consume = supervisor.consume_creator_token

        def pause_after_unlink(spec):
            self.assertTrue(consume(spec))
            # A second entry to main opens a separate file description and
            # competes for the real nonblocking lock at exactly this point.
            with self.assertRaises(BlockingIOError):
                supervisor.main()
            self.assertFalse((self.root / 'supervisor.json').exists())
            return True

        def run_service(config, creator, repair, started_at):
            self.assertTrue(creator)
            self.assertIsNone(repair)
            with self.assertRaises(BlockingIOError), supervisor.service_lock():
                self.fail('lock released before campaign exit')
            return 0

        with patch.object(sys, 'argv', ['supervisor.py']), patch.object(os, 'umask'), \
             patch.object(supervisor, 'read_json', return_value=self.config), \
             patch.object(supervisor, 'consume_creator_token', side_effect=pause_after_unlink), \
             patch.object(supervisor, 'install_signal_handlers'), \
             patch.object(supervisor, 'run_service', side_effect=run_service) as service:
            self.assertEqual(supervisor.main(), 0)
        service.assert_called_once()
        with supervisor.service_lock():
            self.assertFalse(supervisor.startup_creator(self.config['specSha256']))

    def test_reserve_is_checked_after_the_last_state_save_at_spawn(self):
        clock = [1900000000.0]
        self.config['stopAt'] = clock[0] + 2407
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign(creator=False)
        outcome = self.saved_outcome(campaign, label)
        save = campaign.save

        def slow_save():
            save()
            clock[0] += 10

        with patch.object(supervisor.time, 'time', side_effect=lambda: clock[0]), \
             patch.object(campaign, 'save', side_effect=slow_save), \
             patch.object(supervisor.subprocess, 'Popen') as popen:
            self.assertFalse(campaign.start_cleanup(label, outcome))
        popen.assert_not_called()
        result = supervisor.read_json(campaign.state_path)['runs'][label]
        self.assertEqual(result['settlementDeferred'], 'external-stop-close-preserve-authority')
        self.assertEqual(result['settlementAttempts'], 0)
        self.assertNotIn('spawnFailures', result)
        self.assertTrue((run_dir / 'workspace').is_dir())
        self.assertFalse(campaign.spawn_hooks)

    def test_reserve_is_rechecked_after_a_slow_credential_lookup(self):
        clock = [1900000000.0]
        self.config['stopAt'] = clock[0] + 2407
        hetzner = self.run_fixture('soak-hetzner')
        restarted = self.campaign(creator=False)
        def slow_lookup():
            clock[0] += 10
            return TOKEN
        restarted.token_source = slow_lookup
        with patch.object(supervisor.time, 'time', side_effect=lambda: clock[0]), \
             patch.object(supervisor.time, 'sleep'), \
             patch.object(restarted, 'invoke') as invoke, \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        restarted.diagnostic_thread.join(5)
        invoke.assert_not_called()
        outcome = supervisor.read_json(restarted.state_path)['runs']['soak-hetzner']
        self.assertEqual(outcome['settlementDeferred'], 'external-stop-close-preserve-authority')
        self.assertEqual(outcome.get('settlementAttempts', 0), 0)
        self.assertTrue((hetzner / 'workspace').exists())

    def test_reserve_is_rechecked_after_a_late_backoff_wakeup(self):
        import errno
        clock = [1900000000.0]
        self.config['stopAt'] = clock[0] + 2407
        hetzner = self.run_fixture('soak-hetzner')
        self.process_patch.stop()
        restarted = self.campaign(creator=False)
        spawns = []
        def no_process(*_args, **_kwargs):
            spawns.append(self.config['stopAt'] - clock[0])
            raise OSError(errno.EAGAIN, 'injected')
        def late_sleep(seconds):
            clock[0] += seconds + 4
        with patch.object(supervisor.time, 'time', side_effect=lambda: clock[0]), \
             patch.object(supervisor.time, 'sleep', side_effect=late_sleep), \
             patch.object(supervisor.subprocess, 'Popen', side_effect=no_process), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        restarted.diagnostic_thread.join(5)
        self.assertTrue(spawns)
        self.assertTrue(all(remaining >= 2400 for remaining in spawns), spawns)
        outcome = supervisor.read_json(restarted.state_path)['runs']['soak-hetzner']
        self.assertEqual(outcome.get('settlementAttempts', 0), 0)
        self.assertTrue((hetzner / 'workspace').exists())

    def test_a_restart_fails_the_campaign_even_after_every_run_passed(self):
        # All four runs passed and were settled, but the creator died before
        # finish(). The restarted process must still record a failed campaign.
        campaign = self.campaign()
        for label in LABELS_FOR_TEST:
            self.run_fixture(label, passed=True, workspace=False)
            self.saved_outcome(campaign, label, passed=True, settled=True)
        self.reset_process()
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke:
            self.assertEqual(restarted.run(), 0)
        restarted.diagnostic_thread.join(5)
        invoke.assert_not_called()
        state = supervisor.read_json(restarted.state_path)
        self.assertEqual(state['status'], 'failed')
        self.assertTrue(state['restarted'])
        self.assertEqual(state['stopReason']['cause'], 'supervisor-restarted')

    def retried_within_one_activation(self, failure):
        """Run one cleanup-only activation; return (failures, sleeps) for soak-hetzner."""
        import errno
        self.run_fixture('soak-hetzner')
        restarted = self.campaign(creator=False)
        failures = []
        if failure == 'spawn':
            def no_process(*_args, **_kwargs):
                failures.append(1)
                raise OSError(errno.EAGAIN, 'injected')
            self.process_patch.stop()
            spawn = patch.object(supervisor.subprocess, 'Popen', side_effect=no_process)
        else:
            def lookup():
                failures.append(1)
                raise TimeoutError('injected')
            restarted.token_source = lookup
            spawn = patch.object(restarted, 'invoke', side_effect=AssertionError('no child without a credential'))
        with spawn, patch.object(supervisor.time, 'sleep') as sleep, \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        restarted.diagnostic_thread.join(5)
        return len(failures), [call.args[0] for call in sleep.call_args_list]

    def test_a_spawn_failure_is_retried_with_backoff_within_one_activation(self):
        failures, sleeps = self.retried_within_one_activation('spawn')
        # Each of the three rounds retries after 5, 10, 20 and 40 s, so far
        # more spawns are tried than rounds.
        self.assertGreater(failures, supervisor.CLEANUP_ATTEMPTS)
        self.assertEqual(sleeps[:4], [5, 10, 20, 40])

    def test_a_credential_failure_is_retried_with_backoff_within_one_activation(self):
        failures, sleeps = self.retried_within_one_activation('credential')
        self.assertGreater(failures, supervisor.CLEANUP_ATTEMPTS)
        self.assertEqual(sleeps[:4], [5, 10, 20, 40])

    def test_a_failed_stop_record_write_is_reported(self):
        supervisor.bind_stop_record(self.config['specSha256'])
        campaign = self.campaign()
        with patch.object(supervisor, 'atomic_json', side_effect=OSError('injected-write-failure')), \
             patch('sys.stdout', new_callable=io.StringIO) as output:
            supervisor.request_stop('signal-SIGTERM', 15)
        self.addCleanup(setattr, supervisor, 'STOP_RECORD_FAILED', False)
        self.assertTrue(supervisor.STOP.is_set())
        self.assertTrue(supervisor.STOP_RECORD_FAILED)
        self.assertIn('stop-record-write-failed', output.getvalue())
        campaign.export_controller()
        diagnostics = json.loads(self.client.objects['fixture-campaign/supervisor-diagnostics.json'])
        self.assertTrue(diagnostics['stopRecordFailed'])

    def test_a_stop_record_of_another_spec_is_not_evidence(self):
        # Our file name, another campaign's spec inside: the restart records
        # itself as the cause, not the foreign stop.
        supervisor.atomic_json(supervisor.stop_record_path(self.config['specSha256']),
                               {'specSha256': 'b' * 64, 'cause': 'signal-SIGTERM'})
        restarted = self.campaign(creator=False)
        self.assertIsNone(restarted.recorded_stop())
        self.assertEqual(restarted.run(), 0)
        restarted.diagnostic_thread.join(5)
        self.assertEqual(supervisor.read_json(restarted.state_path)['stopReason']['cause'], 'supervisor-restarted')

    def test_a_marker_whose_fsync_fails_never_makes_a_creator(self):
        real_fsync = os.fsync
        calls = []
        def marker_fsync_fails(descriptor):
            calls.append(descriptor)
            if len(calls) == 1:
                raise OSError('injected-fsync-failure')
            return real_fsync(descriptor)
        # Only the marker's own fsync fails; the directory fsync succeeds.
        with patch.object(supervisor.os, 'fsync', side_effect=marker_fsync_fails):
            self.assertFalse(supervisor.claim_first_start(self.config['specSha256']))
        self.assertEqual(len(calls), 1)

    def test_launch_gate_is_checked_after_the_credential_lookup(self):
        # A stop observed during the lazy Hetzner lookup refuses the spawn;
        # a non-creator never spawns new work at all.
        for creator in (True, False):
            with self.subTest(creator=creator):
                self.reset_process()
                campaign = self.campaign(creator=creator)
                def lookup():
                    if creator:
                        supervisor.request_stop('signal-SIGINT', 2)
                    return TOKEN
                campaign.token_source = lookup
                with self.assertRaisesRegex(supervisor.CampaignStopped, 'run-launch-refused'):
                    campaign.invoke('rehearsal-hetzner', ['--provider', 'hetzner', '--output-dir', 'x'])

    def test_launch_save_or_lookup_can_spend_the_last_full_soak_margin(self):
        for label, clock in (('soak-aws', 'wall'), ('soak-hetzner', 'mono')):
            with self.subTest(label=label):
                campaign = self.campaign()
                now = {'wall': time.time(), 'mono': time.monotonic()}
                required = campaign.soak_hours * 3600 + supervisor.FINAL_OBSERVATION_MARGIN
                campaign.deadline = now['wall'] + required + 5
                campaign.monotonic_deadline = now['mono'] + required + 5
                save = campaign.save
                def slow_save():
                    save()
                    if campaign.state['runs'][label]['status'] == 'launching':
                        now[clock] += 6
                def slow_lookup():
                    self.assertEqual(supervisor.read_json(campaign.state_path)['runs'][label]['status'], 'launching')
                    now[clock] += 6
                    return TOKEN
                campaign.token_source = slow_lookup
                with patch.object(supervisor.time, 'time', side_effect=lambda: now['wall']), \
                     patch.object(supervisor.time, 'monotonic', side_effect=lambda: now['mono']), \
                     patch.object(campaign, 'save', side_effect=slow_save if clock == 'wall' else save), \
                     patch.object(supervisor.subprocess, 'Popen', side_effect=AssertionError('late spawn')) as popen:
                    outcome = campaign.run_one(label)
                popen.assert_not_called()
                self.assertTrue(supervisor.never_launched_evidence(label, outcome))
                self.assertEqual(outcome['failureReason'], 'insufficient-campaign-time-for-full-soak-and-final-teardown')
                self.assertEqual(json.loads(self.client.objects['fixture-campaign/supervisor.json'])['runs'][label],
                                 outcome)

    def test_campaign_clock_expiry_during_lookup_refuses_creation_and_resume(self):
        for initial, clock in ((True, 'wall'), (False, 'mono')):
            with self.subTest(initial=initial):
                campaign = self.campaign()
                now = {'wall': time.time(), 'mono': time.monotonic()}
                campaign.deadline, campaign.monotonic_deadline = now['wall'] + 5, now['mono'] + 5
                def slow_lookup():
                    now[clock] += 5
                    return TOKEN
                campaign.token_source = slow_lookup
                label = 'rehearsal-hetzner'
                with patch.object(supervisor.time, 'time', side_effect=lambda: now['wall']), \
                     patch.object(supervisor.time, 'monotonic', side_effect=lambda: now['mono']), \
                     patch.object(supervisor.subprocess, 'Popen', side_effect=AssertionError('late spawn')) as popen:
                    if initial:
                        outcome = campaign.run_one(label)
                        self.assertTrue(supervisor.never_launched_evidence(label, outcome))
                        self.assertEqual(outcome['stopReason'], 'campaign-deadline')
                    else:
                        with self.assertRaises(supervisor.CampaignStopped) as refused:
                            campaign.invoke(label, ['--resume', str(supervisor.safe_relative_run(label)), '--step'])
                        self.assertEqual(refused.exception.cause, 'campaign-deadline')
                popen.assert_not_called()

    def restart_must_not_create(self, prepare):
        """Run `prepare` as the first process, then any second start: never a create."""
        prepare()
        self.reset_process()
        restarted = self.campaign(creator=False)
        calls = []
        with patch.object(restarted, 'invoke', side_effect=self.cleanup_recorder(calls)), \
             patch.object(supervisor.time, 'sleep'):
            try:
                restarted.run()
            except RuntimeError as error:
                self.assertEqual(str(error), 'settlement-incomplete')
        if restarted.diagnostic_thread is not None:
            restarted.diagnostic_thread.join(5)
        self.assertEqual(self.create_calls(calls), [])
        state = supervisor.read_json(restarted.state_path)
        self.assertEqual(state['status'], 'failed') if not state.get('replays') else None
        return state, calls

    def test_restart_after_a_failed_aws_soak_with_a_slow_export_never_creates(self):
        # The reviewer's fixture: passed rehearsals, AWS failed and cleaned
        # with progress but unexported, its export 200 ms slow, no Hetzner run.
        def prepare():
            campaign = self.campaign()
            for label in ('rehearsal-aws', 'rehearsal-hetzner'):
                self.saved_outcome(campaign, label, passed=True, settled=True)
            aws = self.run_fixture('soak-aws')
            self.cleanup_success(aws)
            campaign.state['runs']['soak-aws'] = {'provider': 'aws', 'label': 'soak-aws', 'status': 'failed',
                                                   'cleanupVerifiedAbsent': True, 'proofExported': False,
                                                   'settlementAttempts': 1}
            campaign.save()
        real_export = supervisor.Campaign.export_run
        def slow_export(campaign, label, recovery=False):
            time.sleep(0.2)
            return real_export(campaign, label, recovery)
        with patch.object(supervisor.Campaign, 'export_run', slow_export):
            state, _calls = self.restart_must_not_create(prepare)
        self.assertNotIn('soak-hetzner', state['runs'])
        self.assertEqual(state['stopReason']['cause'], 'supervisor-restarted')
        self.assertTrue(state['runs']['soak-aws']['proofExported'])

    def test_restart_after_a_stop_that_was_never_persisted_never_creates(self):
        # SIGINT during the final export; the stop file's open is delayed
        # past the exit, and the summary upload fails.
        def prepare():
            label = 'rehearsal-aws'
            self.run_fixture(label, passed=True, workspace=False)
            campaign = self.campaign()
            real_put = self.evidence.put_file
            def summary_fails(name, *args, **kwargs):
                if name == 'supervisor.json':
                    raise RuntimeError('injected-summary-failure')
                return real_put(name, *args, **kwargs)
            with patch.object(supervisor, 'write_stop_record'), \
                 patch.object(campaign, 'export_run', side_effect=lambda *_a, **_k: supervisor.request_stop('signal-SIGINT', 2)), \
                 patch.object(self.evidence, 'put_file', side_effect=summary_fails), \
                 patch.object(campaign, 'invoke') as invoke, self.assertRaises(RuntimeError):
                campaign.run()
            invoke.assert_not_called()
            self.assertEqual(list(self.root.glob('stop*')), [])
        state, _calls = self.restart_must_not_create(prepare)
        self.assertNotIn('rehearsal-hetzner', state['runs'])
        # No durable record survived, so the restart itself is the cause.
        self.assertEqual(state['stopReason']['cause'], 'supervisor-restarted')

    def test_damaged_summary_is_kept_and_the_run_directories_are_still_cleaned(self):
        def prepare():
            self.run_fixture('soak-hetzner')
            (self.root / 'supervisor.json').write_text('{"runs": {')
        state, calls = self.restart_must_not_create(prepare)
        self.assertEqual(calls, [('soak-hetzner', '--cleanup', True)])
        self.assertTrue(state['summaryUnreadable'])
        self.assertEqual((self.root / 'supervisor.json.unreadable').read_text(), '{"runs": {')

    def test_any_second_start_never_creates_whatever_is_on_disk(self):
        import itertools, random
        kinds = ('absent', 'passed', 'failed-settled', 'failed-unexported', 'directory-only')
        records = ('none', 'valid', 'truncated', 'tmp', 'foreign', 'unrelated-file')
        summaries = ('present', 'terminal', 'missing', 'truncated')
        combos = list(itertools.product(kinds, kinds, kinds, kinds, records, summaries))
        for combo in random.Random(20261127).sample(combos, 80):
            with self.subTest(combo=combo):
                self.clear_root()
                def prepare():
                    campaign = self.campaign()
                    for label, kind in zip(('rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner'), combo):
                        if kind == 'absent':
                            continue
                        run_dir = self.run_fixture(label, passed=kind == 'passed', workspace=kind != 'passed')
                        if kind == 'directory-only':
                            continue
                        if kind == 'failed-settled':
                            self.cleanup_success(run_dir)
                        campaign.state['runs'][label] = {
                            'provider': label.split('-')[-1], 'label': label,
                            'status': 'passed' if kind == 'passed' else 'failed', 'complete': kind == 'passed',
                            'cleanupVerifiedAbsent': kind in ('passed', 'failed-settled'),
                            'proofExported': kind in ('passed', 'failed-settled'), 'settlementAttempts': 1}
                    record, summary = combo[4], combo[5]
                    if summary == 'terminal':
                        campaign.state.update(status='failed', finishedAt=1795760500.0, stopReason=None)
                    campaign.save()
                    path = supervisor.stop_record_path(self.config['specSha256'])
                    if record == 'valid':
                        supervisor.atomic_json(path, {'specSha256': self.config['specSha256'], 'cause': 'signal-SIGTERM'})
                    elif record == 'truncated':
                        path.write_text('{"cau')
                    elif record == 'tmp':
                        path.with_name(path.name + '.tmp').write_text('{}')
                    elif record == 'foreign':
                        supervisor.atomic_json(supervisor.stop_record_path('b' * 64), {'specSha256': 'b' * 64, 'cause': 'signal-SIGTERM'})
                    elif record == 'unrelated-file':
                        (self.root / 'stopwatch.txt').write_text('not a stop')
                    if summary == 'missing':
                        (self.root / 'supervisor.json').unlink()
                    elif summary == 'truncated':
                        (self.root / 'supervisor.json').write_text('{"runs"')
                state, calls = self.restart_must_not_create(prepare)
                # Every existing workspace got a cleanup.
                for label in ('rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner'):
                    if (supervisor.safe_relative_run(label) / 'workspace').exists():
                        self.fail('workspace left without cleanup: ' + label)
                if combo[5] != 'terminal':
                    expected = 'signal-SIGTERM' if combo[4] == 'valid' else 'supervisor-restarted'
                    self.assertEqual(state['stopReason']['cause'], expected)

    def test_credential_outage_spends_no_cleanup_attempt_and_a_later_start_cleans(self):
        # The reviewer's case: both workspaces; the Hetzner lookup fails for
        # the whole first activation, then recovers.
        self.campaign()
        aws = self.run_fixture('soak-aws')
        hetzner = self.run_fixture('soak-hetzner')
        lookups = []
        outage = [True]
        def lookup():
            lookups.append(outage[0])
            if outage[0]:
                raise TimeoutError('injected-parameter-timeout')
            return TOKEN
        cleaned = []
        def clean(label, arguments, cleanup=False):
            restarted.token_for(label.split('-')[-1])
            cleaned.append(label)
            self.cleanup_success(supervisor.safe_relative_run(label))
            return 0
        for activation in range(2):
            with self.subTest(activation=activation):
                self.reset_process()
                restarted = self.campaign(creator=False)
                restarted.token_source = lookup
                with patch.object(restarted, 'invoke', side_effect=clean), patch.object(supervisor.time, 'sleep'):
                    if activation == 0:
                        with self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
                            restarted.run()
                    else:
                        self.assertEqual(restarted.run(), 0)
                if restarted.diagnostic_thread is not None:
                    restarted.diagnostic_thread.join(5)
                outcome = supervisor.read_json(restarted.state_path)['runs']['soak-hetzner']
                if activation == 0:
                    self.assertEqual(cleaned, ['soak-aws'])
                    self.assertEqual(outcome.get('settlementAttempts', 0), 0)
                    self.assertEqual(outcome['credentialFailureType'], 'TimeoutError')
                    self.assertTrue((hetzner / 'workspace').exists())
                    outage[0] = False
                else:
                    self.assertEqual(cleaned, ['soak-aws', 'soak-hetzner'])
                    self.assertEqual(outcome['settlementAttempts'], 1)
                    self.assertFalse((hetzner / 'workspace').exists())
        self.assertFalse((aws / 'workspace').exists())
        self.assertGreater(lookups.count(True), 1)

    def test_every_label_gets_a_first_cleanup_before_any_retry(self):
        # Full two-hour reserve; each failed AWS cleanup takes 31 minutes.
        clock = [1900000000.0]
        self.config['stopAt'] = clock[0] + 7200
        campaign = self.campaign()
        supervisor.request_stop('signal-SIGTERM', 15)
        campaign.record_stop()
        self.run_fixture('soak-aws')
        self.run_fixture('soak-hetzner')
        self.reset_process()
        restarted = self.campaign(creator=False)
        attempts = []
        def slow_failing_cleanup(label, arguments, cleanup=False):
            attempts.append((label, self.config['stopAt'] - clock[0]))
            clock[0] += 1860 if label == 'soak-aws' else 60
            return 1
        def advance(seconds):
            clock[0] += seconds
        with patch.object(supervisor.time, 'time', side_effect=lambda: clock[0]), \
             patch.object(supervisor.time, 'sleep', side_effect=advance), \
             patch.object(restarted, 'invoke', side_effect=slow_failing_cleanup), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        order = [label for label, _ in attempts]
        self.assertEqual(order[:2], ['soak-aws', 'soak-hetzner'])
        self.assertLess(order.index('soak-hetzner'), [i for i, l in enumerate(order) if l == 'soak-aws'][1]
                        if order.count('soak-aws') > 1 else len(order))
        self.assertGreaterEqual(dict(attempts)['soak-hetzner'], 2400)

    def test_term_handling_child_that_exits_zero_keeps_the_observed_signal(self):
        # The child handles TERM and exits 0; the watcher has not yet set STOP
        # or written the record. The in-memory signal still names the cause.
        campaign = self.campaign()
        runner = self.root / 'fixture-runner.py'
        pid_file = self.root / 'child.pid'
        runner.write_text('import os, signal, sys, time\nsignal.signal(signal.SIGTERM, lambda *a: sys.exit(0))\n'
                          'open(%r, "w").write(str(os.getpid()))\ntime.sleep(30)\n' % str(pid_file))
        self.process_patch.stop()
        def service_stop():
            for _ in range(100):
                if pid_file.exists() and pid_file.read_text():
                    break
                time.sleep(0.05)
            os.kill(int(pid_file.read_text()), signal.SIGTERM)
            os.kill(os.getpid(), signal.SIGTERM)
        with self.signal_handlers(), patch.object(supervisor, 'consume_signal'), \
             patch.multiple(supervisor, NODE=sys.executable, RUNNER=str(runner), HARNESS=str(self.root)), \
             patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
            stopper = threading.Thread(target=service_stop)
            stopper.start()
            outcome = campaign.run_one('rehearsal-aws')
            stopper.join(10)
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')

    def test_running_dispatch_is_visible_then_reconciled_with_the_durable_signal(self):
        label = 'soak-aws'
        campaign = self.campaign()
        child = Mock(pid=4242, stdout=open(os.devnull, 'rb'))
        def spawn(*args, **kwargs):
            self.assertEqual(supervisor.read_json(campaign.state_path)['runs'][label]['status'], 'launching')
            self.running_rehearsal(label)
            return child
        def interrupted():
            # Another soak exports the summary while this child is running.
            self.evidence.put_file('supervisor.json', campaign.state_path)
            supervisor.request_stop('signal-SIGTERM', 15)
            raise SystemExit(143)
        child.poll.side_effect = interrupted
        with patch.object(supervisor.subprocess, 'Popen', side_effect=spawn), \
             patch.object(supervisor.os, 'killpg'), patch.object(campaign, 'settle', side_effect=SystemExit), \
             self.assertRaises(SystemExit):
            campaign.run_one(label)
        exported = json.loads(self.client.objects['fixture-campaign/supervisor.json'])
        self.assertEqual(exported['runs'][label], {'label': label, 'provider': 'aws', 'status': 'running'})
        self.reset_process()
        restarted = self.campaign(creator=False)
        calls = []
        with patch.object(restarted, 'invoke', side_effect=self.cleanup_recorder(calls)):
            self.assertEqual(restarted.run(), 0)
        self.assertEqual(calls, [(label, '--cleanup', True)])
        result = restarted.state['runs'][label]
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['failureReason'], 'outcome-not-saved')
        self.assertEqual(result['stopReason'], 'signal-SIGTERM')
        self.assertTrue(result['cleanupVerifiedAbsent'])

    def test_run_interrupted_before_its_outcome_was_saved_is_settled_never_resumed(self):
        label = 'rehearsal-aws'
        run_dir = self.running_rehearsal(label)
        campaign = self.campaign()
        supervisor.request_stop('signal-SIGTERM', 15)
        campaign.record_stop()
        self.reset_process()
        restarted = self.campaign(creator=False)
        calls = []

        def clean(request_label, arguments, cleanup=False):
            calls.append(arguments)
            self.cleanup_success(run_dir)
            return 0

        resumed = AssertionError('an interrupted run must never be resumed')
        with patch.object(restarted, 'invoke', side_effect=clean), \
             patch.object(restarted, 'export_observation', side_effect=resumed), \
             patch.object(restarted, 'wait_for_tick', side_effect=resumed):
            restarted.run()
        self.assertEqual(calls, [['--cleanup', str(run_dir)]])
        outcome = supervisor.read_json(restarted.state_path)['runs'][label]
        self.assertEqual(outcome['failureReason'], 'outcome-not-saved')
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')
        self.assertEqual(outcome['status'], 'failed')

    def waiting_gate(self):
        label = 'rehearsal-aws'
        run_dir = supervisor.safe_relative_run(label)
        gate = {'campaignId': self.config['campaignId'], 'runId': 'a7dc5d08-44bf-4e60-8e06-321e76a97fde',
                'deploymentInstanceId': 'wsnd1_' + 'A' * 43, 'runSha256': 'b' * 64, 'previewSha256': 'c' * 64}
        self.write(run_dir / 'gate-request.json', gate)
        self.write(run_dir / 'gate-exported.json', {'runId': gate['runId']})
        approval = dict(gate, policyDeploymentIds=[gate['deploymentInstanceId']], approvedAt=time.time(),
                        controllerRole=gate['campaignId'] + '-controller')
        return run_dir / 'gate-approved.json', approval

    @contextlib.contextmanager
    def polling_child(self, campaign, approval_path):
        clock = [100.0]
        def advance(seconds):
            clock[0] += seconds
            if clock[0] > 1100:
                raise AssertionError('unbounded gate polling')
        child = Mock(pid=12345, stdout=open(os.devnull, 'rb'), returncode=0)
        child.poll.side_effect = lambda: 0 if approval_path.exists() else None
        with patch.object(supervisor.subprocess, 'Popen', return_value=child), \
             patch.object(campaign, 'schedule_diagnostics'), \
             patch.object(supervisor.os, 'killpg') as kill, \
             patch.object(supervisor.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(supervisor.time, 'sleep', side_effect=advance), \
             patch.object(supervisor.STOP, 'wait', return_value=False):
            yield child, kill
        self.assertTrue(child.stdout.closed)

    def test_transient_gate_transport_faults_retry_without_approval_or_termination(self):
        campaign = self.campaign()
        path, approval = self.waiting_gate()
        reads = []
        def poll(_key):
            self.assertFalse(path.exists())
            reads.append(time.monotonic())
            if len(reads) in (1, 3):
                raise TimeoutError('private failure')
            if len(reads) == 2:
                return None  # a healthy empty listing resets the budget
            return approval

        with self.polling_child(campaign, path) as (child, kill), \
             patch.object(supervisor, 'MAX_POLL_FAILURES', 2), \
             patch.object(self.evidence, 'get_optional', side_effect=poll):
            self.assertEqual(campaign.invoke('rehearsal-aws', ['--provider', 'aws']), 0)
        self.assertEqual(reads, [100, 105, 110, 115])
        self.assertEqual(supervisor.read_json(path), approval)
        self.assertNotIn('private failure', (self.root / 'rehearsal-aws-observer.json').read_text())
        kill.assert_not_called()
        child.wait.assert_not_called()

    def test_gate_retries_the_identical_request_after_put_and_readback_timeouts(self):
        campaign = self.campaign()
        path, approval = self.waiting_gate()
        marker = path.with_name('gate-exported.json')
        marker.unlink()
        data = path.with_name('gate-request.json').read_bytes()
        key = self.evidence.key('gates/rehearsal-aws/request.json')
        attempts = []
        original_put, original_get = self.client.put_object, self.client.get_object

        def upload(**request):
            self.assertFalse(path.exists() or marker.exists())
            original_put(**request)
            attempts.append((time.monotonic(), request['Key'], self.client.objects[request['Key']]))
            if len(attempts) == 1:
                raise TimeoutError('ambiguous PUT')

        def readback(**request):
            self.assertFalse(path.exists() or marker.exists())
            if len(attempts) == 2:
                raise TimeoutError('readback timeout')
            return original_get(**request)

        def poll(_key):
            self.assertEqual(supervisor.read_json(marker), {'runId': approval['runId']})
            return approval

        with self.polling_child(campaign, path) as (child, kill), \
             patch.object(self.client, 'put_object', side_effect=upload), \
             patch.object(self.client, 'get_object', side_effect=readback), \
             patch.object(self.evidence, 'get_optional', side_effect=poll) as reads:
            self.assertEqual(campaign.invoke('rehearsal-aws', ['--provider', 'aws']), 0)
        self.assertEqual(attempts, [(t, key, data) for t in (100, 105, 110)])
        reads.assert_called_once()
        kill.assert_not_called()
        child.wait.assert_not_called()
        self.assertEqual(supervisor.read_json(path), approval)

    def test_gate_upload_and_approval_share_one_failure_budget(self):
        campaign = self.campaign()
        path, _ = self.waiting_gate()
        marker = path.with_name('gate-exported.json')
        marker.unlink()
        original = self.client.get_object
        def readback(**request):
            if len(self.client.puts) == 1:
                raise TimeoutError()
            return original(**request)

        with self.polling_child(campaign, path) as (child, kill), \
             patch.object(supervisor, 'MAX_POLL_FAILURES', 2), \
             patch.object(self.client, 'get_object', side_effect=readback), \
             patch.object(self.evidence, 'get_optional', side_effect=ConnectionError()) as poll, \
             self.assertRaisesRegex(RuntimeError, 'gate-transfer-failures'):
            campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
        self.assertEqual(len(self.client.puts), 2)
        self.assertTrue(marker.exists())
        self.assertFalse(path.exists())
        poll.assert_called_once()
        kill.assert_called_once_with(child.pid, signal.SIGTERM)
        child.wait.assert_called_once_with(timeout=900)

    def test_late_verified_gate_readback_does_not_admit_an_approval_poll(self):
        campaign = self.campaign()
        path, _ = self.waiting_gate()
        marker = path.with_name('gate-exported.json')
        marker.unlink()
        original = self.client.get_object
        def readback(**request):
            if len(self.client.puts) == 1:
                raise TimeoutError()
            supervisor.time.sleep(896)  # already waited five seconds before this retry
            return original(**request)

        with self.polling_child(campaign, path) as (child, kill), \
             patch.object(self.client, 'get_object', side_effect=readback), \
             patch.object(self.evidence, 'get_optional') as poll, \
             self.assertRaisesRegex(RuntimeError, 'gate-transfer-failures'):
            campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
        self.assertEqual(len(self.client.puts), 2)
        poll.assert_not_called()
        self.assertFalse(marker.exists() or path.exists())
        kill.assert_called_once_with(child.pid, signal.SIGTERM)

    def test_gate_cannot_publish_after_either_child_clock_expires_during_read_or_fsync(self):
        label = 'rehearsal-aws'
        path, approval = self.waiting_gate()
        temporary = path.with_name('gate-approved.json.tmp')
        for stage in ('read', 'fsync'):
            for clock in ('wall', 'mono'):
                with self.subTest(stage=stage, clock=clock):
                    campaign = self.campaign()
                    now = {'wall': time.time(), 'mono': time.monotonic()}
                    child = Mock(pid=12345, stdout=open(os.devnull, 'rb'), returncode=-15)
                    def poll():
                        if child.poll.call_count == 1:
                            # Poll at 7,198 s of the 7,200 s initial child budget.
                            now['wall'] += 7198
                            now['mono'] += 7198
                            return None
                        return child.returncode
                    child.poll.side_effect = poll
                    def read(_key):
                        if stage == 'read':
                            now[clock] += 5
                        return approval
                    original = supervisor.os.fsync
                    def fsync(fd):
                        original(fd)
                        if stage == 'fsync' and temporary.exists():
                            now[clock] += 5

                    with patch.object(supervisor.subprocess, 'Popen', return_value=child), \
                         patch.object(campaign, 'schedule_diagnostics'), \
                         patch.object(supervisor.os, 'killpg') as kill, \
                         patch.object(supervisor.time, 'time', side_effect=lambda: now['wall']), \
                         patch.object(supervisor.time, 'monotonic', side_effect=lambda: now['mono']), \
                         patch.object(supervisor.time, 'sleep'), patch.object(supervisor.STOP, 'wait'), \
                         patch.object(supervisor.os, 'fsync', side_effect=fsync), \
                         patch.object(self.evidence, 'get_optional', side_effect=read) as get:
                        self.assertEqual(campaign.invoke(label, ['--provider', 'aws']), 124)
                    get.assert_called_once()
                    kill.assert_called_once_with(child.pid, signal.SIGTERM)
                    self.assertEqual(campaign.terminations[label], 'child-operation-timeout')
                    self.assertFalse(path.exists() or temporary.exists())

    def test_gate_does_not_retry_denied_or_corrupt_writes_or_publish_a_changed_request(self):
        for case, message in (('deny', 'denied'), ('mismatch', 'proof-readback-mismatch'),
                              ('changed', 'gate-request-changed')):
            campaign = self.campaign()
            path, _ = self.waiting_gate()
            marker = path.with_name('gate-exported.json')
            marker.unlink()
            def readback(**request):
                if case == 'deny':
                    denied = RuntimeError('denied')
                    denied.response = {'ResponseMetadata': {'HTTPStatusCode': 403}}
                    raise denied
                if case == 'changed':
                    # Semantically identical JSON still isn't the same request.
                    local = path.with_name('gate-request.json')
                    local.write_bytes(local.read_bytes() + b'\n')
                    raise TimeoutError()
                return {'Body': MemoryBody(b'wrong')}
            with self.subTest(case=case), self.polling_child(campaign, path) as (child, kill), \
                 patch.object(self.client, 'put_object', wraps=self.client.put_object) as put, \
                 patch.object(self.client, 'get_object', side_effect=readback), \
                 patch.object(self.evidence, 'get_optional') as poll, \
                 self.assertRaisesRegex(RuntimeError, message):
                campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
            put.assert_called_once()
            poll.assert_not_called()
            self.assertFalse(marker.exists() or path.exists())
            kill.assert_called_once_with(child.pid, signal.SIGTERM)
            child.wait.assert_called_once_with(timeout=900)

    def test_gate_transport_failures_exhaust_count_or_time_and_reap_the_child(self):
        campaign = self.campaign()
        path, _ = self.waiting_gate()
        for seconds, expected in ((900, 10), (9, 2)):
            with self.subTest(seconds=seconds), self.polling_child(campaign, path) as (child, kill), \
                 patch.object(supervisor, 'MAX_POLL_FAILURE_SECONDS', seconds), \
                 patch.object(self.evidence, 'get_optional', side_effect=ConnectionError()) as poll:
                with self.assertRaisesRegex(RuntimeError, 'gate-transfer-failures'):
                    campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
                self.assertEqual(poll.call_count, expected)
                self.assertFalse(path.exists())
                kill.assert_called_once_with(child.pid, signal.SIGTERM)
                child.wait.assert_called_once_with(timeout=900)

    def test_gate_retries_s3_service_outage_but_not_denial_or_incomplete_body(self):
        campaign = self.campaign()
        path, approval = self.waiting_gate()
        key = self.evidence.key('gates/rehearsal-aws/approved.json')
        self.client.list_objects_v2 = Mock(return_value={
            'IsTruncated': False, 'KeyCount': 1, 'Contents': [{'Key': key}]})
        data = json.dumps(approval).encode()
        denied = RuntimeError('denied')
        denied.response = {'ResponseMetadata': {'HTTPStatusCode': 403}}
        unavailable = RuntimeError('unavailable')
        unavailable.response = {'ResponseMetadata': {'HTTPStatusCode': 503}}
        self.client.get_object = Mock(side_effect=[
            denied, {'Body': MemoryBody(data), 'ContentLength': len(data) + 1},
            unavailable, {'Body': MemoryBody(data), 'ContentLength': len(data)}])
        for expected in ('denied', 'incomplete-gate-approval'):
            with self.polling_child(campaign, path), self.assertRaisesRegex(RuntimeError, expected):
                campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
            self.assertFalse(path.exists())
        with self.polling_child(campaign, path) as (_, kill):
            self.assertEqual(campaign.invoke('rehearsal-aws', ['--provider', 'aws']), 0)
        kill.assert_not_called()
        self.assertEqual(supervisor.read_json(path), approval)

    def test_invalid_or_ambiguous_gate_evidence_is_fatal_on_the_first_poll(self):
        campaign = self.campaign()
        path, approval = self.waiting_gate()
        key = self.evidence.key('gates/rehearsal-aws/approved.json')
        listing = {'IsTruncated': False, 'Contents': [{'Key': key}]}
        body = json.dumps(approval).encode()
        for response, data, message in (
                (dict(listing, IsTruncated=True), body, 'ambiguous-gate-approval'),
                (dict(listing, Contents=[{'Key': key + '.bak'}]), body, 'ambiguous-gate-approval'),
                (dict(listing, Contents=[{'Key': key}] * 2), body, 'ambiguous-gate-approval'),
                (listing, b'{"runId":"other",' + body[1:], 'ambiguous-gate-approval'),
                (listing, b' ' * (supervisor.MAX_JSON + 1), 'oversized-approval'),
                (listing, b'null', 'invalid-gate-approval'), (listing, b'{', 'Expecting'),
                (listing, b'{}', 'gate-approval-mismatch'),
                (listing, json.dumps(dict(approval, unexpected=True)).encode(), 'gate-approval-mismatch'),
                (listing, json.dumps(dict(approval, policyDeploymentIds=[])).encode(), 'gate-approval-mismatch'),
                (listing, json.dumps(dict(approval, policyDeploymentIds=[
                    approval['deploymentInstanceId'], 'wsnd1_' + 'B' * 43])).encode(), 'gate-approval-mismatch'),
                (listing, json.dumps(dict(approval, runId='other')).encode(), 'gate-approval-mismatch')):
            self.client.objects[key] = data
            self.client.list_objects_v2 = Mock(return_value=response)
            with self.subTest(message=message), self.polling_child(campaign, path) as (child, kill):
                with self.assertRaisesRegex((RuntimeError, ValueError), message):
                    campaign.invoke('rehearsal-aws', ['--provider', 'aws'])
                self.client.list_objects_v2.assert_called_once()
                self.assertFalse(path.exists())
                kill.assert_called_once_with(child.pid, signal.SIGTERM)
                child.wait.assert_called_once_with(timeout=900)

    def fixture_runner(self, seconds):
        runner = self.root / 'fixture-runner.py'
        runner.write_text('import time\nprint("fixture-running", flush=True)\ntime.sleep(%d)\n' % seconds)
        self.process_patch.stop()
        return patch.multiple(supervisor, NODE=sys.executable, RUNNER=str(runner), HARNESS=str(self.root))

    def test_signal_while_a_child_runs_reaches_the_run_outcome(self):
        campaign = self.campaign()
        timer = threading.Timer(0.5, supervisor.request_stop, ('signal-SIGTERM', 15))
        with self.fixture_runner(30), patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
            timer.start()
            try:
                outcome = campaign.run_one('rehearsal-aws')
            finally:
                timer.cancel()
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')
        self.assertEqual(supervisor.read_json(campaign.state_path)['stopReason']['cause'], 'signal-SIGTERM')

    def test_service_stop_delivered_to_child_and_supervisor_reaches_the_outcome(self):
        # KillMode=control-group: systemd signals both processes at once, so
        # the child exits -15 before the supervisor terminates it.
        campaign = self.campaign()
        runner = self.root / 'fixture-runner.py'
        pid_file = self.root / 'child.pid'
        runner.write_text('import os, time\nopen(%r, "w").write(str(os.getpid()))\ntime.sleep(30)\n' % str(pid_file))
        self.process_patch.stop()

        def service_stop():
            for _ in range(100):
                if pid_file.exists() and pid_file.read_text():
                    break
                time.sleep(0.05)
            os.kill(int(pid_file.read_text()), signal.SIGTERM)
            os.kill(os.getpid(), signal.SIGTERM)

        with self.signal_handlers(), \
             patch.multiple(supervisor, NODE=sys.executable, RUNNER=str(runner), HARNESS=str(self.root)), \
             patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
            timer = threading.Thread(target=service_stop)
            timer.start()
            outcome = campaign.run_one('rehearsal-aws')
            timer.join(10)
        self.assertEqual(outcome['stopReason'], 'signal-SIGTERM')

    def test_unrelated_child_failure_gets_no_stop_cause(self):
        for body in ('raise SystemExit(3)\n', 'import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n'):
            with self.subTest(body=body):
                campaign = self.campaign()
                runner = self.root / 'fixture-runner.py'
                runner.write_text(body)
                self.process_patch.stop()
                with patch.multiple(supervisor, NODE=sys.executable, RUNNER=str(runner), HARNESS=str(self.root)), \
                     patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
                    outcome = campaign.run_one('rehearsal-aws')
                self.assertNotIn('stopReason', outcome)
                self.assertFalse(supervisor.STOP.is_set())

    def test_deadline_and_child_timeout_are_distinct_from_a_stop(self):
        # Campaign deadline already passed at entry, with no signal.
        campaign = self.campaign()
        campaign.deadline = time.time() - 1
        with patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome), \
             patch.object(campaign, 'invoke') as invoke:
            outcome = campaign.run_one('rehearsal-aws')
        invoke.assert_not_called()
        self.assertEqual((outcome['failureType'], outcome['stopReason']), ('CampaignStopped', 'campaign-deadline'))
        self.assertFalse(supervisor.STOP.is_set())
        self.assertNotIn('stopReason', supervisor.read_json(campaign.state_path))
        # The campaign deadline expires while a child runs.
        campaign = self.campaign()
        campaign.deadline = time.time() + 1
        campaign.monotonic_deadline = time.monotonic() + 1
        with self.fixture_runner(30), patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
            outcome = campaign.run_one('rehearsal-aws')
        self.assertEqual(outcome['stopReason'], 'campaign-deadline')
        # The child's own operation budget expires; the campaign continues.
        label = 'soak-hetzner'
        run_dir = self.running_rehearsal(label)
        campaign = self.campaign()
        with self.fixture_runner(30), patch.object(supervisor, 'RESUME_BUDGET', 1), \
             patch.object(campaign, 'export_observation'), patch.object(campaign, 'wait_for_tick'), \
             patch.object(campaign, 'settle', side_effect=lambda _label, outcome: outcome):
            outcome = campaign.run_one(label)
        self.assertEqual((outcome['observerExitCode'], outcome['stopReason']), (124, 'child-operation-timeout'))
        self.assertFalse(supervisor.STOP.is_set())
        self.assertNotIn('stopReason', supervisor.read_json(campaign.state_path))
        self.assertTrue(run_dir.exists())

    def test_exports_bounded_real_log_bytes_and_fsynced_lifecycle_events(self):
        campaign = self.campaign()
        label = 'soak-aws'
        (self.root / (label + '.log')).write_bytes(b'fixed phase output\n')
        (self.root / (label + '.log.1')).write_bytes(b'previous phase output\n')
        campaign.event(label, 'child-term-requested', pid=42, reason='operation-deadline')
        item = campaign.export_logs(label)
        data = self.client.objects[item['key']]
        self.assertEqual(hashlib.sha256(data).hexdigest(), item['sha256'])
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
            self.assertEqual(set(archive.getnames()), {label + '.log', label + '.log.1', label + '-observer.json'})
            event = json.load(archive.extractfile(label + '-observer.json'))['events'][0]
            self.assertEqual(event['reason'], 'operation-deadline')
        self.assertNotIn(TOKEN.encode(), data)

    def test_log_export_refuses_symlink_or_excessive_log(self):
        campaign = self.campaign()
        label = 'soak-aws'
        source = self.root / (label + '.log')
        source.symlink_to(self.root / 'supervisor.json')
        with self.assertRaisesRegex(RuntimeError, 'diagnostic-log-limit'):
            campaign.export_logs(label)
        source.unlink()
        with source.open('wb') as output:
            output.truncate(4198401)
        with self.assertRaisesRegex(RuntimeError, 'diagnostic-log-limit'):
            campaign.export_logs(label)

    def test_exports_numeric_controller_health_without_environment(self):
        campaign = self.campaign()
        with patch.dict(os.environ, {'HETZNER_TOKEN': TOKEN}):
            campaign.export_controller()
        data = self.client.objects['fixture-campaign/supervisor-diagnostics.json']
        value = json.loads(data)
        self.assertGreater(value['diskAvailableBytes'], 0)
        self.assertEqual(value['campaignId'], self.config['campaignId'])
        self.assertNotIn(TOKEN.encode(), data)

    def test_real_child_output_is_visible_before_exit_and_stop_cause_is_exportable(self):
        campaign = self.campaign()
        label = 'soak-aws'
        runner = self.root / 'fixture-runner.py'
        runner.write_text("import time\nprint('fixture-running', flush=True)\ntime.sleep(30)\n")
        self.process_patch.stop()
        visible = []
        def stop():
            logfile = self.root / (label + '.log')
            visible.append(logfile.exists() and 'fixture-running' in logfile.read_text())
            supervisor.request_stop('signal', 15)
        timer = threading.Timer(0.5, stop)
        timer.start()
        try:
            with patch.object(supervisor, 'NODE', sys.executable), \
                 patch.object(supervisor, 'RUNNER', str(runner)), \
                 patch.object(supervisor, 'HARNESS', str(self.root)):
                code = campaign.invoke(label, ['--resume'])
        finally:
            timer.cancel()
        self.assertEqual(code, 124)
        self.assertEqual(visible, [True])
        events = supervisor.read_json(self.root / (label + '-observer.json'))['events']
        stopped = next(event for event in events if event['event'] == 'child-term-requested')
        self.assertEqual(stopped['reason'], 'supervisor-stop')
        self.assertEqual(stopped['stopReason']['signal'], 15)
        self.assertEqual(events[-1]['event'], 'child-exited')
        self.assertEqual(events[-1]['exitCode'], -15)
        item = campaign.export_logs(label)
        self.assertIn(item['key'], self.client.objects)

    def write(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        supervisor.atomic_json(path, value)

    def run_fixture(self, label='soak-hetzner', passed=False, workspace=True):
        run_dir = supervisor.safe_relative_run(label)
        run_dir.mkdir(parents=True)
        provider = label.split('-')[-1]
        self.write(run_dir / 'run.json', absence_files(provider)['run.json'])
        self.write(run_dir / 'report.json', {
            'status': 'passed' if passed else 'failed', 'provider': provider,
            'workspaceRemoved': not workspace,
            'cleanup': {'status': 'unknown'} if workspace else retire(run_dir),
        })
        self.write(run_dir / 'soak-progress.json', {
            'complete': passed, 'completedRuns': 288 if passed else 16,
            'observations': {'completedRuns': 288 if passed else 16},
            'endAt': 123456789,
        })
        if workspace:
            (run_dir / 'workspace').mkdir(mode=0o700)
        return run_dir

    def saved_outcome(self, campaign, label, passed=False, settled=False):
        outcome = {
            'provider': label.split('-')[-1], 'label': label,
            'status': 'passed' if passed else 'failed', 'complete': passed,
            'completedRuns': 288 if passed else 16,
            'cleanupVerifiedAbsent': settled, 'proofExported': settled,
            'settlementAttempts': 1 if settled else 0,
        }
        campaign.state['runs'][label] = dict(outcome)
        campaign.save()
        return outcome

    def cleanup_success(self, run_dir):
        shutil.rmtree(run_dir / 'workspace')
        self.write(run_dir / 'cleanup-report.json', {
            'status': 'passed', 'workspaceRemoved': True, 'provider': run_dir.name.split('-')[-1],
            'cleanup': retire(run_dir),
        })

    def test_saved_passed_run_survives_restart_without_any_new_work(self):
        label = 'soak-aws'
        self.run_fixture(label, passed=True, workspace=False)
        original = self.campaign()
        expected = self.saved_outcome(original, label, passed=True, settled=True)
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke, patch.object(restarted, 'export_run') as export:
            self.assertEqual(restarted.run_one(label), expected)
        invoke.assert_not_called()
        export.assert_not_called()
        self.assertEqual(restarted.state['startedAt'], original.state['startedAt'])
        self.assertEqual(supervisor.read_json(restarted.state_path)['runs'][label], expected)

    def test_completed_report_survives_restart_before_supervisor_outcome_was_saved(self):
        label = 'soak-aws'
        self.run_fixture(label, passed=True, workspace=False)
        campaign = self.campaign()
        with patch.object(campaign, 'invoke') as invoke:
            result = campaign.run_one(label)
        invoke.assert_not_called()
        self.assertEqual(result['status'], 'passed')
        self.assertTrue(result['complete'])
        self.assertEqual(result['completedRuns'], 288)
        self.assertTrue(result['cleanupVerifiedAbsent'])
        self.assertTrue(result['proofExported'])
        self.assertIn('fixture-campaign/runs/soak-aws/export.json', self.client.objects)

    def test_retained_failed_run_retries_export_without_repeating_successful_cleanup(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        original = self.campaign()
        self.saved_outcome(original, label)
        restarted = self.campaign(creator=False)
        self.client.fail_once_suffix = '/export.json'

        def clean(request_label, arguments, cleanup=False):
            self.assertEqual(request_label, label)
            self.assertEqual(arguments, ['--cleanup', str(run_dir)])
            self.assertTrue(cleanup)
            self.cleanup_success(run_dir)
            return 0

        with patch.object(restarted, 'invoke', side_effect=clean) as invoke, patch.object(supervisor.time, 'sleep') as sleep:
            result = restarted.run_one(label)
        self.assertEqual(invoke.call_count, 1)
        sleep.assert_called_once_with(5)
        self.assertEqual(result['status'], 'failed')
        self.assertFalse(result['complete'])
        self.assertEqual(result['completedRuns'], 16)
        # Cleanup succeeded once; only the export was retried.
        self.assertEqual((result['settlementAttempts'], result['exportAttempts']), (1, 2))
        self.assertTrue(result['cleanupVerifiedAbsent'])
        self.assertTrue(result['proofExported'])
        self.assertFalse((run_dir / 'workspace').exists())
        again = self.campaign(creator=False)
        with patch.object(again, 'invoke') as invoke_again:
            self.assertEqual(again.run_one(label), result)
        invoke_again.assert_not_called()

    def test_last_cleanup_child_finishes_before_supervisor_can_record_it(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        original = self.campaign()
        outcome = self.saved_outcome(original, label)
        outcome.update(settlementAttempts=supervisor.CLEANUP_ATTEMPTS, proofExported=True)
        original.put_outcome(label, outcome)
        self.cleanup_success(run_dir)
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke:
            self.assertEqual(restarted.run(), 0)
        invoke.assert_not_called()
        result = restarted.state['runs'][label]
        self.assertTrue(result['cleanupVerifiedAbsent'])
        self.assertEqual(result['settlementAttempts'], supervisor.CLEANUP_ATTEMPTS)
        self.assertEqual(result['status'], 'failed')
        self.assertIn('fixture-campaign/runs/soak-hetzner/cleanup-report.json', self.client.objects)

    def test_last_cleanup_receipt_for_different_placement_cannot_settle_after_restart(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        original = self.campaign()
        outcome = self.saved_outcome(original, label)
        original.put_outcome(label, dict(outcome, settlementAttempts=supervisor.CLEANUP_ATTEMPTS))
        self.cleanup_success(run_dir)
        run = supervisor.read_json(run_dir / 'run.json')
        self.write(run_dir / 'run.json', dict(run, placement='nbg1'))
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke, patch.object(supervisor.time, 'sleep'), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        invoke.assert_not_called()
        result = restarted.state['runs'][label]
        self.assertFalse(result['cleanupVerifiedAbsent'])
        self.assertEqual(result['status'], 'failed')

    def test_failed_cleanup_has_three_total_attempts_across_restarts_and_exports_recovery(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        (run_dir / 'workspace' / 'app-linux-x64').write_bytes(b'\x7fELF SEA fixture')
        original = self.campaign()
        self.saved_outcome(original, label)
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke', return_value=1) as invoke, patch.object(supervisor.time, 'sleep'):
            result = restarted.run_one(label)
        self.assertEqual(invoke.call_count, 3)
        for call in invoke.call_args_list:
            self.assertEqual(call.args, (label, ['--cleanup', str(run_dir)]))
            self.assertEqual(call.kwargs, {'cleanup': True})
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['settlementAttempts'], 3)
        self.assertFalse(result['cleanupVerifiedAbsent'])
        self.assertTrue(result['proofExported'])
        self.assertTrue((run_dir / 'workspace').is_dir())
        recovery_key = 'fixture-campaign/runs/soak-hetzner/recovery.tar.gz'
        self.assertEqual(self.client.puts.count(recovery_key), 3)
        self.assertEqual(self.client.gets.count(recovery_key), 3)
        again = self.campaign(creator=False)
        with patch.object(again, 'invoke') as invoke_again, patch.object(again, 'export_run') as export_again:
            self.assertEqual(again.run_one(label), result)
        invoke_again.assert_not_called()
        export_again.assert_not_called()

    def test_failed_retained_report_with_stale_progress_never_resumes_work(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign()

        def clean(request_label, arguments, cleanup=False):
            self.assertEqual(request_label, label)
            self.assertEqual(arguments, ['--cleanup', str(run_dir)])
            self.assertTrue(cleanup)
            self.cleanup_success(run_dir)
            return 0

        with patch.object(campaign, 'invoke', side_effect=clean) as invoke:
            result = campaign.run_one(label)
        self.assertEqual(invoke.call_count, 1)
        self.assertEqual(result['status'], 'failed')
        self.assertFalse(result['complete'])
        self.assertEqual(result['completedRuns'], 16)
        self.assertTrue(result['cleanupVerifiedAbsent'])
        self.assertTrue(result['proofExported'])

    def test_new_cleanup_cannot_reuse_a_stale_export_flag_when_final_export_fails(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign()
        previous = self.saved_outcome(campaign, label)
        previous.update(proofExported=True, settlementAttempts=2)
        campaign.state['runs'][label] = previous
        campaign.save()
        restarted = self.campaign(creator=False)
        self.client.fail_once_suffix = '/export.json'
        persisted_export_flags = []

        def clean(_label, _arguments, cleanup=False):
            self.assertTrue(cleanup)
            persisted_export_flags.append(
                supervisor.read_json(restarted.state_path)['runs'][label]['proofExported'])
            self.cleanup_success(run_dir)
            return 0

        with patch.object(restarted, 'invoke', side_effect=clean) as invoke, patch.object(supervisor.time, 'sleep'):
            result = restarted.run_one(label)
        self.assertEqual(invoke.call_count, 1)
        self.assertEqual(result['settlementAttempts'], 3)
        self.assertTrue(result['cleanupVerifiedAbsent'])
        # The stale flag was cleared before the new cleanup ran; the failed
        # final export is then retried, independently of the cleanup cap.
        self.assertEqual(persisted_export_flags, [False])
        self.assertEqual(result['exportAttempts'], 2)
        self.assertTrue(result['proofExported'])

    def test_external_stop_nearby_preserves_recovery_authority_without_starting_cleanup(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        self.config['stopAt'] = time.time() + 1800
        campaign = self.campaign()
        self.saved_outcome(campaign, label)
        with patch.object(campaign, 'invoke') as invoke, patch.object(campaign, 'export_run') as export:
            result = campaign.run_one(label)
        invoke.assert_not_called()
        export.assert_not_called()
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['settlementDeferred'], 'external-stop-close-preserve-authority')
        self.assertEqual(result['settlementAttempts'], 0)
        self.assertTrue((run_dir / 'workspace').is_dir())

    def test_repair_reconciles_already_valid_receipts_inside_the_reserve(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign(creator=False)
        self.saved_outcome(campaign, label)
        campaign.state['status'] = 'failed'
        self.cleanup_success(run_dir)
        self.config['stopAt'] = time.time() + 100
        with patch.object(campaign, 'invoke') as invoke:
            self.assertEqual(campaign.repair_cleanup(label), 0)
        invoke.assert_not_called()
        state = json.loads(self.client.objects['fixture-campaign/supervisor.json'])
        self.assertEqual(state['status'], 'failed')
        self.assertIs(state['runs'][label]['cleanupVerifiedAbsent'], True)
        self.assertIn('fixture-campaign/runs/soak-hetzner/cleanup-report.json', self.client.objects)

    def test_slow_sdk_initialization_cannot_authorize_post_stop_repair(self):
        label = 'soak-hetzner'
        self.run_fixture(label)
        campaign = self.campaign(creator=False)
        self.saved_outcome(campaign, label)
        campaign.state['status'] = 'failed'
        campaign.save()
        now = [1900000000.0]
        self.config.update(stopAt=now[0] + 5, region='us-east-2')
        read = supervisor.read_json
        def local_json(path):
            return self.config if path.name == 'campaign.json' else read(path)
        def slow_client(*args, **kwargs):
            now[0] += 10
            return Mock()
        sdk = Mock(client=Mock(side_effect=slow_client))
        with patch.dict(sys.modules, {'boto3': sdk, 'botocore': Mock(), 'botocore.config': Mock()}), \
             patch.object(sys, 'argv', ['supervisor.py', '--repair-cleanup', label]), \
             patch.object(supervisor, 'read_json', side_effect=local_json), \
             patch.object(supervisor, 'install_signal_handlers'), patch.object(os, 'umask'), \
             patch.object(supervisor.time, 'time', side_effect=lambda: now[0]), \
             patch.object(supervisor.Campaign, 'invoke') as invoke, self.assertRaises(supervisor.CleanupDeferred):
            supervisor.main()
        self.assertGreater(now[0], self.config['stopAt'])
        invoke.assert_not_called()
        self.assertNotIn('manualCleanupAttempts', read(campaign.state_path)['runs'][label])

    def test_only_explicit_post_stop_repair_can_spawn_after_the_scheduled_stop(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign(creator=False)
        self.saved_outcome(campaign, label)
        campaign.state['status'] = 'failed'
        campaign.save()
        with patch.object(supervisor.subprocess, 'Popen', side_effect=OSError('spawn attempted')) as popen:
            self.config['stopAt'] = time.time() + 1800
            with self.assertRaises(supervisor.CleanupDeferred):
                campaign.repair_cleanup(label)
            self.assertNotIn('manualCleanupAttempts', campaign.state['runs'][label])
            self.config['stopAt'] = time.time() - 1800
            with self.assertRaises(supervisor.CleanupDeferred):
                campaign.invoke(label, ['--cleanup', str(run_dir)], cleanup=True)
            popen.assert_not_called()
            with self.assertRaisesRegex(OSError, 'spawn attempted'):
                campaign.repair_cleanup(label)
            popen.assert_called_once()

    def test_manual_cleanup_repairs_evidence_without_changing_failed_work_or_automatic_budget(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign()
        previous = self.saved_outcome(campaign, label)
        previous.update(settlementAttempts=3, proofExported=True)
        campaign.state.update(status='failed')
        campaign.state['runs'][label] = previous
        campaign.save()
        persisted_export_flags = []

        def clean(request_label, arguments, cleanup=False, *, post_stop_repair=False):
            self.assertFalse(post_stop_repair)
            self.assertEqual(request_label, label)
            self.assertEqual(arguments, ['--cleanup', str(run_dir)])
            self.assertTrue(cleanup)
            persisted_export_flags.append(
                supervisor.read_json(campaign.state_path)['runs'][label]['proofExported'])
            self.cleanup_success(run_dir)
            return 0

        with patch.object(campaign, 'invoke', side_effect=clean) as invoke:
            self.assertEqual(campaign.repair_cleanup(label), 0)
        self.assertEqual(invoke.call_count, 1)
        self.assertEqual(persisted_export_flags, [False])
        saved = supervisor.read_json(campaign.state_path)
        result = saved['runs'][label]
        self.assertEqual(saved['status'], 'failed')
        self.assertEqual(result['status'], 'failed')
        self.assertFalse(result['complete'])
        self.assertEqual(result['completedRuns'], 16)
        self.assertEqual(result['settlementAttempts'], 3)
        self.assertEqual(result['manualCleanupAttempts'], 1)
        self.assertTrue(result['cleanupVerifiedAbsent'])
        self.assertTrue(result['proofExported'])
        self.assertIn('fixture-campaign/runs/soak-hetzner/export.json', self.client.objects)
        self.assertIn('fixture-campaign/supervisor.json', self.client.objects)

    def test_manual_cleanup_rejects_active_or_passed_authority_without_actions(self):
        label = 'soak-hetzner'
        self.run_fixture(label)
        campaign = self.campaign()
        for campaign_status, run_status in (
            ('failed', 'running'), ('failed', 'passed'),
            ('running', 'failed'), ('passed', 'failed'),
        ):
            with self.subTest(campaign=campaign_status, run=run_status):
                outcome = self.saved_outcome(campaign, label)
                outcome['status'] = run_status
                campaign.state['runs'][label] = outcome
                campaign.state['status'] = campaign_status
                campaign.save()
                before = campaign.state_path.read_bytes()
                with patch.object(campaign, 'invoke') as invoke, patch.object(campaign, 'export_run') as export:
                    with self.assertRaisesRegex(RuntimeError, 'repair-requires-terminal-failed-proof'):
                        campaign.repair_cleanup(label)
                invoke.assert_not_called()
                export.assert_not_called()
                self.assertEqual(campaign.state_path.read_bytes(), before)
                self.assertEqual(self.client.puts, [])

    def test_manual_cleanup_export_failure_keeps_persisted_proof_invalid_and_failed(self):
        label = 'soak-hetzner'
        run_dir = self.run_fixture(label)
        campaign = self.campaign()
        outcome = self.saved_outcome(campaign, label)
        outcome.update(settlementAttempts=3, proofExported=True)
        campaign.state['runs'][label] = outcome
        campaign.state['status'] = 'failed'
        campaign.save()
        self.client.fail_once_suffix = '/export.json'

        def clean(request_label, arguments, cleanup=False, *, post_stop_repair=False):
            self.assertFalse(post_stop_repair)
            self.assertEqual(request_label, label)
            self.assertEqual(arguments, ['--cleanup', str(run_dir)])
            self.assertTrue(cleanup)
            self.cleanup_success(run_dir)
            return 0

        with patch.object(campaign, 'invoke', side_effect=clean) as invoke:
            with self.assertRaisesRegex(RuntimeError, 'injected-export-failure'):
                campaign.repair_cleanup(label)
        self.assertEqual(invoke.call_count, 1)
        self.assertFalse((run_dir / 'workspace').exists())
        saved = supervisor.read_json(campaign.state_path)
        retained = saved['runs'][label]
        self.assertEqual(saved['status'], 'failed')
        self.assertEqual(retained['status'], 'failed')
        self.assertFalse(retained['proofExported'])
        self.assertFalse(retained['complete'])
        self.assertEqual(retained['completedRuns'], 16)
        self.assertEqual(retained['settlementAttempts'], 3)
        self.assertEqual(retained['manualCleanupAttempts'], 1)
        self.assertNotIn('fixture-campaign/runs/soak-hetzner/export.json', self.client.objects)
        self.assertNotIn('fixture-campaign/supervisor.json', self.client.objects)

    def test_recovery_archive_preserves_seas_journal_and_ssh_authority_only_within_run(self):
        run_dir = self.run_fixture()
        fixtures = {
            'workspace/app-linux-x64': (b'\x7fELF SEA revision A fixture', 0o755),
            'workspace/app-next-linux-x64': (b'\x7fELF SEA revision B fixture', 0o755),
            'workspace/data/apps/fixture/control/single-node-deployments/v3/deployment/journal/journal-0000000000000000.json': (b'{"journalId":"fixture-journal"}\n', 0o600),
            'workspace/data/single-node-deployment-ssh/v1/identity/private-key': (b'fixture-private-key-not-an-actual-key\n', 0o600),
            'workspace/data/single-node-deployment-ssh/v1/identity/known-hosts': (b'fixture-host-key-not-an-actual-key\n', 0o600),
        }
        for relative, (data, mode) in fixtures.items():
            path = run_dir / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(mode)
        unrelated = self.root / 'homes' / 'hetzner' / 'credential-fixture'
        unrelated.parent.mkdir(parents=True)
        unrelated.write_text(TOKEN)
        expected = {str(path.relative_to(self.root)): path.read_bytes()
                    for path in run_dir.rglob('*') if path.is_file()}
        destination = self.root / 'recovery.tar.gz'
        counts = supervisor.recovery_archive(run_dir, destination)
        self.assertEqual(counts, {'files': len(expected), 'uncompressedBytes': sum(map(len, expected.values()))})
        with tarfile.open(destination, 'r:gz') as archive:
            self.assertEqual(set(archive.getnames()), set(expected))
            for member in archive.getmembers():
                self.assertTrue(member.isfile())
                self.assertTrue(member.name.startswith('runs/soak-hetzner/'))
                self.assertNotIn('..', Path(member.name).parts)
                self.assertEqual(archive.extractfile(member).read(), expected[member.name])
            self.assertEqual(archive.getmember('runs/soak-hetzner/workspace/app-linux-x64').mode, 0o755)
            self.assertEqual(archive.getmember('runs/soak-hetzner/workspace/data/single-node-deployment-ssh/v1/identity/private-key').mode, 0o600)
        self.assertTrue((run_dir / 'workspace').is_dir())

    def test_recovery_archive_rejects_file_directory_root_and_ancestor_symlinks(self):
        for kind in ('file', 'directory', 'root', 'ancestor'):
            with self.subTest(kind=kind):
                sandbox = self.parent / kind
                sandbox.mkdir()
                root = sandbox / 'controller'
                root.mkdir()
                outside = sandbox / 'outside'
                outside.mkdir()
                (outside / 'sentinel').write_text('external fixture must not enter archive')
                run_dir = root / 'runs' / 'soak-hetzner'
                if kind == 'ancestor':
                    (root / 'runs').symlink_to(outside, target_is_directory=True)
                    run_dir.mkdir()
                    (run_dir / 'fixture').write_text('run fixture')
                else:
                    run_dir.parent.mkdir()
                    if kind == 'root':
                        run_dir.symlink_to(outside, target_is_directory=True)
                    else:
                        run_dir.mkdir()
                        (run_dir / 'link').symlink_to(
                            outside / 'sentinel' if kind == 'file' else outside,
                            target_is_directory=kind == 'directory')
                destination = root / 'recovery.tar.gz'
                with patch.object(supervisor, 'ROOT', root):
                    with self.assertRaises(RuntimeError):
                        supervisor.recovery_archive(run_dir, destination)
                self.assertFalse(destination.exists())
                self.assertEqual((outside / 'sentinel').read_text(), 'external fixture must not enter archive')

    def test_provider_environments_do_not_inherit_ambient_secrets(self):
        ambient = {
            'AWS_PROFILE': 'fixture-profile', 'AWS_ACCESS_KEY_ID': 'fixture-access-key',
            'AWS_SECRET_ACCESS_KEY': 'fixture-secret-key', 'AWS_SESSION_TOKEN': 'fixture-session',
            'AWS_WEB_IDENTITY_TOKEN_FILE': '/fixture/token', 'HCLOUD_TOKEN': 'wrong-fixture-token',
            'HETZNER_TOKEN': 'wrong-fixture-token', 'GITHUB_TOKEN': 'fixture-github-token',
            'NODE_AUTH_TOKEN': 'fixture-npm-token', 'SSH_AUTH_SOCK': '/fixture/agent',
            'NODE_OPTIONS': '--require=/fixture/untrusted.js',
        }
        with patch.dict(os.environ, ambient):
            aws = supervisor.provider_environment('aws', TOKEN)
            hetzner = supervisor.provider_environment('hetzner', TOKEN)
        for name in ambient:
            self.assertNotIn(name, aws)
            if name != 'HCLOUD_TOKEN':
                self.assertNotIn(name, hetzner)
        self.assertNotIn(TOKEN, aws.values())
        self.assertEqual(hetzner['HCLOUD_TOKEN'], TOKEN)
        self.assertFalse(any(name.startswith('AWS_') for name in hetzner))
        self.assertEqual(aws['AWS_REGION'], 'us-east-2')
        self.assertEqual(aws['AWS_DEFAULT_REGION'], 'us-east-2')
        self.assertNotEqual(aws['HOME'], hetzner['HOME'])
        self.assertEqual(aws['PATH'], '/opt/wharfie-soak/node/bin:/usr/bin:/bin')
        with self.assertRaisesRegex(RuntimeError, 'invalid-provider'):
            supervisor.provider_environment('unexpected', TOKEN)


if __name__ == '__main__':
    unittest.main()
