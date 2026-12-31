"""Local acceptance: installed clients, disposable OpenSSH and real supervisor ledger.

Only Cargo evidence and the model are synthetic. Never run a project or Docker.
Use an unprivileged account, an empty disposable HOME and fresh loopback keys.
"""

import argparse
import base64
from contextlib import contextmanager, closing
import getpass
import json
import os
from pathlib import Path
import shlex
import shutil
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from benchmark import FIXTURE
from dispatch import decode, encode, identity
from supervisor import Supervisor
from worker import require, sha


HERE = Path(__file__).resolve().parent
SESSION = 'ses_fixture_host'


def run(*args, cwd, env, data=None, status=0, timeout=40):
    cmd = subprocess.run(args, cwd=cwd, env=env, input=encode(data) if data else b'',
                         capture_output=True, timeout=timeout)
    if cmd.returncode != status:
        raise RuntimeError(f'{args}: exit {cmd.returncode}: {cmd.stdout!r} {cmd.stderr!r}')
    return cmd.stdout


@contextmanager
def endpoint(root, app, registered):
    """Only the generated client can run the forced, source-bounded exchange."""
    cfg = root / 'sshd_config'
    service = root / 'service'
    for key in ('host', 'client'):
        subprocess.check_call(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', root / key])
    pin = subprocess.check_output(['ssh-keygen', '-lf', root / 'host.pub'], text=True).split()[1]
    user = getpass.getuser()
    exchange = shlex.join([sys.executable, '-E', '-s', '-B', str(HERE / 'supervisor.py'),
                           str(service), 'exchange'])
    cfg.write_text(f'''HostKey {root}/host
AllowUsers {user}
PermitRootLogin no
UsePAM no
AuthenticationMethods publickey
AuthorizedKeysFile {root}/client.pub
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
PermitTTY no
PermitUserRC no
ForceCommand {exchange}
''')

    class Exchange(socketserver.BaseRequestHandler):
        def handle(self):
            if online.is_set():
                with (root / 'sshd.log').open('ab') as log:
                    subprocess.run(['/usr/sbin/sshd', '-e', '-i', '-f', cfg],
                                   stdin=self.request, stdout=self.request, stderr=log, timeout=25)

    online = threading.Event()
    online.set()
    host = '127.0.0.1'
    with socketserver.ThreadingTCPServer((host, 0), Exchange) as server:
        admin = [sys.executable, '-B', HERE / 'host/register.py']
        prepare = []
        if registered:
            metadata = root / 'metadata'
            metadata.mkdir()
            for name in ('Cargo.toml', 'Cargo.lock'):
                shutil.copyfile(app / name, metadata / name)
            prepare = ['--marginal', metadata, '--seed', 'b' * 64]
        subprocess.check_output([*admin, 'init', 'forge', '--root', service, '--host', host,
                                 '--user', user, '--port', str(server.server_address[1]),
                                 '--host-key', root / 'host.pub', '--fingerprint', pin,
                                 '--image', 'a' * 64, '--slots', '2', '--max-seconds', '60',
                                 '--micros-per-second', '10', *prepare])
        subprocess.check_output([*admin, 'export', 'forge', '--root', service,
                                 '--output', root / 'forge.json'])
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield service, online
        finally:
            server.shutdown()
            thread.join()


class Worker:
    """Serve queued packets until a test barrier. Track only source fingerprints."""

    def __init__(self, root, files, module):
        self.root, self.files, self.module = root, files, module
        self.hold = threading.Event()
        self.stop = threading.Event()
        self.seen = {}
        self.errors = []
        self.peak = 0

    def serve(self):
        try:
            service = Supervisor(self.root)
            with closing(service.db):
                while not self.stop.is_set():
                    pending = service.tick()
                    self.peak = max(self.peak, len(pending))
                    for attempt in pending:
                        self.process(service, attempt)
                    self.stop.wait(.05)
        except Exception as exc:
            self.errors.append(exc)

    def process(self, service, attempt):
        found = service.db.execute('SELECT packet FROM payloads WHERE attempt=?', (attempt,)).fetchone()
        if not found or not found[0]:
            return  # cancellation
        packet = decode(found[0])
        key = packet['receipt']['submission']
        plan = decode(packet['request'])
        files = plan['manifest']['files']
        require(set(files) == self.files, 'incomplete or widened upload')
        module = files[self.module]['sha256']
        self.seen[key] = module
        if self.hold.is_set() or not service.ledger.claim(key, attempt):
            return
        broken = b'words.lun()' in base64.b64decode(packet['blobs'][module])
        digest = packet['receipt']['digest']
        proof = identity(plan, key, attempt)
        proof.update(kind='wharfie.builder.check.v1', digest=digest, seed=plan.get('seed'),
                     reused_dependency='seed' in plan, exit_code=101 if broken else 0,
                     fresh=None if broken else False)
        if 'project' in plan:
            proof.update(kind='wharfie.builder.check.v2', project=plan['project'])

        def publish(db, winner):
            if broken:
                error = dict(submission=key, digest=digest, attempt=attempt,
                             sourceDigest=proof['source'], path=self.module, line=3, column=9,
                             code='E0599', message='synthetic private diagnostic')
                db.execute('INSERT INTO diagnostics VALUES(?,?)', (attempt, encode(error)))
            db.execute('UPDATE payloads SET receipt=?,expires=? WHERE attempt=?',
                       (encode(proof), winner['deadline'] + 86400, attempt))

        service.ledger.settle(key, attempt, 'compile-error' if broken else 'success',
                              stopped=True, publish=publish)

    def until(self, condition, seconds=45):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if self.errors:
                raise self.errors[0]
            if result := condition():
                return result
            time.sleep(.1)
        raise TimeoutError(f'missing evidence; peak={self.peak}, selected jobs={len(self.seen)}')


def native(client, app, root, module, registered):
    home = root / 'paired'
    home.mkdir()

    def cli(*args, status=0):
        lines = run(client, *args, '--json', status=status, cwd=app,
                    env={'HOME': str(home), 'PATH': ''}).splitlines()
        return decode(lines[-1])

    cli('host', 'import', 'forge', '--profile', root / 'forge.json', '--identity', root / 'client')
    local = cli('host', 'describe', 'forge')
    cap = cli('host', 'probe', 'forge')['capabilities']
    require(cap['protocol'] == (2 if registered else 1), 'wrong negotiated protocol')
    source = app / module
    original = source.read_text()
    for broken, key in [(True, 'bad'), (False, 'good')]:
        source.write_text(original.replace('words.len()', 'words.lun()') if broken else original)
        plan = cli('ssh', 'plan', 'check', '--host', 'forge')
        require(local['registrationDigest'] == plan['registrationDigest'], 'registration drift')
        row = cli('ssh', 'check', '--host', 'forge', '--plan', plan['digest'], '--submission', key,
                  status=2 if broken else 0)
        require(row['certified'] and row['check']['source'] == plan['sourceDigest']
                and row['digest'] == plan['requestDigest']
                and (not broken or row['diagnostics'][0]['path'] == module), 'bad native result')
        require(cli('ssh', 'inspect', '--submission', key)['check'] == row['check'], 'lost receipt')
    print(f'Protocol {cap["protocol"]}: installed client, registered service, E0599, fix, inspect passed.',
          flush=True)
    # Model another controller holding the entire service. An accepting
    # greeting is not a capacity guarantee. Keep the first ID across recovery.
    service = Supervisor(root / 'service')
    with closing(service.db):
        external = [service.ledger.reserve(dict(submission=f'held-{i}', placement='host-forge',
                                                digest='c' * 64), int(time.time()) + 300)
                    for i in range(2)]
        check = ('ssh', 'check', '--host', 'forge', '--submission', 'full')
        rc = 1 if registered else 3
        row = cli(*check, status=rc)
        for held in external:
            service.ledger.cancel(held['submission'], held['attempt'])
        if registered:
            require(row['state'] == 'busy' and row['releases'] == 1 and not row['certified'],
                    'missing fenced capacity refusal')
        else:
            require(cli('ssh', 'inspect', '--submission', 'full', status=3)['state'] == 'unknown',
                    'ambiguous v1 rejection must not be retried')
        fence = cli('ssh', 'cancel', '--submission', 'full')
        require(fence['state'] == ('busy' if registered else 'cancelled') and fence['deadline'] == 0
                and cli(*check, status=1)['attempt'] == fence['attempt'],
                'lost terminal fence when capacity returned')
    print('Full-service response and original-ID fencing passed.', flush=True)
    return home


def review(root, app, paired, client, mi, plugin, worker, online):
    private = root / 'private'
    private.mkdir()
    env = dict(HOME=str(root), TMPDIR=str(root), MI_HOME=str(private), PATH=os.environ['PATH'],
               OPENCODE_SESSION_ID=SESSION, OPENCODE_DISABLE_MODELS_FETCH='1',
               XDG_CONFIG_HOME=str(root / 'config'), XDG_CACHE_HOME=str(root / 'cache'),
               XDG_DATA_HOME=str(root / 'data'), XDG_STATE_HOME=str(root / 'state'))
    plugins = root / 'config/opencode/plugins'
    plugins.mkdir(parents=True)
    shutil.copyfile(plugin, plugins / 'fixture.js')
    names = ['astra', 'opus', 'neon']
    (private / 'crew.json').write_bytes(encode({k: 'fixture/review' for k in names}))
    (root / 'trial.json').write_bytes(encode(dict(mi=str(mi), module=worker.module)))

    def git(*args):
        return run('git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Trial',
                   '-c', 'user.email=trial@example.org', *args, cwd=app, env=env)

    def cli(*args, data=None):
        return decode(run(mi, *args, data=data, cwd=app, env=env))

    def finish(key, phase):
        def collect():
            result = cli('status', key)
            if result['phase'] not in ('running', 'cancelling'):
                require(result['phase'] == phase, f'unexpected review outcome: {result["attempts"]}')
                return result['attempts']
        attempts = worker.until(collect)
        cli('finish', key, data=dict(answer='yes', action='accept', evidence='Synthetic trial'))
        require(not cli('cleanup', key)['kept'], 'checkout retained')
        return attempts

    git('init', '-q')
    git('commit', '-qm', 'Empty root', '--allow-empty')
    (app / '.gitignore').write_text('local/\n')
    git('add', '.')
    git('commit', '-qm', 'Locked fixture')
    trial = dict(key='builders', base='HEAD^', claim='Synthetic check', seconds=120,
                 context='PUBLIC_TASK BUILDER_TRIAL',
                 strategy='parallel', reviewers=names, answer='no', action='hold',
                 evidence='PRIVATE_BASELINE')
    pair = [client, paired, 'forge']
    count = len(worker.seen)
    preview = cli('builder', 'preview', *pair)
    require(len(worker.seen) == count, 'preview uploaded source')
    enabled = cli('builder', 'enable', *pair, preview['digest'])
    require(enabled['enabled'] and len(worker.seen) == count + 1, f'baseline failed: {enabled}')
    baseline = list(worker.seen)
    worker.hold.set()
    key = cli('start', data=trial)['run']
    try:
        def blocked():
            card = cli('cards', SESSION)['cards'][0]
            if card['phase'] != 'running':
                raise RuntimeError(f'early completion: {cli("status", key)["attempts"]}')
            text = json.dumps(card)
            require(not any(s in text for s in ['E0599', 'passed', 'compile_error', 'diagnostics',
                                                'synthetic private', 'findings', 'submission']),
                    'unsealed reviewer result')
            if not ((root / 'broken/pending').exists() and (root / 'stale/pending').exists()
                    and len(worker.seen) == len(baseline) + 2):
                return False
            # Prove actual local queuing, not simply a slow third reviewer.
            with closing(sqlite3.connect(f'file:{private}/reviews.sqlite?mode=ro', uri=True)) as db:
                jobs = db.execute('SELECT state,submission IS NOT NULL FROM builder_jobs '
                                  'WHERE run=? AND ended IS NULL ORDER BY seq', (key,)).fetchall()
            return jobs == [('sending', 1), ('sending', 1), ('waiting', 0)]

        try:
            worker.until(blocked, seconds=45)
        except TimeoutError as exc:
            card = cli('cards', SESSION)['cards'][0]
            roles = [p.name for p in root.iterdir() if p.name in ('broken', 'stale', 'automatic')]
            cli('cancel', key)
            worker.until(lambda: cli('status', key)['phase'] not in ('running', 'cancelling'))
            raise RuntimeError(f'roles={roles}, stalled review: {card["rows"]}') from exc
        require(len(worker.seen) == len(baseline) + 2, 'third launch before release')
        require(cli('start', data=trial)['run'] == key, 'duplicate enrollment')
    finally:
        worker.hold.clear()
    attempts = finish(key, 'awaiting_finish')
    require(len(attempts) == 3 and all(a.get('bundle') and not a['dirty']
                                       and a['builder']['state'] == 'passed'
                                       and a['builder']['coverage'] == 'linux-dev' for a in attempts),
            f'missing verified patch: {[a.get("builder") for a in attempts]}')
    require(all(not Path(a['directory']).exists() for a in attempts), 'checkout not removed')
    require('synthetic private' not in json.dumps(cli('cards', SESSION)), 'diagnostic leaked on cards')
    sent = [v for k, v in worker.seen.items() if k not in baseline]
    initial = (app / worker.module).read_text()
    edits = {tag: f'{initial}\n// {tag}\n'.encode()
             for tag in ('interactive', 'committed', 'fixed', 'automatic')}
    edits['broken'] = initial.replace('words.len()', 'words.lun()').encode()
    require(sorted(sent) == sorted(map(sha, edits.values())),
            f'wrong interactive and patch checks: {len(sent)} jobs')
    for a in attempts:
        git('fetch', '--no-tags', a['bundle'], 'HEAD')
        tip = git('rev-parse', 'FETCH_HEAD').decode().strip()
        blob = git('show', f'{tip}:{worker.module}')
        require(tip == a['tip'] and sha(blob) in sent
                and a['builder']['recovered'] == (blob == edits['fixed']),
                'proposed tip not covered')
    (app / worker.module).write_text(initial + '\n// combined\n')
    git('commit', '-qam', 'Combined edit')
    if preview['client']['host']['schemaVersion'] == 2:
        service = Supervisor(worker.root)
        with closing(service.db):
            held = [service.ledger.reserve(dict(submission=f'owner-held-{i}', placement='host-forge',
                                                digest='d' * 64), int(time.time()) + 300)
                    for i in range(2)]
            try:
                full = cli('builder', 'check')
                require(full['state'] == 'busy' and full['settled'] and not cli('builder', 'status')['unresolved'],
                        'registered busy reply held a permit or certified a patch')
            finally:
                for job in held:
                    service.ledger.cancel(job['submission'], job['attempt'])
    combined = cli('builder', 'check')
    require(combined['state'] == 'passed' and not combined['stale']
            and combined['revision'] == git('rev-parse', 'HEAD').decode().strip()
            and list(worker.seen.values())[-1] == sha((app / worker.module).read_bytes()),
            'missing separate combined check')
    print('Three OpenCode reviewers, two slots: bounded helper, sealed cards, five edit/patch checks, '
          'bundle cleanup and combined check passed.', flush=True)

    worker.hold.set()
    count = len(worker.seen)
    key = cli('start', data=dict(trial, key='cancel', strategy='standard', reviewers=names[:1]))['run']
    worker.until(lambda: len(worker.seen) == count + 1)
    # Break transport after admission. A different CLI process must be able to
    # settle the original ID without the session, reviewer checkout or grant.
    online.clear()
    try:
        cli('cancel', key)
        finish(key, 'cancelled')
        offline = cli('builder', 'status')
        require([j['submission'] for j in offline['unresolved']] == [list(worker.seen)[-1]],
                'lost unresolved launch')
        disabled = cli('builder', 'disable')
        require(not disabled['enabled'] and disabled['unresolved'], 'disable lost the pending ID')
        # Remove only the mutable alias in this disposable native HOME. The
        # original job remains authoritative for control after a rotation.
        (paired / '.wharfie-builder/ssh-v1/host-forge.json').unlink()
    finally:
        online.set()
    recovered = cli('builder', 'reconcile')
    require(not recovered['unresolved'] and recovered['reconciled'][0]['recovered'],
            f'owner recovery failed: {recovered}')
    require(not recovered['enabled'], 'recovery reactivated a grant')
    require(not any(paired.rglob('blobs')), 'retained settled client source')
    require(len(worker.seen) == count + 1, 'unexpected retry')
    ledger = Supervisor(worker.root)
    with closing(ledger.db):
        job = ledger.ledger.inspect(list(worker.seen)[-1])
        require(job['state'] == 'cancelled' and job['releases'] == 1, 'missing cancellation fence')
    print('Disconnected cancellation, owner recovery and exactly one release passed.', flush=True)


def prove(root, client, registered, mi, plugin):
    app = root / 'project'
    fixture = HERE / 'fixtures/marginal' if registered else FIXTURE
    module = 'dispatcher/src/plan.rs' if registered else 'src/main.rs'
    files = {'Cargo.toml', 'Cargo.lock', module} | (
        {'dispatcher/src/main.rs', 'dispatcher/crew.example.json'} if registered else {'src/app.json'})
    for name in files:
        (app / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(fixture / name, app / name)
    (app / 'local').mkdir()
    (app / 'local/crew.json').write_text('never transfer')
    with endpoint(root, app, registered) as (service, online):
        worker = Worker(service, files, module)
        thread = threading.Thread(target=worker.serve)
        thread.start()
        try:
            home = native(client, app, root, module, registered)
            if mi:
                review(root, app, home, client, mi, plugin, worker, online)
        finally:
            worker.stop.set()
            thread.join()
            if worker.errors:
                raise worker.errors[0]
        ledger = Supervisor(service)
        with closing(ledger.db):
            require(not ledger.db.execute('SELECT 1 FROM jobs WHERE releases!=1').fetchone()
                    and not ledger.db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL').fetchone(),
                    'unsettled work or retained source')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('client', type=Path)
    parser.add_argument('--registered', action='store_true')
    parser.add_argument('--mi', type=Path, help='installed mi binary')
    parser.add_argument('--plugin', type=Path, help="Marginal's opencode/fixtures/dispatcher.js")
    args = parser.parse_args()
    if bool(args.mi) != bool(args.plugin):
        parser.error('supply both --mi and --plugin for the agent trial')
    require(os.getuid() != 0, 'run as a regular user')
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='mi-fixture-') as tmp:
        prove(Path(tmp).resolve(), args.client.resolve(strict=True), args.registered,
              args.mi.resolve(strict=True) if args.mi else None, args.plugin)
