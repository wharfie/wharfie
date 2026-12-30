"""Bounded wire format shared by the controller and the isolated worker."""

import base64
import json
import os
import re
import stat
import time

from artifact.receive import RECIPE as BUILD
from worker import (CHECK, DISPATCH, MIB, TARGET, regular, require, sha, snapshot, unique,
                    withdrawal_requested)


MAX_PACKET = 32 * MIB
MAX_REPLY = 256 * 1024


def encode(value):
    return json.dumps(value, separators=(',', ':'), allow_nan=False).encode()


def decode(data):
    return json.loads(data, object_pairs_hook=unique)


def private(path):
    meta = path.lstat()
    require(stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid()
            and meta.st_mode & 0o077 == 0, 'expected private directory')
    return path


def job_path(root, key):
    require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9-]{0,79}', key), 'bad submission')
    return root / ('job-' + re.sub('[A-Z]', lambda m: '_' + m[0].lower(), key))


def recording(root, key):
    job = private(job_path(private(root), key))
    data = regular(job / 'request', 4 * MIB)
    plan = decode(data)
    require(plan['policy'] == DISPATCH, 'recording was not authorized for transfer')
    receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission=key,
                   placement=plan['placement'], digest=sha(data), state='recorded')
    return job, receipt, plan


def pack(job, receipt, profile, placement):
    private(job / 'blobs')
    plan, source = snapshot(job, receipt, profile, placement, policy=DISPATCH)
    require(time.time() < plan['expires'], 'expired approval; inspect by key')
    request = regular(job / 'request', 4 * MIB)
    require(sha(request) == receipt['digest'] and not withdrawal_requested(job / 'cancelled'),
            'withdrawn or changed recording')
    data = encode(dict(request=request.decode(), receipt=receipt, blobs={
        sha(blob): base64.b64encode(blob).decode() for blob in source.values()}))
    require(len(data) <= MAX_PACKET, 'oversized transfer')
    return data


def unpack(root, payload, profile, placement):
    require(len(payload) <= MAX_PACKET, 'oversized transfer')
    packet = decode(payload)
    receipt = packet['receipt']
    job = job_path(root, receipt['submission'])
    plan, _ = snapshot(job, receipt, profile, placement, policy=DISPATCH, packet=packet)
    return job, packet, receipt, plan


def identity(plan, key, attempt):
    return dict(source=sha(encode(plan['manifest'])), recipe=plan['recipe'],
                target=TARGET, image=plan['profile']['image'], submission=key, attempt=attempt)


def check_diagnostics(plan, row):
    """Both transports carry only mapped errors from this attempt, never warnings."""
    events = row['diagnostics']
    require(isinstance(events, list) and len(events) <= 24, 'invalid diagnostics')
    source = sha(encode(plan['manifest']))
    for event in events:
        require(isinstance(event, dict)
                and set(event) == {'attempt', 'submission', 'digest', 'sourceDigest', 'message',
                                   'path', 'line', 'column', 'code'}
                and all(event[k] == row[k] for k in ('attempt', 'submission', 'digest'))
                and all(type(event[k]) is int and event[k] > 0 for k in ('line', 'column'))
                and (event['code'] is None or isinstance(event['code'], str) and len(event['code']) <= 64)
                and event['sourceDigest'] == source
                and isinstance(event['message'], str) and len(event['message']) <= 480
                and event['path'] in plan['manifest']['files'], 'stale diagnostic')
    if row['outcome'] == 'success' or 'check' in row:
        require(bool(events) == (row['outcome'] == 'compile-error'),
                'diagnostics disagree with check outcome')


def check_receipt(plan, row):
    """Validate the winning check after the controller has authenticated the reply."""
    receipt = row.get('check')
    require(plan['recipe'] == CHECK and row['state'] == 'complete'
            and type(row.get('releases')) is int and row['releases'] == 1
            and row['outcome'] in ('success', 'compile-error') and isinstance(receipt, dict),
            'missing completed check')
    expected = identity(plan, row['submission'], row['attempt'])
    expected.update(kind='wharfie.builder.check.v1', digest=row['digest'], seed=plan.get('seed'))
    success = row['outcome'] == 'success'
    require(set(receipt) == set(expected) | {'exit_code', 'fresh', 'reused_dependency'}
            and all(receipt[k] == v for k, v in expected.items())
            and type(receipt['exit_code']) is int
            and receipt['exit_code'] == (0 if success else 101)
            and receipt['fresh'] is (False if success else None)
            and receipt['reused_dependency'] is ('seed' in plan),
            'wrong check identity or Cargo evidence')
    return receipt


def capabilities(config, state):
    return dict(protocol=1, state=state, architecture='x86_64', system='Linux',
                target=TARGET, image=config['profile']['image'], recipe=CHECK,
                isolation='private-no-network-v1', rust='1.100.1', gcc='13.3.0',
                cargo='1.100.1', glibc='2.39', slots=config['slots'], placement=config['placement'],
                profile=config['profile'], seed=config.get('seed'),
                recipes=[CHECK, BUILD] if config['builds'] else [CHECK])
