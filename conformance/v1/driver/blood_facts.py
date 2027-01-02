"""Detached checks of the four sampled Blood execution images."""
from contextlib import closing
import re
import sqlite3
from typing import NamedTuple

from contract import CALLER, MIB, canonical, decoded, frames, integer, packed, require, same, sha
from oracle import History, wire_bytes


BLOOD = "blood.m1.3"
DATABASE = "blood.sqlite3"
PAGE = 8192
PAGES = 29

# Reviewed at 4514b935: ledger/lib/schema.blood followed by the execution
# extension in transitions/lib/profile.blood. The judge never loads a build's
# schema, even to construct the reference catalog and its implicit indexes.
DDL = (
    "CREATE TABLE binding(engine TEXT NOT NULL, app TEXT NOT NULL, revision TEXT NOT NULL, "
    "schema_id TEXT NOT NULL, phase TEXT NOT NULL) STRICT",
    "CREATE TABLE authority(slot INTEGER PRIMARY KEY CHECK(slot=1), state TEXT NOT NULL, "
    "epoch INTEGER NOT NULL, session TEXT) STRICT",
    "CREATE TABLE acquisitions(epoch INTEGER PRIMARY KEY, session TEXT NOT NULL UNIQUE, "
    "origin TEXT NOT NULL, predecessor TEXT NOT NULL, drain_id TEXT, release_id TEXT) STRICT",
    "CREATE TABLE runs(run TEXT PRIMARY KEY, app TEXT NOT NULL, revision TEXT NOT NULL, "
    "head INTEGER NOT NULL) STRICT",
    "CREATE TABLE plans(run TEXT PRIMARY KEY, plan TEXT NOT NULL, definition TEXT NOT NULL) STRICT",
    "CREATE TABLE events(run TEXT NOT NULL, seq INTEGER NOT NULL, txn INTEGER NOT NULL, "
    "kind TEXT NOT NULL, observed INTEGER NOT NULL, epoch INTEGER NOT NULL, session TEXT NOT NULL, "
    "step TEXT NOT NULL, ordinal INTEGER NOT NULL, body TEXT NOT NULL, seal TEXT NOT NULL, "
    "PRIMARY KEY(run,seq)) STRICT",
    "CREATE TABLE receipts(run TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, workflow TEXT NOT NULL, "
    "plan TEXT NOT NULL, input TEXT NOT NULL, caller TEXT NOT NULL, epoch INTEGER NOT NULL, "
    "session TEXT NOT NULL, session_digest TEXT NOT NULL, event_seal TEXT NOT NULL, "
    "request TEXT NOT NULL, admission_id TEXT NOT NULL) STRICT",
    "CREATE TABLE cursors(run TEXT PRIMARY KEY, head INTEGER NOT NULL, plan TEXT NOT NULL, "
    "continuation TEXT NOT NULL, step TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL, "
    "run_status TEXT NOT NULL, invocation_status TEXT, disposition TEXT NOT NULL) STRICT",
    "CREATE TABLE invocations(run TEXT NOT NULL, invocation TEXT NOT NULL, activity TEXT NOT NULL, "
    "step TEXT NOT NULL, ordinal INTEGER NOT NULL, continuation TEXT NOT NULL, input TEXT NOT NULL, "
    "digest TEXT NOT NULL, status TEXT NOT NULL, generation INTEGER NOT NULL, "
    "PRIMARY KEY(run,invocation)) STRICT",
    "CREATE TABLE work(run TEXT PRIMARY KEY, app TEXT NOT NULL, revision TEXT NOT NULL, "
    "head INTEGER NOT NULL, continuation TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, "
    "due INTEGER) STRICT",
    "CREATE INDEX eligible ON work(app,revision,kind,due,run)",
    "CREATE TABLE attempts(run TEXT NOT NULL, invocation TEXT NOT NULL, attempt TEXT NOT NULL, "
    "generation INTEGER NOT NULL, epoch INTEGER NOT NULL, fence TEXT NOT NULL, fence_digest TEXT NOT NULL, "
    "status TEXT NOT NULL, start TEXT, start_digest TEXT, settlement TEXT, PRIMARY KEY(run,invocation,generation)) STRICT",
    "CREATE TABLE settlements(run TEXT NOT NULL, attempt TEXT NOT NULL, transcript BLOB NOT NULL, "
    "exit TEXT, start_digest TEXT NOT NULL, frames_digest TEXT NOT NULL, terminal_digest TEXT NOT NULL, "
    "raw_digest TEXT NOT NULL, PRIMARY KEY(run,attempt)) STRICT",
    "CREATE TABLE timers(run TEXT PRIMARY KEY, continuation TEXT NOT NULL, timer TEXT NOT NULL, "
    "scheduled INTEGER NOT NULL, due INTEGER NOT NULL, fired INTEGER) STRICT",
    "CREATE TABLE outputs(run TEXT NOT NULL, step TEXT NOT NULL, ordinal INTEGER NOT NULL, "
    "value TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(run,ordinal)) STRICT",
)


