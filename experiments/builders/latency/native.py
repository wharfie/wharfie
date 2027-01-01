"""Offline join and comparison for registered native checks. Never launches a job."""

import argparse
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dispatch import decode, encode, job_path, private
from worker import MARGINAL, TARGET, regular, require, sha, valid_project


TRIAL = 'wharfie.builder.native-trial'
HASHES = ('planDigest', 'registrationDigest', 'sourceDigest', 'requestDigest')
WASTE = ('idle', 'retention', 'cancelled', 'failed')
OTHER = ('storage', 'network', 'logs')


def read(path):
    return decode(regular(path, 16 << 20))


def integer(n, positive=False):
    require(type(n) is int and int(positive) <= n < 2**63, 'invalid or missing counter')
    return n


def digest(s):
    require(isinstance(s, str) and re.fullmatch('[0-9a-f]{64}', s), 'invalid digest')
    return s


def version(value, kind):
    require(value['kind'] == kind and integer(value['schemaVersion']) == 1, 'wrong evidence version')


def optional(path):
    try:
        return read(path)
    except FileNotFoundError:
        return None


def fields(value, allowed):
    # Binding produces a new private file. Refuse to carry unrecognized
    # payloads (in particular, a full CLI event with compiler messages).
    require(isinstance(value, dict) and value.keys() <= set(allowed.split()), 'unexpected evidence fields')


def trial_size(trial):
    rows = trial['edits']
    require(isinstance(rows, list) and len(rows) <= 404 and (rows or trial['complete'] is False),
            'invalid trial size')


def exportable(trial):
    fields(trial, 'kind schemaVersion mode environment driver machine worker client registrationDigest '
                  'placement slots seed image project qualification complete edits')
    require(type(trial['complete']) is bool, 'invalid completion marker')
    for row in trial['edits']:
        fields(row, 'tree edit startUs completionUs diagnosticUs queueUs cpuUs maxRssBytes '
                    'submission attempt planDigest registrationDigest sourceDigest requestDigest '
                    'state releases exitCode certified stale outcome check native plan admit execute')
        for key in ('plan', 'native'):
            trace = row.get(key)
            if trace is None:
                continue
            common = ('kind schemaVersion operation planDigest registrationDigest sourceDigest '
                      'requestDigest elapsedUs spans truncated inspections sentBytes receivedBytes '
                      'cpuUs childCpuUs maxRssBytes')
            fields(trace, common + ('' if key == 'plan' else
                   ' submission attempt placement slots image seed project loopback receiptDigest diagnosticDigest exitCode'))
            for counter in ('cpuUs', 'childCpuUs', 'maxRssBytes', 'inspections', 'sentBytes', 'receivedBytes'):
                if counter in trace:
                    integer(trace[counter])
            if key == 'native':
                require(type(trace['loopback']) is bool, 'invalid endpoint observation')
                if trace.get('diagnosticDigest') is not None:
                    digest(trace['diagnosticDigest'])
            for name, _, _ in trace['spans']:
                require(name in ('approval', 'capture', 'stage', 'submit', 'inspect', 'ssh_spawn', 'auth_greeting',
                                 'verify_greeting', 'packet', 'transfer', 'ack', 'reply', 'ssh_exit',
                                 'validate', 'remember', 'diagnostic', 'poll_delay', 'delivery'),
                        'unknown client timing label')
        for key in ('admit', 'execute'):
            trace = row.get(key)
            if trace is None:
                continue
            fields(trace, 'kind schemaVersion operation attempt submission requestDigest sourceDigest boot pointsUs')
            version(trace, 'wharfie.builder.worker-timing')
            require(trace['operation'] == key
                    and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', trace['boot'])
                    and all(trace[k] == row[k] for k in ('attempt', 'submission', 'requestDigest', 'sourceDigest')),
                    'wrong worker observation')
            fields(trace['pointsUs'], 'admit validated reserved admitted' if key == 'admit' else
                   'dispatch snapshot verified claim claimed stage staged create created start dependencies '
                   'cargo diagnostic cargoFinished detached remove removed cleaned settled')
            for point in trace['pointsUs'].values():
                integer(point)


