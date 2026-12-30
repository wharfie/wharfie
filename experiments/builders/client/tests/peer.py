"""Pipe-only peer for cargo test. Real protocol-1 admission, synthetic Cargo evidence.

Never invoked by the installed binary. Never starts SSH, Docker or the daemon.
"""

from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from dispatch import (MAX_PACKET, MAX_REPLY, check_diagnostics, check_receipt,
                      decode, encode, identity, job_path, pack)
from supervisor import Supervisor


def settle(service, state, row, broken):
    key, attempt = row['submission'], row['attempt']
    plan = decode((job_path(state, key) / 'request').read_bytes())
    receipt = identity(plan, key, attempt)
    receipt.update(kind='wharfie.builder.check.v1', digest=row['digest'],
                   exit_code=101 if broken else 0, fresh=None if broken else False,
                   seed=plan.get('seed'), reused_dependency='seed' in plan)
    service.ledger.claim(key, attempt)
    if broken:
        event = dict(submission=key, digest=row['digest'], attempt=attempt,
                     sourceDigest=receipt['source'], path='src/new.rs',
                     line=1, column=9, code='E0599', message='no such method')
        service.db.execute('INSERT INTO diagnostics VALUES(?,?)', (attempt, encode(event)))

    def publish(db, winner):
        db.execute('UPDATE payloads SET receipt=?,expires=? WHERE attempt=?',
                   (encode(receipt), winner['deadline'] + 86400, attempt))

    service.ledger.settle(key, attempt, 'compile-error' if broken else 'success',
                          stopped=True, publish=publish)
    result = service.inspect(key, row['digest'])
    check_diagnostics(plan, result)
    check_receipt(plan, result)
    return result


def exchange(state, mode):
    root = state / 'service'
    if not root.exists():
        root.mkdir(mode=0o700)
        cfg = decode((state / 'host-forge.json').read_bytes())['config']
        config = {k: cfg[k] for k in ('placement', 'profile', 'slots', 'builds', 'seed') if k in cfg}
        (root / 'config.json').write_bytes(encode(config))
        service = Supervisor(root, initialize=True)
    else:
        service = Supervisor(root)
    service.tick()
    cap = service.status()
    if mode == 'policy':
        cap['slots'] += 1
    greeting = encode(cap)
    if mode == 'oversized-greeting':
        greeting = greeting.ljust(8192)
    if mode == 'duplicate-greeting':
        greeting = b'{"protocol":1,' + greeting[1:]
    output = sys.stdout.buffer
    output.write(greeting + b'\n')
    output.flush()
    data = sys.stdin.buffer.read(MAX_PACKET + 2)
    if mode == 'probe':
        assert not data
        return
    assert data.endswith(b'\n') and len(data) <= MAX_PACKET + 1
    body = decode(data)
    if 'op' not in body:
        receipt = body['receipt']
        job = job_path(state, receipt['submission'])
        assert data[:-1] == pack(job, receipt, cap['profile'], cap['placement'])
        assert set(decode(body['request'])['manifest']['files']) == {
            'Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/app.json', 'src/new.rs'}
        result = service.admit(data[:-1])
        if mode == 'drop':
            return
    else:
        assert set(body) == {'submission', 'attempt', 'digest', 'op'} and body['attempt'] is None
        result = service.inspect(body['submission'], body['digest'], body['op'] == 'cancel')
        if mode in ('success', 'broken'):
            result = settle(service, state, result, mode == 'broken')
    reply = encode(result)
    if mode == 'duplicate':
        reply = b'{"state":"unknown",' + reply[1:]
    if mode == 'oversized':
        reply = reply.ljust(MAX_REPLY)
    output.write(reply + (b'' if mode == 'truncated' else b'\n'))
    if mode == 'trailing':
        output.write(b'x')
    output.flush()
    if mode == 'status':
        sys.exit(17)
    if mode == 'hang':
        time.sleep(20)


if __name__ == '__main__':
    exchange(Path(sys.argv[1]), sys.argv[2])
