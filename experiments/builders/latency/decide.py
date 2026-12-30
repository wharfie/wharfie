"""Decide from recorded trials whether a warm builder lease needs an experiment.

Reads local files only. It never runs a trial, estimates a missing number or
approves spend. See README.md for the trial format."""

import argparse
from fractions import Fraction
import hashlib
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import benchmark as bench  # noqa: E402
from worker import CHECK, DISPATCH  # noqa: E402


# The gate in ../README.md. Compare exact values, never rounded ones.
DIAGNOSTIC_P90_S = 5
ELAPSED_P90_S = 10
MICROS_PER_USEFUL_EDIT = 50_000
LAPTOP_CPU_FACTOR = 5  # At least 80% less is at most one fifth.
MIN_WARM_PAIRS = 5
WORKERS = ('worktree-0', 'worktree-1')
WASTE = ('idle', 'cancelled', 'failed_launches')
OTHER = ('storage', 'network', 'logs')
TARGET = 'x86_64-unknown-linux-gnu'


def need(ok, message):
    if not ok:
        raise ValueError(message)


def number(value, message, integer=False):
    need(type(value) in ((int,) if integer else (int, float)) and 0 <= value < 2**63, message)
    return value


def unique(pairs):
    obj = dict(pairs)
    need(len(obj) == len(pairs), 'duplicate JSON field')
    return obj


def read(path):
    def constant(name):
        raise ValueError(f'{path}: {name} is not a measurement')
    data = Path(path).read_bytes()
    try:
        rows = [json.loads(line, parse_constant=constant, object_pairs_hook=unique)
                for line in data.splitlines()]
    except json.JSONDecodeError as error:
        raise ValueError(f'{path}: invalid JSON: {error}') from error
    need(rows and all(isinstance(row, dict) for row in rows), f'{path}: expected JSON objects')
    return rows, hashlib.sha256(data).hexdigest()


def check_edits(rows, name):
    """Require the benchmark's complete two-worktree sequence. Return warm rows."""
    last = max((r.get('edit') for r in rows if type(r.get('edit')) is int), default=-1)
    need(last % 2 == 1 and last >= 2 * MIN_WARM_PAIRS + 1,
         f'{name}: need {MIN_WARM_PAIRS} complete warm pairs')
    # A corrupt edit number must not determine the size of an allocation.
    need(len(rows) == len(WORKERS) * (last + 1), f'{name}: missing, repeated or extra edits')
    expected = [(worker, edit) for worker in WORKERS for edit in range(last + 1)]
    need(all(type(r.get('edit')) is int and isinstance(r.get('worker'), str) for r in rows)
         and sorted((r['worker'], r['edit']) for r in rows) == expected,
         f'{name}: missing, repeated or extra edits')
    for r in rows:
        where = f"{name}: {r['worker']} edit {r['edit']}"
        need(r.get('worktrees') == 2 and 'jobs' in r
             and (r['jobs'] is None or (type(r['jobs']) is int and r['jobs'] == 2))
             and r['jobs'] == rows[0]['jobs'], f'{where}: mixed setup')
        need(r.get('phase') == ('cold' if r['edit'] == 0 else 'edit')
             and r.get('broken') is (r['edit'] % 2 == 0), f'{where}: wrong phase or edit')
        elapsed = number(r.get('elapsed_s'), f'{where}: missing elapsed_s')
        cpu = number(r.get('cpu_s'), f'{where}: missing cpu_s')
        rss = number(r.get('max_rss_bytes'), f'{where}: missing max_rss_bytes', integer=True)
        need(elapsed > 0 and cpu > 0 and rss > 0, f'{where}: zero is not a measurement')
        if r['broken']:
            diagnostic = number(r.get('diagnostic_s'), f'{where}: missing diagnostic_s')
            need(0 < diagnostic <= elapsed, f'{where}: diagnostic after completion')
        else:
            need('diagnostic_s' in r and r['diagnostic_s'] is None, f'{where}: diagnostic on the fix')
    return [r for r in rows if r['edit'] >= 2]


def mean_cpu(rows):
    # Compare the recorded decimal means before rounding for the JSON report.
    return sum(Fraction(str(r['cpu_s'])) for r in rows) / len(rows)


