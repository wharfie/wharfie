"""Send an explicitly authorized recording to its pinned, single-principal builder."""

import argparse
from contextlib import contextmanager
import os
from pathlib import Path
import re
import subprocess
import sys
import threading

from artifact.receive import check_artifact, destination_path, receive
from dispatch import (BUILD, MAX_REPLY, capabilities, check_receipt, decode, encode, identity, pack,
                      recording, regular, require)
from host.placement import connection, preflight
from worker import OUTCOMES


def message(stream, limit):
    data = stream.readline(limit + 1)
    require(len(data) <= limit and data.endswith(b'\n'), 'missing or oversized reply; inspect by ID')
    return decode(data)


class Counted:
    """Count the protocol bytes read, not SSH framing or its handshake."""

    def __init__(self, stream, host):
        self.stream = stream
        self.host = host

    def count(self, data):
        self.host.received += len(data)
        return data

    def read(self, size):
        return self.count(self.stream.read(size))

    def readline(self, limit):
        return self.count(self.stream.readline(limit))


class Host:
    def __init__(self, root, key):
        # Totals over every exchange by this object. Only latency/measure.py reads them.
        self.sent = self.received = 0
        self.job, self.receipt, self.plan = recording(root, key)
        self.key = key
        self.digest = self.receipt['digest']
        self.placement = self.plan['placement']
        require(re.fullmatch('host-[a-z0-9][a-z0-9-]{0,79}', self.placement),
                'serverless execution requires a qualified provider; no fallback')
        self.config = decode(regular(root / (self.placement + '.ssh.json'), 8192))
        self.profile = decode(regular(root / (self.placement + '.json'), 8192))
        require(self.plan['profile'] == self.profile, 'profile changed')

    def verify(self, pin, cap, op):
        preflight(self.placement[5:], self.plan, pin, cap, control=op != 'submit')
        policy = dict(placement=self.placement, profile=self.profile,
                      slots=self.config['slots'], builds=self.config['builds'], seed=self.config.get('seed'))
        expected = capabilities(policy, cap['state'])
        require('seed' not in self.plan or self.plan['seed'] == expected['seed'], 'seed changed')
        require(type(policy['builds']) is bool and type(policy['slots']) is int
                and cap == expected and all(type(x) is type(cap['profile'][n])
                                            for n, x in self.profile.items()), 'host policy changed')

    @contextmanager
    def exchange(self, op, attempt=None):
        cfg = self.config
        with connection(cfg['host'], cfg['user'], Path(cfg['identity']), cfg['public_key'],
                        cfg.get('port', 22)) as (pin, argv):
            with subprocess.Popen(argv + ['wharfie-builder-host exchange'], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE) as ssh:
                timer = threading.Timer(120, ssh.kill)
                timer.start()
                replies = Counted(ssh.stdout, self)
                try:
                    # The greeting and the transfer use the same authenticated channel.
                    self.verify(pin, message(replies, 8192), op)
                    if op == 'submit':
                        data = pack(self.job, self.receipt, self.profile, self.placement)
                    else:
                        data = encode(dict(op=op, submission=self.key, digest=self.digest,
                                           attempt=attempt))
                    ssh.stdin.write(data + b'\n')
                    ssh.stdin.close()
                    self.sent += len(data) + 1
                    yield replies, ssh
                    require(replies.read(1) == b'' and ssh.wait() == 0,
                            'uncertain SSH result; inspect by ID')
                finally:
                    timer.cancel()
                    if ssh.poll() is None:
                        ssh.kill()

    def request(self, op):
        if op == 'cancel':
            # Local fence survives a lost response. Repeat cancel until acknowledged.
            (self.job / 'cancelled').touch(mode=0o600, exist_ok=True)
        with self.exchange(op) as (stream, _):
            row = message(stream, MAX_REPLY)
        require(isinstance(row, dict) and row.get('submission') == self.key and row.get('digest') == self.digest,
                'unexpected submission or digest')
        state = row.get('state')
        if state == 'unknown':
            require(op == 'inspect' and set(row) == {'submission', 'digest', 'state'},
                    'unexpected unknown submission')
            return row
        require(state in ('queued', 'claimed', 'stopping', 'complete', 'cancelled', 'expired')
                and type(row.get('releases')) is int
                and row['releases'] == int(state in ('complete', 'cancelled', 'expired'))
                and (row.get('outcome') in OUTCOMES if state == 'complete' else row.get('outcome') is None)
                and row.get('placement') == self.placement
                and isinstance(row.get('attempt'), str) and re.fullmatch('[0-9a-f]{32}', row['attempt']),
                'unexpected placement, state or attempt')
        expected = identity(self.plan, self.key, row['attempt'])
        diagnostics = row.get('diagnostics', [])
        require(isinstance(diagnostics, list), 'invalid diagnostics')
        for event in diagnostics:
            require(isinstance(event, dict)
                    and all(event.get(k) == row[k] for k in ('attempt', 'submission', 'digest'))
                    and event.get('sourceDigest') == expected['source']
                    and event.get('path') in self.plan['manifest']['files'], 'stale diagnostic')
        if 'check' in row:
            check_receipt(self.plan, row)
        if 'artifact' in row:
            require(state == 'complete' and row['outcome'] == 'success' and self.plan['recipe'] == BUILD,
                    'unexpected executable receipt')
            check_artifact(row['artifact'], expected)
        return row

    def download(self, destination):
        require(self.plan['recipe'] == BUILD, 'check has no executable')
        destination = destination_path(destination)

        def winner():
            row = self.request('inspect')
            require(row.get('artifact') and row['state'] == 'complete' and row['outcome'] == 'success'
                    and row['releases'] == 1 and row['artifact']['attempt'] == row['attempt'],
                    'no live executable')
            return row

        row = winner()
        attempt = row['attempt']
        expected = identity(self.plan, self.key, attempt)
        with self.exchange('download', attempt) as (stream, ssh):
            def current():
                return winner()['artifact']

            class CheckedStream:
                def read(self, size):
                    chunk = stream.read(size)
                    if not chunk:
                        require(ssh.wait() == 0, 'interrupted download')
                    return chunk

            receive(CheckedStream(), row['artifact'], expected, current, destination)
        return row['artifact']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('op', choices=('submit', 'inspect', 'cancel', 'download'))
    parser.add_argument('submission')
    parser.add_argument('--output', type=destination_path)
    args = parser.parse_args()
    require((args.op == 'download') == bool(args.output), 'only download requires --output')
    host = Host(Path.home() / '.wharfie-builder', args.submission)
    result = host.download(args.output) if args.output else host.request(args.op)
    print(encode(result).decode())


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc)[:480])
