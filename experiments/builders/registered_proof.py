"""Hosted-only destructive fault trial on a fresh, installed two-slot v2 kit."""

from contextlib import ExitStack, closing, contextmanager
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import time

from dispatch import decode, encode, job_path, require
from ssh_proof import cargo_locks, cargo_of, compiler, frozen, listed, live, notes, transport, until


HERE = Path(__file__).resolve().parent
MODULE = 'dispatcher/src/plan.rs'
IGNORED = 'dispatcher/src/unshared.rs'


def worktrees(root, fixture, trees):
    """Git belongs to the disposable controller, outside the timed native path."""
    repo = root / 'repository'
    shutil.copytree(fixture, repo)

    def git(*args):
        subprocess.check_call(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
                               '-c', 'user.email=fixture@example.org', *args], cwd=repo,
                              env=dict(HOME=str(root), PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1'),
                              timeout=20)

    git('init', '-q')
    git('add', 'Cargo.toml', 'Cargo.lock', 'dispatcher')
    git('commit', '-qm', 'Synthetic registered input')
    common = repo / '.git'
    with (common / 'info/exclude').open('a') as f:
        f.write(f'\n/{IGNORED}\n')
    for tree in trees:
        git('worktree', 'add', '--quiet', '--detach', tree, 'HEAD')
        (tree / IGNORED).write_text('compile_error!("unshared");\n')
    return str(common)


def interrupt_ssh(process):
    """Cut the actual SSH channel without killing its native parent."""
    def connected():
        require(process.poll() is None, 'native client exited before transport loss')
        children = Path(f'/proc/{process.pid}/task/{process.pid}/children').read_text().split()
        if len(children) == 1:
            pid = int(children[0])
            if Path(f'/proc/{pid}/exe').resolve() == Path('/usr/bin/ssh').resolve():
                return pid
    os.kill(until(connected, 15), signal.SIGKILL)


def overlapping(a, b):
    # Before either pause, recheck the first tree's process identities
    # after observing the second. A frozen peer alone cannot prove overlap.
    left = compiler('wf-' + a)
    if not left:
        return None
    right = compiler('wf-' + b)
    if not right:
        return None
    locks = cargo_locks(left), cargo_locks(right)
    if all(locks) and all({'cargo', 'rustc'} <= set(live(tree).values()) for tree in (left, right)):
        require(not left.keys() & right.keys() and locks[0].isdisjoint(locks[1]),
                'compiler processes or write locks are shared')
        return cargo_of(left), cargo_of(right)


def writable_tree(tree, attempt, checkout):
    pid, _ = cargo_of(tree)[0]
    info, = decode(subprocess.check_output(['docker', 'inspect', 'wf-' + attempt], timeout=10))
    env = dict(item.split('=', 1) for item in info['Config']['Env'])
    paths = dict(HOME='/work/home', TMPDIR='/work/tmp', CARGO_HOME='/work/cargo',
                 CARGO_TARGET_DIR='/work/target')
    require(all(env[key] == path for key, path in paths.items())
            and info['HostConfig']['ReadonlyRootfs']
            and 'rw' in info['HostConfig']['Tmpfs']['/work'].split(',')
            and not any(m['RW'] and m['Type'] != 'tmpfs' for m in info['Mounts']),
            'unexpected writable state')
    source, = [Path(m['Source']) for m in info['Mounts'] if m['Destination'] == '/source']
    require((source / MODULE).read_bytes() == (checkout / MODULE).read_bytes()
            and not (source / IGNORED).exists() and not (source / '.git').exists(),
            'wrong edit mounted for compiler')
    # Use the live Cargo process's mount namespace, not an image/config
    # prediction. The proof runner needs root to dereference procfs here.
    stats = subprocess.check_output(['sudo', '-n', 'stat', '-Lc', '%d:%i',
                                     *(f'/proc/{pid}/root{path}' for path in paths.values())],
                                    text=True, timeout=10).splitlines()
    require(len(set(stats)) == len(paths), 'missing or aliased scratch directories')
    return set(stats)


@contextmanager
def daemon(command, db, root):
    start = time.time()
    process = subprocess.Popen([*command, 'serve'], cwd=root,
                               env=dict(HOME=str(root), PATH='/usr/bin:/bin'))
    try:
        def ready():
            require(process.poll() is None, 'installed daemon died')
            return db.execute('SELECT heartbeat FROM service').fetchone()[0] >= start
        until(ready)
        yield
    finally:
        process.kill()
        process.wait(timeout=10)


