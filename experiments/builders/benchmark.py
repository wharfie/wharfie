"""Measure local count-words checks. No provider, network fetch or checkout writes."""

import argparse
import concurrent.futures
import json
import math
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
import time


FIXTURE = Path(__file__).resolve().parents[2] / 'test/fixtures/apps/builder-count-words'
RECIPE = ['check', '--frozen', '--manifest-path', 'Cargo.toml', '--package',
          'count-words', '--bin', 'count-words', '--no-default-features',
          '--features', 'resident', '--profile', 'dev', '--message-format=json']


def build_env(root):
    # Keep tool/cache locations, not jobservers, compiler wrappers, flags,
    # profile overrides or a shared intermediate build directory.
    env = {key: os.environ[key] for key in ('HOME', 'PATH', 'TMPDIR', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN')
           if key in os.environ}
    home = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo')).resolve()
    for directory in [home, *(p / '.cargo' for p in (root, *root.parents))]:
        for name in ('config', 'config.toml'):
            if (directory / name).exists():
                raise RuntimeError(f'Uncontrolled Cargo configuration: {directory / name}')
    return dict(env, CARGO_HOME=str(home), CARGO_TARGET_DIR=str(root / 'target'))


def command(target, jobs):
    cmd = ['cargo', *RECIPE, '--target', target]
    if jobs:
        cmd += ['--jobs', str(jobs)]
    return cmd


def verify_selectors(root, target):
    # Vary exactly one selector on the unmodified fixture. A cache miss,
    # compile error or successful no-op must not pass a negative control.
    cmd = command(target, 1)
    feature = cmd.index('--features')
    missing = cmd[:feature] + cmd[feature + 2:]
    wrong = cmd.copy()
    wrong[feature + 1] = 'missing-resident'
    other = cmd.copy()
    other[cmd.index('--bin') + 1] = 'missing-bin'
    outside = cmd.copy()
    outside[cmd.index('--package') + 1] = 'not-count-words'
    for args, error in [
        (missing, 'target `count-words` in package `count-words` requires the features: `resident`'),
        (wrong, "the package 'count-words' does not contain this feature: missing-resident"),
        (other, 'no bin target named `missing-bin` in `count-words` package'),
        (outside, 'cannot specify features for packages outside of workspace'),
    ]:
        result = subprocess.run(args, cwd=root, env=build_env(root), capture_output=True, text=True)
        if result.returncode != 101 or f'error: {error}' not in result.stderr.splitlines():
            raise RuntimeError(f'Expected {error}, got {result.returncode}: {result.stderr[-2000:]}')


def read_events(lines, root, target, broken, start):
    diagnostic = None
    artifact = False
    finished = None
    for line in lines:
        event = json.loads(line)
        if finished is not None:
            raise RuntimeError('Unexpected output after build-finished')
        if event['reason'] == 'build-finished':
            finished = event['success']
            continue
        unit = event.get('target', {})
        binary = (unit.get('name') == 'count-words' and unit.get('kind') == ['bin']
                  and unit.get('src_path') == str(root / 'src/main.rs'))
        if event['reason'] == 'compiler-message':
            msg = event['message']
            if msg['level'] != 'error':
                continue
            if (not broken or not binary or diagnostic is not None
                    or (msg.get('code') or {}).get('code') != 'E0599'
                    or 'no method named `lun`' not in msg['message']):
                raise RuntimeError(f'Unexpected compiler error: {msg["message"]}')
            diagnostic = time.monotonic() - start
        elif event['reason'] == 'compiler-artifact' and binary:
            output = root / 'target' / target / 'debug'
            if (broken or artifact or event.get('features') != ['resident']
                    or event.get('fresh') is not False
                    or not any(output in Path(f).parents for f in event.get('filenames', []))):
                raise RuntimeError('Unexpected count-words artifact')
            artifact = True
    success = not broken
    if finished is not success or artifact != success or (diagnostic is not None) != broken:
        raise RuntimeError('Missing or inconsistent count-words check evidence')
    return diagnostic


def check(root, target, jobs, step, barrier=None):
    broken = step is not None and step % 2 == 0
    if step is not None:
        text = (FIXTURE / 'src/main.rs').read_text()
        if text.count('words.len()') != 1:
            raise RuntimeError('Expected exactly one words.len() edit site')
        if broken:
            text = text.replace('words.len()', 'words.lun()')
        (root / 'src/main.rs').write_text(text)
    cmd = command(target, jobs)
    env = build_env(root)
    if barrier is not None:
        barrier.wait(timeout=30)
    start = time.monotonic()
    with tempfile.TemporaryFile() as log, subprocess.Popen(
        cmd, cwd=root, env=env, stdout=subprocess.PIPE, stderr=log
    ) as child:
        try:
            diagnostic = read_events(child.stdout, root, target, broken, start)
        except RuntimeError as error:
            log.seek(0)
            raise RuntimeError(f'{error}: {log.read()[-2000:]}') from error
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        elapsed = time.monotonic() - start
        if child.returncode != (101 if broken else 0):
            log.seek(0)
            raise RuntimeError(f'Unexpected check result {child.returncode}: {log.read()[-2000:]}')
    phase = 'clean' if step is None else 'cold' if step == 0 else 'edit'
    return dict(worker=root.name, phase=phase,
                edit=step, broken=broken, diagnostic_s=diagnostic, elapsed_s=elapsed,
                cpu_s=usage.ru_utime + usage.ru_stime,
                max_rss_bytes=usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024))


