"""Detached Rust schema 103 observations at publication, READY and the first attempt."""
from contextlib import closing
from functools import cache
import json
import re
import sqlite3
from typing import NamedTuple

from contract import CALLER, MIB, canonical, decoded, frames, packed, require, same, sha
from oracle import History, wire_bytes


RUST = "rust-portable-1"
DATABASE = "portable-rust/ledger"
MARKER = "portable-rust/binding"
ATTEMPTS = "portable-rust/attempts"
DIRECTORIES = {"portable-rust", ATTEMPTS}

# Reviewed at 84d6f168: ledger.rs, ledger/{writers,cancel}.rs and
# ledger/portable/root.rs. Describe the final columns after ALTER TABLE.
# Never execute declarations read from the candidate to build this catalog.
DDL = """
CREATE TABLE destination(slot INTEGER PRIMARY KEY CHECK(slot=1), store_id TEXT NOT NULL) STRICT;
CREATE TABLE runs(name TEXT PRIMARY KEY, request TEXT NOT NULL) STRICT;
CREATE TABLE authority(
    slot INTEGER PRIMARY KEY CHECK(slot=1), revision TEXT NOT NULL, epoch INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('IDLE','FOREGROUND','RUNNING','DRAINING')),
    owner TEXT REFERENCES runs(name),
    session TEXT CHECK((mode='IDLE' AND session IS NULL) OR
        (mode!='IDLE' AND session IS NOT NULL AND length(session)=32 AND session NOT GLOB '*[^0-9a-f]*')),
    CHECK((mode='FOREGROUND')=(owner IS NOT NULL))
) STRICT;
CREATE TABLE events(
    name TEXT REFERENCES runs(name), seq INTEGER, epoch INTEGER NOT NULL, step INTEGER NOT NULL,
    observed_ms INTEGER NOT NULL, event TEXT NOT NULL, private TEXT, transcript BLOB, chain TEXT,
    PRIMARY KEY(name,seq)
) STRICT;
CREATE TABLE pending(
    name TEXT PRIMARY KEY REFERENCES runs(name), seq INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('READY','CLAIMED','STARTED','WAITING','SIGNAL_WAITING')),
    due_ms INTEGER, work TEXT, CHECK((phase='WAITING')=(due_ms IS NOT NULL))
) STRICT;
CREATE INDEX pending_by_phase ON pending(phase,due_ms);
CREATE TABLE deliveries(
    delivery_id TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES runs(name), signal_id TEXT NOT NULL,
    payload TEXT NOT NULL, observed_ms INTEGER NOT NULL, receipt TEXT NOT NULL
) STRICT;
CREATE TABLE writers(
    name TEXT PRIMARY KEY REFERENCES runs(name), writer_group TEXT NOT NULL,
    held INTEGER NOT NULL CHECK(held IN (0,1))
) STRICT;
CREATE UNIQUE INDEX held_writer ON writers(writer_group) WHERE held=1;
CREATE INDEX uncertain_attempts ON events(name,seq) WHERE json_extract(event,'$.type')='uncertain';
CREATE TABLE cancellations(
    run_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE REFERENCES runs(name),
    request_id TEXT NOT NULL, observed_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE binding(slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL) STRICT;
CREATE TABLE drain_requests(
    epoch INTEGER PRIMARY KEY CHECK(epoch>0), session_digest TEXT NOT NULL CHECK(length(session_digest)=64),
    nonce TEXT NOT NULL CHECK(length(nonce)=32)
) STRICT;
CREATE TABLE worker_releases(
    epoch INTEGER PRIMARY KEY CHECK(epoch>0), session_digest TEXT NOT NULL CHECK(length(session_digest)=64)
) STRICT;
CREATE TABLE projections(
    name TEXT PRIMARY KEY REFERENCES runs(name), data TEXT NOT NULL, chain TEXT NOT NULL
) STRICT;
"""
CATALOG = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name"


def declarations(rows):
    # The initializer adds columns to the base ledger. Ignore only spacing
    # between tokens, keeping quoted literals and implicit indexes intact.
    return [(kind, name, table, None if sql is None else re.findall(r"'[^']*'|\w+|\S", sql))
            for kind, name, table, sql in rows]


@cache
def reference():
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript(DDL)
        return declarations(db.execute(CATALOG))