class Clients:
    def __init__(self, root, binary, fixture, db, stack):
        self.binary, self.home, self.db, self.stack = binary, root / 'author', db, stack
        self.home.mkdir(mode=0o700)
        self.state = self.home / '.wharfie-builder/ssh-v1'
        self.expected = []
        trees = [root / name for name in ('alpha', 'bravo')]
        self.common = worktrees(root, fixture, trees)
        for tree in trees:
            with (tree / MODULE).open('a') as f:
                f.write(f'\n// {tree.name}\n')
        self.run('host', 'import', 'cold', '--profile', root / 'profile', '--identity', root / 'client')

    def probe(self):
        cap = self.run('host', 'probe', 'cold')['capabilities']
        require(cap['protocol'] == cap['slots'] == 2 and cap['seed'] is None,
                'not a registered two-slot cold worker')

    def start(self, *args, cwd=None):
        p = subprocess.Popen([self.binary, *args, '--json'], start_new_session=True, stdout=subprocess.PIPE,
                             cwd=cwd or self.home, env=dict(PATH='', HOME=str(self.home),
                                                           WHARFIE_BUILDER_GIT_COMMON_DIR=self.common,
                                                           WHARFIE_BUILDER_TIMING='1'))
        def stop():
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait(timeout=10)
        self.stack.callback(stop)
        return p

    def finish(self, p, status):
        budget = 1050 if p.args[1:3] == ['ssh', 'check'] else 135
        events = list(map(decode, p.communicate(timeout=budget)[0].splitlines()))
        require(p.returncode == status and events,
                f'unexpected native exit {p.returncode}, expected {status}')
        if p.args[1] == 'ssh' and p.args[2] in ('check', 'inspect', 'cancel'):
            require([e for e in events if e.get('event') == 'result'] == [events[-1]]
                    and events[-1]['exitCode'] == status, 'missing or inconsistent native result')
        return events[-1]

    def run(self, *args, status=0, cwd=None):
        return self.finish(self.start(*args, cwd=cwd), status)

    def send(self, key, *, authorized=True):
        cwd = self.home.parent / ('bravo' if key == 'bravo' else 'alpha')
        plan = self.run('ssh', 'plan', 'check', '--host', 'cold', cwd=cwd)
        require(IGNORED not in plan['plan']['manifest']['files'], 'lost shared Git exclusions')
        if authorized:
            self.expected.append([key, plan['requestDigest']])
        return self.start('ssh', 'check', '--host', 'cold', '--submission', key,
                          '--plan', plan['digest'], cwd=cwd)

    def row(self, key):
        return self.db.execute('SELECT * FROM jobs WHERE submission=?', (key,)).fetchone()

    def control(self, key, state, op='inspect'):
        value = self.run('ssh', op, '--submission', key)
        row = self.row(key)
        require(value['state'] == state and all(value[k] == row[k] for k in row.keys()),
                'wrong original attempt or state')
        return value

    def busy(self, key):
        held = self.db.execute('SELECT count(*) FROM jobs WHERE releases=0').fetchone()[0]
        require(held == 2, 'premature release')
        row = self.finish(self.send(key), 1)
        require(row['state'] == 'busy' and row['releases'] == 1 and row['deadline'] == 0
                and not row['certified'] and not self.db.execute(
                    'SELECT 1 FROM payloads WHERE attempt=?', (row['attempt'],)).fetchone(),
                'full host did not durably refuse')
        self.control(key, 'busy')
        self.control(key, 'busy', 'cancel')


