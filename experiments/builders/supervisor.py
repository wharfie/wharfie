"""Single-principal builder service. SSH only exchanges messages, never owns a worker."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import time
import uuid

from dispatch import (BUILD, MAX_PACKET, capabilities, check_host_policy, check_kind, decode,
                      encode, identity, job_path, private, unpack)
from host.placement import PROBE
from host.timing import Timeline
from worker import Ledger, qualify, reconcile, regular, require, run, sha


LAUNCH_LABEL = 'sh.wharfie.builder.launch'
INSPECT_WAIT = 4.0


class Supervisor:
    def __init__(self, root, *, initialize=False, admit_until=None):
        self.root = private(root)
        config = self.config = decode(regular(root / 'config.json', 8192))
        check_host_policy(config)
        self.project = config.get('project')
        self.profile = config['profile']
        self.placement = config['placement']
        path = root / 'jobs.sqlite'
        if initialize:
            path.touch(mode=0o600, exist_ok=False)
        else:
            require(not path.is_symlink() and path.is_file() and path.stat().st_size > 0,
                    'missing service ledger')
        self.ledger = Ledger(path, config['slots'])
        self.db = self.ledger.db
        # Per connection: every process that discards source or output must erase it.
        self.db.execute('PRAGMA secure_delete=ON')
        if initialize:
            self.admit_until = admit_until
            self.initialize()
        else:
            stored = self.db.execute('SELECT * FROM service').fetchone()
            if not stored or stored['config'] != encode(config):
                self.db.close()
                raise ValueError('wrong service policy')
            # Older ledgers have no lease. The cutoff belongs to the original
            # service, never to the client's request or portable profile.
            self.admit_until = dict(stored).get('admit_until')
        # Also install on existing ledgers. Retire and erase in the same transaction.
        self.db.execute('''CREATE TRIGGER IF NOT EXISTS revoke_payloads AFTER UPDATE OF state ON policy
                           WHEN NEW.state='revoked' BEGIN
                           UPDATE payloads SET artifact=NULL, receipt=NULL, expires=NULL;
                           END''')

    def initialize(self):
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS service (
              id INTEGER PRIMARY KEY CHECK(id=1), config BLOB NOT NULL, heartbeat REAL NOT NULL,
              engine TEXT, admit_until INTEGER);
            CREATE TABLE IF NOT EXISTS payloads (
              attempt TEXT PRIMARY KEY, packet BLOB, container TEXT, artifact BLOB,
              receipt BLOB, expires INTEGER, engine TEXT);
            CREATE TABLE IF NOT EXISTS diagnostics (attempt TEXT, event BLOB);
            CREATE TRIGGER IF NOT EXISTS discard AFTER UPDATE OF releases ON jobs
              WHEN NEW.releases=1 BEGIN
              UPDATE payloads SET packet=NULL WHERE attempt=NEW.attempt;
            END;
        ''')
        with self.ledger.write():
            self.db.execute('INSERT INTO service VALUES(1,?,0,NULL,?)',
                            (encode(self.config), self.admit_until))

    def status(self):
        state, last = self.db.execute('SELECT state,heartbeat FROM policy,service').fetchone()
        if state == 'accepting':
            now = time.time()
            if self.admit_until is not None and now >= self.admit_until:
                state = 'draining'
            elif not 0 <= now - last <= 15:
                state = 'offline'
        return capabilities(self.config, state)

    def unpack(self, payload):
        job, packet, receipt, plan = unpack(self.root, payload, self.profile, self.placement,
                                            project=self.project)
        if self.project is not None:
            require(plan.get('seed') == self.config.get('seed'), 'wrong dependency seed')
        return job, packet, receipt, plan

    def admit(self, payload):
        trace = Timeline(self.root, self.project is not None)
        trace('admit')
        _, _, receipt, plan = self.unpack(payload)
        trace('validated')

        def validate():
            # Called inside reserve's write transaction, after the replay
            # lookup. A pre-deadline greeting is not an admission permit.
            cap = self.status()
            require(cap['state'] == 'accepting' and plan['recipe'] in cap['recipes'],
                    'inactive placement or recipe')
            require('seed' not in plan or cap['seed'] == plan['seed'], 'wrong dependency seed')
            if self.project is not None:
                # Receipt retention is based on this untrusted timestamp.
                # Allow one heartbeat of skew on the native ten-minute plan.
                require(plan['expires'] <= time.time() + 615, 'excessive admission deadline')

        def persist(db, row):
            db.execute('INSERT INTO payloads(attempt,packet) VALUES(?,?)', (row['attempt'], payload))
            trace('reserved')

        row = self.ledger.reserve(receipt, plan['expires'], persist, validate=validate,
                                  fence_busy=self.project is not None)
        if 'reserved' in trace.points:
            trace('admitted')
            trace.save('admit', row, plan)
        return row

    def inspect(self, key, digest, cancel=False):
        job_path(self.root, key)
        require(re.fullmatch('[0-9a-f]{64}', digest), 'invalid digest')
        with self.db:
            self.db.execute('BEGIN IMMEDIATE' if cancel else 'BEGIN')
            row = reconcile(self.ledger, key, digest)
            if cancel and row['state'] == 'unknown':
                # A concurrent SSH upload may still be in flight. Fence it even
                # if no bytes have arrived; never turn absence into a retry.
                self.db.execute("""INSERT INTO jobs VALUES(?,?,?,?,0,'cancelled',NULL,1)""",
                                (key, digest, self.placement, uuid.uuid4().hex))
                row = self.ledger.inspect(key)
            if row['state'] == 'unknown':
                return row
            attempt = row['attempt']
            if cancel:
                row = self.ledger.cancel_locked(key, attempt)
            row['diagnostics'] = [decode(r[0]) for r in self.db.execute(
                'SELECT event FROM diagnostics WHERE attempt=? ORDER BY rowid', (attempt,))]
            if (row['state'] == 'complete' and row['outcome'] in ('success', 'compile-error')
                    and self.status()['state'] != 'revoked'):
                found = self.db.execute('SELECT receipt FROM payloads WHERE attempt=? AND expires>?',
                                        (attempt, time.time())).fetchone()
                if found:
                    receipt = decode(found[0])
                    if (receipt['kind'] == check_kind(self.project)
                            and receipt.get('project') == self.project):
                        row['check'] = receipt
                    elif (self.project is None and row['outcome'] == 'success'
                          and receipt['kind'] == 'wharfie.builder.executable.v1'):
                        row['artifact'] = receipt
            return row

    def wait_inspect(self, key, digest):
        """One bounded v2 exchange. Every read snapshot ends before sleep."""
        end = time.monotonic() + INSPECT_WAIT
        while True:
            row = self.inspect(key, digest)
            left = end - time.monotonic()
            if (left <= 0 or row['state'] not in ('queued', 'claimed')
                    or row['diagnostics']):
                return row
            time.sleep(min(.05, left))

    def engine(self):
        return subprocess.check_output(['docker', 'info', '--format', '{{.ID}}'],
                                       text=True, timeout=30).strip()

    def launch_label(self, engine, attempt, digest, source):
        return sha(encode([engine, self.placement, attempt, digest, str(source)]))

    def execute(self, attempt):
        trace = Timeline(self.root, self.project is not None)
        trace('dispatch')
        row = self.db.execute('SELECT packet FROM payloads WHERE attempt=?', (attempt,)).fetchone()
        if not row or not row[0]:
            return
        job, packet, receipt, plan = self.unpack(row[0])

        def launching(source):
            # Commit the daemon's original engine before Docker can create a
            # container. A restart must never adopt work on a replacement engine.
            engine = self.db.execute('SELECT engine FROM service').fetchone()[0]
            require(engine, 'missing Docker engine identity')
            self.db.execute('UPDATE payloads SET engine=? WHERE attempt=?', (engine, attempt))
            return LAUNCH_LABEL + '=' + self.launch_label(engine, attempt, receipt['digest'], source)

        def created(container):
            # Don't attribute a new container to a stale engine from daemon startup.
            engine = self.engine()
            require(engine and engine == self.db.execute('SELECT engine FROM service').fetchone()[0],
                    'wrong Docker engine')
            self.db.execute('UPDATE payloads SET container=?,engine=? WHERE attempt=?',
                            (container, engine, attempt))

        def emit(event):
            trace('diagnostic')
            self.db.execute('INSERT INTO diagnostics VALUES(?,?)', (attempt, encode(event)))

        def publish(db, winner, evidence):
            result = identity(plan, winner['submission'], attempt)
            if plan['recipe'] != BUILD:
                # Publish the actual Cargo observations with the winning settlement.
                # A later inspect must not infer freshness from a success label.
                result.update(kind=check_kind(self.project), digest=winner['digest'],
                              exit_code=evidence.exit_code, fresh=evidence.fresh,
                              seed=plan.get('seed'), reused_dependency=evidence.reused_dependency)
                db.execute('UPDATE payloads SET receipt=?,expires=? WHERE attempt=?',
                           (encode(result), winner['deadline'] + 86400, attempt))
                return
            if winner['outcome'] != 'success':
                return
            data = evidence.binary.getvalue()
            expires = int(time.time()) + 900
            result.update(kind='wharfie.builder.executable.v1', sha256=sha(data),
                          expires=expires, size=len(data))
            db.execute('UPDATE payloads SET artifact=?,receipt=?,expires=? WHERE attempt=?',
                       (data, encode(result), expires, attempt))

        try:
            return run(self.ledger, job, receipt, self.profile, self.placement, attempt, emit,
                       packet=packet, project=self.project, workspace=self.root,
                       launching=launching, created=created, publish=publish,
                       timing=trace if trace.directory else None)
        finally:
            if 'claimed' in trace.points:
                trace.save('execute', dict(receipt, attempt=attempt), plan)

    def held(self):
        return [dict(row) for row in self.db.execute('''
            SELECT submission,attempt,digest,state,container,engine
            FROM jobs JOIN payloads USING(attempt) WHERE state IN ('claimed','stopping')''')]

    def recover_created(self, row):
        # Only a matching, never-started container can supply a lost create
        # reply. A name alone (or its absence) proves nothing. Persist the
        # full ID before removal so another crash uses normal ID recovery.
        attempt, engine = row['attempt'], row['engine']
        name = 'wf-' + attempt
        info, = decode(subprocess.check_output(['docker', 'container', 'inspect', name], timeout=30))
        container = info['Id']
        mount, = [m for m in info['Mounts'] if m['Destination'] == '/source']
        source = Path(mount['Source'])
        require(re.fullmatch('[0-9a-f]{64}', container) and info['Name'] == '/' + name
                and info['Image'] == 'sha256:' + self.profile['image']
                and info['State']['Status'] == 'created' and info['State']['Running'] is False
                and mount['Type'] == 'bind' and mount['RW'] is False and source.parent == self.root
                and source.name.startswith('source-' + attempt + '-')
                and info['Config']['Labels'][LAUNCH_LABEL] == self.launch_label(
                    engine, attempt, row['digest'], source)
                and self.engine() == engine, 'unverified container creation')
        self.db.execute('UPDATE payloads SET container=? WHERE attempt=?', (container, attempt))
        return container

    def remove(self, container, origin):
        try:
            removed = subprocess.check_output(['docker', 'rm', '-f', container],
                                              text=True, timeout=30).strip()
        except subprocess.CalledProcessError:
            removed = ''
        if removed != container:
            # A crash can lose the reply to a removal that worked. IDs are never
            # reused, so absence of this exact ID on its own engine proves the stop.
            require(subprocess.check_output(
                ['docker', 'ps', '-aq', '--no-trunc', '--filter', 'id=' + container],
                text=True, timeout=30).strip() == '' and self.engine() == origin,
                'unconfirmed removal')

    def recover(self, engine):
        # Exclusive daemon lock acquired; no old supervisor may still start a container.
        for row in self.held():
            key, attempt, origin = row['submission'], row['attempt'], row['engine']
            try:
                require(origin and origin == engine, 'wrong Docker engine')
                container = row['container'] or self.recover_created(row)
                self.remove(container, origin)
                # glob can report an empty result on a failed directory scan.
                for path in self.root.iterdir():
                    if path.name.startswith('source-' + attempt + '-'):
                        shutil.rmtree(path)
                self.ledger.settle(key, attempt, 'worker-error', stopped=True)
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                print('unresolved attempt', attempt, file=sys.stderr)

    def tick(self):
        now = time.time()
        with self.ledger.write():
            self.db.execute('UPDATE service SET heartbeat=?', (now,))
            self.db.execute("""UPDATE jobs SET state='expired',releases=1
                               WHERE state='queued' AND deadline<=?""", (now,))
            self.db.execute('DELETE FROM payloads WHERE packet IS NULL AND (expires IS NULL OR expires<=?)',
                            (now,))
            self.db.execute('''DELETE FROM diagnostics WHERE attempt IN
                (SELECT attempt FROM jobs WHERE releases=1 AND deadline<?)''', (now - 86400,))
            return [r[0] for r in self.db.execute("SELECT attempt FROM jobs WHERE state='queued'")]

    def serve(self):
        require(platform.system() == 'Linux' and platform.machine() == 'x86_64'
                and os.getuid() != 0, 'need unprivileged Linux x64')
        with (self.root / 'daemon.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.serve_locked()

    def serve_locked(self):
        self.db.execute('UPDATE service SET heartbeat=0')
        engine = self.engine()
        require(engine, 'missing Docker engine identity')
        self.recover(engine)
        qualify(self.profile['image'], self.config.get('seed'), project=self.project)
        self.db.execute('UPDATE service SET engine=?', (engine,))
        active = {}

        def launch(attempt):
            child = Supervisor(self.root)
            try:
                return child.execute(attempt)
            finally:
                child.db.close()

        with ThreadPoolExecutor(self.config['slots']) as pool:
            while True:
                for attempt, task in list(active.items()):
                    if task.done():
                        if task.exception():
                            print('worker error; inspect attempt', attempt, file=sys.stderr)
                        del active[attempt]
                for attempt in self.tick():
                    if attempt not in active:
                        active[attempt] = pool.submit(launch, attempt)
                time.sleep(0.25)

    def exchange(self, reader, writer):
        writer.write(encode(self.status()) + b'\n')
        writer.flush()
        if os.environ.get('SSH_ORIGINAL_COMMAND') == PROBE:
            return  # The forced command serves the source-free probe with no request body.
        line = reader.readline(MAX_PACKET + 2)
        require(line.endswith(b'\n') and len(line) <= MAX_PACKET + 1, 'incomplete request')
        command = decode(line)
        op = command.get('op')
        if op is None:
            result = self.admit(line[:-1])
        else:
            require(op in ('inspect', 'cancel', 'download'), 'unsupported action')
            if self.project is not None:
                require(op != 'download' and set(command) - {'attempt'} == {'op', 'submission', 'digest'}
                        and command.get('attempt') is None, 'invalid check control')
            if op == 'inspect' and self.project is not None:
                result = self.wait_inspect(command['submission'], command['digest'])
            else:
                result = self.inspect(command['submission'], command['digest'], op == 'cancel')
            if op == 'download':
                require('artifact' in result and result['attempt'] == command['attempt'],
                        'artifact unavailable')
                # Revocation may have committed after inspect released its lock.
                data = self.db.execute(
                    """SELECT artifact FROM payloads,policy
                       WHERE attempt=? AND expires>? AND policy.state!='revoked'""",
                    (result['attempt'], time.time())).fetchone()
                require(data and data[0] is not None, 'artifact unavailable')
                writer.write(data[0])
                writer.flush()
                return
        writer.write(encode(result) + b'\n')
        writer.flush()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('operation', choices=('init', 'serve', 'exchange', 'status', 'held', 'drain', 'revoke'))
    args = parser.parse_args()
    os.umask(0o077)
    service = Supervisor(args.root.resolve(strict=True), initialize=args.operation == 'init')
    if args.operation == 'serve':
        service.serve()
    elif args.operation == 'held':
        print(encode(service.held()).decode())
    elif args.operation == 'exchange':
        signal.alarm(120)
        try:
            service.exchange(sys.stdin.buffer, sys.stdout.buffer)
        except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
            # Do not echo an untrusted request, filesystem path or traceback.
            sys.exit('builder request refused; inspect by submission ID')
    else:
        if args.operation in ('drain', 'revoke'):
            service.ledger.retire(args.operation == 'revoke')
        print(encode(service.status()).decode())
