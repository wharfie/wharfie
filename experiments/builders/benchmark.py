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


def check(root, target, jobs, step, barrier):
    broken = step % 2 == 0
    source = root / 'src/main.rs'
    text = (FIXTURE / 'src/main.rs').read_text()
    if broken:
        text = text.replace('words.len()', 'words.lun()')
    source.write_text(text)
    cmd = ['cargo', *RECIPE, '--target', target]
    if jobs:
        cmd += ['--jobs', str(jobs)]
    barrier.wait(timeout=30)
    start = time.monotonic()
    diagnostic = None
    artifact = False
    with tempfile.TemporaryFile() as log, subprocess.Popen(
        cmd, cwd=root, env={**os.environ, 'CARGO_TARGET_DIR': str(root / 'target')},
        stdout=subprocess.PIPE, stderr=log
    ) as child:
        for line in child.stdout:
            event = json.loads(line)
            if event.get('target', {}).get('name') != 'count-words':
                continue
            if event['reason'] == 'compiler-message':
                msg = event['message']
                if (msg.get('code') or {}).get('code') == 'E0599' and 'lun' in msg['message']:
                    if diagnostic is None:
                        diagnostic = time.monotonic() - start
            elif event['reason'] == 'compiler-artifact' and event['target']['kind'] == ['bin']:
                artifact = True
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        elapsed = time.monotonic() - start
        expected = (child.returncode == 101 and diagnostic is not None if broken
                    else child.returncode == 0 and artifact)
        if not expected:
            log.seek(0)
            raise RuntimeError(f'Unexpected check result {child.returncode}: {log.read()[-2000:]}')
    return dict(worker=root.name, phase='cold' if step == 0 else 'edit',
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pairs', type=int, default=5, help='warm broken/fixed pairs')
    parser.add_argument('--target', help='require this native target, never cross-check')
    args = parser.parse_args()
    rust = subprocess.check_output(['rustc', '-vV'], text=True)
    target = next(line.split()[1] for line in rust.splitlines() if line.startswith('host:'))
    if args.target and args.target != target:
        parser.error(f'expected {args.target}, found {target}')
    if args.pairs < 1 or 'release: 1.100.1\n' not in rust:
        parser.error('use Rust 1.100.1 and at least one edit pair')
    print(json.dumps(dict(recipe=RECIPE, target=target, system=platform.platform(), rust=rust,
                          cc=subprocess.check_output(['cc', '--version'], text=True).splitlines()[0])))
    for count in (1, 2):
        for jobs in (None, 2):
            with tempfile.TemporaryDirectory() as temp, concurrent.futures.ThreadPoolExecutor(count) as pool:
                roots = [shutil.copytree(FIXTURE, Path(temp) / f'worktree-{i}',
                                         ignore=shutil.ignore_patterns('target')) for i in range(count)]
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
