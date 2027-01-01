"""Controlled offline images for the producer tests only. No engine or trial results."""

from contextlib import closing
import hashlib
import json
import sqlite3


RUST_SESSION = "a" * 32
RUST_NONCE = "b" * 32


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def selection(schema, path):
    rust = schema == "rust-portable-1"
    return dict(engine="rust" if rust else "blood", schema=schema, app="steady-file",
                revision="wrv1_" + ("A" if rust else "E") * 43,
                run="wfr_" + "B" * 42 + "A", plan="wfp_" + "C" * 42 + "A", path=str(path))


def image(a, mutation=None, parameters=()):
    body = dict(name="check", workflowId="check", planId=a["plan"],
                caller=dict(metadata={}), input=dict(path=a["path"]))
    with closing(sqlite3.connect(":memory:")) as db:
        if a["engine"] == "rust":
            marker = rust(db, a, body)
        else:
            blood(db, a, body)
        if mutation:
            db.execute(mutation, parameters)
        db.commit()
        raw = db.serialize()
    if a["engine"] == "rust":
        return {"portable-rust": None, "portable-rust/attempts": None,
                "portable-rust/binding": marker, "portable-rust/ledger": raw}
    return {"blood.sqlite3": raw}


def rust(db, a, body):
    # Only columns needed by the input adapter. The gate supplies the real
    # checked prefix, including the engine's private seal and full definition.
    db.executescript("""
        PRAGMA page_size=4096;
        PRAGMA application_id=1464881744;
        PRAGMA user_version=103;
        CREATE TABLE destination(slot,store_id);
        CREATE TABLE runs(name TEXT PRIMARY KEY,request);
        CREATE TABLE authority(slot INTEGER PRIMARY KEY,revision,epoch,mode,owner,session);
        CREATE TABLE events(name,seq,epoch,step,observed_ms,event,private,transcript,chain);
        CREATE TABLE pending(name,seq,phase,due_ms,work);
        CREATE TABLE deliveries(delivery_id);
        CREATE TABLE writers(name,writer_group);
        CREATE TABLE cancellations(run_id);
        CREATE TABLE binding(slot INTEGER PRIMARY KEY,identity TEXT);
        CREATE TABLE drain_requests(epoch);
        CREATE TABLE worker_releases(epoch);
        CREATE TABLE projections(name,data,chain);
        CREATE INDEX pending_by_phase ON pending(phase,due_ms);
        CREATE UNIQUE INDEX held_writer ON writers(writer_group);
        CREATE INDEX uncertain_attempts ON events(name,seq);
    """)
    sql = db.execute("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name")
    catalog = digest(b"\0".join(row[0].encode() for row in sql))
    store = dict(engine="rust", schema=a["schema"], appId=a["app"], revisionId=a["revision"])
    db.execute("INSERT INTO binding VALUES(1,?)", (encode(store),))
    db.execute("INSERT INTO authority VALUES(1,?,1,'IDLE',NULL,NULL)", (a["revision"],))
    scope = dict(appId=a["app"], revisionId=a["revision"], runId=a["run"])
    invocation = dict(invocationId="capture-id", activityId="capture", stepId="capture",
                      status="RUNNABLE", generation=0, input=body["input"])
    request = dict(scope, workflowId="check", planId=a["plan"], input=body["input"],
                   steps=[dict(invocationId="capture-id")])
    db.execute("INSERT INTO runs VALUES('check',?)", (encode(request),))
    event = dict(sequence=1, transaction=1, type="ADMITTED", observedAtUnixMs=123,
                 epoch=1, stepId="capture", stepIndex=0, body=body)
    private = dict(action="Admit", session=RUST_SESSION, nonce=RUST_NONCE, store=store)
    db.execute("INSERT INTO events VALUES('check',1,1,0,123,?,?,X'','sample')",
               (encode(event), encode(private)))
    current = dict(status="READY", runStatus="RUNNING", invocationStatus="RUNNABLE",
                   stepId="capture", stepIndex=0)
    receipt = dict(name="check", workflowId="check", input=body["input"], caller=body["caller"],
                   admissionSessionDigest=digest(RUST_SESSION.encode()), admissionEpoch=1)
    projection = dict(scope=scope, planId=a["plan"], head=1, receipt=receipt, attempts=[],
                      invocations=[invocation], outputs=[], timer=None,
                      cursor=dict(current=current, continuationId="first", disposition="ACTIVITY_RUNNABLE"))
    db.execute("INSERT INTO projections VALUES('check',?,'sample')", (encode(projection),))
    work = dict(runId=a["run"], revisionId=a["revision"], head=1, kind="ACTIVITY",
                continuationId="first", targetId="capture-id", dueAtUnixMs=None)
    db.execute("INSERT INTO pending VALUES('check',1,'READY',NULL,?)", (encode(work),))
    return encode(dict(identity=store, schemaDigest=catalog, state="ready")).encode()


