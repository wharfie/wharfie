"""Two defects derived independently from one measured, offline check admission."""

from contextlib import closing, contextmanager
from dataclasses import dataclass
import json
import re
import sqlite3

from .files import absolute, require, sha


RUST = "rust-portable-1"
LEDGER = "portable-rust/ledger"
MARKER = "portable-rust/binding"
BLOOD = "blood.sqlite3"
MAX_SAFE = (1 << 53) - 1
# user_version, page size, base page count, additional (empty) transition tables
PROFILES = {
    "blood.m1.2": (2, 4096, 21, set()),
    "blood.m1.3": (3, 8192, 29, {"attempts", "settlements", "timers", "outputs"}),
}


@dataclass(frozen=True)
class Admission:
    engine: str
    schema: str
    app: str
    revision: str
    run: str
    plan: str
    path: str

    def __post_init__(self):
        require((self.engine == "rust" and self.schema == RUST)
                or (self.engine == "blood" and self.schema in PROFILES), "unsupported layout")
        require(self.app == "steady-file", "unexpected application")
        for prefix, value in (("wrv1", self.revision), ("wfr", self.run), ("wfp", self.plan)):
            # A 32-byte digest leaves two zero pad bits in the last base64url character.
            require(isinstance(value, str)
                    and re.fullmatch(prefix + r"_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", value),
                    "invalid identity")
        absolute(self.path)

    @property
    def store(self):
        return dict(appId=self.app, revisionId=self.revision, engine=self.engine, schema=self.schema)

    @property
    def body(self):
        return dict(name="check", workflowId="check", planId=self.plan,
                    input=dict(path=self.path), caller=dict(metadata={}))

    @property
    def wrong(self):
        # An unassigned, equal-width schema ID. Keep the file format and DDL intact.
        return self.schema[:-1] + "0"


def one(db, query):
    rows = db.execute(query).fetchmany(2)
    require(len(rows) == 1, "expected one row")
    return rows[0]


@contextmanager
def detached(image):
    require(isinstance(image, bytes) and image[:16] == b"SQLite format 3\0"
            and image[18:20] == b"\1\1", "expected rollback-mode SQLite")
    size = int.from_bytes(image[16:18], "big")
    pages = int.from_bytes(image[28:32], "big")
    require(size in (4096, 8192) and pages * size == len(image), "SQLite extent")
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(image)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        require(one(db, "PRAGMA integrity_check") == ("ok",)
                and db.execute("PRAGMA foreign_key_check").fetchone() is None, "SQLite integrity")
        yield db


def decode(raw):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs), "duplicate key")
        return result

    def number(text):
        # The selected READY stores and legacy replies use only unsigned
        # integer tokens. Reject -0, fractions, exponents and nonfinite values.
        require(re.fullmatch("[0-9]{1,16}", text) and int(text) <= MAX_SAFE, "invalid JSON integer")
        return int(text)

    return json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw,
                      object_pairs_hook=unique, parse_int=number, parse_float=number,
                      parse_constant=number)


def same_json(actual, expected):
    # Python's container equality accepts true for 1 and false for 0.
    if type(actual) is not type(expected):
        return False
    if isinstance(actual, dict):
        return actual.keys() == expected.keys() and all(
            same_json(actual[key], value) for key, value in expected.items())
    if isinstance(actual, list):
        return len(actual) == len(expected) and all(
            same_json(left, right) for left, right in zip(actual, expected))
    return actual == expected


def observed_ms(value):
    return type(value) is int and 0 <= value <= MAX_SAFE


def catalog(db, occupied, empty, indexes):
    rows = db.execute("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL "
                      "ORDER BY type,name").fetchall()
    names = {("table", t) for t in occupied | empty} | {("index", i) for i in indexes}
    require({(kind, name) for kind, name, _ in rows} == names, "unexpected catalog")
    for table in occupied | empty:
        require(one(db, f"SELECT count(*) FROM {table}") == (int(table in occupied),),
                "unexpected READY membership")
    return sha(b"\0".join(sql.encode() for _, _, sql in rows))


