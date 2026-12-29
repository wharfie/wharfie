"""Pinned, source-free SSH preflight for the experimental named builder."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile


def probe(host, user, identity, public_key, call=subprocess.run):
    """Use an operator-provisioned host key, never an observed key on first use."""
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', host):
        raise ValueError('expected a DNS name or IPv4 address')
    if not re.fullmatch(r'[a-z_][a-z_0-9-]{0,31}', user):
        raise ValueError('invalid builder account')
    if not identity.is_absolute() or '%' in str(identity):
        raise ValueError('expected an absolute controller identity path')
    kind, key = public_key.split()
    decoded = base64.b64decode(key, validate=True)
    if (kind != 'ssh-ed25519' or len(decoded) != 51 or
            not decoded.startswith(b'\0\0\0\x0bssh-ed25519\0\0\0\x20')):
        raise ValueError('expected one verified Ed25519 host key without comments')
    pin = hashlib.sha256(decoded).digest()
    with tempfile.TemporaryDirectory() as directory:
        known = Path(directory) / 'known_hosts'
        known.write_text(f'{host} {kind} {key}\n', encoding='ascii')
        command = ['/usr/bin/ssh', '-F', '/dev/null', '-T', '-i', str(identity),
                   '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
                   '-o', 'IdentityAgent=none', '-o', 'ForwardAgent=no',
                   '-o', 'ClearAllForwardings=yes', '-o', 'StrictHostKeyChecking=yes',
                   '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no',
                   '-o', f'UserKnownHostsFile={known}', '-o', 'HostKeyAlgorithms=ssh-ed25519',
                   '-l', user, host, 'wharfie-builder-host capabilities --json']
        result = call(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                      check=True, timeout=15)
    if len(result.stdout) > 4096:
        raise ValueError('oversized capability response')
    return pin, json.loads(result.stdout)


def preflight(name, request, pin, capabilities):
    profile = request['profile']
    fingerprints = {'SHA256:' + pin.hex(),
                    'SHA256:' + base64.b64encode(pin).decode().rstrip('=')}
    expected = {'protocol': 1, 'state': 'accepting', 'architecture': 'x86_64',
                'system': 'Linux', 'target': 'x86_64-unknown-linux-gnu',
                'image': profile['image'], 'recipe': 'count-words/resident-check-v1',
                'isolation': 'private-no-network-v1', 'rust': '1.100.1',
                'gcc': '13.3.0', 'glibc': '2.39'}
    if (not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,79}', name)
            or request['placement'] != 'host-' + name
            or profile['destination'] not in fingerprints
            or not re.fullmatch('[a-f0-9]{64}', profile['image'])
            or profile['target'] != expected['target']
            or request['recipe'] != expected['recipe']
            or any(type(capabilities.get(k)) is not type(value) or capabilities[k] != value
                   for k, value in expected.items())
            or type(capabilities.get('slots')) is not int or capabilities['slots'] < 1):
        raise ValueError('ineligible host or placement')
    return {'name': name, 'slots': capabilities['slots'], 'state': 'compatible',
            'sourceTransferred': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('name')
    parser.add_argument('request', type=Path)
    parser.add_argument('--host', required=True)
    parser.add_argument('--user', required=True)
    parser.add_argument('--identity', required=True, type=Path)
    parser.add_argument('--host-key', required=True, type=Path)
    args = parser.parse_args()
    request = json.loads(args.request.read_bytes())
    pin, capabilities = probe(args.host, args.user, args.identity, args.host_key.read_text())
    print(json.dumps(preflight(args.name, request, pin, capabilities)))