def summary(rows):
    result = {}
    for key in ('diagnostic_s', 'elapsed_s', 'cpu_s', 'max_rss_bytes'):
        values = sorted(r[key] for r in rows if r[key] is not None)
        result[key] = {f'p{p}': values[math.ceil(len(values) * p / 100) - 1]
                       for p in (50, 90)} if values else None
    return result


def copy_fixture(temp, name):
    return shutil.copytree(FIXTURE, Path(temp).resolve() / name,
                           ignore=shutil.ignore_patterns('target'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pairs', type=int, default=5, help='warm broken/fixed pairs')
    parser.add_argument('--target', help='require this native target, never cross-check')
    parser.add_argument('--verify-only', action='store_true',
                        help='stop after selector controls and a clean single-job resident check')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        root = copy_fixture(temp, 'preflight')
        env = build_env(root)
        rust = subprocess.check_output(['rustc', '-vV'], cwd=root, env=env, text=True)
        target = next(line.split()[1] for line in rust.splitlines() if line.startswith('host:'))
        if args.target is not None and args.target != target:
            parser.error(f'expected {args.target}, found {target}')
        if args.pairs < 1 or 'release: 1.100.1\n' not in rust:
            parser.error('use Rust 1.100.1 and at least one edit pair')
        cc = subprocess.check_output(['cc', '--version'], cwd=root, env=env, text=True).splitlines()[0]
        verify_selectors(root, target)
        clean = check(root, target, 1, None)
    print(json.dumps(dict(recipe=RECIPE, target=target, system=platform.platform(), rust=rust,
                          cc=cc, preflight=dict(worktrees=1, jobs=1, **clean))), flush=True)
    if args.verify_only:
        return
    for count in (1, 2):
        for jobs in (None, 2):
            with tempfile.TemporaryDirectory() as temp, concurrent.futures.ThreadPoolExecutor(count) as pool:
                roots = [copy_fixture(temp, f'worktree-{i}') for i in range(count)]
                records = []
                for step in range(2 * args.pairs + 2):
                    barrier = threading.Barrier(count)
                    futures = [pool.submit(check, root, target, jobs, step, barrier) for root in roots]
                    for future in futures:
                        row = dict(worktrees=count, jobs=jobs, **future.result())
                        print(json.dumps(row), flush=True)
                        records.append(row)
                print(json.dumps(dict(worktrees=count, jobs=jobs, warm=summary(
                    [r for r in records if r['edit'] >= 2]))), flush=True)


if __name__ == '__main__':
    main()