def rust(db, marker, a, schema):
    require(one(db, "PRAGMA application_id") == (1464881744,)
            and one(db, "PRAGMA user_version") == (103,), "Rust version")
    digest = catalog(db, {"binding", "authority", "runs", "events", "pending", "projections"},
                     {"destination", "deliveries", "writers", "cancellations",
                      "drain_requests", "worker_releases"},
                     {"pending_by_phase", "held_writer", "uncertain_attempts"})
    store = a.store | {"schema": schema}
    require(isinstance(marker, bytes) and len(marker) <= 4096
            and same_json(decode(marker), dict(identity=store, schemaDigest=digest, state="ready")),
            "Rust marker")
    slot, identity = one(db, "SELECT slot,identity FROM binding")
    require(slot == 1 and same_json(decode(identity), store), "Rust binding")
    require(one(db, "SELECT slot,revision,epoch,mode,owner,session FROM authority")
            == (1, a.revision, 1, "IDLE", None, None), "Rust authority")

    name, request = one(db, "SELECT name,request FROM runs")
    scope = dict(appId=a.app, revisionId=a.revision, runId=a.run)
    request = decode(request)
    expected = scope | dict(planId=a.plan, workflowId="check", input=a.body["input"])
    require(name == "check" and all(same_json(request[k], v) for k, v in expected.items()),
            "Rust request")
    row = one(db, "SELECT name,seq,epoch,step,observed_ms,event,private,transcript,chain FROM events")
    require(observed_ms(row[4]), "Rust observation time")
    event, private = decode(row[5]), decode(row[6])
    admitted = dict(sequence=1, transaction=1, type="ADMITTED", observedAtUnixMs=row[4],
                    stepId="capture", stepIndex=0, epoch=1, body=a.body)
    require(row[:4] == ("check", 1, 1, 0) and row[7] == b""
            and same_json(event, admitted) and set(private) == {"action", "store", "session", "nonce"}
            and private["action"] == "Admit" and same_json(private["store"], a.store)
            and all(type(private[k]) is str and re.fullmatch("[0-9a-f]{32}", private[k])
                    for k in ("session", "nonce"))
            and private["session"] != private["nonce"], "Rust admission")
    name, raw, chain = one(db, "SELECT name,data,chain FROM projections")
    data = decode(raw)
    receipt = dict(a.body, admissionEpoch=1, admissionSessionDigest=sha(private["session"].encode()))
    del receipt["planId"]
    current = dict(status="READY", runStatus="RUNNING", invocationStatus="RUNNABLE",
                   stepId="capture", stepIndex=0)
    continuation = data["cursor"]["continuationId"]
    require(name == "check" and chain == row[8] and same_json(data["head"], 1)
            and same_json(data["scope"], scope) and data["planId"] == a.plan
            and same_json(data["receipt"], receipt)
            and data["attempts"] == [] and data["outputs"] == [] and data["timer"] is None
            and type(continuation) is str and continuation
            and data["cursor"]["disposition"] == "ACTIVITY_RUNNABLE"
            and same_json(data["cursor"]["current"], current), "Rust projection")
    target = request["steps"][0]["invocationId"]
    invocation = dict(invocationId=target, activityId="capture", stepId="capture",
                      input=a.body["input"], status="RUNNABLE", generation=0)
    require(type(target) is str and target and same_json(data["invocations"], [invocation]),
            "Rust invocation")
    pending = one(db, "SELECT name,seq,phase,due_ms,work FROM pending")
    work = dict(runId=a.run, revisionId=a.revision, head=1, continuationId=continuation,
                kind="ACTIVITY", targetId=target, dueAtUnixMs=None)
    require(pending[:4] == ("check", 1, "READY", None)
            and same_json(decode(pending[4]), work), "Rust work")


