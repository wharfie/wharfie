"""Hosted Linux only: use the native recording client and a disposable local image."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

from worker import FIXTURE, Ledger, MIB, TARGET, consume, reconcile, require, run, submit


def cancel_proof(root, client, app, state, profile, ledger):
    """Hold a real descendant through cancellation; observe admission before and after removal."""
    key = 'stop'
    command = [client, 'check', '--host', 'fixture', '--submission', key, '--json']
    receipt = json.loads(subprocess.check_output(command, cwd=app, env={'HOME': str(root)}))
    inputs = (state / 'job-stop', receipt, profile, 'host-fixture')
    record = submit(ledger, *inputs)
    container = 'wf-' + record['attempt']
    other = dict(receipt, submission='other')

    def watch(process, evidence, stopping, seconds):
        # This line is emitted only after the child is running inside the sandbox.
        require(process.stdout.readline(32) == b'ready\n', 'missing running child')
        subprocess.check_call([client, 'cancel', '--submission', key], cwd=app,
                              env={'HOME': str(root)}, stdout=subprocess.DEVNULL)
        require(stopping(), 'missed cancellation')
        top = subprocess.check_output(['docker', 'top', container, '-eo', 'comm'], text=True)
        require('sleep' in top.splitlines(), 'descendant did not survive until cancellation')
        try:
            ledger.reserve(other, record['deadline'])
        except ValueError as error:
            require(str(error) == 'placement unavailable', 'unexpected refusal')
        else:
            raise AssertionError('slot released with a live descendant')
        return consume(process, evidence, stopping, seconds)

    # A harmless sentinel, with exactly the same engine options and stop path as Cargo.
    sentinel = '''set -eu
test ! -e /var/run/docker.sock
test ! -e /source/../jobs.sqlite
test -z "${AWS_ACCESS_KEY_ID:-}${SSH_AUTH_SOCK:-}${GITHUB_TOKEN:-}"
test ! -w /source/src/main.rs
sleep 60 &
echo ready
wait
'''
    with patch('worker.PREPARE', sentinel), patch('worker.consume', side_effect=watch):
        stopped = run(ledger, *inputs, record['attempt'], print)
    require(stopped['state'] == 'cancelled' and stopped['releases'] == 1, 'missing stop proof')
    require(ledger.reserve(other, record['deadline'])['state'] == 'queued', 'slot not returned')
    ledger.cancel('other', ledger.inspect('other')['attempt'])


def prove(root, client, image):
    app = root / 'app'
    shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
    state = root / '.wharfie-builder'
    state.mkdir(mode=0o700)
    profile = dict(destination='SHA256:' + 'b' * 64, image=image, target=TARGET,
                   max_seconds=600, max_bytes=MIB, micros_per_second=0)
    (state / 'host-fixture.json').write_text(json.dumps(profile))
    ledger = Ledger(root / 'jobs.sqlite', 1)
    main = app / 'src/main.rs'
    original = main.read_text()
    require(original.count('input.words.len()') == 1, 'unexpected fixture')
    for key, edit, expected in [
        ('broken', original.replace('words.len()', 'words.lun()'), 'compile-error'),
        ('fixed', original, 'success'),
    ]:
        main.write_text(edit)
        receipt = json.loads(subprocess.check_output(
            [client, 'check', '--host', 'fixture', '--submission', key, '--json'],
            cwd=app, env={'HOME': str(root)}))
        job = state / ('job-' + key)
        submission = (job, receipt, profile, 'host-fixture')
        # Lose the first acceptance reply. A new client joins by name.
        submit(ledger, *submission)
        ledger.db.close()
        ledger = Ledger(root / 'jobs.sqlite', 1)
        row = reconcile(ledger, key, receipt['digest'])
        diagnostics = []
        with patch('worker.subprocess.Popen', wraps=subprocess.Popen) as launch:
            args = (*submission, row['attempt'], diagnostics.append)
            result = run(ledger, *args)
            require(result['outcome'] == expected, f'{key}: {result}')
            require(run(ledger, *args) == result, 'lost completion was not replayed')
            starts = [args for args, _ in launch.call_args_list if args[0][:2] == ['docker', 'start']]
            require(len(starts) == result['releases'] == 1, 'incorrect start or release count')
        if key == 'broken':
            line = next(i for i, text in enumerate(edit.splitlines(), 1) if 'words.lun()' in text)
            require(any(item['path'] == 'src/main.rs' and item['line'] == line
                        and item['code'] == 'E0599' and item['digest'] == receipt['digest']
                        for item in diagnostics), 'diagnostic did not map to the broken edit')
        print(json.dumps(result))
    cancel_proof(root, client, app, state, profile, ledger)
    ledger.db.close()


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true', 'requires disposable hosted Linux')
    with tempfile.TemporaryDirectory() as tmp:
        prove(Path(tmp), Path(sys.argv[1]).resolve(), sys.argv[2].removeprefix('sha256:'))
