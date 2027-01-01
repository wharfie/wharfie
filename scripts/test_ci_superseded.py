"""Offline tests for ci-superseded.py: python3 -B scripts/test_ci_superseded.py"""

import contextlib
import datetime
import importlib.util
import io
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location('ci_superseded', Path(__file__).with_name('ci-superseded.py'))
superseded = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(superseded)
HEADER = ('pr,branch,old_run,old_head,old_created,new_run,new_head,new_created,'
          'old_rwx,old_start,old_end,new_rwx,new_start')
SINCE, UNTIL = '2026-12-28T00:00:00Z', '2026-12-29T00:00:00Z'
BEFORE = '2026-12-27T00:00:00Z'


def at(second):
    moment = datetime.datetime(2026, 12, 28) + datetime.timedelta(seconds=second)
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


def head(pr, index):
    """A synthetic head. Every PR pushes once per 5,000 seconds, so PRs interleave."""
    run, created = 1000 * pr + index, 5000 * index + 100 * pr
    return {'run': str(run), 'head': f'{run:040x}', 'created': at(created),
            'rwx': f'{run:032x}', 'start': at(created + 5)}


def transition(pr, index, left=-100):
    """Replace head `index` when its RWX run has `left` seconds to go."""
    row = {'pr': str(pr), 'branch': f'topic-{pr}',
           'old_end': at(5000 * (index + 1) + 100 * pr + 5 + left)}
    for side, number in (('old', index), ('new', index + 1)):
        row.update({f'{side}_{key}': value for key, value in head(pr, number).items()})
    return row


def sample(*left):
    """Two transitions for each of ten PRs, newest first. Those without `left` had finished."""
    order = [(pr, index) for index in (1, 0) for pr in range(10, 0, -1)]
    left += (-100,) * (len(order) - len(left))
    return [transition(pr, index, seconds) for (pr, index), seconds in zip(order, left)]


def text(rows):
    lines = [HEADER] + [','.join(row[field] for field in HEADER.split(',')) for row in rows]
    return '\n'.join(lines) + '\n'


class Report(unittest.TestCase):
    def lines(self, rows):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            superseded.report(rows)
        return output.getvalue().splitlines()

    def test_january_window(self):
        path = Path(__file__).resolve().parents[1] / 'docs/guides/ci-superseded.csv'
        rows = superseded.load(path)
        self.assertEqual(len({row['pr'] for row in rows}), 8)
        self.assertEqual(self.lines(rows)[:5], [
            'transitions 20 from 2027-01-01T18:35:15Z to 2027-01-01T18:57:17Z',
            'overlapping 14 of 20 (70%)',
            'not overlapping: 6 already finished, 0 pending only after the successor',
            'median remaining_s 612.5 (overlapping only)',
            'sum remaining_s 7538 (elapsed, never cost)',
        ])

    def test_counts_finished_runs_but_takes_the_median_of_overlapping_ones(self):
        self.assertEqual(self.lines(sample(180, 200, 220, 1000))[:-1], [
            'transitions 20 from 2026-12-28T01:25:00Z to 2026-12-28T03:03:20Z',
            'overlapping 4 of 20 (20%)',
            'not overlapping: 16 already finished, 0 pending only after the successor',
            'median remaining_s 210.0 (overlapping only)',
            'sum remaining_s 1600 (elapsed, never cost)',
            'largest gap_s between new_created and new_start 5',
            'decision go (go needs >= 20% overlapping and median >= 180 s)',
        ])

    def test_needs_both_thresholds(self):
        for left, overlapping, decision in (
                ((180,) * 4, 4, 'go'), ((1, 180, 180, 900), 4, 'go'), ((180,) * 20, 20, 'go'),
                ((900,) * 3, 3, 'hold'), ((179,) * 4, 4, 'hold'), ((179, 179, 180, 900), 4, 'hold'),
                # Ending in the same second as the successor starts is not an overlap.
                ((900, 900, 900, 0), 3, 'hold'), ((), 0, 'hold')):
            with self.subTest(left=left):
                lines = self.lines(sample(*left))
                self.assertTrue(lines[1].startswith(f'overlapping {overlapping} of 20 '), lines[1])
                self.assertTrue(lines[6].startswith(f'decision {decision} '), lines[6])

    def test_counts_an_old_run_that_became_pending_late_as_not_overlapping(self):
        # `old_start` of the first row is 6,005 seconds into the synthetic day.
        for new_start, overlapping, late, decision in ((6005, 4, 0, 'go'), (6004, 3, 1, 'hold')):
            rows = sample(*(900,) * 4)
            rows[0]['new_start'] = at(new_start)
            with self.subTest(new_start=new_start):
                lines = self.lines(rows)
                self.assertEqual(lines[1:3], [
                    f'overlapping {overlapping} of 20 ({5 * overlapping}%)',
                    f'not overlapping: 16 already finished, {late} pending only after the successor'])
                self.assertTrue(lines[6].startswith(f'decision {decision} '), lines[6])

    def test_requires_proof_before_cancellation_even_for_go(self):
        for rows in (sample(), sample(*(900,) * 20)):
            self.assertIn('positively prove the PR identity and its current head SHA', self.lines(rows)[-1])

    def test_refuses_malformed_or_impossible_rows(self):
        first = sample()[0]
        for change in (
                {'pr': '0'}, {'pr': '１２'}, {'branch': ''}, {'branch': 'master'},
                {'branch': 'someone:topic'}, {'branch': 'refs/tags/v1'}, {'branch': 'release/v1'},
                {'branch': 'gh-readonly-queue/master/pr-1'}, {'old_run': '1e3'}, {'old_head': 'A' * 40},
                {'new_head': 'a' * 39}, {'old_rwx': 'A' * 32},
                {'new_rwx': 'https://cloud.rwx.com/wharfie/runs/' + 'a' * 32}, {'old_end': ''},
                {'old_end': '2026-02-30T00:00:00Z'}, {'old_created': '2026-12-28 01:00:00Z'},
                {'new_created': '2026-12-28T03:03:20+00:00'}, {'new_start': '2026-12-28T3:03:25Z'},
                {'old_end': at(0)}, {'old_created': first['new_created']}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, '^row 1: '):
                superseded.check([{**first, **change}, *sample()[1:]])

    def test_refuses_partial_or_contradictory_samples(self):
        rows = sample()
        gap = [transition(1, 2), *(row for row in rows if row != transition(1, 1))]
        for reason, broken in (
                ('exactly 20', rows[:-1]), ('exactly 20', rows + [transition(11, 0)]),
                ('newest first', rows[::-1]), ('skips or repeats', rows[:1] + rows[:-1]),
                ('skips or repeats', gap),
                ('another head', [rows[0], {**rows[1], 'new_rwx': rows[0]['new_rwx']}, *rows[2:]]),
                ('another head', [{**rows[0], 'pr': '99'}, *rows[1:]])):
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                superseded.check(broken)


