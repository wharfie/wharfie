"""Single-operator worker. Only the supervisor handles transport or credentials."""

from contextlib import contextmanager
import base64
import io
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import sqlite3
import stat
import subprocess
import tempfile
import time
import uuid

from benchmark import FIXTURE, RECIPE
from artifact.receive import MAX_BYTES, RECIPE as BUILD, native


TARGET = 'x86_64-unknown-linux-gnu'
CHECK = 'count-words/resident-check-v1'
DISPATCH = 'operator-dispatch/locked-source-v1'
LOCAL = 'local-recording-only/locked-source-v1'
MARGINAL = 'marginal-intelligence/mi-check-v2'
REGISTERED = 'operator-dispatch/registered-source-v2'
MI_MAIN = 'dispatcher/src/main.rs'
MI_ASSET = 'dispatcher/crew.example.json'
MI_SDK_REV = 'f1c396428850b2c00190f431dba2e8acb0d7d942'
MIB = 1024 * 1024
OUTCOMES = {'success', 'compile-error', 'unavailable-input', 'stale-lock',
            'unsupported-toolchain', 'output-limit', 'timeout', 'worker-error'}
EXIT_FAILURES = {124: 'timeout', 78: 'unsupported-toolchain', 66: 'unavailable-input'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'duplicate key')
    return obj


def regular(path, limit, *, dir_fd=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, 'unsafe input')
        data = stream.read(limit + 1)
        require(len(data) <= limit, 'oversized input')
        return data


def withdrawal_requested(marker):
    # lexists also returns False on I/O and permission errors.
    try:
        os.lstat(marker)
    except FileNotFoundError:
        return False
    return True


def check_receipt(job, receipt, placement, data, *, withdrawn=False):
    # The native request digest does not include the submission name. Its
    # escaped spool directory identifies which cancellation marker to watch.
    key = receipt['submission']
    state = receipt['state']
    require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9-]{0,79}', key)
            and job.name == 'job-' + re.sub('[A-Z]', lambda m: '_' + m[0].lower(), key)
            and type(receipt.get('schemaVersion')) is int
            and (state == 'recorded' or (withdrawn and state == 'cancelled'))
            and receipt == dict(kind='wharfie.builder.job', schemaVersion=1,
                                submission=key, placement=placement,
                                digest=sha(data), state=state), 'wrong receipt')


def valid_limits(profile):
    return (set(profile) == {'destination', 'image', 'target', 'max_bytes',
                             'max_seconds', 'micros_per_second'}
            and all(type(profile[k]) is int for k in ('max_seconds', 'max_bytes', 'micros_per_second'))
            and 0 <= profile['micros_per_second'] < 2**32 and 0 < profile['max_seconds'] <= 900
            and 0 < profile['max_bytes'] <= 16 * MIB)


def read_marginal(directory):
    """The operator approves the public graph. Pin exactly those two files, once."""
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        files = {name: regular(name, 4 * MIB, dir_fd=fd) for name in ('Cargo.toml', 'Cargo.lock')}
        require(all(files.values()), 'empty Cargo input')
        return files
    finally:
        os.close(fd)


def marginal_project(files):
    return dict(package='marginal-intelligence', bin='mi',
                manifest=sha(files['Cargo.toml']), lock=sha(files['Cargo.lock']))


def valid_project(project):
    return (isinstance(project, dict) and set(project) == {'package', 'bin', 'manifest', 'lock'}
            and project['package'] == 'marginal-intelligence' and project['bin'] == 'mi'
            and all(isinstance(project[k], str) and re.fullmatch('[0-9a-f]{64}', project[k])
                    for k in ('manifest', 'lock')))


def module_path(name, prefix):
    return (name.startswith(prefix) and len(name.rpartition('/')[0]) < 512 and name.count('/') < 32
            and re.fullmatch(r'(?:[a-zA-Z0-9_-]{1,255}/)*[a-zA-Z0-9_-]{1,252}\.rs',
                             name[len(prefix):]))