def records(image, marker, store, phase, idle, rule):
    """Copy every row out of a detached image. Never open the subject's own file."""
    admitted, executed = phase != "PUBLISHED", phase in ("WAITING", "ABANDONED")
    drained = int(executed and idle)
    counts = dict(binding=1, authority=1, destination=0, runs=int(admitted),
                  events=4 if executed else int(admitted),
                  pending=int(admitted and phase != "ABANDONED"), deliveries=0, writers=0,
                  cancellations=0, drain_requests=drained, worker_releases=drained,
                  projections=int(admitted))
    require(image[:16] == b"SQLite format 3\0" and image[18:20] == b"\1\1", rule)
    size, pages = int.from_bytes(image[16:18]), int.from_bytes(image[28:32])
    require(0 < len(image) == pages * (65536 if size == 1 else size), rule)
    rows = {}
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(image)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16*MIB)
        require(db.execute("PRAGMA application_id").fetchone() == (1464881744,)
                and db.execute("PRAGMA user_version").fetchone() == (103,), rule)
        # The marker is the candidate's own claim. It can only repeat the
        # reviewed catalog, including triggers, views and implicit indexes.
        catalog = db.execute(CATALOG).fetchmany(len(reference())+1)
        require(declarations(catalog) == reference(), rule)
        digest = sha(b"\0".join(sql.encode() for *_, sql in catalog if sql is not None))
        same(decoded(marker), dict(identity=store, state="ready", schemaDigest=digest), rule)
        require(db.execute("PRAGMA integrity_check(1)").fetchall() == [("ok",)]
                and db.execute("PRAGMA foreign_key_check").fetchone() is None, rule)
        for table, count in counts.items():
            result = db.execute(f"SELECT * FROM {table} NOT INDEXED ORDER BY rowid").fetchmany(count+1)
            require(len(result) == count, rule)
            rows[table] = result
    require(rows["binding"] == [(1, canonical(store).decode())], rule)
    return rows


def published(t, image, marker, rule):
    """The binding and its IDLE authority exist before any admission."""
    rows = records(image, marker, t.history.store, "PUBLISHED", True, rule)
    require(rows["authority"] == [(1, t.ids.revision, 0, "IDLE", None, None)], rule)


def nonce(value, rule):
    require(type(value) is str and re.fullmatch("[0-9a-f]{32}", value), rule)
    return value


def admission(raw, store, rule):
    action = decoded(raw.encode())
    session = nonce(action["session"], rule)
    identifier = nonce(action["nonce"], rule)
    require(session != identifier, rule)
    expected = dict(action="Admit", store=store, session=session, nonce=identifier)
    same(action, expected, rule)
    return expected


def authority(rows, revision, epoch, idle, rule):
    session = rows["authority"][0][-1]
    mode = "IDLE" if idle else "RUNNING"
    require(rows["authority"] == [(1, revision, epoch, mode, None, session)], rule)
    if not idle:
        return sha(nonce(session, rule).encode())
    require(session is None, rule)
    if epoch == 2:
        _, digest, request = rows["drain_requests"][0]
        require(rows["drain_requests"] == [(2, digest, nonce(request, rule))]
                and rows["worker_releases"] == [(2, digest)], rule)
        return digest  # checked against the pinned ACTIVE observation


def request(t):
    # Request and Step are serde structs, in declaration order. These
    # bindings and the generation-one IDs precede any physical execution.
    ids = t.ids
    steps = []
    for i, step in enumerate(ids.definition["steps"]):
        if i == 1:
            steps.append(dict(kind="timer", id="wait", timerId=ids.timer, delayMs=ids.delay))
        else:
            steps.append(dict(kind="activity", id=step["id"], activity=step["activity"],
                              invocationId=ids.inv[i], attemptId=ids.attempt(i), input=step["input"]))
    value = dict(version=4, appId=ids.app, revisionId=ids.revision, workflowId="check",
                 planId=ids.plan, runId=ids.run, input=dict(path=str(t.path)), steps=steps)
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def changes(t, rows, phase, wire, rule):
    actions = [admission(rows["events"][0][6], t.history.store, rule)]
    if phase != "READY":
        ids = t.ids
        claim = nonce(decoded(rows["events"][1][6].encode())["nonce"], rule)
        fence = f"2:{ids.attempt(0)}:{claim}"
        start = dict(type="start", protocol="wharfie.activity", protocolVersion=1, activityId="capture",
                     runId=ids.run, revisionId=ids.revision, invocationId=ids.inv[0], attemptId=ids.attempt(0),
                     input=dict(path=str(t.path)), caller=CALLER, fencingToken=fence)
        frame = packed(start)
        require(wire.startswith(frame), rule)
        actions.extend([dict(action="Claim", nonce=claim), dict(action="Start", start=start)])
        if phase == "WAITING":
            actions.append(dict(action="Settle", exit=dict(leaderExitCode=0, stdoutEnded=True,
                                                          reporterStopped=True, groupExited=True)))
        else:
            require(wire[len(frame):] == wire_bytes(t.trial, t.path, ids.attempt(0)), rule)
            actions.append(dict(action="Abandon"))
    return actions