class Input(unittest.TestCase):
    def main(self, content):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, 'rows.csv')
            path.write_text(content, encoding='utf-8')
            with contextlib.redirect_stdout(io.StringIO()) as output, mock.patch.object(
                    superseded.overlap, 'api', side_effect=AssertionError('must stay offline')):
                superseded.main(['--input', str(path)])
        return output.getvalue()

    def test_reports_a_saved_file_offline(self):
        self.assertIn('decision go ', self.main(text(sample(*(180,) * 4))))

    def test_refuses_another_interface_or_damaged_lines(self):
        good = text(sample())
        for content in ('', HEADER, good.replace('pr,branch', 'branch,pr', 1),
                        good.replace('new_start\n', 'new_start,note\n', 1),
                        good.replace('\n', '\n\n', 1), good.rpartition(',')[0], good + '"'):
            with self.subTest(content=content[:120]), self.assertRaisesRegex(SystemExit, '^refused: '):
                self.main(content)

    def test_refuses_missing_or_mixed_modes(self):
        for argv in ([], ['--collect'], ['--collect', '--since', SINCE], ['--input', 'x', '--since', SINCE],
                     ['--collect', '--input', 'x', '--since', SINCE, '--until', UNTIL]):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as caught:
                    superseded.main(argv)
                self.assertEqual(caught.exception.code, 2)


def run(pr, index, **change):
    value = head(pr, index)
    return {'id': int(value['run']), 'event': 'pull_request', 'created_at': value['created'],
            'path': '.github/workflows/ci.yml', 'pull_requests': [{'number': pr}],
            'head_sha': value['head'], 'head_branch': f'topic-{pr}',
            'head_repository': {'full_name': 'wharfie/wharfie'}, **change}


def pull(pr, **change):
    return {'number': pr, 'created_at': head(pr, 0)['created'], 'closed_at': None,
            'base': {'ref': 'master'}, 'head': {'ref': f'topic-{pr}', 'repo': {'full_name': 'wharfie/wharfie'}},
            **change}


def status(state, created, rwx):
    return {'context': 'RWX: push.yaml (push)', 'state': state, 'created_at': created,
            'creator': {'login': 'rwx-integration[bot]', 'id': 141855219},
            'description': 'This run is in progress' if state == 'pending' else 'Failed in 14m',
            'target_url': f'https://cloud.rwx.com/wharfie/runs/{rwx}'}


