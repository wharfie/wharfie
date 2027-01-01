"""Initialize one private check service, export its native profile, or check a drain."""

import argparse
import base64
from contextlib import closing
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dispatch import decode, encode, private
from host.bundle import approved
from supervisor import Supervisor
from worker import FIXTURE, MIB, TARGET, marginal_project, read_marginal, regular, require, valid_limits


def endpoint(host, port, user, public_key, fingerprint):
    if re.fullmatch('[0-9.]+', host):
        require(str(ipaddress.IPv4Address(host)) == host, 'expected canonical IPv4')
    else:
        require(len(host) <= 253 and all(re.fullmatch('[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', part)
                                         for part in host.split('.')), 'expected lowercase DNS name')
    require(type(port) is int and 1 <= port <= 65535 and user != 'root'
            and re.fullmatch('[a-z_][a-z_0-9-]{0,31}', user),
            'invalid SSH port or account')
    match = re.fullmatch(r'ssh-ed25519 ([A-Za-z0-9+/]{68})', public_key)
    require(match, 'expected one Ed25519 host public key')
    blob = base64.b64decode(match[1], validate=True)
    require(blob.startswith(b'\0\0\0\x0bssh-ed25519\0\0\0\x20'), 'wrong Ed25519 key encoding')
    pin = base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip('=')
    require(fingerprint == 'SHA256:' + pin, 'verified host fingerprint does not match key')
    return dict(host=host, port=port, user=user, public_key=public_key)


def write_new(path, data):
    with path.open('xb') as stream:
        stream.write(encode(data) + b'\n')
        stream.flush()
        os.fsync(stream.fileno())