class Proof(NamedTuple):
    snapshot: dict
    admission: str
    head: str
    worker: str | None


def observe(t, image, marker, phase, rule, *, wire=None, idle=True):
    """Rebuild Observation 1 from every physical row, leaving no cell unchecked.

    The caller compares the result to the reader's export. An undisclosed
    record therefore fails here, and a changed export fails there.
    """
    ids, store = t.ids, t.history.store
    require(phase in ("READY", "WAITING", "ABANDONED")
            and (phase == "ABANDONED" or idle == (phase != "WAITING")), rule)
    rows = records(image, marker, store, phase, idle, rule)
    epoch = 1 if phase == "READY" else 2
    worker = authority(rows, ids.revision, epoch, idle, rule)
    require(rows["runs"] == [(ids.name, request(t))], rule)
    actions = changes(t, rows, phase, wire, rule)
    chain = ""
    events = []
    for seq, (row, action) in enumerate(zip(rows["events"], actions, strict=True), 1):
        event = decoded(row[5].encode())
        require(event["transaction"] == seq, rule)
        # serde_json::Value uses sorted keys on this profile. Change is a
        # tagged enum, with fields in declaration order. Hash the exact
        # four-element tuple used by the private prefix seal.
        payload = wire if action["action"] == "Settle" else b""
        public = canonical(event)
        private = b"{" + b",".join(canonical(k)+b":"+canonical(v) for k, v in action.items()) + b"}"
        chain = sha(b"[" + b",".join([canonical(chain), public, private, canonical(sha(payload))]) + b"]")
        require(row == (ids.name, seq, event["epoch"], event["stepIndex"], event["observedAtUnixMs"],
                        public.decode(), private.decode(), payload, chain), rule)
        events.append(event)

    run = decoded(rows["projections"][0][1].encode())
    require(rows["projections"] == [(ids.name, canonical(run).decode(), chain)] and "events" not in run, rule)
    run["events"] = events
    same(run["receipt"]["admissionSessionDigest"], sha(actions[0]["session"].encode()), rule)
    require(worker != run["receipt"]["admissionSessionDigest"], rule)
    work = []
    if rows["pending"]:
        item = decoded(rows["pending"][0][-1].encode())
        require(rows["pending"] == [(ids.name, len(events), phase, item["dueAtUnixMs"],
                                     canonical(item).decode())], rule)
        work.append(item)
    owner = dict(epoch=epoch, state="IDLE" if idle else "ACTIVE")
    snapshot = dict(observationVersion=1, store=store, runs=[run], work=work, holds=[],
                    authority=dict(owner, sessionDigest=None if idle else worker))
    history = History(ids, t.path, "rust", RUST)
    history.live_failure = phase == "ABANDONED"
    kinds = ["ADMITTED"]
    if epoch == 2:
        kinds += ["CLAIMED", "STARTED", "ABANDONED" if history.live_failure else "COMPLETED"]
    history.check(snapshot, owner, kinds, [1] + [2]*(len(kinds)-1))
    if epoch == 2:
        attempt, = history.attempts
        start = actions[2]["start"]
        require(sha(start["fencingToken"].encode()) == attempt["fenceDigest"], rule)
        if phase == "WAITING":
            _, terminal = frames(wire)
            proof = attempt["settlement"]
            require(sha(canonical([terminal])) == proof["framesDigest"]
                    and sha(canonical(terminal)) == proof["terminalDigest"], rule)
    return Proof(snapshot, rows["events"][0][-1], chain, worker)
