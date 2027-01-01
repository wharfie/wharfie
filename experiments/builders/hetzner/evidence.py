"""Publish only immutable qualifications and bounded timing observations."""

import base64
import os
import tempfile

from dispatch import decode, encode, job_path, private
from hetzner import worker_export
from latency import native
from worker import regular, require, sha, withdrawal_requested


def directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    return private(path)


def write(path, value):
    """Atomic publication under the operator lock, including after a crash."""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(encode(value) + b'\n')
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def preserve(path, value):
    """The lock serializes all writers; a retry may only confirm the same bytes."""
    private(path.parent)
    if not withdrawal_requested(path):
        write(path, value)
        return
    info = path.lstat()
    data = encode(value) + b'\n'
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077
            and regular(path, len(data)) == data, 'conflicting private evidence')


def identity(host):
    """The portable service record excludes endpoint, paths and key material."""
    plan, mode, state = host.plan, host.mode, host.state
    public = base64.b64decode(plan['controllers'][mode].split()[1], validate=True)
    profile = state['registration']
    service = dict(kind='mi.builder.service.v1', kit=native.digest(plan['kitDigest']),
                   placement=profile['placement'], after=None, controllerKeyDigest=sha(public),
                   ledgerDigest=native.digest(state['ledgerDigest']),
                   worker=sha(profile['profile']['destination'].encode()),
                   profileDigest=sha(native.encode_sorted(profile)),
                   qualificationDigest=sha(native.encode_sorted(host.lease['qualifications'][mode])))
    if mode == 'seeded':
        cold = host.lease['modes']['cold']
        service.update(after=cold['registration']['placement'], afterLedgerDigest=cold['ledgerDigest'])
    return service


def select(value, keys):
    return {k: value[k] for k in keys.split()}


def retirement(host, drained, rows):
    status, pending = host.closed_controller
    root = directory(host.directory / 'evidence')
    retired = select(status, 'enabled unresolved capacity')
    retired['dispatcher'] = select(status['dispatcher'], 'current version revision installation builderProtocols')
    retired['grant'] = select(status['grant'], 'host state protocol recipe registrationDigest approvalDigest')
    require(pending == dict(kind='wharfie.builder.ssh.list', schemaVersion=1, jobs=[]), 'wrong native list')
    preserve(root / 'service.json', identity(host))
    preserve(root / 'retired.json', retired)
    preserve(root / 'list.json', pending)
    preserve(root / 'jobs.json', rows)
    # Revocation can supersede a previous drain. Neither record may be rewritten.
    name = 'revoked.json' if drained['state'] == 'revoked' else 'drained.json'
    preserve(root / name, select(drained, 'state placement outstanding last_receipt_expiry'))


def handoff(host, machine, save):
    lease, state = host.lease, host.state
    require(state.get('proof') == 'passed', 'need separate approved proof for this mode')
    plan, registration = host.plan, state['registration']
    builder, mi = host.checked('builder'), host.checked('mi')
    status = host.mi('status')
    require(status['enabled'] is True and status['grant']['host'] == plan['name']
            and status['grant']['state'] == 'active' and status['unresolved'] == []
            and status['grant']['registrationDigest'] == state['registrationDigest']
            and status['grant']['approvalDigest'] == state['grant']
            and status['capacity'] == dict(limit=2, held=0, queued=0, available=2),
            'need an active settled grant')
    preview = host.grant('preview')
    require(preview['digest'] == state['grant'] and preview['baseline'] == plan['revision'],
            'approved selection changed')
    host.check_pending()
    host.probe()
    root = directory(host.directory / 'evidence')
    service = identity(host)
    header = dict(kind=native.TRIAL, schemaVersion=1, environment='independent-host',
                  driver='marginal', mode=host.mode, slots=2, machine=native.digest(machine),
                  worker=service['worker'],
                  client=plan['builder_digest'], placement=registration['placement'],
                  registrationDigest=state['registrationDigest'], project=plan['project'],
                  image=registration['profile']['image'], seed=registration.get('seed'),
                  qualification=lease['qualifications'][host.mode], complete=False, edits=[])
    native.validate(header)
    # Journal the controller before the first header can survive a lost reply.
    if 'machine' not in lease:
        lease['machine'] = machine
        save()
    preserve(root / 'service.json', service)
    preserve(host.store / 'crew.json', dict(astra='fixture/tree0', opus='fixture/tree1'))
    preserve(root / 'qualification.json', header['qualification'])
    preserve(root / 'header.json', header)
    # Local operator metadata is deliberately separate from the trial.
    return dict(mode=host.mode, client=str(builder), mi=str(mi), repo=str(host.repo),
                HOME=str(host.directory), MI_HOME=str(host.store), pairedHome=str(host.paired),
                 TMPDIR=str(private(host.directory / 'tmp')), approvalDigest=state['grant'],
                 host=plan['name'], WHARFIE_BUILDER_TIMING='1', deadline=lease['deadline'],
                evidence=str(root), qualification=str(root / 'qualification.json'),
                header=str(root / 'header.json'), state=str(directory(root / 'state')),
                worker=str(directory(root / 'worker')))


