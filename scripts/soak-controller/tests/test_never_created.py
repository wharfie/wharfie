"""A run that never attempted apply settles cleanup without becoming a pass."""
import contextlib
import copy
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ops
import template
from test_controller import config as controller_config, fake_gate
from test_supervisor import supervisor, MemoryEvidenceClient, TOKEN, absence_files, retire

RUN_ID = '00000000-0000-4000-8000-000000000001'
# Hours before the external stop that `apply` and `start` must leave beyond the soak.
START_RESERVE_HOURS = (ops.latest_start.__globals__['SUPERVISOR_STOP_RESERVE'] + ops.SETUP_BUDGET
                       + ops.latest_start.__globals__['FINAL_OBSERVATION_MARGIN']) / 3600
PRE_APPLY_PHASES = ['package', 'verify-executable', 'local-cli', 'preview']


def evidence(provider='hetzner'):
    """Runner files for a soak that failed at preview, modelled on November."""
    run = {
        'format': 'wharfie.live-deployment.run.v1', 'runId': RUN_ID, 'provider': provider,
        'placement': 'us-east-2' if provider == 'aws' else 'fsn1',
        'deploymentId': 'acceptance-' + RUN_ID, 'deploymentInstanceId': None,
        'applyAttempted': False,
    }
    report = {
        'format': 'wharfie.live-deployment.run.v1', 'mode': 'soak', 'provider': provider,
        'status': 'failed', 'failure': {'phase': 'preview', 'command': 'packaged-app', 'status': 1},
        'cleanup': {'status': 'not-created'}, 'workspaceRemoved': True,
        'phases': [{'phase': name, 'status': 'passed'} for name in PRE_APPLY_PHASES[:-1]] + [
            {'phase': 'preview', 'status': 1, 'result': 'failed'},
            {'phase': 'prepare-removal', 'status': 'passed'},
            {'phase': 'remove-workspace', 'status': 'passed'}],
    }
    retirement = {
        'format': 'wharfie.live-deployment.retirement.v1',
        'binding': {'runId': RUN_ID, 'deploymentId': 'acceptance-' + RUN_ID,
                    'deploymentInstanceId': None, 'provider': provider,
                    'runStateId': supervisor.run_state_id(run)},
        'cleanup': {'status': 'not-created'},
    }
    cleanup = {
        'format': 'wharfie.live-deployment.run.v1', 'mode': 'cleanup', 'provider': provider,
        'status': 'passed', 'failure': None, 'cleanup': {'status': 'not-created'},
        'workspaceRemoved': True, 'phases': [{'phase': 'remove-workspace', 'status': 'passed'}],
    }
    return {'run.json': run, 'report.json': report, 'retirement.json': retirement,
            'cleanup-report.json': cleanup}


def apply_failure(files):
    """The same run after `prepare-apply` persisted a possible mutation."""
    files['run.json']['applyAttempted'] = True
    files['report.json']['failure'] = {'phase': 'apply', 'command': 'packaged-app', 'status': 1}
    files['report.json']['phases'][-3:] = [
        {'phase': 'preview', 'status': 'passed'}, {'phase': 'preview-next', 'status': 'passed'},
        {'phase': 'prepare-apply', 'status': 'passed'}, {'phase': 'apply', 'status': 1},
        {'phase': 'cleanup', 'status': 1}]
    for name in ('report.json', 'cleanup-report.json'):
        files[name]['cleanup'] = {'status': 'unknown'}
    files['retirement.json']['cleanup'] = {'status': 'unknown'}
    return files


def missing_journal():
    files = apply_failure(evidence())
    del files['retirement.json']
    instance = 'wsnd1_' + 'A' * 43
    files['run.json']['deploymentInstanceId'] = instance
    for name in ('report.json', 'cleanup-report.json'):
        files[name].update(status='failed', workspaceRemoved=False, cleanup={
            'status': 'manual-inventory-required', 'reason': 'apply-journal-missing',
            'provider': 'hetzner', 'deploymentInstanceId': instance, 'failure': {'phase': 'cleanup'}})
    return files


def accepted(files, provider='hetzner'):
    return supervisor.never_created_evidence(
        provider, files['run.json'], files['report.json'], files['retirement.json'],
        files['cleanup-report.json'])


def operations_files():
    return {name: ops.sha256(ops.HERE / name) for name in [
        *template.RUNTIME_FILES, 'wharfie-soak.service', 'policy.py', 'template.py', 'ops.py']}


