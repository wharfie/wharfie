"""Trusted CodeBuild entrypoint. Only this process has a role; projects run in worker.py's container.

It prints nothing. The controller learns the outcome from one bounded, conditional result object.
"""

import grp
import hashlib
import hmac
import http.client
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import tempfile
import time

from dispatch import CHECK, MAX_PACKET, MAX_REPLY, decode, encode, identity, regular, require, sha, unpack
from worker import Ledger, qualify, run, withdrawal_requested


RESULT = 'wharfie.builder.codebuild-result.v1'
REASONS = (None, 'cancelled', 'deadline', 'supervisor-error', 'result-limit')
HOME = Path('/opt/wharfie')
PATH = '/usr/sbin:/usr/bin:/sbin:/bin'
# Withdraw early enough to confirm removal and upload before CodeBuild's own timeout.
RESERVE = 75
GRACE = 40
BUILD_ARN = re.compile('arn:aws:codebuild:([a-z]{2}-[a-z-]+-[0-9]+):([0-9]{12}):'
                       'build/wharfie-[a-z0-9-]{1,31}:[0-9a-f-]{36}')


def launch(env):
    """These values come from the controller's StartBuild and CodeBuild, never from the project."""
    arn = BUILD_ARN.fullmatch(env['CODEBUILD_BUILD_ARN'])
    seed = env.get('WF_SEED')
    require(arn and env['AWS_REGION'] == arn[1]
            and all(re.fullmatch('[0-9a-f]{64}', v) for v in (
                env['WF_DISPATCH'], env['WF_REQUEST'], env['WF_WORKER'], seed or '0' * 64))
            and re.fullmatch('[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', env['WF_BUCKET']), 'unexpected launch')
    return dict(build=arn[0], region=arn[1], account=arn[2], dispatch=env['WF_DISPATCH'],
                request=env['WF_REQUEST'], worker=env['WF_WORKER'], bucket=env['WF_BUCKET'],
                seed=seed, started=int(env['CODEBUILD_START_TIME']) / 1000)


def sign(method, path, headers, payload, region, key, secret):
    """AWS Signature Version 4 for one S3 request without a query string."""
    headers = dict(headers, **{'x-amz-content-sha256': sha(payload)})
    names = sorted(headers)
    canonical = '\n'.join([method, path, '', *(f'{n}:{headers[n]}' for n in names), '',
                           ';'.join(names), sha(payload)])
    stamp = headers['x-amz-date']
    scope = f'{stamp[:8]}/{region}/s3/aws4_request'
    derived = ('AWS4' + secret).encode()
    for part in scope.split('/'):
        derived = hmac.digest(derived, part.encode(), 'sha256')
    text = '\n'.join(['AWS4-HMAC-SHA256', stamp, scope, sha(canonical.encode())])
    signature = hmac.new(derived, text.encode(), hashlib.sha256).hexdigest()
    return dict(headers, authorization=f'AWS4-HMAC-SHA256 Credential={key}/{scope},'
                                       f"SignedHeaders={';'.join(names)},Signature={signature}")


def credentials(uri):
    """The role's short-lived credentials. Never placed in a child's environment."""
    require(re.fullmatch('/[A-Za-z0-9/_.-]{1,255}', uri), 'unexpected credential source')
    connection = http.client.HTTPConnection('169.254.170.2', timeout=5)
    try:
        connection.request('GET', uri)
        reply = connection.getresponse()
        data = reply.read(16384)
        require(reply.status == 200, 'no role credentials')
        return decode(data)
    finally:
        connection.close()


class Storage:
    """Read one input, look for a cancellation and create one result. No listing, delete or retry policy."""

    def __init__(self, spec, source):
        self.region, self.account, self.source = spec['region'], spec['account'], source
        self.host = f"{spec['bucket']}.s3.{self.region}.amazonaws.com"

    def call(self, method, key, payload=b'', limit=4096, **extra):
        role = self.source()
        headers = {'host': self.host, 'x-amz-date': time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()),
                   'x-amz-expected-bucket-owner': self.account, 'x-amz-security-token': role['Token'], **extra}
        headers = sign(method, '/' + key, headers, payload, self.region,
                       role['AccessKeyId'], role['SecretAccessKey'])
        connection = http.client.HTTPSConnection(self.host, timeout=10)
        try:
            connection.request(method, '/' + key, body=payload or None, headers=headers)
            reply = connection.getresponse()
            return reply.status, reply.read(limit + 1)
        finally:
            connection.close()

    def get(self, key, limit):
        status, data = self.call('GET', key, limit=limit)
        require(status == 200 and len(data) <= limit, 'missing or oversized input')
        return data

    def exists(self, key):
        # Without ListBucket a missing object is a 403. The deadline bounds a missed cancellation.
        try:
            return self.call('GET', key)[0] == 200
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            return False

    def put_once(self, key, data):
        """Retry unsent or uncertain writes. The condition admits at most one stored result."""
        uncertain = False
        for _ in range(3):
            try:
                status = self.call('PUT', key, data, **{'if-none-match': '*'})[0]
            except (ValueError, KeyError):
                # Missing role data before sending does not explain a later 412.
                continue
            except (OSError, http.client.HTTPException):
                status = 500
            if status == 200 or (status == 412 and uncertain):
                return
            require(status == 409 or status >= 500, 'result refused')
            uncertain = True
        raise ValueError('result unconfirmed')


