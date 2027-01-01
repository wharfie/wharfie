"""Operator-only, single-project Marginal worker pilot. See README.md."""

import argparse
from contextlib import contextmanager
from decimal import InvalidOperation
import fcntl
from http.client import HTTPException
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from dispatch import decode, encode, private
from hetzner.cloud import Cloud, IDLE, LIFETIME, Resources, baseline, quote, rules
from hetzner.node import ENV, Host, inputs, pin
from worker import marginal_project, read_marginal, regular, require, sha


ROOT = Path.home() / '.config/wharfie-builder'
ERRORS = (OSError, HTTPException, KeyError, TypeError, ValueError, InvalidOperation, subprocess.SubprocessError)


def write(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        output.write(encode(value) + b'\n')
        output.flush()
        os.fsync(output.fileno())
    os.replace(output.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def locked():
    require(ROOT.resolve() == ROOT, 'use a private directory without symlinks')
    with (private(ROOT) / 'operator.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def key(directory, name):
    subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', '',
                    '-f', directory / name], env=ENV, stdin=subprocess.DEVNULL, check=True)
    return regular(directory / (name + '.pub'), 512).decode().strip()


def plan(args, api):
    current = ROOT / 'active.json'
    if current.exists():
        require(decode(regular(current, 65536))['phase'] in ('preview', 'closed'),
                'finish the existing pilot before planning another')
    repo = args.marginal.resolve(strict=True)
    candidate = args.candidate.resolve(strict=True)
    info = decode(regular(candidate / 'builder-candidate.json', 8192))
    revision = subprocess.check_output(['/usr/bin/git', 'rev-parse', 'HEAD'], cwd=repo,
                                       env=ENV, text=True).strip()
    doc = dict(name='mi-' + secrets.token_hex(12), source=args.source,
               quote=quote(api, args.size), binding=api.binding, excluded=baseline(api),
               repo=str(repo), revision=revision, project=marginal_project(read_marginal(repo)),
               candidate=str(candidate), commit=info['source'], sums=args.sums,
               install=sha(regular(HERE / 'install.sh', 16384)), lifetime=LIFETIME, admitUntil=True,
               idle=IDLE, receiptRetention=86400, slots=2, expires=int(time.time()) + 600)
    rules(doc)
    for name, file in (('mi', args.mi), ('builder', args.builder)):
        binary = file.resolve(strict=True)
        require(repo not in binary.parents and os.access(binary, os.X_OK),
                'install the pilot binaries outside the repository')
        doc[name], doc[name + '_digest'] = str(binary), sha(regular(binary, 64 * 1024 * 1024))
    inputs(doc)
    directory = ROOT / doc['name']
    directory.mkdir(mode=0o700)
    doc.update(admin=key(directory, 'admin'), controller=key(directory, 'controller'))
    state = dict(phase='preview', plan=doc, ids={}, removed=[])
    write(current, state)
    return dict(plan=doc, digest=sha(encode(doc)))


def expiration(state, host, now, close):
    if state['phase'] in ('creating', 'allocated', 'installing'):
        if close or now >= state['deadline']:
            # Before the pairing journal, an interrupted import could leave
            # a published profile in the installing phase.
            exposed = state['phase'] == 'installing' and (host.directory / 'profile.json').exists()
            state['phase'] = 'draining' if exposed else 'deleting'
        return
    if state['phase'] in ('pairing', 'ready'):
        if not close and now < state['deadline']:
            activity = host.activity()
            require(activity['count'] >= state.get('count', 0), 'worker job history shrank')
            if activity['busy'] or state.get('count') != activity['count']:
                state.update(count=activity['count'], active=now)
            if now < state['active'] + IDLE:
                return
        state['phase'] = 'draining'


def progress(state, host, cloud, close=False):
    now = int(time.time())
    expiration(state, host, now, close)
    cloud.save()
    draining = state['phase'] in ('draining', 'archiving')
    if draining:
        # A missing firewall action reply must not keep the grant or worker
        # open. Reconcile it before advancing to retention or deletion.
        drained = host.retire()
    if 'moving' in state:
        cloud.move_source(state['moving'])
    if draining:
        require(drained['state'] in ('draining', 'revoked')
                and type(drained['outstanding']) is int and drained['outstanding'] == 0
                and drained['placement'] == 'host-' + state['plan']['name'], 'wrong drain evidence')
        until = drained['last_receipt_expiry']
        require(until is None or type(until) is int and until > 0, 'invalid receipt expiry')
        if until is not None and now < until:
            state.update(phase='retaining', until=until)
            cloud.save()
        else:
            # On interruption recheck both ledgers, not just the archive.
            write(host.directory / 'jobs.json', host.archive())
            state['phase'] = 'deleting'
            cloud.save()
    if state['phase'] == 'retaining' and now >= state['until']:
        state['phase'] = 'draining'  # revalidate host, controller and settlement after retention
        cloud.save()
    if state['phase'] == 'deleting':
        cloud.delete_one()
    if state['phase'] == 'closed':
        write(host.directory / 'closed.json', state)
    return summary(state)


def summary(state):
    return {key: state[key] for key in ('phase', 'ids', 'removed', 'address', 'creating', 'deleting',
                                       'deadline', 'active', 'count', 'until', 'proof', 'moving') if key in state}


def execute(args):
    with locked():
        api = args.api
        if args.command == 'plan':
            return plan(args, api)
        state = decode(regular(ROOT / 'active.json', 65536))
        doc = state['plan']
        require(re.fullmatch('mi-[a-f0-9]{24}', doc['name']), 'invalid pilot name')
        if args.command == 'watch':
            if getattr(args, 'watching', doc['name']) != doc['name']:
                return dict(phase='closed')
            args.watching = doc['name']
        directory = private(ROOT / doc['name'])
        host = Host(directory, state)

        def save():
            write(ROOT / 'active.json', state)

        cloud = Resources(api, state, save)
        now = int(time.time())
        phase = state['phase']
        if args.command == 'up':
            require(args.approve == sha(encode(doc)) and phase in ('preview', 'creating')
                    and now < doc['expires'], 'need fresh approval for this preview')
            args.watching = doc['name']
            inputs(doc)
            if phase == 'preview':
                state.update(phase='creating', deadline=now + LIFETIME)
                save()
            try:
                cloud.create()
            except ERRORS:
                if state['phase'] == 'deleting':
                    # A rejected allocation can leave a billable IP. Finish cleanup
                    # before reporting the rejection. Never treat a lost reply this way.
                    while state['phase'] != 'closed':
                        cloud.delete_one()
                        if state['phase'] != 'closed':
                            time.sleep(2)
                raise
        elif args.command == 'move-source':
            cloud.move_source(args.source)
            # Hetzner applies the rule asynchronously. install/pair/prove verify
            # the applied attachment and original address before using SSH.
        elif args.command == 'status':
            observed = cloud.inventory()  # may reconcile and persist a lost create reply
            return {**summary(state), 'observed': {k: obj['id'] for k, obj in observed.items()}}
        elif args.command in ('down', 'watch'):
            require(phase != 'preview', 'no active pilot')
            return progress(state, host, cloud, args.command == 'down')
        else:
            require(phase in ('allocated', 'installing', 'pairing', 'ready') and now < state['deadline'],
                    'outside pilot window')
            require(doc.get('admitUntil') is True, 'older pilot: retire with the original pairing')
            address = cloud.address()
            require(state.get('address', address) == address, 'IPv4 changed')
            if args.command == 'install':
                require(phase == 'allocated', 'do not re-run bootstrap')
                state['address'] = address
                state['pin'] = pin(state, args.console_key)
                state['phase'] = 'installing'
                save()
                host.install()
            elif args.command == 'pair':
                require(phase in ('installing', 'pairing'), 'expected an installed host')
                registration = host.registration()
                require(state.get('registration', registration) == registration, 'registration changed')
                # From the first possible exposure of a profile, even a lost
                # import/probe reply requires a real drain before deletion.
                state.update(phase='pairing', registration=registration, active=now)
                save()
                write(directory / 'profile.json', registration)
                host.pair()
                state.update(phase='ready', active=now)
                state.setdefault('count', 0)
                save()
                return host.grant('preview')
            elif args.command == 'preview':
                require(phase == 'ready', 'pair the worker first')
                return host.grant('preview')
            elif args.command == 'prove':
                require(phase == 'ready', 'pair the worker first')
                if args.after_fence:
                    require(state.get('proof') == 'requested' and 'fence' not in state
                            and state.get('grant') == args.grant,
                            'only the first failed baseline with unchanged approval can be recovered')
                else:
                    require('proof' not in state, 'proof already requested; inspect the original')
                preview = host.grant('preview')
                require(preview['digest'] == args.grant and preview['baseline'] == doc['revision'],
                        'review the exact pilot inputs first')
                host.probe()
                if args.after_fence:
                    state['fence'] = host.confirm_fence(args.after_fence)
                require(time.time() < state['deadline'], 'outside pilot window')
                state.update(proof='requested', grant=args.grant, active=now)
                save()
                result = host.prove(args.grant)
                write(directory / 'proof.json', result)
                observed = len(result['checks']) + int('fence' in state)
                state.update(proof='passed', active=int(time.time()), count=max(state['count'], observed))
                save()
                return result
        return summary(state)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--token-stdin', action='store_true', help='read only from a private pipe')
    commands = parser.add_subparsers(dest='command', required=True)
    preview = commands.add_parser('plan')
    for arg in ('candidate', 'marginal', 'builder', 'mi'):
        preview.add_argument('--' + arg, required=True, type=Path)
    preview.add_argument('--sums', required=True, help='Actions summary SHA-256 of SHA256SUMS')
    preview.add_argument('--source', required=True, help='one authorized public IPv4 for SSH')
    preview.add_argument('--size', choices=('cx43', 'cpx42'), required=True)
    commands.add_parser('up').add_argument('--approve', required=True)
    commands.add_parser('move-source').add_argument('--source', required=True,
                                                    help='replace the pilot SSH rule with this public IPv4')
    commands.add_parser('install').add_argument('--console-key', required=True,
                                                 help='Ed25519 public key blob from Hetzner console')
    proof = commands.add_parser('prove')
    proof.add_argument('--grant', required=True)
    proof.add_argument('--after-fence', metavar='ID', help='recover only a fenced, never-admitted first baseline')
    for command in ('status', 'pair', 'preview', 'watch', 'down'):
        commands.add_parser(command)
    args = parser.parse_args()
    args.api = Cloud(None if args.token_stdin else private(ROOT) / 'hetzner.token')
    if args.command == 'up':
        # Hold the lock only while allocating or making a single cleanup decision.
        # install, pair and prove can run from another terminal during the lease.
        result = execute(args)
        print(encode(result).decode(), flush=True)
        args.command = 'watch'
    if args.command != 'watch':
        print(encode(execute(args)).decode())
        return
    previous = None
    while True:
        try:
            current = execute(args)
            if current != previous:
                print(encode(current).decode(), flush=True)
                previous = current
            if current['phase'] == 'closed':
                return
            delay = {'deleting': 5, 'retaining': 300}.get(current['phase'], 30)
            if current['phase'] == 'retaining':
                delay = min(delay, max(1, current['until'] - time.time()))
        except ERRORS as exc:
            print(f'Cleanup unconfirmed: {exc}', file=sys.stderr, flush=True)
            delay = 60
        time.sleep(delay)


if __name__ == '__main__':
    try:
        main()
    except ERRORS as exc:
        sys.exit(f'Pilot operation incomplete; check status before proceeding: {exc}')
