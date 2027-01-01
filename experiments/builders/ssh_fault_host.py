"""Test only: run the real supervisor.py entry point with observable fault points.

Usage: ssh_fault_host.py EVIDENCE SERVICE serve|exchange

EVIDENCE is a private directory outside the service, spool and source. This
process appends events to its `journal`. A file named after a gate arms it.
Every wait is bounded; a missed deadline fails without crediting a stop.
"""

import json
import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import time

if __name__ == '__main__' and sys.argv[1] == '--kit':
    # Substitute only the test hooks. All service imports, including the
    # worker we instrument, must come from the verified installed kit.
    del sys.argv[1]
    sys.path[0] = str(Path(sys.argv.pop(1)).resolve(strict=True))

import dispatch
import worker


GATES = ('acknowledgement', 'removing', 'removed')
MARKER = b'wharfie-proof-cargo-start'


def install(evidence):
    admitted = worker.Ledger.reserve
    encoded = dispatch.encode
    observed = worker.Evidence.observe
    checked = subprocess.check_output

    def note(event, value):
        # One short append per event, from the daemon or any exchange process.
        fd = os.open(evidence / 'journal', os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, json.dumps([event, value]).encode() + b'\n')
        finally:
            os.close(fd)

    def hold(gate, value):
        """Report this point, then wait for the proof to remove the gate."""
        if not (evidence / gate).exists():
            return
        note(gate, value)
        end = time.monotonic() + 120
        while (evidence / gate).exists():
            worker.require(time.monotonic() < end, 'proof did not release ' + gate)
            time.sleep(0.05)

    def lose_reply(gate, attempt):
        try:
            (evidence / gate).unlink()
        except FileNotFoundError:
            return
        # The transaction has ended, but no reply has been written. An empty event
        # mask still reports POLLERR/POLLHUP once sshd drops its end of stdout;
        # the controller's ordinary end of request cannot satisfy this wait.
        # Outlive a hangup from the ending session just long enough to report it.
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        channel = select.poll()
        channel.register(sys.stdout.fileno(), 0)
        note(gate, attempt)
        worker.require(channel.poll(100_000), 'transport was not lost')
        note('lost', attempt)

    def reserve(ledger, receipt, expires, persist=None, **options):
        # Count even a replay that the real ledger will deduplicate.
        note('submit', [receipt['submission'], receipt['digest']])
        try:
            row = admitted(ledger, receipt, expires, persist, **options)
        except ValueError as error:
            note('refused', str(error))
            raise
        lose_reply('acknowledgement', row['attempt'])
        return row

    def encode(value):
        data = encoded(value)
        # A bare admission has no diagnostics; cancellation cannot return claimed.
        if isinstance(value, dict) and value.get('state') == 'claimed' and 'diagnostics' in value:
            lose_reply('inspection', value['attempt'])
        if isinstance(value, dict) and value.get('state') == 'stopping' and 'diagnostics' in value:
            lose_reply('cancellation', value['attempt'])
        return data

    def observe(proof, line):
        if line == MARKER:
            note('cargo', proof.record['attempt'])
        else:
            observed(proof, line)

    def check_output(command, *args, **options):
        if command[:2] == ['docker', 'create']:
            result = checked(command, *args, **options)
            hold('created', result.strip())
            return result
        if command[:3] != ['docker', 'rm', '-f']:
            return checked(command, *args, **options)
        hold('removing', command[3])
        result = checked(command, *args, **options)
        hold('removed', command[3])
        return result

    dispatch.encode = encode
    worker.Ledger.reserve = reserve
    worker.Evidence.observe = observe
    # Printed inside the sandbox after the version and metadata preflight, so
    # only the frozen check itself is counted, never `cargo metadata`.
    worker.PREPARE = worker.PREPARE.replace(
        'exec "$@"', 'test "$1 $2" = "cargo check"\necho ' + MARKER.decode() + '\nexec "$@"')
    subprocess.check_output = check_output


if __name__ == '__main__':
    install(Path(sys.argv.pop(1)).resolve(strict=True))
    runpy.run_path(str(Path(worker.__file__).with_name('supervisor.py')), run_name='__main__')