def drained(root):
    """Both retirement states bar new work. Never demote a revocation."""
    # A successor must never run its own schema initialization on an old ledger.
    ledger = private(root) / 'jobs.sqlite'
    require(not ledger.is_symlink() and ledger.is_file(), 'missing service ledger')
    config = decode(regular(root / 'config.json', 8192))
    with closing(sqlite3.connect(ledger.absolute().as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        stored = db.execute('SELECT config, state FROM service, policy').fetchone()
        require(stored and stored[0] == encode(config), 'wrong service policy')
        require(stored[1] in ('draining', 'revoked'), 'drain the original service first')
        require(not db.execute("""SELECT 1 FROM jobs WHERE releases!=1 OR
                    state NOT IN ('complete','cancelled','expired','busy') LIMIT 1""").fetchone()
                and not db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL LIMIT 1').fetchone()
                and not any(p.name.startswith('source-') for p in root.iterdir()),
                'unsettled work or retained source; keep the original service and investigate')
        until = db.execute('SELECT max(expires) FROM payloads WHERE receipt IS NOT NULL').fetchone()[0]
        if config['builds'] is False:
            # Both installed check-only protocols publish these receipts
            # at settlement. Revocation or pruning can erase the payload,
            # but not the hold. A legacy build ledger also has executables
            # with a different expiry and no recipe column on jobs.
            deadline = db.execute("""SELECT max(deadline) FROM jobs WHERE state='complete'
                                     AND outcome IN ('success','compile-error')""").fetchone()[0]
            if deadline is not None:
                until = max(until or 0, deadline + 86400)
        return dict(placement=config['placement'], state=stored[1], outstanding=0,
                    last_receipt_expiry=until)


def initialize(args):
    require(re.fullmatch('[a-z0-9][a-z0-9-]{0,79}', args.name), 'invalid placement name')
    profile = dict(destination=args.fingerprint, image=args.image, target=TARGET,
                   max_seconds=args.max_seconds, max_bytes=args.max_bytes,
                   micros_per_second=args.micros_per_second)
    require(valid_limits(profile) and 1 <= args.slots <= 32 and re.fullmatch('[a-f0-9]{64}', args.image),
            'invalid limits, slots or image ID')
    config = dict(placement='host-' + args.name, profile=profile, slots=args.slots, builds=False)
    if args.marginal is None:
        approved(FIXTURE)
    else:
        config['project'] = marginal_project(read_marginal(args.marginal))
    if args.admit_until is not None:
        require('project' in config and time.time() < args.admit_until < 2**63,
                'expected a future registered service admission deadline')
    if args.seed is not None:
        require(re.fullmatch('[a-f0-9]{64}', args.seed), 'invalid seed digest')
        config['seed'] = args.seed
    # Accept a normal .pub comment, but never store it or export it.
    lines = regular(args.host_key, 8192).splitlines()
    require(len(lines) == 1, 'expected one host public key')
    key = b' '.join(lines[0].split(None, 2)[:2]).decode('ascii')
    remote = endpoint(args.host, args.port, args.user, key, args.fingerprint)
    root = args.root
    require(root.is_absolute() and re.fullmatch('/[A-Za-z0-9._/-]+', str(root))
            and root.resolve() == root, 'use a stable absolute service path without symlinks')
    if args.after:
        old = args.after.resolve(strict=True)
        require(old not in root.parents and drained(old)['placement'] != config['placement'],
                'use a separate directory and a new placement')
    root.mkdir(mode=0o700)  # Even an empty existing directory is not a new identity.
    (root / 'docker').mkdir(mode=0o700)
    write_new(root / 'endpoint.json', remote)
    write_new(root / 'config.json', config)
    service = Supervisor(root, initialize=True, admit_until=args.admit_until)
    with closing(service.db):
        return service.status()


def export(root, name, output):
    service = Supervisor(private(root))
    with closing(service.db):
        config = service.config
        require(service.placement == 'host-' + name and config['builds'] is False,
                'wrong placement or build policy')
        saved = decode(regular(root / 'endpoint.json', 8192))
        require(isinstance(saved, dict) and set(saved) == {'host', 'port', 'user', 'public_key'},
                'unexpected endpoint fields')
        remote = endpoint(**saved, fingerprint=service.profile['destination'])
        write_new(output, dict(schemaVersion=2 if service.project is not None else 1, **remote, **config))
        return dict(placement=service.placement, destination=service.profile['destination'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='op', required=True)
    init = commands.add_parser('init', help='create a new private directory and ledger once')
    init.add_argument('name')
    init.add_argument('--root', type=Path, required=True)
    init.add_argument('--after', type=Path, help='require a settled, draining or revoked predecessor')
    init.add_argument('--host', required=True)
    init.add_argument('--port', type=int, default=22)
    init.add_argument('--user', required=True)
    init.add_argument('--host-key', type=Path, required=True, help='trusted Ed25519 host .pub')
    init.add_argument('--fingerprint', required=True, help='independently verified SHA256:…')
    init.add_argument('--image', required=True, help='qualified local image ID, 64 lowercase hex')
    init.add_argument('--seed', help='qualified check seed, 64 lowercase hex')
    init.add_argument('--marginal', type=Path, metavar='DIR',
                      help='register protocol 2 with the approved Marginal Cargo.toml and Cargo.lock')
    init.add_argument('--admit-until', type=int, metavar='UNIX_SECONDS',
                      help='absolute local admission cutoff for a leased protocol 2 service')
    init.add_argument('--slots', type=int, default=2)
    init.add_argument('--max-seconds', type=int, default=900)
    init.add_argument('--max-bytes', type=int, default=MIB)
    init.add_argument('--micros-per-second', type=int, default=0)
    send = commands.add_parser('export', help='create a new data-only portable profile')
    send.add_argument('name')
    send.add_argument('--root', type=Path, required=True)
    send.add_argument('--output', type=Path, required=True)
    ready = commands.add_parser('drained', help='require a safe handoff; does not request drain')
    ready.add_argument('--root', type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    if args.op == 'init':
        result = initialize(args)
    elif args.op == 'export':
        result = export(args.root, args.name, args.output)
    else:
        result = drained(args.root)
    print(encode(result).decode())


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
        sys.exit(f'host registration refused: {exc}')