def identity_pages(ids):
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("PRAGMA page_size=8192; PRAGMA auto_vacuum=NONE; BEGIN IMMEDIATE;"
                         "PRAGMA application_id=1464222257; PRAGMA user_version=3;")
        for statement in DDL:
            db.execute(statement)
        db.execute("INSERT INTO binding VALUES('blood',?,?,?,'READY')", (ids.app, ids.revision, BLOOD))
        db.commit()
        return db.serialize()[:2*PAGE]


def records(image, ids, phase, rule):
    """Check the immutable catalog and binding before asking SQLite to read any row."""
    pages = int.from_bytes(image[28:32])
    require(len(image) == pages*PAGE and (pages == PAGES if phase == "PUBLISHED" else pages >= PAGES), rule)
    # Only change counter, page count, freelist, version-valid-for and
    # writer version vary. This includes rollback format and both entire leaves.
    reference = identity_pages(ids)
    require(image[:24] == reference[:24] and image[40:92] == reference[40:92]
            and image[100:2*PAGE] == reference[100:], rule)

    admitted = int(phase != "PUBLISHED")
    executed = int(phase in ("WAITING", "ABANDONED"))
    waiting = int(phase == "WAITING")
    counts = dict(binding=1, authority=admitted, acquisitions=admitted+executed,
                  runs=admitted, plans=admitted, events=admitted+3*executed, receipts=admitted,
                  cursors=admitted, invocations=admitted, work=int(phase in ("READY", "WAITING")),
                  attempts=executed, settlements=waiting, timers=waiting, outputs=waiting)
    rows = {}
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(image)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16*MIB)
        require(db.execute("PRAGMA integrity_check(1)").fetchall() == [("ok",)], rule)
        for table, count in counts.items():
            result = db.execute(f"SELECT * FROM {table} NOT INDEXED ORDER BY rowid").fetchmany(count+1)
            require(len(result) == count, rule)
            rows[table] = result
    require(rows["binding"] == [("blood", ids.app, ids.revision, BLOOD, "READY")], rule)
    return rows


def nonce(value, rule):
    require(type(value) is str and re.fullmatch("[0-9a-f]{64}", value), rule)
    return value


def digest(*fields):
    return sha(b"\0".join(str(v).encode() for v in fields))


def text(value):
    return canonical(value).decode()


class Admission(NamedTuple):
    observed: int
    session_digest: str
    seal: str
    release: str


def admission(t, rows, head, rule):
    """Bind all three mapped inputs to the actual winner and verify the offline receipt."""
    ids = t.ids
    offline = rows["acquisitions"][0]
    session = nonce(offline[1], rule)
    release = nonce(offline[5], rule)
    require(offline == (1, session, "OFFLINE", "ABSENT", None, release) and release != session, rule)
    request = dict(caller=CALLER, input=dict(path=str(t.path)), planId=ids.plan, workflowId="check")
    body = text(dict(request, name=ids.name))
    observed = integer(rows["events"][0][4], rule, 0)
    event = (1, 1, "ADMITTED", observed, 1, session, "capture", 0, body)
    identifier = nonce(rows["receipts"][0][-1], rule)
    seal = digest(BLOOD, "blood", ids.app, ids.revision, ids.run, *event, identifier)
    require(rows["events"][0] == (ids.run, *event, seal), rule)
    mapped = text(request["input"])
    session_digest = sha(session.encode())
    require(rows["receipts"] == [(ids.run, ids.name, "check", ids.plan, mapped, text(CALLER),
                                  1, session, session_digest, seal,
                                  text(dict(request, revisionId=ids.revision)), identifier)], rule)
    require(rows["runs"] == [(ids.run, ids.app, ids.revision, head)]
            and rows["plans"] == [(ids.run, ids.plan, text(ids.definition))], rule)
    call = (ids.run, ids.inv[0], "capture", "capture", 0, ids.cont[0], mapped, sha(mapped.encode()))
    require(rows["invocations"][0][:8] == call, rule)
    return Admission(observed, session_digest, seal, release)


def binding(t, image, ready, rule):
    rows = records(image, t.ids, "READY" if ready else "PUBLISHED", rule)
    if not ready:
        return
    anchor = admission(t, rows, 1, rule)
    ids = t.ids
    require(rows["authority"] == [(1, "IDLE", 1, None)]
            and rows["invocations"][0][8:] == ("RUNNABLE", 0)
            and rows["cursors"] == [(ids.run, 1, ids.plan, ids.cont[0], "capture", 0,
                                     "READY", "RUNNING", "RUNNABLE", "ACTIVITY_RUNNABLE")]
            and rows["work"] == [(ids.run, ids.app, ids.revision, 1, ids.cont[0],
                                  "ACTIVITY", ids.inv[0], None)], rule)
    return anchor