def bind(trial, state, worker=None):
    """On the analysis machine, join only sidecars, never source or raw event logs."""
    version(trial, TRIAL)
    trial_size(trial)
    if worker:
        private(worker)
    # A later preview of the same approval replaces the plan sidecar. A
    # post-run directory join cannot recover two observations from one file.
    plans = set()
    for edit in trial['edits']:
        job = job_path(private(state), edit['submission'])
        key = digest(edit['planDigest'])
        require(key not in plans, 'ambiguous repeated plan observation')
        plans.add(key)
        try:
            edit['native'] = optional(private(job) / 'timing-check.json')
        except FileNotFoundError:
            edit['native'] = None
        edit['plan'] = optional(state / f'timing-plan-{key}.json')
        attempt = edit['attempt']
        require(re.fullmatch('[0-9a-f]{32}', attempt), 'bad attempt')
        for phase in ('admit', 'execute'):
            edit[phase] = optional(worker / f'{attempt}-{phase}.json') if worker else None
    exportable(trial)
    return trial


def intervals(trace, op, edit):
    version(trace, 'wharfie.builder.native-timing')
    require(trace['operation'] == op and all(trace[k] == digest(edit[k]) for k in HASHES),
            'wrong approval or registration')
    elapsed = integer(trace['elapsedUs'], True)
    require(len(trace['spans']) <= 1024 and type(trace['truncated']) is bool, 'bad span count')
    groups = {}
    for name, start, end in trace['spans']:
        require(integer(start) <= integer(end) <= elapsed, 'span outside native operation')
        groups.setdefault(name, []).append((start, end))
    return groups


def union(spans):
    total = last = 0
    for start, end in sorted(spans):
        total += max(0, end - max(last, start))
        last = max(end, last)
    return total


def worker_times(edit, broken, feedback_budget, transport):
    if not edit.get('admit') or not edit.get('execute'):
        return {}
    points = {}
    for op in ('admit', 'execute'):
        trace = edit[op]
        version(trace, 'wharfie.builder.worker-timing')
        require(trace['operation'] == op and trace['boot'] and trace['boot'] == edit['admit']['boot']
                and all(trace[k] == edit[k] for k in ('submission', 'attempt', 'requestDigest', 'sourceDigest')),
                'wrong worker sample or clock')
        require(not points.keys() & trace['pointsUs'].keys(), 'repeated worker boundary')
        points.update(trace['pointsUs'])
    # The next thread can observe the committed row before the admitting
    # thread samples its return. Never count that overlap as negative queue.
    paths = [('admit', 'validated', 'reserved', 'admitted'),
             ('reserved', 'dispatch', 'snapshot', 'verified', 'claim', 'claimed', 'stage', 'staged',
              'create', 'created', 'start', 'dependencies', 'cargo', *(['diagnostic'] if broken else []),
              'cargoFinished', 'detached', 'remove', 'removed', 'cleaned', 'settled')]
    for path in paths:
        values = [integer(points[label]) for label in path]
        require(sorted(values) == values, 'worker timing out of order')
    cargo = points['cargoFinished'] - points['cargo']
    queue = max(0, points['dispatch'] - points['admitted'])
    # Cleanup precedes the commit visible to the client. The worker can
    # sample 'settled' a little later, after returning from that commit.
    check = edit.get('native')
    elapsed = edit.get('completionUs')
    budget = check['elapsedUs'] if check else elapsed
    service = points['settled'] - points['admit']
    require(('diagnostic' in points) == broken
            and cargo > 0
            and (budget is None or max(points['admitted'], points['cleaned']) - points['admit'] <= budget)
            and (elapsed is None or service <= elapsed),
            'worker interval outside client check')
    if transport:
        # The first request byte is a conservative lower bound on admission.
        # SSH teardown and validation happen after receiving the whole reply.
        start, ack, reply = transport
        require(points['admitted'] - points['admit'] <= ack - start
                and points['cleaned'] - points['admit'] <= reply - start,
                'worker interval outside SSH exchanges')
    if broken and feedback_budget is not None:
        require(points['diagnostic'] - points['admit'] <= feedback_budget,
                'feedback predates worker diagnostic')
    return dict(cargoUs=cargo, workerQueueUs=queue, serviceUs=service,
                outsideServiceUs=elapsed - service if elapsed is not None else None,
                admissionUs=points['admitted'] - points['admit'],
                workerValidationUs=points['validated'] - points['admit'],
                dispatchToClaimUs=points['claimed'] - points['dispatch'],
                workerStageUs=points['staged'] - points['stage'],
                createUs=points['created'] - points['create'],
                launchUs=points['dependencies'] - points['created'],
                dependenciesUs=points['cargo'] - points['dependencies'],
                cargoDiagnosticUs=points['diagnostic'] - points['cargo'] if broken else None,
                terminationUs=points['detached'] - points['cargoFinished'],
                removeUs=points['removed'] - points['remove'],
                sourceCleanupUs=points['cleaned'] - points['removed'],
                settlementUs=points['settled'] - points['cleaned'],
                cleanupUs=points['settled'] - points['cargoFinished'],
                orchestrationUs=elapsed - cargo if elapsed is not None else None)


