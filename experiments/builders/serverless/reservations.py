"""Offline dispatch ledger for the CodeBuild feasibility experiment."""

import hashlib
import json
import re
import sqlite3


class Reservations:
    """One private controller database for an operator's fixed project and budget."""

    def __init__(self, path, destination, slots, allowance, quantum, minimum, rate):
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
            micros INTEGER NOT NULL, build TEXT UNIQUE)''')
        config = json.dumps([destination, slots, allowance, quantum, minimum, rate])
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO policy VALUES(1,?)', (config,))
            if self.db.execute('SELECT config FROM policy').fetchone()[0] != config:
                raise ValueError('existing budget policy differs')
        self.destination, self.slots, self.allowance = destination, slots, allowance
        self.quantum, self.minimum, self.rate = quantum, minimum, rate

    def inspect(self, submission):
        row = self.db.execute('SELECT * FROM jobs WHERE submission=?', (submission,)).fetchone()
        return dict(row) if row else None

    def submit(self, submission, request, start):
        """Commit a single launch right before the call. Never repeat even on timeout."""
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9-]{0,79}', submission):
            raise ValueError('invalid submission')
        digest = hashlib.sha256(request).hexdigest()
        plan = json.loads(request)
        profile = plan['profile']
        seconds = profile['max_seconds']
        if (plan['placement'] != 'serverless' or profile['destination'] != self.destination
                or profile['micros_per_second'] != self.rate
                or type(seconds) is not int or seconds < 1):
            raise ValueError('incompatible placement or budget')
        units = (max(seconds, self.minimum) + self.quantum - 1) // self.quantum
        charge = units * self.quantum * self.rate
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            prior = self.inspect(submission)
            if prior:
                if prior['digest'] != digest:
                    raise ValueError('conflicting submission')
                return prior
            used, spent = self.db.execute(
                """SELECT count(CASE WHEN status!='stopped' THEN 1 END),
                          coalesce(sum(micros),0) FROM jobs""").fetchone()
            if used >= self.slots or charge + spent > self.allowance:
                raise ValueError('slot or compute allowance exhausted')
            self.db.execute("INSERT INTO jobs VALUES(?,?,'unknown',?,NULL)",
                            (submission, digest, charge))
        dispatch = hashlib.sha256((submission + ':' + digest).encode()).hexdigest()
        build = start(dispatch, digest)
        if not isinstance(build, str) or not build:
            raise ValueError('missing launch identity')
        with self.db:
            self.db.execute("""UPDATE jobs SET build=?,status='accepted'
                               WHERE submission=? AND digest=? AND status='unknown'""",
                            (build, submission, digest))
        return self.inspect(submission)

    def settle(self, submission, build, verified_stopped):
        """Retain the full compute allowance even for cancelled attempts."""
        if verified_stopped is not True:
            raise ValueError('physical stop unconfirmed')
        with self.db:
            if self.db.execute("""UPDATE jobs SET status='stopped'
                                  WHERE submission=? AND build=? AND status='accepted'""",
                               (submission, build)).rowcount != 1:
                raise ValueError('unmatched or already settled build')
