"""Install the verified CI download, then operate a private Marginal pairing."""

import base64
from decimal import Decimal, ROUND_CEILING
import hashlib
import io
import os
from pathlib import Path
import re
import subprocess
import tarfile
import time

from dispatch import check_host_policy, decode, encode, job_path, private
from hetzner.worker_export import MAX_BYTES, MAX_JOBS
from host.placement import connection
from host.register import endpoint
from worker import MARGINAL, marginal_project, read_marginal, regular, require, sha, withdrawal_requested


HERE = Path(__file__).resolve().parent
TOOLS = '/opt/wharfie/forge/experiments/builders'
STATE = '/srv/wharfie/forge'
ENV = dict(PATH='/usr/bin:/bin', LANG='C')
MODES = ('cold', 'seeded')
HELPERS = ('paired.sh', 'worker_export.py', 'ingress.py')
FIXTURE_TREE = '902f620d60dd62902ebb02c7c93438ebb8cd9fc5'


def check_fixture(path, revision):
    """Only the two-commit synthetic repository is eligible for a paired lease."""
    def git(*args):
        return subprocess.check_output(['/usr/bin/git', '--no-replace-objects', *args],
                                       cwd=path, env=ENV, text=True).strip()

    require((path / '.git').is_dir() and not (path / '.git').is_symlink()
            and git('rev-parse', 'HEAD') == revision and git('rev-parse', 'HEAD^{tree}') == FIXTURE_TREE
            and git('rev-list', '--count', 'HEAD') == '2' and not git('ls-tree', 'HEAD^')
            and not git('status', '--porcelain', '--ignored'), 'expected clean, standalone synthetic fixture')


def inputs(plan):
    dist = Path(plan['candidate'])
    manifest = regular(dist / 'SHA256SUMS', 8192)
    require(sha(manifest) == plan['sums'], 'check the SHA256SUMS digest in the Actions summary')
    files = dict(line.split('  ')[::-1] for line in manifest.decode().splitlines())

    def verified(name):
        data = regular(dist / name, 2**20)
        require(sha(data) == files[name], 'candidate bytes changed')
        return data

    info = decode(verified('builder-candidate.json'))
    require(info['kind'] == 'wharfie.builder.candidate' and info['registered']['protocol'] == 2
            and info['registered']['recipe'] == MARGINAL and info['registered'].get('admitUntil') is True
            and info['source'] == plan['commit'], 'expected a registered candidate with lease support')
    clients = ('wharfie-builder-aarch64-apple-darwin', 'wharfie-builder-x86_64-unknown-linux-gnu')
    require(any(plan['builder_digest'] == files[name] == info['files'][name]['sha256'] for name in clients),
            'wrong native client')
    pair = read_marginal(Path(plan['repo']))
    require(marginal_project(pair) == plan['project'], 'unapproved Cargo metadata')
    install = regular(HERE / 'install.sh', 16384)
    require(sha(install) == plan['install'], 'installer changed')
    kit = verified('wharfie-builder-host.tar.gz')
    if plan.get('paired'):
        helpers = {name: regular(HERE / name, 16384) for name in HELPERS}
        require(plan['helpers'] == {k: sha(v) for k, v in helpers.items()}, 'paired installer changed')
        # Older admitUntil kits may not contain worker timing support.
        try:
            with tarfile.open(fileobj=io.BytesIO(kit), mode='r:gz') as archive:
                require(any(m.isfile() and m.name == 'wharfie-builder-host/experiments/builders/host/timing.py'
                            for m in archive), 'need the matched timing kit')
        except tarfile.TarError:
            raise ValueError('invalid host kit') from None
        require(info['hostChecksumsSha256'] == plan['kitDigest'], 'changed paired host kit')
        for path in (plan['repo'], plan['seededRepo']):
            check_fixture(Path(path), plan['revision'])
        pair.update(helpers)
    return {**pair, 'kit.tar.gz': kit,
            'kit.digest': info['hostChecksumsSha256'].encode(), 'install.sh': install}


