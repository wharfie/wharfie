"""Build and test the pinned check image, or requalify an existing local ID offline."""

import argparse
import base64
from contextlib import closing
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from dispatch import encode, job_path
from host.bundle import approved
from worker import (CHECK, DISPATCH, FIXTURE, Ledger, MARGINAL, MIB, MI_ASSET, MI_MAIN,
                    REGISTERED, TARGET, marginal_project, qualify, read_marginal, regular,
                    require, run, sha)


HEX = '[0-9a-f]{64}'
# buildpack-deps:noble linux/amd64 (docker-library/buildpack-deps 5b1345eb),
# Rust 1.100.1 channel manifest (2026-11-27), Kitware cmake-3.31.6-SHA-256.txt.
KIT_PINS = (
    'docker.io/library/buildpack-deps@sha256:95775b359277925d6ddb41faf9d36b86c56d7f5c1141b80bb8107be119e54c5c',
    'cf0d1dc00dbccc0bc63ec0bdb3da8bafe3e969cb3fbfa36dc5e6205467a50fea',
    '5a1133ff103c71eb5120e2cc3de922733e7d8a26a98ae716397e8676adb367bf',
)


def build(base, rust, cmake, seeded, *, marginal=None):
    require(re.fullmatch(r'docker\.io/library/buildpack-deps@sha256:' + HEX, base)
            and re.fullmatch(HEX, rust) and re.fullmatch(HEX, cmake),
            'need verified Noble base digest and Rust and CMake SHA-256 pins')
    files = approved(FIXTURE) if marginal is None else marginal
    layout = [] if marginal is None else ['--build-arg', 'MARGINAL=1']
    with tempfile.TemporaryDirectory() as tmp:
        context = Path(tmp).resolve() / 'context'
        context.mkdir()
        iid = Path(tmp) / 'image'
        # Do not send the kit, the starter's src, user files or a .dockerignore.
        for name in ('Cargo.toml', 'Cargo.lock', 'Dockerfile'):
            data = regular(HERE / 'Hostfile', 16384) if name == 'Dockerfile' else files[name]
            (context / name).write_bytes(data)
            (context / name).chmod(0o644)
        subprocess.run(['docker', 'build', '--platform=linux/amd64', '--iidfile', str(iid),
                        '--target', 'seeded' if seeded else 'cold',
                        '--build-arg', 'BASE=' + base, '--build-arg', 'RUST_SHA256=' + rust,
                        '--build-arg', 'CMAKE_SHA256=' + cmake, *layout, str(context)],
                       stdin=subprocess.DEVNULL, stdout=sys.stderr, check=True)
        result = regular(iid, 128).decode().strip()
        require(re.fullmatch('sha256:' + HEX, result), 'missing full local image ID')
        image = result[7:]
    if not seeded:
        return image, None
    output = subprocess.check_output([
        'docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
        '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
        '--entrypoint=/usr/bin/sha256sum', result, '/dependencies.tar'],
        stdin=subprocess.DEVNULL, text=True, timeout=60)
    require(re.fullmatch(HEX + r'  /dependencies\.tar\n', output), 'missing seed checksum')
    return image, output[:64]


