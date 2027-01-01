"""Bounded, source-free projection shared by the installed reader and operator."""

import os
import re
import stat
import time

from dispatch import decode, encode, job_path, private
from worker import OUTCOMES, regular, require, sha


MAX_UPLOADS = 128
MAX_JOBS = 2 * MAX_UPLOADS  # Include control-only fences when reconciling a failed run.
MAX_BYTES = 5 << 20
POINTS = {
    'admit': set('admit validated reserved admitted'.split()),
    'execute': set('dispatch snapshot verified claim claimed stage staged create created start dependencies '
                   'cargo diagnostic cargoFinished detached remove removed cleaned settled'.split()),
}


def ledger_digest(root):
    info = (private(root) / 'jobs.sqlite').lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid(),
            'wrong service ledger')
    return sha(encode([info.st_dev, info.st_ino]))


def uploads(root):
    path = private(root) / 'ingress'
    info = path.lstat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077, 'unsafe ingress journal')
    raw = regular(path, 65 * MAX_UPLOADS)
    require(re.fullmatch(rb'(?:[0-9a-f]{64}\n)*', raw), 'malformed ingress journal')
    return raw.decode('ascii').splitlines()


def sidecar(path, limit):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None  # observations are best-effort, including after a crash
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077, 'unsafe timing permissions')
    value = decode(regular(path, limit))
    require(isinstance(value, dict), 'invalid timing observation')
    return value


def validate(root, placement, data):
    rows, files = data['jobs'], data['worker']
    require(isinstance(rows, list) and len(rows) <= MAX_JOBS and isinstance(files, dict)
            and set(data) == {'jobs', 'worker', 'ingress'} and isinstance(data['ingress'], list)
            and len(data['ingress']) <= MAX_UPLOADS
            and all(re.fullmatch('[0-9a-f]{64}', key) for key in data['ingress']), 'invalid worker export')
    attempts = {}
    for row in rows:
        job_path(root, row['submission'])
        attempt = row['attempt']
        require(set(row) == set('submission attempt digest placement deadline state outcome releases'.split())
                and re.fullmatch('[0-9a-f]{32}', attempt) and attempt not in attempts
                and re.fullmatch('[0-9a-f]{64}', row['digest']) and row['placement'] == placement
                and type(row['deadline']) is int and 0 <= row['deadline'] < 2**63
                and row['state'] in ('complete', 'cancelled', 'expired', 'busy')
                and (row['deadline'] > 0 or row['state'] in ('cancelled', 'busy'))
                and (row['state'] != 'busy' or row['deadline'] == 0)
                and (row['outcome'] in OUTCOMES if row['state'] == 'complete' else row['outcome'] is None)
                and type(row['releases']) is int and row['releases'] == 1, 'invalid terminal row')
        attempts[attempt] = row
    for filename, trace in files.items():
        op = trace['operation']
        attempt = trace['attempt']
        require(isinstance(attempt, str) and attempt in attempts, 'unmatched worker timing')
        row = attempts[attempt]
        points = trace['pointsUs']
        require(op in POINTS and filename == f'{attempt}-{op}.json'
                and set(trace) == set('kind schemaVersion operation attempt submission requestDigest '
                                      'sourceDigest boot pointsUs'.split())
                and trace['kind'] == 'wharfie.builder.worker-timing'
                and type(trace['schemaVersion']) is int and trace['schemaVersion'] == 1
                and trace['submission'] == row['submission'] and trace['requestDigest'] == row['digest']
                and re.fullmatch('[0-9a-f]{64}', trace['sourceDigest'])
                and re.fullmatch('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', trace['boot'])
                and isinstance(points, dict) and points.keys() <= POINTS[op]
                and all(type(n) is int and 0 <= n < 2**63 for n in points.values()),
                'unexpected worker timing')
    return rows, files


def wait_for_writers(service):
    timing = private(service.root / 'timing')
    end = time.monotonic() + 5
    for attempt, in service.db.execute("""SELECT attempt FROM jobs WHERE state='complete'
            AND outcome IN ('success','compile-error') LIMIT ?""", (MAX_JOBS,)):
        require(re.fullmatch('[0-9a-f]{32}', attempt), 'bad attempt')
        while time.monotonic() < end:
            try:
                if (timing / (attempt + '-execute.json')).lstat().st_nlink == 1:
                    break
            except FileNotFoundError:
                pass
            time.sleep(.05)


def collect(service):
    # Called as builder after draining and stopping the service. Never walk
    # the tree, transfer a tarball or include arbitrary job columns.
    root = service.root
    timing = private(root / 'timing')
    rows = [dict(row) for row in service.db.execute(
        'SELECT submission,attempt,digest,placement,deadline,state,outcome,releases '
        'FROM jobs ORDER BY submission LIMIT ?', (MAX_JOBS + 1,))]
    data = dict(jobs=rows, worker={}, ingress=uploads(root))
    validate(root, service.placement, data)
    for row in rows:
        for op in POINTS:
            filename = f"{row['attempt']}-{op}.json"
            value = sidecar(timing / filename, 4096)
            if value is not None:
                data['worker'][filename] = value
    validate(root, service.placement, data)
    result = encode(data)
    require(len(result) <= MAX_BYTES, 'oversized timing export')
    return result