def exchanges(spans, inspections):
    # A non-truncated successful check records these phases once per SSH
    # exchange. A union of only the surviving spans would understate the cost.
    opening = ('ssh_spawn', 'auth_greeting', 'verify_greeting', 'packet', 'transfer')
    require(len(spans.get('submit', [])) == len(spans.get('delivery', [])) == len(spans.get('ack', [])) == 1
            and len(spans.get('inspect', [])) == len(spans.get('reply', [])) == inspections
            and all(len(spans.get(k, [])) == inspections + 1
                    for k in (*opening, 'ssh_exit', 'validate', 'remember')),
            'missing or repeated native operation')
    calls = spans['submit'] + spans['inspect']
    responses = spans['ack'] + spans['reply']
    previous = 0
    for i, (start, end) in enumerate(calls):
        bounds = [previous, start]
        for phase in opening:
            bounds.extend(spans[phase][i])
        bounds.extend((*responses[i], *spans['ssh_exit'][i], *spans['validate'][i], end, *spans['remember'][i]))
        require(bounds == sorted(bounds), 'invalid exchange timing')
        previous = bounds[-1]
    require(previous <= spans['delivery'][0][0], 'delivery before final inspection')
    return calls


def client_times(edit, plan, native, spans):
    # Operations run serially on one thread. Recapture is nested in staging,
    # and exchange subphases are nested in submit/inspect. Report both views
    # without charging a nested interval twice.
    def duration(*labels):
        if all(spans.get(label) for label in labels):
            return union(s for label in labels for s in spans[label])
        return None

    # An implicit approval can have the preview's digest when both commands
    # start in the same Unix second. Require the actual saved-plan read.
    approvals, captures, stages = (spans.get(k, []) for k in ('approval', 'capture', 'stage'))
    require(len(approvals) <= 1 and len(stages) <= 1, 'repeated approval or staging')
    if approvals and captures:
        require(approvals[0][1] <= captures[0][0], 'late approval read')
    # A check with one mapped error also captures the current tree before
    # emitting it. Never let that read substitute for a staging capture.
    expected = 3 if spans.get('diagnostic') else 2
    staged = bool(stages) and len(captures) == expected
    if staged:
        require(captures[0][1] <= stages[0][0] <= captures[1][0]
                and captures[1][1] <= stages[0][1] <= spans['submit'][0][0],
                'missing recapture during staging')
    result = dict(checkUs=native['elapsedUs'], approvalUs=duration('approval'),
                  captureStageUs=duration('capture', 'stage') if staged else None,
                  submitUs=duration('submit'), inspectUs=duration('inspect'),
                  sshSpawnUs=duration('ssh_spawn'), greetingValidationUs=duration('verify_greeting'),
                  packetUs=duration('packet'), transferUs=duration('transfer'),
                  ackUs=duration('ack'), inspectionReplyUs=duration('reply'),
                  sshExitUs=duration('ssh_exit'), validationUs=duration('validate'),
                  reconciliationUs=duration('remember'), deliveryUs=duration('delivery'),
                  sentBytes=native['sentBytes'], receivedBytes=native['receivedBytes'])
    if plan and not plan['truncated']:
        result['planUs'] = plan['elapsedUs']
        if edit.get('completionUs') is not None:
            result['outsideNativeUs'] = edit['completionUs'] - plan['elapsedUs'] - native['elapsedUs']
    if spans.get('diagnostic'):
        result['nativeDiagnosticUs'] = spans['diagnostic'][0][1]
    return result


