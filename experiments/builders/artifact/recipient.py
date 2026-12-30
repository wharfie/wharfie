"""Exercise the downloaded public fixture, never a new build, on a clean CI target."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


APP = Path(__file__).resolve().parents[3] / 'test/fixtures/apps/builder-count-words'


def revision_id(digest):
    def b64(data):
        return base64.urlsafe_b64encode(data).decode().rstrip('=')

    # The fixture has ASCII keys only; match resident/src/native/ids.rs.
    revision = dict(schemaVersion=1, kind='nativeExecutableRevision',
                    manifest=json.loads((APP / 'src/app.json').read_bytes()),
                    executable=dict(algorithm='sha256', value=b64(bytes.fromhex(digest))))
    encoded = json.dumps(revision, separators=(',', ':'), sort_keys=True).encode()
    return 'wrv1_' + b64(hashlib.sha256(b'wharfie:native-executable-revision:v1\0' + encoded).digest())


def verify(call, digest):
    def expect(actual, expected):
        if actual != expected:
            raise ValueError(f'unexpected recipient output: {actual!r}, expected {expected!r}')

    expect(call('one', 'two'), '2')
    run = ('wharfie', 'run', '--name', 'first')
    summary = json.loads(call(*run, '--', 'one', 'two'))
    expect(summary['output'], 2)
    expect(json.loads(call('wharfie', 'output', '--name', 'first')), summary)
    # A fresh execution could give the same count and deterministic IDs.
    # Block new admissions before retrying the retained run.
    paused = json.loads(call('wharfie', 'admission', 'pause', '--if-version', '0', '--json'))
    expect(paused['state'], 'PAUSED')
    expect(json.loads(call(*run, '--', 'one', 'two')), summary)
    expect(call(*run, '--result-only', '--', 'one', 'two'), '2')
    expected = revision_id(digest)
    expect(summary['revisionId'], expected)
    expect(json.loads(call('wharfie', 'trigger-status'))['inspectingRevisionId'], expected)
    return expected


def clean_target(binary, digest, image):
    # The digest comes from the winning SSH receipt via job outputs, not the archive.
    if not re.fullmatch('[0-9a-f]{64}', digest) or not re.fullmatch('ubuntu@sha256:[0-9a-f]{64}', image):
        raise ValueError('expected the executable digest and pinned target image')
    if binary.is_symlink() or not binary.is_file() or hashlib.sha256(binary.read_bytes()).hexdigest() != digest:
        raise ValueError('wrong downloaded bytes')
    # Actions archives do not retain execute bits. Mount only this file on the target.
    binary.chmod(0o555)
    container = subprocess.check_output([
        'docker', 'create', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=128',
        '--tmpfs=/tmp:rw,nosuid,nodev,mode=1777', '--workdir=/tmp',
        '--env=HOME=/tmp/home', '--env=WHARFIE_DATA_ROOT=/tmp/home/data',
        '--mount', f'type=bind,source={binary.resolve()},target=/count-words,readonly',
        image, 'sleep', '300'], text=True, timeout=120).strip()
    try:
        subprocess.check_call(['docker', 'start', container], timeout=30)

        def execute(*args):
            return subprocess.check_output(['docker', 'exec', container, *args],
                                           text=True, timeout=30).strip()

        execute('sh', '-eu', '-c', '''
            for tool in node npm cargo rustc; do
                if command -v "$tool"; then exit 1; fi
            done
            test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.39"
            mkdir -m 700 "$HOME" "$WHARFIE_DATA_ROOT"
        ''')
        if execute('sha256sum', '/count-words').split()[0] != digest:
            raise ValueError('wrong mounted bytes')
        revision = verify(lambda *args: execute('/count-words', *args), digest)
        print(f'Clean recipient: sha256={digest} replayed revision={revision}')
    finally:
        subprocess.check_call(['docker', 'rm', '-f', container], timeout=30)


if __name__ == '__main__':
    if os.environ.get('GITHUB_ACTIONS') != 'true':
        sys.exit('hosted target only')
    clean_target(Path(sys.argv[1]), os.environ['WINNING_SHA256'], sys.argv[2])
