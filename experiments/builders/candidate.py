"""Assemble the native evaluation kit on CI, independently of the npm preview."""

import gzip
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tomllib

from benchmark import FIXTURE


HERE = Path(__file__).resolve().parent
TARGETS = ('aarch64-apple-darwin', 'x86_64-unknown-linux-gnu')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def archive(out, name, root, paths):
    # Keep the kit relocatable and independent of the CI user's home, uid and clock.
    destination = out / f'{name}.tar.gz'
    with destination.open('xb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as gz, \
            tarfile.open(fileobj=gz, mode='w') as tar:
        for path in sorted(paths):
            entry = tar.gettarinfo(path, arcname=Path(name) / path.relative_to(root))
            if not entry.isfile():
                raise ValueError(f'unexpected kit entry: {path}')
            entry.mtime = entry.uid = entry.gid = 0
            entry.uname = entry.gname = ''
            entry.mode = 0o755 if entry.mode & 0o111 else 0o644
            with path.open('rb') as data:
                tar.addfile(entry, data)


def assemble(clients, kit, out):
    out.mkdir()
    for target in TARGETS:
        binary = clients / f'wharfie-builder-{target}'
        checksum = (clients / f'{target}.sha256').read_text()
        if checksum != f'{digest(binary)}  {binary.name}\n':
            raise ValueError(f'wrong staged {target} checksum')
        shutil.copyfile(binary, out / binary.name)

    archive(out, 'count-words', FIXTURE,
            [FIXTURE / name for name in ('Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/app.json')])
    archive(out, 'wharfie-builder-host', kit,
            [p for p in kit.rglob('*') if not p.is_dir()])
    shutil.copyfile(HERE / 'candidate.md', out / 'README.md')
    source = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=HERE, text=True).strip()
    version = tomllib.loads((HERE / 'client/Cargo.toml').read_text())['package']['version']
    files = {f.name: dict(sha256=digest(f), bytes=f.stat().st_size) for f in sorted(out.iterdir())}
    manifest = dict(kind='wharfie.builder.candidate', schemaVersion=1, source=source, version=version,
                    hostChecksumsSha256=digest(kit / 'SHA256SUMS'),
                    protocol=1, recipe='count-words/resident-check-v1',
                    registered={'protocol': 2, 'recipe': 'marginal-intelligence/mi-check-v2',
                                'admitUntil': True}, files=files)
    (out / 'builder-candidate.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (out / 'SHA256SUMS').write_text(''.join(f'{digest(f)}  {f.name}\n' for f in sorted(out.iterdir())))


if __name__ == '__main__':
    assemble(*map(Path, sys.argv[1:]))
