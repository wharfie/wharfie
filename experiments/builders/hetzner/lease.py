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
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from dispatch import decode, encode, private
from hetzner import comparison, evidence, node
from hetzner.cloud import Cloud, IDLE, LIFETIME, Resources, baseline, quote, rules
from hetzner.evidence import write
from hetzner.node import ENV, HELPERS, MODES, Host, inputs, pin
from worker import marginal_project, read_marginal, regular, require, sha, withdrawal_requested


ROOT = Path.home() / '.config/wharfie-builder'
ERRORS = (*comparison.FAILURES, HTTPException, InvalidOperation)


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
    if args.paired:
        require(args.seeded_repo is not None, 'supply a separate --seeded-repo for paired mode')
        second = args.seeded_repo.resolve(strict=True)
        require(second != repo and all(second not in Path(doc[name]).parents for name in ('mi', 'builder')),
                'use separate fixture repositories and installations')
        doc.update(paired=True, timing=True, order=list(MODES),
                   seededRepo=str(second), kitDigest=info['hostChecksumsSha256'],
                   placements=['host-' + mode for mode in MODES],
                   helpers={name: sha(regular(HERE / name, 16384)) for name in HELPERS})
    else:
        require(args.seeded_repo is None, '--seeded-repo requires --paired')
    inputs(doc)
    directory = ROOT / doc['name']
    directory.mkdir(mode=0o700)
    doc['admin'] = key(directory, 'admin')
    state = dict(phase='preview', plan=doc, ids={}, removed=[])
    if args.paired:
        doc['controllers'] = {mode: key(evidence.directory(directory / mode), 'controller') for mode in MODES}
        for mode in MODES:
            evidence.directory(directory / mode / 'tmp')
        require(len({doc['admin'], *doc['controllers'].values()}) == 3, 'need distinct pilot keys')
        state['modes'] = {mode: dict(stage='new') for mode in MODES}
    else:
        doc['controller'] = key(directory, 'controller')
    write(current, state)
    return dict(plan=doc, digest=sha(encode(doc)))


def expiration(state, host, now, close):
    if state['plan'].get('paired') and state['phase'] in ('installing', 'pairing', 'ready'):
        if close or comparison.expired(host.directory, state, now):
            state['phase'] = 'draining'
        return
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
    # A locked server or an interruption can leave both archives written
    # but no DELETE intent. Recheck both pairings while the VM still exists.
    # Once the intent is recorded the reply may be lost: use inventory only.
    if (state['phase'] == 'deleting' and state['plan'].get('paired')
            and ('mode' in state or any(arm != dict(stage='new') for arm in state['modes'].values()))
            and 'deleting' not in state and 'servers' not in state['removed']):
        state['phase'] = 'draining'
    expiration(state, host, now, close)
    cloud.save()
    draining = state['phase'] in ('draining', 'archiving')
    if draining and state['plan'].get('paired'):
        comparison.retire(host.directory, state, cloud, now)
        draining = False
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
    result = {key: state[key] for key in ('phase', 'ids', 'removed', 'address', 'creating', 'deleting',
              'deadline', 'active', 'count', 'until', 'proof', 'moving', 'mode', 'revoke') if key in state}
    if state['plan'].get('paired'):
        result['modes'] = {mode: {k: arm[k] for k in ('stage', 'proof', 'count', 'until') if k in arm}
                           for mode, arm in state['modes'].items()}
    return result