class NeverCreatedEvidenceTests(unittest.TestCase):
    def test_run_state_identity_matches_the_real_js_canonicalizer(self):
        runs = [evidence()['run.json'], absence_files('aws')['run.json']]
        runs.append(dict(runs[1], artifactRecord={'size': 175639744, 'label': 'é\n"☃',
                                                 'z': [None, True, False, {'b': 0, 'a': 'nested'}],
                                                 '10': 10, '2': 2, '🌎': 1, '\ue000': 2},
                         soak={'startedAt': 1800000000000, 'durationMs': 172800000}))
        script = '''
import { readFileSync } from 'node:fs';
import { createCanonicalJsonSha256Id } from './src/core/runtime/content-id.js';
const runs = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(runs.map(value => createCanonicalJsonSha256Id({
  domain: 'wharfie:live-deployment-run:v1', prefix: 'wlrs1', value,
}))));
'''
        actual = subprocess.run(['node', '--input-type=module', '-e', script], check=True,
                                cwd=Path(__file__).resolve().parents[3], input=json.dumps(runs),
                                capture_output=True, text=True, timeout=30)
        self.assertEqual([supervisor.run_state_id(run) for run in runs], json.loads(actual.stdout))

    def test_accepts_exact_pre_apply_failure_evidence(self):
        self.assertTrue(accepted(evidence()))
        files = evidence()
        files['report.json']['failure']['phase'] = 'package'
        files['report.json']['phases'] = [{'phase': 'package', 'status': 1},
                                          {'phase': 'remove-workspace', 'status': 'passed'}]
        self.assertTrue(accepted(files))

    def test_rejects_any_possible_mutation_or_inconsistent_identity(self):
        cases = {
            'deployment identity': lambda f: f['retirement.json']['binding'].update(
                deploymentInstanceId='wsnd1_' + 'A' * 43),
            'run deployment identity': lambda f: f['run.json'].update(deploymentInstanceId='wsnd1_' + 'A' * 43),
            'apply attempted': lambda f: f['run.json'].update(applyAttempted=True),
            'missing apply flag': lambda f: f['run.json'].pop('applyAttempted'),
            'apply phase recorded': lambda f: f['report.json']['phases'].insert(
                4, {'phase': 'prepare-apply', 'status': 'passed'}),
            'later failure phase': lambda f: f['report.json']['failure'].update(phase='apply'),
            'passed report': lambda f: f['report.json'].update(status='passed'),
            'absent instead of not-created': lambda f: f['cleanup-report.json'].update(
                cleanup={'status': 'absent'}),
            'retained workspace': lambda f: f['cleanup-report.json'].update(workspaceRemoved=False),
            'foreign retirement run': lambda f: f['retirement.json']['binding'].update(runId='other'),
            'missing state id': lambda f: f['retirement.json']['binding'].pop('runStateId'),
            'wrong format': lambda f: f['retirement.json'].update(format='other'),
            'changed placement': lambda f: f['run.json'].update(placement='other'),
            'extra binding': lambda f: f['retirement.json']['binding'].update(unexpected=True),
            'unsafe integer': lambda f: f['run.json'].update(size=2**53),
            'foreign provider': lambda f: f['retirement.json']['binding'].update(provider='aws'),
            'extra cleanup detail': lambda f: f['retirement.json']['cleanup'].update(reason='lost'),
            'empty phases': lambda f: f['report.json'].update(phases=[]),
            'missing providers': lambda f: [f[n].pop('provider') for n in ('run.json', 'report.json')]
                and f['retirement.json']['binding'].pop('provider'),
            'missing run identities': lambda f: f['run.json'].pop('runId')
                and f['retirement.json']['binding'].pop('runId'),
            'preview-next failure': lambda f: f['report.json'].update(
                failure={'phase': 'preview-next', 'status': 1},
                phases=[{'phase': 'preview', 'status': 'passed'}, {'phase': 'preview-next', 'status': 1},
                        {'phase': 'remove-workspace', 'status': 'passed'}]),
        }
        for name, change in cases.items():
            with self.subTest(name):
                files = evidence()
                change(files)
                self.assertFalse(accepted(files))
        self.assertFalse(accepted(apply_failure(evidence())))
        self.assertFalse(accepted(evidence(), provider='aws'))
        self.assertFalse(accepted(evidence('foreign'), provider='foreign'))
        self.assertFalse(supervisor.never_created_evidence('hetzner', [], {}, {}, {}))


class NeverCreatedSupervisorTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='wharfie-never-created-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        root_patch = patch.object(supervisor, 'ROOT', self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        supervisor.STOP.clear()
        supervisor.STOP_REASON = None
        supervisor.STOP_RECORD = None
        self.addCleanup(supervisor.STOP.clear)
        self.config = {'campaignId': 'fixture-campaign', 'specSha256': 'a' * 64,
                       'sourceCommit': 'b' * 40, 'controllerIpv4': '192.0.2.15',
                       'stopAt': time.time() + 80 * 3600, 'soakHours': 72,
                       'bucket': 'fixture-bucket-never-contacted'}
        self.client = MemoryEvidenceClient()
        process_patch = patch.object(supervisor.subprocess, 'Popen',
                                     side_effect=AssertionError('unexpected subprocess'))
        process_patch.start()
        self.addCleanup(process_patch.stop)
        self.addCleanup(self.close_logs)

    def close_logs(self):
        for label in ('rehearsal-hetzner', 'soak-aws'):
            logger = supervisor.logging.getLogger(label)
            for handler in list(logger.handlers):
                logger.removeHandler(handler)
                handler.close()

    def campaign(self, creator=True):
        campaign = supervisor.Campaign(self.config, supervisor.Evidence(self.config, self.client), TOKEN, creator=creator)
        def settle_diagnostics():
            if campaign.diagnostic_thread is not None:
                campaign.diagnostic_thread.join(2)
        self.addCleanup(settle_diagnostics)
        return campaign

    def write_run(self, label, files, workspace=False):
        run_dir = supervisor.safe_relative_run(label)
        run_dir.mkdir(parents=True)
        for name, value in files.items():
            supervisor.atomic_json(run_dir / name, value)
        if workspace:
            (run_dir / 'workspace').mkdir(mode=0o700)
        return run_dir

    def test_never_created_run_settles_once_as_failed_and_survives_restart(self):
        label = 'rehearsal-hetzner'
        run_dir = self.write_run(label, evidence())
        campaign = self.campaign()
        outcome = {'provider': 'hetzner', 'label': label, 'status': 'failed', 'complete': False}
        with patch.object(campaign, 'invoke') as invoke, patch.object(supervisor.time, 'sleep') as sleep:
            result = campaign.settle(label, outcome)
        invoke.assert_not_called()
        sleep.assert_not_called()
        self.assertEqual(result['status'], 'failed')
        self.assertIs(result['neverCreated'], True)
        self.assertIs(result['cleanupVerifiedAbsent'], False)
        self.assertIs(result['proofExported'], True)
        # No cleanup child was needed, so no attempt was spent.
        self.assertEqual(result.get('settlementAttempts', 0), 0)
        self.assertNotIn('fixture-campaign/runs/rehearsal-hetzner/recovery.tar.gz', self.client.puts)
        self.assertIn('fixture-campaign/runs/rehearsal-hetzner/retirement.json', self.client.puts)
        self.assertTrue(supervisor.never_created(run_dir))
        restarted = self.campaign()
        with patch.object(restarted, 'invoke') as invoke_again, \
                patch.object(restarted, 'export_run') as export_again:
            self.assertEqual(restarted.run_one(label), result)
        invoke_again.assert_not_called()
        export_again.assert_not_called()

    def test_stale_pre_apply_retirement_cannot_settle_after_the_last_attempt(self):
        label = 'rehearsal-hetzner'
        files = evidence()
        self.assertIs(files['run.json']['applyAttempted'], False)
        run_dir = self.write_run(label, files)
        campaign = self.campaign()
        outcome = {'label': label, 'provider': 'hetzner', 'status': 'failed',
                   'settlementAttempts': supervisor.CLEANUP_ATTEMPTS, 'proofExported': False}
        supervisor.record_cleanup(run_dir, outcome)
        self.assertIs(outcome['neverCreated'], True)
        campaign.put_outcome(label, outcome)
        # The saved flag predates a change to run.json; no matching retirement
        # was written for the new authority, even though applyAttempted is false.
        supervisor.atomic_json(run_dir / 'run.json', dict(files['run.json'], placement='nbg1'))
        restarted = self.campaign(creator=False)
        with patch.object(restarted, 'invoke') as invoke, patch.object(supervisor.time, 'sleep'), \
             self.assertRaisesRegex(RuntimeError, 'settlement-incomplete'):
            restarted.run()
        invoke.assert_not_called()
        result = restarted.state['runs'][label]
        self.assertIs(result['neverCreated'], False)
        self.assertIs(result['cleanupVerifiedAbsent'], False)
        self.assertEqual(result['settlementAttempts'], supervisor.CLEANUP_ATTEMPTS)
        self.assertEqual(result['status'], 'failed')

    def test_retained_workspace_or_attempted_apply_still_requires_packaged_cleanup(self):
        for name, files, workspace in (('workspace', evidence('aws'), True),
                                       ('apply attempted', apply_failure(evidence()), False)):
            with self.subTest(name):
                label = 'soak-aws'
                run_dir = self.write_run(label, files, workspace=workspace)
                campaign = self.campaign()
                with patch.object(campaign, 'invoke', return_value=1) as invoke, \
                        patch.object(supervisor.time, 'sleep'):
                    result = campaign.settle(label, {'provider': 'aws', 'label': label, 'status': 'failed'})
                self.assertEqual(invoke.call_count, 3)
                self.assertIs(result['neverCreated'], False)
                self.assertIs(result['cleanupVerifiedAbsent'], False)
                self.assertEqual(result['status'], 'failed')
                supervisor.shutil.rmtree(run_dir)
                (self.root / 'supervisor.json').unlink()

    def test_missing_journal_keeps_recovery_and_retries_until_packaged_cleanup_verifies_absence(self):
        label = 'rehearsal-hetzner'
        run_dir = self.write_run(label, missing_journal(), workspace=True)
        app = run_dir / 'workspace' / 'app'
        app.write_bytes(b'retained')
        campaign = self.campaign()
        with patch.object(campaign, 'invoke', return_value=1) as invoke, patch.object(supervisor.time, 'sleep'):
            result = campaign.settle(label, {'provider': 'hetzner', 'label': label, 'status': 'failed'})
        self.assertEqual(invoke.call_count, supervisor.CLEANUP_ATTEMPTS)
        invoke.assert_called_with(label, ['--cleanup', str(run_dir)], cleanup=True)
        self.assertIs(result['manualInventoryRequired'], True)
        self.assertIs(result['cleanupVerifiedAbsent'], False)
        self.assertIs(result['neverCreated'], False)
        self.assertFalse(supervisor.cleanup_settled(result))
        self.assertTrue(campaign.unsettled(label))
        self.assertIs(result['proofExported'], True)
        self.assertIn('fixture-campaign/runs/rehearsal-hetzner/recovery.tar.gz', self.client.puts)
        self.assertEqual(app.read_bytes(), b'retained')
        campaign.finish()
        restarted = self.campaign()
        with patch.object(restarted, 'invoke', return_value=1):
            self.assertEqual(restarted.repair_cleanup(label), 1)
        self.assertTrue(restarted.state['runs'][label]['manualInventoryRequired'])

        def recovered(*args, **kwargs):
            supervisor.shutil.rmtree(run_dir / 'workspace')
            supervisor.atomic_json(run_dir / 'cleanup-report.json', {
                'status': 'passed', 'provider': 'hetzner', 'workspaceRemoved': True, 'cleanup': retire(run_dir)})
            return 0

        with patch.object(restarted, 'invoke', side_effect=recovered):
            self.assertEqual(restarted.repair_cleanup(label), 0)
        repaired = restarted.state['runs'][label]
        self.assertIs(repaired['manualInventoryRequired'], False)
        self.assertIs(repaired['cleanupVerifiedAbsent'], True)
        self.assertEqual(repaired['status'], 'failed')
        self.assertEqual(repaired['settlementAttempts'], supervisor.CLEANUP_ATTEMPTS)

    def test_lost_workspace_and_unbound_absence_do_not_settle_missing_journal(self):
        run_dir = self.write_run('rehearsal-hetzner', missing_journal())
        report = {'status': 'passed', 'provider': 'hetzner', 'workspaceRemoved': True,
                  'cleanup': retire(run_dir)}
        supervisor.atomic_json(run_dir / 'cleanup-report.json', report)
        retirement = supervisor.read_json(run_dir / 'retirement.json')
        retirement['binding']['runId'] = 'foreign'
        supervisor.atomic_json(run_dir / 'retirement.json', retirement)
        for case in ('foreign', 'missing'):
            with self.subTest(case):
                if case == 'missing':
                    (run_dir / 'retirement.json').unlink()
                outcome = {}
                supervisor.record_cleanup(run_dir, outcome)
                self.assertFalse(supervisor.cleanup_settled(outcome))

    def test_corrupt_report_does_not_block_cleanup_or_repair_and_dangling_cleanup_symlink_never_falls_back(self):
        label = 'rehearsal-hetzner'
        run_dir = self.write_run(label, {'run.json': missing_journal()['run.json']}, workspace=True)
        (run_dir / 'report.json').write_text('{truncated', encoding='utf-8')
        campaign = self.campaign()

        def clean(_label, _args, cleanup=False):
            self.assertTrue(cleanup)
            supervisor.shutil.rmtree(run_dir / 'workspace')
            supervisor.atomic_json(run_dir / 'cleanup-report.json', {
                'status': 'passed', 'provider': 'hetzner', 'workspaceRemoved': True,
                'cleanup': retire(run_dir)})
            return 0

        with patch.object(campaign, 'invoke', side_effect=clean) as invoke, \
                patch.object(supervisor.time, 'sleep'):
            result = campaign.settle(label, {'provider': 'hetzner', 'label': label, 'status': 'failed'})
        self.assertEqual(invoke.call_count, 1)
        self.assertIs(result['cleanupVerifiedAbsent'], True)
        self.assertIs(result['manualInventoryRequired'], False)
        self.assertFalse((run_dir / 'workspace').exists())

        # Dangling cleanup-report.json symlink must never fall back to a valid report.json.
        dangling_dir = self.write_run('rehearsal-aws', absence_files('aws'))
        (dangling_dir / 'cleanup-report.json').symlink_to(self.root / 'missing-target')
        outcome = {}
        supervisor.record_cleanup(dangling_dir, outcome)
        self.assertIs(outcome['cleanupVerifiedAbsent'], False)
        self.assertFalse(supervisor.cleanup_settled(outcome))

    def test_external_stop_deferral_still_records_manual_inventory_without_spawning_cleanup(self):
        label = 'rehearsal-hetzner'
        run_dir = self.write_run(label, missing_journal(), workspace=True)
        self.config['stopAt'] = time.time() + 1800
        campaign = self.campaign()
        with patch.object(campaign, 'invoke') as invoke, patch.object(campaign, 'export_run') as export:
            result = campaign.settle(label, {'provider': 'hetzner', 'label': label, 'status': 'failed'})
        invoke.assert_not_called()
        export.assert_not_called()
        self.assertEqual(result['settlementDeferred'], 'external-stop-close-preserve-authority')
        self.assertIs(result['manualInventoryRequired'], True)
        self.assertIs(result['cleanupVerifiedAbsent'], False)
        self.assertTrue((run_dir / 'workspace').is_dir())

    def test_repair_cleanup_persists_settled_flags_before_export_failure_and_recovers_on_retry(self):
        label = 'rehearsal-hetzner'
        run_dir = self.write_run(label, missing_journal(), workspace=True)
        campaign = self.campaign()
        campaign.state['status'] = 'failed'
        campaign.state['runs'][label] = {
            'provider': 'hetzner', 'label': label, 'status': 'failed',
            'manualInventoryRequired': True, 'cleanupVerifiedAbsent': False,
            'settlementAttempts': supervisor.CLEANUP_ATTEMPTS, 'proofExported': True,
        }
        campaign.save()
        self.client.fail_once_suffix = '/export.json'

        def recovered(*_args, **_kwargs):
            supervisor.shutil.rmtree(run_dir / 'workspace')
            supervisor.atomic_json(run_dir / 'cleanup-report.json', {
                'status': 'passed', 'provider': 'hetzner', 'workspaceRemoved': True,
                'cleanup': retire(run_dir)})
            return 0

        with patch.object(campaign, 'invoke', side_effect=recovered) as invoke:
            with self.assertRaisesRegex(RuntimeError, 'injected-export-failure'):
                campaign.repair_cleanup(label)
        self.assertEqual(invoke.call_count, 1)
        persisted = supervisor.read_json(campaign.state_path)['runs'][label]
        self.assertIs(persisted['manualInventoryRequired'], False)
        self.assertIs(persisted['cleanupVerifiedAbsent'], True)
        self.assertIs(persisted['proofExported'], False)
        self.assertEqual(persisted['manualCleanupExitCode'], 0)

        with patch.object(campaign, 'invoke') as invoke_again:
            self.assertEqual(campaign.repair_cleanup(label), 0)
        invoke_again.assert_not_called()
        repaired = supervisor.read_json(campaign.state_path)['runs'][label]
        self.assertIs(repaired['proofExported'], True)
        self.assertIs(repaired['cleanupVerifiedAbsent'], True)

    def test_passed_run_with_unsettled_cleanup_becomes_failed(self):
        label = 'soak-aws'
        files = apply_failure(evidence('aws'))
        files['report.json'].update(status='passed', failure=None)
        self.write_run(label, files, workspace=True)
        campaign = self.campaign()
        with patch.object(campaign, 'invoke', return_value=1), patch.object(supervisor.time, 'sleep'):
            result = campaign.settle(label, {'provider': 'aws', 'label': label, 'status': 'passed',
                                             'complete': True})
        self.assertEqual(result['status'], 'failed')
        self.assertIs(result['neverCreated'], False)
        self.assertIs(result['cleanupVerifiedAbsent'], False)

    def test_evidence_must_name_the_provider_of_the_run_label(self):
        run_dir = self.write_run('rehearsal-hetzner', evidence('aws'))
        self.assertFalse(supervisor.never_created(run_dir))
        aws_dir = self.write_run('rehearsal-aws', evidence('aws'))
        self.assertTrue(supervisor.never_created(aws_dir))

    def test_never_created_rehearsal_failure_still_blocks_both_soaks(self):
        campaign = self.campaign()
        outcomes = {
            'rehearsal-aws': {'status': 'passed', 'complete': True, 'cleanupVerifiedAbsent': True,
                              'proofExported': True},
            'rehearsal-hetzner': {'status': 'failed', 'complete': False, 'cleanupVerifiedAbsent': False,
                                  'neverCreated': True, 'proofExported': True},
        }
        calls = []
        def run_one(label):
            calls.append(label)
            campaign.state['runs'][label] = outcomes[label]
            return outcomes[label]
        with patch.object(campaign, 'run_one', side_effect=run_one):
            self.assertEqual(campaign.run(), 0)
        self.assertEqual(calls, ['rehearsal-aws', 'rehearsal-hetzner'])
        self.assertEqual(campaign.state['status'], 'failed')

    def test_finish_never_counts_never_created_as_clean_even_beside_a_passed_status(self):
        campaign = self.campaign()
        clean = {'status': 'passed', 'complete': True, 'cleanupVerifiedAbsent': True, 'proofExported': True}
        campaign.state['runs'] = {
            'rehearsal-aws': dict(clean), 'rehearsal-hetzner': dict(clean), 'soak-aws': dict(clean),
            'soak-hetzner': {**clean, 'cleanupVerifiedAbsent': False, 'neverCreated': True},
        }
        self.assertEqual(campaign.finish(), 0)
        self.assertEqual(campaign.state['status'], 'failed')

    def test_manual_repair_settles_never_created_run_without_packaged_cleanup(self):
        label = 'rehearsal-hetzner'
        self.write_run(label, evidence())
        campaign = self.campaign()
        campaign.state['status'] = 'failed'
        campaign.state['runs'][label] = {'provider': 'hetzner', 'label': label, 'status': 'failed',
                                         'settlementAttempts': 3, 'cleanupVerifiedAbsent': False}
        campaign.save()
        with patch.object(campaign, 'invoke') as invoke:
            self.assertEqual(campaign.repair_cleanup(label), 0)
        invoke.assert_not_called()
        outcome = campaign.state['runs'][label]
        self.assertEqual(outcome['status'], 'failed')
        self.assertIs(outcome['neverCreated'], True)
        self.assertIs(outcome['cleanupVerifiedAbsent'], False)
        self.assertEqual(outcome['settlementAttempts'], 3)

    def test_full_soak_length_and_deadline_follow_the_prepared_campaign(self):
        self.config['soakHours'] = 48
        campaign = self.campaign()
        self.assertEqual(campaign.deadline, campaign.state['startedAt'] + 52 * 3600)
        with patch.object(campaign, 'invoke', return_value=1) as invoke, patch.object(supervisor.time, 'sleep'):
            result = campaign.run_one('soak-aws')
        arguments = invoke.call_args_list[0].args[1]
        self.assertEqual(arguments[arguments.index('--soak-hours') + 1], '48')
        self.assertEqual(result['status'], 'failed')
        for value in (None, 24, 48.0, '72'):
            with self.subTest(value=value):
                with self.assertRaisesRegex(RuntimeError, 'invalid-soak-hours'):
                    supervisor.soak_hours({'soakHours': value})


class NeverCreatedTeardownTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='wharfie-never-created-teardown-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config = {'campaignId': 'fixture-campaign', 'specSha256': 'a' * 64,
                       'operationsFiles': operations_files()}

    def operator(self, runs, unlisted=()):
        """Collected evidence for each label: (outcome, files)."""
        collected = self.root / 'collected'
        listed = []
        for label, (_outcome, files) in runs.items():
            directory = collected / label
            directory.mkdir(parents=True)
            for name, value in files.items():
                data = json.dumps(value).encode()
                (directory / name).write_bytes(data)
                if (label, name) in unlisted:
                    continue
                listed.append({'label': label, 'name': name, 'size': len(data),
                               'sha256': hashlib.sha256(data).hexdigest()})
        summary = {'campaignId': 'fixture-campaign', 'status': 'failed',
                   'runs': {label: outcome for label, (outcome, _files) in runs.items()}}
        ops.atomic_json(collected / 'supervisor.json', summary)
        ops.atomic_json(self.root / 'collection.json', {
            'campaignId': 'fixture-campaign', 'files': listed,
            'summarySha256': ops.sha256(collected / 'supervisor.json')})
        operator = ops.Operator.__new__(ops.Operator)
        operator.root, operator.config = self.root, self.config
        operator.identity = Mock()
        operator.delete_controller = Mock()
        return operator

    def absent_aws(self):
        return ({'status': 'passed', 'cleanupVerifiedAbsent': True, 'proofExported': True},
                absence_files('aws'))

    def never_created_hetzner(self, files=None):
        return ({'provider': 'hetzner', 'status': 'failed', 'cleanupVerifiedAbsent': False,
                 'neverCreated': True, 'proofExported': True}, files or evidence())

    def test_accepts_collected_never_created_evidence_beside_verified_absence(self):
        operator = self.operator({'rehearsal-aws': self.absent_aws(),
                                  'rehearsal-hetzner': self.never_created_hetzner()})
        operator.teardown()
        operator.delete_controller.assert_called_once_with(allowed_guest_ids=None)

    def test_manual_inventory_cannot_authorize_teardown_even_with_stale_absent_flag(self):
        outcome = {'status': 'failed', 'proofExported': True, 'manualInventoryRequired': True,
                   'cleanupVerifiedAbsent': True}
        self.assertFalse(supervisor.cleanup_settled(outcome))
        operator = self.operator({'rehearsal-hetzner': (outcome, missing_journal())})
        with self.assertRaisesRegex(RuntimeError, 'manual-inventory-required'):
            operator.teardown()
        operator.delete_controller.assert_not_called()

    def test_teardown_rejects_manual_inventory_report_even_without_summary_flag_and_blocks_missing_cleanup_report(self):
        outcome = {'status': 'failed', 'proofExported': True, 'cleanupVerifiedAbsent': True}
        operator = self.operator({'rehearsal-hetzner': (outcome, missing_journal())})
        with self.assertRaisesRegex(RuntimeError, 'manual-inventory-required'):
            operator.teardown()
        operator.delete_controller.assert_not_called()

        supervisor.shutil.rmtree(self.root / 'collected')
        aws_outcome, aws_files = self.absent_aws()
        aws_files['cleanup-report.json'] = copy.deepcopy(aws_files['report.json'])
        operator = self.operator({'rehearsal-aws': (aws_outcome, aws_files)})
        (self.root / 'collected' / 'rehearsal-aws' / 'cleanup-report.json').unlink()
        with self.assertRaises(FileNotFoundError):
            operator.teardown()
        operator.delete_controller.assert_not_called()

    def test_teardown_requires_collected_bound_absence_and_complete_inventory(self):
        for case in ('unlisted', 'missing role', 'late resource', 'foreign identity',
                     'changed placement', 'missing state id', 'extra binding', 'noncanonical identity'):
            with self.subTest(case):
                outcome, files = self.absent_aws()
                if case == 'noncanonical identity':
                    # Re-bind every receipt to the same noncanonical spelling.
                    run = dict(files['run.json'], deploymentInstanceId='wsnd1_' + 'A' * 42 + 'B')
                    files = absence_files('aws', run)
                inventory = files['report.json']['cleanup']['inventory']
                if case == 'missing role':
                    inventory.pop()
                if case == 'late resource':
                    inventory[0]['count'] = 1
                if case == 'foreign identity':
                    files['run.json']['deploymentInstanceId'] = 'other'
                if case == 'changed placement':
                    files['run.json']['placement'] = 'us-east-1'
                if case == 'missing state id':
                    files['retirement.json']['binding'].pop('runStateId')
                if case == 'extra binding':
                    files['retirement.json']['binding']['unexpected'] = None
                operator = self.operator({'rehearsal-aws': (outcome, files)},
                                         [('rehearsal-aws', 'retirement.json')] if case == 'unlisted' else [])
                with self.assertRaisesRegex(RuntimeError, 'independent-guest-audit-not-absent'):
                    operator.teardown()
                operator.delete_controller.assert_not_called()
                supervisor.shutil.rmtree(self.root / 'collected')

    def test_refuses_never_created_claims_the_collected_evidence_does_not_prove(self):
        identity = evidence()
        identity['retirement.json']['binding']['deploymentInstanceId'] = 'wsnd1_' + 'A' * 43
        missing = evidence()
        del missing['retirement.json']
        stale = evidence()
        stale['run.json']['placement'] = 'nbg1'
        unbound = evidence()
        del unbound['retirement.json']['binding']['runStateId']
        passed_claim = self.never_created_hetzner()
        passed_claim[0]['status'] = 'passed'
        foreign_outcome = self.never_created_hetzner()
        foreign_outcome[0]['provider'] = 'aws'
        cases = {
            'deployment identity': (self.never_created_hetzner(identity), 'not-never-created'),
            'stale pre-apply retirement': (self.never_created_hetzner(stale), 'not-never-created'),
            'unbound pre-apply retirement': (self.never_created_hetzner(unbound), 'not-never-created'),
            'apply attempted': (self.never_created_hetzner(apply_failure(evidence())), 'not-never-created'),
            'uncollected retirement': (self.never_created_hetzner(missing), 'not-collected'),
            'passed outcome': (passed_claim, 'not-never-created'),
            'outcome provider mismatch': (foreign_outcome, 'not-never-created'),
            'evidence names another provider': (self.never_created_hetzner(evidence('aws')),
                                                 'not-never-created'),
            'unsettled apply failure': (({'status': 'failed', 'cleanupVerifiedAbsent': False,
                                          'proofExported': True}, apply_failure(evidence())),
                                        'recover-guest-authority'),
            'unexported proof': (({**self.never_created_hetzner()[0], 'proofExported': False}, evidence()),
                                 'recover-guest-authority'),
        }
        for name, (run, message) in cases.items():
            with self.subTest(name):
                for path in sorted(self.root.rglob('*'), reverse=True):
                    path.rmdir() if path.is_dir() else path.unlink()
                operator = self.operator({'rehearsal-aws': self.absent_aws(), 'rehearsal-hetzner': run})
                with self.assertRaisesRegex(RuntimeError, message):
                    operator.teardown()
                operator.delete_controller.assert_not_called()

    def test_refuses_present_but_unlisted_never_created_evidence(self):
        for name in ('run.json', 'report.json', 'retirement.json', 'cleanup-report.json'):
            with self.subTest(name):
                for path in sorted(self.root.rglob('*'), reverse=True):
                    path.rmdir() if path.is_dir() else path.unlink()
                operator = self.operator({'rehearsal-hetzner': self.never_created_hetzner()},
                                         unlisted={('rehearsal-hetzner', name)})
                with self.assertRaisesRegex(RuntimeError, 'never-created-evidence-not-collected'):
                    operator.teardown()
                operator.delete_controller.assert_not_called()

    def test_every_campaign_command_refuses_after_an_operations_file_changes(self):
        operator = self.operator({'rehearsal-hetzner': self.never_created_hetzner()})
        operator.config['operationsFiles'] = {**operator.config['operationsFiles'], 'ops.py': '0' * 64}
        operator.aws = Mock(side_effect=AssertionError('unexpected AWS call'))
        operator.remote_json = Mock(side_effect=AssertionError('unexpected evidence read'))
        for command in ('apply', 'stage_inputs', 'token', 'start', 'authorize', 'collect',
                        'teardown', 'abort_setup', 'purge_proofs', 'verify_local_bundle'):
            with self.subTest(command):
                with self.assertRaisesRegex(RuntimeError, 'reviewed-operations-files-changed'):
                    getattr(operator, command)()
        operator.identity.assert_not_called()
        operator.delete_controller.assert_not_called()