def pin(state, blob):
    key = 'ssh-ed25519 ' + blob
    digest = hashlib.sha256(base64.b64decode(blob, validate=True)).digest()
    fingerprint = 'SHA256:' + base64.b64encode(digest).decode().rstrip('=')
    endpoint(state['address'], 22, 'builder', key, fingerprint)
    return dict(key=key, fingerprint=fingerprint)


def registered_rate(price):
    # Registered rate is USD micros, not a conversion from another billing currency.
    rate = (Decimal(price['hourly']) * 1000000 / 3600).to_integral_value(rounding=ROUND_CEILING)
    return int(rate) if price['currency'] == 'USD' else 0


def payload(state):
    plan = state['plan']
    files = inputs(plan)
    require(type(state['deadline']) is int and state['deadline'] > 0, 'invalid lease deadline')
    if plan.get('paired'):
        keys = plan['controllers']
        require(set(keys) == set(MODES) and len({plan['admin'], *keys.values()}) == 3
                and all(re.fullmatch(r'ssh-ed25519 [A-Za-z0-9+/]{68}', k) for k in keys.values()),
                'need separate restricted keys')
        files.update({mode + '.pub': keys[mode].encode() for mode in MODES})
    else:
        files['controller.pub'] = plan['controller'].encode()
    files.update({'name': plan['name'].encode(),
                  'deadline': str(state['deadline']).encode(),
                  'address': state['address'].encode(), 'fingerprint': state['pin']['fingerprint'].encode(),
                  'rate': str(registered_rate(plan['quote'])).encode()})
    files['inputs.sha256'] = ''.join(f'{sha(data)}  {name}\n' for name, data in files.items()).encode()
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as archive:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
    return buffer.getvalue()


