"""Exercise a private, forced-command loopback sshd on the disposable Linux runner."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import partial
import getpass
import os
from pathlib import Path
import selectors
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

from dispatch import check_receipt, decode, encode
from remote import Host
from ssh_fault_host import GATES
from supervisor import Supervisor
from worker import FIXTURE, MIB, TARGET, require


HERE = Path(__file__).resolve().parent


def until(call, seconds=90):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = call()
        if result:
            return result
        time.sleep(0.5)
    raise TimeoutError('missing host evidence')


def entry(service, operation, evidence=None):
    """Use the real host command, or the same entry point behind test-only fault gates."""
    script = [HERE / 'supervisor.py'] if evidence is None else [HERE / 'ssh_fault_host.py', evidence]
    return [sys.executable, '-B', *map(str, (*script, service, operation))]


@contextmanager
def transport(root, service, state, seed, slots=2, evidence=None, listen='127.0.0.1', *, exchange=None):
    user = getpass.getuser()
    for name in ('host', 'client'):
        subprocess.check_call(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', root / name],
                              stdin=subprocess.DEVNULL, timeout=30)
    host_key = ' '.join((root / 'host.pub').read_text().split()[:2])
    with socket.socket() as sock:
        sock.bind((listen, 0))
        port = sock.getsockname()[1]
    ssh = dict(user=user, host=listen, port=port, public_key=host_key,
               identity=str(root / 'client'), slots=slots, builds=True)
    if seed is not None:
        ssh['seed'] = seed
    (state / 'host-forge.ssh.json').write_bytes(encode(ssh))
    force = shlex.join(exchange or entry(service, 'exchange', evidence))
    config = root / 'sshd_config'
    config.write_text(f'''ListenAddress {listen}
Port {port}
HostKey {root}/host
PidFile {root}/sshd.pid
AllowUsers {user}
PermitRootLogin no
AuthenticationMethods publickey
AuthorizedKeysFile {root}/client.pub
UsePAM yes
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
PermitTTY no
PermitUserRC no
ForceCommand {force}
''')
    subprocess.check_call(['sudo', '-n', 'mkdir', '-p', '/run/sshd'], timeout=30)
    subprocess.check_call(['sudo', '-n', '/usr/sbin/sshd', '-f', config], timeout=30)
    pid = until(lambda: (root / 'sshd.pid').read_text().strip()
                if (root / 'sshd.pid').exists() else None, 10)
    try:
        fingerprint = subprocess.check_output(['ssh-keygen', '-lf', root / 'host.pub'], text=True, timeout=30)
        yield fingerprint.split()[1]
    finally:
        subprocess.check_call(['sudo', '-n', 'kill', '-TERM', str(int(pid))], timeout=30)


@contextmanager
def register(service, state, pin, image, seed, slots):
    """Pin the same profile on both ends and initialize a private ledger."""
    profile = dict(destination=pin, image=image, target=TARGET, max_seconds=900,
                   max_bytes=MIB, micros_per_second=0)
    (state / 'host-forge.json').write_bytes(encode(profile))
    config = dict(placement='host-forge', profile=profile, slots=slots, builds=True)
    if seed is not None:
        config['seed'] = seed
    (service / 'config.json').write_bytes(encode(config))
    ledger = Supervisor(service, initialize=True)

    def pending():
        return ledger.db.execute('SELECT 1 FROM jobs WHERE releases=0 LIMIT 1').fetchone()

    try:
        yield profile, ledger
        require(not pending(), 'proof left an unsettled attempt')
    finally:
        # All daemon contexts have exited, including on failure between restarts.
        # Use the same exact-ID recovery before the temporary ledger disappears.
        try:
            if pending():
                ledger.ledger.retire(revoke=True)
                ledger.recover(ledger.engine())
                require(not pending(), 'unresolved attempt after proof teardown')
        finally:
            ledger.db.close()


def recording(root, client, name, *, broken=False, recipe='check', seed=None):
    app = root / name
    shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
    if broken:
        main = app / 'src/main.rs'
        main.write_text(main.read_text().replace('words.len()', 'words.lun()'))
    subprocess.check_call([client, recipe, '--host', 'forge', '--for-dispatch',
                           '--submission', name, *(['--seed', seed] if seed else [])],
                          cwd=app, env={'HOME': str(root), 'PATH': ''})
    shutil.rmtree(app)
    return Host(root / '.wharfie-builder', name)


@contextmanager
def daemon(service, ledger, evidence=None):
    process = subprocess.Popen(entry(service, 'serve', evidence),
                               env={'HOME': os.environ['HOME'], 'PATH': '/usr/bin:/bin'})
    try:
        started = time.time()

        def ready():
            require(process.poll() is None, 'daemon died before readiness')
            return ledger.db.execute('SELECT heartbeat FROM service').fetchone()[0] >= started

        until(ready)
        yield
    finally:
        process.kill()
        process.wait(timeout=10)


def settled(host):
    def inspect():
        row = host.request('inspect')
        return row if row.get('releases') == 1 else None
    row = until(inspect, 960)
    print(encode(row).decode(), flush=True)
    return row


def running(row):
    name = 'wf-' + row['attempt']

    def checking():
        top = subprocess.run(['docker', 'top', name, '-eo', 'pid,comm'], text=True,
                             capture_output=True, timeout=10)
        # A real compiler child is alive while its parent owns Cargo's build lock.
        return top.returncode == 0 and 'cargo' in top.stdout and 'rustc' in top.stdout

    until(checking, 120)
    return name


def seeded_trial(root, client, profile, seed):
    """Exercise the real timing path on the runner without producing laptop evidence."""
    sys.path.insert(0, str(HERE / 'latency'))
    import measure

    path = root / 'hosted.raw.jsonl'
    raw = measure.Raw(path)
    header = dict(kind=measure.RAW, schemaVersion=1, evidence='hosted-loopback', run='hosted',
                  placement='host-forge', profile=profile, mode='seeded', seed=seed,
                  pairs=5, wait_s=180, poll_s=0.5)
    with raw.stream, patch.dict(os.environ, HOME=str(root)):
        status, reason, unresolved = measure.measure(raw, header, str(client), root)
    rows, _ = measure.load_raw(path)
    checks = [r for r in rows if r['record'] == 'check']
    for row in checks:
        if not row['passed']:
            print(row['submission'], row['events'][-1:], row['stderr'], flush=True)
    require(status == 'complete' and not unresolved and len(checks) == 24, reason or 'incomplete trial')
    warm = [dict(cpu_s=r['cpu_s'], max_rss_bytes=r['max_rss_bytes'], **r['events'][-1])
            for r in checks if r['edit'] >= 2]
    print('hosted-loopback seeded 20 warm edits:', encode(measure.bench.summary(warm)).decode(),
          'protocol bytes:', sum(r['transfer_bytes'] for r in warm), flush=True)


def notes(evidence, event):
    """Read complete journal records. This directory is never synced or mounted."""
    path = evidence / 'journal'
    lines = path.read_text().split('\n')[:-1] if path.exists() else []
    return [value for name, value in map(decode, lines) if name == event]


def started(pid):
    """A live host process's start time distinguishes it from a reused PID."""
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rpartition(')')[2].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
    return None if fields[0] in 'ZX' else int(fields[19])