def faults(root, tools, service, gates, command, db, clients):
    # Test-only observation of *every* occupancy transition, including
    # short-lived overcommit which a polling sampler would miss.
    db.executescript('''
        CREATE TABLE occupancy(n INTEGER);
        CREATE TABLE released(attempt TEXT PRIMARY KEY);
        CREATE TRIGGER once_only AFTER UPDATE OF releases ON jobs WHEN NEW.releases=1 BEGIN
          INSERT INTO released VALUES(NEW.attempt);
        END;
        CREATE TRIGGER arrivals AFTER INSERT ON jobs BEGIN
          INSERT INTO occupancy SELECT count(*) FROM jobs WHERE releases=0;
        END;
        CREATE TRIGGER departures AFTER UPDATE OF releases ON jobs BEGIN
          INSERT INTO occupancy SELECT count(*) FROM jobs WHERE releases=0;
        END;
    ''')
    for gate in ('acknowledgement', 'removing', 'removed'):
        (gates / gate).touch()
    # Kill the daemon before unpausing its live peer on context exit.
    with ExitStack() as paused, daemon(command, db, root):
        clients.probe()  # A fresh registration is offline until the first daemon heartbeat.
        first = clients.send('alpha')
        a = until(lambda: clients.row('alpha'))['attempt']
        until(lambda: notes(gates, 'cargo') == [a])
        running = until(lambda: compiler('wf-' + a))
        interrupt_ssh(first)
        lost = clients.finish(first, 3)
        require(lost['attempt'] is None and not lost['certified'], 'acknowledgement not lost')
        until(lambda: notes(gates, 'lost') == [a], 30)
        second = clients.send('bravo')
        b = until(lambda: clients.row('bravo'))['attempt']
        until(lambda: notes(gates, 'cargo') == [a, b])
        compilers = until(lambda: overlapping(a, b))
        with frozen('wf-' + a, require_lock=True) as left:
            right = paused.enter_context(frozen('wf-' + b, require_lock=True))
            require(a != b and live(left) == left and live(right) == right
                    and cargo_of(running) == cargo_of(left)
                    and compilers == (cargo_of(left), cargo_of(right))
                    and not (left.keys() & right.keys()) and not (cargo_locks(left) & cargo_locks(right))
                    and not (writable_tree(left, a, root / 'alpha') & writable_tree(right, b, root / 'bravo')),
                    'no independent overlapping compiler trees')
            clients.busy('uncertain')
            # Wait for the actual inspection reply, not just a child in SSH startup.
            (gates / 'inspection').touch()
            require(until(lambda: notes(gates, 'inspection'), 15) == [b]
                    and (job_path(clients.state, 'bravo') / 'attempt').read_text() == b,
                    'missing bound inspection')
            interrupt_ssh(second)
            require(clients.finish(second, 3)['attempt'] == b, 'lost durable binding')
            until(lambda: notes(gates, 'lost') == [a, b], 30)
            # Exercise the check retry while the original packet is still
            # available and no attempt was learned. The pre-dedup journal
            # must see no submission even if the same ID would be accepted.
            job = job_path(clients.state, 'alpha')
            require((job / 'blobs').is_dir() and not (job / 'attempt').exists(),
                    'missed the uncertain retry window')
            (gates / 'inspection').touch()
            retry = clients.start('ssh', 'check', '--host', 'cold', '--submission', 'alpha',
                                  '--plan', lost['planDigest'], cwd=root / 'alpha')
            until(lambda: notes(gates, 'inspection') == [b, a], 15)
            interrupt_ssh(retry)
            require(clients.finish(retry, 3)['attempt'] is None
                    and notes(gates, 'submit') == clients.expected, 'uncertain retry resubmitted')
            until(lambda: notes(gates, 'lost') == [a, b, a], 30)
            require(clients.control('alpha', 'claimed')['attempt'] == a, 'lost original attempt')
            (gates / 'cancellation').touch()
            cancel = clients.start('ssh', 'cancel', '--submission', 'alpha')
            require(until(lambda: notes(gates, 'cancellation'), 15) == [a]
                    and (job_path(clients.state, 'alpha') / 'cancelled').is_file(),
                    'cancel reply or durable local fence missing')
            interrupt_ssh(cancel)
            require(clients.finish(cancel, 3)['attempt'] == a, 'lost cancellation changed attempt')
            until(lambda: notes(gates, 'lost') == [a, b, a, a], 30)
            require(clients.control('alpha', 'stopping', 'cancel')['releases'] == 0, 'early release')
            container, = until(lambda: notes(gates, 'removing'))
            require(live(left) == left, 'stopped before held removal')
            clients.busy('stopping')
        (gates / 'removing').unlink()
        require(until(lambda: notes(gates, 'removed')) == [container], 'wrong removal')
        require(not listed('id=' + container) and not live(left)
                and list(service.glob('source-' + a + '-*')), 'missing post-removal barrier')
        clients.busy('cleanup')
        require(live(right) == right, 'peer compiler disappeared')
        # Crash with one lost rm reply and a second live compiler.
    (gates / 'removed').unlink()
    with daemon(command, db, root):
        clients.control('alpha', 'cancelled')
        require(clients.control('bravo', 'complete')['outcome'] == 'worker-error'
                and not live(right), 'restart did not stop original tree')
        (gates / 'created').touch()
        pending = clients.send('creation')
        created, = until(lambda: notes(gates, 'created'))
        c = clients.row('creation')['attempt']
        require(db.execute('SELECT container FROM payloads WHERE attempt=?', (c,)).fetchone()[0] is None
                and listed('id=' + created) == created, 'missed lost-create window')
    (gates / 'created').unlink()
    with daemon(command, db, root):
        require(clients.finish(pending, 1)['outcome'] == 'worker-error'
                and not listed('id=' + created), 'lost create not recovered')
        success = clients.finish(clients.send('after'), 0)
        require(success['certified'] and success['check']['seed'] is None
                and success['check']['fresh'] is False, 'recovered slot was unusable')
        replay = clients.run('ssh', 'check', '--host', 'cold', '--submission', 'after', cwd=root / 'alpha')
        require(replay['check'] == success['check'], 'same-ID check changed the winner')
        require(clients.control('after', 'complete', 'cancel')['check'] == success['check'],
                'late cancellation changed the winner')
        clients.control('cleanup', 'busy')
        subprocess.check_output([sys.executable, '-B', tools / 'supervisor.py', service, 'revoke'], timeout=30)
        require(not clients.control('after', 'complete')['certified'], 'revoked receipt certified')
        refused = clients.finish(clients.send('preflight', authorized=False), 3)
        trace = decode((job_path(clients.state, 'preflight') / 'timing-check.json').read_bytes())
        require(trace['requestDigest'] == refused['digest'] and trace['receivedBytes'] > 0
                and trace['sentBytes'] == 0, 'revoked greeting did not prevent upload')
        require(clients.run('ssh', 'inspect', '--submission', 'preflight', status=3)['state'] == 'unknown',
                'unexpected preflight admission')
        require(clients.control('preflight', 'cancelled', 'cancel')['deadline'] == 0, 'missing fence')
    require(notes(gates, 'submit') == clients.expected, 'duplicate or missing pre-dedup send')
    require(notes(gates, 'cargo') == [a, b, success['attempt']], 'unexpected Cargo start')
    require(db.execute('SELECT max(n) FROM occupancy').fetchone()[0] == 2
            and db.execute('SELECT count(*) FROM released').fetchone()[0] == 4
            and not db.execute('SELECT 1 FROM jobs WHERE releases!=1').fetchone()
            and not db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL').fetchone()
            and not list(service.glob('source-*')) and not list(clients.state.rglob('blobs'))
            and not clients.run('ssh', 'list')['jobs'], 'leaked capacity, source or recovery record')
    print(encode(dict(kind='wharfie.builder.registered-faults', schemaVersion=1,
                      peak=2, trees=[a, b], recoveredCreate=c, refusals=3,
                      sends=len(clients.expected), cargoStarts=3)).decode(), flush=True)