def compare_admission(anchor, snapshot, rule):
    run, = snapshot["runs"]
    same([run["events"][0]["observedAtUnixMs"], run["receipt"]["admissionSessionDigest"]],
         [anchor.observed, anchor.session_digest], rule)


def worker(rows, authority, rule):
    _, session, _, _, drain, release = rows["acquisitions"][1]
    nonce(session, rule)
    idle = authority["state"] == "IDLE"
    if idle:
        require(len({session, nonce(drain, rule), nonce(release, rule)}) == 3, rule)
    else:
        require(drain is None and release is None and sha(session.encode()) == authority["sessionDigest"], rule)
    require(rows["acquisitions"][1] == (2, session, "WORKER", "IDLE", drain, release)
            and rows["authority"] == [(1, authority["state"], 2, None if idle else session)], rule)
    return session


def execution(t, image, snapshot, wire, waiting, rule):
    """One physical capture attempt, at epoch 2 before any takeover."""
    ids = t.ids
    rows = records(image, ids, "WAITING" if waiting else "ABANDONED", rule)
    anchor = admission(t, rows, 4, rule)
    state = snapshot["authority"]["state"]
    require(state == "ACTIVE" or not waiting and state == "IDLE", rule)
    history = History(ids, t.path, "blood", BLOOD)
    history.live_failure = not waiting
    kinds = ["ADMITTED", "CLAIMED", "STARTED", "COMPLETED" if waiting else "ABANDONED"]
    history.check(snapshot, dict(epoch=2, state=state), kinds, [1, 2, 2, 2])
    compare_admission(anchor, snapshot, rule)
    session = worker(rows, snapshot["authority"], rule)
    attempt, = history.attempts
    start_end = 4 + int.from_bytes(wire[:4])
    start = decoded(wire[4:start_end])
    fence = nonce(start["fencingToken"], rule)
    require(fence != session and sha(fence.encode()) == attempt["fenceDigest"], rule)
    expected = dict(type="start", protocol="wharfie.activity", protocolVersion=1, activityId="capture",
                    runId=ids.run, revisionId=ids.revision, invocationId=ids.inv[0], attemptId=ids.attempt(0),
                    input=dict(path=str(t.path)), caller=CALLER, fencingToken=fence)
    require(wire[:start_end] == packed(expected), rule)
    require(rows["attempts"] == [(ids.run, ids.inv[0], ids.attempt(0), 1, 2, fence, attempt["fenceDigest"],
                                  attempt["status"], text(expected), attempt["startDigest"],
                                  text(attempt["settlement"]) if waiting else None)], rule)
    # Blood records one transaction per event and chains the raw evidence
    # digest into the private seal, in addition to the exported bindings.
    seal = anchor.seal
    extras = ("", attempt["startDigest"], sha(wire) if waiting else "")
    for seq, extra in enumerate(extras, 2):
        event = history.prefix[seq-1]
        require(event["transaction"] == seq, rule)
        values = (event["type"], event["observedAtUnixMs"], 2, session, "capture", 0, text(event["body"]))
        row = rows["events"][seq-1]
        identifier = nonce(row[-1][:64], rule)
        seal = identifier + ":" + digest(seal, identifier, seq, *values, extra)
        require(row == (ids.run, seq, seq, *values, seal), rule)

    run, = snapshot["runs"]
    cursor = run["cursor"]
    current = cursor["current"]
    require(rows["cursors"] == [(ids.run, 4, ids.plan, cursor["continuationId"], current["stepId"],
                                 current["stepIndex"], current["status"], current["runStatus"],
                                 current["invocationStatus"], cursor["disposition"])], rule)
    require(rows["invocations"][0][8:] == ("COMPLETED" if waiting else "UNCERTAIN", 1), rule)
    if waiting:
        terminal, = frames(wire[start_end:])
        proof = attempt["settlement"]
        require(sha(canonical([terminal])) == proof["framesDigest"]
                and sha(canonical(terminal)) == proof["terminalDigest"], rule)
        facts = dict(leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
        require(rows["settlements"] == [(ids.run, ids.attempt(0), wire, text(facts), proof["startDigest"],
                                         proof["framesDigest"], proof["terminalDigest"], sha(wire))], rule)
        timer = history.timer
        due = timer["dueAtUnixMs"]
        value = text(history.original)
        require(rows["outputs"] == [(ids.run, "capture", 0, value, sha(value.encode()))]
                and rows["timers"] == [(ids.run, ids.cont[1], ids.timer, timer["scheduledAtUnixMs"], due, None)]
                and rows["work"] == [(ids.run, ids.app, ids.revision, 4, ids.cont[1], "TIMER", ids.timer, due)], rule)
    else:
        # The request pair belongs only to the loose guard file. All live
        # fields, including private ones omitted from Observation 1, are closed.
        require(wire[start_end:] == wire_bytes(t.trial, t.path, ids.attempt(0)), rule)
    return anchor, seal