def load_baseline(path):
    rows, digest = read(path)
    header = rows[0]
    preflight = header.get('preflight')
    need(header.get('recipe') == bench.RECIPE and isinstance(preflight, dict)
         and preflight.get('phase') == 'clean' and preflight.get('broken') is False,
         f'{path}: not a benchmark run')
    rust = str(header.get('rust')).splitlines()
    need(isinstance(header.get('system'), str) and header['system']
         and 'release: 1.100.1' in rust and f"host: {header.get('target')}" in rust,
         f'{path}: missing system or wrong baseline toolchain')
    # A longer run interrupted after a complete pair can look like a shorter run.
    # benchmark.py ends the limited scenario (and the file) with its summary.
    limited = [r for r in rows[1:] if r.get('worktrees') == 2 and r.get('jobs') == 2]
    need(limited and limited[-1] is rows[-1] and 'warm' in limited[-1],
         f'{path}: missing final limited-local summary')
    warm = check_edits(limited[:-1], path)
    measured = bench.summary(warm)
    need(limited[-1]['warm'] == measured, f'{path}: limited-local summary differs from samples')
    return dict(sha256=digest, system=header['system'], cpu_s=mean_cpu(warm), warm=measured)


def fixture():
    """Content hashes for each side of the edit, and the expected diagnostic."""
    files = {name: (bench.FIXTURE / name).read_bytes()
             for name in ('Cargo.toml', 'Cargo.lock', 'src/app.json', 'src/main.rs')}
    fixed = files['src/main.rs']
    need(fixed.count(b'words.len()') == 1, 'expected exactly one words.len() edit site')
    broken = fixed.replace(b'words.len()', b'words.lun()')
    line = broken[:broken.index(b'words.lun()')].count(b'\n') + 1
    hashes = {}
    for key, main in ((True, broken), (False, fixed)):
        hashes[key] = {name: hashlib.sha256(data).hexdigest()
                       for name, data in dict(files, **{'src/main.rs': main}).items()}
    return hashes, dict(code='E0599', path='src/main.rs', line=line)


