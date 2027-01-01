"""Offline boundary cases. Timings and billing below are synthetic."""

from copy import deepcopy
import os
from pathlib import Path
import select
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import native as n
from latency import collect


DIAGNOSTIC = n.sha(b'["E0599","dispatcher/src/plan.rs",3]')


def trial(mode):
    seeded = mode == 'seeded'
    project = dict(package='marginal-intelligence', bin='mi', manifest='a' * 64, lock='b' * 64)
    attrs = dict(placement='host-' + mode, slots=2, project=project, image='d' * 64,
                 seed='f' * 64 if seeded else None)
    registration = n.sha(mode.encode())
    result = dict(kind=n.TRIAL, schemaVersion=1, mode=mode, machine='1' * 64,
                  client='2' * 64, worker='3' * 64, driver='marginal', environment='independent-host',
                  registrationDigest=registration, **attrs, complete=True, edits=[],
                  qualification=dict(project=project, image=attrs['image']))
    if seeded:
        result['qualification']['seed'] = attrs['seed']
    for i in range(12):
        for tree in (0, 1):
            broken = i % 2 == 0
            key = f'{mode}-{tree}-{i}'
            attempt = n.sha(key.encode())[:32]
            source = n.sha(f'{tree}-{i}'.encode())
            ids = dict(submission=key, attempt=attempt, sourceDigest=source,
                       requestDigest=n.sha(key.encode()))
            approval = dict(planDigest=n.sha(('plan-' + key).encode()), registrationDigest=registration)
            receipt = dict(kind='wharfie.builder.check.v2', source=source, recipe=n.MARGINAL,
                           project=project, image=attrs['image'], target=n.TARGET, submission=key,
                           digest=ids['requestDigest'], attempt=attempt, exit_code=101 if broken else 0,
                           seed=attrs['seed'], fresh=None if broken else False, reused_dependency=seeded)
            elapsed = 10_000_000 if i >= 2 else 20_000_000
            code = 2 if broken else 0
            check_us = elapsed - 10_000
            spans = [['approval', 0, 0], ['capture', 0, 1], ['capture', 2, 3], ['stage', 1, 4],
                     ['submit', 4, 24], ['ssh_spawn', 4, 5], ['auth_greeting', 5, 7],
                     ['verify_greeting', 7, 8], ['packet', 8, 10], ['transfer', 10, 13],
                     ['ack', 13, 16], ['ssh_exit', 16, 22], ['validate', 22, 24],
                     ['remember', 24, 25]]
            def inspect(start, end):
                spans.extend([['inspect', start, end], ['ssh_spawn', start, start + 1],
                              ['auth_greeting', start + 1, start + 4],
                              ['verify_greeting', start + 4, start + 5], ['packet', start + 5, start + 6],
                              ['transfer', start + 6, start + 7], ['reply', start + 7, end - 4],
                              ['ssh_exit', end - 4, end - 2], ['validate', end - 2, end],
                              ['remember', end, end + 1]])
            if broken:
                inspect(25, 4_000_000)
                spans.append(['capture', 4_000_002, 4_000_005])
                spans.append(['diagnostic', 4_000_010, 4_000_030])
            inspect(4_000_050 if broken else 25, check_us - 10)
            spans.append(['delivery', check_us - 5, check_us - 4])
            trace = dict(kind='wharfie.builder.native-timing', schemaVersion=1, **approval, cpuUs=4,
                         maxRssBytes=90, truncated=False)
            client = dict(**trace, **ids, **attrs, operation='check', exitCode=code, elapsedUs=check_us,
                          receiptDigest=n.sha(n.encode_sorted(receipt)), loopback=False,
                          diagnosticDigest=DIAGNOSTIC if broken else None, spans=spans,
                          sentBytes=123, receivedBytes=234, childCpuUs=2, inspections=2 if broken else 1)
            worker = dict(kind='wharfie.builder.worker-timing', schemaVersion=1, **ids,
                          boot='00000000-0000-0000-0000-000000000001')
            admit = dict(**worker, operation='admit', pointsUs=dict(admit=0, validated=1, reserved=2, admitted=4))
            execution = dict(**worker, operation='execute', pointsUs=dict(
                dispatch=3, snapshot=5, verified=6, claim=7, claimed=8, stage=9, staged=10, create=11,
                created=12, start=13, dependencies=14, cargo=15, cargoFinished=8_000_015,
                detached=8_000_016, remove=8_000_017, removed=8_000_018, cleaned=8_000_019, settled=8_000_020))
            if broken:
                execution['pointsUs']['diagnostic'] = 3_999_000
            for phase in (admit, execution):
                for label in phase['pointsUs']:
                    phase['pointsUs'][label] += (i + 100) * 21_000_000
            result['edits'].append(dict(**ids, **approval, edit=i, tree=tree, startUs=i * 21_000_000,
                                        queueUs=1, completionUs=elapsed, diagnosticUs=5_000_000 if broken else None,
                                        cpuUs=10, maxRssBytes=100, check=receipt, certified=True, stale=False,
                                        outcome='compile-error' if broken else 'success', state='complete',
                                        releases=1, exitCode=code, native=client,
                                        plan=dict(**trace, operation='plan', sourceDigest=source, elapsedUs=2000,
                                                  inspections=0, sentBytes=0, receivedBytes=0, childCpuUs=0,
                                                  spans=[['capture', 1, 10], ['capture', 20, 30]],
                                                  requestDigest=ids['requestDigest']),
                                        admit=admit, execute=execution))
    return result