def sample(edit, mode, header):
    key = edit['submission']
    require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9-]{0,79}', key)
            and re.fullmatch('[0-9a-f]{32}', edit['attempt']), 'bad identity')
    for field in HASHES:
        digest(edit[field])
    broken = integer(edit['edit']) % 2 == 0
    expected = 2 if broken else 0
    code = integer(edit['exitCode'])
    require(code == expected and edit['certified'] is True and edit['stale'] is False
            and edit['outcome'] == ('compile-error' if broken else 'success')
            and edit['registrationDigest'] == header['registrationDigest'], 'not a useful certified edit')
    receipt = edit['check']
    # Use the same exact registered check contract, with the independently
    # supplied source hash (the manifest itself stays in the private spool).
    expected_check = dict(kind='wharfie.builder.check.v2', source=edit['sourceDigest'], recipe=MARGINAL,
                          project=header['project'], image=header['image'], target=TARGET,
                          submission=key, digest=edit['requestDigest'], attempt=edit['attempt'],
                          exit_code=101 if broken else 0, seed=header['seed'],
                          fresh=None if broken else False, reused_dependency=mode == 'seeded')
    require(encode_sorted(receipt) == encode_sorted(expected_check)
            and edit['state'] == 'complete' and integer(edit['releases']) == 1,
            'wrong receipt, freshness, dependency reuse or release')
    # A lost dispatcher clock cannot be reconstructed from the native
    # sidecars. Retain the other evidence, but paired() will not qualify it.
    elapsed = edit.get('completionUs')
    if elapsed is not None:
        integer(elapsed, True)
    if edit.get('startUs') is not None:
        integer(edit['startUs'])
    queue = edit.get('queueUs')
    if queue is not None:
        integer(queue)
        require(elapsed is None or queue < elapsed, 'invalid dispatcher queue')
    diagnostic = edit.get('diagnosticUs')
    feedback_budget = diagnostic
    if broken and diagnostic is not None:
        require((queue or 0) < integer(diagnostic, True) and (elapsed is None or diagnostic <= elapsed),
                'invalid feedback timing')
    else:
        require(diagnostic is None, 'unexpected diagnostic on fix')
    metrics = dict(completionUs=elapsed, diagnosticUs=diagnostic, queueUs=queue)
    for label in ('cpuUs', 'maxRssBytes'):
        if edit.get(label) is not None:
            metrics[label] = integer(edit[label], True)
    native, plan = edit.get('native'), edit.get('plan')
    # The dispatcher waits for a permit, runs plan, then launches check.
    # Each native invocation has its own elapsed-time origin.
    prefix = queue or 0
    measured_plan = None
    transport = None
    if plan is not None:
        captures = intervals(plan, 'plan', edit)
        offline = ('inspections', 'sentBytes', 'receivedBytes', 'childCpuUs')
        require(captures.keys() <= {'capture'} and all(plan[k] == 0 for k in offline if k in plan),
                'nonlocal plan observation')
        reads = captures.get('capture', [])
        if not plan['truncated'] and len(reads) == 2:
            require(reads[0][1] <= reads[1][0], 'overlapping plan captures')
            if all(k in plan for k in offline):
                measured_plan = plan
        prefix += plan['elapsedUs']
        require(elapsed is None or prefix < elapsed, 'missing time after plan')
    if native is not None:
        spans = intervals(native, 'check', edit)
        require(native['submission'] == key and native['attempt'] == edit['attempt']
                and integer(native['exitCode']) == code and native['receiptDigest'] == sha(encode_sorted(receipt))
                and integer(native['slots']) == 2 and all(native[k] == header[k] for k in
                                                 ('placement', 'image', 'seed', 'project'))
                and (native['loopback'] is False or header['environment'] == 'hosted-loopback'),
                'native result or immutable worker mismatch')
        require(elapsed is None or prefix + native['elapsedUs'] <= elapsed, 'missing native execution time')
        if not native['truncated']:
            calls = exchanges(spans, integer(native['inspections'], True))
            sent = spans['transfer'][0][0]
            transport = sent, spans['ack'][0][1], spans['reply'][-1][1]
            require(len(spans.get('diagnostic', [])) == int(broken), 'missing or repeated native diagnostic')
            metrics['pollDelayUs'] = union(spans.get('poll_delay', []))
            metrics['sshUs'] = union(calls)
            metrics['authGreetingUs'] = union(spans['auth_greeting'])
            metrics.update(client_times(edit, measured_plan, native, spans))
            if broken:
                emitted, flushed = spans['diagnostic'][0]
                following = spans['inspect'][1:] + spans['delivery']
                observed = next((i for i in range(len(spans['reply']))
                                 if spans['remember'][i + 1][1] <= emitted <= flushed <= following[i][0]), None)
                require(observed is not None and (diagnostic is None or diagnostic >= prefix + emitted),
                        'invalid native feedback time')
                if metrics['captureStageUs'] is not None:
                    start, end = spans['capture'][2]
                    require(spans['remember'][observed + 1][1] <= start <= end <= emitted,
                            'misplaced diagnostic source check')
                # Admission through diagnostic must fit inside submit through
                # the inspection that supplied it, regardless of reviewer delay.
                feedback_budget = spans['reply'][observed][1] - sent
        metrics['inspections'] = integer(native['inspections'], True)
        metrics['transferBytes'] = integer(native['sentBytes'], True) + integer(native['receivedBytes'], True)
        if plan and all(t.get(k) is not None for t in (native, plan)
                        for k in ('cpuUs', 'childCpuUs', 'maxRssBytes')):
            require(all(integer(t['childCpuUs']) <= integer(t['cpuUs'], True) for t in (native, plan)),
                    'child CPU exceeds native total')
            metrics['nativeCpuUs'] = integer(native['cpuUs'], True) + integer(plan['cpuUs'], True)
            if 'cpuUs' in metrics:
                require(metrics['cpuUs'] >= metrics['nativeCpuUs'], 'laptop CPU excludes native work')
            if 'maxRssBytes' in metrics:
                require(metrics['maxRssBytes'] >= max(integer(t['maxRssBytes'], True) for t in (plan, native)),
                        'laptop RSS excludes native work')
    metrics.update(worker_times(edit, broken, feedback_budget, transport))
    return metrics


