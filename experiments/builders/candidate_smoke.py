"""Exercise first use of the staged binary without a toolchain or an SSH server."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from benchmark import FIXTURE


def smoke(client, home):
    def run(*args, cwd=home, status=0):
        result = subprocess.run([client, *args], cwd=cwd, env={'HOME': str(home), 'PATH': ''},
                                capture_output=True, text=True, timeout=15)
        if result.returncode != status:
            raise ValueError(f'{args}: exit {result.returncode}: {result.stdout} {result.stderr}')
        return result.stdout

    print(run('--version').strip())
    if 'ssh' not in run('--help'):
        raise ValueError('missing native SSH commands')
    for key in ('identity', 'host'):
        subprocess.check_call(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', home / key])
    fingerprint = subprocess.check_output(['ssh-keygen', '-lf', home / 'host.pub'], text=True).split()[1]
    profile = dict(destination=fingerprint, image='a' * 64, target='x86_64-unknown-linux-gnu',
                   max_seconds=300, max_bytes=1048576, micros_per_second=0)
    config = dict(schemaVersion=1, placement='host-forge', host='builder.invalid', port=22, user='builder',
                  public_key=' '.join((home / 'host.pub').read_text().split()[:2]),
                  slots=1, builds=False, profile=profile)
    path = home / 'forge.json'
    path.write_text(json.dumps(config))
    run('host', 'import', 'forge', '--profile', path, '--identity', home / 'identity')
    local = json.loads(run('host', 'describe', 'forge', '--json'))
    if local['host'] != config or local['sourceTransferred'] or str(home) in json.dumps(local):
        raise ValueError('incorrect public profile or leaked private identity path')
    app = home / 'count-words'
    (app / 'src').mkdir(parents=True)
    for name in ('Cargo.toml', 'Cargo.lock', 'src/app.json', 'src/main.rs'):
        shutil.copyfile(FIXTURE / name, app / name)
    plan = json.loads(run('ssh', 'plan', 'check', '--host', 'forge', '--json', cwd=app))
    if plan['plan']['profile'] != profile or plan['registrationDigest'] != local['registrationDigest']:
        raise ValueError('plan has the wrong profile')
    (app / 'src/new.rs').write_text('pub const ADDED: bool = true;\n')
    run('ssh', 'check', '--host', 'forge', '--plan', plan['digest'], '--submission', 'changed',
        cwd=app, status=1)
    if json.loads(run('ssh', 'list', '--json'))['jobs']:
        raise ValueError('changed plan reached submission')
    print('Native client: offline import, plan and changed edit refusal passed')


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        smoke(Path(sys.argv[1]).resolve(), Path(tmp).resolve())
