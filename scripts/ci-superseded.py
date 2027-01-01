"""Measure superseded RWX runs for docs/guides/ci-overlap.md. Reads only, never cancels."""

import argparse
import csv
import datetime
import importlib.util
import re
import statistics
import subprocess
import sys
import urllib.parse
from pathlib import Path

SPEC = importlib.util.spec_from_file_location('ci_overlap', Path(__file__).with_name('ci-overlap.py'))
overlap = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(overlap)

FIELDS = ['pr', 'branch', 'old_run', 'old_head', 'old_created', 'new_run', 'new_head', 'new_created',
          'old_rwx', 'old_start', 'old_end', 'new_rwx', 'new_start']
COUNT = 20
MIN_PERCENT, MIN_MEDIAN = 20, 180
CONTEXT = 'RWX: push.yaml (push)'
RWX_URL = r'https://cloud\.rwx\.com/wharfie/runs/([0-9a-f]{32})'
TIME = '%Y-%m-%dT%H:%M:%SZ'
# Keyed by the last word of a field name. Everything else is a time.
SHAPES = {'pr': '[1-9][0-9]*', 'run': '[1-9][0-9]*', 'head': '[0-9a-f]{40}', 'rwx': '[0-9a-f]{32}',
          'branch': r'(?!refs/|gh-readonly-queue/|master$)[^\s:~^?*\[\\]+'}


def valid(field, value):
    kind = field.split('_')[-1]
    if kind in SHAPES:
        return bool(re.fullmatch(SHAPES[kind], value))
    try:
        return datetime.datetime.strptime(value, TIME).strftime(TIME) == value
    except ValueError:
        return False


def load(path):
    with open(path, encoding='utf-8', newline='') as stream:
        lines = list(csv.reader(stream, strict=True))
    if not lines or lines[0] != FIELDS:
        raise ValueError('expected the header ' + ','.join(FIELDS))
    if any(len(line) != len(FIELDS) for line in lines):
        raise ValueError('blank line, missing cell or extra cell')
    return [dict(zip(FIELDS, line)) for line in lines[1:]]


def check(rows):
    """Refuse a sample that is partial, or that skips, repeats or contradicts a transition."""
    if len(rows) != COUNT:
        raise ValueError(f'expected exactly {COUNT} transitions, got {len(rows)}')
    owners, next_old = {}, {}
    for number, row in enumerate(rows, 1):
        for field, value in row.items():
            if not valid(field, value):
                raise ValueError(f'row {number}: invalid {field} {value!r}')
        # Validated UTC strings of one fixed width sort in time order.
        if row['old_created'] >= row['new_created'] or row['old_start'] > row['old_end']:
            raise ValueError(f'row {number}: impossible order of events')
        if number > 1 and row['new_created'] > rows[number - 2]['new_created']:
            raise ValueError(f'row {number}: expected the newest first by new_created')
        old, new = ({'pr': row['pr'], 'branch': row['branch'],
                     **{key: row[f'{side}_{key}'] for key in ('run', 'head', 'created', 'rwx', 'start')}}
                    for side in ('old', 'new'))
        for head in (old, new):
            for key in ('run', 'head', 'rwx'):
                if owners.setdefault((key, head[key]), head) != head:
                    raise ValueError(f'row {number}: {key} {head[key]} also identifies another head')
        # Going back in time, a PR's next row must end at the head this one started from.
        if next_old.get(row['pr'], new) != new:
            raise ValueError(f"row {number}: #{row['pr']} skips or repeats a transition")
        next_old[row['pr']] = old


def report(rows):
    check(rows)
    left = [overlap.seconds(row['new_start'], row['old_end']) for row in rows
            if row['old_start'] <= row['new_start'] < row['old_end']]
    # Statuses can arrive out of order. Count such a row as not overlapping, but show it.
    late = sum(row['old_start'] > row['new_start'] for row in rows)
    median = statistics.median(left) if left else None
    go = 100 * len(left) >= MIN_PERCENT * len(rows) and median >= MIN_MEDIAN
    print(f"transitions {len(rows)} from {rows[-1]['new_created']} to {rows[0]['new_created']}")
    print(f'overlapping {len(left)} of {len(rows)} ({100 * len(left) // len(rows)}%)')
    print(f'not overlapping: {len(rows) - len(left) - late} already finished,'
          f' {late} pending only after the successor')
    print('median remaining_s', median, '(overlapping only)')
    print('sum remaining_s', sum(left), '(elapsed, never cost)')
    print('largest gap_s between new_created and new_start',
          max(abs(overlap.seconds(row['new_created'], row['new_start'])) for row in rows))
    print('decision', 'go' if go else 'hold',
          f'(go needs >= {MIN_PERCENT}% overlapping and median >= {MIN_MEDIAN} s)')
    print('This cancels nothing. Before any cancellation, positively prove the PR identity'
          ' and its current head SHA; if either is unknown, leave the run alone.')