class Host:
    def __init__(self, directory, state, mode=None):
        self.lease, self.admin, self.mode, self.root = state, directory / 'admin', mode, STATE
        self.directory, self.state, self.plan = directory, state, state['plan']
        if mode is not None:
            require(mode in MODES and self.plan.get('paired') is True, 'unexpected service mode')
            # Keep the journaled remote pin usable for emergency drain even
            # when the corresponding local controller directory is missing.
            self.directory = directory / mode
            self.state = state['modes'][mode]
            # Names are scoped to a fresh native HOME. The dispatcher requires
            # these exact placement labels for the synthetic experiment.
            self.plan = dict(self.plan, name=mode)
            if mode == 'seeded':
                self.plan['repo'] = self.plan['seededRepo']
            self.root += '-' + mode
        self.repo = Path(self.plan['repo'])
        self.paired = self.directory / 'paired'
        self.store = self.directory / 'dispatch'

    def ssh(self, command, data=b'', timeout=45):
        with connection(self.lease['address'], 'root', self.admin, self.lease['pin']['key']) as (_, ssh):
            # Neither SSH diagnostics nor Python's exception text (which
            # includes the entire argv) belong in down/watch output.
            try:
                return subprocess.check_output([*ssh, command], input=data, env=ENV, timeout=timeout,
                                               stderr=subprocess.DEVNULL)
            except subprocess.TimeoutExpired:
                raise ValueError('operator SSH timed out') from None
            except subprocess.CalledProcessError as error:
                raise ValueError(f'operator SSH failed (exit {error.returncode})') from None

    def install(self):
        # Never repeat a partial bootstrap. systemd owns it across SSH disconnects.
        self.ssh('set -eu; umask 077; mkdir /root/wharfie-pilot; cd /root/wharfie-pilot; '
                 'tar -xf -; systemd-run --unit=wharfie-install --property=RuntimeMaxSec=2700 '
                 '/bin/bash /root/wharfie-pilot/install.sh', payload(self.state), timeout=90)

    def client(self, *args):
        binary = self.checked('builder')
        return decode(subprocess.check_output([binary, 'host', *args, '--json'], env=dict(ENV, HOME=str(self.paired)),
                                              cwd=self.paired, timeout=60))

    def checked(self, name):
        path = Path(self.plan[name])
        require(sha(regular(path, 64 * 1024 * 1024)) == self.plan[name + '_digest'],
                'installed binary changed')
        return path

    def registration(self):
        result = decode(self.ssh('cat /root/wharfie-pilot/profile.json'))
        self.validate_registration(result)
        self.paired.mkdir(mode=0o700, exist_ok=True)
        self.store.mkdir(mode=0o700, exist_ok=True)
        return result

    def validate_registration(self, result):
        name = self.plan['name']
        expected = dict(schemaVersion=2, host=self.lease['address'], port=22, user='builder',
                        public_key=self.lease['pin']['key'])
        config = {k: v for k, v in result.items() if k not in expected}
        check_host_policy(config)
        require(result == {**config, **expected} and type(result['schemaVersion']) is int
                and type(result['port']) is int and config['placement'] == 'host-' + name
                and config['project'] == self.plan['project'] and config['slots'] == 2
                and config['profile']['max_seconds'] == 180 and config['profile']['max_bytes'] == 1048576
                and config['profile']['micros_per_second'] == registered_rate(self.plan['quote'])
                and config['profile']['destination'] == self.lease['pin']['fingerprint']
                and ('seed' in config) == (self.mode != 'cold'), 'unexpected host registration')
        if self.mode:
            qualified = dict(image=config['profile']['image'], project=config['project'])
            if self.mode == 'seeded':
                qualified.update(seed=config['seed'])
            require(qualified == self.lease['qualifications'][self.mode], 'unqualified registration')

    def import_profile(self):
        name = self.plan['name']
        profile = self.directory / 'profile.json'
        self.client('import', name, '--profile', profile, '--identity', self.directory / 'controller')

    def pair(self):
        self.import_profile()
        return self.probe()

    def registration_digest(self):
        private(self.directory)
        private(self.paired)
        root = private(private(self.paired / '.wharfie-builder') / 'ssh-v1')
        raw = regular(root / (self.state['registration']['placement'] + '.json'), 16384)
        require(decode(raw) == dict(config=self.state['registration'], identity=str(self.directory / 'controller'))
                and self.state.get('registrationDigest', sha(raw)) == sha(raw), 'changed native registration')
        return sha(raw)

    def describe(self):
        name = self.plan['name']
        result = self.state['registration']
        description = self.client('describe', name)
        require(description['host'] == result, 'wrong imported profile')
        if self.mode:
            require(description['registrationDigest'] == self.registration_digest(),
                    'changed native registration')
        return description

    def probe(self):
        description = self.describe()
        if self.mode:
            self.check_ledger()
        greeting = self.client('probe', self.plan['name'])
        require(greeting['capabilities']['state'] == 'accepting'
                and greeting['sourceTransferred'] is False, 'host not ready')
        return description

    def mi(self, action, *args):
        if self.mode:
            private(self.store)
        env = dict(ENV, HOME=str(self.directory), MI_HOME=str(self.store),
                   TMPDIR=os.environ.get('TMPDIR', '/tmp'))
        if self.mode:
            env['TMPDIR'] = str(private(self.directory / 'tmp'))
        return decode(subprocess.check_output([self.checked('mi'), 'builder', action, *args],
                                              cwd=self.repo, env=env, timeout=330))

    def grant(self, action, *args):
        return self.mi(action, self.checked('builder'), self.paired, self.plan['name'], *args)

    def native_records(self):
        # The private pairing is exclusive to the owner during proof. Unlike
        # `ssh list`, the original records include already settled submissions.
        root = private(self.paired / '.wharfie-builder' / 'ssh-v1')
        records = {}
        for path in root.iterdir():
            require(not path.name.startswith('stage-'), 'inspect unfinished native staging before retiring')
            if path.name.startswith('job-'):
                record = decode(regular(private(path) / 'record', 16384))
                key = record['submission']
                require(path == job_path(root, key)
                        and record['registration']['identity'] == str(self.directory / 'controller')
                        and record['registration']['config'] == self.state['registration'],
                        'wrong pilot job registration')
                records[key] = record
        return records

    def inspect(self, record):
        key = record['submission']
        row = decode(subprocess.check_output(
            [self.checked('builder'), 'ssh', 'inspect', '--submission', key, '--json'],
            env=dict(ENV, HOME=str(self.paired)), cwd=self.paired, timeout=135))
        require(row['submission'] == key and row['placement'] == 'host-' + self.plan['name']
                and row['action'] == 'inspect' and row['event'] == 'result' and row['exitCode'] == 0
                and row['digest'] == record['digest'] and row['planDigest'] == record['plan_digest']
                and row['releases'] == 1 and row['diagnostics'] == [],
                'missing native settlement or fence')
        return row

    def confirm_fence(self, submission):
        """Only recover a failed first baseline with affirmative proof of non-admission."""
        status = self.mi('status')
        require(status['enabled'] is False and status['unresolved'] == []
                and status['grant']['state'] == 'failed' and status['grant']['host'] == self.plan['name'],
                'need a failed, settled baseline in the private pilot store')
        records = self.native_records()
        require(records.keys() == {submission}, 'fence must identify the only native baseline')
        row = self.inspect(records[submission])
        require(row['state'] == 'cancelled' and row['deadline'] == 0
                and row['outcome'] is None and row['certified'] is False and 'check' not in row
                and self.activity() == dict(count=1, busy=0), 'expected a single pre-admission fence')
        return row

    def winning_check(self, previous, result):
        records = self.native_records()
        new = records.keys() - previous
        require(previous <= records.keys() and len(new) == 1, 'expected one new pilot submission')
        key, = new
        require(result.get('submission', key) == key, 'wrong pilot submission')
        row = self.inspect(records[key])
        # The pinned native client validates the full receipt and its lifetime.
        require(row['state'] == 'complete' and row['outcome'] == 'success' and row['certified'] is True
                and row['check']['kind'] == 'wharfie.builder.check.v2'
                and row['check']['attempt'] == result['attempt']
                and row['check']['project'] == self.plan['project'], 'missing live pilot receipt')
        return row['check']

    def prove(self, consent):
        started = time.monotonic()
        previous = {self.state['fence']['submission']} if 'fence' in self.state else set()
        require(self.native_records().keys() == previous and time.time() < self.lease['deadline'],
                'expected an unused pilot pairing inside the lease window')
        baseline = self.grant('enable', consent)
        require(baseline['enabled'] is True and baseline['state'] == 'passed'
                and baseline['settled'] is True and baseline['stale'] is False
                and baseline.get('revision', self.plan['revision']) == self.plan['revision'],
                'baseline refused; inspect status before another send')
        elapsed = time.monotonic() - started
        first = self.winning_check(previous, baseline)
        preview = self.grant('preview')
        require(preview['digest'] == consent and preview['baseline'] == self.plan['revision']
                and time.time() < self.lease['deadline'],
                'selection changed or lease expired after baseline' if self.mode
                else 'selection changed or lease expired before the combined check')
        if self.mode:
            # trial-pair checks for exactly one approved baseline in the store.
            receipt = baseline['receipt']
            require(baseline['recovered'] is False and baseline['diagnostics'] == []
                    and receipt['grantDigest'] == consent
                    and receipt['registrationDigest'] == self.state['registrationDigest']
                    and receipt['revision'] == self.plan['revision']
                    and receipt['submission'] == first['submission'] and receipt['attempt'] == first['attempt']
                    and receipt['requestDigest'] == first['digest'] and receipt['sourceDigest'] == first['source'],
                    'wrong baseline receipt')
            return dict(baseline=baseline, checks=[first], grant=consent, baselineSeconds=round(elapsed, 3))
        combined = time.monotonic()
        result = self.mi('check')
        require(result['state'] == 'passed' and result['settled'] is True and result['stale'] is False
                and result['revision'] == self.plan['revision'], 'combined commit not certified')
        finished = time.monotonic()
        second = self.winning_check(previous | {first['submission']}, result)
        require(second['source'] == first['source'] and second['attempt'] != first['attempt'],
                'expected independent checks of the same snapshot')
        return dict(baseline=baseline, combined=result, checks=[first, second], grant=consent,
                    baselineSeconds=round(elapsed, 3),
                    combinedSeconds=round(finished - combined, 3), totalSeconds=round(time.monotonic() - started, 3))

    def operator(self, script):
        data = self.ssh(f'cd {TOOLS} && runuser -u builder -- /usr/bin/python3 -E -s -B -', script.encode())
        require(not self.mode or len(data) <= MAX_BYTES, 'oversized operator response')
        return decode(data)

    def activity(self):
        return self.operator(f'''
import json, sqlite3
db = sqlite3.connect("file:{self.root}/jobs.sqlite?mode=ro", uri=True)
count, busy = db.execute("SELECT count(*),count(*) FILTER (WHERE releases=0) FROM jobs").fetchone()
print(json.dumps(dict(count=count, busy=busy)))
''')

    def stop_sends(self):
        if self.mode:
            private(self.directory)
            private(self.store)
        status = self.mi('status')
        grant = status.get('grant')
        if grant is not None:
            require(isinstance(grant, dict) and grant['host'] == self.plan['name'],
                    'different grant in pilot store')
            if grant['state'] in ('active', 'pending') or status['enabled'] is True:
                status = self.mi('disable')
                if self.mode:
                    status = self.mi('status')
        require(status['enabled'] is False and status['unresolved'] == [], 'controller still busy')
        if self.mode:
            grant = status.get('grant')
            require(grant is None or (grant['host'] == self.plan['name']
                    and grant['state'] not in ('active', 'pending')), 'unconfirmed grant closure')
        pending = self.check_pending()
        if self.mode and self.state.get('proof') == 'passed':
            require('registrationDigest' in self.state, 'missing native registration pin')
            require(grant is not None and grant['state'] == 'disabled'
                    and grant['approvalDigest'] == self.state['grant']
                    and grant['registrationDigest'] == self.state['registrationDigest']
                    and status['capacity'] == dict(limit=2, held=0, queued=0, available=2),
                    'unconfirmed original grant retirement')
        return status, pending

    def check_pending(self):
        if self.mode:
            private(self.paired)
            if withdrawal_requested(self.paired / '.wharfie-builder'):
                private(self.paired / '.wharfie-builder')
        pending = decode(subprocess.check_output(
            [self.checked('builder'), 'ssh', 'list', '--json'],
            env=dict(ENV, HOME=str(self.paired)), cwd=self.paired, timeout=60))
        if pending['jobs'] != []:
            # A failed or disabled grant can still have a published native
            # recording. Do not infer a non-send from dispatcher status.
            key = pending['jobs'][0]['submission']
            job_path(self.paired, key)  # validate the opaque ID before displaying it
            raise ValueError('resolve pending native sends in the paired HOME before retiring: '
                             f'wharfie-builder ssh inspect --submission {key}')
        return pending

    def ledger_script(self):
        config = {k: v for k, v in self.state['registration'].items()
                  if k not in ('schemaVersion', 'host', 'port', 'user', 'public_key')}
        cutoff = int(self.lease['deadline']) if self.plan.get('admitUntil') is True else None
        pin = self.state.get('ledgerDigest')
        require(pin is None or re.fullmatch('[a-f0-9]{64}', pin), 'invalid ledger pin')
        return f'''
from pathlib import Path
from dispatch import encode
from supervisor import Supervisor
from host.register import drained
from worker import require, sha
root = Path("{self.root}")
if {bool(pin)}:
    import sys
    sys.path.insert(0, '/opt/wharfie')
    from worker_export import ledger_digest
    require(ledger_digest(root) == "{pin}", "replaced pilot ledger")
service = Supervisor(root)
require(sha(encode(service.config)) == "{sha(encode(config))}" and getattr(service, 'admit_until', None) == {cutoff},
        "wrong pilot service")
'''

    def check_ledger(self):
        digest = self.operator(self.ledger_script() + '''
import sys
sys.path.insert(0, '/opt/wharfie')
from worker_export import ledger_digest
print(encode(ledger_digest(root)).decode())
''')
        require(re.fullmatch('[0-9a-f]{64}', digest)
                and self.state.get('ledgerDigest', digest) == digest
                and all(digest != arm.get('ledgerDigest') for mode, arm in self.lease['modes'].items()
                        if mode != self.mode), 'wrong service ledger')
        self.state['ledgerDigest'] = digest

    def retire(self):
        # Pre-cutoff pilots saved the original exported profile separately.
        # Recover it only for shutdown, never to enable new work.
        if 'registration' not in self.state:
            require('admitUntil' not in self.plan and self.state['phase'] in ('draining', 'archiving'),
                    'missing journaled registration')
            saved = decode(regular(self.directory / 'profile.json', 8192))
            self.validate_registration(saved)
            self.state['registration'] = saved
        # Even if one side is unreachable, close admissions on the other.
        # Neither failure allows the caller to progress to deletion.
        controller_error = None
        try:
            self.closed_controller = self.stop_sends()
        except ValueError as error:
            controller_error = error
            raise
        finally:
            try:
                revoke = 'True' if self.mode and self.lease.get('revoke') is True else ''
                result = self.operator(self.ledger_script() + f'''
service.ledger.retire({revoke})
print(encode(drained(root)).decode())
''')
            except (OSError, ValueError, subprocess.SubprocessError):
                # A still-claimed job also fails drained(). Keep its original
                # recovery ID in the message printed by down and watch.
                if controller_error is not None:
                    raise ValueError(f'{controller_error}; worker drain unconfirmed') from None
                raise
        return result

    def archive(self):
        # Store just the terminal job ledger. No diagnostics, source or container state.
        query = 'SELECT * FROM jobs ORDER BY submission'
        if self.mode:
            query = ('SELECT submission,digest,placement,attempt,deadline,state,outcome,releases '
                     f'FROM jobs ORDER BY submission LIMIT {MAX_JOBS + 1}')
        rows = self.operator(self.ledger_script() + f'''
import time
until = drained(root)['last_receipt_expiry']
require(until is None or time.time() >= until, "worker still retaining receipts")
require(not service.db.execute("""SELECT 1 FROM jobs WHERE state='complete'
        AND outcome IN ('success','compile-error') AND deadline > ? LIMIT 1""",
        (time.time() - 86400,)).fetchone(), "check retention has not elapsed")
print(encode([dict(row) for row in service.db.execute("{query}")]).decode())
''')
        self.settlements(rows)
        return rows

    def settlements(self, rows):
        require(isinstance(rows, list) and len(rows) >= self.state.get('count', 0)
                and all(r['releases'] == 1 and r['placement'] == 'host-' + self.plan['name']
                        and r['state'] in ('complete', 'cancelled', 'expired', 'busy') for r in rows),
                'missing jobs or unsettled ledger')
        archived = {row['submission']: row for row in rows}
        records = self.native_records()
        require(len(archived) == len(rows) and archived.keys() == records.keys(),
                'missing native settlement or worker job in pilot archive')
        root = self.paired / '.wharfie-builder' / 'ssh-v1'
        for key, record in records.items():
            job = job_path(root, key)
            # Earlier clients could publish settled and crash with source
            # still present. Their empty list is insufficient for deletion.
            require(not withdrawal_requested(job / 'blobs'),
                    f'inspect retained native blobs before retiring: wharfie-builder ssh inspect --submission {key}')
            settled = decode(regular(job / 'settled', 4096))
            require(type(settled['deadline']) is int and archived[key]['digest'] == record['digest']
                    and settled == {k: archived[key][k] for k in
                                    ('attempt', 'digest', 'submission', 'state', 'outcome', 'deadline')},
                    'missing or conflicting native settlement in worker archive')
            if self.mode:
                require(regular(job / 'attempt', 32) == settled['attempt'].encode()
                        and regular(job / 'deadline', 20) == encode(settled['deadline']),
                        'conflicting native attempt or deadline')
        return records