def blood(db, a, body):
    # Mirror the physical roots, including implicit indexes and page-two binding.
    transitions = a["schema"] == "blood.m1.3"
    db.execute("PRAGMA page_size=8192" if transitions else "PRAGMA page_size=4096")
    db.execute("PRAGMA user_version=3" if transitions else "PRAGMA user_version=2")
    db.executescript("""
        PRAGMA application_id=1464222257;
        CREATE TABLE binding(engine TEXT,app TEXT,revision TEXT,schema_id TEXT,phase TEXT) STRICT;
        CREATE TABLE authority(slot INTEGER PRIMARY KEY,state,epoch,session);
        CREATE TABLE acquisitions(epoch INTEGER PRIMARY KEY,session UNIQUE,origin,predecessor,drain_id,release_id);
        CREATE TABLE runs(run TEXT PRIMARY KEY,app,revision,head);
        CREATE TABLE plans(run TEXT PRIMARY KEY,plan,definition);
        CREATE TABLE events(run,seq,txn,kind,observed,epoch,session,step,ordinal,body,seal,PRIMARY KEY(run,seq));
        CREATE TABLE receipts(run TEXT PRIMARY KEY,name UNIQUE,workflow,plan,input,caller,epoch,session,
                              session_digest,event_seal,request,admission_id);
        CREATE TABLE cursors(run TEXT PRIMARY KEY,head,plan,continuation,step,ordinal,status,
                             run_status,invocation_status,disposition);
        CREATE TABLE invocations(run,invocation,activity,step,ordinal,continuation,input,digest,
                                 status,generation,PRIMARY KEY(run,invocation));
        CREATE TABLE work(run TEXT PRIMARY KEY,app,revision,head,continuation,kind,target,due);
        CREATE INDEX eligible ON work(app,revision,kind,due,run);
    """)
    if transitions:
        for name in ("attempts", "settlements", "timers", "outputs"):
            db.execute(f"CREATE TABLE {name}(run TEXT PRIMARY KEY)")
    run, plan, session = a["run"], a["plan"], "b"*64
    db.execute("INSERT INTO binding VALUES('blood',?,?,?,'READY')", (a["app"], a["revision"], a["schema"]))
    db.execute("INSERT INTO authority VALUES(1,'IDLE',1,NULL)")
    db.execute("INSERT INTO acquisitions VALUES(1,?,'OFFLINE','ABSENT',NULL,?)", (session, "c"*64))
    db.execute("INSERT INTO runs VALUES(?,?,?,1)", (run, a["app"], a["revision"]))
    db.execute("INSERT INTO plans VALUES(?,?,'{}')", (run, plan))
    db.execute("INSERT INTO events VALUES(?,1,1,'ADMITTED',123,1,?,'capture',0,?,'sample')",
               (run, session, encode(body)))
    db.execute("INSERT INTO receipts VALUES(?,'check','check',?,?,?,1,?,?,'sample','{}','id')",
               (run, plan, encode(body["input"]), encode(body["caller"]), session, digest(session.encode())))
    db.execute("INSERT INTO cursors VALUES(?,1,?,'first','capture',0,'READY','RUNNING',"
               "'RUNNABLE','ACTIVITY_RUNNABLE')", (run, plan))
    db.execute("INSERT INTO invocations VALUES(?,'capture-id','capture','capture',0,'first',"
               "?,'sample','RUNNABLE',0)", (run, encode(body["input"])))
    db.execute("INSERT INTO work VALUES(?,?,?,1,'first','ACTIVITY','capture-id',NULL)",
               (run, a["app"], a["revision"]))
