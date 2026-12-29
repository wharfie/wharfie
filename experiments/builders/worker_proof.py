"""Hosted Linux only: use the native recording client and a disposable local image."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

from worker import (Evidence, FIXTURE, Ledger, MIB, PREPARE, TARGET, consume,
                    qualify, reconcile, require, run, sha, submit)


def lose_reply(call, *args, before=False):
    """The caller sees the same transport failure on either side of the operation."""
    if not before:
        call(*args)
    raise ConnectionResetError('simulated disconnect')


def disconnected(call, *args, before=False):
    try:
        lose_reply(call, *args, before=before)
    except ConnectionResetError as exc:
        require(str(exc) == 'simulated disconnect', 'unexpected transport failure')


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
        # The daemon needs PID to filter ps output to this container.
        top = subprocess.check_output(['docker', 'top', container, '-eo', 'pid,comm'],
                                      text=True, timeout=10)
        require(any(row.split()[1:] == ['sleep'] for row in top.splitlines()),
                'descendant did not survive until cancellation')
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
    print(json.dumps(stopped))


def prove(root, client, image):
    app = root / 'app'
    shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
    state = root / '.wharfie-builder'
    state.mkdir(mode=0o700)
    profile = dict(destination='SHA256:' + 'b' * 64, image=qualify(image), target=TARGET,
                   max_seconds=600, max_bytes=MIB, micros_per_second=0)
    (state / 'host-fixture.json').write_text(json.dumps(profile))
    ledger = Ledger(root / 'jobs.sqlite', 1)
    main = app / 'src/main.rs'
    original = main.read_text()
    require(original.count('input.words.len()') == 1, 'unexpected fixture')
    for key, edit, expected in [
        ('withdrawn', original, None),
        ('broken', original.replace('words.len()', 'words.lun()'), 'compile-error'),
        ('fixed', original, 'success'),
    ]:
        main.write_text(edit)
        receipt = json.loads(subprocess.check_output(
            [client, 'check', '--host', 'fixture', '--submission', key, '--json'],
            cwd=app, env={'HOME': str(root)}))
        job = state / ('job-' + key)
        submission = (job, receipt, profile, 'host-fixture')
        disconnected(submit, ledger, *submission, before=True)
        require(reconcile(ledger, key, receipt['digest'])['state'] == 'unknown',
                'a missing record cannot confirm refusal')
        # Deliver the original request once. Restart with just the submission and digest.
        disconnected(submit, ledger, *submission)
        ledger.db.close()
        ledger = Ledger(root / 'jobs.sqlite', 1)
        row = reconcile(ledger, key, receipt['digest'])
        diagnostics = []
        if key == 'withdrawn':
            subprocess.check_call([client, 'cancel', '--submission', key], cwd=app,
                                  env={'HOME': str(root)}, stdout=subprocess.DEVNULL)
        # Count the actual frozen-check exec boundary, separately from container starts.
        starts = []
        observed = Evidence.observe

        def observe(proof, line):
            if line == b'check-start':
                starts.append(proof.record['attempt'])
            else:
                observed(proof, line)

        instrumented = PREPARE.replace('exec "$@"', 'test "$2" = check\necho check-start\nexec "$@"')
        with patch('worker.subprocess.Popen', wraps=subprocess.Popen) as launch, \
                patch('worker.PREPARE', instrumented), patch.object(Evidence, 'observe', observe):
            args = (*submission, row['attempt'], diagnostics.append)
            disconnected(run, ledger, *args)
            result = reconcile(ledger, key, receipt['digest'], row['attempt'])
            require(result['outcome'] == expected, f'{key}: {result}')
            require(run(ledger, *args) == result, 'lost completion was not replayed')
            containers = [cmd for (cmd,), _ in launch.call_args_list if cmd[:2] == ['docker', 'start']]
            wanted = [] if key == 'withdrawn' else [row['attempt']]
            require(starts == wanted and len(containers) == len(wanted) and result['releases'] == 1,
                    'incorrect start or release count')
            require(result['state'] == ('cancelled' if not wanted else 'complete'), 'wrong state')
        if key == 'broken':
            line = next(i for i, text in enumerate(edit.splitlines(), 1) if 'words.lun()' in text)
            manifest = json.loads((job / 'request').read_bytes())['manifest']
            source = sha(json.dumps(manifest, separators=(',', ':')).encode())
            require(any(item['path'] == 'src/main.rs' and item['line'] == line
                        and item['code'] == 'E0599' and item['digest'] == receipt['digest']
                        and item['sourceDigest'] == source and item['attempt'] == row['attempt']
                        for item in diagnostics), 'diagnostic did not map to the broken edit')
        print(json.dumps(dict(result, checkStarts=len(starts))))
    cancel_proof(root, client, app, state, profile, ledger)
    ledger.db.close()


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true', 'requires disposable hosted Linux')
    with tempfile.TemporaryDirectory() as tmp:
        prove(Path(tmp), Path(sys.argv[1]).resolve(), sys.argv[2].removeprefix('sha256:'))