def listing(path, key=None):
    """Read every page. A short list would hide transitions, so refuse one."""
    rows = []
    for page in range(1, 11):
        batch = overlap.api(f'{path}&page={page}')
        found = batch[key] if key else batch
        rows += found
        if len(found) < 100:
            if key and len(rows) != batch['total_count']:
                raise ValueError(f'incomplete listing of {path}')
            return rows
    raise ValueError(f'GitHub lists at most 1,000 results; narrow {path}')


def pull_at(run, pulls):
    """Commit-to-PR lookups can name a later aggregate PR, so use the branch and open period."""
    found = [p for p in pulls if p['head']['ref'] == run['head_branch']
             and p['created_at'] <= run['created_at'] <= (p['closed_at'] or run['created_at'])]
    if len(found) != 1 or found[0]['base']['ref'] != 'master':
        raise ValueError(f"cannot match one PR to master for run {run['id']}")
    return found[0]


def rwx_run(head):
    """Return the head's only RWX run ID, its pending time and its terminal time if it has one."""
    statuses = [s for s in listing(f'commits/{head}/statuses?per_page=100') if s['context'] == CONTEXT]
    links = {s['target_url'] or '' for s in statuses}
    match = re.fullmatch(RWX_URL, links.pop()) if len(links) == 1 else None
    started = [s['created_at'] for s in statuses if s['state'] == 'pending']
    ended = [s['created_at'] for s in statuses if s['state'] != 'pending']
    if not match or len(started) != 1 or len(ended) > 1:
        raise ValueError(f'cannot match one RWX run for {head}')
    return match[1], started[0], ended[0] if ended else ''


def collect(since, until):
    """Return the latest transitions whose successor was created in a finished window."""
    now = datetime.datetime.now(datetime.timezone.utc).strftime(TIME)
    if not (valid('created', since) and valid('created', until) and since < until < now):
        raise ValueError('expected a finished window in UTC, as YYYY-MM-DDTHH:MM:SSZ')
    runs = listing('actions/workflows/ci.yml/runs?event=pull_request'
                   f'&created={since}..{until}&per_page=100', 'workflow_runs')
    pulls, opened, chains = {}, {}, {}
    for run in sorted(runs, key=lambda item: (item['created_at'], item['id'])):
        if run['event'] != 'pull_request' or not since <= run['created_at'] <= until:
            raise ValueError(f"unexpected run {run['id']}")
        # Forks are out of scope. A deleted fork has no repository.
        if (run['head_repository'] or {}).get('full_name') != 'wharfie/wharfie':
            continue
        branch = run['head_branch']
        if branch not in pulls:
            pulls[branch] = listing(
                f"pulls?state=all&head=wharfie:{urllib.parse.quote(branch, safe='')}&per_page=100")
        pull = pull_at(run, pulls[branch])
        opened[pull['number']] = pull['created_at']
        chain = chains.setdefault(pull['number'], [])
        # Reopening a PR runs the same head again. Keep the first run; it is not a transition.
        if not chain or chain[-1]['head_sha'] != run['head_sha']:
            chain.append(run)
    pairs = sorted(((new['created_at'], new['id'], number, old, new) for number, chain in chains.items()
                    for old, new in zip(chain, chain[1:])), reverse=True)[:COUNT]
    for number, chain in chains.items():
        if pairs and opened[number] < since and chain[0]['created_at'] >= pairs[-1][0]:
            raise ValueError(f'#{number} may have a predecessor outside the window; use an earlier --since')
    results = {head: rwx_run(head) for head in {run['head_sha'] for pair in pairs for run in pair[3:]}}
    rows = []
    for _, _, number, old, new in pairs:
        row = {'pr': str(number), 'branch': new['head_branch']}
        for side, run in (('old', old), ('new', new)):
            row.update({f'{side}_run': str(run['id']), f'{side}_head': run['head_sha'],
                        f'{side}_created': run['created_at']})
            row.update(zip((f'{side}_rwx', f'{side}_start', f'{side}_end'), results[run['head_sha']]))
        rows.append({field: row[field] for field in FIELDS})
    check(rows)
    return rows


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--input', metavar='PATH', help='report on a saved CSV, offline')
    mode.add_argument('--collect', action='store_true', help='read GitHub via gh, write CSV to stdout')
    parser.add_argument('--since', metavar='UTC', help='start of the --collect window')
    parser.add_argument('--until', metavar='UTC', help='end of the --collect window, already past')
    args = parser.parse_args(argv)
    if any((value is not None) != args.collect for value in (args.since, args.until)):
        parser.error('--collect needs both --since and --until; --input takes neither')
    try:
        if args.collect:
            output = csv.DictWriter(sys.stdout, fieldnames=FIELDS, lineterminator='\n')
            rows = collect(args.since, args.until)
            output.writeheader()
            output.writerows(rows)
        else:
            report(load(args.input))
    except (ValueError, csv.Error, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(f'refused: {exc}') from exc


if __name__ == '__main__':
    main()
