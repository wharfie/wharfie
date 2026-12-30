"""Hosted Linux only: run the real supervisor image against a fake provider with no network.

This exercises the nested engine, embedded worker, result and controller. It proves nothing about
CodeBuild's role, metadata endpoint, network, stop or cleanup.
"""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

from codebuild import CodeBuild
from codebuild_image import stage
from dispatch import encode
from provision import TEMPLATE
from ssh_proof import dependency_seed
from worker import FIXTURE, MIB, TARGET, require


ACCOUNT, REGION, PROJECT = '111111111111', 'us-east-1', 'wharfie-proof'
INSIDE = '''
import os, sys, tempfile
from pathlib import Path
sys.path.insert(0, '/opt/wharfie/experiments/builders')
from codebuild_supervisor import Engine, launch, spawn, supervise

class ObservedEngine(Engine):
    def start(self, timeout):
        super().start(timeout)
        print('private engine ready', flush=True)

    def load(self, worker, timeout):
        super().load(worker, timeout)
        print('embedded image verified', flush=True)

    def clear(self):
        stopped = super().clear()
        print('private engine stopped', flush=True)
        return stopped

class Files:
    def get(self, key, limit):
        return (Path('/proof') / key).read_bytes()
    def exists(self, key):
        return (Path('/proof') / key).exists()
    def put_once(self, key, data):
        with (Path('/proof') / key).open('xb') as stream:
            stream.write(data)

with tempfile.TemporaryDirectory() as root:
    status = supervise(launch(os.environ), Files(), ObservedEngine(), spawn, Path(root))
sys.exit(status)
'''


class Local:
    """A directory for the bucket and a one-build queue with a deliberately lost launch reply."""

    def __init__(self, bucket, image):
        self.bucket, self.image, self.build = bucket, image, None

    def ready(self, digest):
        pass

    owned = ready

    def put_once(self, _, key, data):
        path = self.bucket / key
        path.parent.mkdir(exist_ok=True)
        with path.open('xb') as stream:
            stream.write(data)

    def start_build(self, **params):
        require(self.build is None, 'duplicate launch')
        key = f'{PROJECT}:{uuid.uuid4()}'
        arn = f'arn:aws:codebuild:{REGION}:{ACCOUNT}:build/{key}'
        source = json.loads(TEMPLATE.read_bytes())['Resources']['Project']['Properties']['Source']
        off = dict(status='DISABLED')
        self.build = dict(
            id=key, arn=arn, projectName=PROJECT, buildComplete=False,
            buildStatus='IN_PROGRESS', logs=dict(cloudWatchLogs=off, s3Logs=off),
            serviceRole=f'arn:aws:iam::{ACCOUNT}:role/{PROJECT}-supervisor',
            cache=dict(type='NO_CACHE'),
            source=dict(type='NO_SOURCE', buildspec=source['BuildSpec']),
            queuedTimeoutInMinutes=5, timeoutInMinutes=params['timeoutInMinutesOverride'],
            environment=dict(image=params['imageOverride'], type='LINUX_CONTAINER', privilegedMode=True,
                             computeType='BUILD_GENERAL1_MEDIUM', imagePullCredentialsType='SERVICE_ROLE',
                             environmentVariables=params['environmentVariablesOverride']))
        raise TimeoutError('lost launch reply')

    def cancel(self, dispatch):
        (self.bucket / dispatch / 'cancel').touch()

    def execute(self):
        env = {v['name']: v['value'] for v in self.build['environment']['environmentVariables']}
        env.update(CODEBUILD_BUILD_ARN=self.build['arn'], AWS_REGION=REGION,
                   CODEBUILD_START_TIME=str(int(time.time() * 1000)))
        container = subprocess.check_output(
            ['docker', 'create', '--pull=never', '--privileged', '--network=none',
             '--volume', f'{self.bucket}:/proof',
             *(f'--env={k}={v}' for k, v in env.items()), '--entrypoint=/usr/bin/python3', self.image,
             '-E', '-s', '-B', '-c', INSIDE], text=True, timeout=60).strip()
        require(re.fullmatch('[0-9a-f]{64}', container), 'unknown supervisor container')
        try:
            status = subprocess.run(['docker', 'start', '-a', container], timeout=1000).returncode
        finally:
            # Killing a timed-out CLI does not remove its privileged container or anonymous volume.
            removed = subprocess.check_output(['docker', 'rm', '-f', '-v', container],
                                              text=True, timeout=60).strip()
            require(removed == container, 'unconfirmed supervisor removal')
        self.build.update(buildComplete=True, buildStatus='FAILED' if status else 'SUCCEEDED')

    def list_builds_for_project(self, **_):
        return dict(ids=[self.build['id']])

    def batch_get_builds(self, **_):
        return dict(builds=[self.build])

    def result(self, dispatch):
        path = self.bucket / dispatch / 'result'
        return path.read_bytes() if path.exists() else None

    def discard(self, dispatch, names):
        for name in names:
            (self.bucket / dispatch / name).unlink(missing_ok=True)

    def inventory(self, arn, dispatch):
        return dict(arn=arn, dispatch=dispatch, uploads=[], logs=[],
                    objects=[p.name for p in (self.bucket / dispatch).iterdir()])