def invoice(doc):
    return dict(kind='wharfie.builder.native-billing', schemaVersion=1, evidence='observed', currency='USD',
                invoiceDigest='a' * 64, trial=n.sha(n.encode_sorted(doc)), totalComputeMicros=1_200_000,
                computeMicros={r['submission']: 40_000 for r in doc['edits']},
                wasteMicros=dict(idle=100_000, retention=100_000, cancelled=20_000, failed=20_000))


class RegisteredTrials(unittest.TestCase):
    def setUp(self):
        self.cold, self.seeded = trial('cold'), trial('seeded')
        self.trials = [self.cold, self.seeded]
        self.local = dict(kind='wharfie.builder.limited-local', schemaVersion=1, evidence='observed',
                          project=self.cold['project'], recipe=n.MARGINAL, machine=self.cold['machine'],
                          jobs=2, worktrees=2, edits=[dict(tree=r['tree'], edit=r['edit'],
                              sourceDigest=r['sourceDigest'], cpuUs=50, startUs=r['edit'] * 1000, completionUs=500,
                              diagnosticDigest=DIAGNOSTIC if r['edit'] % 2 == 0 else None)
                              for r in self.cold['edits']])

    def report(self):
        return n.report(self.trials, {t['mode']: invoice(t) for t in self.trials}, self.local)

    def test_thresholds_waste_and_overlap(self):
        result = self.report()
        self.assertEqual(result['qualification'], 'met')
        self.assertEqual(result['modes']['cold']['warmCargoOverlaps'], 10)
        self.assertEqual(result['modes']['cold']['computeMicros'],
                         dict(total=1_200_000, useful=960_000, idle=100_000, retention=100_000,
                              failed=20_000, cancelled=20_000))
        self.assertIsNone(result['modes']['cold']['otherMicros'])
        warm = result['modes']['cold']['warm']
        self.assertEqual(warm['workerQueueUs']['p90'], 0)
        self.assertEqual(warm['orchestrationUs']['p90'], 2_000_000)
        self.assertEqual(warm['completionUs']['p90'], 10_000_000)
        self.assertEqual(warm['outsideNativeUs']['p90'], 8000)
        self.assertEqual(warm['captureStageUs'], dict(p50=4, p90=7))
        self.assertEqual(warm['outsideServiceUs']['p90'], 1_999_980)
        self.assertEqual(warm['cargoDiagnosticUs']['p90'], 3_998_985)
        self.assertEqual(warm['nativeDiagnosticUs']['p90'], 4_000_030)
        self.assertEqual(n.union([(0, 8), (2, 4), (7, 10)]), 10)
        self.assertEqual(n.stats([1] * 8 + [2, 3]), dict(p50=1, p90=2))
        bill = invoice(self.cold)
        bill['otherMicros'] = dict(storage=500, network=300, logs=100)
        self.assertEqual(n.cost(self.cold, bill), 1_200_000)
        bill['wasteMicros']['failed'] += 1
        with self.assertRaises(ValueError):
            n.cost(self.cold, bill)
        bill['totalComputeMicros'] += 1
        self.assertEqual(n.report(self.trials, dict(cold=bill, seeded=invoice(self.seeded)),
                                  self.local)['qualification'], 'missed')

    def test_missing_evidence_and_loopback_cannot_qualify(self):
        self.assertEqual(n.report(self.trials)['qualification'], 'pending')
        for row in (self.cold['edits'][0], self.cold['edits'][4]):
            for field in ('execute', 'admit', 'native', 'plan', 'cpuUs', 'maxRssBytes',
                          'startUs', 'completionUs', 'diagnosticUs', 'queueUs'):
                value = row.pop(field)
                self.assertEqual(self.report()['qualification'], 'pending', field)
                row[field] = value
        for trial in self.trials:
            trial['environment'] = 'hosted-loopback'
        self.assertEqual(self.report()['qualification'], 'pending')
        self.assertIsNone(self.report()['modes']['cold']['targets'])

    def test_edit_includes_plan_check_feedback_and_native_resources(self):
        row = self.cold['edits'][4]
        for section, key, value in [
                (row['plan'], 'elapsedUs', 10_000), (row, 'diagnosticUs', 4_000_011),
                (row, 'cpuUs', 7), (row, 'maxRssBytes', 89),
                (row['native'], 'inspections', 1)]:
            with self.subTest(key=key), patch.dict(section, {key: value}), self.assertRaises(ValueError):
                self.report()
        # The parent can read stdout while the child is returning from flush.
        row['diagnosticUs'] = row['queueUs'] + row['plan']['elapsedUs'] + 4_000_020
        self.assertEqual(self.report()['qualification'], 'met')

    def test_unpaired_trials_keep_bound_charges_without_pricing_missing_feedback(self):
        del self.cold['edits'][4]['completionUs']
        bill = invoice(self.cold)
        bill['otherMicros'] = dict(storage=5, network=10, logs=30)
        result = n.report(self.trials, dict(cold=bill, seeded=invoice(self.seeded)), self.local)
        self.assertEqual(result['qualification'], 'pending')
        detail = result['modes']['cold']
        self.assertEqual(detail['computeMicros']['total'], bill['totalComputeMicros'])
        self.assertEqual(detail['otherMicros'], bill['otherMicros'])
        self.assertIsNone(detail['computeMicrosPerUsefulEdit'])
        self.assertIsNone(detail['targets'])
        bill['trial'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'unrelated bill'):
            n.report(self.trials, dict(cold=bill))

    def test_observed_charges_survive_failure_before_the_first_useful_edit(self):
        trial = dict(self.cold, complete=False, edits=[])
        bill = invoice(trial)
        bill['totalComputeMicros'] = sum(bill['wasteMicros'].values())
        with tempfile.TemporaryDirectory() as root:
            bound = n.bind(trial, Path(root))
        result = n.report([bound], dict(cold=bill))
        self.assertEqual(result['qualification'], 'pending')
        mode = result['modes']['cold']
        self.assertEqual(mode['samples'], 0)
        self.assertEqual(mode['computeMicros']['total'], 240_000)
        self.assertIsNone(mode['computeMicrosPerUsefulEdit'])
        self.assertIsNone(mode['targets'])
        with self.assertRaisesRegex(ValueError, 'trial size'):
            n.validate(dict(bound, complete=True))

    def test_independent_native_only_costs_are_visible_without_dispatcher_credit(self):
        trial = dict(self.cold, driver='native')
        result = n.report([trial], dict(cold=invoice(trial)), self.local)
        self.assertEqual(result['qualification'], 'pending')
        mode = result['modes']['cold']
        self.assertEqual(mode['computeMicros']['total'], 1_200_000)
        self.assertIsNone(mode['computeMicrosPerUsefulEdit'])
        self.assertIsNone(mode['targets'])

    def test_overlapping_dispatcher_windows_do_not_prove_parallel_cargo(self):
        for row in self.cold['edits']:
            if row['tree'] == 1 and row['edit'] >= 2:
                # Start the second request just before the first delivery,
                # but after its eight seconds of worker execution.
                row['startUs'] += 8_500_000
                for phase in ('admit', 'execute'):
                    points = row[phase]['pointsUs']
                    for key in points:
                        points[key] += 8_500_000
        self.assertTrue(n.paired(self.cold))
        result = self.report()
        self.assertEqual(result['qualification'], 'pending')
        self.assertEqual(result['modes']['cold']['warmCargoOverlaps'], 0)
        self.assertIsNone(result['modes']['cold']['targets'])

    def test_worker_clock_must_support_the_paired_sequence(self):
        row = self.cold['edits'][4]
        boot = '00000000-0000-0000-0000-000000000002'
        with patch.dict(row['admit'], boot=boot), patch.dict(row['execute'], boot=boot):
            self.assertEqual(self.report()['qualification'], 'pending')
        for phase in ('admit', 'execute'):
            row[phase]['pointsUs'] = self.cold['edits'][0][phase]['pointsUs']
        with self.assertRaisesRegex(ValueError, 'worker edits out of order'):
            self.report()

    def test_worker_overlap_cannot_exceed_the_shared_dispatcher_window(self):
        # Each eight-second check fits alone, but only 1.5 seconds of the
        # two ten-second requests overlap. Both traces claim all eight.
        self.cold['edits'][5]['startUs'] += 8_500_000
        with self.assertRaisesRegex(ValueError, 'Cargo overlap'):
            self.report()

    def test_each_inspection_contributes_one_reply_inside_its_exchange(self):
        trace = self.cold['edits'][4]['native']
        replies = [s for s in trace['spans'] if s[0] == 'reply']
        self.assertEqual(len(replies), 2)
        trace['spans'].remove(replies[0])
        with self.assertRaisesRegex(ValueError, 'missing or repeated'):
            self.report()
        trace['spans'].append(replies[0])
        with self.assertRaisesRegex(ValueError, 'exchange timing'):
            self.report()

    def test_coincident_digest_or_partial_capture_is_not_a_measured_approval(self):
        row = self.cold['edits'][4]
        for op, label in [('native', 'approval'), ('native', 'capture'), ('plan', 'capture')]:
            trace = row[op]
            spans = list(trace['spans'])
            spans.remove(next(span for span in spans if span[0] == label))
            with self.subTest(op=op, label=label), patch.dict(trace, spans=spans):
                report = self.report()
                self.assertEqual(report['qualification'], 'pending')
                self.assertIsNone(report['modes']['cold']['targets']['compute'])
        del row['native']['childCpuUs']
        report = self.report()
        self.assertEqual(report['qualification'], 'pending')
        self.assertIsNone(report['modes']['cold']['targets']['cpu'])
        row['native']['childCpuUs'] = row['native']['cpuUs'] + 1
        with self.assertRaisesRegex(ValueError, 'child CPU'):
            self.report()

    def test_worker_diagnostic_must_fit_before_the_observing_inspection_returns(self):
        row = self.cold['edits'][4]
        # Reviewer delivery at 5 s cannot explain a worker taking 4.5 s
        # to produce the diagnostic already seen in the first 4 s of check.
        points = row['execute']['pointsUs']
        points['diagnostic'] = row['admit']['pointsUs']['admit'] + 4_500_000
        with self.assertRaisesRegex(ValueError, 'predates worker diagnostic'):
            self.report()

    def test_feedback_needs_the_source_check_from_that_inspection(self):
        spans = self.cold['edits'][4]['native']['spans']
        current = [s for s in spans if s[0] == 'capture'][-1]
        for start in (2, 4_000_031):
            current[1:] = [start, start + 1]
            with self.subTest(start=start), self.assertRaisesRegex(ValueError, 'diagnostic source check'):
                self.report()
        spans.remove(current)
        result = self.report()
        self.assertEqual(result['qualification'], 'pending')
        mode = result['modes']['cold']
        self.assertIsNone(mode['targets']['diagnostic'])
        self.assertIsNone(mode['computeMicrosPerUsefulEdit'])

    def test_received_replies_cannot_borrow_time_from_ssh_exit(self):
        for index, phase, end, error in [(6, 'ack', 13, 'outside SSH'),
                                         (6, 'reply', 1_000_000, 'outside SSH'),
                                         (4, 'reply', 1_000_000, 'predates worker diagnostic')]:
            trace = self.cold['edits'][index]['native']
            spans = deepcopy(trace['spans'])
            next(s for s in spans if s[0] == phase)[2] = end
            next(s for s in spans if s[0] == 'ssh_exit' and s[1] >= end)[1] = end
            with self.subTest(index=index, phase=phase), patch.dict(trace, spans=spans), \
                    self.assertRaisesRegex(ValueError, error):
                self.report()

    def test_missing_offline_counters_are_not_observed_zeros(self):
        plan = self.cold['edits'][4]['plan']
        for key in ('inspections', 'sentBytes', 'receivedBytes'):
            with self.subTest(key=key), patch.dict(plan):
                del plan[key]
                self.assertEqual(self.report()['qualification'], 'pending')

    def test_presentation_delay_cannot_hide_work_after_the_final_inspection(self):
        row = self.cold['edits'][6]  # fix, single final inspection
        # Leave the end-to-end measurement intact, but finish receiving
        # the winner in under a second for an eight-second Cargo check.
        for span in row['native']['spans']:
            if span[0] != 'delivery':
                for i in (1, 2):
                    if span[i] > 9_000_000:
                        span[i] -= 9_000_000
        with self.assertRaisesRegex(ValueError, 'outside SSH'):
            self.report()

    def test_bound_report_rechecks_observation_shape_and_request_identity(self):
        first, second = self.cold['edits'][:2]
        with patch.dict(first['plan'], sentBytes=100), self.assertRaisesRegex(ValueError, 'nonlocal plan'):
            self.report()
        with patch.dict(first['execute'], diagnostics=['message']), self.assertRaisesRegex(ValueError, 'unexpected'):
            self.report()
        for obj in (second, second['native'], second['plan'], second['admit'], second['execute']):
            obj['requestDigest'] = first['requestDigest']
        second['check']['digest'] = first['requestDigest']
        second['native']['receiptDigest'] = n.sha(n.encode_sorted(second['check']))
        with self.assertRaisesRegex(ValueError, 'conflicting request source'):
            self.report()

    def test_binds_the_intended_diagnostic_and_reference(self):
        result = self.report()['modes']['cold']
        self.assertEqual(result['baseline'], n.sha(n.encode_sorted(self.local)))
        self.assertEqual(result['bill'], n.sha(n.encode_sorted(invoice(self.cold))))
        row = self.cold['edits'][4]
        row['native']['diagnosticDigest'] = n.sha(b'["E0308","dispatcher/src/plan.rs",3]')
        with self.assertRaisesRegex(ValueError, 'intended diagnostic'):
            self.report()
        del row['native']['diagnosticDigest']
        self.assertEqual(self.report()['qualification'], 'pending')

    def test_cost_per_useful_edit_needs_verified_delivery_in_both_cohorts(self):
        for row in (self.cold['edits'][0], self.cold['edits'][4]):
            for section, key in ((row, 'diagnosticUs'), (row['native'], 'diagnosticDigest')):
                with self.subTest(edit=row['edit'], key=key), patch.dict(section, {key: None}):
                    mode = self.report()['modes']['cold']
                    self.assertEqual(mode['computeMicros']['total'], 1_200_000)
                    self.assertIsNone(mode['computeMicrosPerUsefulEdit'])
                    self.assertIsNone(mode['targets']['compute'])

    def test_matching_controls_cannot_substitute_a_repeat_for_the_second_tree(self):
        for trial in self.trials:
            first, second = trial['edits'][:2]
            source = first['sourceDigest']
            for record in (second, second['plan'], second['native'], second['admit'], second['execute']):
                record['sourceDigest'] = source
            second['check']['source'] = source
            second['native']['receiptDigest'] = n.sha(n.encode_sorted(second['check']))
        self.local['edits'][1]['sourceDigest'] = self.local['edits'][0]['sourceDigest']
        with self.assertRaisesRegex(ValueError, 'repeated source'):
            self.report()

    def test_serial_or_unobserved_local_reference_cannot_qualify(self):
        row = self.local['edits'][1]
        with patch.dict(row, cpuUs=None):
            self.assertEqual(self.report()['qualification'], 'pending')
        row['startUs'] = 500
        with self.assertRaisesRegex(ValueError, 'serial'):
            self.report()
        del row['startUs']
        self.assertEqual(self.report()['qualification'], 'pending')

    def test_same_machine_and_mixed_qualified_images_are_not_paired(self):
        with patch.dict(self.cold, worker=self.cold['machine']), self.assertRaisesRegex(ValueError, 'machine'):
            self.report()
        image = '9' * 64
        self.seeded['image'] = self.seeded['qualification']['image'] = image
        for row in self.seeded['edits']:
            row['native']['image'] = row['check']['image'] = image
            row['native']['receiptDigest'] = n.sha(n.encode_sorted(row['check']))
        with self.assertRaisesRegex(ValueError, 'mixed trial'):
            self.report()

    def test_one_plan_file_cannot_measure_two_previews(self):
        first, second = self.cold['edits'][:2]
        second['planDigest'] = first['planDigest']
        with tempfile.TemporaryDirectory() as state, self.assertRaisesRegex(ValueError, 'repeated plan'):
            n.bind(self.cold, Path(state))

    def test_short_hosted_control_requires_concurrent_complete_observations(self):
        control = dict(self.seeded, environment='hosted-loopback', edits=self.seeded['edits'][:4])
        for row in control['edits']:
            row['native']['loopback'] = True
        self.assertEqual(len(collect.paired_cells(control, 0)), 4)
        row = control['edits'][1]
        for change in (dict(startUs=20_000_000), dict(edit=2), dict(plan=None), dict(diagnosticUs=None)):
            with self.subTest(change=change), patch.dict(row, change), self.assertRaises(ValueError):
                collect.paired_cells(control, 0)

    def test_private_driver_uses_same_control_and_edit(self):
        root, driver = Path('offline'), Path('fixture-driver')
        control = deepcopy(self.seeded)
        control['edits'][0]['sourceDigest'] = '0' * 64
        with patch.object(collect, 'run', side_effect=[control, self.seeded]) as run, \
                self.assertRaisesRegex(ValueError, 'control edits differ'):
            collect.compare(root, None, None, None, {}, 5, driver)
        self.assertEqual([call.kwargs['driver'] for call in run.call_args_list], [driver, driver])

    @unittest.skipUnless(hasattr(os, 'pidfd_open'), 'Linux hosted collector')
    def test_failed_driver_cannot_leave_a_helper_holding_the_pipe(self):
        # The leader exits immediately. A surviving helper would keep
        # stdout open well past the cleanup deadline.
        command = [sys.executable, '-I', '-B', '-c',
                   'import os, time\nif os.fork(): os._exit(7)\ntime.sleep(20)']
        with tempfile.TemporaryDirectory() as root:
            with collect.session(command, root, {}, stream=True) as child:
                collect.await_exit(child, time.monotonic() + 5)
                pipe = os.dup(child.stdout.fileno())
                self.addCleanup(os.close, pipe)
                self.assertFalse(select.select([pipe], [], [], 0)[0])
            self.assertEqual(child.returncode, 7)
            self.assertTrue(select.select([pipe], [], [], 5)[0])
            self.assertEqual(os.read(pipe, 1), b'')

    def test_private_fixture_checks_unmeasured_sends_in_the_paired_home(self):
        root = Path('offline')
        with patch.object(collect, 'session') as session, patch.object(collect, 'await_exit'), \
                patch.object(collect.subprocess, 'check_output') as listing, \
                patch.object(collect.native, 'read', return_value=self.seeded['edits']):
            session.return_value.__enter__.return_value.returncode = 0
            listing.return_value = n.encode(dict(jobs=[dict(submission='baseline', attempt=None)]))
            with self.assertRaisesRegex(ValueError, 'unresolved native sends'):
                collect.dispatch('driver', root, 'client', root / 'paired', 'seeded', [], 5)
            self.assertEqual(listing.call_args.args[0], ['client', 'ssh', 'list', '--json'])
            self.assertEqual(listing.call_args.kwargs['env']['HOME'], str(root / 'paired'))

    def test_mismatch_is_not_a_latency_miss(self):
        for section, changes in [
                ('check', dict(seed=None)), ('check', dict(reused_dependency=False)),
                ('native', dict(receiptDigest='0' * 64)), ('native', dict(loopback=True)),
                ('admit', dict(boot='wrong')), ('execute', dict(attempt='1' * 32)),
                ('plan', dict(registrationDigest='a' * 64)), ('native', dict(sentBytes=True))]:
            bad = deepcopy(self.seeded)
            bad['edits'][6][section].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                n.report([self.cold, bad])
        self.local['machine'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'reference'):
            self.report()
        self.seeded['edits'][1]['startUs'] = 20_000_000
        with self.assertRaisesRegex(ValueError, 'serial'):
            n.report(self.trials)

    def test_private_export_rejects_raw_event_fields_and_unbounded_labels(self):
        n.exportable(self.seeded)
        row = self.seeded['edits'][0]
        row['diagnostics'] = [dict(message='private')]
        with self.assertRaisesRegex(ValueError, 'unexpected evidence'):
            n.exportable(self.seeded)
        del row['diagnostics']
        row['native']['spans'].append(['private/path', 1, 2])
        with self.assertRaisesRegex(ValueError, 'timing label'):
            n.exportable(self.seeded)


if __name__ == '__main__':
    unittest.main()
