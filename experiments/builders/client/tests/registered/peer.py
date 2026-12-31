"""Independent, pipe-only protocol-2 peer. No SSH, worker or application execution."""

import base64
import hashlib
import json
from pathlib import Path
import re
import sys
import uuid

RECIPE = 'marginal-intelligence/mi-check-v2'
MODULE = 'dispatcher/src/commands/plan.rs'


def encode(value):
    return json.dumps(value, separators=(',', ':')).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verify(packet, cfg):
    assert list(packet) == ['request', 'receipt', 'blobs']
    request = packet['request'].encode()
    plan = json.loads(request)
    assert encode(plan) == request
    receipt = packet['receipt']
    assert receipt == dict(kind='wharfie.builder.job', schemaVersion=1, state='recorded',
                           submission=receipt['submission'], placement=cfg['placement'],
                           digest=sha(request))
    assert set(plan) == {'recipe', 'policy', 'project', 'placement', 'profile',
                         'manifest', 'expires'} | ({'seed'} & cfg.keys())
    assert plan['recipe'] == RECIPE and plan['policy'] == 'operator-dispatch/registered-source-v2'
    for key in ('profile', 'project', 'placement', 'seed'):
        assert plan.get(key) == cfg.get(key)
    manifest = plan['manifest']
    assert list(manifest) == ['files', 'excluded', 'bytes']
    assert len(manifest['excluded']) == 1 and re.fullmatch('[0-9a-f]{64}', manifest['excluded'][0])
    files = manifest['files']
    assert list(files) == sorted(['Cargo.toml', 'Cargo.lock', 'dispatcher/src/main.rs',
                                  'dispatcher/src/commands.rs', MODULE, 'dispatcher/crew.example.json'])
    assert files['Cargo.toml']['sha256'] == cfg['project']['manifest']
    assert files['Cargo.lock']['sha256'] == cfg['project']['lock']
    assert list(packet['blobs']) == list(dict.fromkeys(v['sha256'] for v in files.values()))
    total = 0
    for path, entry in files.items():
        assert list(entry) == ['sha256', 'mode', 'size']
        data = base64.b64decode(packet['blobs'][entry['sha256']], validate=True)
        assert sha(data) == entry['sha256'] and len(data) == entry['size']
        assert 0 <= entry['mode'] <= 0o777 and b'private bytes' not in data
        if path == MODULE:
            assert data == b'pub fn plan() { 1.lun(); }\n'
        total += len(data)
    assert total == manifest['bytes']
    return plan['expires'], sha(encode(manifest))


def finish(row, cfg, source, broken):
    row.update(state='complete', outcome='compile-error' if broken else 'success', releases=1)
    ids = {k: row[k] for k in ('attempt', 'submission', 'digest')}
    if broken:
        row['diagnostics'] = [dict(**ids, sourceDigest=source, path=MODULE, line=1, column=19,
                                   code='E0599', message='no method named "lun"')]
    row['check'] = dict(**ids, kind='wharfie.builder.check.v2', recipe=RECIPE, source=source,
                        project=cfg['project'], target=cfg['profile']['target'], image=cfg['profile']['image'],
                        seed=cfg.get('seed'), reused_dependency='seed' in cfg,
                        exit_code=101 if broken else 0, fresh=None if broken else False)


def exchange(state, mode):
    cfg = json.loads((state / 'peer.json').read_bytes())
    greeting = dict(protocol=2, state='accepting', architecture='x86_64', system='Linux',
                    target=cfg['profile']['target'], image=cfg['profile']['image'], recipe=RECIPE,
                    isolation='private-no-network-v1', rust='1.100.1', gcc='13.3.0', cargo='1.100.1',
                    glibc='2.39', slots=cfg['slots'], placement=cfg['placement'], profile=cfg['profile'],
                    project=cfg['project'], seed=cfg.get('seed'), recipes=[RECIPE])
    if mode == 'downgrade':
        greeting.pop('project')
        greeting.update(protocol=1, recipe='count-words/resident-check-v1',
                        recipes=['count-words/resident-check-v1'])
    if mode == 'drift':
        greeting['project']['lock'] = '0' * 64
    if mode == 'builds':
        greeting['recipes'].append('count-words/resident-build-v1')
    if mode in ('draining', 'offline', 'revoked'):
        greeting['state'] = mode
    data = encode(greeting)
    if mode == 'duplicate':
        data = data.replace(b'"bin":', b'"bin":"mi","bin":')
    sys.stdout.buffer.write(data + b'\n')
    sys.stdout.buffer.flush()
    data = sys.stdin.buffer.read(32 * 1024 * 1024 + 2)
    if mode == 'probe':
        assert not data
        return
    assert data.endswith(b'\n') and data.count(b'\n') == 1
    packet = json.loads(data)
    assert encode(packet) + b'\n' == data
    ledger = state / 'peer-ledger.json'
    entries = json.loads(ledger.read_bytes()) if ledger.exists() else {}
    if 'op' not in packet:
        deadline, source = verify(packet, cfg)
        key = packet['receipt']['submission']
        assert key not in entries, 'unexpected resubmission'
        busy = mode in ('busy', 'drop-busy')
        row = dict(submission=key, digest=sha(packet['request'].encode()), placement=cfg['placement'],
                   deadline=0 if busy else deadline, attempt=uuid.uuid4().hex, outcome=None,
                   releases=int(busy), state='busy' if busy else 'queued')
        entries[key] = dict(row=dict(row, diagnostics=[]), source=None if busy else source)
    else:
        assert set(packet) == {'op', 'submission', 'attempt', 'digest'} and packet['attempt'] is None
        key, op = packet['submission'], packet['op']
        assert op in ('inspect', 'cancel')
        if key not in entries:
            row = dict(submission=key, digest=packet['digest'], state='unknown')
            if op == 'cancel':
                row.update(state='cancelled', placement=cfg['placement'], attempt=uuid.uuid4().hex,
                           deadline=0, releases=1, outcome=None, diagnostics=[])
                entries[key] = dict(row=row)
        else:
            row = entries[key]['row']
            assert packet['digest'] == row['digest']
            if row['state'] == 'queued' and op == 'cancel':
                row.update(state='cancelled', releases=1)
            elif row['state'] == 'queued' and mode in ('success', 'broken', 'bad-receipt'):
                finish(row, cfg, entries[key]['source'], mode == 'broken')
    ledger.write_bytes(encode(entries))
    if mode in ('drop', 'drop-busy'):
        return
    if mode == 'bad-receipt':
        row['check']['project']['manifest'] = '0' * 64
    sys.stdout.buffer.write(encode(row) + b'\n')


if __name__ == '__main__':
    exchange(Path(sys.argv[1]), sys.argv[2])
