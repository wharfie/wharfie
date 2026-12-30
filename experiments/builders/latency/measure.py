"""Measure the two-worktree edit loop on one explicitly named SSH builder.

`run` drives the native recorder and remote.Host, and keeps a raw record of
every check. `bind` joins a complete run to separately observed charges and
writes a trial for decide.py. Neither runs Cargo, picks another placement or
supplies a missing number. See README.md."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid

import decide  # Also makes the shared builder modules importable.
from decide import need
import benchmark as bench
from dispatch import BUILD, capabilities, check_receipt, decode, job_path
from remote import Host
from worker import CHECK, DISPATCH, regular


RAW = 'wharfie.builder.latency-raw'
BILLING = 'wharfie.builder.latency-billing'
CHILD = (sys.executable, '-B', str(Path(__file__).resolve()), 'check')
RECORD_S = 60
# One exchange can start just before the deadline. remote.py stops it after 120 s.
GRACE_S = 150
CANCEL_S = 120


# One check. It runs in its own process, so wait4 covers it, the recorder and ssh.

class Observed(Host):
    capability = None

    def verify(self, pin, cap, op):
        super().verify(pin, cap, op)
        if op == 'submit':
            self.capability = cap


def record(spec):
    command = [spec['client'], 'check', '--for-dispatch', '--host', spec['host'],
               '--submission', spec['submission']]
    if spec['seed'] is not None:
        command += ['--seed', spec['seed']]
    result = subprocess.run(command, cwd=spec['root'], env={'HOME': str(Path.home()), 'PATH': ''},
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=RECORD_S)
    need(result.returncode == 0, 'recorder refused: ' + result.stderr.decode(errors='replace')[:400])
    return decode(result.stdout)


def diagnostics(reply):
    return [{key: event[key] for key in ('code', 'path', 'line')} for event in reply.get('diagnostics', [])]


def check(spec, emit):
    """Capture, submit once and poll until the host settles the job or time runs out."""
    startup = time.process_time()
    start = time.monotonic()
    emit('start', monotonic_s=start, startup_cpu_s=startup)
    receipt = record(spec)
    host = Observed(Path.home() / '.wharfie-builder', spec['submission'])
    if spec.get('laptop'):
        check_destination(host.config)
    request = regular(host.job / 'request', 4 * 1024 * 1024)
    plan = host.plan
    need(receipt == host.receipt and hashlib.sha256(request).hexdigest() == host.digest,
         'receipt is for another request')
    need(plan['recipe'] == CHECK and plan['placement'] == 'host-' + spec['host']
         and plan['profile'] == spec['profile'] and plan.get('seed') == spec['seed']
         and {name: entry['sha256'] for name, entry in plan['manifest']['files'].items()} == spec['files'],
         'recording is not this edit and setup')
    emit('recorded', at_s=time.monotonic() - start, digest=host.digest, request=request.decode())

    def ask(op):
        need(time.monotonic() - start < spec['wait_s'], 'wait expired before the check settled')
        row = {}
        try:
            row = host.request(op)
        finally:
            at = time.monotonic() - start
            found = diagnostics(row)
            emit('exchange', op=op, at_s=at, sent_bytes=host.sent, received_bytes=host.received,
                 diagnostics=found,
                 **{key: row.get(key) for key in ('state', 'outcome', 'releases', 'attempt')})
        return row, at, found

    # A lost reply fails the trial. The parent then fences this ID; it never retries under another.
    row, at, found = ask('submit')
    need(row['state'] == 'queued' and not found, 'expected a new submission')
    attempt = row['attempt']
    diagnostic = None
    while row['releases'] != 1:
        time.sleep(max(0, min(spec['poll_s'], start + spec['wait_s'] - time.monotonic())))
        row, at, found = ask('inspect')
        need(row.get('attempt') == attempt, 'attempt changed')
        need(found in ([], [spec['diagnostic']]), f'unexpected diagnostics: {found}')
        if found and diagnostic is None:
            diagnostic = at
    broken = spec['diagnostic'] is not None
    need(row['state'] == 'complete' and row['outcome'] == ('compile-error' if broken else 'success'),
         f"unexpected result: {row['state']}, {row['outcome']}")
    check_receipt(plan, row)
    need((diagnostic is not None) == broken and bool(row['diagnostics']) == broken, 'missing diagnostic')
    need(at <= spec['wait_s'], 'wait expired before the check settled')
    emit('done', elapsed_s=at, diagnostic_s=diagnostic, transfer_bytes=host.sent + host.received,
         capability=host.capability, reply=row)


def child(path):
    spec = json.loads(Path(path).read_bytes())
    with open(spec['log'], 'a', encoding='utf-8') as log:
        def emit(event, **fields):
            log.write(json.dumps(dict(event=event, **fields)) + '\n')
            log.flush()

        print('ready', flush=True)
        if sys.stdin.readline() != 'go\n':
            return 1
        try:
            check(spec, emit)
        except Exception as error:
            emit('error', type=type(error).__name__, message=str(error)[:480])
            return 1
    return 0


# The trial. Its raw file names every submission before that check can start.

def parse(data):
    """Drop an unfinished last line. A stopped writer can leave one."""
    return [json.loads(line, object_pairs_hook=decide.unique)
            for line in data[:data.rfind(b'\n') + 1].splitlines()]


class Raw:
    def __init__(self, path):
        self.stream = os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w',
                                encoding='utf-8')

    def __call__(self, record, **fields):
        self.stream.write(json.dumps(dict(record=record, **fields)) + '\n')
        self.stream.flush()
        os.fsync(self.stream.fileno())


class Check:
    def __init__(self, directory, command, where, spec):
        self.where = where
        self.log = directory / (spec['submission'] + '.log')
        self.stderr = directory / (spec['submission'] + '.stderr')
        path = directory / (spec['submission'] + '.json')
        path.write_text(json.dumps(dict(spec, log=str(self.log))))
        self.usage = None
        self.overdue = False
        self.reported = False
        self.settled = False
        self.events = None
        with self.stderr.open('wb') as stderr:
            # Its own process group lets a stop reach the recorder and ssh too.
            self.process = subprocess.Popen([*command, str(path)], stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=stderr, text=True,
                                            start_new_session=True)

    def ready(self):
        readable, _, _ = select.select([self.process.stdout], [], [], 30)
        need(readable and self.process.stdout.readline() == 'ready\n', 'check process did not start')

    def go(self):
        self.process.stdin.write('go\n')
        self.process.stdin.flush()

    def reap(self, deadline):
        pid = self.process.pid
        while True:
            done, status, usage = os.wait4(pid, os.WNOHANG)
            if done:
                break
            if time.monotonic() >= deadline:
                self.overdue = True
                try:
                    os.killpg(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass  # It exited after wait4 looked. macOS refuses to signal a zombie group.
                _, status, usage = os.wait4(pid, 0)
                break
            time.sleep(0.05)
        self.process.returncode = os.waitstatus_to_exitcode(status)
        self.usage = usage
        self.process.stdin.close()
        self.process.stdout.close()

    def report(self, raw):
        self.events = parse(self.log.read_bytes()) if self.log.exists() else []
        self.passed = (self.process.returncode == 0 and not self.overdue and bool(self.events)
                       and self.events[-1]['event'] == 'done')
        self.settled = any(event.get('releases') == 1 for event in self.events)
        raw('check', **self.where, passed=self.passed, exit_status=self.process.returncode,
            overdue=self.overdue, cpu_s=self.usage.ru_utime + self.usage.ru_stime,
            max_rss_bytes=self.usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024),
            events=self.events, stderr=self.stderr.read_bytes()[-2000:].decode(errors='replace'))
        self.reported = True


def withdraw(submission):
    """Fence an unsettled check under its own ID and wait a limited time for its slot."""
    result = dict(submission=submission, state='unresolved', reply=None, errors=[])
    root = Path.home() / '.wharfie-builder'
    try:
        job_path(root, submission).lstat()
    except FileNotFoundError:
        # The caller must reconcile absence with the check's own log.
        return dict(result, state='not-recorded')
    except OSError as error:
        result['errors'].append(str(error)[:480])
        return result
    deadline = time.monotonic() + CANCEL_S
    op = 'cancel'
    while time.monotonic() < deadline and len(result['errors']) < 3:
        try:
            row = Host(root, submission).request(op)
            op = 'inspect'
            result['reply'] = row
            if row.get('releases') == 1:
                return dict(result, state=row['state'])
        except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
            result['errors'].append(str(error)[:480])
        time.sleep(1)
    return result


def edit_plan(run, edit):
    return [dict(submission=f'latency-{run}-{worker}-{edit}', worker=worker, edit=edit, broken=edit % 2 == 0)
            for worker in decide.WORKERS]


def measure(raw, header, client, directory, command=CHILD):
    """Run the whole sequence, or stop after the first failed edit and say why."""
    hashes, diagnostic = decide.fixture()
    raw('header', **header)
    active, unresolved = [], []
    status, reason = 'incomplete', None
    try:
        roots = [bench.copy_fixture(directory, name) for name in decide.WORKERS]
        fixed = (bench.FIXTURE / 'src/main.rs').read_bytes()
        for edit in range(2 * header['pairs'] + 2):
            broken = edit % 2 == 0
            planned = edit_plan(header['run'], edit)
            for where in planned:
                raw('planned', **where)
            active = []
            for root, where in zip(roots, planned):
                (root / 'src/main.rs').write_bytes(
                    fixed.replace(b'words.len()', b'words.lun()') if broken else fixed)
                active.append(Check(directory, command, where, dict(
                    client=client, host=header['placement'][5:], seed=header['seed'],
                    laptop=header['evidence'] == 'measured',
                    profile=header['profile'], submission=where['submission'], root=str(root),
                    files=hashes[broken], diagnostic=diagnostic if broken else None,
                    wait_s=header['wait_s'], poll_s=header['poll_s'])))
            for item in active:
                item.ready()
            for item in active:
                item.go()
            deadline = time.monotonic() + header['wait_s'] + GRACE_S
            for item in active:
                item.reap(deadline)
            for item in active:
                item.report(raw)
            need(all(item.passed for item in active), f'edit {edit} failed')
            # A prebuilt client can be replaced while a long run is in progress.
            # Check it outside the per-check timing and CPU windows.
            if 'client_sha256' in header:
                need(hashlib.sha256(Path(client).read_bytes()).hexdigest() == header['client_sha256'],
                     'recorder changed during trial')
        status = 'complete'
    except KeyboardInterrupt:
        reason = 'interrupted'
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        reason = str(error)[:480]
    if status != 'complete':
        # A failed log read or a full disk must not prevent either withdrawal.
        def cleanup(action, *args, **fields):
            try:
                action(*args, **fields)
            except (OSError, ValueError) as error:
                print(f'Incomplete trial: {error}', file=sys.stderr)

        for item in active:
            if item.usage is None:
                cleanup(item.reap, 0)
        for item in active:
            if item.usage is not None and not item.reported:
                cleanup(item.report, raw)
        for item in active:
            if not item.settled:
                result = withdraw(item.where['submission'])
                if result['state'] == 'not-recorded' and (item.events is None or any(
                        e['event'] in ('recorded', 'exchange') for e in item.events)):
                    result['state'] = 'unresolved'
                if result['state'] == 'unresolved':
                    unresolved.append(result['submission'])
                cleanup(raw, 'cancel', **result)
        cleanup(raw, 'end', status=status, reason=reason, unresolved=unresolved, finished=time.time())
    else:
        raw('end', status=status, reason=reason, unresolved=unresolved, finished=time.time())
    return status, reason, unresolved


def check_destination(config):
    need(type(config['slots']) is int and config['slots'] >= 2, 'two worktrees need two slots')
    host = config['host'].rstrip('.').lower()
    # Parse legacy numeric IPv4 spellings too, without doing a DNS lookup.
    try:
        address = socket.inet_aton(host)
    except OSError:
        address = None
    local = (host.startswith('127.') or host in ('localhost', 'localhost.localdomain')
             or host.endswith('.localhost') or (address is not None and (address[0] == 127 or not any(address))))
    need(not local and os.environ.get('GITHUB_ACTIONS') != 'true', 'hosted or loopback checks are not laptop trials')


def run(args):
    need(re.fullmatch('[a-z0-9][a-z0-9-]{0,79}', args.host), 'name one registered host')
    need(decide.MIN_WARM_PAIRS <= args.pairs <= 50, f'use {decide.MIN_WARM_PAIRS} to 50 warm pairs')
    need(60 <= args.wait <= 1800 and 0.1 <= args.poll <= 30, 'use --wait 60..1800 and --poll 0.1..30')
    need(args.output.name.endswith('.raw.jsonl'), 'name the output *.raw.jsonl')
    baseline = decide.load_baseline(args.baseline)
    need(baseline['system'] == platform.platform(),
         f"baseline is from {baseline['system']}, this is {platform.platform()}; "
         'use the same laptop and Python')
    placement = 'host-' + args.host
    state = Path.home() / '.wharfie-builder'
    config = decode(regular(state / (placement + '.ssh.json'), 8192))
    profile = decode(regular(state / (placement + '.json'), 8192))
    seed = config.get('seed') if args.mode == 'seeded' else None
    check_destination(config)
    need(args.mode == 'cold' or decide.hex_digest(seed), 'no dependency seed is registered for this host')
    client = args.client.resolve(strict=True)
    header = dict(kind=RAW, schemaVersion=1, evidence='measured', run=uuid.uuid4().hex[:12],
                  mode=args.mode, seed=seed, placement=placement, profile=profile, pairs=args.pairs,
                  wait_s=args.wait, poll_s=args.poll, baseline=baseline['sha256'],
                  system=platform.platform(), python=platform.python_version(),
                  client_sha256=hashlib.sha256(client.read_bytes()).hexdigest(), started=time.time())
    for name in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(name, signal.default_int_handler)
    raw = Raw(args.output)
    with raw.stream, tempfile.TemporaryDirectory() as directory:
        status, reason, unresolved = measure(raw, header, str(client), Path(directory).resolve())
        # A full disk may also fail the final flush. Report uncertain jobs first.
        for submission in unresolved:
            print(f'May still be running. Repeat: remote.py cancel {submission}', file=sys.stderr)
    print(f'{status}: {args.output}' + (f' ({reason})' if reason else ''), file=sys.stderr)
    return 0 if status == 'complete' else 1


# Joining a run to its charges.

def load_raw(path):
    data = path.read_bytes()
    rows = parse(data)
    need(rows and all(isinstance(row, dict) for row in rows)
         and rows[0].get('record') == 'header' and rows[0].get('kind') == RAW
         and type(rows[0].get('schemaVersion')) is int and rows[0]['schemaVersion'] == 1,
         f'{path}: not a raw latency run')
    return rows, hashlib.sha256(data).hexdigest()


def complete(rows):
    return rows[-1]['record'] == 'end' and rows[-1]['status'] == 'complete'


def submissions(rows):
    return [row['submission'] for row in rows if row['record'] == 'planned']


def incomplete_runs(path, header):
    """Checks from other runs beside this one, each with the waste it counts as."""
    waste = {}
    for other in sorted(path.parent.glob('*.raw.jsonl')):
        if other.samefile(path):
            continue
        rows, _ = load_raw(other)
        if any(rows[0][key] != header[key] for key in ('placement', 'mode')):
            continue
        need(not complete(rows), f'{other}: second complete run for this placement and mode')
        planned = submissions(rows)
        need({row['submission'] for row in rows if row['record'] in ('check', 'cancel')} <= set(planned),
             f'{other}: missing planned submission for a check or cancellation')
        cancelled = {row['submission'] for row in rows
                     if row['record'] == 'cancel' and row['state'] == 'cancelled'}
        for name in planned:
            need(name not in waste, f'{other}: reused submission')
            waste[name] = 'cancelled' if name in cancelled else 'failed_launches'
    return waste


def load_billing(path, digest, expected):
    data = path.read_bytes()
    bill = json.loads(data, object_pairs_hook=decide.unique)
    need(isinstance(bill, dict) and bill.get('kind') == BILLING and bill.get('schemaVersion') == 1
         and bill.get('evidence') == 'observed', f'{path}: not observed charges')
    need(bill.get('raw') == digest, f'{path}: charges are for another run')
    need(isinstance(bill.get('source'), str) and bill['source'].strip(), f'{path}: name the billing source')
    for group, names in (('compute_micros', expected), ('waste_micros', decide.WASTE),
                         ('other_micros', decide.OTHER)):
        values = bill.get(group)
        need(isinstance(values, dict), f'{path}: missing {group}')
        different = sorted(set(values) ^ set(names))
        need(not different, f'{path}: {group} is missing or has extra {", ".join(different)}')
        for name, value in values.items():
            decide.number(value, f'{path}: {name} has no observed charge', integer=True)
    return bill, hashlib.sha256(data).hexdigest()


def check_exchanges(events, wait_s):
    """Reconcile the first observed diagnostic, settlement and byte totals with the actual polls."""
    message = 'missing or inconsistent check exchanges'
    need(len(events) >= 5 and all(isinstance(e, dict) for e in events), message)
    start, recorded, *exchanges, done = events
    reply = done['reply']
    need(start['event'] == 'start' and recorded['event'] == 'recorded'
         and recorded['digest'] == reply['digest'] and done['event'] == 'done', message)
    at = decide.number(recorded['at_s'], message)
    sent = received = 0
    first = None
    found = diagnostics(reply)
    for index, event in enumerate(exchanges):
        last = index == len(exchanges) - 1
        need(event['event'] == 'exchange' and event['op'] == ('submit' if index == 0 else 'inspect')
             and event['attempt'] == reply['attempt'] and event['releases'] == int(last)
             and event['state'] in (('complete',) if last else ('queued', 'claimed'))
             and event['outcome'] == (reply['outcome'] if last else None)
             and at <= decide.number(event['at_s'], message) <= wait_s
             and sent < decide.number(event['sent_bytes'], message, integer=True)
             and received < decide.number(event['received_bytes'], message, integer=True), message)
        at, sent, received = event['at_s'], event['sent_bytes'], event['received_bytes']
        if index == 0:
            need(event['state'] == 'queued', message)
        if event.get('diagnostics') and first is None:
            need(event['state'] != 'queued', message)
            first = at
        need(event.get('diagnostics') == (found if first is not None or last else []), message)
    need(done['diagnostic_s'] == first and done['elapsed_s'] == at
         and done['transfer_bytes'] == sent + received, message)
    return recorded['request']


def trial_row(row, micros, wait_s):
    done = row['events'][-1]
    reply = done['reply']
    request = check_exchanges(row['events'], wait_s)
    plan = decode(request)
    need(plan['profile'] == done['capability']['profile'], 'request differs from host profile')
    need(plan['policy'] == DISPATCH
         and reply['submission'] == row['submission'] and reply['placement'] == plan['placement']
         and re.fullmatch('[0-9a-f]{32}', reply['attempt']), 'wrong submission or placement')
    receipt = check_receipt(plan, reply)
    found = diagnostics(reply)
    need(len(found) == int(row['broken']) and all(
        all(e[k] == reply[k] for k in ('attempt', 'submission', 'digest'))
        and e['sourceDigest'] == receipt['source'] for e in reply['diagnostics']), 'wrong diagnostic receipt')
    # worker.py always passes Cargo --jobs 2.
    return dict(worktrees=2, jobs=2, worker=row['worker'], phase='edit' if row['edit'] else 'cold',
                edit=row['edit'], broken=row['broken'], diagnostic_s=done['diagnostic_s'],
                elapsed_s=done['elapsed_s'], cpu_s=row['cpu_s'], max_rss_bytes=row['max_rss_bytes'],
                submission=row['submission'], request=request, digest=reply['digest'],
                exit_code=receipt['exit_code'], diagnostic=found[0] if found else None, fresh=receipt['fresh'],
                transfer_bytes=done['transfer_bytes'], compute_micros=micros)


def checked_edits(rows, raw):
    """Each edit has two durable plans followed by those same two process results."""
    header = rows[0]
    need(type(header['pairs']) is int and decide.MIN_WARM_PAIRS <= header['pairs'] <= 50,
         f'{raw}: invalid pair count')
    edits = 2 * (header['pairs'] + 1)
    message = f'{raw}: missing or failed checks'
    need(len(rows) == 2 + 4 * edits and rows[-1].get('unresolved') == [], message)
    checks = []
    for edit in range(edits):
        offset = 1 + 4 * edit
        for index, plan in enumerate(edit_plan(header['run'], edit)):
            row = rows[offset + 2 + index]
            need(rows[offset + index] == dict(record='planned', **plan)
                 and row['record'] == 'check' and all(row[k] == v for k, v in plan.items())
                 and row['passed'] is True and row['exit_status'] == 0 and row['overdue'] is False,
                 f'{message} at {plan["submission"]}')
            checks.append(row)
    return checks


def bind(raw, baseline, billing, rustc, output):
    rows, digest = load_raw(raw)
    header = rows[0]
    need(complete(rows), f'{raw}: incomplete run cannot support a decision')
    need(header.get('evidence') == 'measured', f'{raw}: not measured on the laptop')
    checks = checked_edits(rows, raw)
    planned = [row['submission'] for row in checks]
    wasted = incomplete_runs(raw, header)
    need(len(set(planned)) == len(planned) and set(planned).isdisjoint(wasted), 'reused submission')
    bill, bill_digest = load_billing(billing, digest, [*planned, *wasted])
    waste = dict(bill['waste_micros'])
    for name, kind in wasted.items():
        waste[kind] += bill['compute_micros'][name]
    host = checks[0]['events'][-1]['capability']
    expected = capabilities(dict(placement=header['placement'], profile=header['profile'], slots=host['slots'],
                                 builds=BUILD in host['recipes'], seed=host['seed']), 'accepting')
    need(host == expected and host['placement'].startswith('host-')
         and type(host['slots']) is int and 2 <= host['slots'] <= 32
         and (header['mode'] == 'cold' or header['seed'] == host['seed'])
         and all(row['events'][-1]['capability'] == host
                 and row['events'][-1]['reply']['placement'] == host['placement']
                 and row['events'][-1]['reply']['check']['image'] == header['profile']['image']
                 for row in checks),
         f'{raw}: host changed')
    rust = rustc.read_text()
    need({f"release: {host['rust']}", f"host: {host['target']}"} <= set(rust.splitlines()),
         f'{rustc}: differs from the toolchain the host reported')
    trial = [dict(kind='wharfie.builder.latency-trial', schemaVersion=1, evidence=header['evidence'],
                  mode=header['mode'], seed=header['seed'], baseline=header['baseline'],
                  system=header['system'], rust=rust, gcc=host['gcc'], glibc=host['glibc'],
                  capture={k: header[k] for k in ('client_sha256', 'python', 'wait_s', 'poll_s', 'pairs')},
                  raw=digest, billing=bill_digest)]
    trial += [trial_row(row, bill['compute_micros'][row['submission']], header['wait_s']) for row in checks]
    trial.append(dict(waste_micros=waste, other_micros=bill['other_micros']))
    text = ''.join(json.dumps(row) + '\n' for row in trial)
    # Write nothing that decide.py would refuse.
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'trial.jsonl'
        path.write_text(text)
        decide.load_trial(path, decide.load_baseline(baseline))
    with output.open('x') as stream:
        stream.write(text)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    run_args = commands.add_parser('run', help='measure one mode on one named host')
    run_args.add_argument('--host', required=True, help='registered name; there is no default')
    run_args.add_argument('--mode', required=True, choices=('cold', 'seeded'))
    run_args.add_argument('--client', required=True, type=Path, help='built native recorder')
    run_args.add_argument('--baseline', required=True, type=Path)
    run_args.add_argument('--output', required=True, type=Path, help='new *.raw.jsonl file')
    run_args.add_argument('--pairs', type=int, default=5, help='warm broken/fixed pairs')
    run_args.add_argument('--wait', type=int, default=960, help='limit for each check in seconds')
    run_args.add_argument('--poll', type=float, default=0.5, help='pause between inspections in seconds')
    bind_args = commands.add_parser('bind', help='join a complete run to observed charges')
    bind_args.add_argument('raw', type=Path)
    bind_args.add_argument('--baseline', required=True, type=Path)
    bind_args.add_argument('--billing', required=True, type=Path)
    bind_args.add_argument('--rustc', required=True, type=Path, help="`rustc -vV` from the worker image")
    bind_args.add_argument('--output', required=True, type=Path, help='new trial file for decide.py')
    args = parser.parse_args()
    try:
        if args.command == 'run':
            return run(args)
        bind(args.raw, args.baseline, args.billing, args.rustc, args.output)
    except (OSError, ValueError, TypeError, KeyError, IndexError, StopIteration) as error:
        print(f'Refused: {error}', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == 'check':
        sys.exit(child(sys.argv[2]))
    sys.exit(main())