def delegate(root=Path('/sys/fs/cgroup')):
    """On cgroup v2 a group with processes cannot give its limits to nested containers."""
    if not (root / 'cgroup.controllers').exists():
        return
    (root / 'init').mkdir(exist_ok=True)
    for pid in (root / 'cgroup.procs').read_text().split():
        try:
            (root / 'init/cgroup.procs').write_text(pid)
        except OSError:
            pass  # exited; a remaining process makes the next write fail
    controllers = (root / 'cgroup.controllers').read_text().split()
    (root / 'cgroup.subtree_control').write_text(' '.join('+' + name for name in controllers))


class Engine:
    """This build's own Docker daemon: a local socket, no bridge and only the embedded image."""

    process = None
    starting = False

    def docker(self, *args, timeout=30):
        return subprocess.check_output(['docker', *args], text=True, timeout=timeout, env=dict(PATH=PATH),
                                       stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL).strip()

    def start(self, timeout=60):
        deadline = time.monotonic() + min(60, timeout)
        delegate()
        require(time.monotonic() < deadline, 'engine startup budget exhausted')
        self.starting = True
        # `container` tells the daemon that the host's AppArmor profiles are not its own to load.
        self.process = subprocess.Popen(['dockerd', '--config-file', str(HOME / 'daemon.json')],
                                        env=dict(PATH=PATH, container='docker'), stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        info = {}
        while not info.get('ID'):
            require(self.process.poll() is None and time.monotonic() < deadline, 'engine did not start')
            time.sleep(0.5)
            remaining = deadline - time.monotonic()
            require(remaining > 0, 'engine startup budget exhausted')
            try:
                info = decode(self.docker('info', '--format', '{{json .}}', timeout=min(30, remaining)))
            except subprocess.SubprocessError:
                pass
        self.starting = False
        # Docker drops an unsupported limit with only a warning.
        require(all(info.get(k) is True for k in ('MemoryLimit', 'SwapLimit', 'CpuCfsQuota', 'PidsLimit'))
                and any('seccomp' in option for option in info['SecurityOptions']),
                'engine cannot enforce the isolation limits')

    def load(self, worker, timeout=300):
        deadline = time.monotonic() + min(300, timeout)
        require(regular(HOME / 'worker', 80).decode().strip() == worker, 'another worker is embedded')
        remaining = deadline - time.monotonic()
        require(remaining > 0, 'worker load budget exhausted')
        self.docker('load', '--input', str(HOME / 'worker.tar'), timeout=remaining)
        remaining = deadline - time.monotonic()
        require(remaining > 0, 'worker load budget exhausted')
        require(self.docker('image', 'inspect', '--format', '{{.Id}}', 'sha256:' + worker,
                            timeout=min(30, remaining))
                == 'sha256:' + worker, 'wrong worker image')

    def clear(self):
        """Nothing else can reach this engine, so its complete inventory proves the stop."""
        if self.process is None:
            return True
        # A fresh private daemon that never answered info has received no load
        # or launch request. Even then, its exit must be observed before credit.
        if not self.starting:
            left = self.docker('ps', '-aq', '--no-trunc').split()
            if left:
                self.docker('rm', '-f', *left)
            require(not self.docker('ps', '-aq', '--no-trunc'), 'container remains')
        self.process.terminate()
        self.process.wait(timeout=30)
        return True


def stage(root, payload, spec):
    """Bind the packet to this launch before starting anything."""
    packet = decode(payload)
    receipt, plan = packet['receipt'], decode(packet['request'])
    profile = plan['profile']
    require(receipt['digest'] == spec['request']
            and sha(f"{receipt['submission']}:{spec['request']}".encode()) == spec['dispatch']
            and profile['destination'] == f"{spec['account']}/{spec['region']}"
            and profile['image'] == spec['worker'] and plan.get('seed') == spec['seed']
            and plan['recipe'] == CHECK, 'packet is not for this launch')
    job, _, _, plan = unpack(root, payload, profile, 'serverless')
    job.mkdir(mode=0o700)
    (job / 'request').write_bytes(packet['request'].encode())
    (root / 'input').write_bytes(payload)
    return job, plan


def spawn(root):
    """Run the worker library as an unprivileged user with no role, inherited variables or output."""
    user = pwd.getpwnam('wharfie')
    for path in [root, *root.rglob('*')]:
        os.chown(path, user.pw_uid, user.pw_gid)
    return subprocess.Popen(
        [sys.executable, '-E', '-s', '-B', str(Path(__file__).resolve()), 'work', str(root)], cwd=root,
        env=dict(PATH=PATH, HOME=str(root)), user=user.pw_uid, group=user.pw_gid,
        extra_groups=[grp.getgrnam('docker').gr_gid], umask=0o077, start_new_session=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def work(root):
    """The unprivileged half: one attempt through worker.run, then its ledger row and evidence."""
    payload = regular(root / 'input', MAX_PACKET)
    profile = decode(decode(payload)['request'])['profile']  # stage() bound this to the launch
    job, packet, receipt, plan = unpack(root, payload, profile, 'serverless')
    # A pre-start withdrawal only needs a ledger row. Its engine may never have started.
    withdrawn = withdrawal_requested(job / 'cancelled')
    if not withdrawn:
        qualify(profile['image'], plan.get('seed'))
    ledger = Ledger(root / 'jobs.sqlite', 1)
    key = receipt['submission']
    diagnostics, checks = [], []

    def publish(_, winner, evidence):
        checks.append(dict(identity(plan, key, winner['attempt']), kind='wharfie.builder.check.v1',
                           digest=winner['digest'], exit_code=evidence.exit_code, fresh=evidence.fresh,
                           seed=plan.get('seed'), reused_dependency=evidence.reused_dependency))

    try:
        attempt = ledger.reserve(receipt, plan['expires'])['attempt']
        if withdrawn:
            ledger.cancel(key, attempt)
        else:
            try:
                run(ledger, job, receipt, profile, 'serverless', attempt, diagnostics.append,
                    packet=packet, workspace=root, publish=publish)
            except Exception:
                pass  # The ledger, not the exception, says what was confirmed.
        row = dict(ledger.inspect(key), diagnostics=diagnostics)
    finally:
        ledger.db.close()
    if row['state'] == 'complete' and checks:
        row['check'] = checks[0]
    (root / 'reply').write_bytes(encode(row))


def withdrawal(cancelled, deadline, clock):
    if clock() >= deadline:
        return 'deadline'
    if cancelled():
        return 'cancelled'
    return 'deadline' if clock() >= deadline else None


def watch(child, job, cancelled, deadline, clock, pause=5, reason=None):
    """Withdraw through the worker's own marker, so it removes the container before settling."""
    while True:
        if reason is None:
            reason = withdrawal(cancelled, deadline, clock)
            if reason:
                (job / 'cancelled').touch()
        elif clock() >= deadline + GRACE:
            child.kill()
        try:
            child.wait(timeout=pause)
            return reason
        except subprocess.TimeoutExpired:
            pass


def supervise(spec, storage, engine, start, root, clock=time.time):
    """Report exactly what was observed. A missing row or stop is never filled in."""
    reply = dict(kind=RESULT, build=spec['build'], dispatch=spec['dispatch'], stopped=False,
                 reason='supervisor-error', job=None)
    prefix = spec['dispatch'] + '/'
    try:
        job, plan = stage(root, storage.get(prefix + 'input', MAX_PACKET), spec)
        deadline = spec['started'] + plan['profile']['max_seconds'] - RESERVE

        def cancelled():
            return storage.exists(prefix + 'cancel')

        # Image pull and setup consume the same budget as the check. In particular, a
        # five-minute build cannot afford a separate five-minute worker archive load.
        reason = withdrawal(cancelled, deadline, clock)
        if not reason:
            engine.start(timeout=deadline - clock())
            reason = withdrawal(cancelled, deadline, clock)
        if not reason:
            engine.load(spec['worker'], timeout=deadline - clock())
            reason = withdrawal(cancelled, deadline, clock)
        # A cancellation already present during queueing must be visible
        # before the child can claim. The child still records the non-start.
        if reason:
            (job / 'cancelled').touch()
        child = start(root)
        try:
            reason = watch(child, job, cancelled, deadline, clock, reason=reason)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
        row = decode(regular(root / 'reply', MAX_REPLY))
        reply.update(job=row, reason=reason if row['state'] == 'cancelled' else None)
    except Exception:
        pass  # Do not report text that could quote a path or the source.
    try:
        reply['stopped'] = engine.clear()
    except Exception:
        pass
    data = encode(reply)
    if len(data) > MAX_REPLY:
        reply.update(job=None, reason='result-limit')
        data = encode(reply)
    storage.put_once(prefix + 'result', data)
    return 0 if reply['stopped'] and reply['job'] and reply['job']['releases'] == 1 else 1


def main():
    if sys.argv[1:2] == ['work']:
        work(Path(sys.argv[2]))
        return 0
    spec = launch(os.environ)
    uri = os.environ['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']
    with tempfile.TemporaryDirectory() as root:
        return supervise(spec, Storage(spec, lambda: credentials(uri)), Engine(), spawn, Path(root))


if __name__ == '__main__':
    sys.exit(main())
