"""Reproduce the bounded Actions/RWX comparison in docs/guides/ci-overlap.md."""

import argparse
import concurrent.futures
import csv
import datetime
import json
import math
import re
import statistics
import subprocess
import sys
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / 'docs/guides/ci-overlap.csv'
SAMPLE = (52329185124, 52328423421, 52326394454, 52325624621, 52324165636,
          52323685010, 52323015400, 52321911532, 52321130342, 52321007500)
CURRENT = (52334732699, 52335784609, 52344962768)
CANCELLED = (52352011252, 52353749575)


def api(path, logs=False):
    cmd = ['gh', 'api', 'repos/wharfie/wharfie/' + path]
    if logs:
        cmd.append('--allow-escape-sequences')
    for attempt in range(3):
        try:
            raw = subprocess.check_output(cmd, stderr=subprocess.PIPE, timeout=60)
            break
        except subprocess.CalledProcessError as exc:
            if attempt == 2 or b'timeout' not in exc.stderr:
                raise
    return raw.decode(errors='replace') if logs else json.loads(raw)


def seconds(start, end):
    def parse(t):
        return datetime.datetime.fromisoformat(t.replace('Z', '+00:00'))
    return int((parse(end) - parse(start)).total_seconds())


def checkout(job_id, head):
    # GitHub's job.head_sha is the pushed head, not what checkout tested.
    log = api(f'actions/jobs/{job_id}/logs', logs=True)
    result = re.search(r'HEAD is now at ([a-f0-9]+) Merge ' + head +
                       r' into [a-f0-9]+.*?git log -1 --format=%H[^\n]*\n\S+ ([a-f0-9]{40})\b',
                       log, re.S)
    if not result or not result[2].startswith(result[1]):
        raise ValueError(f'cannot verify merge checkout in job {job_id}')
    return result[2]


def collect(item):
    group, run_id, attempt = item
    url = f'actions/runs/{run_id}/attempts/{attempt}'
    run = api(url)
    if (run['event'], run['path'], run['run_attempt'], run['status']) != (
            'pull_request', '.github/workflows/ci.yml', attempt, 'completed'):
        raise ValueError(f'unexpected run {run_id}')
    batch = api(url + '/jobs?per_page=100')
    jobs = batch['jobs']
    if len(jobs) != batch['total_count'] or any(j['run_attempt'] != attempt for j in jobs):
        raise ValueError(f'incomplete job set for {run_id}')
    expected = {'test-ci', 'package-sea', 'soak-controller', 'preview-dry-run', 'build',
                'rust-runtime', 'replacement-recovery', 'magnetic-first-run', 'preview-candidate',
                'preview-self-host', 'preview-recipient', 'remote-recovery', 'remote-drain-restore',
                'remote-drain-update', 'node-free (ubuntu-26.04)', 'node-free (ubuntu-24.04-arm)',
                'node-free (macos-15)', 'preview-consumer (24.x)', 'preview-consumer (24.13.1)'}
    if group != 'sample':
        expected.update(('jest (1)', 'jest (2)', 'coverage'))
    if len(jobs) != len(expected) or {j['name'] for j in jobs} != expected:
        raise ValueError(f'incomparable workflow for {run_id}')
    head = run['head_sha']
    pulls = api(f'commits/{head}/pulls')
    if len(pulls) != 1:
        raise ValueError(f'ambiguous PR for {head}')
    statuses = [s for s in api(f'commits/{head}/statuses?per_page=100')
                if s['context'] == 'RWX: push.yaml (push)']
    if (len(statuses) != 2 or statuses[0]['state'] == 'pending'
            or statuses[1]['state'] != 'pending' or statuses[0]['target_url'] != statuses[1]['target_url']):
        raise ValueError(f'cannot match one RWX result for {head}')
    status = statuses[0]
    tested = next(j for j in jobs if j['name'] == 'test-ci')
    steps = [s for j in jobs for s in j['steps'] if s['conclusion'] == 'success']
    started = run['created_at']
    completed = run['updated_at']
    def duration(row):
        return seconds(row['started_at'], row['completed_at'])
    def step_time(command):
        return sum(duration(s) for s in steps if s['name'] == 'Run npm ' + command)
    active = [j for j in jobs if j['started_at'] and j['completed_at'] and j['conclusion'] != 'skipped']
    latest = api(f'actions/runs/{run_id}')
    return dict(group=group, pr=pulls[0]['number'], run=run_id, attempt=attempt,
                head=head, merge=checkout(tested['id'], head), job=tested['id'],
                actions=run['conclusion'], rwx=status['state'], jobs=len(jobs),
                reruns=latest['run_attempt'] - 1,
                rwx_s=seconds(statuses[1]['created_at'], status['created_at']),
                delay=seconds(started, min(j['started_at'] for j in active)),
                actions_s=seconds(started, completed),
                all_s=seconds(started, max(completed, status['created_at'])),
                job_s=sum(map(duration, active)), install_s=step_time('ci'),
                lint_s=step_time('run lint') if group != 'sample' else '',
                types_s=step_time('run typecheck') if group != 'sample' else '')


def report(rows):
    sample = [row for row in rows if row['group'] == 'sample']
    if len(sample) != 10 or len({r['pr'] for r in sample}) != 10 or any(
            int(r['jobs']) != 19 or int(r['attempt']) != 1 for r in sample):
        raise ValueError('expected ten distinct first attempts with the same 19-job layout')
    for field in ('delay', 'actions_s', 'all_s', 'job_s', 'install_s', 'rwx_s'):
        values = sorted(int(row[field]) for row in sample)
        print(field, 'median', statistics.median(values), 'p90', values[math.ceil(.9 * len(values)) - 1])
    print('Actions failures', sum(r['actions'] != 'success' for r in sample),
          'RWX failures', sum(r['rwx'] != 'success' for r in sample))
    print('cancelled-run job seconds', sum(int(r['job_s']) for r in rows if r['group'] == 'cancel'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--collect', action='store_true', help='read GitHub via gh, write CSV to stdout')
    if parser.parse_args().collect:
        items = [(key, run_id, 1) for key, ids in [('sample', SAMPLE), ('current', CURRENT),
                                                  ('cancel', CANCELLED)] for run_id in ids]
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            evidence = list(pool.map(collect, items))
        output = csv.DictWriter(sys.stdout, fieldnames=list(evidence[0]), lineterminator='\n')
        output.writeheader()
        output.writerows(evidence)
    else:
        with SOURCE.open() as stream:
            report(list(csv.DictReader(stream)))
