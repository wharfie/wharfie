"""Bounded wire format shared by the controller and the isolated worker."""

import base64
import json
import os
import re
import stat
import time

from artifact.receive import RECIPE as BUILD
from worker import (CHECK, DISPATCH, MARGINAL, MIB, REGISTERED, TARGET, regular, require, sha,
                    snapshot, unique, valid_limits, valid_project, withdrawal_requested)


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


def unpack(root, payload, profile, placement, *, project=None):
    require(len(payload) <= MAX_PACKET, 'oversized transfer')
    packet = decode(payload)
    receipt = packet['receipt']
    job = job_path(root, receipt['submission'])
    policy = REGISTERED if project is not None else DISPATCH
    plan, _ = snapshot(job, receipt, profile, placement, policy=policy, packet=packet, project=project)
    return job, packet, receipt, plan


def identity(plan, key, attempt):
    result = dict(source=sha(encode(plan['manifest'])), recipe=plan['recipe'],
                  target=TARGET, image=plan['profile']['image'], submission=key, attempt=attempt)
    if 'project' in plan:
        result['project'] = plan['project']
    return result


def check_kind(project):
    return 'wharfie.builder.check.v2' if project is not None else 'wharfie.builder.check.v1'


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
    if 'project' in plan:
        require(valid_project(plan['project']) and plan['recipe'] == MARGINAL
                and plan['policy'] == REGISTERED, 'wrong registered project or recipe')
    else:
        require(plan['recipe'] == CHECK, 'wrong check recipe')
    require(row['state'] == 'complete'
            and type(row.get('releases')) is int and row['releases'] == 1
            and row['outcome'] in ('success', 'compile-error') and isinstance(receipt, dict),
            'missing completed check')
    expected = identity(plan, row['submission'], row['attempt'])
    expected.update(kind=check_kind(plan.get('project')), digest=row['digest'], seed=plan.get('seed'))
    success = row['outcome'] == 'success'
    require(set(receipt) == set(expected) | {'exit_code', 'fresh', 'reused_dependency'}
            and all(receipt[k] == v for k, v in expected.items())
            and type(receipt['exit_code']) is int
            and receipt['exit_code'] == (0 if success else 101)
            and receipt['fresh'] is (False if success else None)
            and receipt['reused_dependency'] is ('seed' in plan),
            'wrong check identity or Cargo evidence')
    return receipt


def check_host_policy(config):
    """The ledger and the portable registration pin the same service fields."""
    require(isinstance(config, dict)
            and set(config) - {'seed', 'project'} == {'placement', 'slots', 'builds', 'profile'}
            and ('project' not in config or
                 (valid_project(config['project']) and config['builds'] is False)),
            'bad host policy')
    profile = config['profile']
    require(isinstance(config['placement'], str)
            and re.fullmatch('host-[a-z0-9][a-z0-9-]{0,79}', config['placement'])
            and isinstance(profile, dict) and valid_limits(profile)
            and isinstance(profile['destination'], str)
            and re.fullmatch(r'SHA256:([A-Za-z0-9+/]{43}|[0-9a-f]{64})', profile['destination'])
            and isinstance(profile['image'], str)
            and re.fullmatch('[0-9a-f]{64}', profile['image'])
            and ('seed' not in config or (isinstance(config['seed'], str)
                                          and re.fullmatch('[0-9a-f]{64}', config['seed'])))
            and profile['target'] == TARGET and type(config['builds']) is bool
            and type(config['slots']) is int and 1 <= config['slots'] <= 32,
            'bad host policy')


def capabilities(config, state):
    registered = 'project' in config
    recipe = MARGINAL if registered else CHECK
    greeting = dict(protocol=2 if registered else 1, state=state, architecture='x86_64', system='Linux',
                    target=TARGET, image=config['profile']['image'], recipe=recipe,
                    isolation='private-no-network-v1', rust='1.100.1', gcc='13.3.0',
                    cargo='1.100.1', glibc='2.39', slots=config['slots'], placement=config['placement'],
                    profile=config['profile'], seed=config.get('seed'),
                    recipes=[recipe, BUILD] if config['builds'] else [recipe])
    if registered:
        require(valid_project(config['project']) and config['builds'] is False, 'bad host policy')
        greeting['project'] = config['project']
    return greeting