def smoke(image, seed, *, marginal=None):
    """Exercise the actual isolated worker, selectors and Cargo evidence with no service or SSH."""
    if marginal is None:
        project = None
        source = {**approved(FIXTURE), 'src/app.json': b'{}', 'src/main.rs': b'fn main() {}\n'}
    else:
        project = marginal_project(marginal)
        source = {**marginal, MI_ASSET: b'{}', MI_MAIN: b'fn main() {}\n'}
    files = {name: dict(sha256=sha(blob), size=len(blob), mode=0o644)
             for name, blob in sorted(source.items())}
    manifest = dict(files=files, bytes=sum(map(len, source.values())), excluded=[sha(b'[]')])
    profile = dict(destination='local-qualification', image=image, target=TARGET,
                   max_seconds=900, max_bytes=16 * MIB if project else MIB, micros_per_second=0)
    plan = dict(recipe=CHECK, policy=DISPATCH, placement='host-qualification', profile=profile,
                manifest=manifest, expires=int(time.time()) + 600)
    if project is not None:
        plan.update(project=project, recipe=MARGINAL, policy=REGISTERED)
    if seed is not None:
        plan['seed'] = seed
    request = encode(plan)
    receipt = dict(kind='wharfie.builder.job', schemaVersion=1, submission='qualification',
                   digest=sha(request), state='recorded', placement=plan['placement'])
    packet = dict(receipt=receipt, request=request.decode(),
                  blobs={sha(b): base64.b64encode(b).decode() for b in source.values()})
    ledger = Ledger(':memory:', 1)
    with closing(ledger.db), tempfile.TemporaryDirectory() as directory:
        attempt = ledger.reserve(receipt, plan['expires'])['attempt']
        mode = 'seeded' if seed else 'cold'
        print(f'qualifying {mode} check: wf-{attempt}', file=sys.stderr)
        root = Path(directory)
        row = run(ledger, job_path(root, receipt['submission']), receipt, profile, plan['placement'],
                  attempt, lambda event: None, packet=packet, project=project, workspace=root)
        require(row['state'] == 'complete' and row['releases'] == 1 and row['outcome'] == 'success',
                f"{mode} offline check failed: {row['outcome'] or row['state']}")


def check(image, seed, *, marginal=None):
    if marginal is None:
        approved(FIXTURE)
    project = marginal_project(marginal) if marginal is not None else None
    qualify(image, seed, project=project)
    smoke(image, None, marginal=marginal)
    result = dict(image=image)
    if project is not None:
        result['project'] = project
    if seed is not None:
        smoke(image, seed, marginal=marginal)
        result['seed'] = seed
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='op', required=True)
    create = commands.add_parser('build', help='fetch approved inputs, build and qualify')
    create.add_argument('--kit-pins', action='store_true', help='use all three pins shipped with this kit')
    create.add_argument('--base', help='docker.io/library/buildpack-deps@sha256:…')
    create.add_argument('--rust-sha256')
    create.add_argument('--cmake-sha256')
    create.add_argument('--seeded', action='store_true')
    existing = commands.add_parser('qualify', help='test offline without fetching or building an image')
    existing.add_argument('--image', required=True, help='64 hex digits, no sha256: prefix')
    existing.add_argument('--seed', help='expected SHA-256 of /dependencies.tar')
    for command in (create, existing):
        command.add_argument('--marginal', type=Path, metavar='DIR',
                             help='use only the approved Marginal Cargo.toml and Cargo.lock (protocol 2)')
    args = parser.parse_args()
    if args.op == 'build':
        pins = (args.base, args.rust_sha256, args.cmake_sha256)
        if args.kit_pins and all(pin is None for pin in pins):
            pins = KIT_PINS
        elif args.kit_pins or not all(pins):
            parser.error('choose --kit-pins or provide all three verified pins')
    require(platform.system() == 'Linux' and platform.machine() == 'x86_64' and os.getuid() != 0,
            'need unprivileged Linux x64')
    os.umask(0o077)
    # Hold the same reviewed bytes from build context through both offline checks.
    marginal = read_marginal(args.marginal) if args.marginal is not None else None
    # The worker also invokes the Docker CLI. Pin every invocation to the local
    # socket and keep ambient credentials, proxies and builder contexts out.
    with tempfile.TemporaryDirectory() as config:
        os.environ.clear()
        os.environ.update(PATH='/usr/bin:/bin', HOME=config, DOCKER_CONFIG=config,
                          DOCKER_HOST='unix:///var/run/docker.sock', DOCKER_BUILDKIT='1')
        if args.op == 'build':
            image, seed = build(*pins, args.seeded, marginal=marginal)
        else:
            image, seed = args.image, args.seed
        print(encode(check(image, seed, marginal=marginal)).decode())


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f'not qualified: {exc}')