def live(tree):
    return {(pid, start): comm for (pid, start), comm in tree.items()
            if start is not None and started(pid) == start}


def cargo_of(tree):
    return [process for process, comm in tree.items() if comm == 'cargo']


def cargo_locks(tree):
    """Linux reports locks by host PID, the same namespace as docker top."""
    (pid, _), = cargo_of(tree)
    return {fields[5] for line in Path('/proc/locks').read_text().splitlines()
            if (fields := line.split())[3:5] == ['WRITE', str(pid)]}


def compiler(name):
    """The sandbox's live processes, once its one Cargo has a rustc child."""
    top = subprocess.run(['docker', 'top', name, '-eo', 'pid,ppid,comm'], text=True,
                         capture_output=True, timeout=10)
    if top.returncode:
        return None
    rows = [line.split(None, 2) for line in top.stdout.splitlines()[1:]]
    rows = [(pid, parent, comm.strip()) for pid, parent, comm in rows]
    cargo = [pid for pid, _, comm in rows if comm == 'cargo']
    if len(cargo) != 1 or not any(parent == cargo[0] and comm == 'rustc' for _, parent, comm in rows):
        return None
    tree = live({(int(pid), started(pid)): comm for pid, _, comm in rows})
    return tree if {'cargo', 'rustc'} <= set(tree.values()) else None


