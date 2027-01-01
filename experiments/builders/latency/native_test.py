"""Offline boundary cases. Timings and billing below are synthetic."""

from copy import deepcopy
import unittest

import native as n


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
            approval = dict(planDigest='7' * 64, registrationDigest=registration)
            receipt = dict(kind='wharfie.builder.check.v2', source=source, recipe=n.MARGINAL,
                           project=project, image=attrs['image'], target=n.TARGET, submission=key,
                           digest=ids['requestDigest'], attempt=attempt, exit_code=101 if broken else 0,
                           seed=attrs['seed'], fresh=None if broken else False, reused_dependency=seeded)
            elapsed = 10_000_000 if i >= 2 else 20_000_000
            code = 2 if broken else 0
            spans = [['capture', 0, 1], ['capture', 2, 3], ['stage', 1, 4],
                     ['submit', 4, 24], ['ssh_spawn', 4, 5], ['auth_greeting', 5, 7],
                     ['verify_greeting', 7, 8], ['packet', 8, 10], ['transfer', 10, 13],
                     ['ack', 13, 16], ['ssh_exit', 16, 22], ['validate', 22, 24],
                     ['remember', 24, 25], ['inspect', 25, 98], ['ssh_spawn', 25, 26],
                     ['auth_greeting', 26, 29], ['verify_greeting', 29, 30], ['packet', 30, 31],
                     ['transfer', 31, 32], ['reply', 32, 94], ['ssh_exit', 94, 96],
                     ['validate', 96, 98], ['remember', 98, 99], ['delivery', elapsed - 5, elapsed - 4]]
            if broken:
                spans.append(['diagnostic', 100, 101])
            trace = dict(kind='wharfie.builder.native-timing', schemaVersion=1, **approval, cpuUs=4,
                         truncated=False, elapsedUs=elapsed - 2, spans=spans)
            client = dict(**trace, **ids, **attrs, operation='check', exitCode=code,
                          receiptDigest=n.sha(n.encode_sorted(receipt)), loopback=False,
                          sentBytes=123, receivedBytes=234, inspections=1)
            worker = dict(kind='wharfie.builder.worker-timing', schemaVersion=1, **ids,
                          boot='00000000-0000-0000-0000-000000000001')
            admit = dict(**worker, operation='admit', pointsUs=dict(admit=0, validated=1, reserved=2, admitted=4))
            execution = dict(**worker, operation='execute', pointsUs=dict(
                dispatch=3, snapshot=5, verified=6, claim=7, claimed=8, stage=9, staged=10, create=11,
                created=12, start=13, dependencies=14, cargo=15, diagnostic=16, cargoFinished=8_000_015,
                detached=8_000_016, remove=8_000_017, removed=8_000_018, cleaned=8_000_019, settled=8_000_020))
            result['edits'].append(dict(**ids, **approval, edit=i, tree=tree, startUs=i * 21_000_000,
                                        queueUs=1, completionUs=elapsed, diagnosticUs=5_000_000 if broken else None,
                                        cpuUs=10, maxRssBytes=100, check=receipt, certified=True, stale=False,
                                        outcome='compile-error' if broken else 'success', state='complete',
                                        releases=1, exitCode=code, native=client,
                                        plan=dict(trace, operation='plan', sourceDigest=source, elapsedUs=1,
                                                  spans=[['capture', 0, 1]], requestDigest=ids['requestDigest']),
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
                              sourceDigest=r['sourceDigest'], cpuUs=50) for r in self.cold['edits']])

    def report(self):
        return n.report(self.trials, {t['mode']: invoice(t) for t in self.trials}, self.local)

    def test_thresholds_waste_and_overlap(self):
        result = self.report()
        self.assertEqual(result['qualification'], 'met')
        self.assertEqual(result['modes']['cold']['computeMicros'],
                         dict(total=1_200_000, useful=960_000, idle=100_000, retention=100_000,
                              failed=20_000, cancelled=20_000))
        self.assertIsNone(result['modes']['cold']['otherMicros'])
        warm = result['modes']['cold']['warm']
        self.assertEqual(warm['workerQueueUs']['p90'], 0)
        self.assertEqual(warm['orchestrationUs']['p90'], 2_000_000)
        self.assertEqual(warm['completionUs']['p90'], 10_000_000)
        self.assertEqual(warm['outsideNativeUs']['p90'], 1)
        self.assertEqual(warm['captureStageUs']['p90'], 4)
        self.assertEqual(warm['outsideServiceUs']['p90'], 1_999_980)
        self.assertEqual(warm['cargoDiagnosticUs']['p90'], 1)
        self.assertEqual(warm['nativeDiagnosticUs']['p90'], 101)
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
        for field in ('execute', 'native', 'plan', 'cpuUs', 'diagnosticUs', 'queueUs'):
            row = self.cold['edits'][4]
            value = row.pop(field)
            self.assertEqual(self.report()['qualification'], 'pending', field)
            row[field] = value
        for trial in self.trials:
            trial['environment'] = 'hosted-loopback'
        self.assertEqual(self.report()['qualification'], 'pending')
        self.assertIsNone(self.report()['modes']['cold']['targets'])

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
