"""Run with python3 -B experiments/builders/latency/decide_test.py. Offline, no builds.

Every timing and charge below is invented to exercise the rules. None is a
measurement, and the files exist only in a temporary directory."""

import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import decide
from worker import DISPATCH


HERE = Path(__file__).resolve().parent
BASELINE = HERE.parent / 'macos-arm64.jsonl'
# Written by the #371 client for the unmodified count-words fixture.
RECORDED = (HERE / 'recorded-request').read_text()
DESTINATIONS = {'serverless': '222233334444/us-east-1', 'host-forge': 'SHA256:' + 'Ab1' * 14 + 'C'}


class DecisionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.hashes, self.diagnostic = decide.fixture()
        self.count = 0

    def request(self, placement, broken):
        plan = json.loads(RECORDED)
        plan.update(policy=DISPATCH, placement=placement)
        plan['manifest']['excluded'] = ['0' * 64]
        plan['profile'].update(destination=DESTINATIONS[placement], image='0123456789abcdef' * 4)
        for name, digest in self.hashes[broken].items():
            plan['manifest']['files'][name]['sha256'] = digest
        return json.dumps(plan, separators=(',', ':'))

    def trial(self, placement='serverless', mode='cold', diagnostic=3.0, elapsed=7.0, cpu=0.01,
              micros=1000, idle=0, pairs=5):
        self.count += 1
        rows = [dict(kind='wharfie.builder.latency-trial', schemaVersion=1, evidence='measured', mode=mode,
                     seed='5e' * 32 if mode == 'seeded' else None,
                     baseline=hashlib.sha256(BASELINE.read_bytes()).hexdigest(),
                     system='macOS-26.6-arm64-arm-64bit',
                     rust='rustc 1.100.1\nhost: x86_64-unknown-linux-gnu\nrelease: 1.100.1\n',
                     gcc='13.3.0', glibc='2.39')]
        if placement.startswith('host-'):
            rows[0].update(raw='ab' * 32, billing='cd' * 32, capture=dict(
                poll_s=0.5, wait_s=960, client_sha256='ef' * 32, python='3.13.0', pairs=pairs))
        for edit in range(2 * pairs + 2):
            for worker in decide.WORKERS:
                broken = edit % 2 == 0
                request = self.request(placement, broken)
                if mode == 'seeded':
                    request = json.dumps(dict(json.loads(request), seed=rows[0]['seed']), separators=(',', ':'))
                rows.append(dict(
                    worktrees=2, jobs=None, worker=worker, phase='edit' if edit else 'cold', edit=edit,
                    broken=broken, diagnostic_s=diagnostic if broken else None, elapsed_s=elapsed,
                    cpu_s=cpu, max_rss_bytes=9_000_000, submission=f't{self.count}-{worker}-{edit}',
                    request=request, digest=hashlib.sha256(request.encode()).hexdigest(),
                    exit_code=101 if broken else 0, diagnostic=self.diagnostic if broken else None,
                    fresh=None if broken else False,
                    transfer_bytes=21460, compute_micros=micros))
        rows.append(dict(waste_micros=dict(idle=idle, cancelled=0, failed_launches=0),
                         other_micros=dict(storage=7, network=8, logs=9)))
        return rows

    def write(self, rows, name=None):
        self.count += 1
        path = self.root / (name or f'{self.count}.jsonl')
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        return path

    def decide(self, *trials, baseline=BASELINE):
        return decide.decide(baseline, [self.write(rows) for rows in trials])['placements']

    def refuse(self, message, *trials):
        with self.assertRaisesRegex(ValueError, message):
            self.decide(*trials)

    def main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with patch.object(sys, 'argv', ['decide', '--baseline', str(BASELINE), *map(str, args)]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            return decide.main(), out.getvalue(), err.getvalue()

    def test_no_trials_is_absent_data_not_a_recommendation(self):
        status, out, _ = self.main()
        self.assertEqual(status, 3)
        result = json.loads(out)
        self.assertEqual({p['decision'] for p in result['placements'].values()}, {'absent-data'})
        self.assertEqual(list(result['placements']), ['host', 'serverless'])
        # The README's limited-local warm row comes from the same samples.
        self.assertAlmostEqual(result['baseline']['warm']['diagnostic_s']['p90'], 0.322, 3)

    def test_relabelled_cold_trial_is_not_a_seeded_measurement(self):
        rows = self.trial()
        rows[0].update(mode='seeded', seed='5e' * 32)
        self.refuse('recorded seed differs', rows)

    def test_different_polling_intervals_cannot_support_a_comparison(self):
        cold, seeded = self.trial('host-forge'), self.trial('host-forge', 'seeded')
        seeded[0]['capture']['poll_s'] = 5
        self.refuse('different setups', cold, seeded)

    def test_pair_counts_must_match_the_capture_and_the_other_mode(self):
        self.refuse('different setups', self.trial(), self.trial(mode='seeded', pairs=6))
        longer = self.trial('host-forge', 'seeded', pairs=6)
        longer[0]['capture']['pairs'] = 5
        self.refuse('capture', self.trial('host-forge'), longer)

    def test_host_evidence_requires_the_bound_capture(self):
        for key in ('capture', 'billing', 'raw'):
            with self.subTest(key=key):
                rows = self.trial('host-forge')
                del rows[0][key]
                self.refuse('capture', rows)

    def test_each_placement_needs_both_modes_and_gets_its_own_decision(self):
        slow = [self.trial(mode=mode, diagnostic=6) for mode in ('cold', 'seeded')]
        host = [self.trial('host-forge', mode) for mode in ('cold', 'seeded')]
        self.assertEqual(self.decide(slow[0])['serverless']['missing'], ['seeded'])
        self.assertEqual(self.decide(slow[0])['serverless']['decision'], 'absent-data')
        result = self.decide(*slow, *host)
        self.assertEqual({k: v['decision'] for k, v in result.items()},
                         {'serverless': 'need-experiment', 'host-forge': 'defer'})
        status, out, err = self.main(*[self.write(rows) for rows in slow + host])
        self.assertEqual((status, err), (0, ''))
        self.assertEqual({k: v['decision'] for k, v in json.loads(out)['placements'].items()},
                         {k: v['decision'] for k, v in result.items()})

    def test_one_passing_mode_defers_and_exact_thresholds_pass(self):
        exact = self.trial(mode='seeded', diagnostic=5, elapsed=10, micros=50_000)
        result = self.decide(self.trial(diagnostic=6), exact)['serverless']
        self.assertEqual((result['decision'], result['meets_all_targets']), ('defer', ['seeded']))
        self.assertEqual(result['trials']['cold']['missed'], ['diagnostic_p90'])
        for change, missed in ((dict(diagnostic=5.001), 'diagnostic_p90'),
                               (dict(elapsed=10.001), 'elapsed_p90'),
                               (dict(micros=50_000, idle=1), 'compute_spend')):
            result = self.decide(*[self.trial(mode=m, **change) for m in ('cold', 'seeded')])['serverless']
            self.assertEqual(result['decision'], 'need-experiment')
            self.assertEqual(result['trials']['seeded']['missed'], [missed])

    def test_laptop_cpu_miss_is_reported_but_does_not_buy_a_lease(self):
        result = self.decide(*[self.trial(mode=m, cpu=0.04) for m in ('cold', 'seeded')])['serverless']
        self.assertEqual((result['decision'], result['meets_all_targets']), ('defer', []))
        self.assertEqual(result['trials']['cold']['missed'], ['laptop_cpu'])

    def test_exact_eighty_percent_cpu_reduction_passes(self):
        rows = [json.loads(line) for line in BASELINE.read_text().splitlines()]
        for row in rows:
            if row.get('worktrees') == row.get('jobs') == 2 and row.get('edit', -1) >= 2:
                row['cpu_s'] = 0.7
        rows[-1]['warm']['cpu_s'] = dict(p50=0.7, p90=0.7)
        baseline = self.write(rows)
        cold, seeded = self.trial(cpu=0.14), self.trial(mode='seeded', cpu=0.140001)
        for trial in (cold, seeded):
            trial[0]['baseline'] = hashlib.sha256(baseline.read_bytes()).hexdigest()
        result = self.decide(cold, seeded, baseline=baseline)['serverless']
        self.assertEqual(result['meets_all_targets'], ['cold'])
        self.assertEqual(result['trials']['cold']['laptop_cpu_reduction'], 0.8)

    def test_first_pair_is_excluded_from_latency_but_not_from_spend(self):
        rows = self.trial(micros=0, idle=24 * 50_000)
        for row in rows[1:5]:
            row['elapsed_s'] = 300
        report = self.decide(rows)['serverless']['trials']['cold']
        self.assertEqual((report['missed'], report['useful_edits']), ([], 24))
        self.assertEqual(report['usd_per_useful_edit'], 0.05)
        self.assertEqual(report['other_micros'], dict(storage=7, network=8, logs=9))

    def test_rejects_synthetic_recorded_and_example_evidence(self):
        rows = self.trial()
        rows[0]['evidence'] = 'synthetic'
        self.refuse('not measured', rows)
        status, out, err = self.main(self.write(rows))
        self.assertEqual((status, out), (2, ''))
        self.assertIn('No decision', err)
        for change, message in ((lambda plan: plan.update(policy=json.loads(RECORDED)['policy']), 'never executed'),
                                (lambda plan: plan.update(policy=None), 'never executed'),
                                (lambda plan: plan.update(policy='test-execution/v1'), 'never executed'),
                                (lambda plan: plan.update(seed=None), 'recorded seed differs'),
                                (lambda plan: plan.update(extra='warm'), 'invalid request'),
                                (lambda plan: plan.pop('expires'), 'invalid request'),
                                (lambda plan: plan['manifest'].update(excluded=['.gitignore']), 'not this edit'),
                                (lambda plan: plan['manifest']['files']['Cargo.lock'].pop('mode'), 'not this edit'),
                                (lambda plan: plan['profile'].update(target='arm64'), 'wrong destination or target'),
                                (lambda plan: plan.update(placement='host-forge'), 'wrong destination or target'),
                                (lambda plan: plan.update(placement='laptop'), 'unknown placement'),
                                (lambda plan: plan['profile'].pop('micros_per_second'), 'invalid profile'),
                                (lambda plan: plan['profile'].update(max_bytes=1), 'invalid profile'),
                                (lambda plan: plan['profile'].update(max_seconds=0), 'invalid profile'),
                                (lambda plan: plan['profile'].update(max_seconds=901), 'invalid profile'),
                                (lambda plan: plan['manifest'].update(bytes=1), 'not this edit'),
                                (lambda plan: plan['profile'].update(image='a' * 64), 'example profile'),
                                (lambda plan: plan['profile'].update(destination='111111111111/us-east-1'),
                                 'example profile')):
            rows = self.trial()
            for row in rows[1:-1]:
                plan = json.loads(row['request'])
                change(plan)
                row['request'] = json.dumps(plan)
                row['digest'] = hashlib.sha256(row['request'].encode()).hexdigest()
            self.refuse(message, rows)

    def test_rejects_missing_or_invalid_measurements(self):
        for index, key, value, message in (
                (1, 'elapsed_s', None, 'elapsed_s'), (1, 'elapsed_s', True, 'elapsed_s'),
                (1, 'cpu_s', 0, 'zero is not'), (1, 'diagnostic_s', 7.1, 'after completion'),
                (3, 'diagnostic_s', 1, 'on the fix'), (1, 'worktrees', 1, 'mixed setup'),
                (5, 'jobs', 2, 'mixed setup'), (3, 'phase', 'cold', 'wrong phase'),
                (1, 'transfer_bytes', None, 'transfer_bytes'), (1, 'transfer_bytes', 0, 'transfer_bytes'),
                (1, 'max_rss_bytes', 0, 'zero is not'), (1, 'compute_micros', 0.5, 'compute_micros'),
                (0, 'glibc', '2.35', 'toolchain'), (0, 'mode', 'warm', 'before a warm lease'),
                (0, 'seed', '5e' * 32, 'seed'), (0, 'system', 'other', 'different baseline'),
                (0, 'baseline', '0' * 64, 'different baseline'),
                (0, 'schemaVersion', True, 'not a latency trial'),
                (1, 'edit', 2**40 + 1, 'missing, repeated'),
                (3, 'exit_code', False, 'differs from a clean check')):
            rows = self.trial()
            rows[index][key] = value
            with self.subTest(key=key, value=value):
                self.refuse(message, rows)
        rows = self.trial()
        self.refuse('not a latency trial', rows[1:])
        self.refuse('missing, repeated', rows[:5] + rows[6:])
        self.refuse('missing, repeated', rows[:2] + rows[1:])
        self.refuse('need 5 complete', rows[:-3] + rows[-1:])
        self.refuse('missing, repeated', rows[:-1])  # No final charges row.
        del rows[-1]['waste_micros']['idle']
        self.refuse('idle, cancelled, failed_launches', rows)
        self.refuse('no compute charge', self.trial(micros=0))
        rows = self.trial()
        for row in rows[1:-1]:
            del row['jobs']
        self.refuse('mixed setup', rows)
        path = self.write(self.trial())
        path.write_text(path.read_text().replace('"elapsed_s": 7.0', '"elapsed_s": NaN'))
        with self.assertRaisesRegex(ValueError, 'NaN'):
            decide.decide(BASELINE, [path])

    def test_rejects_stale_or_divergent_outcomes(self):
        broken, fixed = 5, 7
        for index, change, message in (
                (broken, dict(exit_code=0, diagnostic=None), 'differs from a clean check'),
                (broken, dict(diagnostic=dict(self.diagnostic, path='/work/src/main.rs')), 'differs'),
                (fixed, dict(exit_code=101), 'differs from a clean check'),
                (fixed, dict(fresh=True), 'must rebuild count-words'),
                (fixed, dict(fresh=None), 'must rebuild count-words'),
                (broken, dict(fresh=False), 'must rebuild count-words'),
                (broken, dict(request=self.request('serverless', False)), 'not this edit'),
                (broken, dict(digest='0' * 64), 'another request'),
                (broken, dict(request='{}'), 'invalid request')):
            rows = self.trial()
            rows[index].update(change)
            with self.subTest(change=list(change)):
                self.refuse(message, rows)

    def test_rejects_mixed_trials(self):
        rows = self.trial()
        rows[1] = dict(rows[1], request=self.request('host-forge', True))
        rows[1]['digest'] = hashlib.sha256(rows[1]['request'].encode()).hexdigest()
        self.refuse('mixed placements', rows)
        self.refuse('second cold trial', self.trial(), self.trial())
        first, second = self.trial(), self.trial(mode='seeded')
        for row in second[1:-1]:
            row['jobs'] = 2
        self.refuse('different setups', first, second)
        second = self.trial(mode='seeded')
        second[1]['submission'] = first[1]['submission']
        self.refuse('reused submission', first, second)

    def test_matching_job_limits_still_have_to_be_benchmark_setups(self):
        trials = [self.trial(mode=m) for m in ('cold', 'seeded')]
        for rows in trials:
            for row in rows[1:-1]:
                row['jobs'] = 1
        self.refuse('mixed setup', *trials)

    def test_baseline_must_be_the_complete_limited_local_run(self):
        rows = [json.loads(line) for line in BASELINE.read_text().splitlines()]
        single = [r for r in rows if r.get('worktrees') != 2]
        wrong_summary = rows[:-1] + [dict(rows[-1], warm=dict(rows[-1]['warm'], cpu_s=None))]
        for bad in (single, rows[:-3], rows[:-1], wrong_summary, [dict(rows[0], recipe=['build'])] + rows[1:],
                    [dict(rows[0], target=decide.TARGET)] + rows[1:], [dict(rows[0], preflight=None)] + rows[1:]):
            with self.assertRaises(ValueError):
                self.decide(baseline=self.write(bad))


if __name__ == '__main__':
    unittest.main()
