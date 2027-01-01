"""Hosted fixture driver only. An author uses the installed binary or Marginal."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import os
from pathlib import Path
import selectors
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import uuid

from dispatch import check_diagnostics, check_receipt, decode, encode, job_path
from latency import native
from registered_proof import IGNORED, daemon, worktrees
from ssh_proof import transport, until
from worker import require, sha


HERE = Path(__file__).resolve().parent
MODULE = 'dispatcher/src/plan.rs'
ERROR = sha(encode(['E0599', MODULE, 3]))


def clock():
    return time.monotonic_ns() // 1000


@contextmanager
def session(command, cwd, env, *, stream=False):
    """Keep the Linux group leader unreaped until its whole session is done."""
    child = subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                             stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             stdout=subprocess.PIPE if stream else subprocess.DEVNULL)
    try:
        yield child
    finally:
        # The driver can die first, leaving helpers or SSH behind. Holding
        # its PID until after killpg also prevents signalling a reused PGID.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        if child.stdout:
            child.stdout.close()
        child.wait(timeout=10)


def await_exit(child, deadline):
    # A pidfd becomes readable on exit without reaping or imposing a poll
    # interval on the completion measurement. Only used in Linux Actions.
    fd = os.pidfd_open(child.pid)
    try:
        with selectors.DefaultSelector() as ready:
            ready.register(fd, selectors.EVENT_READ)
            require(ready.select(max(0, deadline - time.monotonic())), 'fixture process stalled')
    finally:
        os.close(fd)


def dispatch(driver, root, client, home, host, trees, pairs):
    """Private hosted CI owns this executable and its installed dependencies."""
    output = root / 'edits.json'
    env = dict(PATH=os.environ['PATH'], HOME=str(root), WHARFIE_BUILDER_TIMING='1')
    with session([driver, client, home, host, *trees, str(pairs), output], root, env) as p:
        await_exit(p, time.monotonic() + 3000)
    require(p.returncode == 0, 'private fixture driver failed')
    # A grant or other unmeasured launch can leave a published ID without
    # a worker row. Check the whole pairing before crediting the edit list.
    pending = decode(subprocess.check_output([client, 'ssh', 'list', '--json'], cwd=home,
                                             env=dict(PATH='', HOME=str(home)), timeout=60))
    require(pending['jobs'] == [], 'unresolved native sends after private fixture')
    return native.read(output)


def paired_cells(trial, pairs):
    cells = native.validate(trial)
    require(len(cells) == 4 * (pairs + 1) and native.paired(trial, pairs),
            'incomplete paired edits')
    require(all(native.summarize(cells).values()), 'incomplete measurement')
    for row in trial['edits']:
        expected = ERROR if row['edit'] % 2 == 0 else None
        require(row['native']['loopback'] is True, 'fixture endpoint not marked as loopback')
        require(row['native']['diagnosticDigest'] == expected, 'wrong fixture diagnostic')
    return cells


def stream(command, cwd, env, start):
    """Observe actual stdout delivery. Do not retain any compiler output on disk."""
    end = time.monotonic() + 1050
    events, feedback, pending, size = [], None, b'', 0
    with session(command, cwd, env, stream=True) as p:
        with selectors.DefaultSelector() as ready:
            ready.register(p.stdout, selectors.EVENT_READ)
            while True:
                require(ready.select(max(0, end - time.monotonic())), 'native stream stalled')
                data = os.read(p.stdout.fileno(), 65536)
                if not data:
                    break
                size += len(data)
                require(size <= 1024 * 1024, 'oversized native stream')
                *lines, pending = (pending + data).split(b'\n')
                for line in lines:
                    event = decode(line)
                    if event['event'] == 'diagnostic' and feedback is None:
                        feedback = clock() - start
                    events.append(event)
            require(not pending, 'truncated native output')
        await_exit(p, end)
    return p.returncode, events, feedback, clock() - start


def edit(client, env, cwd, tree, index, host, barrier, registration):
    broken = index % 2 == 0
    source = (HERE.parent / 'fixtures/marginal' / MODULE).read_text()
    if broken:
        source = source.replace('words.len()', 'words.lun()')
    source += f'\n// worktree {tree}, pair {index // 2}\n'
    (cwd / MODULE).write_text(source)
    key = 'trial-' + uuid.uuid4().hex
    barrier.wait(timeout=10)
    start = clock()
    plan = decode(subprocess.check_output([client, 'ssh', 'plan', 'check', '--host', host, '--json'],
                                          cwd=cwd, env=env, timeout=30))
    require(plan['registrationDigest'] == registration
            and IGNORED not in plan['plan']['manifest']['files']
            and plan['plan']['manifest']['files'][MODULE]['sha256'] == sha(source.encode()),
            'input or registration changed')
    command = [client, 'ssh', 'check', '--host', host, '--plan', plan['digest'], '--submission', key, '--json']
    rc, events, diagnostic, elapsed = stream(command, cwd, env, start)
    last = events[-1]
    require(rc == last['exitCode'] == (2 if broken else 0) and last['certified'] is True
            and last['event'] == 'result' and events[0]['event'] == 'recorded' and not events[0]['retry']
            and all(e['submission'] == key and e['digest'] == plan['requestDigest']
                    and e['planDigest'] == plan['digest'] for e in events)
            and all(e['event'] in ('diagnostic', 'status') and e['attempt'] == last['attempt']
                    for e in events[1:-1]), 'invalid native result')
    # CLI presentation sorts keys; only the original ordered request bytes
    # reproduce the source digest used in diagnostics and the receipt.
    state = Path(env['HOME']) / '.wharfie-builder/ssh-v1'
    raw = (job_path(state, key) / 'request').read_bytes()
    request = decode(raw)
    require(sha(raw) == plan['requestDigest'] and request == plan['plan'], 'wrong recorded edit')
    check_receipt(request, last)
    check_diagnostics(request, last)
    mapped = [e for e in events if e['event'] == 'diagnostic']
    require([e['diagnostic'] for e in mapped] == last['diagnostics']
            and len(mapped) == int(broken) and all(e['location'] == 'current'
                and e['diagnostic']['path'] == MODULE and e['diagnostic']['line'] == 3
                and e['diagnostic']['code'] == 'E0599' for e in mapped), 'wrong diagnostic')
    fields = ('submission', 'attempt', 'planDigest', 'exitCode', 'state', 'outcome', 'releases', 'certified', 'check')
    return dict({k: last[k] for k in fields}, tree=tree, edit=index, startUs=start,
                completionUs=elapsed, diagnosticUs=diagnostic, queueUs=0, stale=False,
                requestDigest=plan['requestDigest'], sourceDigest=plan['sourceDigest'],
                registrationDigest=registration)


def run(root, tools, binary, metadata, qualification, machine, pairs, *, immediate=False, driver=None):
    """An independent service, SSH identity and empty spool per immutable policy."""
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and 0 <= pairs <= 100, 'hosted fixture only')
    root.mkdir(mode=0o700)
    mode = 'seeded' if 'seed' in qualification else 'cold'
    host = 'control' if immediate else mode
    service, home = root / 'service', root / 'home'
    home.mkdir(mode=0o700)
    client = root / 'wharfie-builder'
    shutil.copyfile(binary, client)
    client.chmod(0o755)
    env = dict(PATH='', HOME=str(home), WHARFIE_BUILDER_TIMING='1')
    state = home / '.wharfie-builder/ssh-v1'
    trees = [root / f'tree-{tree}' for tree in range(2)]
    fixture = HERE.parent / 'fixtures/marginal'
    if driver:
        for tree in trees:
            shutil.copytree(fixture, tree)
    else:
        env['WHARFIE_BUILDER_GIT_COMMON_DIR'] = worktrees(root, fixture, trees)
    python = [sys.executable, '-E', '-s', '-B']
    command = [*python, tools / 'supervisor.py', service]
    exchange = [*python, HERE / 'immediate.py', tools, service] if immediate else [*command, 'exchange']
    register = [*python, tools / 'host/register.py']
    with transport(root, service, root, None, exchange=list(map(str, exchange))) as pin:
        endpoint = native.read(root / 'host-forge.ssh.json')
        seed = qualification.get('seed')
        subprocess.check_output([*register, 'init', host, '--root', service, '--host', endpoint['host'],
                                 '--port', str(endpoint['port']), '--user', endpoint['user'],
                                 '--host-key', root / 'host.pub', '--fingerprint', pin,
                                 '--image', qualification['image'], '--slots', '2', '--marginal', metadata,
                                 *(['--seed', seed] if seed else [])], timeout=30)
        subprocess.check_output([*register, 'export', host, '--root', service, '--output', root / 'profile'],
                                timeout=30)
        subprocess.check_output([client, 'host', 'import', host, '--profile', root / 'profile',
                                 '--identity', root / 'client'], env=env, timeout=30)
        reg = decode(subprocess.check_output([client, 'host', 'describe', host, '--json'], env=env, timeout=30))
        timing = service / 'timing'
        timing.mkdir(mode=0o700)
        with closing(sqlite3.connect(service / 'jobs.sqlite')) as db, daemon(command, db, root):
            subprocess.check_output([client, 'host', 'probe', host], env=env, timeout=30)
            trial = dict(kind=native.TRIAL, schemaVersion=1, mode=mode, environment='hosted-loopback',
                         driver='marginal' if driver else 'native', machine=machine, worker=machine,
                         client=sha(client.read_bytes()), registrationDigest=reg['registrationDigest'],
                         placement='host-' + host, slots=2, seed=seed, image=qualification['image'],
                         project=qualification['project'], qualification=qualification, edits=[], complete=True)
            try:
                if driver:
                    trial['edits'] = dispatch(driver, root, client, home, host, trees, pairs)
                else:
                    with ThreadPoolExecutor(2) as pool:
                        for index in range(2 * (pairs + 1)):
                            barrier = threading.Barrier(2)
                            jobs = [pool.submit(edit, client, env, tree, i, index, host, barrier,
                                                reg['registrationDigest']) for i, tree in enumerate(trees)]
                            trial['edits'].extend(j.result() for j in jobs)
                require(len(trial['edits']) == 4 * (pairs + 1), 'incomplete paired edits')
                for row in trial['edits']:
                    path = timing / (row['attempt'] + '-execute.json')
                    # regular() requires one link. Wait for the publisher
                    # to drop its temporary name after linking the final file.
                    until(lambda: path.is_file() and path.stat().st_nlink == 1, 10)
                native.bind(trial, state, timing)
                for row in trial['edits']:
                    plan, check = row['plan'], row['native']
                    if not driver:
                        row['cpuUs'] = plan['cpuUs'] + check['cpuUs']
                        row['maxRssBytes'] = max(plan['maxRssBytes'], check['maxRssBytes'])
                    job = job_path(state, row['submission'])
                    require((job / 'settled').is_file() and not (job / 'blobs').exists(), 'unpruned edit')
                cells = paired_cells(trial, pairs)
                require(not db.execute('SELECT 1 FROM jobs WHERE releases!=1').fetchone()
                        and not db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL').fetchone()
                        and not list(service.glob('source-*')), 'incomplete measurement or cleanup')
                print('hosted-loopback', host, encode(native.summarize(cells)).decode(), flush=True)
                return trial
            finally:
                subprocess.check_output([*command, 'revoke'], timeout=30)
                until(lambda: not db.execute('SELECT 1 FROM jobs WHERE releases=0').fetchone(), 90)


def compare(root, tools, binary, metadata, seeded, pairs, driver=None):
    machine = sha(uuid.uuid4().bytes)
    args = tools, binary, metadata
    # Control and measured workers both have the same qualified image and
    # seed. No fault hooks, paused containers or held ACKs in these trials.
    control = run(root / 'control', *args, seeded, machine, pairs, immediate=True, driver=driver)
    measured = run(root / 'seeded', *args, seeded, machine, pairs, driver=driver)
    require(native.sources(control) == native.sources(measured), 'control edits differ')
    comparison = {}
    for name, trial in [('immediate', control), ('bounded', measured)]:
        cells = native.validate(trial)
        cohort = {k: v for k, v in cells.items() if k[1] >= 2} if pairs else cells
        comparison[name] = dict(samples=len(cohort), inspections=sum(c['inspections'] for c in cohort.values()),
                                **{k: v for k, v in native.summarize(cohort).items() if k in (
                                    'pollDelayUs', 'authGreetingUs', 'cpuUs', 'diagnosticUs', 'completionUs',
                                    'orchestrationUs', 'transferBytes')})
    print('hosted-loopback inspection comparison', encode(comparison).decode(), flush=True)
    if pairs:
        cold = decode(subprocess.check_output([sys.executable, '-E', '-s', '-B', tools / 'host/prepare.py',
                                               'qualify', '--image', seeded['image'], '--marginal', metadata],
                                              timeout=1050))
        trial = run(root / 'cold-trial', *args, cold, machine, pairs, driver=driver)
        print(encode(native.report([trial, measured])).decode(), flush=True)
