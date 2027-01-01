"""Run the operator's named-host trial from an isolated client on a private CI bridge."""

from contextlib import contextmanager
import ipaddress
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid

from dispatch import decode, encode, require
from ssh_proof import HERE, daemon, register, transport
from worker import FIXTURE


@contextmanager
def bridge():
    name = 'trial-' + uuid.uuid4().hex
    subprocess.check_call(['docker', 'network', 'create', '--internal', name], timeout=30)
    try:
        gateway = subprocess.check_output(['docker', 'network', 'inspect', name, '--format',
                                           '{{(index .IPAM.Config 0).Gateway}}'], text=True, timeout=30).strip()
        address = ipaddress.IPv4Address(gateway)
        require(address.is_private and not address.is_unspecified and not address.is_loopback,
                'expected a private bridge')
        yield name, gateway
    finally:
        subprocess.check_call(['docker', 'network', 'rm', name], timeout=30)


def controller(context, client, *, native=False):
    # No service files, SSH keys, checkout or Rust toolchain in the build context.
    if native:
        context.mkdir()
    else:
        recording_tools(context)
    shutil.copy(client, context / 'wharfie-builder')
    subprocess.check_call(['docker', 'build', '--build-arg', f'CONTROLLER_UID={os.getuid()}',
                           '--target', 'native' if native else 'recording',
                           '--iidfile', context.parent / 'controller.id',
                           '--file', HERE / 'Controllerfile', context], timeout=600)
    return (context.parent / 'controller.id').read_text().strip()


def recording_tools(context):
    repo = context / 'repo'
    tools = repo / 'experiments/builders'
    for path in ('trial.py', 'remote.py', 'worker.py', 'dispatch.py', 'benchmark.py',
                 'host/placement.py', 'artifact/receive.py', 'latency/decide.py'):
        (tools / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(HERE / path, tools / path)
    app = repo / 'test/fixtures/apps/builder-count-words'
    (app / 'src').mkdir(parents=True)
    for path in ('Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/app.json'):
        shutil.copyfile(FIXTURE / path, app / path)


def prove(root, client, image):
    home, service = root / 'home', root / 'service'
    state = home / '.wharfie-builder'
    for path in (home, state, service):
        path.mkdir(mode=0o700)
    controller_image = controller(root / 'context', client)
    with bridge() as (network, gateway), transport(root, service, state, None, listen=gateway) as pin:
        config = state / 'host-forge.ssh.json'
        shutil.move(root / 'client', home / 'client')
        config.write_bytes(encode(dict(decode(config.read_bytes()), identity='/controller/client')))
        with register(service, state, pin, image, None, slots=2) as (_, ledger):
            with daemon(service, ledger):
                subprocess.check_call([
                    'docker', 'run', '--rm', '--read-only', '--cap-drop=ALL',
                    '--security-opt=no-new-privileges', '--tmpfs=/tmp:rw,nosuid,nodev,mode=1777',
                    '--network', network, '--user', f'{os.getuid()}:{os.getgid()}',
                    '--mount', f'type=bind,source={home},target=/controller', '--env=HOME=/controller',
                    controller_image, 'python3', '-B', '/repo/experiments/builders/trial.py',
                    '--client', '/wharfie-builder', '--host', 'forge', '--builds',
                    '--output', '/controller/proof'])
                events = [decode(line) for line in (home / 'proof/events.jsonl').read_bytes().splitlines()]
                require(events[-1]['event'] == 'complete', 'missing trial completion')
                rows = ledger.db.execute('SELECT attempt,releases FROM jobs').fetchall()
                settled = {r['attempt'] for r in events if r['event'] == 'settled'}
                require(len(rows) == len(settled) == 5 and
                        all(attempt in settled and releases == 1 for attempt, releases in rows),
                        'unexpected attempts or missing releases')
                require(not ledger.db.execute('SELECT 1 FROM payloads WHERE packet IS NOT NULL').fetchone()
                        and not list(service.glob('source-*')), 'source retained after release')
                for event in events:
                    if event['event'] in ('overlap', 'received', 'comparison'):
                        print(encode(event).decode())


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.getuid() != 0, 'hosted Linux only')
    with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
        prove(Path(tmp), Path(sys.argv[1]).resolve(), sys.argv[2].removeprefix('sha256:'))