class SoakLengthPreparationTests(unittest.TestCase):
    def setUp(self):
        # Reuse the candidate fixture that exercises the real `prepare` checks.
        from test_campaign_inputs import CampaignInputTests
        self.inputs = CampaignInputTests('test_harness_is_the_candidate_commit_and_controller_is_the_checkout')
        self.inputs.setUp()
        self.addCleanup(self.inputs.doCleanups)

    def test_prepare_records_soak_length_and_derives_the_controller_window(self):
        for hours in (48, 72):
            with self.subTest(hours=hours):
                options = copy.copy(self.inputs.options)
                options.state = self.inputs.root / ('state-' + str(hours))
                options.soak_hours = hours
                with contextlib.redirect_stdout(io.StringIO()):
                    ops.prepare(options)
                config = ops.read_json(options.state / 'campaign.json')
                self.assertEqual(config['soakHours'], hours)
                self.assertEqual(config['stopAt'], config['createdAt'] + (hours + 6) * 3600)

    def test_prepare_reports_the_start_deadline_it_enforces(self):
        options = copy.copy(self.inputs.options)
        options.state = self.inputs.root / 'state-start-by'
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            ops.prepare(options)
        config = ops.read_json(options.state / 'campaign.json')
        printed = json.loads(output.getvalue())
        reported = datetime.fromisoformat(printed['startByUtc']).timestamp()
        self.assertEqual(reported, ops.latest_start(config))
        self.assertGreaterEqual(ops.latest_start(config) - config['createdAt'], ops.PROVISION_BUDGET)
        apply_by = datetime.fromisoformat(printed['applyByUtc']).timestamp()
        self.assertEqual(apply_by, ops.latest_start(config) - ops.APPLY_START_MARGIN)
        self.assertGreater(apply_by, config['createdAt'])

    def test_every_prepared_campaign_leaves_time_to_apply(self):
        # prepare guarantees PROVISION_BUDGET before latest_start; apply needs
        # APPLY_START_MARGIN of it, so a prepared campaign always has an apply window.
        self.assertLess(ops.APPLY_START_MARGIN, ops.PROVISION_BUDGET)

    def test_prepare_refuses_a_window_that_cannot_hold_setup_and_the_full_soak(self):
        # One more hour of setup leaves less than the provisioning budget: refuse
        # before writing anything.
        shared = ops.latest_start.__globals__
        options = copy.copy(self.inputs.options)
        options.state = self.inputs.root / 'state-unworkable'
        with patch.dict(shared, {'SETUP_BUDGET': shared['SETUP_BUDGET'] + 3600}):
            with self.assertRaisesRegex(RuntimeError, 'campaign-window-cannot-hold-setup-and-full-soak'):
                ops.prepare(options)
        self.assertFalse((options.state / 'campaign.json').exists())

    def test_prepare_rejects_an_unsupported_soak_length(self):
        options = copy.copy(self.inputs.options)
        options.soak_hours = 24
        with self.assertRaisesRegex(RuntimeError, 'invalid-soak-hours'):
            ops.prepare(options)