def prove(root, tools, binary, image, metadata):
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.getuid() != 0, 'hosted Linux only')
    root.mkdir(mode=0o700)
    service, gates = root / 'cold', root / 'gates'
    gates.mkdir(mode=0o700)
    installed = root / 'wharfie-builder'
    shutil.copyfile(binary, installed)
    installed.chmod(0o755)
    python = [sys.executable, '-E', '-s', '-B']
    command = [*python, HERE / 'ssh_fault_host.py', '--kit', tools, gates, service]
    register = [*python, tools / 'host/register.py']
    with transport(root, service, root, None, exchange=[*map(str, command), 'exchange']) as pin:
        endpoint = decode((root / 'host-forge.ssh.json').read_bytes())
        subprocess.check_output([*register, 'init', 'cold', '--root', service, '--host', endpoint['host'],
                                 '--port', str(endpoint['port']), '--user', endpoint['user'],
                                 '--host-key', root / 'host.pub', '--fingerprint', pin,
                                 '--image', image, '--slots', '2', '--marginal', metadata], timeout=30)
        subprocess.check_output([*register, 'export', 'cold', '--root', service, '--output', root / 'profile'],
                                timeout=30)
        with closing(sqlite3.connect(service / 'jobs.sqlite')) as db, ExitStack() as stack:
            db.row_factory = sqlite3.Row
            clients = Clients(root, installed, HERE / 'fixtures/marginal', db, stack)
            try:
                faults(root, tools, service, gates, command, db, clients)
                status = decode(subprocess.check_output([*register, 'drained', '--root', service], timeout=30))
                require(status['state'] == 'revoked'
                        and status['last_receipt_expiry'] == clients.row('after')['deadline'] + 86400,
                        'revoked drain did not preserve check horizon')
            finally:
                leaked = []
                for (attempt,) in db.execute('SELECT attempt FROM jobs').fetchall():
                    name = 'wf-' + attempt
                    if listed('name=' + name):
                        leaked.append(name)
                        subprocess.check_call(['docker', 'rm', '-f', name], timeout=30)
                if sys.exc_info()[0] is None:
                    require(not leaked, 'worker leaked a container')
