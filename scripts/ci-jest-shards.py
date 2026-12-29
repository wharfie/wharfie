"""Print the #305 timing table offline and fail if the guide does not quote it."""

import csv
import math
import statistics
from pathlib import Path

GUIDES = Path(__file__).resolve().parents[1] / 'docs/guides'
# Medians and p90s of #305's ten first-attempt successes (issue comment 8155180254).
TIMES = (('Creation → Actions result', 'actions_s', '35:59 / 43:12'),
         ('Creation → both results', 'all_s', '35:59 / 43:12'),
         ('Creation → first job start', 'delay', '0:03 / 0:04'),
         ('Sum of Actions job durations', 'job_s', '93:41 / 104:01'))


def clock(seconds):
    return f'{int(seconds // 60)}:{int(seconds % 60):02d}' + ('.5' if seconds % 1 else '')


def summary(rows):
    first = rows[:10]
    successes = [r for r in rows if r['actions'] == 'success']
    if (len(rows) != 11 or len(successes) != 10 or len({r['pr'] for r in rows}) != 11
            or [int(r['run']) for r in rows] != sorted({int(r['run']) for r in rows})
            or any(r[lane] not in ('success', 'failure') for r in rows for lane in ('actions', 'rwx'))
            or any(int(r['all_s']) < int(r['actions_s']) for r in rows)):
        raise ValueError('expected eleven ordered runs of distinct PRs, ten of them successes')

    def times(cohort, field):
        values = sorted(int(r[field]) for r in cohort)
        return f'{clock(statistics.median(values))} / {clock(values[math.ceil(.9 * len(values)) - 1])}'

    def failures(cohort, lane):
        return sum(r[lane] == 'failure' for r in cohort)

    def reruns(cohort):
        return sum(int(r['reruns']) for r in cohort)

    later = sum(int(r['all_s']) > int(r['actions_s']) for r in rows)
    return ['| Median / p90, min:s | #305 baseline | First ten | Ten successes |',
            '| --- | ---: | ---: | ---: |',
            *(f'| {name} | {old} | {times(first, field)} | {times(successes, field)} |'
              for name, field, old in TIMES),
            f"| Actions failures | 0 (selected) | {failures(first, 'actions')} | 0 (selected) |",
            f"| RWX failures | 2 | {failures(first, 'rwx')} | {failures(successes, 'rwx')} |",
            f'| Reruns | unknown | {reruns(first)} | {reruns(successes)} |',
            '',
            f'RWX finished after Actions in {later} of {len(rows)} runs.']


if __name__ == '__main__':
    with (GUIDES / 'ci-jest-shards.csv').open() as stream:
        evidence = list(csv.DictReader(stream))
    table = '\n'.join(summary(evidence))
    print(table)
    guide = (GUIDES / 'development-validation.md').read_text(encoding='utf-8')
    if table not in guide or any(f"#{r['pr']} {r['run']}" not in guide.replace('\n', ' ') for r in evidence):
        raise SystemExit('development-validation.md does not quote these figures and runs')