def load_trial(path, baseline):
    rows, digest = read(path)
    header, *edits, total = rows if len(rows) > 2 else [{}, {}]
    need(header.get('kind') == 'wharfie.builder.latency-trial'
         and type(header.get('schemaVersion')) is int and header['schemaVersion'] == 1,
         f'{path}: not a latency trial')
    need(header.get('evidence') == 'measured', f'{path}: not measured, cannot support a decision')
    mode, seed = header.get('mode'), header.get('seed')
    need(mode in ('cold', 'seeded'), f'{path}: compare cold and seeded checks before a warm lease')
    need('seed' in header and (seed is None if mode == 'cold' else hex_digest(seed)),
         f'{path}: seed does not match mode')
    need(header.get('baseline') == baseline['sha256'] and header.get('system') == baseline['system'],
         f'{path}: different baseline or laptop')
    rust = str(header.get('rust')).splitlines()
    need('release: 1.100.1' in rust and f'host: {TARGET}' in rust
         and header.get('gcc') == '13.3.0' and header.get('glibc') == '2.39', f'{path}: wrong worker toolchain')
    warm = check_edits(edits, path)

    expected, diagnostic = fixture()
    sizes = {name: (bench.FIXTURE / name).stat().st_size for name in expected[False]}
    source_bytes = sum(sizes.values())  # len -> lun does not change the length.
    plans = []
    for r in edits:
        where = f"{path}: {r['worker']} edit {r['edit']}"
        try:
            plan = json.loads(r['request'], object_pairs_hook=unique)
            need(set(plan) - {'seed'} == {'recipe', 'policy', 'placement', 'profile', 'manifest', 'expires'}
                 and type(plan['expires']) is int and plan['expires'] > 0, 'invalid request')
            has_seed = 'seed' in plan
            request_seed = plan.pop('seed', None)
            plan.pop('expires')  # Different deadlines are expected across submissions.
            manifest = plan.pop('manifest')
            files = {name: entry['sha256'] for name, entry in manifest['files'].items()}
            profile = plan['profile']
            image, destination = profile['image'], profile['destination']
        except (KeyError, TypeError, AttributeError, ValueError) as error:
            raise ValueError(f'{where}: missing or invalid request') from error
        need(plan['recipe'] == CHECK, f'{where}: wrong recipe')
        need(has_seed == (mode == 'seeded') and request_seed == seed, f'{where}: recorded seed differs from trial')
        serverless = plan['placement'] == 'serverless'
        need(isinstance(plan['placement'], str) and (serverless or re.fullmatch(
             'host-[a-z0-9][a-z0-9-]{0,79}', plan['placement'])), f'{where}: unknown placement')
        need(plan['policy'] == DISPATCH, f'{where}: recorded but never executed under the dispatch policy')
        need(hex_digest(image) and len(set(image)) > 1 and not str(destination).startswith('111111111111/'),
             f'{where}: example profile')
        pattern = (r'[0-9]{12}/[a-z]{2}-(?:[a-z]+-)+[0-9]+' if serverless
                   else r'SHA256:(?:[0-9a-fA-F]{64}|[a-zA-Z0-9+/]{43})')
        need(isinstance(destination, str) and re.fullmatch(pattern, destination)
             and profile.get('target') == TARGET, f'{where}: wrong destination or target')
        # Compare complete client profiles, including the limits and rate.
        need(set(profile) == {'destination', 'image', 'target', 'max_seconds', 'max_bytes', 'micros_per_second'}
             and all(type(profile.get(k)) is int for k in ('max_seconds', 'max_bytes', 'micros_per_second'))
             and 0 < profile['max_seconds'] <= 900 and 0 <= profile['micros_per_second'] < 2**32
             and source_bytes <= profile['max_bytes'] <= 16 * 1024 * 1024, f'{where}: invalid profile limits or rate')
        excluded = manifest.get('excluded')
        need(set(manifest) == {'bytes', 'files', 'excluded'}
             and isinstance(excluded, list) and len(excluded) == 1 and hex_digest(excluded[0])
             and files == expected[r['broken']] and list(files) == sorted(files)
             and type(manifest['bytes']) is int and manifest['bytes'] == source_bytes
             and all(set(entry) == {'size', 'mode', 'sha256'}
                     and type(entry['size']) is int and entry['size'] == sizes[name]
                     and type(entry['mode']) is int and 0 <= entry['mode'] <= 0o777
                     for name, entry in manifest['files'].items()),
             f'{where}: request is not this edit')
        need(r.get('digest') == hashlib.sha256(r['request'].encode()).hexdigest(),
             f'{where}: result for another request')
        need(type(r.get('exit_code')) is int and r['exit_code'] == (101 if r['broken'] else 0)
             and r.get('diagnostic', '') == (diagnostic if r['broken'] else None),
             f'{where}: outcome differs from a clean check')
        # A seed holding the fixed outputs passes the fix without compiling it.
        need('fresh' in r and r['fresh'] is (None if r['broken'] else False),
             f'{where}: the fix must rebuild count-words')
        need(isinstance(r.get('submission'), str) and re.fullmatch('[A-Za-z0-9][A-Za-z0-9-]{0,79}', r['submission']),
             f'{where}: missing or invalid submission')
        need(number(r.get('transfer_bytes'), f'{where}: missing transfer_bytes', integer=True) > 0,
             f'{where}: zero transfer_bytes')
        number(r.get('compute_micros'), f'{where}: missing compute_micros', integer=True)
        plans.append(plan)
    need(all(plan == plans[0] for plan in plans), f'{path}: mixed placements or profiles')

    pairs = len(warm) // (2 * len(WORKERS))
    capture = header.get('capture')
    if plans[0]['placement'].startswith('host-'):
        # SSH measurements come from measure.py bind, including both evidence references.
        need(hex_digest(header.get('raw')) and hex_digest(header.get('billing'))
             and isinstance(capture, dict) and hex_digest(capture.get('client_sha256'))
             and isinstance(capture.get('python'), str) and capture['python'].strip()
             and type(capture.get('wait_s')) is int and 60 <= capture['wait_s'] <= 1800
             and type(capture.get('poll_s')) in (int, float) and 0.1 <= capture['poll_s'] <= 30
             and type(capture.get('pairs')) is int and capture['pairs'] == pairs <= 50,
             f'{path}: missing or inconsistent SSH capture')

    charges = {}
    for group, names in (('waste_micros', WASTE), ('other_micros', OTHER)):
        values = total.get(group)
        need(isinstance(values, dict) and sorted(values) == sorted(names),
             f'{path}: {group} needs {", ".join(names)}; write 0 only if observed')
        charges[group] = {name: number(values[name], f'{path}: invalid {name}', integer=True) for name in names}
    compute = sum(r['compute_micros'] for r in edits) + sum(charges['waste_micros'].values())
    need(compute > 0, f'{path}: no compute charge recorded')

    measured = bench.summary(warm)
    cpu = mean_cpu(warm)
    missed = [name for name, bad in (
        ('diagnostic_p90', measured['diagnostic_s']['p90'] > DIAGNOSTIC_P90_S),
        ('elapsed_p90', measured['elapsed_s']['p90'] > ELAPSED_P90_S),
        ('compute_spend', compute > MICROS_PER_USEFUL_EDIT * len(edits)),
        ('laptop_cpu', cpu * LAPTOP_CPU_FACTOR > baseline['cpu_s'])) if bad]
    return dict(mode=mode, plan=plans[0], jobs=edits[0]['jobs'], capture=capture, pairs=pairs,
                submissions=[r['submission'] for r in edits],
                report=dict(sha256=digest, missed=missed, warm=measured,
                            laptop_cpu_reduction=float(1 - cpu / baseline['cpu_s']),
                            usd_per_useful_edit=compute / len(edits) / 1e6, useful_edits=len(edits),
                            transfer_bytes=sum(r['transfer_bytes'] for r in edits), **charges))


