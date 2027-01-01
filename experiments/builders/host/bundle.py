"""Assemble the named-host kit from a trusted checkout, or check a copy."""

import argparse
import hashlib
import os
from pathlib import Path
import stat
import sys


ROOT = Path(__file__).resolve().parents[3]
BUILDERS = 'experiments/builders'
STARTER = 'test/fixtures/apps/builder-count-words'
MTIME = 946684800  # 2000-01-01 UTC, also representable in ZIP archives.
MODULES = ('artifact/receive.py', 'benchmark.py', 'dispatch.py', 'supervisor.py', 'worker.py',
           'host/placement.py', 'host/bundle.py', 'host/prepare.py', 'host/register.py', 'host/timing.py',
           'host/Hostfile', 'host/wharfie-builder.service')
# Network approval is for these two exact files, not whatever lock is in the
# working tree at packaging time. Changing either requires a new review.
APPROVED = {
    'Cargo.toml': '03e3e76cc8f6f16e2c51b3ee9ea54d656b1e34ba962735b9d8108c404750be5e',
    'Cargo.lock': '5f9b7568ef4eb2b90ecc68b12fe99b9534ed62a9af307f9b3e6eac97895a53e3',
}
FILES = {'LICENSE': 'LICENSE', 'README.md': f'{BUILDERS}/host/README.md'}
for name in MODULES:
    FILES[f'{BUILDERS}/{name}'] = f'{BUILDERS}/{name}'
for name in (*APPROVED, '.gitignore', 'src/app.json', 'src/main.rs'):
    FILES[f'{STARTER}/{name}'] = f'{STARTER}/{name}'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(root, name):
    path = root / name
    meta = path.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or path.resolve() != path:
        raise ValueError(f'expected regular file: {name}')
    return path.read_bytes()


def approved(fixture):
    inputs = {name: read(fixture, name) for name in APPROVED}
    for name, data in inputs.items():
        if digest(data) != APPROVED[name]:
            raise ValueError(f'unapproved {name}')
    return inputs


def sums(files):
    return ''.join(f'{digest(files[name])}  {name}\n' for name in sorted(files)).encode('ascii')


def verify(root):
    root = root.resolve(strict=True)
    actual = {str(p.relative_to(root)) for p in root.rglob('*') if p.is_symlink() or not p.is_dir()}
    if actual != set(FILES) | {'SHA256SUMS'}:
        raise ValueError('unexpected or missing bundle file')
    approved(root / STARTER)
    manifest = sums({name: read(root, name) for name in FILES})
    if read(root, 'SHA256SUMS') != manifest:
        raise ValueError('bundle checksum mismatch')
    return digest(manifest)


def assemble(output):
    approved(ROOT / STARTER)
    files = {target: read(ROOT, source) for target, source in FILES.items()}
    files['SHA256SUMS'] = sums(files)
    output.mkdir(mode=0o700)  # Never populate or replace an existing directory.
    directories = {output}
    for name, data in files.items():
        path = output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as stream:
            stream.write(data)
        path.chmod(0o644)
        os.utime(path, (MTIME, MTIME))
        directories.update(p for p in path.parents if output in p.parents)
    for path in directories:
        path.chmod(0o755)
        os.utime(path, (MTIME, MTIME))
    return verify(output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--output', type=Path, help='new directory to create')
    mode.add_argument('--verify', type=Path, help='existing host bundle to check')
    args = parser.parse_args()
    try:
        print(assemble(args.output) if args.output else verify(args.verify))
    except (OSError, ValueError) as exc:
        sys.exit(f'host bundle: {exc}')
