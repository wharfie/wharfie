"""Run the fixed two-worktree acceptance sequence on a registered SSH host."""

import argparse
from contextlib import ExitStack
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

from benchmark import FIXTURE
from dispatch import check_receipt, decode, encode, require
from latency.decide import fixture
from remote import Host


def wait(host, state, attempt=None, seconds=960):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        row = host.request('inspect')
        if row['state'] != 'unknown':
            require(attempt is None or row['attempt'] == attempt, 'attempt changed')
            attempt = row['attempt']
            if state == row['state'] or row['releases'] == 1:
                require(state == row['state'], f"{host.key}: expected {state}, got {row['state']}")
                return row
        time.sleep(0.5)
    raise TimeoutError(f'{host.key}: missing {state} evidence')


def withdraw(host):
    try:
        row = host.request('cancel')
        if row['releases'] != 1:
            wait(host, 'cancelled', row['attempt'], seconds=90)
    except Exception as error:
        print(f'Unresolved: repeat remote.py cancel {host.key}: {error}', file=sys.stderr)


def trial(client, name, output, builds):
    # The audit trail is private and survives a lost connection or process exit.
    output.mkdir(mode=0o700)
    state = Path.home() / '.wharfie-builder'
    hashes, diagnostic = fixture()
    prefix = 'trial-' + uuid.uuid4().hex
    with (output / 'events.jsonl').open('xb') as log, tempfile.TemporaryDirectory() as tmp, \
            ExitStack() as pending:
        def note(event, **fields):
            log.write(encode(dict(event=event, **fields)) + b'\n')
            log.flush()
            os.fsync(log.fileno())

        def record(label, tree, broken=False, recipe='check'):
            key = prefix + '-' + label
            root = Path(tmp) / tree
            for path in hashes[broken]:
                dest = root / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = (FIXTURE / path).read_bytes()
                if broken and path == 'src/main.rs':
                    data = data.replace(b'words.len()', b'words.lun()')
                dest.write_bytes(data)
            receipt = decode(subprocess.check_output(
                [client, recipe, '--host', name, '--for-dispatch', '--submission', key],
                cwd=root, env={'HOME': str(Path.home()), 'PATH': ''}, timeout=60))
            host = Host(state, key)
            files = host.plan['manifest']['files']
            require(host.placement == 'host-' + name and host.receipt == receipt
                    and {p: entry['sha256'] for p, entry in files.items()} == hashes[broken],
                    'wrong fixture recording or host')
            require(host.config['slots'] >= 2 and (not builds or host.config['builds']),
                    'need two slots and support for the selected recipes')
            note('recorded', **receipt)
            # Install cleanup before the first byte could be sent. Never retry a launch.
            cleanup = pending.enter_context(ExitStack())
            cleanup.callback(withdraw, host)
            return host, cleanup

        def finish(job, attempt, state='complete'):
            host, cleanup = job
            row = wait(host, state, attempt)
            require(row['releases'] == 1, 'missing slot release')
            cleanup.pop_all()
            note('settled', **row)
            return row

        note('start', host=name, run=prefix, builds=builds)
        broken = record('broken', 'left', broken=True)
        other = record('cancel', 'right')
        # Discard the first acknowledgment. A separate controller using only the
        # spool and ID must observe this admission before we disconnect.
        class LostReply(Exception):
            pass

        try:
            with broken[0].exchange('submit'):
                recovered = Host(state, broken[0].key)
                first = wait(recovered, 'claimed', seconds=60)['attempt']
                raise LostReply
        except LostReply:
            pass
        second = other[0].request('submit')['attempt']
        require(second != first, 'shared attempts')
        wait(other[0], 'claimed', second, seconds=60)
        row = recovered.request('inspect')
        require(row['state'] == 'claimed' and row['attempt'] == first, 'no concurrent claims')
        note('overlap', recovered=first, cancelling=second)
        other[0].request('cancel')
        stopped = finish(other, second, 'cancelled')
        require('check' not in stopped, 'cancelled check published a receipt')
        error = finish(broken, first)
        check_receipt(broken[0].plan, error)
        require(error['outcome'] == 'compile-error' and
                [{k: event[k] for k in diagnostic} for event in error['diagnostics']] == [diagnostic],
                'expected the mapped E0599 on the broken edit')
        fixed = record('fixed', 'left')
        result = finish(fixed, fixed[0].request('submit')['attempt'])
        check_receipt(fixed[0].plan, result)
        require(result['outcome'] == 'success' and not result['diagnostics'], 'fix did not pass')

        if builds:
            receipts = []
            for label in ('link-1', 'link-2'):
                job = record(label, 'left', recipe='build')
                started = time.monotonic()
                winner = finish(job, job[0].request('submit')['attempt'])
                receipt = job[0].download(output / label)
                require(receipt == winner['artifact'], 'different winner at download')
                note('received', receipt=receipt, elapsed_s=time.monotonic() - started)
                receipts.append(receipt)
            a, b = receipts
            require(a['source'] == b['source'] and a['image'] == b['image']
                    and a['attempt'] != b['attempt'], 'not two independent links of one source')
            note('comparison', identical=a['sha256'] == b['sha256'])
        note('complete')


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', required=True)
    parser.add_argument('--client', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--builds', action='store_true', help='also link twice and verify both downloads')
    args = parser.parse_args()
    trial(args.client.resolve(strict=True), args.host, args.output, args.builds)
    print('Named-host trial complete:', args.output / 'events.jsonl')
