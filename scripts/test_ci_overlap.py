"""Offline tests for ci-overlap.py: python3 -B scripts/test_ci_overlap.py"""

import contextlib
import csv
import importlib.util
import io
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location('ci_overlap', Path(__file__).with_name('ci-overlap.py'))
overlap = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(overlap)
HEAD, MERGE = 'a' * 40, 'b' * 40
JOBS = ('test-ci', 'package-sea', 'soak-controller', 'preview-dry-run', 'build', 'rust-runtime',
        'replacement-recovery', 'magnetic-first-run', 'preview-candidate', 'preview-self-host',
        'preview-recipient', 'remote-recovery', 'remote-drain-restore', 'remote-drain-update',
        'node-free (ubuntu-26.04)', 'node-free (ubuntu-24.04-arm)', 'node-free (macos-15)',
        'preview-consumer (24.x)', 'preview-consumer (24.13.1)', 'jest (1)', 'jest (2)', 'coverage')


def at(second):
    return f'2026-12-28T10:{second // 60:02d}:{second % 60:02d}Z'


class FrozenRows(unittest.TestCase):
    def setUp(self):
        with overlap.SOURCE.open() as stream:
            self.rows = list(csv.DictReader(stream))

    def test_reports_the_figures_in_the_guide(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            overlap.report(self.rows)
        self.assertEqual(output.getvalue().splitlines(), [
            'same tree 1 of 10',
            'delay median 19.0 p90 201',
            'actions_s median 1890.0 p90 2364',
            'all_s median 1890.0 p90 2364',
            'job_s median 5901.5 p90 6453',
            'installs median 12.0 p90 12',
            'install_s median 81.5 p90 88',
            'recovery_s median 116.0 p90 145',
            'rwx_s median 844.5 p90 859',
            'Actions failures 1 RWX failures 0 reruns 0',
            'current #330 all_s 1049 job_s 6437 lint+types 139',
            'current #332 all_s 1090 job_s 6551 lint+types 139',
            'current #333 all_s 868 job_s 5989 lint+types 192',
            'cancelled-run job seconds already spent 8264',
            'RWX seconds after Actions ended 533 561',
        ])

    def test_refuses_mixed_or_unfinished_evidence(self):
        for index, change in (
                (0, {'run': '1'}), (0, {'group': 'current'}), (0, {'attempt': '2'}),
                (0, {'jobs': '22'}), (0, {'actions': 'cancelled'}), (0, {'rwx': 'pending'}),
                (0, {'merge': self.rows[0]['head']}), (0, {'head': self.rows[1]['head']}),
                (0, {'pr': self.rows[1]['pr']}), (0, {'all_s': '1'}),
                (10, {'jobs': '19'}), (13, {'actions': 'success'}), (13, {'attempt': '2'})):
            rows = [dict(row) for row in self.rows]
            rows[index].update(change)
            with self.subTest(index=index, change=change), self.assertRaises(ValueError):
                overlap.check(rows)
        with self.assertRaises(ValueError):
            overlap.check(self.rows[:-1])


class Collector(unittest.TestCase):
    def collect(self, jobs, statuses=('success', 'pending')):
        def api(path, logs=False):
            if logs:
                return (f'time HEAD is now at {MERGE[:7]} Merge {HEAD} into {"c" * 40}\n'
                        f'time [command]/usr/bin/git log -1 --format=%H\ntime {MERGE}\n')
            if '/jobs?' in path:
                return {'jobs': jobs, 'total_count': len(jobs)}
            if path.startswith('git/commits/'):
                return {'sha': path.split('/')[-1], 'parents': [{'sha': HEAD}], 'tree': {'sha': 'f' * 40}}
            if path.endswith('/pulls'):
                return [{'number': 335}]
            if '/statuses?' in path:
                return [{'context': 'RWX: push.yaml (push)', 'state': state, 'target_url': 'rwx',
                         'created_at': at(second)} for state, second in zip(statuses, (400, 1))]
            return {'event': 'pull_request', 'path': '.github/workflows/ci.yml', 'run_attempt': 1,
                    'status': 'completed', 'conclusion': 'cancelled', 'head_sha': HEAD,
                    'created_at': at(0), 'updated_at': at(301)}
        with mock.patch.object(overlap, 'api', api):
            return overlap.collect(('cancel', overlap.CANCELLED[0], 1))

    def jobs(self):
        return [{'id': index, 'name': name, 'run_attempt': 1, 'conclusion': 'success',
                 'started_at': at(10), 'completed_at': at(20),
                 'steps': [{'name': 'Run npm ci', 'conclusion': 'success',
                            'started_at': at(11), 'completed_at': at(13)}]}
                for index, name in enumerate(JOBS)]

    def test_ignores_waiting_time_of_jobs_that_never_started(self):
        jobs = self.jobs()
        jobs[5].update(conclusion='cancelled', started_at=at(0), completed_at=at(300), steps=[])
        row = self.collect(jobs)
        self.assertEqual((row['job_s'], row['delay'], row['install_s']), (210, 10, 42))
        self.assertEqual((row['merge'], row['actions_s'], row['all_s'], row['rwx_s']),
                         (MERGE, 301, 400, 399))

    def test_refuses_another_layout_or_an_unfinished_rwx_result(self):
        with self.assertRaisesRegex(ValueError, 'incomparable workflow'):
            self.collect(self.jobs()[:19])
        with self.assertRaisesRegex(ValueError, 'cannot match one RWX result'):
            self.collect(self.jobs(), ('pending', 'pending'))


if __name__ == '__main__':
    unittest.main()