def client_files(host, row, record, source, state):
    key = row['submission']
    plan = native.digest(record['plan_digest'])
    expected = dict(requestDigest=record['digest'], sourceDigest=source, planDigest=plan,
                    registrationDigest=host.state['registrationDigest'])
    for op, relative in [('plan', state / f'timing-plan-{plan}.json'),
                         ('check', job_path(state, key) / 'timing-check.json')]:
        trace = worker_export.sidecar(relative, 65536)
        if trace is None:
            continue
        # Validate all leaves, including fields optional on unsuccessful sends.
        native.exportable(dict(complete=False, edits=[{'native' if op == 'check' else 'plan': trace}]))
        native.intervals(trace, op, expected)
        require(isinstance(trace['spans'], list)
                and all(isinstance(span, list) and len(span) == 3 for span in trace['spans']),
                'invalid native spans')
        if op == 'check':
            cfg = host.state['registration']
            require(trace['submission'] == key and trace['attempt'] in (None, row['attempt'])
                    and trace['placement'] == cfg['placement'] and trace['image'] == cfg['profile']['image']
                    and trace['seed'] == cfg.get('seed') and trace['project'] == cfg['project']
                    and trace['loopback'] is False and native.integer(trace['slots']) == 2
                    and native.integer(trace['exitCode']) <= 3, 'wrong check observation')
            if trace['exitCode'] in (0, 2):
                success = trace['exitCode'] == 0
                # Check the sidecar against the protocol's exact receipt
                # fields even after revocation or expiry. This hash check
                # cannot certify a result or replace the live receipt.
                expected_check = dict(kind='wharfie.builder.check.v2', source=source, recipe=native.MARGINAL,
                                      target=native.TARGET, project=cfg['project'], image=cfg['profile']['image'],
                                      submission=key, digest=row['digest'], attempt=row['attempt'],
                                      exit_code=0 if success else 101, seed=cfg.get('seed'),
                                      fresh=False if success else None, reused_dependency='seed' in cfg)
                require(trace['attempt'] == row['attempt'] and row['state'] == 'complete'
                        and row['outcome'] == ('success' if success else 'compile-error')
                        and trace['receiptDigest'] == sha(native.encode_sorted(expected_check)),
                        'wrong check settlement')
            else:
                require(trace['receiptDigest'] is None, 'unexpected check receipt')
        yield relative.relative_to(state), trace


def await_publication(host):
    require(host.operator(host.ledger_script() + '''
import sys
sys.path.insert(0, '/opt/wharfie')
from worker_export import wait_for_writers
drained(root)
wait_for_writers(service)
print("true")
''') is True, 'publication check failed')


def export(host):
    """Run with the grant closed, both queues settled and the unit stopped."""
    data = host.operator(host.ledger_script() + '''
import sys
sys.path.insert(0, '/opt/wharfie')
from worker_export import collect
drained(root)
sys.stdout.buffer.write(collect(service))
''')
    rows, traces = worker_export.validate(host.directory, host.state['registration']['placement'], data)
    records = host.settlements(rows)
    root = directory(host.directory / 'evidence')
    state = private(private(host.paired / '.wharfie-builder') / 'ssh-v1')
    worker, client = directory(root / 'worker'), directory(root / 'state')
    if 'registrationDigest' in host.state:
        host.registration_digest()
    else:
        # A lost import can leave a local registration before first start.
        # Require the native parser to confirm canonical bytes in that case.
        require(not rows, 'jobs without a native registration pin')
        if withdrawal_requested(state / (host.state['registration']['placement'] + '.json')):
            host.state['registrationDigest'] = host.describe()['registrationDigest']
    for row in rows:
        key, attempt = row['submission'], row['attempt']
        raw = regular(private(job_path(state, key)) / 'request', 4 << 20)
        require(sha(raw) == row['digest'], 'wrong native request')
        source = sha(encode(decode(raw)['manifest']))
        for op in worker_export.POINTS:
            name = f'{attempt}-{op}.json'
            if name in traces:
                require(traces[name]['sourceDigest'] == source, 'wrong worker source')
                preserve(worker / name, traces[name])
        # bind() still needs the private job directory when a sidecar is absent.
        directory(job_path(client, key))
        for relative, trace in client_files(host, row, records[key], source, state):
            preserve(client / relative, trace)
    preserve(root / 'qualification.json', host.lease['qualifications'][host.mode])
    preserve(root / 'ingress.json', data['ingress'])
    return rows
