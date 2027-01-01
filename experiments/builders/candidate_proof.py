"""Exercise the actual candidate downloads across a private, disposable CI bridge."""

import argparse
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

import registered_proof
from latency import collect
from controller_proof import bridge, controller
from dispatch import decode, job_path, require
from ssh_proof import running, transport, until


def checks(home, image, network, db, registered):
    # A new client process and container per invocation. Only its private home
    # (including the public starter) survives; no repo, compiler, Python or daemon.
    project = 'marginal' if registered else 'count-words'
    module = 'dispatcher/src/plan.rs' if registered else 'src/main.rs'

    def command(*args, app=False, detached=False):
        return ['docker', 'run', *(['--detach'] if detached else ['--rm']),
                '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                '--tmpfs=/tmp:rw,nosuid,nodev,mode=1777', '--network', network,
                '--user', f'{os.getuid()}:{os.getgid()}', '--env=HOME=/controller',
                '--mount', f'type=bind,source={home},target=/controller',
                f'--workdir=/controller/{project}' if app else '--workdir=/controller',
                image, '/wharfie-builder', *args]

    def run(*args, app=False, status=0):
        result = subprocess.run(command(*args, app=app), stdout=subprocess.PIPE, text=True, timeout=960)
        require(result.returncode == status, f'{args}: unexpected exit {result.returncode}')
        return result.stdout

    def job(key):
        return db.execute('SELECT * FROM jobs WHERE submission=?', (key,)).fetchone()

    def result(stream, row):
        events = [decode(line) for line in stream.splitlines()]
        last = events[-1]
        require(events[0]['event'] == 'recorded' and last['event'] == 'result'
                and last['attempt'] == row['attempt'] and last['digest'] == row['digest']
                and last['outcome'] == row['outcome'] and last['releases'] == 1
                and last['certified'] and last['check']['attempt'] == row['attempt'],
                'missing matching check receipt')
        return events

    run('host', 'import', 'forge', '--profile', '/controller/forge.json', '--identity', '/controller/key')
    local = decode(run('host', 'describe', 'forge', '--json'))
    probe = decode(run('host', 'probe', 'forge', '--json'))
    require(probe['capabilities']['protocol'] == (2 if registered else 1), 'wrong protocol')
    check = ['ssh', 'check', '--host', 'forge', '--json', '--submission']
    if not registered:
        # The cold starter gives us a long enough window to interrupt an active check.
        client = subprocess.check_output(command(*check, 'lost', app=True, detached=True),
                                         text=True, timeout=30).strip()
        try:
            first = until(lambda: job('lost'))
            running(first)
        finally:
            subprocess.check_call(['docker', 'rm', '-f', client], timeout=30)
        require(first['attempt'] == decode(run('ssh', 'inspect', '--submission', 'lost', '--json'))['attempt'],
                'could not recover the running job')
        stopping = decode(run('ssh', 'cancel', '--submission', 'lost', '--json'))
        require(stopping['attempt'] == first['attempt'] and stopping['state'] == 'stopping'
                and stopping['releases'] == 0, 'cancel did not hold the running attempt')
        until(lambda: job('lost')['releases'] == 1)
        # The worker commit does not reconcile the disconnected client's
        # spool. A fresh installed process must observe the original winner.
        final = decode(run('ssh', 'inspect', '--submission', 'lost', '--json'))
        require(final['attempt'] == first['attempt'] and final['digest'] == first['digest']
                and final['state'] == job('lost')['state'] == 'cancelled' and final['releases'] == 1
                and not final['certified'], 'cancel did not stop the original attempt')

    main = home / project / module
    original = main.read_text()
    main.write_text(original.replace('words.len()', 'words.lun()'))
    plan = decode(run('ssh', 'plan', 'check', '--host', 'forge', '--json', app=True))
    require(local['registrationDigest'] == plan['registrationDigest'], 'registration changed')
    if registered:
        require(set(plan['plan']['manifest']['files']) == {
            'Cargo.toml', 'Cargo.lock', 'dispatcher/src/main.rs', module, 'dispatcher/crew.example.json'
        }, 'wrong registered input selection')
    error = run(*check, 'broken', '--plan', plan['digest'], app=True, status=2)
    broken = job('broken')
    events = result(error, broken)
    require(broken['digest'] == plan['requestDigest'] and events[-1]['planDigest'] == plan['digest']
            and broken['outcome'] == 'compile-error' and any(
                event['event'] == 'diagnostic' and event['location'] == 'current'
                and event['diagnostic']['path'] == module and event['diagnostic']['code'] == 'E0599'
                for event in events),
            'wrong edit or missing diagnostic')
    main.write_text(original)
    success = run(*check, 'fixed', app=True)
    fixed = job('fixed')
    require(fixed['outcome'] == 'success', 'fix did not pass')
    last = result(success, fixed)[-1]
    if registered:
        require(last['check']['kind'] == 'wharfie.builder.check.v2'
                and last['check']['project'] == local['host']['project']
                and last['check']['reused_dependency'], 'wrong registered receipt')
    require(result(run(*check, 'fixed', app=True), fixed)[0]['retry'], 'expected recovery by ID')
    count = 2 if registered else 3
    require(db.execute('SELECT count(*),sum(releases) FROM jobs').fetchone()[:] == (count, count),
            'wrong number of releases')
    require(not db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL').fetchone(),
            'host retained source')
    state = home / '.wharfie-builder/ssh-v1'
    require(decode(run('ssh', 'list', '--json'))['jobs'] == []
            and not any(p.name.startswith('stage-') for p in state.iterdir()), 'unfinished native jobs')
    for row in db.execute('SELECT * FROM jobs'):
        path = job_path(state, row['submission'])
        expected = {k: row[k] for k in ('attempt', 'digest', 'submission', 'state', 'outcome', 'deadline')}
        require(not any(p.name == 'blobs' for p in path.iterdir())
                and decode((path / 'settled').read_bytes()) == expected,
                'retained native source or wrong settlement')
    print(f'Native-only client checked {project}, fixed E0599 and replayed by ID.')