def hex_digest(value):
    return isinstance(value, str) and len(value) == 64 and all(c in '0123456789abcdef' for c in value)


def decide(baseline_path, trial_paths):
    baseline = load_baseline(baseline_path)
    placements = {}
    submissions = set()
    for path in trial_paths:
        trial = load_trial(path, baseline)
        modes = placements.setdefault(trial['plan']['placement'], {})
        need(trial['mode'] not in modes, f'{path}: second {trial["mode"]} trial for one placement')
        need(all(other[key] == trial[key] for other in modes.values() for key in ('plan', 'jobs', 'capture', 'pairs')),
              f'{path}: cold and seeded trials used different setups')
        need(submissions.isdisjoint(trial['submissions'])
             and len(set(trial['submissions'])) == len(trial['submissions']), f'{path}: reused submission')
        submissions.update(trial['submissions'])
        modes[trial['mode']] = trial
    placements.setdefault('serverless', {})
    if not any(name.startswith('host-') for name in placements):
        placements['host'] = {}
    result = {}
    for name, modes in sorted(placements.items()):
        reports = {mode: modes[mode]['report'] for mode in sorted(modes)}
        missing = [mode for mode in ('cold', 'seeded') if mode not in modes]
        # A lease changes worker latency and spend. It cannot reduce what the
        # laptop client costs, so report that miss without letting it buy one.
        enough = [mode for mode, r in reports.items() if not set(r['missed']) - {'laptop_cpu'}]
        result[name] = dict(
            decision='absent-data' if missing else 'defer' if enough else 'need-experiment',
            missing=missing, meets_all_targets=[mode for mode, r in reports.items() if not r['missed']],
            trials=reports)
    return dict(baseline=dict(baseline, cpu_s=float(baseline['cpu_s'])), placements=result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('trials', nargs='*', help='one JSONL file per placement and mode')
    parser.add_argument('--baseline', required=True, help='benchmark.py output from the same laptop')
    args = parser.parse_args()
    try:
        result = decide(args.baseline, args.trials)
    except (OSError, ValueError) as error:
        print(f'No decision: {error}', file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 3 if any(p['decision'] == 'absent-data' for p in result['placements'].values()) else 0


if __name__ == '__main__':
    sys.exit(main())