def blood(db, a, schema):
    version, size, base, extra = PROFILES[a.schema]
    require(one(db, "PRAGMA application_id") == (1464222257,)
            and one(db, "PRAGMA user_version") == (version,)
            and one(db, "PRAGMA page_size") == (size,)
            and one(db, "PRAGMA page_count")[0] >= base, "Blood version")
    catalog(db, {"binding", "authority", "acquisitions", "runs", "plans", "events",
                 "receipts", "cursors", "invocations", "work"}, extra, {"eligible"})
    pages = sorted(row[0] for row in db.execute("SELECT rootpage FROM sqlite_schema"))
    require(pages == list(range(2, base + 1))
            and one(db, "SELECT rootpage FROM sqlite_schema WHERE name='binding'") == (2,),
            "Blood root pages")
    require(one(db, "SELECT engine,app,revision,schema_id,phase FROM binding")
            == ("blood", a.app, a.revision, schema, "READY"), "Blood binding")
    require(one(db, "SELECT slot,state,epoch,session FROM authority") == (1, "IDLE", 1, None),
            "Blood authority")
    owner = one(db, "SELECT epoch,session,origin,predecessor,drain_id,release_id FROM acquisitions")
    require(owner[0] == 1 and owner[2:5] == ("OFFLINE", "ABSENT", None) and owner[1] != owner[5]
            and all(type(v) is str and re.fullmatch("[0-9a-f]{64}", v) for v in (owner[1], owner[5])),
            "Blood owner")
    require(one(db, "SELECT run,app,revision,head FROM runs") == (a.run, a.app, a.revision, 1)
            and one(db, "SELECT run,plan FROM plans") == (a.run, a.plan), "Blood scope")
    row = one(db, "SELECT run,seq,txn,kind,epoch,session,step,ordinal,body,seal,observed FROM events")
    require(observed_ms(row[10]), "Blood observation time")
    require(row[:8] == (a.run, 1, 1, "ADMITTED", 1, owner[1], "capture", 0)
            and same_json(decode(row[8]), a.body), "Blood admission")
    receipt = one(db, "SELECT run,name,workflow,plan,epoch,session,session_digest,event_seal,"
                      "input,caller FROM receipts")
    require(receipt[:8] == (a.run, "check", "check", a.plan, 1, owner[1], sha(owner[1].encode()), row[9])
            and same_json(decode(receipt[8]), a.body["input"])
            and same_json(decode(receipt[9]), a.body["caller"]),
            "Blood receipt")
    cursor = one(db, "SELECT run,head,plan,continuation,step,ordinal,status,run_status,"
                     "invocation_status,disposition FROM cursors")
    require(cursor[:3] == (a.run, 1, a.plan) and cursor[4:] == (
        "capture", 0, "READY", "RUNNING", "RUNNABLE", "ACTIVITY_RUNNABLE"), "Blood cursor")
    inv = one(db, "SELECT run,invocation,activity,step,ordinal,continuation,status,generation,"
                  "input FROM invocations")
    require(all(type(v) is str and v for v in (cursor[3], inv[1])), "Blood work identity")
    require(same_json(decode(inv[8]), a.body["input"]), "Blood invocation input")
    require(inv[0] == a.run and inv[2:8] == ("capture", "capture", 0, cursor[3], "RUNNABLE", 0)
            and one(db, "SELECT run,app,revision,head,continuation,kind,target,due FROM work")
            == (a.run, a.app, a.revision, 1, cursor[3], "ACTIVITY", inv[1], None), "Blood work")


def check(files, a, schema):
    is_rust = a.engine == "rust"
    expected = {LEDGER, MARKER, "portable-rust", "portable-rust/attempts"} if is_rust else {BLOOD}
    require(files.keys() == expected and (not is_rust or (
        files["portable-rust"] is None and files["portable-rust/attempts"] is None)), "root members")
    image = files[LEDGER if is_rust else BLOOD]
    try:
        with detached(image) as db:
            if is_rust:
                rust(db, files[MARKER], a, schema)
            else:
                blood(db, a, schema)
            page, = one(db, "SELECT rootpage FROM sqlite_schema WHERE name='binding'")
            size, = one(db, "PRAGMA page_size")
    except (KeyError, IndexError, TypeError, sqlite3.Error) as error:
        raise ValueError("invalid admission image") from error
    start = (page - 1) * size
    require(image[start] == 13, "binding must be a table leaf")
    return start, start + size


def variants(files, a):
    """Edit only the schema token on the binding leaf (and Rust's duplicate)."""
    start, end = check(files, a, a.schema)
    key = LEDGER if a.engine == "rust" else BLOOD
    image = files[key]
    leaf = image[start:end]
    old, new = a.schema.encode(), a.wrong.encode()
    require(old != new and len(old) == len(new) and leaf.count(old) == 1, "schema token")
    wrong = files | {key: image[:start] + leaf.replace(old, new) + image[end:]}
    if key == LEDGER:
        marker = files[MARKER]
        require(marker.count(old) == 1 and marker.endswith(b'"state":"ready"}'), "marker extent")
        wrong[MARKER] = marker.replace(old, new)
        partial = files | {MARKER: marker[:-3]}  # ends inside the state string
    else:
        require(leaf.endswith(old + b"READY"), "binding extent")
        # The Blood marker is the complete catalog + binding pages. Losing
        # only the database tail after both pages would be a different defect.
        partial = files | {key: image[:end - 1]}
    check(wrong, a, a.wrong)
    return {"other-schema": wrong, "partial-marker": partial}