class Collector(unittest.TestCase):
    def setUp(self):
        self.rows = sample(180, 200, 220, 240)
        self.runs = [run(pr, index) for pr in range(1, 11) for index in range(3)]
        self.hidden = 0
        self.pulls = {f'topic-{pr}': [pull(pr)] for pr in range(1, 11)}
        self.statuses = {}
        for pr in range(1, 11):
            for index in range(3):
                value = head(pr, index)
                self.statuses[value['head']] = [
                    status('pending', value['start'], value['rwx']),
                    {'context': 'other', 'state': 'success', 'created_at': at(0), 'target_url': None}]
        for row in self.rows:
            self.statuses[row['old_head']].insert(0, status('failure', row['old_end'], row['old_rwx']))

    def api(self, path):
        name, _, query = path.partition('?')
        query = dict(urllib.parse.parse_qsl(query))
        if name == 'actions/workflows/ci.yml/runs':
            self.assertEqual((query['event'], query['created']), ('pull_request', f'{SINCE}..{UNTIL}'))
            return {'total_count': len(self.runs) + self.hidden, 'workflow_runs': self.runs}
        if name == 'pulls':
            return self.pulls[query['head'].split(':')[1]]
        return self.statuses[name.split('/')[1]]

    def collect(self):
        with mock.patch.object(superseded.overlap, 'api', self.api):
            return superseded.collect(SINCE, UNTIL)

    def test_writes_the_agreed_csv(self):
        self.assertEqual(self.collect(), self.rows)
        with contextlib.redirect_stdout(io.StringIO()) as output, mock.patch.object(
                superseded.overlap, 'api', self.api):
            superseded.main(['--collect', '--since', SINCE, '--until', UNTIL])
        self.assertEqual(output.getvalue(), text(self.rows))

    def test_ignores_forks_reopened_heads_and_earlier_prs(self):
        self.runs[0]['pull_requests'] = []  # GitHub can omit this association after merge.
        self.runs += [run(3, 1, id=1, head_repository={'full_name': 'someone/wharfie'}, head_sha='f' * 40),
                      run(3, 1, id=2, head_repository=None, head_sha='e' * 40),
                      run(12, 1, head_branch='release/v1'),
                      run(10, 1, id=3, created_at=at(6050)), run(11, 0)]
        self.pulls['topic-4'].append(
            pull(40, head={'ref': 'topic-4'}, created_at=BEFORE, closed_at='2026-12-27T01:00:00Z'))
        # Its hidden predecessor cannot be newer than the twenty selected transitions.
        self.pulls['topic-11'] = [pull(11, created_at=BEFORE)]
        self.assertEqual(self.collect(), self.rows)

    def test_distinguishes_a_failed_task_from_a_finished_run(self):
        events = self.statuses[head(5, 1)['head']]
        events.insert(1, {**events[0], 'created_at': at(6000), 'description': 'Failed (still in progress)'})
        self.assertEqual(self.collect(), self.rows)
        events.pop(0)
        with self.assertRaisesRegex(ValueError, 'one RWX run'):
            self.collect()

    def test_refuses_ambiguous_missing_or_partial_history(self):
        old = head(5, 1)['head']

        def hide_predecessor():
            self.runs.append(run(11, 2))
            self.pulls['topic-11'] = [pull(11, created_at=BEFORE)]
        for reason, change in (
                ('one RWX run', lambda: self.statuses[old][0]['creator'].update(id=1)),
                ('one RWX run', lambda: self.statuses[old][0].update(description='unknown')),
                ('one RWX run', lambda: self.statuses[old].insert(0, self.statuses[old][0])),
                ('conflicting PR', lambda: self.runs[0].update(pull_requests=[{'number': 99}])),
                ('duplicate Actions', lambda: self.runs.append(self.runs[0])),
                ('one PR to master', lambda: self.pulls['topic-5'][0]['head'].update(repo=None)),
                ('one RWX run', lambda: self.statuses[old].append(status('pending', at(9000), 'f' * 32))),
                ('one RWX run', lambda: self.statuses[old].clear()),
                ('one RWX run', lambda: [s.update(target_url='https://cloud.rwx.com/other/runs/' + 'f' * 32)
                                         for s in self.statuses[old]]),
                ('invalid old_end', lambda: self.statuses[old].pop(0)),
                ('one PR to master', lambda: self.pulls['topic-5'].append(pull(50, head={'ref': 'topic-5'}))),
                ('one PR to master', lambda: self.pulls['topic-5'][0].update(base={'ref': 'release'})),
                ('one PR to master', self.pulls_clear), ('outside the window', hide_predecessor),
                ('incomplete listing', lambda: setattr(self, 'hidden', 1)),
                ('exactly 20', lambda: self.runs.pop())):
            self.setUp()
            change()
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                self.collect()

    def pulls_clear(self):
        self.pulls['topic-5'].clear()

    def test_refuses_an_unfinished_or_reversed_window(self):
        for window in ((UNTIL, SINCE), (SINCE, '2999-01-01T00:00:00Z'), (SINCE, '2026-12-29')):
            with self.subTest(window=window), self.assertRaisesRegex(ValueError, 'finished window'):
                superseded.collect(*window)

    def test_reads_every_page_or_refuses(self):
        with mock.patch.object(superseded.overlap, 'api', side_effect=[[0] * 100, [0] * 5]) as api:
            self.assertEqual(len(superseded.listing('pulls?per_page=100')), 105)
        self.assertEqual([call.args[0] for call in api.call_args_list],
                         ['pulls?per_page=100&page=1', 'pulls?per_page=100&page=2'])
        with mock.patch.object(superseded.overlap, 'api', return_value=[0] * 100):
            with self.assertRaisesRegex(ValueError, 'at most 1,000'):
                superseded.listing('pulls?per_page=100')


if __name__ == '__main__':
    unittest.main()