def marginal_paths(files):
    # The client excludes credentials and rejects case aliases at every level,
    # even when two directories have different children.
    directories = {}
    for name in files:
        if name in ('Cargo.toml', 'Cargo.lock', MI_ASSET):
            continue
        require(module_path(name, 'dispatcher/src/'), 'unsupported source path')
        parent = ''
        for part in name.split('/'):
            require(part.lower().split('.')[0] not in
                    ('credentials', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'),
                    'unsupported source path')
            parent += '/' + part
            require(directories.setdefault(parent.lower(), parent) == parent, 'ambiguous source path')


def snapshot(job, receipt, profile, placement, *, policy=LOCAL, packet=None, project=None):
    """The private local spool is trusted; the serialized plan and blobs are not."""
    data = regular(job / 'request', 4 * MIB) if packet is None else packet['request'].encode()
    check_receipt(job, receipt, placement, data)
    plan = json.loads(data, object_pairs_hook=unique)
    require(profile['target'] == TARGET and plan['profile']['target'] == TARGET,
            'unsupported target')
    fields = {'recipe', 'policy', 'placement', 'profile', 'manifest', 'expires'}
    required = {'Cargo.toml', 'Cargo.lock'}
    if project is not None:
        # Only the trusted service can select v2. Never infer it from the packet.
        require(policy == REGISTERED and valid_project(project) and plan.get('project') == project
                and plan['recipe'] == MARGINAL, 'wrong registered project or recipe')
        fields.add('project')
        required.update((MI_MAIN, MI_ASSET))
    else:
        require(policy in (LOCAL, DISPATCH)
                and (plan['recipe'] == CHECK or (policy == DISPATCH and plan['recipe'] == BUILD)),
                'wrong recipe or placement')
        required.update(('src/main.rs', 'src/app.json'))
    if 'seed' in plan:
        require(policy != LOCAL and plan['recipe'] != BUILD
                and re.fullmatch('[0-9a-f]{64}', plan['seed']), 'invalid check seed')
    require(set(plan) - {'seed'} == fields
            and plan['policy'] == policy
            and plan['placement'] == placement
            and plan['profile'] == profile
            and re.fullmatch('[a-f0-9]{64}', profile['image'])
            and type(plan['expires']) is int
            and (project is None or 0 < plan['expires'] < 2**63 - 86400), 'wrong recipe or placement')
    require(valid_limits(profile) and valid_limits(plan['profile']), 'invalid limit')
    manifest = plan['manifest']
    files = manifest['files']
    require(set(manifest) == {'bytes', 'files', 'excluded'}
            and type(manifest['bytes']) is int and isinstance(files, dict)
            and len(files) <= 2048 and list(files) == sorted(files)
            and len({p.lower() for p in files}) == len(files)
            and required <= files.keys(), 'invalid manifest')
    if project is not None:
        marginal_paths(files)
    source = {}
    total = 0
    if policy != LOCAL:
        require(isinstance(manifest['excluded'], list) and len(manifest['excluded']) == 1
                and re.fullmatch('[0-9a-f]{64}', manifest['excluded'][0]), 'unredacted exclusions')
    if packet is not None:
        require(set(packet) == {'request', 'blobs', 'receipt'}
                and {entry['sha256'] for entry in files.values()} == packet['blobs'].keys(),
                'unexpected payload')
    for name, entry in files.items():
        if project is None:
            require(name in ('Cargo.toml', 'Cargo.lock', 'src/app.json') or module_path(name, 'src/'),
                    'unsupported source path')
        require(set(entry) == {'sha256', 'size', 'mode'}
                and re.fullmatch('[a-f0-9]{64}', entry['sha256'])
                and type(entry['size']) is int and type(entry['mode']) is int
                and 0 <= entry['mode'] <= 0o777, 'invalid entry')
        limit = min(4 * MIB, profile['max_bytes'] - total)
        require(0 <= entry['size'] <= limit, 'oversized input')
        blob = (regular(job / 'blobs' / entry['sha256'], limit) if packet is None else
                base64.b64decode(packet['blobs'][entry['sha256']], validate=True))
        require(len(blob) == entry['size'] and sha(blob) == entry['sha256'], 'wrong blob')
        total += len(blob)
        source[name] = blob
    require(total == manifest['bytes'], 'wrong source size')
    if project is not None:
        require(marginal_project(source) == project, 'registered Cargo inputs changed')
        return plan, source
    for name in ('Cargo.toml', 'Cargo.lock'):
        require(source[name] == (FIXTURE / name).read_bytes(),
                'stale-lock' if name == 'Cargo.lock' else 'unsupported dependency graph')
    target = {'architecture': 'x64', 'platform': 'linux', 'libc': 'glibc'}
    app = json.loads(source['src/app.json'], object_pairs_hook=unique)
    require(app.get('target', target) == target, 'unsupported target')
    return plan, source


class Ledger:
    """One private database per principal; a transaction is the linearization point."""

    def __init__(self, path, slots):
        require(type(slots) is int and slots > 0, 'invalid slots')
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute('''CREATE TABLE IF NOT EXISTS policy (
            id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL, state TEXT NOT NULL)''')
        self.db.execute("INSERT OR IGNORE INTO policy VALUES(1,?,'accepting')", (slots,))
        require(self.db.execute('SELECT slots FROM policy').fetchone()[0] == slots,
                'slot policy differs')
        self.db.execute('''CREATE TABLE IF NOT EXISTS jobs (
            submission TEXT PRIMARY KEY, digest TEXT NOT NULL, placement TEXT NOT NULL,
            attempt TEXT UNIQUE NOT NULL, deadline INTEGER NOT NULL, state TEXT NOT NULL,
            outcome TEXT, releases INTEGER NOT NULL DEFAULT 0 CHECK(releases IN (0,1)))''')

    @contextmanager
    def write(self):
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            yield

    def inspect(self, key):
        row = self.db.execute('SELECT * FROM jobs WHERE submission=?', (key,)).fetchone()
        return dict(row) if row else None

    def reserve(self, receipt, expires, persist=None, *, validate=None, fence_busy=False):
        key = receipt['submission']
        with self.write():
            # An unclaimed expired job can never start, so it must not hold a slot.
            self.db.execute("""UPDATE jobs SET state='expired', releases=1
                WHERE state='queued' AND deadline<=?""", (time.time(),))
            old = self.inspect(key)
            if old:
                require(old['digest'] == receipt['digest'] and
                        old['placement'] == receipt['placement'], 'conflicting submission')
                return old
            slots, state = self.db.execute('SELECT slots,state FROM policy').fetchone()
            count = self.db.execute('SELECT count(*) FROM jobs WHERE releases=0').fetchone()[0]
            require(state == 'accepting' and (count < slots or fence_busy), 'placement unavailable')
            if validate:
                validate()
            require(time.time() < expires, 'expired')
            if count >= slots:
                # Settle the ID under the same lock as admission. No source
                # or queue entry survives a refusal, even if the reply is lost.
                self.db.execute("""INSERT INTO jobs VALUES(?,?,?,?,0,'busy',NULL,1)""",
                                (key, receipt['digest'], receipt['placement'], uuid.uuid4().hex))
                return self.inspect(key)
            self.db.execute("""INSERT INTO jobs VALUES(?,?,?,?,?,'queued',NULL,0)""",
                            (key, receipt['digest'], receipt['placement'], uuid.uuid4().hex, expires))
            if persist:
                persist(self.db, self.inspect(key))
            return self.inspect(key)

    def claim(self, key, attempt):
        with self.write():
            row = self.inspect(key)
            if not row or row['attempt'] != attempt or row['state'] != 'queued':
                return False
            if time.time() >= row['deadline']:
                self.db.execute("UPDATE jobs SET state='expired', releases=1 WHERE attempt=?",
                                (attempt,))
                return False
            self.db.execute("UPDATE jobs SET state='claimed' WHERE attempt=?", (attempt,))
            return True

    def cancel(self, key, attempt):
        with self.write():
            return self.cancel_locked(key, attempt)

    def cancel_locked(self, key, attempt):
        self.db.execute("""UPDATE jobs SET
            state=CASE state WHEN 'queued' THEN 'cancelled' ELSE 'stopping' END,
            releases=CASE state WHEN 'queued' THEN 1 ELSE 0 END
            WHERE submission=? AND attempt=? AND state IN ('queued','claimed')""",
                        (key, attempt))
        return self.inspect(key)

    def retire(self, revoke=False):
        with self.write():
            self.db.execute("UPDATE policy SET state=? WHERE state!='revoked'",
                            ('revoked' if revoke else 'draining',))
            self.db.execute("UPDATE jobs SET state='cancelled',releases=1 WHERE state='queued'")
            if revoke:
                self.db.execute("UPDATE jobs SET state='stopping' WHERE state='claimed'")

    def settle(self, key, attempt, outcome, *, stopped, withdrawal=None, expired=False, publish=None):
        require(stopped is True and outcome in OUTCOMES, 'stop or result unverified')
        with self.write():
            row = self.inspect(key)
            if not row or row['attempt'] != attempt or row['state'] not in ('claimed', 'stopping'):
                return row
            # Sample native cancellation after waiting for the write lock.
            state = 'complete'
            cancelled = row['state'] == 'stopping'
            if withdrawal and not cancelled:
                try:
                    cancelled = withdrawal_requested(withdrawal)
                except OSError:
                    # Teardown is confirmed, but the result cannot be certified.
                    outcome = 'worker-error'
            if cancelled:
                state, outcome = 'cancelled', None
            elif expired:
                state, outcome = 'expired', None
            self.db.execute("UPDATE jobs SET state=?, outcome=?, releases=1 WHERE attempt=?",
                            (state, outcome, attempt))
            if publish and outcome in ('success', 'compile-error'):
                publish(self.db, self.inspect(key))
            return self.inspect(key)


def mi_output(event, directory):
    # Cargo check emits metadata, not an executable. Cargo 1.100 also
    # uses a per-package build/<package>/<hash>/out layout.
    files = event['filenames']
    return (isinstance(files, list) and len(files) == 1 and event.get('executable') is None
            and re.fullmatch(re.escape(directory) + r'(?:deps/(?:lib)?mi(?:-[0-9a-f]+)?'
                             r'|build/marginal-intelligence/([0-9a-f]+)/out/libmi-\1)\.rmeta',
                             files[0]))


# Fixed preflight output, before Cargo's first byte. Only this exact prefix
# gets its own allowance when private timing is enabled.
TIMING_BOUNDARIES = (
    ('mkdir /work/home', 'wharfie-preparing-v1', 'dependencies'),
    ('exec "$@"', 'wharfie-check-v1', 'cargo'),
)


class Evidence:
    """Accept only the selected, newly checked binary. Never return arbitrary worker output."""

    def __init__(self, record, manifest, emit, linked=False, seeded=False, *, project=None, timing=None):
        self.record = record
        self.paths = manifest['files']
        self.source_digest = sha(json.dumps(manifest, separators=(',', ':'),
                                            ensure_ascii=False).encode())
        self.emit = emit
        self.finished = None
        self.artifact = False
        self.fresh = None
        self.exit_code = None
        self.failed = False
        self.mapped = 0
        self.linked = linked
        self.binary = None
        self.seeded = seeded
        self.reused_dependency = False
        self.timing = timing
        self.boundary = 0
        self.project = project
        if project is not None:
            require(not linked and valid_project(project), 'invalid registered check')

    def observe(self, line):
        if self.timing and self.boundary < len(TIMING_BOUNDARIES):
            _, marker, label = TIMING_BOUNDARIES[self.boundary]
            require(line == marker.encode(), 'missing Cargo timing boundary')
            self.boundary += 1
            self.timing(label)
            return
        if self.linked and self.finished is True and self.artifact:
            if self.binary is None:
                require(line == b'wharfie-executable-v1', 'missing executable')
                self.binary = io.BytesIO()
            else:
                self.binary.write(base64.b64decode(line, validate=True))
                require(self.binary.tell() <= MAX_BYTES, 'oversized executable')
            return
        event = json.loads(line, object_pairs_hook=unique)
        require(self.finished is None, 'output after finish')
        unit = event.get('target', {})
        registered = self.project is not None
        binary = (unit.get('kind') == ['bin'] and unit.get('name') == ('mi' if registered else 'count-words')
                  and unit.get('src_path') == '/source/' + (MI_MAIN if registered else 'src/main.rs'))
        if registered and binary:
            package = 'path+file:///source#marginal-intelligence@0.2.0'
            require(event.get('package_id') == package
                    and event.get('manifest_path') == '/source/Cargo.toml'
                    and unit.get('edition') == '2024'
                    and unit.get('crate_types') == ['bin'], 'wrong binary target')
        if event['reason'] == 'build-finished':
            if self.timing:
                self.timing('cargoFinished')
            require(type(event['success']) is bool, 'invalid finish')
            self.finished = event['success']
        elif binary and event['reason'] == 'compiler-artifact':
            directory = f'/work/target/{TARGET}/' + ('release/' if self.linked else 'debug/')
            require(not self.artifact and unit.get('crate_types') == ['bin'] and event['fresh'] is False,
                    'wrong output')
            if registered:
                profile = event.get('profile')
                require(isinstance(profile, dict) and profile.get('opt_level') == '0'
                        and profile.get('test') is False and profile.get('debug_assertions') is True
                        and event['features'] == [] and mi_output(event, directory), 'wrong output')
            else:
                require(event['features'] == ['resident']
                        and (not self.linked or (event.get('executable') == directory + 'count-words'
                                                 and event['executable'] in event['filenames']))
                        and any(f.startswith(directory) and '..' not in Path(f).parts
                                for f in event['filenames']), 'wrong output')
            self.fresh = event['fresh']
            self.artifact = True
        elif (self.seeded and event['reason'] == 'compiler-artifact'
              and unit.get('kind') == ['lib'] and unit.get('name') == 'wharfie_app'
              and event.get('fresh') is True):
            if registered:
                # The crate target name alone is not a package identity.
                require(event.get('package_id') in (
                    f'git+https://github.com/wharfie/wharfie{suffix}?rev={MI_SDK_REV}#wharfie-app@0.1.0'
                    for suffix in ('', '.git')), 'wrong registered seed dependency')
            self.reused_dependency = True
        elif event['reason'] == 'compiler-message':
            message = event['message']
            if message['level'] != 'error':
                return
            self.failed = True
            # A failure writing metadata, for example, can name the selected
            # target without pointing to any error in the recorded source.
            library = (not registered and unit.get('kind') == ['lib'] and unit.get('name') == 'count_words'
                       and unit.get('src_path') == '/source/src/lib.rs' and 'src/lib.rs' in self.paths)
            if not (binary or library) or self.mapped >= 24:
                return
            for span in message['spans']:
                name = span['file_name'].removeprefix('/source/')
                if span['is_primary'] is True and name in self.paths:
                    code = (message.get('code') or {}).get('code')
                    if registered:
                        require(all(type(span[k]) is int and span[k] > 0
                                    for k in ('line_start', 'column_start'))
                                and (code is None or isinstance(code, str) and len(code) <= 64)
                                and isinstance(message['message'], str), 'invalid compiler diagnostic')
                    self.mapped += 1
                    self.emit({k: self.record[k] for k in ('submission', 'digest', 'attempt')} |
                              {'sourceDigest': self.source_digest, 'path': name,
                               'line': span['line_start'], 'column': span['column_start'], 'code': code,
                               'message': message['message'][:480]})
                    break

    def result(self, status):
        self.exit_code = status
        if self.seeded and status in (0, 101) and not self.reused_dependency:
            return 'worker-error'
        if status == 0 and self.finished is True and self.artifact and not self.failed:
            if self.linked:
                require(self.binary is not None, 'no executable')
                native(self.binary, self.binary.tell())
            return 'success'
        if status == 101 and self.finished is False and self.mapped and not self.artifact:
            return 'compile-error'
        return EXIT_FAILURES.get(status, 'worker-error')


# No caller-supplied shell code. The image contains only the native toolchain
# and the public dependency seed, copied to private writable storage per job.
TOOLCHAIN = '''set -eu
test "$(gcc -dumpfullversion)" = 13.3.0 || exit 78
test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.39" || exit 78
test "$(rustc --version | cut -d' ' -f2)" = 1.100.1 || exit 78
test "$(cargo --version | cut -d' ' -f2)" = 1.100.1 || exit 78
rustc -vV | grep -qx 'host: x86_64-unknown-linux-gnu' || exit 78
'''


def qualify(image, seed=None, *, project=None):
    """Check the operator-selected local image before admitting any requests."""
    require(re.fullmatch('[0-9a-f]{64}', image), 'expected local image digest')
    check = TOOLCHAIN + 'test -r /seed/git && test -r /seed/registry || exit 66'
    if project is not None:
        require(valid_project(project), 'invalid registered project')
        for field, name in (('manifest', 'Cargo.toml'), ('lock', 'Cargo.lock')):
            check += f'\necho "{project[field]}  /source/{name}" | sha256sum -c - || exit 66'
    if seed is not None:
        require(re.fullmatch('[0-9a-f]{64}', seed), 'invalid dependency seed')
        check += '\necho "' + seed + '  /dependencies.tar" | sha256sum -c - || exit 66'
    result = subprocess.run(['docker', 'run', '--rm', '--pull=never', '--network=none',
                             '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                             '--pids-limit=64', '--cpus=1', '--memory=512m', '--log-driver=none',
                             '--user=65534:65534', '--workdir=/', '--entrypoint=/usr/bin/timeout',
                             'sha256:' + image, '-k', '2s', '15s', '/bin/sh', '-c', check],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=30)
    require(result.returncode == 0, EXIT_FAILURES.get(result.returncode, 'worker-error'))
    return image


PREPARE = TOOLCHAIN + '''
mkdir /work/home /work/tmp /work/cargo
cp -R /seed/. /work/cargo/ || exit 66
cargo metadata --frozen --format-version 1 --filter-platform x86_64-unknown-linux-gnu >/dev/null || exit 66
exec "$@"
'''

# No writable host mount. Only the fixed executable can follow Cargo's JSON
# stream, and only after a successful link. Both streams have separate limits.
LINK = PREPARE.replace('exec "$@"', '''"$@" || exit $?
file=/work/target/x86_64-unknown-linux-gnu/release/count-words
test -f "$file" && test ! -L "$file" || exit 1
printf 'wharfie-executable-v1\\n'
exec base64 -w 65536 "$file"''')


def consume(process, evidence, stopping, seconds):
    deadline = time.monotonic() + seconds + 10
    remaining = 4 * MIB
    if evidence.timing:
        remaining += sum(len(marker) + 1 for _, marker, _ in TIMING_BOUNDARIES)
    pending = b''
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while time.monotonic() < deadline:
            if stopping():
                return 'worker-error'
            if not selector.select(0.2):
                continue
            data = os.read(process.stdout.fileno(), 65536)
            if not data:
                require(not pending, 'truncated output')
                return evidence.result(process.wait(timeout=5))
            if not isinstance(evidence.binary, io.BytesIO):
                remaining -= len(data)
            if remaining < 0:
                return 'output-limit'
            *lines, pending = (pending + data).split(b'\n')
            require(len(pending) <= (65536 if isinstance(evidence.binary, io.BytesIO) else 4 * MIB),
                    'oversized output frame')
            for line in lines:
                evidence.observe(line)
    return 'timeout'


def withdraw(ledger, job, receipt, placement):
    """Carry the native client's durable cancellation into an existing admission."""
    if not withdrawal_requested(job / 'cancelled'):
        return None
    check_receipt(job, receipt, placement, regular(job / 'request', 4 * MIB), withdrawn=True)
    row = ledger.inspect(receipt['submission'])
    require(row is not None, 'withdrawn recording')
    require(row['placement'] == placement and row['digest'] == receipt['digest'],
            'conflicting submission')
    return ledger.cancel(row['submission'], row['attempt'])


def submit(ledger, job, receipt, profile, placement):
    withdrawn = withdraw(ledger, job, receipt, placement)
    if withdrawn:
        return withdrawn
    plan, _ = snapshot(job, receipt, profile, placement)
    row = ledger.reserve(receipt, plan['expires'])
    return withdraw(ledger, job, receipt, placement) or row


def reconcile(ledger, key, digest, attempt=None):
    """Read after a lost response. Absence, even after expiry, does not authorize launch."""
    row = ledger.inspect(key)
    if row is None:
        return {'state': 'unknown', 'submission': key, 'digest': digest}
    require(row['digest'] == digest and (attempt is None or row['attempt'] == attempt),
            'conflicting submission or stale attempt')
    return row


@contextmanager
def staged(source, attempt, workspace, unstarted, ready):
    """Yield the private copy, or None after cleanup if launch is no longer allowed."""
    directory = failure = None
    try:
        with tempfile.TemporaryDirectory(dir=workspace, prefix='source-' + attempt + '-') as directory:
            root = Path(directory)
            try:
                for name, blob in source.items():
                    dest = root / name
                    dest.parent.mkdir(exist_ok=True, parents=True)
                    dest.write_bytes(blob)
                    dest.chmod(0o444)
                launch = ready()
            except Exception as error:
                failure = error
                raise
            if launch:
                yield root
                return
    except Exception as error:
        # A failed cleanup replaces the staging error. Any error after the
        # yield belongs to the caller, which may already have reached Docker.
        if directory is None or error is failure:
            unstarted()
        raise
    yield None


def run(ledger, job, receipt, profile, placement, attempt, emit, *, packet=None,
        project=None, workspace=None, created=None, publish=None, launching=None, timing=None):
    """The trusted supervisor alone invokes Docker and confirms teardown by exact ID."""
    require(attempt is not None, 'missing attempt')
    record = reconcile(ledger, receipt['submission'], receipt['digest'], attempt)
    if record['state'] == 'unknown':
        return record
    key = record['submission']
    withdrawn = withdraw(ledger, job, receipt, placement)
    if withdrawn:
        return withdrawn
    policy = REGISTERED if project is not None else DISPATCH
    mark = timing or (lambda label: None)
    mark('snapshot')
    plan, source = snapshot(job, receipt, profile, placement, packet=packet, project=project,
                            policy=policy if packet is not None else LOCAL)
    mark('verified')
    linked = plan['recipe'] == BUILD
    require(not linked or publish is not None, 'build not enabled')
    require(record['placement'] == placement and record['deadline'] == plan['expires'],
            'conflicting admission')
    if record['state'] != 'queued':
        return record
    # Refuse before claiming: this is a proven non-start, not a stranded launch.
    require(os.getuid() != 0, 'use an unprivileged supervisor')

    def stopping():
        withdraw(ledger, job, receipt, placement)
        return ledger.inspect(key)['state'] == 'stopping'

    seconds = profile['max_seconds']
    if project is not None:
        recipe = ['check', '--frozen', '--package', 'marginal-intelligence', '--bin', 'mi',
                  '--profile', 'dev', '--target', TARGET, '--message-format=json', '--jobs', '2']
    else:
        recipe = [*RECIPE, '--target', TARGET, '--jobs', '2']
    prepare = PREPARE
    if linked:
        recipe[0] = 'build'
        recipe[recipe.index('--profile') + 1] = 'release'
        prepare = LINK
    elif 'seed' in plan:
        # This exact immutable image/seed pair passed qualification. Extract
        # into private scratch; never commit outputs back to the seed.
        prepare = PREPARE.replace('exec "$@"', '''tar -xf /dependencies.tar -C /work || exit 66
exec "$@"''')

    if timing:
        for command, marker, _ in TIMING_BOUNDARIES:
            prepare = prepare.replace(command, f'echo {marker}\n{command}')

    def unstarted():
        # Docker was never called and no staged source remains.
        return ledger.settle(key, attempt, 'worker-error', stopped=True, withdrawal=job / 'cancelled',
                             expired=time.time() >= record['deadline'])

    def ready():
        return not stopping() and time.time() < record['deadline']

    mark('claim')
    if not ledger.claim(key, attempt):
        return ledger.inspect(key)
    mark('claimed')
    try:
        cancelled = stopping()
    except Exception:
        unstarted()
        raise
    if cancelled:
        return unstarted()
    mark('stage')
    with staged(source, attempt, workspace, unstarted, ready) as root:
        if root is None:
            return unstarted()
        mark('staged')
        # The disposable source copy is mounted read-only for this uid only.
        labels = ['--label', launching(root)] if launching else []
        command = ['docker', 'create', '--pull=never', '--name', 'wf-' + attempt, *labels,
                   '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                   '--log-driver=none', '--pids-limit=128', '--cpus=2', '--memory=5g',
                   '--memory-swap=5g', '--user', f'{os.getuid()}:{os.getgid()}',
                   '--tmpfs', '/work:rw,exec,nosuid,nodev,size=3g,mode=1777',
                   '--mount', f'type=bind,src={root},dst=/source,readonly',
                   '--workdir=/source', '--env=HOME=/work/home', '--env=TMPDIR=/work/tmp',
                   '--env=CARGO_HOME=/work/cargo', '--env=CARGO_TARGET_DIR=/work/target',
                   '--entrypoint=/usr/bin/timeout', 'sha256:' + profile['image'],
                   '-k', '3s', f'{seconds}s', '/bin/sh', '-c', prepare, 'prepare',
                   'cargo', *recipe]
        mark('create')
        container = subprocess.check_output(command, text=True, timeout=30).strip()
        mark('created')
        require(re.fullmatch('[0-9a-f]{64}', container), 'unknown container')
        outcome = 'worker-error'
        failure = None
        expired = False
        evidence = Evidence(record, plan['manifest'], emit, linked, seeded='seed' in plan,
                            project=project, timing=timing)
        try:
            if created:
                created(container)
            # Creation can outlast the approval. Do not expire a running check.
            cancelled = stopping()
            expired = time.time() >= record['deadline']
            if not expired and not cancelled:
                mark('start')
                with subprocess.Popen(['docker', 'start', '-a', container], stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL) as proc:
                    try:
                        outcome = consume(proc, evidence, stopping, seconds)
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                mark('detached')
        except Exception as error:
            failure = error
            outcome = 'worker-error'
        finally:
            # Disconnect or a timeout is not proof of physical stop. A failed
            # remove leaves the claim held for explicit operator reconciliation.
            mark('remove')
            removed = subprocess.check_output(['docker', 'rm', '-f', container],
                                              timeout=30, text=True).strip()
            require(removed == container, 'unknown physical stop')
            mark('removed')
    # Both exact container removal and disposal of the staged source must succeed.
    mark('cleaned')
    result = ledger.settle(key, attempt, outcome, stopped=True,
                           withdrawal=job / 'cancelled', expired=expired,
                           publish=(lambda db, row: publish(db, row, evidence)) if publish else None)
    mark('settled')
    if failure is not None:
        raise failure
    return result