def prove(root, client, image, base):
    seed = dependency_seed(image.removeprefix('sha256:'))
    worker = stage(image, root / 'context')
    subprocess.check_call(['docker', 'build', '--file', Path(__file__).parent / 'serverless/Supervisorfile',
                           '--build-arg', 'BASE=' + base, '--iidfile', root / 'image', root / 'context'])
    supervisor = (root / 'image').read_text().strip()
    # The installed entrypoint must exist and refuse to start without a CodeBuild launch.
    refused = subprocess.run(['docker', 'run', '--rm', '--network=none', supervisor,
                              '/opt/wharfie/codebuild-supervisor'], capture_output=True, timeout=60)
    require((refused.returncode, refused.stdout, refused.stderr) == (1, b'', b''), 'unexpected entrypoint')
    state, app, bucket = root / '.wharfie-builder', root / 'app', root / 'bucket'
    state.mkdir(mode=0o700)
    bucket.mkdir()
    shutil.copytree(FIXTURE, app, ignore=shutil.ignore_patterns('target'))
    (state / 'serverless.json').write_bytes(encode(dict(
        destination=f'{ACCOUNT}/{REGION}', image=worker, target=TARGET, max_seconds=900, max_bytes=MIB,
        micros_per_second=1)))
    # The digest names no registry image here: Local runs the image built above.
    (state / 'codebuild.json').write_bytes(encode(dict(
        project=PROJECT, supervisor=supervisor.removeprefix('sha256:'), bucket='local-fixture', slots=1,
        allowance=2700, quantum=60, minimum=60, seed=seed)))
    main = app / 'src/main.rs'
    original = main.read_text()
    require(original.count('input.words.len()') == 1, 'unexpected fixture')
    for key, text, outcome in [('broken', original.replace('words.len()', 'words.lun()'), 'compile-error'),
                               ('fixed', original, 'success'), ('cancel', original, None)]:
        main.write_text(text)
        flags = ['--seed', seed] if key == 'fixed' else []
        subprocess.check_call([client, 'check', '--remote', '--for-dispatch', '--submission', key, *flags],
                              cwd=app, env={'HOME': str(root), 'PATH': ''}, stdout=subprocess.DEVNULL)
        controller, port = CodeBuild(state, key), Local(bucket, supervisor)
        try:
            controller.submit(port)
        except TimeoutError:
            require(port.build is not None, 'expected an accepted launch')
        else:
            raise AssertionError('launch was not interrupted')
        controller.ledger.db.close()
        controller = CodeBuild(state, key)
        queued = controller.recover(port, cancel=key == 'cancel')
        require(queued['build'] == port.build['id'] and queued['pending'] == ['build']
                and queued['result'] is None, 'did not reconcile the queued build')
        port.execute()
        report = controller.recover(port)
        result = report['result'] or {}
        job = result.get('job') or {}
        print('nested worker:', key, report['provider'], report['status'], report['pending'],
              result.get('reason'), job.get('outcome'), flush=True)
        require(report['status'] == 'stopped' and not report['pending'] and result['stopped']
                and job.get('outcome') == outcome and report['micros'] == 900,
                'unexpected result')
        if key == 'cancel':
            require(job['state'] == result['reason'] == 'cancelled' and 'check' not in job
                    and not job['diagnostics'], 'queued cancellation lost')
        elif key == 'broken':
            require(any(d['path'] == 'src/main.rs' and d['code'] == 'E0599'
                        for d in job['diagnostics']), 'missing diagnostic')
        else:
            require(job['check']['reused_dependency'] is True and job['check']['fresh'] is False,
                    'expected a reused dependency and rebuilt app')
        controller.ledger.db.close()


if __name__ == '__main__':
    require(os.environ.get('GITHUB_ACTIONS') == 'true', 'requires disposable hosted Linux')
    with tempfile.TemporaryDirectory() as directory:
        prove(Path(directory), Path(sys.argv[1]).resolve(), sys.argv[2], sys.argv[3])
