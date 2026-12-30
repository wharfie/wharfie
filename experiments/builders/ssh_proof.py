"""Exercise a private, forced-command loopback sshd on the disposable Linux runner."""

from contextlib import contextmanager
import getpass
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch

from dispatch import check_receipt, encode
from remote import Host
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


@contextmanager
def transport(root, service, state, seed):
    user = getpass.getuser()
    for name in ('host', 'client'):
        subprocess.check_call(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', root / name])
    host_key = ' '.join((root / 'host.pub').read_text().split()[:2])
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    ssh = dict(user=user, host='127.0.0.1', port=port, public_key=host_key,
               identity=str(root / 'client'), slots=2, builds=True, seed=seed)
    (state / 'host-forge.ssh.json').write_bytes(encode(ssh))
    force = shlex.join([sys.executable, '-B', str(HERE / 'supervisor.py'), str(service), 'exchange'])
    config = root / 'sshd_config'
    config.write_text(f'''ListenAddress 127.0.0.1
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
    subprocess.check_call(['sudo', '-n', 'mkdir', '-p', '/run/sshd'])
    subprocess.check_call(['sudo', '-n', '/usr/sbin/sshd', '-f', config])
    pid = until(lambda: (root / 'sshd.pid').read_text().strip()
                if (root / 'sshd.pid').exists() else None, 10)
    try:
        fingerprint = subprocess.check_output(['ssh-keygen', '-lf', root / 'host.pub'], text=True)
        yield fingerprint.split()[1]
    finally:
        subprocess.check_call(['sudo', '-n', 'kill', '-TERM', str(int(pid))])


@contextmanager
def daemon(service, ledger):
    process = subprocess.Popen([sys.executable, '-B', HERE / 'supervisor.py', service, 'serve'],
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


def prove(root, client, image):
    state = root / '.wharfie-builder'
    service = root / 'service'
    state.mkdir(mode=0o700)
    service.mkdir(mode=0o700)

    seed = subprocess.check_output(['docker', 'run', '--rm', '--pull=never', '--network=none',
                                    '--read-only', '--workdir=/', '--user=65534:65534',
                                    '--entrypoint=sha256sum', 'sha256:' + image, '/dependencies.tar'],
                                   text=True, timeout=60).split()[0]

    def record(name, *, broken=False, recipe='check'):
        app = root / name
        shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
        if broken:
            main = app / 'src/main.rs'
            main.write_text(main.read_text().replace('words.len()', 'words.lun()'))
        subprocess.check_call([client, recipe, '--host', 'forge', '--for-dispatch',
                               '--submission', name], cwd=app, env={'HOME': str(root), 'PATH': ''})
        shutil.rmtree(app)
        return Host(state, name)

    with transport(root, service, state, seed) as pin:
        profile = dict(destination=pin, image=image, target=TARGET, max_seconds=900,
                       max_bytes=MIB, micros_per_second=0)
        (state / 'host-forge.json').write_bytes(encode(profile))
        config = dict(placement='host-forge', profile=profile, slots=2, builds=True, seed=seed)
        (service / 'config.json').write_bytes(encode(config))
        ledger = Supervisor(service, initialize=True)
        with daemon(service, ledger):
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
            subprocess.check_call(['docker', 'pause', held])
            try:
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
            finally:
                subprocess.check_call(['docker', 'unpause', held])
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
        require(interrupted.request('inspect')['releases'] == 0, 'early release after daemon loss')
        with daemon(service, ledger):
            require(settled(interrupted)['outcome'] == 'worker-error', 'restart lost claim')
            require(settled(removed)['outcome'] == 'worker-error', 'removal not reconciled')
            require(name not in subprocess.check_output(['docker', 'ps', '-a', '--format', '{{.Names}}'],
                                                        text=True).splitlines(), 'container leaked')
            linked = record('link', recipe='build')
            linked.request('submit')
            require(settled(linked)['outcome'] == 'success', 'link failed')
            dest = root / 'moved'
            receipt = linked.download(dest)
            # Only this compatible CI target exercises the downloaded binary.
            subprocess.check_call([sys.executable, '-B', HERE / 'artifact/receive_test.py'],
                                  env=dict(os.environ, BUILDER_BINARY=str(dest), BUILDER_IMAGE=image))
            require(linked.request('inspect')['artifact'] == receipt, 'winner changed')
            ledger.ledger.retire(revoke=True)
            require('artifact' not in linked.request('inspect'), 'revocation ignored')
            require(not list(service.glob('source-*')), 'source leaked')
        ledger.db.close()


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.getuid() != 0, 'hosted Linux only')
    # Keep authorized_keys under the runner's home for OpenSSH StrictModes.
    with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
        prove(Path(tmp), Path(sys.argv[1]).resolve(), sys.argv[2].removeprefix('sha256:'))
