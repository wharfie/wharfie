"""Private dispatch ledger for the CodeBuild feasibility experiment."""

import hashlib
import json
import re
import sqlite3
import time


def unique(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('ambiguous request')
    return fields


class Reservations:
    """One private controller database for an operator's fixed project and budget."""

    def __init__(self, path, destination, slots, allowance, quantum, minimum, rate, *, scope=None):
        if not re.fullmatch(r'[0-9]{12}/[a-z]{2}-[a-z-]+-[0-9]+', destination):
            raise ValueError('expected account/region')
        if not all(type(n) is int and 0 < n < 2**63 for n in
                   (slots, allowance, quantum, minimum, rate)):
            raise ValueError('invalid capacity or price')
        self.db = sqlite3.connect(path, isolation_level='IMMEDIATE')
        self.db.row_factory = sqlite3.Row
        self.db.execute('''CREATE TABLE IF NOT EXISTS policy (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), config TEXT NOT NULL)''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS jobs (
            submission TEXT PRIMARY KEY, digest TEXT NOT NULL, status TEXT NOT NULL,
            micros INTEGER NOT NULL, build TEXT UNIQUE, dispatch TEXT UNIQUE NOT NULL)''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS results (
            dispatch TEXT PRIMARY KEY, data BLOB NOT NULL)''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS terminal (
            dispatch TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(dispatch,status))''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS uploads (
            dispatch TEXT PRIMARY KEY, checksum TEXT NOT NULL)''')
        limits = [destination, slots, allowance, quantum, minimum, rate]
        self.config = json.dumps(limits if scope is None else limits + [scope], sort_keys=True)
        self.check_policy()
        self.destination, self.slots, self.allowance = destination, slots, allowance
        self.quantum, self.minimum, self.rate = quantum, minimum, rate

    def check_policy(self):
        policy = self.db.execute('SELECT config FROM policy').fetchone()
        if policy and policy[0] != self.config:
            raise ValueError('existing budget policy differs')

    def inspect(self, submission):
        row = self.db.execute('SELECT * FROM jobs WHERE submission=?', (submission,)).fetchone()
        self.check_policy()  # another controller may have made the first reservation since open
        return dict(row) if row else None

    def charge(self, seconds):
        units = (max(seconds, self.minimum) + self.quantum - 1) // self.quantum
        return units * self.quantum * self.rate

    def submit(self, submission, request, start, *, checksum=None):
        """Commit a single launch right before the call. Never repeat even on timeout."""
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9-]{0,79}', submission):
            raise ValueError('invalid submission')
        digest = hashlib.sha256(request).hexdigest()
        plan = json.loads(request, object_pairs_hook=unique)
        profile = plan['profile']
        seconds = profile['max_seconds']
        if (plan['placement'] != 'serverless' or profile['destination'] != self.destination
                or plan['recipe'] != 'count-words/resident-check-v1'
                or profile['target'] != 'x86_64-unknown-linux-gnu'
                or not re.fullmatch('[0-9a-f]{64}', profile['image'])
                or type(profile['micros_per_second']) is not int
                or profile['micros_per_second'] != self.rate
                or type(seconds) is not int or not 1 <= seconds <= 900):
            raise ValueError('incompatible placement or budget')
        charge = self.charge(seconds)
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            # A refused preflight must not permanently bind the budget to an unapproved plan.
            self.db.execute('INSERT OR IGNORE INTO policy VALUES(1,?)', (self.config,))
            prior = self.inspect(submission)
            if prior:
                if prior['digest'] != digest:
                    raise ValueError('conflicting submission')
                return prior
            # Expiry prohibits a new launch, not reading an earlier one.
            if type(plan['expires']) is not int or time.time() >= plan['expires']:
                raise ValueError('expired')
            used, spent = self.db.execute(
                """SELECT count(CASE WHEN status NOT IN ('stopped','expired') THEN 1 END),
                          coalesce(sum(micros),0) FROM jobs""").fetchone()
            if used >= self.slots or charge + spent > self.allowance:
                raise ValueError('slot or compute allowance exhausted')
            dispatch = hashlib.sha256((submission + ':' + digest).encode()).hexdigest()
            self.db.execute("INSERT INTO jobs VALUES(?,?,'unknown',?,NULL,?)",
                            (submission, digest, charge, dispatch))
            if checksum is not None:
                self.db.execute('INSERT INTO uploads VALUES(?,?)', (dispatch, checksum))
        # The commit itself can wait for readers. Only this first caller can
        # prove that the port has not been invoked; replay must retain unknowns.
        if time.time() >= plan['expires']:
            with self.db:
                self.db.execute("""UPDATE jobs SET status='expired', micros=0
                                   WHERE dispatch=? AND status='unknown'""", (dispatch,))
            raise ValueError('expired')
        build = start(dispatch, digest)
        return self.reconcile(submission, dispatch, digest, build)

    def begin(self, dispatch):
        """Record launch intent before the provider call. After this only a build ID resolves it."""
        self.move(dispatch, 'unknown', 'launching')

    def checksum(self, dispatch):
        row = self.db.execute('SELECT checksum FROM uploads WHERE dispatch=?', (dispatch,)).fetchone()
        return row[0] if row else None

    def withdraw(self, dispatch):
        """Fence the submitter before looking for an upload that may still be in flight."""
        self.move(dispatch, 'unknown', 'withdrawing')

    def uploaded(self, dispatch):
        """Persist positive evidence of the upload before requesting deletion."""
        self.move(dispatch, 'withdrawing', 'withdrawn')

    def release(self, dispatch):
        """Free a proven non-start after its private inputs are confirmed absent."""
        self.move(dispatch, 'withdrawn', 'expired', refund=True)

    def move(self, dispatch, before, after, refund=False):
        with self.db:
            if self.db.execute('''UPDATE jobs SET status=?, micros=CASE WHEN ? THEN 0 ELSE micros END
                                  WHERE dispatch=? AND status=?''',
                               (after, refund, dispatch, before)).rowcount != 1:
                raise ValueError(f'reservation is no longer {before}')

    def result(self, dispatch, data=None):
        """Keep the first verified reply. It must be durable here before its object is deleted."""
        with self.db:
            if data is not None:
                self.db.execute('INSERT OR IGNORE INTO results VALUES(?,?)', (dispatch, data))
            row = self.db.execute('SELECT data FROM results WHERE dispatch=?', (dispatch,)).fetchone()
        if data is not None and row[0] != data:
            raise ValueError('another result is recorded')
        return row[0] if row else None

    def terminal(self, dispatch, status=None):
        """Remember even conflicting terminal observations across receipt or cleanup failures."""
        with self.db:
            if status is not None:
                self.db.execute('INSERT OR IGNORE INTO terminal VALUES(?,?)', (dispatch, status))
            rows = self.db.execute('SELECT status FROM terminal WHERE dispatch=?', (dispatch,)).fetchall()
        if len(rows) > 1:
            raise ValueError('conflicting terminal build statuses; retain reservation')
        return rows[0][0] if rows else None

    def reconcile(self, submission, dispatch, digest, build):
        """A trusted observation must bind all three identities, even after token expiry."""
        if not isinstance(build, str) or not build:
            raise ValueError('missing launch identity')
        with self.db:
            self.db.execute("""UPDATE jobs SET build=?,status='accepted' WHERE submission=?
                               AND dispatch=? AND digest=? AND status IN ('unknown','launching')""",
                            (build, submission, dispatch, digest))
            record = self.inspect(submission)
            if not record or (record['build'], record['dispatch'], record['digest']) != (
                    build, dispatch, digest):
                raise ValueError('mismatched observed launch')
            return record

    def settle(self, submission, build, verified_stopped):
        """Retain the full compute allowance even for cancelled attempts."""
        if verified_stopped is not True:
            raise ValueError('physical stop unconfirmed')
        with self.db:
            if self.db.execute("""UPDATE jobs SET status='stopped'
                                  WHERE submission=? AND build=? AND status='accepted'""",
                               (submission, build)).rowcount != 1:
                raise ValueError('unmatched or already settled build')