def encode_sorted(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()


def validate(trial):
    version(trial, TRIAL)
    mode = trial['mode']
    require(mode in ('cold', 'seeded') and trial['environment'] in ('hosted-loopback', 'independent-host')
            and trial['driver'] in ('native', 'marginal') and integer(trial['slots']) == 2
            and valid_project(trial['project']) and re.fullmatch('host-[a-z0-9-]{1,80}', trial['placement']),
            'invalid registered trial')
    for field in ('machine', 'client', 'worker', 'registrationDigest', 'image'):
        digest(trial[field])
    require(trial['environment'] != 'independent-host' or trial['machine'] != trial['worker'],
            'independent trial on the same machine')
    if mode == 'cold':
        require(trial['seed'] is None, 'unexpected cold seed')
    else:
        digest(trial['seed'])
    qualification = dict(image=trial['image'], project=trial['project'])
    if mode == 'seeded':
        qualification['seed'] = trial['seed']
    require(trial['qualification'] == qualification, 'missing matching offline qualification')
    rows = trial['edits']
    trial_size(trial)
    # A supplied bound file is still evidence, not a trusted validation
    # result. Apply the same sidecar and label rules as a directory join.
    exportable(trial)
    for field in ('attempt', 'submission'):
        require(len({r[field] for r in rows}) == len(rows), 'duplicate observation')
    result, approvals, requests = {}, {}, {}
    for row in rows:
        cell = integer(row['tree']), integer(row['edit'])
        require(cell not in result and cell[0] < 2 and cell[1] < 202, 'invalid edit sequence')
        result[cell] = sample(row, mode, trial)
        identity = row['requestDigest'], row['sourceDigest']
        require(approvals.setdefault(row['planDigest'], identity) == identity, 'conflicting plan identity')
        require(requests.setdefault(row['requestDigest'], row['sourceDigest']) == row['sourceDigest'],
                'conflicting request source')
    return result


def paired(trial, min_pairs=5):
    rows = trial['edits']
    if len(rows) % 4 or len(rows) < 4 * (min_pairs + 1) or trial.get('complete') is not True:
        return False
    # The tree/pair comment distinguishes real edits even if a driver
    # mistakenly launches fresh IDs against the same checkout twice.
    require(len({r['sourceDigest'] for r in rows}) == len(rows), 'repeated source in paired workload')
    return concurrent(rows)


def concurrent(rows):
    cells = {(r['tree'], r['edit']): r for r in rows}
    prior = 0
    for i in range(len(rows) // 2):
        if not all((tree, i) in cells for tree in (0, 1)):
            return False
        pair = [cells[tree, i] for tree in (0, 1)]
        if any(r.get('startUs') is None or r.get('completionUs') is None for r in pair):
            return False
        finishes = [integer(r['startUs']) + integer(r['completionUs'], True) for r in pair]
        require(prior <= min(r['startUs'] for r in pair)
                and max(r['startUs'] for r in pair) < min(finishes), 'serial or out-of-order edits')
        prior = max(finishes)
    return True


def warm_cargo_overlaps(rows):
    # Request intervals include the FIFO and reviewer delivery. Even a
    # completely serial worker can have two requests outstanding at once.
    if not all(r.get('admit') and r.get('execute') for r in rows):
        return None
    if len({r['execute']['boot'] for r in rows}) != 1:
        return None
    pairs = {}
    for row in rows:
        pairs.setdefault(row['edit'], []).append(row)
    prior = count = 0
    for index, pair in sorted(pairs.items()):
        # Both results must precede the next launch. Cleanup precedes
        # publication; the post-commit 'settled' sample can lag delivery.
        require(prior <= min(r['admit']['pointsUs']['admit'] for r in pair),
                'worker edits out of order')
        points = [r['execute']['pointsUs'] for r in pair]
        prior = max(p['cleaned'] for p in points)
        if index >= 2 and len(pair) == 2:
            overlap = min(p['cargoFinished'] for p in points) - max(p['cargo'] for p in points)
            if overlap > 0:
                # Both compilers must fit inside their respective requests
                # after FIFO. Compare durations on the two independent clocks.
                if all(r.get(k) is not None for r in pair for k in ('startUs', 'completionUs', 'queueUs')):
                    start = max(r['startUs'] + r['queueUs'] for r in pair)
                    end = min(r['startUs'] + r['completionUs'] for r in pair)
                    require(overlap <= end - start, 'Cargo overlap exceeds concurrent request time')
                count += 1
    return count


def stats(values):
    if not values or None in values:
        return None
    ordered = sorted(values)
    return {f'p{p}': ordered[(p * len(values) - 1) // 100] for p in (50, 90)}


def summarize(cells):
    fields = ('diagnosticUs', 'completionUs', 'queueUs', 'workerQueueUs', 'orchestrationUs',
              'cargoUs', 'dependenciesUs', 'createUs', 'cleanupUs', 'admissionUs', 'sshUs',
              'authGreetingUs', 'pollDelayUs', 'inspections', 'transferBytes', 'cpuUs',
              'nativeCpuUs', 'maxRssBytes', 'planUs', 'checkUs', 'outsideNativeUs', 'approvalUs', 'captureStageUs',
              'submitUs', 'inspectUs', 'sshSpawnUs', 'greetingValidationUs', 'packetUs', 'transferUs',
              'ackUs', 'inspectionReplyUs', 'sshExitUs', 'validationUs', 'reconciliationUs', 'deliveryUs',
              'sentBytes', 'receivedBytes', 'nativeDiagnosticUs', 'serviceUs', 'outsideServiceUs',
              'workerValidationUs', 'dispatchToClaimUs', 'workerStageUs', 'launchUs', 'cargoDiagnosticUs',
              'terminationUs', 'removeUs', 'sourceCleanupUs', 'settlementUs')
    broken_only = ('diagnosticUs', 'nativeDiagnosticUs', 'cargoDiagnosticUs')
    return {field: stats([row.get(field) for (_, i), row in cells.items()
                          if field not in broken_only or i % 2 == 0]) for field in fields}


def cost(trial, bill):
    if bill is None:
        return None
    version(bill, 'wharfie.builder.native-billing')
    require(bill['trial'] == sha(encode_sorted(trial)) and bill['currency'] == 'USD'
            and bill['evidence'] == 'observed' and digest(bill['invoiceDigest'])
            and set(bill['wasteMicros']) == set(WASTE)
            and set(bill['computeMicros']) == {r['submission'] for r in trial['edits']},
            'incomplete or unrelated bill')
    total = sum(integer(n) for part in ('computeMicros', 'wasteMicros') for n in bill[part].values())
    require(total == integer(bill['totalComputeMicros'], True), 'unallocated compute charges')
    if bill.get('otherMicros') is not None:
        require(set(bill['otherMicros']) == set(OTHER), 'incomplete noncompute charges')
        for value in bill['otherMicros'].values():
            integer(value)
    return total


def sources(trial):
    return {(r['tree'], r['edit']): r['sourceDigest'] for r in trial['edits']}


def reference(trial, baseline):
    if baseline is None:
        return None, False
    version(baseline, 'wharfie.builder.limited-local')
    require(baseline['machine'] == trial['machine'] and baseline['project'] == trial['project']
            and integer(baseline['jobs']) == integer(baseline['worktrees']) == 2 and baseline['recipe'] == MARGINAL
            and baseline['evidence'] == 'observed' and sources(baseline) == sources(trial)
            and len(baseline['edits']) == len(trial['edits']), 'not a comparable limited-local reference')
    local = {(integer(r['tree']), integer(r['edit'])): r for r in baseline['edits']}
    cpu, matched = 0, True
    for row in trial['edits']:
        ref = local[row['tree'], row['edit']]
        if ref.get('cpuUs') is None:
            cpu = None
        else:
            used = integer(ref['cpuUs'], True)
            if row['edit'] >= 2 and cpu is not None:
                cpu += used
        expected = ref.get('diagnosticDigest')
        observed = (row.get('native') or {}).get('diagnosticDigest')
        if row['edit'] % 2:
            require(expected is None and observed is None, 'diagnostic on fix')
        elif expected is None or observed is None:
            matched = False
        else:
            require(digest(expected) == observed, 'not the intended diagnostic')
    return (cpu if concurrent(baseline['edits']) else None), matched


def report(trials, bills=None, baseline=None):
    require(len(trials) <= 2, 'expected one trial per mode')
    result = dict(kind='wharfie.builder.native-report', schemaVersion=1, qualification='pending', modes={})
    ready = len(trials) == 2
    observed = set()
    for trial in trials:
        cells = validate(trial)
        mode = trial['mode']
        require(mode not in result['modes'], 'repeated mode')
        ids = {r[k] for r in trial['edits'] for k in ('attempt', 'submission', 'planDigest', 'requestDigest')}
        require(not ids & observed, 'reused observation across modes')
        observed.update(ids)
        if trial is not trials[0]:
            first = trials[0]
            require(all(trial[k] == first[k] for k in ('machine', 'worker', 'client', 'project', 'image',
                                                        'environment', 'driver'))
                    and trial['placement'] != first['placement']
                    and trial['registrationDigest'] != first['registrationDigest'],
                    'mixed trial or reused registration')
            if paired(trial, 0) and paired(first, 0):
                require(sources(first) == sources(trial), 'different edits across modes')
        warm = {k: row for k, row in cells.items() if k[1] >= 2}
        detail = dict(trial=sha(encode_sorted(trial)), environment=trial['environment'], driver=trial['driver'],
                      samples=len(cells), initial=summarize({k: v for k, v in cells.items() if k[1] < 2}),
                      warm=summarize(warm), warmCargoOverlaps=warm_cargo_overlaps(trial['edits']), targets=None)
        result['modes'][mode] = detail
        complete = paired(trial)
        if trial['environment'] != 'independent-host':
            ready = False
            continue
        # Missing clocks or an incomplete sequence cannot erase a bill.
        # Keep the allocation visible without crediting any useful edits.
        bill = (bills or {}).get(mode)
        total = cost(trial, bill)
        detail['bill'] = sha(encode_sorted(bill)) if bill else None
        detail['computeMicros'] = None if total is None else dict(
            total=total, useful=sum(bill['computeMicros'].values()), **bill['wasteMicros'])
        detail['otherMicros'] = bill.get('otherMicros') if bill else None
        detail['computeMicrosPerUsefulEdit'] = None
        if trial['driver'] != 'marginal' or not complete or not detail['warmCargoOverlaps']:
            ready = False
            continue
        local, matched = reference(trial, baseline)
        detail['baseline'] = sha(encode_sorted(baseline)) if baseline else None
        remote = (sum(r['cpuUs'] for r in warm.values())
                  if detail['warm']['cpuUs'] and detail['warm']['nativeCpuUs'] else None)
        # A direct check can have the same digest as a preview. Without
        # explicit approval and a measured snapshot it cannot earn credit.
        priced = total is not None and matched and all(
            detail[cohort][field] is not None for cohort in ('initial', 'warm')
            for field in ('planUs', 'approvalUs', 'captureStageUs', 'diagnosticUs'))
        detail['computeMicrosPerUsefulEdit'] = total / len(cells) if priced else None
        detail['meanWarmCpuUs'] = remote / len(warm) if remote else None
        detail['meanLimitedLocalCpuUs'] = local / len(warm) if local else None
        detail['cpuReduction'] = 1 - remote / local if remote and local else None
        def target(field, limit):
            data = detail['warm'][field]
            return data['p90'] <= limit if data else None
        feedback = matched and detail['warm']['captureStageUs'] is not None
        detail['targets'] = dict(diagnostic=target('diagnosticUs', 5_000_000) if feedback else None,
                                 completion=target('completionUs', 10_000_000),
                                 stretch=target('orchestrationUs', 2_000_000),
                                 cpu=remote * 5 <= local if remote and local else None,
                                 compute=total <= 50_000 * len(cells) if priced else None)
        ready &= (all(detail['initial'].values()) and all(detail['warm'].values())
                  and all(v is not None for v in detail['targets'].values()))
    if ready:
        result['qualification'] = 'met' if all(v for m in result['modes'].values()
                                                for k, v in m['targets'].items() if k != 'stretch') else 'missed'
    return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    join = commands.add_parser('bind')
    join.add_argument('trial', type=Path)
    join.add_argument('--state', type=Path, required=True)
    join.add_argument('--worker', type=Path)
    join.add_argument('--output', type=Path, required=True)
    compare = commands.add_parser('report')
    compare.add_argument('trials', type=Path, nargs='*')
    for name in ('baseline', 'cold-bill', 'seeded-bill'):
        compare.add_argument('--' + name, type=Path)
    args = parser.parse_args()
    if args.command == 'bind':
        trial = bind(read(args.trial), args.state, args.worker)
        validate(trial)
        private(args.output.parent)
        with args.output.open('xb') as out:
            out.write(encode_sorted(trial))
        return 0
    result = report(list(map(read, args.trials)),
                    {m: read(f) for m, f in [('cold', args.cold_bill), ('seeded', args.seeded_bill)] if f},
                    read(args.baseline) if args.baseline else None)
    print(encode(result).decode())
    return 3 if result['qualification'] == 'pending' else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, KeyError, TypeError, ValueError, AttributeError, RecursionError):
        sys.exit('invalid or unreadable private trial evidence')
