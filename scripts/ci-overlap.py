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
COHORTS = [(group, run_id) for group, ids in (('sample', SAMPLE), ('current', CURRENT),
                                              ('cancel', CANCELLED)) for run_id in ids]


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
        except subprocess.TimeoutExpired:
            if attempt == 2:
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
    merge = checkout(tested['id'], head)
    pushed = api(f'git/commits/{head}')
    checked = api(f'git/commits/{merge}')
    if (pushed['sha'] != head or checked['sha'] != merge
            or head not in [parent['sha'] for parent in checked['parents']]):
        raise ValueError(f'unrelated test merge for {head}')
    steps = [s for j in jobs for s in j['steps'] if s['conclusion'] == 'success']
    started = run['created_at']
    completed = run['updated_at']
    def duration(row):
        return seconds(row['started_at'], row['completed_at'])
    def step_time(command):
        return sum(duration(s) for s in steps if s['name'] == 'Run npm ' + command)
    # A job cancelled before it got a runner has timestamps but no steps.
    active = [j for j in jobs if j['steps'] and j['started_at'] and j['completed_at']
              and j['conclusion'] != 'skipped']
    latest = api(f'actions/runs/{run_id}')
    return dict(group=group, pr=pulls[0]['number'], run=run_id, attempt=attempt,
                head=head, merge=merge, job=tested['id'],
                head_tree=pushed['tree']['sha'], merge_tree=checked['tree']['sha'],
                actions=run['conclusion'], rwx=status['state'], jobs=len(jobs),
                reruns=latest['run_attempt'] - 1,
                rwx_s=seconds(statuses[1]['created_at'], status['created_at']),
                delay=seconds(started, min(j['started_at'] for j in active)),
                actions_s=seconds(started, completed),
                all_s=seconds(started, max(completed, status['created_at'])),
                job_s=sum(map(duration, active)),
                installs=sum(s['name'] == 'Run npm ci' for s in steps), install_s=step_time('ci'),
                recovery_s=sum(duration(s) for s in steps if s['name'] in (
                    'run replacement recovery regression lane', 'check process-death suites for open handles')),
                lint_s=step_time('run lint') if group != 'sample' else '',
                types_s=step_time('run typecheck') if group != 'sample' else '')


def check(rows):
    """Refuse rows that mix runs, attempts, revisions, layouts or unfinished results."""
    if [(r['group'], int(r['run'])) for r in rows] != COHORTS:
        raise ValueError('expected exactly the listed runs in their own groups')
    for r in rows:
        actions = ('cancelled',) if r['group'] == 'cancel' else ('success', 'failure')
        if (int(r['attempt']) != 1 or int(r['jobs']) != (19 if r['group'] == 'sample' else 22)
                or r['actions'] not in actions or r['rwx'] not in ('success', 'failure', 'error')
                or not all(re.fullmatch('[a-f0-9]{40}', r[key])
                           for key in ('head', 'merge', 'head_tree', 'merge_tree'))
                or r['head'] == r['merge'] or int(r['all_s']) < int(r['actions_s'])):
            raise ValueError(f"incomparable evidence for run {r['run']}")
    if (len({r['head'] for r in rows}) != len(rows)
            or len({r['pr'] for r in rows if r['group'] == 'sample'}) != len(SAMPLE)):
        raise ValueError('expected distinct heads and ten distinct sample PRs')


def report(rows):
    check(rows)
    sample = [row for row in rows if row['group'] == 'sample']
    print('same tree', sum(row['head_tree'] == row['merge_tree'] for row in sample), 'of', len(sample))
    for field in ('delay', 'actions_s', 'all_s', 'job_s', 'installs', 'install_s', 'recovery_s', 'rwx_s'):
        values = sorted(int(row[field]) for row in sample)
        print(field, 'median', statistics.median(values), 'p90', values[math.ceil(.9 * len(values)) - 1])
    print('Actions failures', sum(r['actions'] != 'success' for r in sample),
          'RWX failures', sum(r['rwx'] != 'success' for r in sample),
          'reruns', sum(int(r['reruns']) for r in sample))
    for r in rows:
        if r['group'] == 'current':
            print(f"current #{r['pr']} all_s", r['all_s'], 'job_s', r['job_s'],
                  'lint+types', int(r['lint_s']) + int(r['types_s']))
    cancelled = [r for r in rows if r['group'] == 'cancel']
    print('cancelled-run job seconds already spent', sum(int(r['job_s']) for r in cancelled))
    print('RWX seconds after Actions ended', *(int(r['all_s']) - int(r['actions_s']) for r in cancelled))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--collect', action='store_true', help='read GitHub via gh, write CSV to stdout')
    if parser.parse_args().collect:
        items = [(group, run_id, 1) for group, run_id in COHORTS]
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            evidence = list(pool.map(collect, items))
        check(evidence)
        output = csv.DictWriter(sys.stdout, fieldnames=list(evidence[0]), lineterminator='\n')
        output.writeheader()
        output.writerows(evidence)
    else:
        with SOURCE.open() as stream:
            report(list(csv.DictReader(stream)))