def prove(args, state, host, save):
    doc = state['plan']
    arm = state['modes'][args.mode] if doc.get('paired') else state
    if args.after_fence:
        require(not doc.get('paired'), 'a fenced enrollment invalidates a paired trial')
        require(arm.get('proof') == 'requested' and 'fence' not in arm and arm.get('grant') == args.grant,
                'only the first failed baseline with unchanged approval can be recovered')
    else:
        require('proof' not in arm, 'proof already requested; inspect the original')
    require(not withdrawal_requested(host.directory / 'proof.json'), 'preserve the original proof')
    preview = host.grant('preview')
    require(preview['digest'] == args.grant and preview['baseline'] == doc['revision'],
            'review the exact pilot inputs first')
    if doc.get('paired'):
        node.check_fixture(host.repo, doc['revision'])
        require(all(other.get('grant') != args.grant for mode, other in state['modes'].items()
                    if mode != host.mode), 'need a separate grant per mode')
    host.probe()
    if args.after_fence:
        arm['fence'] = host.confirm_fence(args.after_fence)
    require(time.time() < state['deadline'], 'outside pilot window')
    if doc.get('paired'):
        comparison.window(state)
    arm.update(proof='requested', grant=args.grant)
    state['active'] = int(time.time())
    save()
    result = host.prove(args.grant)
    evidence.preserve(host.directory / 'proof.json', result)
    if doc.get('paired'):
        baseline = result['baseline']
        enable = evidence.select(baseline, 'state enabled settled stale recovered diagnostics attempt')
        enable['receipt'] = evidence.select(baseline['receipt'], 'submission attempt planDigest requestDigest '
                                            'sourceDigest expires revision snapshot registrationDigest grantDigest')
        evidence.preserve(host.directory / 'evidence' / 'enable.json', enable)
    observed = len(result['checks']) + int('fence' in arm)
    arm.update(proof='passed', count=max(arm['count'], observed))
    state['active'] = int(time.time())
    save()
    return result


def execute(args):
    with locked():
        api = args.api
        if args.command == 'plan':
            return plan(args, api)
        state = decode(regular(ROOT / 'active.json', 65536))
        doc = state['plan']
        require(re.fullmatch('mi-[a-f0-9]{24}', doc['name']), 'invalid pilot name')
        paired = doc.get('paired') is True
        require(paired == ('modes' in state), 'inconsistent comparison journal')
        if args.command in ('pair', 'preview', 'prove', 'handoff', 'finish'):
            require(paired == (getattr(args, 'mode', None) in MODES), 'use --mode only with a paired lease')
            require(paired or args.command not in ('handoff', 'finish'), 'need a paired lease')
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
        elif args.command in ('down', 'watch', 'revoke'):
            require(phase != 'preview', 'no active pilot')
            if args.command == 'revoke':
                require(paired and phase not in ('deleting', 'closed'), 'need a live paired lease')
                state['revoke'] = True
                if phase == 'retaining':
                    state['phase'] = 'draining'
            return progress(state, host, cloud, args.command != 'watch')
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
            elif paired:
                require(phase in ('installing', 'pairing', 'ready'), 'install the worker first')
                require(not comparison.expired(directory, state, int(time.time())), 'idle or expired; use down')
                save()
                host = Host(directory, state, args.mode)
                private(host.directory)
                if args.command == 'pair':
                    return comparison.pair(host, save)
                require(phase == 'ready' and state['mode'] == args.mode, 'pair this mode first')
                arm = host.state
                if args.command == 'finish':
                    require(arm['stage'] in ('ready', 'closing', 'stopped') and arm.get('proof') == 'passed',
                            'finish a proven mode or use down')
                    comparison.close(host, save)
                    return summary(state)
                require(arm['stage'] == 'ready', 'mode closed to new work')
                require('registrationDigest' in arm, 'missing native registration pin')
                require('ledgerDigest' in arm, 'missing original ledger pin')
                host.validate_registration(arm['registration'])
                host.registration_digest()
                if args.command == 'handoff':
                    require(state.get('machine', args.machine) == args.machine, 'changed controller')
                    result = evidence.handoff(host, args.machine)
                    comparison.window(state)
                    state['machine'] = args.machine
                    save()
                    return result
                if args.command == 'prove':
                    return prove(args, state, host, save)
                return host.grant('preview')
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
                return prove(args, state, host, save)
        return summary(state)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--token-stdin', action='store_true', help='read only from a private pipe')
    commands = parser.add_subparsers(dest='command', required=True)
    preview = commands.add_parser('plan')
    preview.add_argument('--paired', action='store_true', help='sequential cold and seeded with private timing')
    preview.add_argument('--seeded-repo', type=Path, help='second standalone copy of the same synthetic commit')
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
    handoff = commands.add_parser('handoff')
    handoff.add_argument('--machine', required=True, help='opaque SHA-256 identifying the controller')
    for command in (proof, handoff, commands.add_parser('pair'), commands.add_parser('preview'),
                    commands.add_parser('finish')):
        command.add_argument('--mode', choices=MODES)
    for command in ('status', 'watch', 'down', 'revoke'):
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