@contextmanager
def frozen(name, *, require_lock=False):
    """Hold a real compiler tree still, so it cannot finish during the refusals."""
    def capture():
        tree = compiler(name)
        if not tree:
            return None
        keep = False
        subprocess.check_call(['docker', 'pause', name], timeout=30)
        try:
            tree = live(tree)
            if {'cargo', 'rustc'} <= set(tree.values()) and (not require_lock or cargo_locks(tree)):
                keep = True
                return tree
        finally:
            if not keep:
                subprocess.check_call(['docker', 'unpause', name], timeout=30)

    tree = until(capture)
    try:
        yield tree
    finally:
        subprocess.check_call(['docker', 'unpause', name], timeout=30)


@contextmanager
def relay(port):
    """A TCP path to sshd that can vanish without signalling either SSH endpoint."""
    lost = threading.Event()
    with socket.create_server(('127.0.0.1', 0)) as listener, ThreadPoolExecutor(1) as pool:
        listener.settimeout(20)

        def forward():
            client, _ = listener.accept()
            with client, socket.create_connection(('127.0.0.1', port), 10) as server, \
                    selectors.DefaultSelector() as ready:
                for source, peer in ((client, server), (server, client)):
                    source.settimeout(10)
                    ready.register(source, selectors.EVENT_READ, peer)
                while not lost.is_set():
                    for key, _ in ready.select(0.1):
                        data = key.fileobj.recv(65536)
                        if not data:
                            return False
                        key.data.sendall(data)
            return True

        path = pool.submit(forward)

        def sever():
            lost.set()
            require(path.result(timeout=30), 'an SSH endpoint closed before the fault')

        try:
            yield listener.getsockname()[1], sever
        finally:
            lost.set()


@contextmanager
def drained(ledger, evidence):
    """Leave no attempt from this private ledger behind, whichever step failed."""
    try:
        yield
    finally:
        try:
            for gate in GATES:
                (evidence / gate).unlink(missing_ok=True)
            # Prefer the product's own teardown: it also covers an unfinished create.
            ledger.ledger.retire(revoke=True)
            until(lambda: not ledger.db.execute(
                'SELECT count(*) FROM jobs WHERE releases=0').fetchone()[0], 60)
        finally:
            for (attempt,) in ledger.db.execute('SELECT attempt FROM jobs').fetchall():
                name = 'wf-' + attempt
                subprocess.run(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=30)
                require(not listed('name=' + name), 'container leaked')


def listed(selector):
    return subprocess.check_output(['docker', 'ps', '-aq', '--no-trunc', '--filter', selector],
                                   text=True, timeout=30).strip()


def refused(host, evidence):
    """The authenticated host itself must refuse for capacity and keep no record."""
    before = notes(evidence, 'refused')
    try:
        host.request('submit')
    except ValueError:
        pass
    else:
        raise AssertionError('a second ID entered the occupied slot')
    require(notes(evidence, 'refused') == before + ['placement unavailable'], 'not a capacity refusal')
    require(host.request('inspect')['state'] == 'unknown', 'refusal left an admission')