class SoakLengthAuthorityTests(unittest.TestCase):
    def operator(self, hours, remaining_hours=None):
        c = {**controller_config(), 'soakHours': hours}
        if remaining_hours is not None:
            c['stopAt'] = int(time.time() + remaining_hours * 3600)
            c['createdAt'] = c['stopAt'] - (hours + 6) * 3600
        operator = object.__new__(ops.Operator)
        operator.config = c
        operator.ownership = {'outputs': {'ControllerIpv4': c['controllerIpv4'], 'ControllerId': 'i-0123456789abcdef0',
                                          'AllocationId': 'eipalloc-0123456789abcdef0'}}
        return operator

    def soak_gate(self, operator, hours):
        gate = fake_gate(operator.config)
        gate['runDir'] = '/var/lib/wharfie-soak/runs/soak-aws'
        gate['run']['soak']['durationMs'] = hours * 3600000
        return gate

    def test_aws_soak_gate_requires_the_prepared_soak_length(self):
        for hours, other in ((48, 72), (72, 48)):
            with self.subTest(hours=hours):
                operator = self.operator(hours)
                operator.validate_gate(self.soak_gate(operator, hours), 'soak-aws')
                with self.assertRaises(AssertionError):
                    operator.validate_gate(self.soak_gate(operator, other), 'soak-aws')
                operator.validate_gate(fake_gate(operator.config), 'rehearsal-aws')

    def test_launch_freshness_follows_the_soak_length(self):
        with tempfile.TemporaryDirectory() as directory:
            for hours in (48, 72):
                required = hours + START_RESERVE_HOURS
                for remaining, accepted in ((required + 0.02, True), (required - 0.02, False)):
                    with self.subTest(hours=hours, remaining=remaining):
                        operator = self.operator(hours, remaining)
                        operator.config['operationsFiles'] = operations_files()
                        operator.root = Path(directory)
                        (operator.root / 'cloudformation.json').write_text('{}')
                        operator.ownership['templateSha256'] = ops.sha256(operator.root / 'cloudformation.json')
                        if accepted:
                            operator.verify_local_bundle()
                        else:
                            with self.assertRaisesRegex(RuntimeError, 'campaign-start-window-passed'):
                                operator.verify_local_bundle()

    def test_launch_window_exact_boundary(self):
        operator = self.operator(48)
        boundary = ops.latest_start(operator.config)
        for now, accepted in ((boundary, True), (boundary + 1, False)):
            with self.subTest(now=now), tempfile.TemporaryDirectory() as directory:
                operator.config['operationsFiles'] = operations_files()
                operator.root = Path(directory)
                (operator.root / 'cloudformation.json').write_text('{}')
                operator.ownership['templateSha256'] = ops.sha256(operator.root / 'cloudformation.json')
                with patch.object(ops.time, 'time', return_value=now):
                    if accepted:
                        operator.verify_local_bundle()
                    else:
                        with self.assertRaisesRegex(RuntimeError, 'campaign-start-window-passed'):
                            operator.verify_local_bundle()

    def test_external_stop_window_follows_the_soak_length(self):
        def aws_for(operator):
            c, outputs = operator.config, operator.ownership['outputs']
            expected = datetime.fromtimestamp(c['stopAt'], timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
            def aws(service, action, request=None, **_options):
                if (service, action) == ('scheduler', 'get-schedule'):
                    return {'State': 'ENABLED', 'ScheduleExpression': 'at(' + expected + ')', 'Target': {
                        'Input': json.dumps({'InstanceIds': [outputs['ControllerId']], 'Force': True}),
                        'RoleArn': f"arn:aws:iam::{c['accountId']}:role/{c['campaignId']}-deadman",
                        'Arn': 'arn:aws:scheduler:::aws-sdk:ec2:stopInstances'}}
                assert (service, action) == ('ec2', 'describe-addresses')
                return {'Addresses': [{'InstanceId': outputs['ControllerId'], 'PublicIp': outputs['ControllerIpv4']}]}
            return aws
        for hours in (48, 72):
            with self.subTest(hours=hours):
                fresh = self.operator(hours, hours + START_RESERVE_HOURS + 0.02)
                fresh.aws = aws_for(fresh)
                fresh.verify_deadman()
                stale = self.operator(hours, hours + START_RESERVE_HOURS - 0.02)
                stale.aws = aws_for(stale)
                with self.assertRaisesRegex(RuntimeError, 'campaign-start-window-passed'):
                    stale.verify_deadman()
                other = self.operator(hours, hours + 5)
                other.config['createdAt'] = other.config['stopAt'] - (120 - hours + 6) * 3600
                other.aws = aws_for(other)
                with self.assertRaisesRegex(RuntimeError, 'external-stop-deadline-invalid'):
                    other.verify_deadman()


if __name__ == '__main__':
    unittest.main()
