#!/usr/bin/python3
"""Finite, restartable campaign supervisor. No IAM or controller-delete calls."""
import base64
import concurrent.futures
from contextlib import contextmanager
import fcntl
import hashlib
import io
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
from pathlib import Path
import re
import signal
import shutil
import stat
import subprocess
import tarfile
import threading
import time

ROOT = Path('/var/lib/wharfie-soak')
NODE = '/opt/wharfie-soak/node/bin/node'
RUNNER = '/opt/wharfie-soak/ops/gate.mjs'
HARNESS = '/opt/wharfie-soak/harness'
CANDIDATE = '/opt/wharfie-soak/candidate'
MAX_JSON = 262144
STOP = threading.Event()
STOP_REASON = None
STOP_LOCK = threading.Lock()
# The fixed cause recorded for each handled signal.
SIGNAL_CAUSES = {signal.SIGTERM: 'signal-SIGTERM', signal.SIGINT: 'signal-SIGINT', signal.SIGHUP: 'signal-SIGHUP'}
# Written only by the signal handler; read by the watcher thread.
FIRST_SIGNAL = None
SIGNAL_PIPE = None
# (path, specSha256) of this spec's local stop record, bound at process start.
STOP_RECORD = None
# Set when that record could not be written; reported, never silently dropped.
STOP_RECORD_FAILED = False
# Cleanup attempts per run across all activations; proof exports are separate.
CLEANUP_ATTEMPTS = 3
CLEANUP_RESERVE = 2400
REPORT_NAMES = (
    'run.json', 'report.json', 'cleanup-report.json', 'retirement.json',
    'failure.json', 'soak-progress.json', 'soak.json', 'preview.json',
    'preview-next.json', 'apply.json', 'package.json', 'status.json',
    'gate-request.json', 'gate-approved.json',
)
SOAK_HOURS = (48, 72)
LABELS = ('rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner')
# Observation and intermediate summary exports share a retry budget.
# No retry starts once EXPORT_RETRY_ALLOWANCE has passed since the first attempt.
EXPORT_ATTEMPTS = 4
EXPORT_BACKOFF = 15
EXPORT_RETRY_ALLOWANCE = 600
MAX_POLL_FAILURES = 10
MAX_POLL_FAILURE_SECONDS = 900
# A resumed observation, including the final one and the runner's teardown, may
# use this budget. Its child limit is also capped at the campaign deadline, so a
# full soak must end early enough for that budget, five minutes of scheduling
# slack, and the export retries that precede the final observation, or the
# final teardown would be terminated.
RESUME_BUDGET = 1800
SCHEDULING_SLACK = 300
FINAL_OBSERVATION_MARGIN = RESUME_BUDGET + SCHEDULING_SLACK + EXPORT_RETRY_ALLOWANCE
# The supervisor stops this long before the external stop, so settlement fits.
SUPERVISOR_STOP_RESERVE = 7200
# Time from `start` until the later full soak has begun: both rehearsals, their
# gate approvals, and both full builds. It equals the operator's gate-watch
# window. Measured: 57 min on 2026-11-19, including a 37 min gap partly caused
# by an operator crash.
SETUP_BUDGET = 7200
# Runner phases that finish before `prepare-apply` persists a possible provider
# mutation (scripts/verify-live-deployment.js). A run that stopped in these
# phases, then removed its workspace, never created a guest. `preview-next` is
# excluded: the runner records the deployment identity before it, so a failure
# there is left to packaged cleanup and operator review.
PRE_APPLY_PHASES = ('package', 'verify-executable', 'local-cli', 'preview')
NEVER_CREATED_PHASES = frozenset(PRE_APPLY_PHASES + ('prepare-removal', 'remove-workspace'))


def request_stop(cause, signum=None):
    # Never called from a signal handler: it takes thread locks.
    global STOP_REASON
    with STOP_LOCK:
        first = STOP_REASON is None
        if first:
            # A handler may already have run while its watcher is still asleep.
            # In particular, do not let the build deadline win that race.
            if FIRST_SIGNAL is not None:
                signum = int(FIRST_SIGNAL)
                cause = SIGNAL_CAUSES.get(signum, 'signal')
            STOP_REASON = {'cause': cause, 'signal': signum, 'at': time.time(),
                           'monotonicAt': time.monotonic()}
    # Launches are inhibited before the record's I/O, which may be slow.
    STOP.set()
    if first:
        write_stop_record(STOP_REASON)


# The in-boot latch, on tmpfs (systemd RuntimeDirectory=, preserved across
# service restarts), so a full state disk cannot hide an earlier start.
RUNTIME_LATCH = Path('/run/wharfie-soak/started')


def is_supervisor_artifact(name):
    """A state-directory entry that only a supervisor process writes."""
    return ((name.startswith('supervisor') and name != 'supervisor.lock')
            or name.startswith(('first-start', 'stop-', 'stop.json')) or name.startswith(LABELS))


def no_prior_activity():
    """True unless the state directory holds a supervisor artifact.

    Only supervisor artifacts count: its summary and diagnostics, the
    marker, stop records, per-run logs and archives, and anything under
    runs/. Everything else is ignored, such as bootstrap's homes/ and the npm
    cache that `npm ci` leaves in this HOME. A read error counts as activity.
    """
    try:
        with os.scandir(ROOT) as entries:
            for entry in entries:
                if entry.name == 'runs':
                    with os.scandir(entry.path) as runs:
                        if next(runs, None) is not None:
                            return False
                elif is_supervisor_artifact(entry.name):
                    return False
    except OSError:
        return False
    return True


