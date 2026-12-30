"""Stage the supervisor image context around one pre-built worker. Contacts no registry or AWS."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile

from benchmark import FIXTURE
from dispatch import decode, require, sha


HERE = Path(__file__).resolve().parent
MODULES = ('artifact/receive.py', 'benchmark.py', 'codebuild_supervisor.py', 'dispatch.py', 'worker.py')
MAX_CONFIG = 1024 * 1024


def pinned(archive):
    """Return the config digest, the only image ID that the nested engine will report."""
    with tarfile.open(archive) as tar:
        def read(name):
            member = tar.getmember(name)
            require(member.isfile() and member.size <= MAX_CONFIG, 'invalid worker archive')
            return tar.extractfile(member).read()

        entries = decode(read('manifest.json'))
        require(len(entries) == 1 and not entries[0].get('RepoTags'), 'need exactly one untagged worker')
        name = re.fullmatch(r'(?:blobs/sha256/)?([0-9a-f]{64})(?:\.json)?', entries[0]['Config'])
        require(name, 'worker config is not addressed by digest')
        config = read(name[0])
    require(sha(config) == name[1], 'wrong worker config')
    config = decode(config)
    require((config['os'], config['architecture']) == ('linux', 'amd64'), 'wrong worker platform')
    return name[1]


def stage(image, context):
    image = image.removeprefix('sha256:')
    require(re.fullmatch('[0-9a-f]{64}', image), 'name the worker by its full image ID, not a tag')
    context.mkdir(mode=0o700)  # never reuse a context
    home = context / 'wharfie'
    fixture = home / FIXTURE.relative_to(HERE.parents[1])
    for source, target, mode in [
            *((HERE / name, home / 'experiments/builders' / name, 0o644) for name in MODULES),
            *((FIXTURE / name, fixture / name, 0o644) for name in ('Cargo.toml', 'Cargo.lock')),
            (HERE / 'serverless/daemon.json', home / 'daemon.json', 0o644),
            (HERE / 'serverless/codebuild-supervisor', home / 'codebuild-supervisor', 0o755)]:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        target.chmod(mode)
    archive = home / 'worker.tar'
    subprocess.check_call(['docker', 'save', '--output', str(archive), 'sha256:' + image],
                          stdout=subprocess.DEVNULL)
    archive.chmod(0o644)
    worker = pinned(archive)
    (home / 'worker').write_text(worker + '\n')
    (home / 'worker').chmod(0o644)
    # COPY preserves directory modes. The proof can call stage() under a private umask.
    for directory in [home, *home.rglob('*')]:
        if directory.is_dir():
            directory.chmod(0o755)
    return worker


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', help='full local ID of the reviewed worker image')
    parser.add_argument('context', type=Path, help='new directory to create')
    args = parser.parse_args()
    try:
        print(stage(args.image, args.context))
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.SubprocessError) as exc:
        sys.exit(f'not staged: {str(exc)[:480]}')