def prove_transport_loss(root, client, image, seed):
    """Lose SSH under live Rust, then hold a one-slot host through physical teardown."""
    state, service, evidence = (root / name for name in ('.wharfie-builder', 'service', 'evidence'))
    for path in (root, state, service, evidence):
        path.mkdir(mode=0o700)
    for gate in GATES:
        (evidence / gate).touch()

    with transport(root, service, state, seed, slots=1, evidence=evidence) as pin, \
            register(service, state, pin, image, seed, slots=1) as (_, ledger):
        with daemon(service, ledger, evidence), drained(ledger, evidence):
            # Unseeded, so the dependency graph is still compiling when SSH dies.
            first = recording(root, client, 'flight')
            other = recording(root, client, 'next', seed=seed)
            with ThreadPoolExecutor(1) as pool, relay(first.config['port']) as (port, sever):
                first.config = dict(first.config, port=port)
                pending = pool.submit(first.request, 'submit')

                def compiling():
                    require(not pending.done(), 'submission ended before the fault')
                    starts = notes(evidence, 'cargo')
                    return starts and compiler('wf-' + starts[0])

                before = until(compiling)
                attempt, = notes(evidence, 'cargo')
                sever()
                # This process outlives its connection and sees an uncertain result.
                error = pending.exception(timeout=30)
                require(isinstance(error, ValueError) and 'inspect by ID' in str(error),
                        'client did not observe the lost transport')
            until(lambda: notes(evidence, 'lost') == [attempt], 30)

            with frozen('wf-' + attempt) as tree:
                require(cargo_of(tree) == cargo_of(before), 'transport loss replaced Cargo')
                # A new process has only the ID and private spool, not the old channel.
                row = decode(subprocess.check_output(
                    [sys.executable, '-B', HERE / 'remote.py', 'inspect', 'flight'],
                    env={'HOME': str(root), 'PATH': '/usr/bin:/bin'}, timeout=130))
                require((row['attempt'], row['state'], row['releases']) == (attempt, 'claimed', 0),
                        'reconnect found different work')
                again = Host(state, 'flight')
                require(again.request('submit')['attempt'] == attempt, 'duplicate launch')
                refused(other, evidence)

                row = again.request('cancel')
                require((row['attempt'], row['state'], row['releases']) == (attempt, 'stopping', 0),
                        'cancellation credited a stop')
                container, = until(lambda: notes(evidence, 'removing'), 30)
                require(live(tree) == tree, 'descendants left before removal')
                refused(other, evidence)

            (evidence / 'removing').unlink()
            require(until(lambda: notes(evidence, 'removed')) == [container], 'wrong container removed')
            require(not listed('id=' + container) and not live(tree), 'descendant survived removal')
            # Physical stop alone is not enough: the staged source is still here.
            staged = 'source-' + attempt + '-*'
            require(list(service.glob(staged)), 'source cleanup was not held')
            require(again.request('inspect')['releases'] == 0, 'slot released before cleanup')
            refused(other, evidence)

            (evidence / 'removed').unlink()
            row = settled(again)
            require(row['attempt'] == attempt and row['state'] == 'cancelled' and 'check' not in row,
                    'cancel lost')
            require(not list(service.glob(staged)), 'slot released before source cleanup')
            require(other.request('submit')['attempt'] != attempt, 'shared attempts')
            row = settled(other)
            check_receipt(other.plan, row)
            require(row['outcome'] == 'success', 'released slot was unusable')
            starts = notes(evidence, 'cargo')
            require(starts == [attempt, row['attempt']], 'unexpected Cargo start')
            require(not list(service.glob('source-*')), 'source leaked')
            print('one-slot transport loss:', encode(dict(
                attempt=attempt, cargoStarts=starts.count(attempt),
                refusals=len(notes(evidence, 'refused')), next=row['attempt'])).decode(), flush=True)


def dependency_seed(image):
    return subprocess.check_output(['docker', 'run', '--rm', '--pull=never', '--network=none',
                                    '--read-only', '--workdir=/', '--user=65534:65534',
                                    '--entrypoint=sha256sum', 'sha256:' + image, '/dependencies.tar'],
                                   text=True, timeout=60).split()[0]