def claim_runtime_latch():
    """True only if this is the first start of the service in this boot."""
    try:
        os.close(os.open(RUNTIME_LATCH, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
        return True
    except OSError:
        return False


def creator_token_path(spec):
    return ROOT / ('creator-token-' + spec)


def consume_creator_token(spec):
    """Unlink the one-shot token bootstrap publishes; True only for the one that did.

    An unlink needs no free space, so a full state disk cannot keep a start
    from spending it, and a reboot cannot bring it back.
    """
    try:
        os.unlink(creator_token_path(spec))
    except OSError:
        return False
    try:
        directory = os.open(ROOT, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    except OSError:
        pass
    return True


@contextmanager
def service_lock():
    """Serialize the entire claim and campaign, including cleanup-only starts.

    Lock the existing state directory itself: a full disk must not prevent
    reaching the in-boot latch and consuming the creator token.
    """
    descriptor = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(descriptor)


def startup_creator(spec):
    """The in-boot latch, then the token, then the durable marker, all fresh.

    The tmpfs latch comes first, so a same-boot retry after any later failure
    (an unwritable state directory, say) finds it and is cleanup-only. Each
    step that fails makes this process cleanup-only and stops the claim.
    """
    if not claim_runtime_latch():
        return False
    if not consume_creator_token(spec):
        return False
    return claim_first_start(spec)


def claim_first_start(spec):
    """True only for the first process ever to start this campaign.

    It must find no prior campaign activity and then create the marker
    exclusively and durably, before anything else happens. Otherwise this
    process is cleanup-only for its whole life: a restart can never create a
    run, and a process whose marker create failed still left its own state.
    """
    path = ROOT / 'first-start.json'
    if not no_prior_activity():
        return False
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        return False
    try:
        os.write(descriptor, json.dumps({'specSha256': spec, 'pid': os.getpid(), 'at': time.time()}).encode())
        os.fsync(descriptor)
    except OSError:
        return False
    finally:
        os.close(descriptor)
    try:
        directory = os.open(ROOT, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    except OSError:
        return False
    return True


def stop_record_path(spec):
    # Spec-specific, so a record left by another campaign can never block ours.
    return ROOT / ('stop-' + spec + '.json')


def bind_stop_record(spec):
    """Bind the record before signal handling, network or credential work."""
    global STOP_RECORD
    STOP_RECORD = (stop_record_path(spec), spec)


def write_stop_record(reason):
    """Make the first stop durable at once: a local fsynced file, no network.

    It is evidence for a later `stopReason`, never a dispatch decision: a
    restarted process is cleanup-only regardless. A failed write is reported.
    """
    global STOP_RECORD_FAILED
    record = STOP_RECORD
    if record is None:
        return
    path, spec = record
    try:
        if not path.exists():
            atomic_json(path, {'specSha256': spec, **reason})
    except (OSError, RuntimeError):
        STOP_RECORD_FAILED = True
        print('Campaign stop record was not written: stop-record-write-failed', flush=True)


def stop_observed():
    """True from the moment the handler runs, before the watcher or any I/O."""
    return FIRST_SIGNAL is not None or STOP.is_set()


def stop_cause():
    reason = STOP_REASON
    if reason:
        return reason['cause']
    signum = FIRST_SIGNAL
    return SIGNAL_CAUSES.get(signum, 'signal') if signum is not None else 'campaign-stop'


def stop_for_signal(signum, _frame=None):
    """Record the first signal and wake the watcher; take no thread lock.

    The handler runs on the main thread between bytecodes, possibly while that
    thread holds STOP's condition lock inside Event.wait or Event.set, so
    calling STOP.set() here could deadlock. The watcher thread sets STOP.
    """
    global FIRST_SIGNAL
    if FIRST_SIGNAL is None:
        FIRST_SIGNAL = signum
    pipe = SIGNAL_PIPE
    if pipe is not None:
        try:
            os.write(pipe[1], b'\0')
        except OSError:
            pass


def consume_signal():
    """Turn the first handled signal into the stop; later signals never replace it."""
    signum = FIRST_SIGNAL
    # systemd and needrestart stop the service with SIGTERM, so the summary
    # must say a signal ended the campaign.
    request_stop(SIGNAL_CAUSES.get(signum, 'signal'), None if signum is None else int(signum))


def reconcile_pending_signal():
    # The main thread can reach conclusion before the self-pipe watcher runs.
    if FIRST_SIGNAL is not None and STOP_REASON is None:
        request_stop(stop_cause(), int(FIRST_SIGNAL))


def install_signal_handlers():
    """A self-pipe and one watcher thread turn signals into a fixed stop cause."""
    global SIGNAL_PIPE
    read_fd, write_fd = os.pipe()
    os.set_blocking(write_fd, False)
    SIGNAL_PIPE = (read_fd, write_fd)

    def watch():
        while True:
            try:
                if not os.read(read_fd, 64):
                    return
            except OSError:
                return
            consume_signal()

    watcher = threading.Thread(target=watch, daemon=True, name='signal-watch')
    watcher.start()
    for sig in SIGNAL_CAUSES:
        signal.signal(sig, stop_for_signal)
    return watcher


class CampaignStopped(RuntimeError):
    """A campaign stop or deadline ended a run; `cause` is a fixed string."""
    def __init__(self, message, cause, before_spawn=False):
        super().__init__(message)
        self.cause = cause
        self.before_spawn = before_spawn


class LaunchCredentialsUnavailable(RuntimeError):
    """A Hetzner lookup failed before the initial Popen was attempted."""


class CampaignTimeRefused(RuntimeError):
    """The remaining campaign time cannot hold a full soak and its final teardown."""


class CleanupDeferred(RuntimeError):
    """The external stop reserve was reached before a cleanup spawn."""


class GateTransferFailed(RuntimeError):
    """A transient S3 fault during request publication or approval polling."""


def evidence_bytes(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_JSON:
        raise RuntimeError('invalid-evidence-file')
    with path.open('rb') as source:
        data = source.read(MAX_JSON + 1)
    if len(data) > MAX_JSON:
        raise RuntimeError('invalid-evidence-file')
    return data


def read_json(path):
    return json.loads(evidence_bytes(path))


def atomic_json(path, value, *, can_publish=None):
    data = json.dumps(value, separators=(',', ':'), sort_keys=True).encode()
    if len(data) > MAX_JSON:
        raise RuntimeError('evidence-limit')
    temporary = path.with_name(path.name + '.tmp')
    with open(temporary, 'wb') as target:
        os.chmod(temporary, 0o600)
        target.write(data)
        target.flush()
        os.fsync(target.fileno())
    # A blocking fsync must not turn an on-time gate read into a late grant.
    if can_publish is not None and not can_publish():
        temporary.unlink()
        return False
    os.replace(temporary, path)
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    return True


def safe_relative_run(label):
    if label not in ('rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner'):
        raise RuntimeError('invalid-run-label')
    return ROOT / 'runs' / label


def provider_environment(provider, token):
    # No laptop SSO cache, profiles, access keys, or unrelated parent env.
    result = {
        'HOME': str(ROOT / 'homes' / provider), 'USER': 'wharfie-soak',
        'LOGNAME': 'wharfie-soak', 'PATH': '/opt/wharfie-soak/node/bin:/usr/bin:/bin',
        'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'TMPDIR': '/tmp',
    }
    if provider == 'aws':
        result['AWS_REGION'] = 'us-east-2'
        result['AWS_DEFAULT_REGION'] = 'us-east-2'
    elif provider == 'hetzner':
        result['HCLOUD_TOKEN'] = token
    else:
        raise RuntimeError('invalid-provider')
    return result


def soak_hours(config):
    value = config.get('soakHours')
    if type(value) is not int or value not in SOAK_HOURS:
        raise RuntimeError('invalid-soak-hours')
    return value


def supervisor_deadline(config, started_at):
    return min(config['stopAt'] - SUPERVISOR_STOP_RESERVE,
               started_at + (soak_hours(config) + 4) * 3600)


def latest_start(config):
    """Latest supervisor start whose deadline still holds the setup budget, a
    full soak, and its final observation; the operator refuses later launches.
    The (soak + 4 h) term of the deadline always holds them (asserted in tests),
    so only the external stop limits this."""
    return (config['stopAt'] - SUPERVISOR_STOP_RESERVE - SETUP_BUDGET
            - soak_hours(config) * 3600 - FINAL_OBSERVATION_MARGIN)


def workspace_removed(run_dir):
    try:
        (run_dir / 'workspace').lstat()
    except FileNotFoundError:
        return True
    return False


def run_state_id(run):
    """Runner createCanonicalJsonSha256Id for persisted v1 run authority.

    JSON.stringify emits array-index keys first, then the other keys in the
    runner's UTF-16 sort order. Run numbers are integer sizes, versions and
    millisecond times. Reject unsupported numbers rather than round authority.
    """
    def order(key):
        if re.fullmatch(r'0|[1-9][0-9]{0,9}', key) and int(key) < 2**32 - 1:
            return (0, int(key))
        return (1, key.encode('utf-16-be'))

    def canonical(value):
        if isinstance(value, dict):
            return {key: canonical(value[key]) for key in sorted(value, key=order)}
        if isinstance(value, list):
            return [canonical(item) for item in value]
        if isinstance(value, float) or (type(value) is int and abs(value) >= 2**53):
            raise ValueError('unsupported-run-number')
        return value

    payload = json.dumps(canonical(run), separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    digest = hashlib.sha256(b'wharfie:live-deployment-run:v1\0' + payload).digest()
    return 'wlrs1_' + base64.urlsafe_b64encode(digest).rstrip(b'=').decode('ascii')


def bound_retirement(run, retirement):
    """Match the runner's complete retirementBinding, including pre-apply runs."""
    if retirement.get('format') != 'wharfie.live-deployment.retirement.v1':
        return False
    try:
        expected = {key: run[key] for key in ('runId', 'deploymentId', 'deploymentInstanceId', 'provider')}
        expected['runStateId'] = run_state_id(run)
    except (KeyError, TypeError, ValueError, RecursionError):
        return False
    return (isinstance(run['runId'], str) and bool(run['runId'])
            and run['deploymentId'] == 'acceptance-' + run['runId']
            and retirement.get('binding') == expected)


def valid_deployment_id(value):
    """Match the runner's canonical, unpadded base64url spelling of 32 bytes."""
    if not isinstance(value, str) or not re.fullmatch(r'wsnd1_[A-Za-z0-9_-]{43}', value):
        return False
    encoded = value[len('wsnd1_'):]
    raw = base64.urlsafe_b64decode(encoded + '=')
    return len(raw) == 32 and base64.urlsafe_b64encode(raw).decode('ascii') == encoded + '='


def valid_policy_ids(ids):
    return (isinstance(ids, list) and 1 <= len(ids) <= 2
            and all(valid_deployment_id(value) for value in ids) and len(set(ids)) == len(ids))


def verified_absence(run_dir, report):
    """A lost workspace and a status string cannot supersede a missing journal."""
    if (not isinstance(report, dict) or not isinstance(report.get('cleanup'), dict)
            or report.get('workspaceRemoved') is not True or not workspace_removed(run_dir)):
        return False
    try:
        run = read_json(run_dir / 'run.json')
        retirement = read_json(run_dir / 'retirement.json')
    except (OSError, ValueError, RuntimeError):
        return False
    if not isinstance(run, dict) or not isinstance(retirement, dict) or run_dir.name not in LABELS:
        return False
    cleanup = report['cleanup']
    provider = run_dir.name.split('-')[-1]
    roles = (('instance', 'rootVolume', 'securityGroup') if provider == 'aws'
             else ('firewall', 'primaryIp', 'server'))
    for field in ('resources', 'inventory'):
        entries = cleanup.get(field)
        if not isinstance(entries, list) or len(entries) != len(roles):
            return False
        for entry in entries:
            if not isinstance(entry, dict) or entry.get('role') not in roles:
                return False
            if field == 'inventory':
                if entry.get('status') != 'absent' or type(entry.get('count')) is not int or entry['count'] != 0:
                    return False
            elif entry.get('status') not in ('absent', 'unrecorded'):
                return False
        if len({entry['role'] for entry in entries}) != len(roles):
            return False
    return (run.get('applyAttempted') is True and bound_retirement(run, retirement)
            and valid_deployment_id(run['deploymentInstanceId'])
            and run['provider'] == report.get('provider') == cleanup.get('provider') == provider
            and cleanup.get('deploymentInstanceId') == run['deploymentInstanceId']
            and cleanup.get('kind') == 'wharfie.live-deployment.cleanup'
            and type(cleanup.get('schemaVersion')) is int and cleanup['schemaVersion'] == 1
            and 'reason' in cleanup and cleanup['reason'] is None
            and cleanup.get('status') == 'absent' and 'failure' not in cleanup
            and cleanup == retirement.get('cleanup'))


def path_present(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def read_cleanup_report(run_dir):
    """Read the latest cleanup report without letting damaged JSON block cleanup."""
    cleanup_file = run_dir / 'cleanup-report.json'
    selected = cleanup_file if path_present(cleanup_file) else run_dir / 'report.json'
    if not path_present(selected):
        return None
    try:
        value = read_json(selected)
    except (OSError, ValueError, RuntimeError):
        return None
    return value if isinstance(value, dict) else None


def record_cleanup(run_dir, outcome):
    """Refresh the diagnostic and settlement flags together, including on repair."""
    cleanup = read_cleanup_report(run_dir)
    info = cleanup.get('cleanup') if isinstance(cleanup, dict) else None
    status = info.get('status') if isinstance(info, dict) else None
    # Missing journal is an operator action, never evidence of absence. Keep
    # retrying packaged cleanup and exporting recovery authority as usual.
    outcome.update(manualInventoryRequired=status == 'manual-inventory-required',
                   cleanupVerifiedAbsent=status == 'absent' and verified_absence(run_dir, cleanup),
                   neverCreated=status == 'not-created' and never_created(run_dir))


def never_created_evidence(provider, run, report, retirement, cleanup):
    """Exact runner evidence that no provider mutation was ever attempted.

    This is not verified absence: nothing was observed absent because nothing
    was created. It settles cleanup only; the run itself remains failed.
    """
    if provider not in ('aws', 'hetzner'):
        return False
    if not all(isinstance(value, dict) for value in (run, report, retirement, cleanup)):
        return False
    phases = report.get('phases')
    failure = report.get('failure')
    return (run.get('applyAttempted') is False
            and run.get('deploymentInstanceId') is None
            and bound_retirement(run, retirement)
            and run.get('provider') == report.get('provider') == provider
            and retirement.get('cleanup') == {'status': 'not-created'}
            and report.get('status') == 'failed'
            and isinstance(failure, dict) and failure.get('phase') in PRE_APPLY_PHASES
            and isinstance(phases, list) and len(phases) > 0
            and all(isinstance(entry, dict) and entry.get('phase') in NEVER_CREATED_PHASES
                    for entry in phases)
            and report.get('cleanup') == {'status': 'not-created'}
            and cleanup.get('workspaceRemoved') is True
            and cleanup.get('cleanup') == {'status': 'not-created'})


def never_created(run_dir):
    try:
        run, report, retirement = (read_json(run_dir / name)
                                   for name in ('run.json', 'report.json', 'retirement.json'))
        cleanup_file = run_dir / 'cleanup-report.json'
        cleanup = read_json(cleanup_file) if path_present(cleanup_file) else report
    except (OSError, ValueError, RuntimeError):
        return False
    provider = run_dir.name.split('-')[-1]
    return (never_created_evidence(provider, run, report, retirement, cleanup)
            and workspace_removed(run_dir))


def cleanup_settled(outcome):
    """Guest cleanup is finished: verified absent, or proven never created."""
    return (not outcome.get('manualInventoryRequired')
            and (outcome.get('cleanupVerifiedAbsent') is True or outcome.get('neverCreated') is True))


def never_launched_evidence(label, outcome):
    """Exact supervisor refusal, not a conclusion drawn from missing files.

    No observer, cleanup or export fields can coexist with this disposition.
    Only the initial launch path can write it, never replay or repair.
    """
    if (label not in LABELS or outcome.get('neverLaunched') is not True
            or outcome.get('label') != label or outcome.get('provider') != label.split('-')[-1]
            or outcome.get('status') != 'failed'):
        return False
    fields = {'label', 'provider', 'status', 'neverLaunched', 'failureType'}
    if outcome.get('failureType') == 'CampaignStopped':
        return (set(outcome) == fields | {'stopReason'}
                and outcome['stopReason'] in (*SIGNAL_CAUSES.values(), 'full-build-start-deadline',
                                              'campaign-deadline', 'campaign-stop'))
    if outcome.get('failureType') == 'CampaignTimeRefused':
        return (set(outcome) == fields | {'failureReason'} and label.startswith('soak-')
                and outcome['failureReason'] == 'insufficient-campaign-time-for-full-soak-and-final-teardown')
    return (set(outcome) == fields and label.endswith('-hetzner')
            and outcome['failureType'] == 'LaunchCredentialsUnavailable')


def recovery_archive(run_dir, destination):
    # Entire exact retained run is needed: executable + journal + SSH authority.
    # Credentials are deliberately outside run_dir. No broad home/tree backup.
    if not stat.S_ISDIR(run_dir.lstat().st_mode) or run_dir.resolve() != run_dir.absolute():
        raise RuntimeError('nonregular-recovery-root')
    paths = []
    total = 0
    for base, dirs, files in os.walk(run_dir, followlinks=False):
        for name in [*dirs, *files]:
            path = Path(base) / name
            info = path.lstat()
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise RuntimeError('nonregular-recovery-authority')
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
                paths.append(path)
                if len(paths) > 2048 or total > 1073741824:
                    raise RuntimeError('recovery-authority-limit')
    temporary = destination.with_suffix('.partial')
    with tarfile.open(temporary, 'w:gz', compresslevel=1) as output:
        for path in sorted(paths):
            output.add(path, arcname=path.relative_to(ROOT), recursive=False)
            if temporary.stat().st_size > 536870912:
                raise RuntimeError('recovery-archive-limit')
    if temporary.stat().st_size > 536870912:
        raise RuntimeError('recovery-archive-limit')
    os.replace(temporary, destination)
    return {'files': len(paths), 'uncompressedBytes': total}


def unique_approval_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise RuntimeError('ambiguous-gate-approval')
    return result


def valid_approval(campaign, gate, approval):
    """Accept exactly the operator's approval for the pending request."""
    keys = ('runId', 'runSha256', 'previewSha256', 'deploymentInstanceId', 'campaignId')
    if (not isinstance(approval, dict)
            or set(approval) != {*keys, 'controllerRole', 'approvedAt', 'policyDeploymentIds'}
            or any(not isinstance(gate.get(key), str) or not gate[key] or approval[key] != gate[key]
                   for key in keys)):
        return False
    ids = approval['policyDeploymentIds']
    approved_at = approval['approvedAt']
    return (gate['campaignId'] == campaign and approval['controllerRole'] == campaign + '-controller'
            and type(approved_at) in (int, float) and math.isfinite(approved_at) and approved_at > 0
            and valid_policy_ids(ids) and gate['deploymentInstanceId'] in ids)


class Evidence:
    def __init__(self, config, client, transport_errors=()):
        self.config, self.client = config, client
        self.transport_errors = (TimeoutError, ConnectionError, *transport_errors)

    def transient_error(self, error):
        if isinstance(error, self.transport_errors):
            return True
        # S3 may still return a transient service error after SDK retries.
        response = getattr(error, 'response', None)
        return (isinstance(response, dict)
                and (response.get('ResponseMetadata', {}).get('HTTPStatusCode') in (429, 500, 502, 503, 504)
                     or response.get('Error', {}).get('Code') in ('RequestTimeout', 'SlowDown', 'Throttling')))

    def key(self, suffix):
        if '..' in suffix or suffix.startswith('/'):
            raise RuntimeError('invalid-proof-key')
        return self.config['campaignId'] + '/' + suffix

    def put_file(self, suffix, path, limit=MAX_JSON):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise RuntimeError('invalid-proof-size')
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1048576), b''):
                digest.update(chunk)
        expected = digest.hexdigest()
        with path.open('rb') as source:
            return self.put_verified(suffix, source, info.st_size, expected, limit)

    def put_verified(self, suffix, source, size, expected, limit=MAX_JSON):
        self.client.put_object(Bucket=self.config['bucket'], Key=self.key(suffix),
                               Body=source, ContentLength=size, ServerSideEncryption='AES256',
                               Metadata={'sha256': expected})
        # A success response alone is insufficient for retirement authority.
        received = self.client.get_object(Bucket=self.config['bucket'], Key=self.key(suffix))
        digest = hashlib.sha256()
        received_size = 0
        deadline = time.monotonic() + 600
        try:
            for chunk in received['Body'].iter_chunks(1048576):
                received_size += len(chunk)
                if received_size > limit or time.monotonic() > deadline:
                    raise RuntimeError('proof-readback-limit')
                digest.update(chunk)
        finally:
            received['Body'].close()
        if received_size != size or received.get('ContentLength', size) != size or digest.hexdigest() != expected:
            raise RuntimeError('proof-readback-mismatch')
        return {'key': self.key(suffix), 'sha256': expected, 'size': size}

    def get_optional(self, suffix):
        if suffix not in ('gates/rehearsal-aws/approved.json', 'gates/soak-aws/approved.json'):
            raise RuntimeError('invalid-optional-proof-key')
        key = self.key(suffix)
        # GetObject of a missing object may be403 without unscoped ListBucket.
        # Explicitly list only the one allowed approval prefix instead.
        listed = self.client.list_objects_v2(Bucket=self.config['bucket'], Prefix=key, MaxKeys=2)
        entries = listed.get('Contents', [])
        if (listed.get('IsTruncated') is not False or not isinstance(entries, list)
                or len(entries) > 1 or type(listed.get('KeyCount', len(entries))) is not int
                or listed.get('KeyCount', len(entries)) != len(entries)
                or any(not isinstance(entry, dict) or entry.get('Key') != key for entry in entries)):
            raise RuntimeError('ambiguous-gate-approval')
        if not entries:
            return None
        result = self.client.get_object(Bucket=self.config['bucket'], Key=key)
        try:
            body = result['Body'].read(MAX_JSON + 1)
        finally:
            result['Body'].close()
        if len(body) > MAX_JSON:
            raise RuntimeError('oversized-approval')
        if result.get('ContentLength', len(body)) != len(body):
            raise RuntimeError('incomplete-gate-approval')
        approval = json.loads(body, object_pairs_hook=unique_approval_fields)
        # A JSON null is not an empty listing.
        if not isinstance(approval, dict):
            raise RuntimeError('invalid-gate-approval')
        return approval


class Campaign:
    def __init__(self, config, evidence, token, creator=False):
        # `token` is the Hetzner token, or a callable that fetches it. It is
        # fetched only for a Hetzner child, so its lookup cannot block AWS work.
        # Only the creator, the first process ever started for this campaign,
        # may start a run (see claim_first_start); every other is cleanup-only.
        self.config, self.evidence, self.token_source = config, evidence, token
        self.creator = creator
        self.token = None
        self.state_path = ROOT / 'supervisor.json'
        if self.state_path.exists():
            try:
                self.state = read_json(self.state_path)
            except (ValueError, RuntimeError):
                if creator:
                    raise
                # A cleanup-only process never stops for a damaged summary: it
                # keeps the damaged bytes and inventories the run directories.
                self.state_path.replace(self.state_path.with_name('supervisor.json.unreadable'))
                self.state = {'format': 'wharfie.soak.supervisor.v1', 'specSha256': config['specSha256'],
                              'campaignId': config['campaignId'], 'startedAt': time.time(), 'runs': {},
                              'summaryUnreadable': True}
                self.save()
            if self.state['specSha256'] != config['specSha256']:
                raise RuntimeError('campaign-authority-changed')
        else:
            self.state = {'format': 'wharfie.soak.supervisor.v1', 'specSha256': config['specSha256'],
                          'campaignId': config['campaignId'], 'startedAt': time.time(), 'runs': {}}
            self.save()
        bind_stop_record(config['specSha256'])
        self.soak_hours = soak_hours(config)
        self.deadline = supervisor_deadline(config, self.state['startedAt'])
        self.monotonic_deadline = time.monotonic() + max(0, self.deadline - time.time())
        self.lock = threading.Lock()
        self.event_lock = threading.Lock()
        self.diagnostic_lock = threading.Lock()
        self.diagnostic_thread = None
        self.diagnostic_start_lock = threading.Lock()
        # The fixed cause of the latest supervisor-terminated child, per label.
        self.terminations = {}
        # Per label, what to run once a cleanup child has started.
        self.spawn_hooks = {}
        # One immutable request per AWS run, including across an ambiguous PUT.
        self.gate_requests = {}

    def deadline_reached(self):
        return time.time() >= self.deadline or time.monotonic() >= self.monotonic_deadline

    def check_launch_time(self, label, *, initial):
        """Check both campaign clocks, reserving final teardown for a new full soak."""
        remaining = min(self.deadline - time.time(), self.monotonic_deadline - time.monotonic())
        if stop_observed() or remaining <= 0:
            raise CampaignStopped('run-launch-refused', self.campaign_cause(), before_spawn=True)
        if initial and label.startswith('soak-') and remaining < self.soak_hours * 3600 + FINAL_OBSERVATION_MARGIN:
            raise CampaignTimeRefused('insufficient-campaign-time-for-full-soak-and-final-teardown')

    def campaign_cause(self):
        """Why the campaign can no longer continue a run: a stop, else its deadline."""
        return stop_cause() if stop_observed() else 'campaign-deadline'

    def token_for(self, provider):
        if provider != 'hetzner':
            return None
        if self.token is None:
            token = self.token_source() if callable(self.token_source) else self.token_source
            if not isinstance(token, str) or not 20 <= len(token) <= 4096 or '\n' in token:
                raise RuntimeError('invalid-token-format')
            self.token = token
        return self.token

    def recorded_stop(self):
        """Evidence for stopReason: this spec's complete stop record, or None."""
        try:
            record = read_json(stop_record_path(self.config['specSha256']))
        except (OSError, ValueError, RuntimeError):
            return None
        if (isinstance(record, dict) and record.get('specSha256') == self.config['specSha256']
                and record.get('cause') in (*SIGNAL_CAUSES.values(), 'full-build-start-deadline')):
            return {key: value for key, value in record.items() if key != 'specSha256'}
        return None

    def record_stop(self):
        """Persist the first campaign stop before any cleanup or network work.

        A later process restores it as a latched stop, so the cause survives a
        restart even when this process dies before `finish`.
        """
        reason = STOP_REASON
        if reason is None or self.state.get('stopReason') or 'finishedAt' in self.state:
            return
        with self.lock:
            if not self.state.get('stopReason'):
                self.state['stopReason'] = reason
                self.save()

    def event(self, label, kind, **fields):
        """Best-effort fixed diagnostics must never block lifecycle actions."""
        try:
            path = ROOT / (label + '-observer.json')
            with self.event_lock:
                value = read_json(path) if path.exists() else {'events': []}
                value['events'] = value['events'][-127:] + [{
                    'event': kind, 'at': time.time(), 'monotonicAt': time.monotonic(), **fields}]
                atomic_json(path, value)
            return True
        except Exception:
            return False

    def schedule_diagnostics(self):
        """At most one bounded SDK/readback job; never wait in child supervision.

        The worker is a daemon so optional network I/O cannot retain the process
        after mandatory cleanup/export. Existing SDK timeouts, retry limits and
        readback byte/time limits bound each attempt. A stalled attempt prevents
        additional workers instead of accumulating threads or queued requests.
        """
        try:
            with self.diagnostic_start_lock:
                if self.diagnostic_thread is not None and self.diagnostic_thread.is_alive():
                    return False
                def work():
                    try:
                        self.export_controller()
                    except Exception:
                        pass
                self.diagnostic_thread = threading.Thread(target=work, daemon=True)
                self.diagnostic_thread.start()
            return True
        except Exception:
            return False

    def export_controller(self):
        if not self.diagnostic_lock.acquire(blocking=False):
            return
        try:
            return self._export_controller()
        finally:
            self.diagnostic_lock.release()

    def _export_controller(self):
        counters = {}
        path = Path('/sys/fs/cgroup/system.slice/wharfie-soak.service/memory.events')
        if path.exists():
            for line in path.read_text()[:2048].splitlines():
                key, value = line.split()
                if key in ('low', 'high', 'max', 'oom', 'oom_kill', 'oom_group_kill') and value.isdigit():
                    counters[key] = int(value)
        usage = shutil.disk_usage(ROOT)
        value = {'campaignId': self.config['campaignId'], 'at': time.time(),
                 'monotonicAt': time.monotonic(), 'pid': os.getpid(),
                 # The campaign's persisted cause, then this process's own state.
                 'status': self.state.get('status'),
                 'stopReason': (self.state.get('stopReason') if 'finishedAt' in self.state
                                else self.state.get('stopReason') or STOP_REASON),
                 'processStopRequested': stop_observed(), 'processStopReason': STOP_REASON,
                 'stopRecordFailed': STOP_RECORD_FAILED,
                 'deadline': self.deadline, 'monotonicDeadline': self.monotonic_deadline,
                 'memoryEvents': counters, 'diskAvailableBytes': usage.free}
        path = ROOT / 'supervisor-diagnostics.json'
        atomic_json(path, value)
        self.evidence.put_file('supervisor-diagnostics.json', path)

    def export_logs(self, label):
        archive = ROOT / (label + '-diagnostics.tar.gz')
        temporary = archive.with_suffix('.partial')
        with tarfile.open(temporary, 'w:gz', compresslevel=1) as output:
            for name in (label + '.log', label + '.log.1', label + '-observer.json'):
                path = ROOT / name
                if not path.exists():
                    continue
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_size > 4198400:
                    raise RuntimeError('diagnostic-log-limit')
                # Snapshot the current bounded rotation while its writer continues.
                with path.open('rb') as source:
                    data = source.read(4198401)
                if len(data) > 4198400:
                    raise RuntimeError('diagnostic-log-limit')
                member = tarfile.TarInfo(name)
                member.size, member.mode = len(data), 0o600
                output.addfile(member, io.BytesIO(data))
        os.replace(temporary, archive)
        return self.evidence.put_file('runs/' + label + '/diagnostics.tar.gz', archive, 16777216)

    def wait_for_tick(self, label):
        checkpoint = read_json(safe_relative_run(label) / 'soak.json')
        if checkpoint.get('pending') or checkpoint.get('complete'):
            return
        expected = (checkpoint['endAt'] - checkpoint['startedAt'] - 300000) // checkpoint['intervalMs'] + 1
        next_at = (checkpoint['endAt'] if len(checkpoint['completed']) == expected else
                   checkpoint['startedAt'] + len(checkpoint['completed']) * checkpoint['intervalMs']) / 1000
        previous = time.time()
        if not 0 <= max(0, next_at - previous) <= 900:
            raise RuntimeError('observer-wait-outside-schedule')
        deadline = time.monotonic() + max(0, next_at - previous) + 30
        self.event(label, 'waiting', nextAt=next_at)
        while time.time() < next_at:
            current = time.time()
            if current < previous or time.monotonic() >= deadline:
                raise RuntimeError('observer-wait-clock-failed')
            previous = current
            if stop_observed() or self.deadline_reached():
                self.record_stop()
                raise CampaignStopped('campaign-stop-during-wait', self.campaign_cause())
            STOP.wait(min(5, next_at - current))

    def save(self):
        atomic_json(self.state_path, self.state)

    def export_run(self, label, recovery=False):
        run_dir = safe_relative_run(label)
        entries = []
        for name in REPORT_NAMES:
            path = run_dir / name
            if path.exists():
                read_json(path)
                entries.append(self.evidence.put_file('runs/' + label + '/' + name, path))
        diagnostic_failures = []
        maintenance = run_dir / 'guest-maintenance.json'
        try:
            if path_present(maintenance):
                read_json(maintenance)
                entries.append(self.evidence.put_file('runs/' + label + '/' + maintenance.name, maintenance))
        except Exception:
            diagnostic_failures.append(maintenance.name)
        observer = ROOT / (label + '-observer.json')
        try:
            if observer.exists():
                entries.append(self.evidence.put_file('runs/' + label + '/observer.json', observer))
        except Exception:
            diagnostic_failures.append('observer.json')
        try:
            entries.append(self.export_logs(label))
        except Exception:
            diagnostic_failures.append('diagnostics.tar.gz')
        if recovery and not workspace_removed(run_dir):
            archive = ROOT / (label + '-recovery.tar.gz')
            counts = recovery_archive(run_dir, archive)
            item = self.evidence.put_file('runs/' + label + '/recovery.tar.gz', archive, 536870912)
            item.update(counts)
            entries.append(item)
        manifest = ROOT / (label + '-export.json')
        atomic_json(manifest, {'campaignId': self.config['campaignId'], 'label': label,
                              'exportedAt': time.time(), 'files': entries,
                              'optionalDiagnosticsUnavailable': diagnostic_failures})
        self.evidence.put_file('runs/' + label + '/export.json', manifest)

    def export_observation(self, label):
        """Export a running soak's evidence; a transient failure is retried.

        Attempts and backoff are bounded (15 + 30 + 60 s), and no retry starts
        after EXPORT_RETRY_ALLOWANCE, which the final-observation margin
        reserves. A persistent failure still raises and fails the run: a soak
        whose evidence cannot be exported is not a pass.
        """
        started = time.monotonic()
        for attempt in range(EXPORT_ATTEMPTS):
            try:
                return self.export_run(label)
            except Exception as error:
                backoff = EXPORT_BACKOFF * 2 ** attempt
                if stop_observed():
                    raise CampaignStopped('campaign-stop-during-export', stop_cause()) from None
                if (attempt + 1 == EXPORT_ATTEMPTS
                        or time.monotonic() - started + backoff > EXPORT_RETRY_ALLOWANCE):
                    raise
                self.event(label, 'export-retry', attempt=attempt + 1, failureType=type(error).__name__)
                if STOP.wait(backoff):
                    raise CampaignStopped('campaign-stop-during-export', stop_cause()) from None

    def transfer_gate(self, label, retry_deadline, *, wall_limit, mono_limit):
        # Both child limits are already capped by the campaign's clocks.
        def child_active():
            return time.time() < wall_limit and time.monotonic() < mono_limit and not stop_observed()

        run_dir = safe_relative_run(label)
        request = run_dir / 'gate-request.json'
        approval_path = run_dir / 'gate-approved.json'
        if path_present(approval_path):
            return
        if not path_present(request):
            if label in self.gate_requests:
                raise RuntimeError('gate-request-disappeared')
            return
        data = evidence_bytes(request)
        if self.gate_requests.setdefault(label, data) != data:
            raise RuntimeError('gate-request-changed')
        gate = json.loads(data, object_pairs_hook=unique_approval_fields)
        if (not label.endswith('-aws') or not isinstance(gate, dict)
                or gate.get('campaignId') != self.config['campaignId']
                or not valid_deployment_id(gate.get('deploymentInstanceId'))
                or not all(isinstance(gate.get(key), str) and gate[key] for key in
                           ('runId', 'runSha256', 'previewSha256'))):
            raise RuntimeError('invalid-gate-request')

        def transfer(operation, *args):
            # Only the network operations are retryable. Local file failures,
            # changed evidence, readback mismatches and denials fail immediately.
            if time.monotonic() >= retry_deadline:
                raise RuntimeError('gate-transfer-failures')
            try:
                result = operation(*args)
            except Exception as error:
                if not self.evidence.transient_error(error):
                    raise
                raise GateTransferFailed('gate-transfer-failed') from error
            if time.monotonic() >= retry_deadline:
                raise RuntimeError('gate-transfer-failures')
            return result

        exported = run_dir / 'gate-exported.json'
        if not child_active():
            return
        if not path_present(exported):
            # Always send the bytes we validated, never reopen a mutable path
            # between hashing and PUT. Mark only a verified round trip.
            transfer(self.evidence.put_verified, 'gates/' + label + '/request.json',
                     io.BytesIO(data), len(data), hashlib.sha256(data).hexdigest())
            atomic_json(exported, {'runId': gate['runId']})
        if not child_active():
            return
        approval = transfer(self.evidence.get_optional, 'gates/' + label + '/approved.json')
        if approval is not None:
            if not valid_approval(self.config['campaignId'], gate, approval):
                raise RuntimeError('gate-approval-mismatch')
            if child_active():
                published = atomic_json(approval_path, approval, can_publish=lambda:
                                        child_active() and time.monotonic() < retry_deadline)
                if not published and time.monotonic() >= retry_deadline:
                    raise RuntimeError('gate-transfer-failures')

    def invoke(self, label, arguments, cleanup=False, *, post_stop_repair=False):
        provider = label.split('-')[-1]
        logger = logging.getLogger(label)
        logger.propagate = False
        logger.setLevel(logging.INFO)
        try:
            if not logger.handlers:
                handler = RotatingFileHandler(ROOT / (label + '.log'), maxBytes=4194304, backupCount=1)
                handler.setFormatter(logging.Formatter('%(message)s'))
                logger.addHandler(handler)
        except Exception:
            logger = None
        try:
            token = self.token_for(provider)
        except Exception:
            if provider == 'hetzner' and '--output-dir' in arguments and not cleanup:
                raise LaunchCredentialsUnavailable('launch-token-unavailable') from None
            raise
        environment = provider_environment(provider, token)
        if cleanup:
            # State fsync, logger setup and credentials can all block. Only
            # explicit operator repair can run after the one-shot stop has
            # passed and the controller has been restarted for recovery.
            remaining = self.config['stopAt'] - time.time()
            if remaining < CLEANUP_RESERVE and not (post_stop_repair and remaining < 0):
                raise CleanupDeferred('external-stop-close-preserve-authority')
        else:
            if not self.creator:
                raise CampaignStopped('run-launch-refused', 'supervisor-restarted', before_spawn=True)
            # The launching save and credential lookup can consume the margin
            # after run_one's initial check. No blocking work before Popen.
            self.check_launch_time(label, initial='--output-dir' in arguments)
        child = subprocess.Popen([NODE, RUNNER, *arguments], cwd=HARNESS, env=environment,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        try:
            # Charge post-spawn saves and logging to the child's operation.
            operation_budget = 1200 if cleanup else RESUME_BUDGET if '--resume' in arguments else 7200
            wall_limit = time.time() + operation_budget
            mono_limit = time.monotonic() + operation_budget
            if not cleanup:
                wall_limit = min(self.deadline, wall_limit)
                mono_limit = min(self.monotonic_deadline, mono_limit)
            if not cleanup and '--output-dir' in arguments:
                # Another soak can publish the summary before this one ends.
                self.put_outcome(label, {'label': label, 'provider': provider, 'status': 'running'})
            # A cleanup attempt is counted here, once a child exists.
            hook = self.spawn_hooks.pop(label, None)
            if hook is not None:
                hook()
            # Every post-spawn operation is protected by termination/reaping.
            self.event(label, 'child-started', pid=child.pid, cleanup=cleanup)
            # Keep draining even if optional log storage fails, so a full pipe
            # cannot deadlock the child or interfere with its cleanup.
            def drain():
                while True:
                    try:
                        chunk = os.read(child.stdout.fileno(), 4096)
                    except (OSError, ValueError):
                        return
                    if not chunk:
                        return
                    if logger is not None:
                        try:
                            logger.info(chunk.decode('utf-8', errors='replace'))
                        except Exception:
                            pass
            pump = threading.Thread(target=drain, daemon=True)
            pump.start()
            term_at = None
            next_gate = 0
            gate_failures = 0
            retry_deadline = None
            next_diagnostics = 0
            while child.poll() is None:
                now = time.monotonic()
                if (not cleanup and term_at is None and not stop_observed()
                        and next_gate <= now < mono_limit and time.time() < wall_limit):
                    if retry_deadline is not None and now >= retry_deadline:
                        raise RuntimeError('gate-transfer-failures')
                    try:
                        self.transfer_gate(label, retry_deadline or now + MAX_POLL_FAILURE_SECONDS,
                                           wall_limit=wall_limit, mono_limit=mono_limit)
                    except GateTransferFailed as error:
                        gate_failures += 1
                        if retry_deadline is None:
                            retry_deadline = now + MAX_POLL_FAILURE_SECONDS
                        self.event(label, 'gate-transfer-failed', attempt=gate_failures,
                                   failureType=type(error.__cause__).__name__)
                        if gate_failures >= MAX_POLL_FAILURES or time.monotonic() >= retry_deadline:
                            raise RuntimeError('gate-transfer-failures') from None
                    else:
                        gate_failures = 0
                        retry_deadline = None
                    now = time.monotonic()
                    next_gate = now + 5
                if now >= next_diagnostics:
                    self.schedule_diagnostics()
                    next_diagnostics = now + 60
                expired = time.time() >= wall_limit or now >= mono_limit
                stopping = stop_observed() and not cleanup
                if term_at is None and (expired or stopping):
                    term_at = now
                    # Fixed and distinct: a campaign stop, the campaign
                    # deadline, or this child operation's own budget.
                    if stopping:
                        cause = stop_cause()
                    elif not cleanup and self.deadline_reached():
                        cause = 'campaign-deadline'
                    else:
                        cause = 'child-operation-timeout'
                    self.terminations[label] = cause
                    self.record_stop()
                    self.event(label, 'child-term-requested', pid=child.pid,
                               reason='supervisor-stop' if stopping else 'operation-deadline', cause=cause,
                               stopReason=STOP_REASON, wallLimit=wall_limit, monotonicLimit=mono_limit)
                    try:
                        os.killpg(child.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                elif term_at is not None and now - term_at >= 900:
                    self.event(label, 'child-kill-requested', pid=child.pid)
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                time.sleep(1)
            pump.join(timeout=5)
            if term_at is None and not cleanup:
                # KillMode=control-group signals the child and the supervisor
                # together, so the child can exit before the stop is seen.
                # A child that handles TERM itself may exit 0; any exit is
                # reconciled with the signal this process observed.
                if not stop_observed():
                    STOP.wait(2 if child.returncode < 0 else 0.5)
                if stop_observed():
                    self.terminations[label] = stop_cause()
                    self.record_stop()
            self.event(label, 'child-exited', pid=child.pid, exitCode=child.returncode,
                       terminatedBySupervisor=term_at is not None)
            return 124 if term_at is not None else child.returncode
        except BaseException:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=900)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait(timeout=30)
            raise
        finally:
            child.stdout.close()

    def run_one(self, label):
        provider = label.split('-')[-1]
        run_dir = safe_relative_run(label)
        if label in self.state['runs']:
            previous = self.state['runs'][label]
            if not (cleanup_settled(previous) and previous.get('proofExported')):
                return self.settle(label, dict(previous))
            return previous
        outcome = {'provider': provider, 'label': label, 'status': 'failed'}
        fresh = False
        try:
            existing = path_present(run_dir)
            fresh = self.creator and not existing
            self.check_launch_time(label, initial=not existing)
            if not existing:
                placement = ['--region', 'us-east-2'] if provider == 'aws' else ['--location', 'fsn1']
                # A crash around Popen must leave an uncertain outcome even
                # if the runner never managed to write its first receipt.
                self.put_outcome(label, dict(outcome, status='launching'))
                code = self.invoke(label, ['--provider', provider, *placement,
                    '--allow-ssh-from', self.config['controllerIpv4'] + '/32',
                    '--soak-hours', '0.25' if label.startswith('rehearsal-') else str(self.soak_hours),
                    '--artifact-dir', CANDIDATE, '--expected-commit', self.config['sourceCommit'],
                    '--output-dir', str(run_dir), '--step'])
                fresh = False
                self.note_termination(label, code, outcome)
            else:
                # Never create a replacement when a response or process was lost.
                progress = read_json(run_dir / 'soak-progress.json') if (run_dir / 'soak-progress.json').exists() else {}
                if not progress or (run_dir / 'failure.json').exists():
                    raise RuntimeError('incomplete-setup-or-failed-proof')
                code = 0
            while True:
                report = read_json(run_dir / 'report.json')
                if code != 0 or report.get('status') != 'running':
                    break
                checkpoint = read_json(run_dir / 'soak.json')
                if checkpoint['endAt'] / 1000 + FINAL_OBSERVATION_MARGIN > self.deadline:
                    raise CampaignTimeRefused('full-soak-end-leaves-no-final-teardown-budget')
                self.export_observation(label)
                self.wait_for_tick(label)
                # A fresh packaged controller per observation; schedule remains
                # anchored to the runner's immutable first-apply deadline.
                code = self.invoke(label, ['--resume', str(run_dir), '--step'])
                self.note_termination(label, code, outcome)
            progress = read_json(run_dir / 'soak-progress.json') if (run_dir / 'soak-progress.json').exists() else {}
            outcome.update(observerExitCode=code, complete=progress.get('complete', False),
                           completedRuns=progress.get('completedRuns', 0),
                           observations=progress.get('observations', 0), endAt=progress.get('endAt'))
            if code == 0 and report.get('status') == 'passed' and outcome['complete']:
                outcome['status'] = 'passed'
        except Exception as error:
            outcome['failureType'] = type(error).__name__
            if isinstance(error, CampaignStopped):
                # The fixed cause that stopped this run, never a raw exception string.
                outcome['stopReason'] = error.cause
            if isinstance(error, CampaignTimeRefused):
                # A fixed reason, never a raw exception string.
                outcome['failureReason'] = str(error)
                self.event(label, 'campaign-time-refused', reason=str(error), deadline=self.deadline)
            refused = (isinstance(error, (CampaignTimeRefused, LaunchCredentialsUnavailable))
                       or isinstance(error, CampaignStopped) and error.before_spawn)
            if fresh and refused and not path_present(run_dir):
                outcome['neverLaunched'] = True
        finally:
            outcome = self.settle(label, outcome)
        return outcome

    def note_termination(self, label, code, outcome):
        """Keep the fixed cause of a child ended by a stop, deadline or budget."""
        cause = self.terminations.pop(label, None)
        if cause is not None:
            outcome['stopReason'] = cause

    def put_outcome(self, label, outcome):
        with self.lock:
            self.state['runs'][label] = dict(outcome)
            self.save()

    def unsettled(self, label):
        outcome = self.state['runs'][label]
        if 'neverLaunched' in outcome:
            return not never_launched_evidence(label, outcome) or path_present(safe_relative_run(label))
        return not (cleanup_settled(outcome) and outcome.get('proofExported'))

    def cleanup_attempt(self, label):
        """One cleanup attempt, counted against the cap and saved locally first."""
        outcome = dict(self.state['runs'][label])
        run_dir = safe_relative_run(label)
        if 'neverLaunched' in outcome and path_present(run_dir):
            # A directory contradicts the refusal. Require normal settlement.
            outcome.pop('neverLaunched')
            outcome.update(status='failed', proofExported=False)
            self.put_outcome(label, outcome)
        # A saved flag alone cannot authorize a fresh export. Recheck the
        # current run against retirement even when no cleanup attempts remain.
        if not run_dir.exists() or (cleanup_settled(outcome) and outcome.get('proofExported')):
            return
        try:
            has_run = (run_dir / 'run.json').exists()
            if has_run:
                record_cleanup(run_dir, outcome)
                if cleanup_settled(outcome):
                    # Receipts can outlive the supervisor that started even the
                    # last cleanup child. Export those receipts, not an older set.
                    outcome['proofExported'] = False
                    self.put_outcome(label, outcome)
                    return
            if outcome.get('settlementAttempts', 0) >= CLEANUP_ATTEMPTS:
                self.put_outcome(label, outcome)
                return
            if self.config['stopAt'] - time.time() < CLEANUP_RESERVE:
                outcome['settlementDeferred'] = 'external-stop-close-preserve-authority'
                self.put_outcome(label, outcome)
                return
            if has_run:
                # Only a started cleanup child counts against the cap, so
                # a credential outage leaves every attempt for later.
                if not self.start_cleanup(label, outcome):
                    return
                cause = self.terminations.pop(label, None)
                if outcome['cleanupExitCode'] == 124 and cause is not None:
                    outcome['cleanupStopReason'] = cause
                record_cleanup(run_dir, outcome)
        except Exception as error:
            outcome['cleanupFailureType'] = type(error).__name__
        self.put_outcome(label, outcome)

    def start_cleanup(self, label, outcome):
        """Run one cleanup child; count the attempt only once it has started.

        A credential lookup or spawn failure happens before any child exists.
        It is retried with capped backoff within the reserve and, if it
        persists, spends no attempt, so a later activation retries.
        """
        run_dir = safe_relative_run(label)
        backoff = 5
        while True:
            # Rechecked after every wait, immediately before any dispatch.
            if self.config['stopAt'] - time.time() < CLEANUP_RESERVE:
                outcome['settlementDeferred'] = 'external-stop-close-preserve-authority'
                self.put_outcome(label, outcome)
                return False
            started = []

            def counted():
                started.append(True)
                outcome['settlementAttempts'] = outcome.get('settlementAttempts', 0) + 1
                self.put_outcome(label, outcome)

            try:
                self.token_for(label.split('-')[-1])
                outcome.pop('credentialFailureType', None)
            except Exception as error:
                outcome['credentialFailureType'] = type(error).__name__
                outcome['credentialFailures'] = outcome.get('credentialFailures', 0) + 1
            else:
                # A slow lookup may have used the reserve; recheck before spawning.
                if self.config['stopAt'] - time.time() < CLEANUP_RESERVE:
                    outcome['settlementDeferred'] = 'external-stop-close-preserve-authority'
                    self.put_outcome(label, outcome)
                    return False
                # A stale export flag never survives into a new cleanup.
                outcome['proofExported'] = False
                self.put_outcome(label, outcome)
                self.spawn_hooks[label] = counted
                try:
                    outcome['cleanupExitCode'] = self.invoke(label, ['--cleanup', str(run_dir)], cleanup=True)
                except CleanupDeferred:
                    outcome['settlementDeferred'] = 'external-stop-close-preserve-authority'
                    self.put_outcome(label, outcome)
                    return False
                except Exception as error:
                    if started:
                        raise
                    outcome['spawnFailureType'] = type(error).__name__
                    outcome['spawnFailures'] = outcome.get('spawnFailures', 0) + 1
                else:
                    if not started:
                        # A child ran and returned.
                        counted()
                    outcome.pop('spawnFailureType', None)
                    return True
                finally:
                    self.spawn_hooks.pop(label, None)
            if self.config['stopAt'] - time.time() - backoff < CLEANUP_RESERVE or backoff > 60:
                self.put_outcome(label, outcome)
                return False
            time.sleep(backoff)
            backoff *= 2

    def export_attempt(self, label):
        """One proof export; not limited by the cleanup cap, so every activation retries."""
        outcome = dict(self.state['runs'][label])
        run_dir = safe_relative_run(label)
        if outcome.get('proofExported') or not (run_dir / 'run.json').exists():
            return
        if self.config['stopAt'] - time.time() < CLEANUP_RESERVE:
            return
        outcome['exportAttempts'] = outcome.get('exportAttempts', 0) + 1
        try:
            self.export_run(label, recovery=not cleanup_settled(outcome))
            outcome['proofExported'] = True
            outcome.pop('exportFailureType', None)
        except Exception as error:
            outcome['exportFailureType'] = type(error).__name__
        self.put_outcome(label, outcome)

    def settle_labels(self, labels):
        """Clean up and export runs, round-robin across labels.

        In each round every label's cleanup attempt comes before any label's
        retry and before any proof upload, so one slow or failing label can
        never take another label's first cleanup.
        """
        pending = list(labels)
        for round_index in range(CLEANUP_ATTEMPTS):
            for label in pending:
                self.cleanup_attempt(label)
            for label in pending:
                self.export_attempt(label)
            pending = [label for label in pending if self.unsettled(label)]
            if not pending:
                return
            if round_index + 1 < CLEANUP_ATTEMPTS:
                time.sleep(5)

    def settle(self, label, outcome):
        """Only cleanup/export on restart; never resume or recreate failed work."""
        self.record_stop()
        self.put_outcome(label, outcome)
        self.settle_labels([label])
        outcome = dict(self.state['runs'][label])
        if self.unsettled(label):
            outcome['status'] = 'failed'
        with self.lock:
            self.state['runs'][label] = dict(outcome)
            self.save()
        self.export_settlement_summary(label)
        return outcome

    def export_settlement_summary(self, label):
        # The run deadline can already have passed. Settlement may use the
        # remaining time before the external stop's cleanup reserve.
        cutoff = self.config['stopAt'] - CLEANUP_RESERVE
        retry_until = time.monotonic() + min(EXPORT_RETRY_ALLOWANCE, cutoff - time.time())

        def can_retry(delay):
            return (not stop_observed() and time.monotonic() + delay < retry_until
                    and time.time() + delay < cutoff)

        # Serialize each readback with local summary changes, but never hold
        # the state lock over backoff: the other soak may need to settle.
        failure = None
        for attempt in range(EXPORT_ATTEMPTS):
            with self.lock:
                if failure is not None and not can_retry(0):
                    raise failure
                try:
                    self.evidence.put_file('supervisor.json', self.state_path)
                    return
                except Exception as error:
                    failure = error
            backoff = EXPORT_BACKOFF * 2 ** attempt
            if attempt + 1 == EXPORT_ATTEMPTS or not can_retry(backoff):
                raise failure
            self.event(label, 'summary-retry', attempt=attempt + 1, failureType=type(failure).__name__)
            if not can_retry(backoff) or STOP.wait(backoff):
                raise failure

    def run(self):
        if not self.creator:
            return self.conclude()
        # Native rehearsal builds and short runs are sequential on the 4GiB host.
        for provider in ('aws', 'hetzner'):
            result = self.run_one('rehearsal-' + provider)
            if result['status'] != 'passed':
                return self.conclude()
        # Offset the two native builds until AWS has its first observation.
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.run_one, 'soak-aws')
            until = time.monotonic() + 3600
            while not first.done() and not (safe_relative_run('soak-aws') / 'soak-progress.json').exists():
                if stop_observed() or time.monotonic() >= until:
                    request_stop(stop_cause() if stop_observed() else 'full-build-start-deadline')
                    self.record_stop()
                    break
                time.sleep(2)
            if not stop_observed() and (not first.done() or first.result()['status'] == 'passed'):
                second = pool.submit(self.run_one, 'soak-hetzner')
                second.result()
            first.result()
        return self.conclude()

    def conclude(self):
        """Settle every run that exists on disk, then finish; never create a run.

        A run directory without a settled, exported
        outcome, including one whose outcome was never saved because the
        process died, gets cleanup and export attempts first. The exit stays
        non-zero while any remains outstanding, so systemd restarts the
        supervisor and retries. `finish` keeps the first finish time and status.
        """
        reconcile_pending_signal()
        if not self.creator and 'finishedAt' not in self.state:
            # A restart ends the campaign: keep the first recorded cause, or
            # record the restart itself.
            with self.lock:
                self.state['stopReason'] = (self.state.get('stopReason') or self.recorded_stop() or STOP_REASON
                                            or {'cause': 'supervisor-restarted', 'signal': None, 'at': time.time()})
                self.state['restarted'] = True
                self.save()
        self.record_stop()
        saved = self.state.get('stopReason')
        pending = []
        for label in LABELS:
            previous = self.state['runs'].get(label)
            if (previous is None or previous.get('status') in ('launching', 'running')
                    or previous.get('failureReason') == 'launch-outcome-unknown'):
                exists = path_present(safe_relative_run(label))
                if previous is None and not exists:
                    continue
                # A dispatch record is not a runner outcome. Recover the
                # original stop cause without inferring absence from a lost run.
                outcome = dict(previous or {}, provider=label.split('-')[-1], label=label, status='failed',
                               failureReason='outcome-not-saved' if exists else 'launch-outcome-unknown')
                if saved:
                    outcome.setdefault('stopReason', saved['cause'])
                self.put_outcome(label, outcome)
            if self.unsettled(label):
                pending.append(label)
        self.record_stop()
        self.settle_labels(pending)
        for label in pending:
            if self.unsettled(label):
                outcome = dict(self.state['runs'][label])
                outcome['status'] = 'failed'
                self.put_outcome(label, outcome)
        self.finish()
        if [label for label in self.state['runs'] if self.unsettled(label)]:
            raise RuntimeError('settlement-incomplete')
        return 0

    def finish(self):
        reconcile_pending_signal()
        required = set(LABELS)
        passed = set(self.state['runs']) == required and all(
            x.get('status') == 'passed' and x.get('complete') and x.get('cleanupVerifiedAbsent')
            and 'neverLaunched' not in x and not x.get('manualInventoryRequired') and x.get('proofExported')
            for x in self.state['runs'].values())
        if 'finishedAt' in self.state:
            # A restarted supervisor keeps the first terminal time, status and
            # stopReason, even a null one; its own signals go to diagnostics.
            self.state['replays'] = self.state.get('replays', 0) + 1
        else:
            # A campaign a restarted process finishes is failed, whatever its runs show.
            passed = passed and not self.state.get('restarted') and not stop_observed() and not self.state.get('stopReason')
            self.state.update(status='passed' if passed else 'failed', finishedAt=time.time())
            self.state['stopReason'] = self.state.get('stopReason') or STOP_REASON
        self.save()
        self.schedule_diagnostics()
        self.evidence.put_file('supervisor.json', self.state_path)
        # A completed failure is terminal evidence, not a reason for systemd to
        # restart an already failed proof. Its JSON status remains failed.
        return 0

    def repair_cleanup(self, label, started_at=None):
        """One explicit operator cleanup after automatic attempts are exhausted.

        Preserves failed proof and its automatic-attempt counter. This command
        is never invoked by the unattended systemd service.
        """
        if started_at is None:
            started_at = time.time()
        run_dir = safe_relative_run(label)
        outcome = dict(self.state['runs'][label])
        if outcome.get('status') != 'failed' or self.state.get('status') != 'failed':
            raise RuntimeError('repair-requires-terminal-failed-proof')
        if 'neverLaunched' in outcome or not path_present(run_dir):
            raise RuntimeError('repair-requires-launched-run')
        if outcome.get('manualCleanupAttempts', 0) >= 32:
            raise RuntimeError('manual-cleanup-report-limit')
        # Check receipts even inside the reserve; only dispatch needs time.
        record_cleanup(run_dir, outcome)
        post_stop = started_at > self.config['stopAt']
        remaining = self.config['stopAt'] - time.time()
        if not cleanup_settled(outcome) and remaining < CLEANUP_RESERVE and not (post_stop and remaining < 0):
            raise CleanupDeferred('external-stop-close-preserve-authority')
        outcome['manualCleanupAttempts'] = outcome.get('manualCleanupAttempts', 0) + 1
        outcome['proofExported'] = False
        self.state['runs'][label] = dict(outcome)
        self.save()
        if not cleanup_settled(outcome):
            outcome['manualCleanupExitCode'] = self.invoke(label, ['--cleanup', str(run_dir)],
                                                           cleanup=True, post_stop_repair=post_stop)
            cause = self.terminations.pop(label, None)
            if outcome['manualCleanupExitCode'] == 124 and cause is not None:
                outcome['cleanupStopReason'] = cause
            record_cleanup(run_dir, outcome)
        self.state['runs'][label] = dict(outcome)
        self.save()
        self.export_run(label, recovery=not cleanup_settled(outcome))
        outcome['proofExported'] = True
        outcome['status'] = 'failed'
        self.state['runs'][label] = outcome
        self.state['status'] = 'failed'
        self.state['cleanupReconciledAt'] = time.time()
        self.save()
        self.evidence.put_file('supervisor.json', self.state_path)
        return 0 if cleanup_settled(outcome) else 1


def main():
    # Capture initiation before parsing, local I/O and SDK initialization.
    started_at = time.time()
    import argparse
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--repair-cleanup', choices=[
        'rehearsal-aws', 'rehearsal-hetzner', 'soak-aws', 'soak-hetzner'])
    options = parser.parse_args()
    ROOT.mkdir(mode=0o700, exist_ok=True)
    config = read_json(Path('/etc/wharfie-soak/campaign.json'))
    with service_lock():
        # A competing start cannot race the claim to a cleanup-only finish.
        # Manual repair shares the lock but never claims either latch.
        creator = not options.repair_cleanup and startup_creator(config['specSha256'])
        bind_stop_record(config['specSha256'])
        install_signal_handlers()
        return run_service(config, creator=creator, repair=options.repair_cleanup, started_at=started_at)


def run_service(config, creator, repair, started_at):
    import boto3
    from botocore.config import Config
    from botocore import exceptions as sdk
    sdk_config = Config(connect_timeout=10, read_timeout=30, retries={'max_attempts': 2})
    ssm = boto3.client('ssm', region_name=config['region'], config=sdk_config)

    def fetch_token():
        # Only a Hetzner child asks for it. No token in userdata, command
        # payload, environment file, logs, or receipts.
        return ssm.get_parameter(Name=config['tokenParameter'], WithDecryption=True)['Parameter']['Value']

    client = boto3.client('s3', region_name=config['region'], config=sdk_config)
    transport_errors = (sdk.ConnectionError, sdk.HTTPClientError, sdk.IncompleteReadError)
    campaign = Campaign(config, Evidence(config, client, transport_errors), fetch_token, creator=creator)
    if repair:
        return campaign.repair_cleanup(repair, started_at=started_at)
    return campaign.run()


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        # SDK exception strings may contain sensitive request/response payloads.
        print('Campaign supervisor stopped: ' + type(error).__name__, flush=True)
        raise SystemExit(1)