def prove(root, dist, registered, pairs=0, driver=None):
    kit = root / 'wharfie-builder-host'
    tools = kit / 'experiments/builders'
    home = root / 'author'
    home.mkdir(mode=0o700)
    service = root / 'forge'
    for archive, destination in [('wharfie-builder-host', root), ('count-words', home)]:
        subprocess.check_call(['tar', '-xzf', dist / (archive + '.tar.gz'), '-C', destination], timeout=30)

    python = [sys.executable, '-E', '-s', '-B']

    def operator(tool, *args):
        return subprocess.check_output([*python, tools / 'host' / tool, *args], cwd=root, text=True,
                                       timeout=3000 if tool == 'prepare.py' else 30).strip()

    digest = operator('bundle.py', '--verify', kit)
    require(digest == decode((dist / 'builder-candidate.json').read_bytes())['hostChecksumsSha256'],
            'wrong host kit')
    prepare, register = [], []
    if registered:
        # Synthetic source only. The operator gets just the two approved Cargo files.
        app = home / 'marginal'
        fixture = Path(__file__).resolve().parent / 'fixtures/marginal'
        metadata = root / 'metadata'
        metadata.mkdir()
        shutil.copytree(fixture / 'dispatcher', app / 'dispatcher')
        for name in ('Cargo.toml', 'Cargo.lock'):
            shutil.copyfile(fixture / name, metadata / name)
            shutil.copyfile(fixture / name, app / name)
        (app / 'local').mkdir()
        (app / 'local/crew.json').write_text('never transfer')
        prepare = ['--marginal', metadata]
    qualified = decode(operator('prepare.py', 'build', '--kit-pins', '--seeded', *prepare))
    require(qualified.get('seed'), 'missing seed qualification')
    if registered:
        cutoff = int(time.time()) + 7200
        register = [*prepare, '--seed', qualified['seed'], '--admit-until', str(cutoff)]
    image = controller(root / 'context', dist / 'wharfie-builder-x86_64-unknown-linux-gnu', native=True)
    supervisor = [*python, str(tools / 'supervisor.py'), str(service)]
    with bridge() as (network, gateway), transport(
            root, service, root, None, listen=gateway, exchange=[*supervisor, 'exchange']) as pin:
        endpoint = decode((root / 'host-forge.ssh.json').read_bytes())
        shutil.move(root / 'client', home / 'key')
        operator('register.py', 'init', 'forge', '--root', service, '--host', gateway,
                 '--user', endpoint['user'], '--port', str(endpoint['port']), '--host-key', root / 'host.pub',
                 '--fingerprint', pin, '--image', qualified['image'], '--slots', '2' if registered else '1', *register)
        operator('register.py', 'export', 'forge', '--root', service, '--output', home / 'forge.json')
        with closing(sqlite3.connect(service / 'jobs.sqlite')) as db:
            db.row_factory = sqlite3.Row
            if registered:
                require(db.execute('SELECT admit_until FROM service').fetchone()[0] == cutoff,
                        'installed kit lost the pilot admission deadline')
                timing = service / 'timing'
                timing.mkdir(mode=0o700)
            started = time.time()
            process = subprocess.Popen([*supervisor, 'serve'], cwd=root,
                                       env={'HOME': str(root), 'PATH': '/usr/bin:/bin'})
            try:
                def ready():
                    require(process.poll() is None, 'installed supervisor exited')
                    return db.execute('SELECT heartbeat FROM service').fetchone()[0] >= started

                until(ready)
                checks(home, image, network, db, registered)
                if registered:
                    for row in db.execute('SELECT * FROM jobs').fetchall():
                        path = timing / (row['attempt'] + '-execute.json')
                        until(path.is_file, 10)
                        sample = decode(path.read_bytes())
                        points = sample['pointsUs']
                        require(sample['attempt'] == row['attempt'] and sample['requestDigest'] == row['digest']
                                and points['dependencies'] <= points['cargo'] <= points['cargoFinished']
                                <= points['detached'] <= points['removed'] <= points['settled']
                                and ('diagnostic' in points) == (row['outcome'] == 'compile-error'),
                                'missing or inconsistent installed worker observations')
                subprocess.check_call([*supervisor, 'drain'], cwd=root, timeout=30)
                operator('register.py', 'drained', '--root', service)
            finally:
                process.terminate()
                process.wait(timeout=10)
    if registered:
        collect.compare(root, tools, dist / 'wharfie-builder-x86_64-unknown-linux-gnu',
                        metadata, qualified, pairs, driver)
        registered_proof.prove(root / 'faults', tools, dist / 'wharfie-builder-x86_64-unknown-linux-gnu',
                               qualified['image'], metadata)


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.getuid() != 0, 'hosted Linux only')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dist', type=Path)
    parser.add_argument('--pairs', type=int, default=0, choices=range(0, 101))
    parser.add_argument('--dispatcher-driver', type=Path)
    args = parser.parse_args()
    for registered in (False, True):
        with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
            prove(Path(tmp), args.dist.resolve(), registered, args.pairs,
                  args.dispatcher_driver.resolve(strict=True) if args.dispatcher_driver else None)