def prove(root, client, image, seed):
    state = root / '.wharfie-builder'
    service = root / 'service'
    state.mkdir(mode=0o700)
    service.mkdir(mode=0o700)
    record = partial(recording, root, client)

    with transport(root, service, state, seed) as pin, \
            register(service, state, pin, image, seed, slots=2) as (profile, ledger):
        evidence = root / 'create-loss'
        evidence.mkdir(mode=0o700)
        (evidence / 'created').touch()
        with daemon(service, ledger, evidence):
            pending = record('creation')
            attempt = pending.request('submit')['attempt']
            container, = until(lambda: notes(evidence, 'created'))
            held, = ledger.held()
            require(held['attempt'] == attempt and held['container'] is None and held['engine']
                    and listed('id=' + container) == container, 'missing lost-create evidence')
        require(pending.request('cancel')['state'] == 'stopping', 'early release after lost create')
        with daemon(service, ledger):
            result = settled(pending)
            require(result['state'] == 'cancelled' and result['attempt'] == attempt
                    and not listed('id=' + container) and not list(service.glob('source-*')),
                    'lost create not reconciled')
            print('Recovered a lost Docker creation reply after daemon death.', flush=True)
            lost = record('lost')
            # Send all bytes and close the channel without consuming the acknowledgement.
            try:
                with lost.exchange('submit'):
                    until(lambda: ledger.ledger.inspect('lost'))
                    raise ConnectionResetError
            except ConnectionResetError:
                pass
            first = Host(state, 'lost').request('inspect')
            held = running(first)
            require(lost.request('submit')['attempt'] == first['attempt'], 'duplicate launch')
            with frozen(held, require_lock=True) as tree:
                locks = cargo_locks(tree)
                broken = record('broken', broken=True)
                before = time.monotonic()
                submitted = broken.request('submit')
                require(submitted['attempt'] != first['attempt'], 'shared attempts')
                result = settled(broken)
                check_receipt(broken.plan, result)
                require(result['outcome'] == 'compile-error' and any(
                    event['path'] == 'src/main.rs' and event['code'] == 'E0599'
                    for event in result['diagnostics']), 'missing broken edit diagnostic')
                print('loopback cold error completion seconds:', time.monotonic() - before, flush=True)
                require(live(tree) == tree and locks & cargo_locks(tree),
                        'first worktree did not retain its Cargo lock')
                print('second check completed while the first Cargo lock was held', flush=True)
            fixed = settled(lost)
            check_receipt(lost.plan, fixed)
            require(fixed['outcome'] == 'success', 'fixed edit failed')
            seeded_trial(root, client, profile, seed)
            cancelled = record('cancel')
            running(cancelled.request('submit'))
            cancelled.request('cancel')
            stopped = settled(cancelled)
            require(stopped['state'] == 'cancelled' and 'check' not in stopped, 'cancel lost')
            interrupted = record('restart')
            name = running(interrupted.request('submit'))
            removed = record('removed')
            removed_name = running(removed.request('submit'))
        # Simulate a lost removal response after the daemon died. The other
        # job still has a live process tree for the new supervisor to remove.
        subprocess.check_call(['docker', 'rm', '-f', removed_name])
        require(removed.request('inspect')['releases'] == 0, 'unobserved removal released slot')
        stopping = Host(state, 'restart').request('cancel')
        require(('wf-' + stopping['attempt'], stopping['state'], stopping['releases'])
                == (name, 'stopping', 0), 'early release or wrong attempt after daemon loss')
        with daemon(service, ledger):
            stopped = settled(interrupted)
            require(stopped['attempt'] == stopping['attempt'] and stopped['state'] == 'cancelled'
                    and stopped['outcome'] is None and 'check' not in stopped, 'restart lost cancellation')
            reconciled = settled(removed)
            require('wf-' + reconciled['attempt'] == removed_name and reconciled['outcome'] == 'worker-error',
                    'removal not reconciled')
            require(name not in subprocess.check_output(['docker', 'ps', '-a', '--format', '{{.Names}}'],
                                                        text=True).splitlines(), 'container leaked')
            linked = record('link', recipe='build')
            submitted = linked.request('submit')
            winner = settled(linked)
            require(winner['attempt'] == submitted['attempt'] and winner['outcome'] == 'success'
                    and winner.get('artifact'), 'link failed')
        with daemon(service, ledger):
            linked = Host(state, 'link')
            dest = root / 'moved'
            receipt = linked.download(dest)
            require(receipt == winner['artifact'], 'restart changed the linked winner')
            # Exercise the received bytes here and hand the same file to a fresh runner.
            subprocess.check_call([sys.executable, '-B', HERE / 'artifact/receive_test.py'],
                                  env=dict(os.environ, BUILDER_BINARY=str(dest), BUILDER_IMAGE=image))
            require(linked.request('inspect')['artifact'] == receipt, 'winner changed')
            ledger.ledger.retire(revoke=True)
            require('artifact' not in linked.request('inspect'), 'revocation ignored')
            require(not list(service.glob('source-*')), 'source leaked')
    return dest, receipt


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.getuid() != 0, 'hosted Linux only')
    # Keep authorized_keys under the runner's home for OpenSSH StrictModes.
    with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
        builder, digest = Path(sys.argv[1]).resolve(), sys.argv[2].removeprefix('sha256:')
        dependencies = dependency_seed(digest)
        binary, winner = prove(Path(tmp), builder, digest, dependencies)
        prove_transport_loss(Path(tmp) / 'one-slot', builder, digest, dependencies)
        if len(sys.argv) == 4:
            with Path(sys.argv[3]).open('xb') as output, binary.open('rb') as source:
                shutil.copyfileobj(source, output)
            with open(os.environ['GITHUB_OUTPUT'], 'a') as outputs:
                print('sha256=' + winner['sha256'], file=outputs)
