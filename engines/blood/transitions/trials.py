"""Private operation-level Linux controls. Never print rows, frames or tokens."""

from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import os
import re
import select
import shutil
import sqlite3
import struct
import subprocess
import sys
import tarfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "ledger"))
from trials import (CONTRACT, DB, ENGINE, PIN, Fixture, await_denial, check_bundle, contents, digest,
                    directory_lock, encode, go, identity, ids, kill, lock, paused, private, result)
from holds import MAGIC, blocker, fault, instrument, reserved_by, rollback_blocker

S = 1700000000000
D = S + 2000
PAUSE = 3000  # the optional second timer
MAX_SAFE = 2**53 - 1
MAX_REQUEST = 983040  # canonical {input,caller} bytes
LIMIT = 30
SCHEMA = "blood.m1.3"
PAGE = 8192
RECORD = struct.Struct(f">I{PAGE}sI")
FILES = json.loads((CONTRACT / "timer-replay-01.json").read_bytes())["files"]


def checked(mode, p, out, err, error=None):
    # Report fixed classifications only. In particular no witness stderr.
    safe = ("STALE_EPOCH", "INTEGRITY", "WRONG_STORE", "IO", "CONTROL", "OWNER_ACTIVE",
            "NOT_FOUND", "CLOCK_BEHIND", "foreign-attempt")
    actual = next((v for v in safe if err == (v + "\n").encode()), "other")
    assert p.returncode == int(error is not None), (mode, p.returncode, actual, len(out), len(err))
    assert err == ((error + "\n").encode() if error else b""), (mode, error, actual)
    assert not error or not out, mode
    return out.decode().strip()


def sync_parent(path):
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Case:
    def __init__(self, base, variant="handler", engine=ENGINE, path=None, delay=2000, extra_runtime=(), pause=None,
                 plan=None):
        self.base = base
        self.root = private(base / "root")
        self.witness = private(base / "witness")
        for name in ("init", "entries", "synced", "wire"):
            (self.witness / name).touch(mode=0o600)
        self.path = path or base / "input"
        self.write("A")
        stage = private(base / "stage")
        self.engine = stage / "engine"
        self.db = self.root / DB
        spec = json.loads((CONTRACT / "descriptor.json").read_bytes())
        spec["engine"] = "blood"
        steps = spec["contract"]["workflows"]["check"]["steps"]
        steps[1]["delayMs"] = delay
        if pause is not None:
            steps.insert(pause, dict(id="pause", kind="timer", delayMs=PAUSE))
        if plan is not None:
            plan(steps)
        control = HERE.parent / "guard/fixtures/control.go"
        source = dict(logs=control, request=control, sized=HERE / "fixtures/sized.go").get(
            variant, CONTRACT / "driver/witness.go")
        runtime = [HERE.parent / "ledger/lib", HERE.parent / "guard/lib", HERE / "lib", HERE / "probe",
                   *extra_runtime]
        if engine.name == "observer":
            runtime.extend([HERE.parent / "guard/observe", HERE / "observe", HERE / "armed"])
        elif engine.name == "instrumented":
            runtime.append(HERE.parent / "ledger/probe/faults.c")
        elif engine.name == "attempts":
            runtime.append(HERE / "fixtures/attempt.c")
        spec["inputs"].update(
            source=digest(encode([variant, digest(source.read_bytes())]).encode()),
            runtime=lock(*runtime),
            loader=lock(HERE.parent / "stage/lib", HERE / "workspace.blood", HERE / "build.sh"),
            dependencies=lock(HERE.parent / "codec/lib", Path.cwd() / "experiments/blood-runtime/toolchain/lock.sh"),
        )
        programs = {"engine": engine, "handler": ENGINE.with_name(variant)}
        for name, program in programs.items():
            data = program.read_bytes()
            spec["payloads"][name] = dict(bytes=len(data), sha256=digest(data))
        self.spec = spec
        descriptor = encode(spec).encode()
        trusted = digest(descriptor)
        for name, program in programs.items():
            shutil.copyfile(program, stage / name)
            (stage / name).chmod(0o500)
        pin = stage / "descriptor.json"
        pin.write_bytes(descriptor)
        pin.chmod(0o400)
        self.env = {PIN: trusted, "WHARFIE_PORTABLE_DESCRIPTOR": str(pin),
                    "WHARFIE_DATA_ROOT": str(self.root), "WHARFIE_SETTING_WITNESS": str(self.witness)}

    def write(self, name):
        temporary = self.base / "new"
        raw = FILES[name]["utf8"].encode()
        assert len(raw) == FILES[name]["bytes"] and digest(raw) == FILES[name]["sha256"]
        with temporary.open("xb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.path)
        sync_parent(self.path)

    def call(self, mode, arg=S, *, error=None):
        p = subprocess.run([self.engine, mode, str(arg)], env=self.env, capture_output=True, timeout=LIMIT)
        return checked(mode, p, p.stdout, p.stderr, error)

    def refused(self, mode, arg=S, error="STALE_EPOCH"):
        before = contents(self.root)
        self.call(mode, arg, error=error)
        assert contents(self.root) == before, mode

    def command(self, root, mode, *, arg):
        # The #526 test-only linker wrapper consumes this argv and environment.
        assert root == self.root
        return [self.engine, mode, str(arg)], self.env

    def rows(self, sql):
        with closing(sqlite3.connect(f"file:{self.db}?mode=ro&immutable=1", uri=True)) as db:
            return db.execute(sql).fetchall()

    def reader(self, *args, data=b"", error=None):
        p = subprocess.run([ENGINE.with_name("reader"), *args], input=data, env=self.env,
                           capture_output=True, timeout=LIMIT)
        return checked("reader", p, p.stdout, p.stderr, error)

    def snapshot(self):
        obs = json.loads(self.reader())
        assert set(obs) == {"observationVersion", "store", "authority", "runs", "work", "holds"}
        assert obs["observationVersion"] == 1 and obs["holds"] == []
        [run] = obs["runs"]
        assert set(run) == {"scope", "planId", "definition", "receipt", "head", "events",
                            "cursor", "invocations", "attempts", "timer", "outputs"}
        app, revision, key, plan, _, _ = ids(self.spec)
        assert obs["store"] == dict(engine="blood", appId=app, revisionId=revision, schema=SCHEMA)
        assert run["scope"] == dict(appId=app, revisionId=revision, runId=key)
        assert run["planId"] == plan and run["definition"] == self.spec["contract"]["workflows"]["check"]
        [(state, epoch, token)] = self.rows("SELECT state,epoch,session FROM authority")
        assert obs["authority"] == dict(state=state, epoch=epoch, sessionDigest=digest(token.encode()) if token else None)
        [(session,)] = self.rows("SELECT session FROM receipts")
        assert run["receipt"] == dict(name="check", workflowId="check", admissionEpoch=1,
                                     admissionSessionDigest=digest(session.encode()), input=dict(path=str(self.path)),
                                     caller=dict(metadata={}))
        assert run["events"] == [dict(sequence=seq, transaction=txn, type=kind, observedAtUnixMs=now,
                                      epoch=epoch, stepId=step, stepIndex=ordinal, body=json.loads(body))
                                 for seq, txn, kind, now, epoch, step, ordinal, body in self.rows(
                                     "SELECT seq,txn,kind,observed,epoch,step,ordinal,body FROM events ORDER BY rowid")]
        assert run["head"] == len(run["events"])
        assert obs["work"] == [dict(runId=rid, revisionId=rev, head=head, continuationId=cont, kind=kind,
                                    targetId=target, dueAtUnixMs=due)
                               for rid, _, rev, head, cont, kind, target, due in self.rows("SELECT * FROM work")]
        public = json.loads(self.call("show"))
        assert public["current"] == run["cursor"]["current"]
        assert public["authority"] == dict(state=state, epoch=epoch)
        assert public["scope"] == run["scope"]
        timer = run["timer"]
        expected = None if public["current"]["status"] != "WAITING" else {
            "timerId": timer["timerId"], "dueAtUnixMs": timer["dueAtUnixMs"]}
        assert public["timer"] == expected
        output = json.loads(self.call("output"))
        assert output["outputs"] == run["outputs"] and output["scope"] == run["scope"]
        assert output["snapshot"] == dict(runKind="workflow", status=public["current"]["runStatus"],
                                          lastSequence=run["head"])
        assert output["authority"] == "none" and output["authoritative"] is False
        assert output["integrity"] == {"verified": True} and output["disclosure"] == "application-sensitive-unredacted"
        for private_value in [session, token, digest(session.encode()), *[r[0] for r in self.rows("SELECT fence FROM attempts")]]:
            if private_value:
                assert private_value not in encode([public, output])
        return run

    def admit(self):
        start = json.loads(self.call("admit", encode(dict(path=str(self.path)))))
        assert set(start) == {"kind", "schemaVersion", "scope", "name", "workflowId", "replayed", "current"}
        assert start["kind"] == "wharfie.portable.start" and start["name"] == start["workflowId"] == "check"
        assert start["current"] == json.loads(self.call("show"))["current"]
        return f"{encode(start['replayed'])} {start['current']['status']}"

    def ready(self):
        assert self.admit() == "false READY"
        assert self.call("acquire") == "ACTIVE 2"
        assert self.call("work") == "ACTIVITY 1 -1"

    def waiting(self):
        self.ready()
        assert self.call("run") == "WAITING 4"
        assert self.call("work") == f"TIMER 4 {D}"
        assert self.snapshot()["timer"] == dict(timerId=self.rows("SELECT timer FROM timers")[0][0],
                                               scheduledAtUnixMs=S, dueAtUnixMs=D, firedAtUnixMs=None)
        assert not list((self.root / "guard").iterdir())

    @contextmanager
    def stopped(self, mode, now, trace=None):
        command = [ENGINE.with_name("reader"), "warm"] if mode == "reader" else [self.engine, mode, str(now)]
        if trace is not None:
            command = [shutil.which("strace"), "--kill-on-exit", "-qq", "-yy", "-e", "trace=fcntl",
                       "-o", f"/dev/fd/{trace}", *command]
        p = subprocess.Popen(command, env=self.env, pass_fds=() if trace is None else (trace,),
                             stdout=subprocess.PIPE, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            assert select.select([p.stdout], [], [], LIMIT)[0], (mode, "timeout")
            if p.stdout.read(1) != b"+":
                checked(mode, p, *p.communicate(timeout=LIMIT))
                raise AssertionError((mode, "missed pause"))

            yield p
            assert p.poll() is not None
        finally:
            if p.poll() is None:
                p.kill()
                p.communicate(timeout=LIMIT)

    @contextmanager
    def paused(self, mode, now=S):
        with self.stopped(mode, now) as p:
            def resume(error=None, kill=False):
                if kill:
                    p.kill()
                    assert p.communicate(timeout=LIMIT) == (b"", b"") and p.returncode == -9
                    return
                return checked(mode, p, *p.communicate(b"G", timeout=LIMIT), error)

            yield resume


def success(c):
    assert json.loads(c.reader()) == dict(observationVersion=1, store=None, authority=None, runs=[], work=[], holds=[])
    c.waiting()
    assert c.rows("PRAGMA user_version") == [(3,)]
    assert c.rows("PRAGMA page_size") == [(8192,)]
    assert c.rows("SELECT count(*) FROM sqlite_schema WHERE type='table'") == [(14,)]
    assert c.rows("SELECT schema_id FROM binding") == [(SCHEMA,)]
    assert c.rows("SELECT scheduled,due,fired FROM timers") == [(S, D, None)]
    c.write("B")
    assert c.call("replace", D - 1) == "ACTIVE 3"
    before = c.db.read_bytes()
    c.call("fire", D - 1, error="STALE_EPOCH")
    assert c.db.read_bytes() == before
    c.call("fire", D)
    assert c.call("work", D) == "ACTIVITY 5 -1"
    assert c.call("replace", D) == "ACTIVE 4"
    assert c.call("run", D) == "COMPLETED 8"
    assert c.call("work") == "EMPTY 0 -1"
    assert c.rows("SELECT scheduled,due,fired FROM timers") == [(S, D, D)]
    assert c.rows("SELECT seq,txn,kind FROM events ORDER BY rowid") == [
        (i, i, kind) for i, kind in enumerate(("ADMITTED", "CLAIMED", "STARTED", "COMPLETED",
                                              "TIMER_FIRED", "CLAIMED", "STARTED", "COMPLETED"), 1)]
    assert c.rows("SELECT epoch,generation,status FROM attempts ORDER BY rowid") == [
        (2, 1, "COMPLETED"), (4, 1, "COMPLETED")]
    assert c.rows("SELECT count(DISTINCT fence) FROM attempts") == [(2,)]
    assert c.rows("SELECT count(*) FROM settlements") == [(2,)]
    wire = (c.witness / "wire").read_bytes()
    assert b"".join(r[0] for r in c.rows("SELECT transcript FROM settlements ORDER BY rowid")) == wire
    assert (c.witness / "synced").read_bytes() == b"\1\1"
    c.call("drain", 4)
    c.call("finish")
    c.path.unlink()
    sync_parent(c.path)
    assert c.admit() == "true COMPLETED"
    assert c.call("inspect") == "COMPLETED 8 IDLE 4"
    assert c.rows("SELECT run,plan FROM receipts") == [ids(c.spec)[2:4]]
    run = c.snapshot()
    original, current = [dict(path=str(c.path), bytes=6, sha256=FILES[name]["sha256"]) for name in ("A", "B")]
    result = dict(original=original, current=current, stable=False)
    values = [original, dict(scheduledAt=S, dueAt=D, firedAt=D), result]
    assert run["outputs"] == [dict(stepId=step, stepIndex=i, value=values[i])
                              for i, step in enumerate(["capture", "wait", "verify"])]
    assert json.loads(c.call("output"))["terminal"] == dict(type="completed", result=result)
    assert run["invocations"][1]["input"] == original
    assert run["timer"]["firedAtUnixMs"] == D
    for a, (raw, start, frames, terminal, exit_info) in zip(run["attempts"], c.rows(
            "SELECT transcript,start_digest,frames_digest,terminal_digest,exit FROM settlements ORDER BY rowid"), strict=True):
        assert a["startDigest"] == start and a["settlement"] == dict(json.loads(exit_info), startDigest=start,
                                                                      framesDigest=frames, terminalDigest=terminal)
        length = int.from_bytes(raw[:4], "big")
        first = json.loads(raw[4:4 + length])
        first["fenceDigest"] = digest(first.pop("fencingToken").encode())
        last = json.loads(raw[8 + length:])
        assert digest(encode(first).encode()) == start and digest(encode(last).encode()) == terminal
        assert digest(encode([last]).encode()) == frames


def recovery(c):
    c.ready()
    with c.paused("claimed") as resume:
        assert c.call("inspect") == "CLAIMED 2 ACTIVE 2"
        assert c.snapshot()["attempts"][0]["startDigest"] is None
        resume(kill=True)
    assert c.call("replace") == "ACTIVE 3"
    assert c.call("inspect") == "READY 3 ACTIVE 3"
    assert c.call("run") == "WAITING 6"
    assert c.rows("SELECT generation,status,start IS NULL FROM attempts ORDER BY rowid") == [
        (1, "ABANDONED", 1), (2, "COMPLETED", 0)]
    assert (c.witness / "synced").read_bytes() == b"\1"


def admit_named(c, name):
    mode = "peer" if name == "peer" else "admit"
    doc = json.loads(c.call(mode, encode(dict(path=str(c.path)))))
    assert doc["name"] == name and not doc["replayed"] and doc["current"]["status"] == "READY"
    assert doc["scope"]["runId"] == ids(c.spec, name)[2]
    return doc


def paired(c, first, second):
    # Compare both runs in receipt order, including the live admission's
    # original session even after a different worker takes over.
    before = contents(c.root)
    obs = json.loads(c.reader())
    assert contents(c.root) == before
    assert obs["observationVersion"] == 1 and obs["holds"] == []
    [(state, epoch, token)] = c.rows("SELECT state,epoch,session FROM authority")
    assert obs["authority"] == dict(state=state, epoch=epoch, sessionDigest=digest(token.encode()) if token else None)
    rows = c.rows("SELECT r.session,c.status,c.head,c.continuation FROM receipts r "
                  "JOIN cursors c ON c.run=r.run ORDER BY r.rowid")
    for i, (name, run, row) in enumerate(zip((first, second), obs["runs"], rows, strict=True), 1):
        session, status, head, cont = row
        app, revision, key, plan, _, invocation = ids(c.spec, name)
        assert run["scope"] == dict(appId=app, revisionId=revision, runId=key) and run["planId"] == plan
        assert run["receipt"] == dict(name=name, workflowId="check", admissionEpoch=i,
                                      admissionSessionDigest=digest(session.encode()), input=dict(path=str(c.path)),
                                      caller=dict(metadata={}))
        assert run["cursor"]["current"]["status"] == status and run["cursor"]["continuationId"] == cont
        assert run["head"] == head == len(run["events"]) and run["events"][0]["body"]["name"] == name
        assert run["invocations"][0]["invocationId"] == invocation
        assert all(a["invocationId"] == invocation for a in run["attempts"])
    assert obs["work"] == [dict(runId=rid, revisionId=rev, head=head, continuationId=cont, kind=kind,
                                targetId=target, dueAtUnixMs=due)
                           for rid, _, rev, head, cont, kind, target, due in c.rows("SELECT * FROM work ORDER BY rowid")]
    return obs["runs"]


def occupied(c, mode):
    c.ready()
    with c.paused(mode) as resume:
        prior = c.snapshot()
        peer = admit_named(c, "peer")
        assert c.rows("SELECT r.name,r.epoch,r.session=a.session,w.kind,w.head FROM receipts r "
                      "JOIN work w ON w.run=r.run CROSS JOIN authority a ORDER BY w.kind") == [
            ("peer", 2, 1, "ACTIVITY", 1), ("check", 1, 0, "RECOVERY", 2 if mode == "claimed" else 3)]
        current, queued = paired(c, "check", "peer")
        assert current == prior and queued["head"] == 1 and not queued["attempts"]
        c.refused("work")
        assert not (c.witness / "init").read_bytes()
        with c.paused("active-drain") as worker:
            c.call("drain", 2)
            assert c.call("work") == "DRAINING 0 -1"
            c.refused("finish")
            before = contents(c.root)
            worker("STALE_EPOCH")  # retained ACTIVE can poll, but the slot is occupied
            assert contents(c.root) == before
        assert resume() == "WAITING 4"
    c.call("finish")
    assert c.call("acquire") == "ACTIVE 3"
    assert c.call("work") == "ACTIVITY 1 -1"
    assert c.rows("SELECT run FROM work WHERE kind='ACTIVITY'") == [(peer["scope"]["runId"],)]
    with c.paused("active-drain") as worker:
        c.call("drain", 3)
        assert worker() == ""  # same ACTIVE capability polls DRAINING and releases
    assert c.call("inspect") == "WAITING 4 IDLE 3"
    settled, pending = paired(c, "check", "peer")
    assert pending == queued and settled["timer"]["dueAtUnixMs"] == D
    assert (c.witness / "synced").read_bytes() == b"\1"


def occupied_candidate(c, operation, slot):
    # Poll while there is just one run. A later admission is then selected
    # ahead of this candidate: by run ID for two activities, or for a timer
    # by another sample from before it was due.
    if operation == "claim":
        first, second = sorted(("check", "peer"), key=lambda name: ids(c.spec, name)[2], reverse=True)
        admit_named(c, first)
        assert c.call("acquire") == "ACTIVE 2"
        cut, candidate = "prepared", "ACTIVITY 1 -1"
    else:
        first, second = "check", "peer"
        c.waiting()
        cut, candidate = "eligible", f"TIMER 4 {D}"
    assert c.call("work") == candidate
    [original] = json.loads(c.reader())["runs"]
    [work] = c.rows("SELECT * FROM work")
    owner = c.rows("SELECT * FROM authority")
    witness = contents(c.witness)
    with c.paused(cut, D) as retained:
        admit_named(c, second)
        with c.paused(slot, S) as displaced:
            waiting, busy = paired(c, first, second)
            assert waiting == original and busy["cursor"]["current"]["status"] == slot.upper()
            assert c.rows("SELECT r.name,w.kind FROM receipts r JOIN work w ON w.run=r.run ORDER BY r.rowid") == [
                (first, "ACTIVITY" if operation == "claim" else "TIMER"), (second, "RECOVERY")]
            # The token, target, head and eligibility are all still valid.
            # Only the other run's RECOVERY row can fence this mutation.
            assert c.rows("SELECT * FROM authority") == owner and work in c.rows("SELECT * FROM work")
            before = contents(c.root)[DB]
            retained("STALE_EPOCH")
            assert contents(c.root)[DB] == before and not (c.root / (DB + "-journal")).exists()
            assert c.call("replace", D) == "ACTIVE 3"
            before = contents(c.root)[DB]
            displaced("STALE_EPOCH")
            assert contents(c.root)[DB] == before and not (c.root / (DB + "-journal")).exists()
    unchanged, recovered = paired(c, first, second)
    assert unchanged == original and work in c.rows("SELECT * FROM work")
    assert recovered["events"][:-1] == busy["events"]
    event = recovered["events"][-1]
    assert event["type"] == "ABANDONED" and event["epoch"] == 3 and event["body"]["started"] == (slot == "started")
    assert contents(c.witness) == witness and not list((c.root / "guard").iterdir())
    if slot == "claimed":
        assert recovered["cursor"]["current"]["status"] == "READY" and c.call("work") == "ACTIVITY 3 -1"
    else:
        assert recovered["cursor"]["current"]["status"] == "UNCERTAIN" and c.call("work") == candidate
        if operation == "claim":
            assert c.call("run", D) == "WAITING 4"
        else:
            c.call("fire", D)
            assert c.rows("SELECT fired FROM timers") == [(D,)]


def published(c):
    assert c.call("publish", encode(dict(path=str(c.path)))) == ""
    app, revision, *_ = ids(c.spec)
    before = contents(c.root)
    assert json.loads(c.reader()) == dict(observationVersion=1, authority=None, runs=[], work=[], holds=[],
                                          store=dict(engine="blood", appId=app, revisionId=revision, schema=SCHEMA))
    assert contents(c.root) == before
    c.refused("acquire", error="NOT_FOUND")
    c.refused("replace-at", 1)
    c.refused("drain", 1)
    c.refused("finish")
    assert c.admit() == "false READY"
    assert c.call("inspect") == "READY 1 IDLE 1"


def due_timer(c):
    # One run waits while another is runnable throughout. Only the sample
    # decides which goes first.
    c.waiting()
    key, peer = ids(c.spec)[2], admit_named(c, "peer")["scope"]["runId"]
    for now in (S, D - 1):
        assert c.call("work", now) == "ACTIVITY 1 -1"
    for now in (D, D + 1):
        assert c.call("work", now) == f"TIMER 4 {D}"
    c.refused("stepped", D)  # due when polled, fired with a sample before it
    assert c.call("work", D - 1) == "ACTIVITY 1 -1"
    c.call("fire", D)
    assert c.rows("SELECT run,fired FROM timers") == [(key, D)]
    assert c.rows("SELECT run,status,head FROM cursors ORDER BY rowid") == [(key, "READY", 5), (peer, "READY", 1)]
    assert sorted(c.rows("SELECT run,kind,head FROM work")) == sorted([(key, "ACTIVITY", 5), (peer, "ACTIVITY", 1)])


def future_timer(c):
    c.waiting()
    key, peer = ids(c.spec)[2], admit_named(c, "peer")["scope"]["runId"]
    assert c.call("run", D - 1) == "WAITING 4"
    later = D - 1 + (D - S)
    assert c.rows("SELECT run,due,fired FROM timers ORDER BY rowid") == [(key, D, None), (peer, later, None)]
    # Nothing is runnable now. Poll still names the first timer to wait for.
    for now in (S, D - 1):
        assert c.call("work", now) == f"TIMER 4 {D}"
    c.refused("fire", D - 1)
    c.call("fire", D)
    assert c.call("work", D) == "ACTIVITY 5 -1"  # the other is still not due
    assert c.call("run", D) == "COMPLETED 8"
    assert c.call("work", D) == f"TIMER 4 {later}"


def overdue_timers(c):
    # The run with the larger ID is due first, against the ID order.
    first, second = sorted(("check", "peer"), key=lambda name: ids(c.spec, name)[2], reverse=True)
    keys = [ids(c.spec, name)[2] for name in (first, second)]
    admit_named(c, first)
    assert c.call("acquire") == "ACTIVE 2" and c.call("run", S) == "WAITING 4"
    admit_named(c, second)
    assert c.call("run", S + 1) == "WAITING 4"
    now = D + 1
    assert c.rows("SELECT run,due FROM timers ORDER BY rowid") == [(keys[0], D), (keys[1], now)]
    for sample in (S, now):
        assert c.call("work", sample) == f"TIMER 4 {D}"
    c.call("fire", now)
    assert c.rows("SELECT run,fired FROM timers ORDER BY rowid") == [(keys[0], now), (keys[1], None)]
    # The first run is runnable again. A timer due at this very sample ties
    # with it and still goes first.
    assert c.call("work", now) == f"TIMER 4 {now}"
    c.call("fire", now)
    assert c.rows("SELECT run,fired FROM timers ORDER BY rowid") == [(key, now) for key in keys]
    for _ in keys:
        assert c.call("run", now) == "COMPLETED 8"
    assert c.call("work", now) == "EMPTY 0 -1"


def authority_refusals(c):
    def lost(resume, error="STALE_EPOCH"):
        before = contents(c.root)
        resume(error)
        assert contents(c.root) == before

    assert c.admit() == "false READY"
    c.refused("replace-at", 1)
    c.refused("drain", 1)
    c.refused("finish")
    with c.paused("observed-acquire") as resume:
        assert c.call("acquire") == "ACTIVE 2"
        lost(resume, "OWNER_ACTIVE")
    c.refused("acquire", error="OWNER_ACTIVE")
    c.refused("finish")
    for epoch in (1, 3):
        c.refused("replace-at", epoch)
        c.refused("drain", epoch)
    c.refused("replace-session")
    c.refused("drain-session", 2)
    with c.paused("observed-drain", 2) as resume:
        assert c.call("replace") == "ACTIVE 3"
        lost(resume)
    with c.paused("observed") as resume:
        # Same predecessor epoch and session; only the state has changed.
        c.call("drain", 3)
        lost(resume)
    c.refused("acquire", error="OWNER_ACTIVE")
    c.refused("drain", 3)
    for epoch in (2, 4):
        c.refused("replace-at", epoch)
        c.refused("finish-at", epoch)
    c.refused("replace-session")
    c.refused("finish-session")
    with c.paused("observed-finish") as resume:
        assert c.call("replace") == "ACTIVE 4"
        c.call("drain", 4)
        lost(resume)
    c.call("finish")
    assert c.call("inspect") == "READY 1 IDLE 4"
    assert not c.snapshot()["attempts"]


def replaced(c, mode):
    c.ready()
    with c.paused(mode) as resume:
        assert c.call("inspect") == "STARTED 3 ACTIVE 2"
        assert c.snapshot()["attempts"][0]["startDigest"]
        c.call("drain", 2)
        c.call("finish", error="STALE_EPOCH")
        assert c.call("replace") == "ACTIVE 3"
        assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
        before = c.db.read_bytes()
        resume("STALE_EPOCH")
        assert c.db.read_bytes() == before
    assert c.rows("SELECT status,start IS NULL FROM attempts") == [("ABANDONED", 0)]
    assert c.rows("SELECT count(*) FROM settlements") == [(0,)]
    assert c.call("work") == "EMPTY 0 -1"
    assert (c.witness / "synced").read_bytes() == (b"" if mode == "started" else b"\1")
    c.call("drain", 3)
    c.call("finish")
    c.call("acquire")
    assert c.admit() == "true UNCERTAIN" and c.call("work") == "EMPTY 0 -1"
    assert c.snapshot()["attempts"][0]["settlement"] is None
    assert json.loads(c.call("output"))["terminal"] is None


def stale(c):
    c.ready()
    with c.paused("stale") as resume:
        assert c.call("inspect") == "STARTED 3 ACTIVE 2"
        assert c.rows("SELECT count(*) FROM settlements") == [(0,)]
        assert resume() == "WAITING 4"


def mismatches(c):
    c.ready()
    with c.paused("mismatches") as resume:
        assert c.call("inspect") == "STARTED 3 ACTIVE 2"
        assert c.rows("SELECT settlement FROM attempts") == [(None,)]
        assert not c.rows("SELECT * FROM settlements")
        assert resume() == "WAITING 4"
    assert c.rows("SELECT transcript FROM settlements") == [((c.witness / "wire").read_bytes(),)]
    assert c.snapshot()["attempts"][0]["settlement"] and (c.witness / "synced").read_bytes() == b"\1"


def candidates(c):
    c.waiting()
    before = contents(c.root)
    with c.paused("candidates", D) as resume:
        # The probe has already submitted each altered candidate at D.
        assert contents(c.root) == before and c.call("inspect") == "WAITING 4 ACTIVE 2"
        resume()
    assert c.call("inspect") == "READY 5 ACTIVE 2"
    assert c.rows("SELECT scheduled,due,fired FROM timers") == [(S, D, D)]


def altered(c):
    c.ready()
    assert c.call("altered") == ""
    assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 2"
    assert not (c.witness / "init").read_bytes() and not list((c.root / "guard").iterdir())
    [(start,)] = c.rows("SELECT start FROM attempts")
    assert json.loads(start)["input"] == dict(path=str(c.path))


def draining_owner(c):
    # The probe first acts with the DRAINING owner it can now observe. Every
    # other field is valid, including the epoch and the private session.
    c.ready()
    with c.paused("draining-settle") as resume:
        c.call("drain", 2)
        assert resume() == "WAITING 4"  # then the original ACTIVE ticket
    c.call("finish")
    assert c.call("acquire") == "ACTIVE 3"
    with c.paused("draining-fire", D) as resume:
        c.call("drain", 3)
        before = contents(c.root)
        resume()
        assert contents(c.root) == before
    assert c.call("inspect") == "WAITING 4 DRAINING 3"
    assert c.rows("SELECT fired FROM timers") == [(None,)]


def behind_poll(c):
    # Every timer fires at D + 1, then the clock reads D. The lower run ID
    # would be selected first, but its activity follows that fire.
    first, second = sorted(("check", "peer"), key=lambda name: ids(c.spec, name)[2])
    admit_named(c, first)
    assert c.call("acquire") == "ACTIVE 2" and c.call("run", S) == "WAITING 4"
    c.call("fire", D + 1)
    admit_named(c, second)
    assert c.call("work", D + 1) == "ACTIVITY 5 -1"
    assert c.call("work", D) == "ACTIVITY 1 -1"
    assert c.call("run", D) == "WAITING 4"  # the other run keeps going
    later = D + (D - S)
    assert c.call("work", D) == f"TIMER 4 {later}"
    assert c.call("work", D + 1) == "ACTIVITY 5 -1"
    assert c.call("run", D + 1) == "COMPLETED 8"
    assert c.rows("SELECT run,due,fired FROM timers ORDER BY rowid") == [
        (ids(c.spec, first)[2], D, D + 1), (ids(c.spec, second)[2], later, None)]


def behind_alone(c):
    c.waiting()
    c.call("fire", D + 1)
    assert c.call("work", D) == "EMPTY 0 -1"
    c.refused("run", D, error="CONTROL")  # the probe found nothing to claim
    assert c.call("work", D + 1) == "ACTIVITY 5 -1"
    assert c.call("run", D + 1) == "COMPLETED 8"


def behind_claim(c):
    c.waiting()
    c.call("fire", D + 1)
    before = contents(c.root)[DB]
    c.call("early-claim", D + 1, error="CLOCK_BEHIND")  # polled at D + 1, claimed at D
    assert contents(c.root)[DB] == before and not (c.root / (DB + "-journal")).exists()
    assert c.call("inspect") == "READY 5 ACTIVE 2"
    assert c.rows("SELECT generation FROM invocations WHERE ordinal=2") == [(0,)]
    assert c.call("run", D + 1) == "COMPLETED 8"
    assert c.rows("SELECT generation FROM invocations WHERE ordinal=2") == [(1,)]


def behind_start(c, takeover):
    c.waiting()
    c.call("fire", D + 1)
    with c.paused("backward", D + 1) as resume:
        assert c.call("inspect") == "CLAIMED 6 ACTIVE 2"
        if takeover:
            assert c.call("replace", D) == "ACTIVE 3"
        before = contents(c.root)[DB]
        # The start samples D. A lost slot must win over the early clock, or
        # a replaced worker would go on waiting.
        resume("STALE_EPOCH" if takeover else "CLOCK_BEHIND")
        assert contents(c.root)[DB] == before and not (c.root / (DB + "-journal")).exists()
    assert len((c.witness / "init").read_text().splitlines()) == 1
    if not takeover:
        assert c.rows("SELECT status,start FROM attempts WHERE rowid=2") == [("CLAIMED", None)]
        assert c.call("replace", D) == "ACTIVE 3"
    assert c.call("inspect") == "READY 7 ACTIVE 3"
    assert c.snapshot()["timer"]["firedAtUnixMs"] == D + 1
    assert c.call("work", D) == "EMPTY 0 -1"
    assert c.call("run", D + 1) == "COMPLETED 10"


def behind_history(c):
    # Replay applies the rule to STARTED alone. Before claim had this check,
    # a store could record CLAIMED ahead of the fire: that stays readable.
    c.waiting()
    c.call("fire", D + 1)
    with c.paused("started", D + 1) as resume:
        resume(kill=True)
    [(fire, *_), *rows] = c.rows("SELECT seal,kind,session,body FROM events WHERE seq>4 ORDER BY seq")
    [(start,)] = c.rows("SELECT start_digest FROM attempts WHERE rowid=2")

    def reseal(*times):
        previous, changes = fire, []
        for at, seq, extra, (seal, kind, session, body) in zip(times, (6, 7), ("", start), rows, strict=True):
            operation = seal.split(":")[0]
            fields = (previous, operation, str(seq), kind, str(at), "2", session, "verify", "2", body, extra)
            previous = operation + ":" + digest("\0".join(fields).encode())
            changes.append((at, previous, seq))
        return changes

    assert [seal for _, seal, _ in reseal(D + 1, D + 1)] == [row[0] for row in rows]
    change = "UPDATE events SET observed=?,seal=? WHERE seq=?"
    damage(c, [("early-start", change, reseal(D + 1, D)[1])])
    with closing(sqlite3.connect(c.db)) as conn:  # its only worker is dead
        for values in reseal(D, D + 1):
            assert conn.execute(change, values).rowcount == 1
        conn.commit()
    assert [event["observedAtUnixMs"] for event in c.snapshot()["events"][4:]] == [D + 1, D, D + 1]
    assert c.call("replace") == "ACTIVE 3"
    assert c.call("inspect") == "UNCERTAIN 8 ACTIVE 3"


def retried_start(c, mode, takeover=False):
    # The probe's start at D is refused once before this pause and again
    # after it. Then the same ticket starts at D + 1.
    c.waiting()
    c.call("fire", D + 1)
    with c.paused(mode, D + 1) as resume:
        assert c.call("inspect") == "CLAIMED 6 ACTIVE 2"
        assert c.rows("SELECT status,start FROM attempts WHERE rowid=2") == [("CLAIMED", None)]
        if takeover:
            assert c.call("replace", D + 1) == "ACTIVE 3"
            before = contents(c.root)[DB]
            resume("STALE_EPOCH")
            assert contents(c.root)[DB] == before
        else:
            if mode == "fresh-guard":
                c.call("drain", 2)  # the claimed slot may still finish
            assert resume() == "COMPLETED 8"
            if mode == "fresh-guard":
                c.call("finish")
    assert not list((c.root / "guard").iterdir())
    assert (c.witness / "synced").read_bytes() == (b"\1" if takeover else b"\1\1")
    if takeover:
        assert c.call("inspect") == "READY 7 ACTIVE 3"
        assert c.call("run", D + 1) == "COMPLETED 10"
    else:
        assert c.rows("SELECT observed FROM events WHERE kind='STARTED' ORDER BY rowid") == [(S,), (D + 1,)]
        assert c.rows("SELECT generation FROM invocations WHERE ordinal=2") == [(1,)]


def overflow_boundary(c, delta):
    due = 2**53 - 1 + delta
    observed = due - (D - S)
    c.ready()
    assert c.call("run", observed) == "WAITING 4"
    run = c.snapshot()
    [(timer,)] = c.rows("SELECT timer FROM timers")
    assert run["timer"] == dict(timerId=timer, scheduledAtUnixMs=observed, dueAtUnixMs=due, firedAtUnixMs=None)
    assert run["events"][-1]["body"]["timer"] == run["timer"]
    assert run["cursor"]["disposition"] == "TIMER_WAITING"
    assert run["cursor"]["current"] == dict(stepId="wait", stepIndex=1, status="WAITING",
                                            runStatus="RUNNING", invocationStatus=None)
    assert json.loads(c.call("output"))["terminal"] is None
    assert c.rows("SELECT head,continuation,kind,target,due FROM work") == [
        (4, run["cursor"]["continuationId"], "TIMER", timer, due)]
    c.refused("fire", due - 1)
    # A fresh interval at takeover would overflow in both passing cases.
    assert c.call("replace", due) == "ACTIVE 3"
    assert c.admit() == "true WAITING" and c.snapshot() == run
    assert c.call("work") == f"TIMER 4 {due}"
    c.write("B")
    c.call("fire", due)
    assert c.call("run", due) == "COMPLETED 8"
    assert c.snapshot()["outputs"][1]["value"] == dict(scheduledAt=observed, dueAt=due, firedAt=due)


def overflow_damage(c, observed, wire):
    # Keep the seal consistent with each changed observation. Only folding
    # the verified completion against the plan can rule out the earlier cut.
    [(previous,)] = c.rows("SELECT seal FROM events WHERE seq=3")
    [(session, body, seal)] = c.rows("SELECT session,body,seal FROM events WHERE seq=4")
    operation = seal.split(":")[0]

    def reseal(at):
        fields = (previous, operation, "4", "COMPLETED", str(at), "2", session, "capture", "0", body, digest(wire))
        return operation + ":" + digest("\0".join(fields).encode())

    assert reseal(observed) == seal
    change_time = "UPDATE events SET observed=?,seal=? WHERE seq=4"
    damage(c, [
        ("sum-fits", change_time, (observed - 1, reseal(observed - 1))),
        ("unsafe-observation", change_time, (2**53, reseal(2**53))),
        ("lost-prefix", "DELETE FROM outputs", ()),
        ("changed-prefix", "UPDATE outputs SET value='null',digest=?", (digest(b"null"),)),
        ("truncated-proof", "UPDATE settlements SET transcript=?", (wire[:-1],)),
        ("missing-exit", "UPDATE settlements SET exit=NULL", ()),
        ("missing-settlement", "UPDATE attempts SET settlement=NULL", ()),
        ("failed-invocation", "UPDATE invocations SET status='FAILED'", ()),
        ("failed-projection", "UPDATE cursors SET invocation_status='FAILED'", ()),
        ("ordinary-failure", "UPDATE cursors SET disposition='FAILED'", ()),
        ("advanced", "UPDATE cursors SET step='wait',ordinal=1", ()),
        ("extra-timer", "INSERT INTO timers SELECT run,'x','y',?,?,NULL FROM runs", (S, D)),
        ("extra-work", "INSERT INTO work SELECT run,app,revision,head,'x','TIMER','y',? FROM runs", (D,)),
    ])


def overflow(c, mode="reported"):
    observed = 2**53 - (D - S)  # valid completion, due one above MAX_SAFE
    c.ready()
    with c.paused(mode, observed) as resume:
        # In the stale and mismatches variants the probe has already
        # rejected every altered submission at this same instant.
        before = c.snapshot()
        assert before["head"] == 3 and before["cursor"]["current"]["status"] == "STARTED"
        assert not before["outputs"] and before["timer"] is None
        assert not c.rows("SELECT * FROM settlements")
        assert c.rows("SELECT kind,head FROM work") == [("RECOVERY", 3)]
        assert resume() == "FAILED 4"

    [attempt] = before["attempts"]
    [call] = before["invocations"]
    assert attempt["status"] == "STARTED" and attempt["settlement"] is None
    value = dict(path=str(c.path), bytes=6, sha256=FILES["A"]["sha256"])
    wire = (c.witness / "wire").read_bytes()
    assert c.rows("SELECT transcript FROM settlements") == [(wire,)]
    frame = json.loads(wire[8 + int.from_bytes(wire[:4], "big"):])
    assert frame == dict(protocol="wharfie.activity", protocolVersion=1, type="completed",
                         attemptId=attempt["attemptId"], sequence=1, result=value)
    proof = dict(startDigest=attempt["startDigest"], framesDigest=digest(encode([frame]).encode()),
                 terminalDigest=digest(encode(frame).encode()), leaderExitCode=0, stdoutEnded=True,
                 groupExited=True, reporterStopped=True)
    assert not list((c.root / "guard").iterdir())
    run = c.snapshot()
    assert run["head"] == 4 and run["events"][:-1] == before["events"]
    assert run["events"][-1] == dict(sequence=4, transaction=4, type="COMPLETED", observedAtUnixMs=observed,
                                     epoch=2, stepId="capture", stepIndex=0, body=dict(
                                         invocationId=call["invocationId"], attemptId=attempt["attemptId"],
                                         value=value, timer=None))
    assert run["attempts"] == [dict(attempt, status="COMPLETED", settlement=proof)]
    assert run["invocations"] == [dict(call, status="COMPLETED")]
    assert run["cursor"] == dict(continuationId=ids(c.spec)[4], disposition="ACTIVITY_SUCCESSOR_FAILED",
                                 current=dict(stepId="capture", stepIndex=0, status="FAILED",
                                              runStatus="FAILED", invocationStatus="COMPLETED"))
    assert run["outputs"] == [dict(stepId="capture", stepIndex=0, value=value)]
    assert run["timer"] is None and not c.rows("SELECT * FROM timers") and not c.rows("SELECT * FROM work")
    output = c.call("output")
    assert json.loads(output)["terminal"] == dict(type="failed", error=dict(
        name="WorkflowError", code="workflow-activity-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="wait")))

    c.path.unlink()
    sync_parent(c.path)
    assert c.call("replace", S) == "ACTIVE 3"  # an interval at this sample would fit
    assert c.call("work") == "EMPTY 0 -1"
    c.refused("fire", 2**53 - 1)
    c.call("drain", 3)
    c.call("finish")
    assert c.admit() == "true FAILED" and c.call("inspect") == "FAILED 4 IDLE 3"
    assert c.snapshot() == run and c.call("output") == output
    assert c.rows("SELECT transcript FROM settlements") == [(wire,)]
    assert len((c.witness / "init").read_text().splitlines()) == 1
    assert json.loads((c.witness / "entries").read_bytes()) == dict(activityId="capture", attemptId=attempt["attemptId"])
    assert (c.witness / "synced").read_bytes() == b"\1"
    if mode == "reported":
        overflow_damage(c, observed, wire)


def overflow_unverified(c):
    c.ready()
    assert c.call("withhold-exit", 2**53 - 1) == "UNCERTAIN 4"
    wire = (c.witness / "wire").read_bytes()
    assert json.loads(wire[8 + int.from_bytes(wire[:4], "big"):])["type"] == "completed"
    run = c.snapshot()
    assert run["cursor"]["disposition"] == "ACTIVITY_UNCERTAIN"
    assert run["events"][-1]["type"] == "ABANDONED" and run["attempts"][0]["settlement"] is None
    assert run["timer"] is None and not run["outputs"] and json.loads(c.call("output"))["terminal"] is None


def second_timer(c, direct):
    # Another timer follows the first fire at once, or only after verify.
    due = D + PAUSE
    head = 5 if direct else 8
    c.waiting()
    [first] = c.rows("SELECT * FROM timers")
    c.write("B")
    with c.paused("eligible", due) as late:
        c.call("fire", D)
        if not direct:
            assert c.call("run", D) == "WAITING 8"
        # Both timers are due at the late caller's sample, and its session
        # is current. Its candidate still names the first.
        before = contents(c.root)
        late("STALE_EPOCH")
        assert contents(c.root) == before
    [second] = c.rows("SELECT * FROM timers")
    assert second[0] == first[0] and not {*second[1:3]} & {*first[1:3]} and second[3:] == (D, due, None)
    assert c.call("work") == f"TIMER {head} {due}"
    c.refused("fire", due - 1)
    run = c.snapshot()
    assert run["timer"] == dict(timerId=second[2], scheduledAtUnixMs=D, dueAtUnixMs=due, firedAtUnixMs=None)
    assert run["events"][-1]["body"].get("timer") == (None if direct else run["timer"])
    # The replaced row stays in the sealed fire and its output.
    waited = dict(scheduledAt=S, dueAt=D, firedAt=D)
    [fired] = [event for event in run["events"] if event["type"] == "TIMER_FIRED"]
    assert fired["body"] == dict(timerId=first[2], value=waited) and run["outputs"][1]["value"] == waited
    damage(c, [
        ("first-timer", "UPDATE timers SET continuation=?,timer=?,scheduled=?,due=?,fired=?", (*first[1:5], D)),
        ("second-consumed", "UPDATE timers SET fired=due", ()),
        ("missing-second", "DELETE FROM timers", ()),
    ])

    assert c.call("replace", due - 1) == "ACTIVE 3"
    assert c.admit() == "true WAITING" and c.snapshot() == run
    assert c.call("work") == f"TIMER {head} {due}"
    c.call("fire", due)
    if direct:
        assert c.call("run", due) == "COMPLETED 9"
    assert c.call("inspect") == "COMPLETED 9 ACTIVE 3" and c.call("work") == "EMPTY 0 -1"
    c.call("drain", 3)
    c.call("finish")
    assert c.admit() == "true COMPLETED" and c.call("inspect") == "COMPLETED 9 IDLE 3"
    done = c.snapshot()
    kinds = ["ADMITTED", "CLAIMED", "STARTED", "COMPLETED", "TIMER_FIRED", "CLAIMED", "STARTED", "COMPLETED"]
    kinds.insert(head, "TIMER_FIRED")
    assert [event["type"] for event in done["events"]] == kinds and done["events"][:head] == run["events"]
    assert done["timer"] == dict(run["timer"], firedAtUnixMs=due)
    original, current = [dict(path=str(c.path), bytes=6, sha256=FILES[name]["sha256"]) for name in ("A", "B")]
    outputs = [("capture", original), ("wait", waited),
               ("verify", dict(original=original, current=current, stable=False))]
    outputs.insert(2 if direct else 3, ("pause", dict(scheduledAt=D, dueAt=due, firedAt=due)))
    assert done["outputs"] == [dict(stepId=step, stepIndex=i, value=value)
                               for i, (step, value) in enumerate(outputs)]
    assert json.loads(c.call("output"))["terminal"] == dict(type="completed", result=outputs[-1][1])


def second_commit(c, direct, trial):
    due = D + PAUSE
    c.waiting()
    c.call("fire", D)
    if not direct:
        assert c.call("run", D) == "WAITING 8"
    before = c.db.read_bytes()
    with fault(c, c.root, trial, "fire", arg=due) as (p, expect):
        if trial == "lost-pause":
            expect(b"L")
            assert c.call("replace", due) == "ACTIVE 3"
            if direct:
                assert c.call("run", due) == "COMPLETED 9"
            checked(trial, p, *p.communicate(b"G", timeout=LIMIT))
        else:
            expect(b"V")
            assert c.db.read_bytes() == before
            c.call("fire", due)
            checked(trial, p, *p.communicate(b"G", timeout=LIMIT), "IO")
        expect(b"SIA")
    assert c.rows("SELECT count(*) FROM events WHERE kind='TIMER_FIRED'") == [(2,)]
    assert c.rows("SELECT scheduled,due,fired FROM timers") == [(D, due, due)]


def second_overflow(c, direct, delta):
    # The second due time is MAX_SAFE + delta. Its predecessor finished
    # either way: keep that result, and the first timer's consumed row.
    observed = MAX_SAFE - PAUSE + delta
    head = 5 if direct else 8
    c.ready()
    assert c.call("run", observed - 2000) == "WAITING 4"
    c.write("B")
    c.call("fire", observed)
    if not direct:
        assert c.call("run", observed) == ("FAILED 8" if delta else "WAITING 8")
    if not delta:
        assert c.call("work") == f"TIMER {head} {MAX_SAFE}"
        c.call("fire", MAX_SAFE)
        if direct:
            assert c.call("run", MAX_SAFE) == "COMPLETED 9"
        assert c.call("inspect") == "COMPLETED 9 ACTIVE 2"
        return
    assert c.call("inspect") == f"FAILED {head} ACTIVE 2" and c.call("work") == "EMPTY 0 -1"
    c.refused("fire", MAX_SAFE)
    step, index, cause, invocation = ("wait", 1, "timer", None) if direct else ("verify", 2, "activity", "COMPLETED")
    run = c.snapshot()
    assert run["cursor"]["disposition"] == cause.upper() + "_SUCCESSOR_FAILED"
    assert run["cursor"]["current"] == dict(stepId=step, stepIndex=index, status="FAILED", runStatus="FAILED",
                                            invocationStatus=invocation)
    assert run["events"][-1]["type"] == ("TIMER_FIRED" if direct else "COMPLETED")
    assert [output["stepId"] for output in run["outputs"]] == ["capture", "wait", "verify"][:index + 1]
    assert run["outputs"][1]["value"] == dict(scheduledAt=observed - 2000, dueAt=observed, firedAt=observed)
    assert run["timer"]["timerId"] == run["events"][4]["body"]["timerId"] and run["timer"]["firedAtUnixMs"] == observed
    output = c.call("output")
    assert json.loads(output)["terminal"] == dict(type="failed", error=dict(
        name="WorkflowError", code=f"workflow-{cause}-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="pause")))
    other = "ACTIVITY" if direct else "TIMER"
    damage(c, [("wrong-cause", "UPDATE cursors SET disposition=?", (other + "_SUCCESSOR_FAILED",))])
    assert c.call("replace", S) == "ACTIVE 3"
    c.call("drain", 3)
    c.call("finish")
    assert c.admit() == "true FAILED" and c.call("inspect") == f"FAILED {head} IDLE 3"
    assert c.snapshot() == run and c.call("output") == output


def sized_plan(direct, selected):
    def edit(steps):
        if direct:
            del steps[1]
        if not selected:
            steps[-1]["input"] = dict(kind="workflow-input")
    return edit


def request_limit(c, direct, size, selected):
    # Capture's own verified output would make a request of exactly size
    # bytes. Verify selects that output, or only the small workflow input.
    caller = dict(metadata={})
    room = size - len(encode(dict(caller=caller, input="")).encode())
    value = "x" * (room % 2) + "é" * (room // 2)
    assert len(encode(dict(caller=caller, input=value)).encode()) == size
    (c.witness / "size").write_text(str(room))
    fits = size <= MAX_REQUEST or not selected
    index, step, cause = (0, "capture", "ACTIVITY") if direct else (1, "wait", "TIMER")
    head, now, status = index + 4, S if direct else D, "READY" if fits else "FAILED"
    c.ready()
    if direct:
        assert c.call("run") == f"{status} {head}"
    else:
        assert c.call("run") == "WAITING 4"
        c.call("fire", D)
    assert c.call("inspect") == f"{status} {head} ACTIVE 2"
    outputs = [dict(stepId="capture", stepIndex=0, value=value),
               dict(stepId="wait", stepIndex=1, value=dict(scheduledAt=S, dueAt=D, firedAt=D))][:index + 1]
    run, output = c.snapshot(), c.call("output")
    assert run["outputs"] == outputs and run["events"][-1]["type"] == ("COMPLETED" if direct else "TIMER_FIRED")

    # Exactly one of these two cursors is the decision. Replay has to
    # refuse the other even with every row and ID that belongs to it.
    app, revision, key, plan, *_ = ids(c.spec)
    def continuation(i, name):
        return identity("wharfie:workflow-continuation:v1", "wfc",
                        dict(planId=plan, runId=key, stepIndex=i, stepId=name))
    following = continuation(index + 1, "verify")
    invocation = identity("wharfie:workflow-invocation:v1", "wfi", dict(
        activityId="verify", continuationId=following, runId=key, stepIndex=index + 1, stepId="verify"))
    selection = encode(value if selected else dict(path=str(c.path)))
    entered = (following, "verify", index + 1, "READY", "RUNNING", "RUNNABLE", "ACTIVITY_RUNNABLE")
    failed = (continuation(index, step), step, index, "FAILED", "FAILED", "COMPLETED" if direct else None,
              cause + "_SUCCESSOR_FAILED")
    call = (key, invocation, "verify", "verify", index + 1, following, selection, digest(selection.encode()),
            "RUNNABLE", 0)
    work = (key, app, revision, head, following, "ACTIVITY", invocation, None)
    assert c.rows("SELECT continuation,step,ordinal,status,run_status,invocation_status,disposition "
                  "FROM cursors") == [entered if fits else failed]
    assert c.rows("SELECT * FROM invocations WHERE ordinal>0") == ([call] if fits else [])
    assert c.rows("SELECT * FROM work") == ([work] if fits else [])
    other = [("DELETE FROM invocations WHERE ordinal>0", ()), ("DELETE FROM work", ())] if fits else [
        ("INSERT INTO invocations VALUES(?,?,?,?,?,?,?,?,?,?)", call),
        ("INSERT INTO work VALUES(?,?,?,?,?,?,?,?)", work)]
    damage(c, [("other-decision", "UPDATE cursors SET continuation=?,step=?,ordinal=?,status=?,run_status=?,"
                "invocation_status=?,disposition=?", failed if fits else entered, *other)])
    assert json.loads(output)["terminal"] == (None if fits else dict(type="failed", error=dict(
        name="WorkflowError", code=f"workflow-{cause.lower()}-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="verify"))))

    assert c.call("replace", now) == "ACTIVE 3"
    assert c.admit() == f"true {status}" and c.snapshot() == run and c.call("output") == output
    assert c.call("work", now) == (f"ACTIVITY {head} -1" if fits else "EMPTY 0 -1")
    if fits:
        # The guard has its own limit at the same size. Verify must run.
        assert c.call("run", now) == f"COMPLETED {head + 3}"
        received = dict(bytes=len(selection.encode()), sha256=digest(selection.encode()))
        run, output = c.snapshot(), c.call("output")
        assert run["outputs"] == outputs + [dict(stepId="verify", stepIndex=index + 1, value=received)]
        assert json.loads(output)["terminal"] == dict(type="completed", result=received)
    c.call("drain", 3)
    c.call("finish")
    assert c.admit() == f"true {'COMPLETED' if fits else 'FAILED'}"
    assert c.snapshot() == run and c.call("output") == output


def drain(c):
    c.ready()
    with c.paused("prepared") as resume:
        c.call("drain", 2)
        resume("STALE_EPOCH")
    assert c.call("inspect") == "READY 1 DRAINING 2"
    assert not c.snapshot()["attempts"] and not (c.witness / "init").read_bytes()
    c.call("finish")
    assert c.call("acquire") == "ACTIVE 3"
    with c.paused("claimed") as resume:
        c.call("drain", 3)
        c.call("finish", error="STALE_EPOCH")
        assert resume() == "WAITING 4"
    c.call("finish")
    assert c.call("acquire") == "ACTIVE 4"
    with c.paused("eligible", D) as resume:
        c.call("drain", 4)
        resume("STALE_EPOCH")
    c.call("finish")
    assert c.call("inspect") == "WAITING 4 IDLE 4"
    assert c.snapshot()["timer"]["firedAtUnixMs"] is None
    assert (c.witness / "synced").read_bytes() == b"\1"
    damage(c, [("missing-drain", "UPDATE acquisitions SET drain_id=NULL WHERE epoch=3", ())])


def duplicate(c):
    c.ready()
    assert c.call("duplicate") == "WAITING 4"
    assert len((c.witness / "init").read_text().splitlines()) == 1
    assert (c.witness / "synced").read_bytes() == b"\1"
    assert len(c.snapshot()["attempts"]) == 1
    assert not list((c.root / "guard").iterdir())


def reopened(c):
    c.ready()
    c.call("reopened", error="STALE_EPOCH")
    assert c.call("inspect") == "STARTED 3 ACTIVE 2"
    assert not list((c.root / "guard").iterdir())
    assert c.call("replace") == "ACTIVE 3"
    assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
    assert c.call("work") == "EMPTY 0 -1"
    assert not (c.witness / "init").read_bytes()


def layout(c):
    assert c.admit() == "false READY"
    image = c.db.read_bytes()
    assert len(image) == 29 * 8192 and image[100] == image[8192] == 13
    assert c.rows("PRAGMA application_id") == [(1464222257,)]
    assert c.rows("PRAGMA user_version") == [(3,)] and c.rows("PRAGMA page_size") == [(8192,)]
    assert c.rows("SELECT rootpage FROM sqlite_schema WHERE name='binding'") == [(2,)]
    assert c.rows("SELECT * FROM binding") == [("blood", *ids(c.spec)[:2], SCHEMA, "READY")]
    assert c.rows("SELECT state,epoch FROM authority") == [("IDLE", 1)]
    admitted = {"binding", "acquisitions", "authority", "events", "receipts",
                "runs", "plans", "cursors", "invocations", "work"}
    empty = {"attempts", "settlements", "timers", "outputs"}
    assert {t for t, in c.rows("SELECT name FROM sqlite_schema WHERE type='table'")} == admitted | empty
    for table in admitted | empty:
        assert c.rows(f"SELECT count(*) FROM {table}") == [(int(table in admitted),)]
    assert list(c.root.iterdir()) == [c.db]


def profile_trace(c, mode, arg=S, *, standalone=None, error=None, inject=None):
    if standalone is None:
        argv, env = c.command(c.root, mode, arg=arg)
    else:
        argv, env = standalone.command(c.root, mode, raw=arg if mode == "start" else None)
    trace = c.base / "profile.trace"
    cmd = [shutil.which("strace"), "-qq", "-yy", "-s", "512", "-o", trace,
           "-e", "trace=openat,openat2,pread64,fcntl,mkdirat,fsync,fdatasync,linkat,unlink,unlinkat,ftruncate,pwrite64",
           "-e", "raw=pwrite64"]
    if inject:
        cmd.extend(["-e", "inject=" + inject])
    p = subprocess.run([*cmd, *argv], env=env, capture_output=True, timeout=LIMIT)
    if standalone is None:
        checked(mode, p, p.stdout, p.stderr, error)
    else:
        result(mode, p.returncode, p.stdout, p.stderr, error)
    calls = [" ".join(s.split()) for s in trace.read_text().splitlines()]
    trace.unlink()
    return calls


def no_mutation(c, calls):
    assert not any(s.startswith(("pwrite64(", "mkdirat(", "fsync(", "fdatasync(", "linkat(",
                                 "unlink(", "unlinkat(", "ftruncate(")) for s in calls)
    root = [s for s in calls if str(c.root) in s]
    assert root and not any("F_SETLK" in s and "F_WRLCK" in s for s in root)
    assert not any("O_CREAT" in s or "O_TMPFILE" in s or "O_WRONLY" in s for s in root)
    return root


def spool(c):
    c.ready()
    guard = c.root / "guard"
    # A writer can die after the logical reader is open. Refuse spool
    # before entry could trigger even a legitimate pager recovery.
    original = contents(c.root)
    with c.paused("warm-spool") as resume:
        with c.stopped("spill", S) as writer:
            kill(writer)
        hot = contents(c.root)
        assert hot[DB][-1] != original[DB][-1]
        assert hot[DB + "-journal"][-1][:8] == bytes.fromhex("d9d505f920a163d7")
        resume("IO")
        assert contents(c.root) == hot
    assert c.call("inspect") == "READY 1 ACTIVE 2" and c.db.read_bytes() == original[DB][-1]
    for errno in ("ENOSPC", "EIO"):
        before = contents(c.root)
        calls = profile_trace(c, "spool", error="IO", inject=f"mkdirat:error={errno}:when=1")
        assert any(s.startswith("mkdirat(") and '"guard"' in s and f"= -1 {errno} " in s for s in calls)
        assert not guard.exists() and contents(c.root) == before
    for existing in (False, True):
        assert guard.exists() == existing
        before = contents(c.root)
        calls = no_mutation(c, profile_trace(c, "reader-spool", error="IO"))
        assert any("F_RDLCK" in s and f"<{c.db}>" in s for s in calls)
        assert contents(c.root) == before
        # Same ACTIVE session and root, now with a writable connection.
        calls = profile_trace(c, "spool")
        assert guard.stat().st_mode == 0o40700 and not list(guard.iterdir())
        assert contents(c.root)[DB] == before[DB]
        assert any(s.startswith("fsync(") and f"<{c.root}>" in s for s in calls) == (not existing)

    # Discover the child open *after* mkdirat on the existing directory.
    # Earlier membership opens would exercise a different error path.
    [mkdir] = [i for i, s in enumerate(calls) if s.startswith("mkdirat(") and '"guard"' in s]
    nth = 1 + sum(s.startswith("openat2(") for s in calls[:mkdir])
    for errno, error in (("ELOOP", "WRONG_STORE"), ("ENOTDIR", "WRONG_STORE"), ("EIO", "IO")):
        before = contents(c.root)
        calls = profile_trace(c, "spool", error=error, inject=f"openat2:error={errno}:when={nth}")
        [failed] = [i for i, s in enumerate(calls) if s.startswith("openat2(") and f"= -1 {errno} " in s]
        assert '"guard"' in calls[failed] and any(s.startswith("mkdirat(") for s in calls[:failed])
        assert contents(c.root) == before


def wrong_profile(c, standalone, version, guarded):
    # Cover a reader, the preflight before mapping and a direct writable
    # open. None may reach a recovery-capable connection or the journal.
    if version == 2:
        start, prefix, tail, found = "admit", 2 * 8192, 29 * 8192 - 1, 0
    else:
        start, prefix, tail, found = "start", 2 * 4096, 21 * 4096 - 1, 1
    for mode in ("inspect", start, "acquire"):
        arg = encode(dict(path=str(c.base / "other"))) if mode == start else S
        before = contents(c.root)
        calls = no_mutation(c, profile_trace(c, mode, arg, standalone=standalone if version == 3 else None,
                                             error="WRONG_STORE"))
        assert before == contents(c.root)
        assert not any("F_SETLK" in s or "-journal" in s or "O_RDWR" in s for s in calls)
        if guarded:
            # Standalone membership rejects guard/ before the raw prefix.
            assert not any(f"<{c.db}>" in s for s in calls)
            continue
        [opened] = [s for s in calls if s.startswith("open") and f"<{c.db}>" in s]
        assert "O_RDONLY" in opened and "openat2(" in opened
        first, last = [s for s in calls if s.startswith("pread64(") and f"<{c.db}>" in s]
        assert first.endswith(f"{prefix}, 0) = {prefix}") and last.endswith(f"1, {tail}) = {found}")


def cross_profile(base, version, guarded=False):
    # Pin the union of sources for this pair. Each executable has its own
    # measured payload, with identical application and revision identities.
    c = Case(base, extra_runtime=(HERE.parent / "ledger/probe", HERE.parent / "ledger/workspace.blood"))
    standalone = Fixture(private(base / "standalone"), engine=ENGINE.with_name("admission"))
    standalone.d = dict(c.spec, payloads=standalone.d["payloads"])
    standalone.pin(encode(standalone.d).encode())
    assert ids(standalone.d) == ids(c.spec) and standalone.d["payloads"] != c.spec["payloads"]
    if version == 2:
        standalone.start(c.root, str(c.path))
        writer = paused(standalone, c.root, "before-commit", "before-commit", name="peer", epoch=2)
        pages, size = 21, 4096
    else:
        assert c.admit() == "false READY"
        if guarded:
            assert c.call("acquire") == "ACTIVE 2"
            c.call("spool")
            assert not list((c.root / "guard").iterdir())
        writer = c.stopped("spill", S)
        pages, size = 29, 8192
    original = c.db.read_bytes()
    assert len(original) == pages * size and c.rows("PRAGMA page_size") == [(size,)]
    assert c.rows("PRAGMA user_version") == [(version,)]
    assert c.rows("SELECT * FROM binding") == [("blood", *ids(c.spec)[:2], f"blood.m1.{version}", "READY")]
    wrong_profile(c, standalone, version, guarded)
    with writer as p:
        kill(p)
    journal = c.root / (DB + "-journal")
    assert journal.read_bytes()[:8] == bytes.fromhex("d9d505f920a163d7") and c.db.read_bytes() != original
    wrong_profile(c, standalone, version, guarded)
    # The rightful reader must still recover the exact original admission.
    if version == 2:
        standalone.receipt(standalone.call(c.root, "inspect"))
    else:
        assert c.call("inspect") == ("READY 1 ACTIVE 2" if guarded else "READY 1 IDLE 1")
    assert not journal.exists() and c.db.read_bytes() == original
    assert c.rows("SELECT name FROM receipts") == [("check",)]
    if version == 2:
        # The admission-only build still exposes its indexed selector.
        assert standalone.call(c.root, "acquire") == b"acquired 2\n"
        before = contents(c.root)
        _, _, run, plan, cont, invocation = ids(c.spec)
        selected = digest(encode(dict(path=str(c.path))).encode())
        expected = f"{run} 1 {cont} {invocation} {plan} capture capture {selected}\n"
        assert standalone.call(c.root, "ready") == expected.encode() and contents(c.root) == before


def handoff(c):
    c.waiting()
    original = contents(c.root)
    assert c.call("handoff", encode(dict(path=str(c.path)))) == ""
    assert c.admit() == "true WAITING"
    assert contents(c.root) == original


def retained(c):
    c.ready()
    assert c.call("retained") == "WAITING 4\nCOMPLETED 8"
    assert c.snapshot()["timer"]["firedAtUnixMs"] == D
    assert (c.witness / "synced").read_bytes() == b"\1\1"
    assert c.rows("SELECT count(*) FROM settlements") == [(2,)]


def interrupted(c, mode, damage):
    # Keep a warm handle across a genuine dirty-page spill. Interpose only
    # after the competing worker/reader is denied the main SHARED lock.
    if mode in ("eligible", "reader"):
        c.waiting()
    else:
        c.ready()
    journal = c.root / (DB + "-journal")
    rd, wr = os.pipe()
    with os.fdopen(rd, "rb") as trace, os.fdopen(wr, "wb") as sink, \
            c.stopped(mode, D if mode == "eligible" else S, wr) as worker:
        sink.close()
        original = c.db.read_bytes()
        assert original[60:64] == b"\0\0\0\3"
        with c.paused("spill") as crash:
            assert journal.read_bytes()[:8] == bytes.fromhex("d9d505f920a163d7")
            assert original != c.db.read_bytes()
            go(worker)
            assert await_denial(trace.fileno(), c.root) and worker.poll() is None
            directory_lock(c.root, held=False)
            if damage:
                with c.db.open("r+b") as raw:
                    raw.seek(63)
                    raw.write(b"\2")
            dirty = contents(c.root)
            crash(kill=True)
        out = checked(mode, worker, *worker.communicate(timeout=LIMIT), "WRONG_STORE" if damage else None)
    if damage:
        # The prepared guard cleans its own scratch on refusal. Both SQLite
        # files must retain their bytes, names, modes, inodes and mtimes.
        after = contents(c.root)
        for name in (DB, journal.name):
            assert after[name] == dirty[name]
        with c.db.open("r+b") as raw:
            raw.seek(63)
            raw.write(b"\3")
        expected = {"claimed": "CLAIMED 2", "started": "STARTED 3", "reported": "STARTED 3",
                    "eligible": "WAITING 4", "reader": "WAITING 4"}[mode]
        assert c.call("inspect") == expected + " ACTIVE 2"
        assert c.db.read_bytes() == original
        assert (c.witness / "synced").read_bytes() == (b"" if mode in ("claimed", "started") else b"\1")
    else:
        assert mode == "started" and out == "WAITING 4"
        assert (c.witness / "synced").read_bytes() == b"\1"
    assert not journal.exists() and c.rows("SELECT name FROM receipts") == [("check",)]


def synced(raw, prior):
    # Independently locate the 8192-byte before-images under every synced
    # header: its offset, its seed and where each page's record starts.
    header, segments = 0, []
    while raw[header:header + 8] == MAGIC:
        count, seed, original, sector, page = struct.unpack_from(">5I", raw, header + 8)
        assert page == PAGE and original * page == len(prior) and sector in (512, 4096)
        at, pages = header + sector, {}
        for _ in range(count):
            number, data, checksum = RECORD.unpack_from(raw, at)
            assert number not in pages and data == prior[(number - 1) * page:number * page]
            assert checksum == (seed + sum(data[page - 200:0:-200])) % (1 << 32)
            pages[number] = at
            at += RECORD.size
        segments.append((header, seed, pages))
        header = (at + sector - 1) // sector * sector
    return segments


def rollback_records(raw, prior):
    # The spill must put both identity pages beyond the first segment.
    segments = synced(raw, prior)
    records = {number: (header, at, seed) for header, seed, pages in segments for number, at in pages.items()}
    assert len(records) == sum(len(pages) for *_, pages in segments)
    assert records[1][0] > 0 and records[2][0] > 0
    return records


def refused_journal(c, end=""):
    # Before mapping a request and without a recovery-capable open.
    dirty = contents(c.root)
    for mode, arg in (("inspect", S), ("admit", "{"), ("admit", encode(dict(path=str(c.path))))):
        calls = no_mutation(c, profile_trace(c, mode, arg, error="WRONG_STORE"))
        assert not any("O_RDWR" in s for s in calls)
        assert any(s.startswith("pread64(") and f"<{c.db}-journal>" in s and s.endswith(end) for s in calls)
        assert contents(c.root) == dirty


def rollback_identity(c, damage):
    c.waiting()
    original = c.db.read_bytes()
    witness = contents(c.witness)
    journal = c.root / (DB + "-journal")
    with c.paused("reader") as read, c.paused("eligible", D) as fire:
        # The #526 wrapper spills authority, then writes v2 markers with
        # the pinned SQLite and stops after DB sync, before journal DELETE.
        with fault(c, c.root, "rewrite-spill", "inspect", arg=S) as (p, expect):
            expect(b"K")
            kill(p)
        hot = journal.read_bytes()
        records = rollback_records(hot, original)
        # Give the main file its exact v3 prefix. Leave the dirty authority
        # page in place so SQLite must actually play back the journal.
        assert c.db.read_bytes()[63] == 2
        with c.db.open("r+b") as db:
            db.write(original[:2 * PAGE])
        main = c.db.read_bytes()
        assert main[:2 * PAGE] == original[:2 * PAGE] and main != original

        raw = bytearray(hot)
        number = 2 if damage == "binding" else 1
        header, at, seed = records[number]
        if damage == "checksum":
            raw[at + RECORD.size - 1] ^= 1  # only the checksum of an otherwise matching record
        elif damage == "count":
            count, _, _, sector = struct.unpack_from(">4I", raw, header + 8)
            struct.pack_into(">I", raw, header + 8, count - 1)
            at = header + sector + (count - 1) * RECORD.size  # first uncounted record
        else:
            restored = bytearray(original)
            if damage == "version":
                restored[63] = 2
            else:
                pos = restored.index(SCHEMA.encode(), PAGE, 2 * PAGE)
                restored[pos:pos + len(SCHEMA)] = b"blood.m1.2"
            data = bytes(restored[(number - 1) * PAGE:number * PAGE])
            checksum = (seed + sum(data[PAGE - 200:0:-200])) % (1 << 32)
            RECORD.pack_into(raw, at, number, data, checksum)
        journal.write_bytes(raw)
        dirty = contents(c.root)
        if damage in ("version", "binding"):
            # Demonstrate the foreign committed identity on a disposable
            # copy. Only the Blood processes may recover the evidence root.
            copy = shutil.copytree(c.root, c.base / "rollback-copy")
            with closing(sqlite3.connect(copy / DB)) as db:
                assert db.execute("PRAGMA user_version").fetchone() == (restored[63],)
                schema = "blood.m1.2" if damage == "binding" else SCHEMA
                assert db.execute("SELECT schema_id FROM binding").fetchone() == (schema,)
            assert not (copy / journal.name).exists() and (copy / DB).read_bytes() == restored
        for resume in (read, fire):
            resume("WRONG_STORE")
            assert contents(c.root) == dirty
        refused_journal(c, f"{RECORD.size}, {at}) = {RECORD.size}")
    journal.write_bytes(hot)  # repair only the injected difference
    assert c.call("inspect") == "WAITING 4 ACTIVE 2"
    assert not journal.exists() and c.db.read_bytes() == original and contents(c.witness) == witness


# Stock SQLite in another process. Flush dirty pages under a synced header
# where asked, and never commit.
WRITER = """
import ctypes, sys
sqlite, db = ctypes.CDLL("libsqlite3.so.0"), ctypes.c_void_p()
assert not sqlite.sqlite3_open(sys.argv[1].encode(), ctypes.byref(db))
for sql in ("PRAGMA synchronous=FULL", "BEGIN IMMEDIATE", *sys.argv[2:]):
    assert not (sqlite.sqlite3_db_cacheflush(db) if sql == "FLUSH" else
                sqlite.sqlite3_exec(db, sql.encode(), None, None, None)), sql
print("ready", flush=True)
sys.stdin.read()
"""
FREEZE = "UPDATE authority SET state='FROZEN'"
STOP = "UPDATE cursors SET status='STOPPED'"


def die_writing(c, *statements):
    p = subprocess.Popen([sys.executable, "-I", "-c", WRITER, c.db, *statements],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        assert select.select([p.stdout], [], [], LIMIT)[0] and p.stdout.readline() == b"ready\n"
    finally:
        p.kill()
        p.communicate(timeout=LIMIT)
    return Path(f"{c.db}-journal").read_bytes()


def stock_recovery(c, label):
    # What SQLite alone would make of this journal, on a disposable copy.
    copy = shutil.copytree(c.root, c.base / label)
    with closing(sqlite3.connect(copy / DB)) as db:
        db.execute("SELECT count(*) FROM authority").fetchone()
    return (copy / DB).read_bytes()


def recovered(c, original):
    assert c.call("inspect") == "WAITING 4 ACTIVE 2"
    assert c.db.read_bytes() == original and not Path(f"{c.db}-journal").exists()


def damaged_header(c, second):
    # Every other header is unsynced and the identity pages still match. Only
    # main pages that differ from their records contradict the zeroed bytes.
    c.waiting()
    original, journal = c.db.read_bytes(), Path(f"{c.db}-journal")
    if second:
        hot = die_writing(c, FREEZE, "FLUSH", STOP, "FLUSH")
    else:
        with c.stopped("spill", S) as p:
            kill(p)  # Blood's own writer, during an admission
        hot = journal.read_bytes()
    segments = synced(hot, original)
    assert len(segments) == 1 + second and all(pages for *_, pages in segments)
    main = c.db.read_bytes()
    assert len(main) == len(original) and main[:2 * PAGE] == original[:2 * PAGE]
    at, _, pages = segments[-1]
    assert any(main[(n - 1) * PAGE:n * PAGE] != original[(n - 1) * PAGE:n * PAGE] for n in pages)
    journal.write_bytes(hot[:at] + bytes(12) + hot[at + 12:])
    assert stock_recovery(c, "damaged") != original
    refused_journal(c)
    journal.write_bytes(hot)
    recovered(c, original)


def later_header(c):
    # The first record's page was restored in main before the writer died.
    # Only a later synced header shows that an earlier one was damaged.
    c.waiting()
    original, journal = c.db.read_bytes(), Path(f"{c.db}-journal")
    hot = die_writing(c, "UPDATE binding SET schema_id='blood.m1.X'", "FLUSH",
                      f"UPDATE binding SET schema_id='{SCHEMA}'", FREEZE, "FLUSH", STOP, "FLUSH")
    first, second, third = synced(hot, original)
    assert [*first[2]] == [2] and len(second[2]) == len(third[2]) == 1
    main = c.db.read_bytes()
    assert main[:2 * PAGE] == original[:2 * PAGE] and main != original
    for label, at, damaged in (("first", 0, bytes(12)), ("second", second[0], b"x" * 28)):
        journal.write_bytes(hot[:at] + damaged + hot[at + len(damaged):])
        assert stock_recovery(c, label) != original
        refused_journal(c)
    journal.write_bytes(hot)
    recovered(c, original)


def reused_journal(c):
    c.waiting()
    journal = Path(f"{c.db}-journal")
    stale = die_writing(c, FREEZE, STOP)
    sector = int.from_bytes(stale[20:24], "big")
    assert stale[:12] == bytes(12) and len(stale) == sector + 2 * RECORD.size
    with fault(c, c.root, "reuse-trailer", "inspect", arg=S) as (p, expect):
        expect(b"E")  # header, reservation and size taken, no record read
        # Stand in for the next writer between its first two record writes:
        # a new header seed and page number over the old data and checksum.
        with journal.open("r+b") as raw:
            raw.seek(12)
            raw.write(bytes([stale[12] ^ 1]))
            raw.seek(sector)
            raw.write((1).to_bytes(4, "big"))
        image = contents(c.root)
        assert checked("inspect", p, *p.communicate(b"G", timeout=LIMIT)) == "WAITING 4 ACTIVE 2"
        assert contents(c.root) == image


def live_trailer(c):
    # A reserved writer moves the end of its journal, where page data can
    # hold the last eight bytes of a super-journal. Nobody reads it then.
    c.waiting()
    original, journal = c.db.read_bytes(), Path(f"{c.db}-journal")

    def sign(raw):
        journal.write_bytes(raw[:-8] + MAGIC)

    with blocker(c.root, dirty=True) as owner:
        raw = journal.read_bytes()
        assert raw[:12] == bytes(12) and len(raw) > PAGE
        sign(raw)
        image = contents(c.root)
        assert c.call("inspect") == "WAITING 4 ACTIVE 2"
        assert contents(c.root) == image and reserved_by(c.root) == owner.pid
        journal.write_bytes(raw)
        rollback_blocker(c.root, owner)
    recovered(c, original)
    # With no reservation the same bytes name another database's commit.
    raw = die_writing(c, FREEZE)
    sign(raw)
    refused_journal(c)
    journal.write_bytes(raw)
    image = contents(c.root)
    assert c.call("inspect") == "WAITING 4 ACTIVE 2" and contents(c.root) == image


def binary_journal(c):
    # A verified transcript is framed UTF-8 JSON and cannot contain the
    # journal magic. Put it in unallocated bytes of the transcript's own
    # page. No row changes, but a before-image of that page carries it.
    c.waiting()
    journal = Path(f"{c.db}-journal")
    [(page,)] = c.rows("SELECT rootpage FROM sqlite_schema WHERE name='settlements'")
    start = (page - 1) * PAGE
    raw = c.db.read_bytes()
    cells, content = struct.unpack_from(">2H", raw, start + 3)
    # As the third record, its first copy starts on a sector boundary.
    aligned, inside = 4092 - 2 * 8, 4200
    assert raw[start] == 13 and cells == 1 and 8 + 2 * cells <= aligned and inside + 8 <= content
    with c.db.open("r+b") as db:
        for offset in (aligned, inside):
            db.seek(start + offset)
            db.write(MAGIC)
    original = c.db.read_bytes()
    run = c.snapshot()

    def accepted():
        image = contents(c.root)
        assert c.call("inspect") == "WAITING 4 ACTIVE 2" and contents(c.root) == image
        assert c.snapshot() == run

    accepted()
    longest = die_writing(c, FREEZE, STOP, "UPDATE settlements SET raw_digest=substr(raw_digest,2)||'x'")
    sector = int.from_bytes(longest[20:24], "big")
    record = sector + 2 * RECORD.size
    boundary = record + 4 + aligned
    assert longest[:12] == bytes(12) and int.from_bytes(longest[record:record + 4], "big") == page
    assert longest.count(MAGIC) == 2 and longest.index(MAGIC) == boundary and not boundary % sector
    accepted()  # complete unsynced records, equal to main
    # Two more writers reuse the same file and die after one record. Both
    # copies of the magic are now in the stale tail that the scan crosses.
    reused = die_writing(c, FREEZE)
    assert len(reused) == len(longest) and reused[:12] == bytes(12) and reused[12:16] != longest[12:16]
    assert reused[record:] == longest[record:]
    accepted()
    hot = die_writing(c, FREEZE, "FLUSH")
    [(_, _, pages)] = synced(hot, original)
    assert len(pages) == 1 and hot[record:] == longest[record:] and c.db.read_bytes() != original
    journal.write_bytes(bytes(12) + hot[12:])
    refused_journal(c)
    journal.write_bytes(hot)
    recovered(c, original)
    assert c.snapshot() == run


def entry_sources():
    # Entry empties SQLite's page cache before each transaction. Without that
    # a journal can hold a freed page which never matched main, and its proof
    # would refuse a valid store. Nothing at run time checks this.
    begins, bare = Counter(), set()
    for path in [*(HERE.parent / "ledger/lib").glob("*.blood"), *HERE.rglob("*.blood")]:
        code = re.sub(r"//[^\n]*", "", path.read_text())
        name = str(path.relative_to(HERE.parent))
        begins[name] += len(re.findall(r"\b(?:BEGIN|SAVEPOINT)\b|\benter\(", code))
        if path.is_relative_to(HERE):
            for function in re.split(r"^(?=(?:pub |priv )?fn )", code, flags=re.M)[1:]:
                use, entry = function.find("store.db"), re.search(r"\bbegin_(?:read|write)\(store\b", function)
                if use >= 0 and (not entry or use < entry.start()):
                    bare.add(re.search(r"fn (\w+)", function)[1])
    assert +begins == {"ledger/lib/entry.blood": 5, "ledger/lib/root.blood": 1, "ledger/lib/schema.blood": 1,
                       "ledger/lib/transactions.blood": 1}, +begins
    # commit_event continues its caller's transaction. spool first checks the
    # idle connection, including a PRAGMA that reads no page.
    assert bare == {"commit_event", "spool"}, bare


def permission(c):
    # Trace only the real owner process. Track the Unix VFS reservation byte
    # (PENDING_BYTE + 1), the actual nonblocking pipe and successful write.
    # No buffer contents, children or trace artifacts leave this fixture.
    c.ready()
    trace = c.base / "owner.trace"
    cmd = [shutil.which("strace"), "-qq", "-yy", "-s", "512", "-e", "raw=write", "-o", trace,
           "-e", "trace=pipe2,fcntl,write,close,wait4,unlink,unlinkat", c.engine, "run", str(S)]
    p = subprocess.run(cmd, env=c.env, capture_output=True, timeout=LIMIT)
    assert checked("permission", p, p.stdout, p.stderr) == "WAITING 4"
    calls = trace.read_text().splitlines()
    trace.unlink()
    writers = set()
    reserved = False
    commits = sends = waits = pipes = 0
    positions = []
    for raw in calls:
        line = " ".join(raw.split())
        if line.startswith("pipe2(") and "O_NONBLOCK" in line and line.endswith(" = 0"):
            # pipe2 may print descriptors as bare numbers on return even
            # when strace decodes a pathname for later calls on the same fd.
            pair = re.match(r"pipe2\(\[\d+(?:<[^>]+>)?, (\d+)", line)
            assert pair, "nonblocking pipe descriptor pair"
            writers.add(int(pair[1]))
            pipes += 1
        if str(c.db) in line:
            if line.startswith("unlink") and f"{DB}-journal" in line and line.endswith(" = 0"):
                commits += 1
                positions.append("commit")
            if line.startswith("close(") and f"{DB}>" in line and line.endswith(" = 0"):
                reserved = False
            if line.startswith("fcntl(") and "F_SETLK," in line and line.endswith(" = 0"):
                lock = re.search(r"l_type=(F_\w+), l_whence=SEEK_SET, l_start=(\d+), l_len=(\d+)", line)
                assert lock
                offset, length = map(int, lock.groups()[1:])
                if offset <= 1073741825 and (not length or 1073741825 < offset + length):
                    reserved = lock[1] == "F_WRLCK"
                    positions.append("reserve" if reserved else "unlock")
        use = re.match(r"(write|close)\((0x[0-9a-f]+|\d+)", line)
        if use and int(use[2], 0) in writers:
            if use[1] == "close":
                writers.remove(int(use[2], 0))
            else:
                positions.append("send")
                assert reserved and commits == 2 and re.search(r", (?:0x)?8\) = (?:0x)?8$", line), positions
                sends += 1
        if line.startswith("wait4("):
            assert not reserved, (pipes, positions)
            if sends == 1:
                waits += 1
    assert (pipes, sends, commits) == (2, 1, 3) and waits > 0, (pipes, sends, commits, waits, positions)


def delayed_timer(base):
    # This is the workflow clock, independent of the guard's monotonic limits.
    c = Case(base, delay=60000, path=base / "a\n\x7f\u202e\U0001f642")
    due = S + 60000
    c.ready()
    assert c.call("run") == "WAITING 4"
    assert c.call("replace", due - 1) == "ACTIVE 3"
    assert c.call("work") == f"TIMER 4 {due}"
    c.call("fire", due - 1, error="STALE_EPOCH")
    c.write("B")
    c.call("fire", due + 1)
    assert c.call("run", due + 1) == "COMPLETED 8"
    assert c.rows("SELECT scheduled,due,fired FROM timers") == [(S, due, due + 1)]
    raw = c.call("output")
    assert all(32 <= ord(char) <= 126 for char in raw)
    assert json.loads(raw)["terminal"]["result"]["current"]["path"] == str(c.path)


def held(c, takeover):
    # Keep the handler and supervisor alive inside collect(). Both the drain
    # and the optional takeover must commit before the terminal exists.
    c.ready()
    gate = c.witness / "hold-entry"
    gate.touch(mode=0o600)
    with subprocess.Popen([c.engine, "delayed", str(S)], env=c.env,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        try:
            deadline = time.monotonic() + 10
            while not (c.witness / "synced").stat().st_size:
                assert p.poll() is None and time.monotonic() < deadline
                time.sleep(.005)
            assert c.call("inspect") == "STARTED 3 ACTIVE 2"
            c.call("drain", 2)
            assert c.call("inspect") == "STARTED 3 DRAINING 2"
            assert c.call("work") == "DRAINING 0 -1"
            c.call("finish", error="STALE_EPOCH")
            if takeover:
                assert c.call("replace") == "ACTIVE 3"
                assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
            image = c.db.read_bytes()
            assert p.poll() is None
            gate.unlink()
            result = checked("delayed", p, *p.communicate(timeout=LIMIT), "STALE_EPOCH" if takeover else None)
            if takeover:
                assert c.db.read_bytes() == image
                assert c.snapshot()["attempts"][0]["settlement"] is None
            else:
                assert result == "WAITING 4"
                c.call("finish")
                assert c.call("inspect") == "WAITING 4 IDLE 2"
                assert c.snapshot()["timer"]["dueAtUnixMs"] == D
            assert (c.witness / "synced").read_bytes() == b"\1"
        finally:
            gate.unlink(missing_ok=True)
            if p.poll() is None:
                p.kill()


def consumed(c, mode):
    c.waiting()
    c.write("B")
    c.call("fire", D)
    with c.paused(mode, D) as resume:
        assert c.snapshot()["head"] == (6 if mode == "claimed" else 7)
        resume(kill=True)
    assert c.call("replace", D + 1) == "ACTIVE 3"
    if mode == "claimed":
        assert c.call("inspect") == "READY 7 ACTIVE 3"
        assert c.call("run", D + 1) == "COMPLETED 10"
        assert c.rows("SELECT generation FROM invocations WHERE ordinal=2") == [(2,)]
        assert (c.witness / "synced").read_bytes() == b"\1\1"
    else:
        assert c.call("inspect") == "UNCERTAIN 8 ACTIVE 3"
        assert (c.witness / "synced").read_bytes() == b"\1"
        assert json.loads(c.call("output"))["terminal"] is None
    run = c.snapshot()
    assert run["outputs"][1]["value"] == dict(scheduledAt=S, dueAt=D, firedAt=D)
    [abandoned] = [event for event in run["events"] if event["type"] == "ABANDONED"]
    assert abandoned["body"]["started"] == (mode == "started")
    assert c.rows("SELECT count(*) FROM events WHERE kind='TIMER_FIRED'") == [(1,)]
    assert c.call("work") == "EMPTY 0 -1"


def late_fire(c):
    c.waiting()
    with c.paused("eligible", D) as resume:
        c.call("replace", D + 1)
        resume("STALE_EPOCH")
    assert c.call("work") == f"TIMER 4 {D}"
    with c.paused("observed", D + 1) as resume:
        c.call("fire", D + 1)
        assert resume() == "ACTIVE 4"
    assert c.call("inspect") == "READY 5 ACTIVE 4"
    assert c.rows("SELECT fired FROM timers") == [(D + 1,)]


def terminal(c, variant):
    c.ready()
    status, disposition = {
        "failed": ("FAILED", "FAILED"), "protocol-failed": ("FAILED", "PROTOCOL_FAILED"),
        "effect-request-failed": ("UNCERTAIN", "ACTIVITY_UNCERTAIN"),
        "request": ("UNCERTAIN", "ACTIVITY_UNCERTAIN"),
        "logs": ("WAITING", "TIMER_WAITING")
    }[variant]
    started = time.monotonic()
    assert c.call("run") == f"{status} 4"
    if variant == "request":
        # The request-only sender stays alive with stdout open. Require
        # shutdown without waiting for a second message or the 60 s bound.
        assert time.monotonic() - started < 5
        wire = (c.witness / "wire").read_bytes()
        end = 4 + int.from_bytes(wire[:4], "big")
        assert len(wire) == end + 4 + int.from_bytes(wire[end:end + 4], "big")
        assert json.loads(wire[end + 4:]) == dict(protocol="wharfie.activity", protocolVersion=1,
                                                  type="effect-request", sequence=1, effectId="effect-1",
                                                  attemptId=json.loads(wire[4:end])["attemptId"],
                                                  capability="store", operation="write", input={},
                                                  requestedReplayProperties=["idempotent"])
    assert c.call("inspect") == f"{status} 4 ACTIVE 2"
    assert c.rows("SELECT disposition FROM cursors") == [(disposition,)]
    run = c.snapshot()
    assert run["cursor"]["disposition"] == disposition
    if status == "FAILED":
        assert json.loads(c.call("output"))["terminal"] == dict(
            type=variant, error=dict(name="Probe", code="probe", message="failed", details={}))
    if status == "UNCERTAIN":
        assert c.rows("SELECT count(*) FROM settlements") == [(0,)]
    else:
        assert c.rows("SELECT transcript FROM settlements") == [((c.witness / "wire").read_bytes(),)]
    if variant == "logs":
        assert (c.witness / "wire").stat().st_size > 5 * 1048576


def attempt_link(base):
    # Like #526's instrument(), relink the primary objects. Its wrapper
    # requires a main writer and always targets the first file COMMIT.
    llvm = Path("/usr/lib/llvm-18/bin")
    trace = ENGINE.with_name("engine.trace")
    obj, out = base / "attempt.o", base / "attempts"
    subprocess.run([llvm / "clang", "-Wall", "-Werror", "-O2", "-fPIC", "-c", HERE / "fixtures/attempt.c",
                    "-I", ENGINE.parent / "ledger/lib", "-o", obj], check=True)
    args = (trace / "link.args").read_text().splitlines()
    assert args[-4] == "-o" and args[-1].endswith("/link.tar")
    args = [a for a in args[:-4] if not a.startswith("--symbol-ordering-file=")]
    with tarfile.open(trace / "link.tar") as archive:
        objects = {"/" + m.name.partition("/")[2]: m for m in archive if m.isfile() and m.name.endswith(".o")}
        for i, arg in enumerate(args):
            if arg.endswith(".o"):
                path = base / f"attempt-{i}.o"
                path.write_bytes(archive.extractfile(objects[arg]).read())
                args[i] = str(path)
    wraps = ("sqlite3_step", "wf_db_file", "wf_db_prepare", "wf_db_reset", "wf_db_moved",
             "sqlite3_changes", "sqlite3_get_autocommit", "sqlite3_close", "sqlite3_busy_timeout",
             "sqlite3_txn_state")
    subprocess.run([llvm / "ld.lld", *args, obj, *("--wrap=" + fn for fn in wraps), "-o", out], check=True)
    print("Attempt-only wrapped link SHA-256:", digest(out.read_bytes()))
    return out


def attempt_commit(c, operation, outcome):
    c.ready()
    mode = {"start": "claimed", "spend": "started", "settle": "reported"}[operation]
    trial = f"{operation}-{outcome}"
    committed = outcome != "veto"
    delivered = operation == "settle" or (operation == "start" and outcome == "lost")
    with fault(c, c.root, trial, mode, arg=S) as (p, expect):
        # First stop at the preceding durable head, then in the return
        # from the selected SQLite step, after all locks have been released.
        assert select.select([p.stdout], [], [], LIMIT)[0] and p.stdout.read(1) == b"+", trial
        before = c.db.read_bytes()
        go(p)
        expect(b"L" if committed else b"V")
        assert (c.db.read_bytes() == before) == (not committed or operation == "spend")
        if operation == "start" and not committed:
            assert c.call("inspect") == "CLAIMED 2 ACTIVE 2"
        elif operation == "settle" and committed:
            assert c.call("inspect") == "WAITING 4 ACTIVE 2"
            if outcome == "lost":
                c.call("fire", D)  # advance beyond the exact event under readback
        else:
            assert c.call("inspect") == "STARTED 3 ACTIVE 2"
        if operation != "settle":
            assert not (c.witness / "init").read_bytes()
        accepted = operation != "spend" and outcome == "lost"
        result = checked(trial, p, *p.communicate(b"G", timeout=LIMIT), None if accepted else "IO")
        if accepted:
            assert result == "WAITING 4"
        if operation != "spend":
            expect({"lost": b"1", "veto": b"0", "unreadable": b"E"}[outcome])
    assert not list((c.root / "guard").iterdir())
    assert len((c.witness / "init").read_text().splitlines()) == int(delivered)
    assert (c.witness / "synced").read_bytes() == b"\1" * delivered
    if accepted or (operation == "settle" and committed):
        run = c.snapshot()
        assert run["head"] == (5 if operation == "settle" and accepted else 4)
        assert run["attempts"][0]["settlement"] and run["timer"]["dueAtUnixMs"] == D
        assert c.rows("SELECT transcript FROM settlements") == [((c.witness / "wire").read_bytes(),)]
    else:
        assert c.call("replace") == "ACTIVE 3"
        if operation == "start" and not committed:
            assert c.call("inspect") == "READY 3 ACTIVE 3"
            assert c.call("work") == "ACTIVITY 3 -1"
        else:
            assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
            assert c.call("work") == "EMPTY 0 -1"
        assert not c.rows("SELECT * FROM settlements")
        assert c.snapshot()["attempts"][0]["settlement"] is None


def attempt_race(c, operation, advance, lost=False):
    # The rival gets the exact claim (or the one collected report). Both
    # processes enter the actual Blood writer with the same clock sample.
    start = operation == "start"
    mode, previous, winner = (("claimed", "CLAIMED 2", "STARTED 3") if start else
                              ("reported", "STARTED 3", "WAITING 4"))
    trial = operation + ("-lost" if lost else "-veto-peer")
    c.ready()
    with fault(c, c.root, trial, mode, arg=S) as (p, expect):
        assert select.select([p.stdout], [], [], LIMIT)[0] and p.stdout.read(1) == b"+", trial
        assert c.call("inspect") == previous + " ACTIVE 2"
        before = c.db.read_bytes()
        go(p)
        if lost:
            expect(b"L")
        else:
            expect(b"V")
            assert c.db.read_bytes() == before and c.call("inspect") == previous + " ACTIVE 2"
            go(p)  # permit the peer to write; the original remains inside sqlite3_step
            expect(b"C")
        assert c.call("inspect") == winner + " ACTIVE 2"
        seq, kind = (3, "STARTED") if start else (4, "COMPLETED")
        assert c.rows("SELECT txn,kind,observed,epoch,session=(SELECT session FROM authority) "
                      f"FROM events WHERE seq={seq}") == [(seq, kind, S, 2, 1)]
        prefix = c.rows("SELECT * FROM events ORDER BY rowid")
        if advance:
            if start:
                assert c.call("replace") == "ACTIVE 3"
                assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
            else:
                c.call("fire", D)
                assert c.call("inspect") == "READY 5 ACTIVE 2"
        image = c.db.read_bytes()
        # A genuine STARTED survives readback, then loses the launch fence.
        # D proves the vetoed event was replaced, with only its seal changed.
        checked(trial, p, *p.communicate(b"G", timeout=LIMIT), "STALE_EPOCH" if lost else "IO")
        expect(b"1" if lost else b"D0")
        assert c.db.read_bytes() == image and not (c.root / (DB + "-journal")).exists()
    assert c.rows("SELECT * FROM events ORDER BY rowid")[:seq] == prefix
    run = c.snapshot()
    assert run["head"] == seq + int(advance) and len(run["attempts"]) == 1
    assert (run["attempts"][0]["settlement"] is None) == start
    assert not list((c.root / "guard").iterdir())
    for name in ("init", "entries"):
        assert len((c.witness / name).read_bytes().splitlines()) == int(not start)
    assert (c.witness / "synced").read_bytes() == (b"" if start else b"\1")
    wire = (c.witness / "wire").read_bytes()
    assert bool(wire) == (not start)
    assert c.rows("SELECT transcript FROM settlements") == ([] if start else [(wire,)])


def abandon_commit(c, outcome):
    c.ready()
    with fault(c, c.root, "abandon-" + outcome, "abandon", arg=S) as (p, expect):
        veto = outcome == "veto"
        expect(b"V" if veto else b"L")
        assert c.call("inspect") == ("STARTED 3 ACTIVE 2" if veto else "UNCERTAIN 4 ACTIVE 2")
        # Same final disposition in either ordering. A takeover writes its
        # own abandonment at sequence four only if the original rolled back.
        assert c.call("replace") == "ACTIVE 3"
        assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
        assert c.rows("SELECT seq,epoch FROM events WHERE kind='ABANDONED'") == [(4, 3 if veto else 2)]
        image = c.db.read_bytes()
        assert checked("abandon", p, *p.communicate(b"G", timeout=LIMIT), None if outcome == "lost" else "IO") == ""
        expect({"lost": b"1", "veto": b"0", "unreadable": b"E"}[outcome])
        assert c.db.read_bytes() == image
    assert not list((c.root / "guard").iterdir()) and not (c.witness / "init").read_bytes()
    assert not c.rows("SELECT * FROM settlements") and c.call("work") == "EMPTY 0 -1"


def admission_commit(c, status, veto):
    request = encode(dict(path=str(c.path)))
    assert c.call("publish", request) == ""
    assert c.rows("SELECT schema_id FROM binding") == [(SCHEMA,)]
    empty = c.db.read_bytes()
    with fault(c, c.root, "blind-veto" if veto else "lost-pause", "admit", arg=request) as (p, expect):
        expect(b"V" if veto else b"L")
        if veto:
            assert c.db.read_bytes() == empty
            assert c.admit() == "false READY"
        assert c.call("inspect") == "READY 1 IDLE 1"
        receipts = c.rows("SELECT * FROM receipts")
        admitted = c.rows("SELECT * FROM events")
        assert len(receipts) == len(admitted) == 1
        assert c.rows("SELECT r.name,r.workflow,r.epoch,r.event_seal=e.seal,r.session=e.session "
                      "FROM receipts r JOIN events e USING(run) WHERE e.kind='ADMITTED' AND e.seq=1") == [
            ("check", "check", 1, 1, 1)]
        # A real worker consumes the single admitted run, crossing the NULL
        # invocation at the timer cursor before the creator can read back.
        assert c.call("acquire") == "ACTIVE 2"
        assert c.call("run") == "WAITING 4"
        current = dict(stepId="wait", stepIndex=1, status="WAITING", runStatus="RUNNING", invocationStatus=None)
        if status == "COMPLETED":
            c.write("B")
            c.call("fire", D)
            assert c.call("run", D) == "COMPLETED 8"
            current = dict(stepId="verify", stepIndex=2, status=status, runStatus=status, invocationStatus=status)
        assert json.loads(c.call("show"))["current"] == current
        assert p.poll() is None and not select.select([p.stdout, p.stderr], [], [], 0)[0]
        stable = contents(c.root)
        reply = checked("admit", p, *p.communicate(b"G", timeout=LIMIT), "IO" if veto else None)
        expect(b"SIAD")  # fresh BEGIN, integrity, authority and joined receipt/cursor
        assert contents(c.root) == stable
    app, revision, key, plan, *_ = ids(c.spec)
    scope = dict(appId=app, revisionId=revision, runId=key)
    document = dict(kind="wharfie.portable.start", schemaVersion=1, scope=scope, name="check",
                    workflowId="check", replayed=False, current=current)
    if not veto:
        created = json.loads(reply)
        assert created == document and created["replayed"] is False
    replay = json.loads(c.call("admit", request))
    assert replay == dict(document, replayed=True) and replay["replayed"] is True
    assert c.rows("SELECT * FROM receipts") == receipts
    assert c.rows("SELECT * FROM events WHERE kind='ADMITTED'") == admitted
    assert c.rows("SELECT run,plan FROM receipts") == [(key, plan)]
    assert c.rows("SELECT epoch,origin FROM acquisitions ORDER BY epoch") == [(1, "OFFLINE"), (2, "WORKER")]
    run = c.snapshot()
    assert run["head"] == (4 if status == "WAITING" else 8) and run["cursor"]["current"] == current
    assert contents(c.root) == stable


def worker_commit(c, mode, outcome):
    def race(epoch, expected):
        before = contents(c.root)
        with fault(c, c.root, outcome, mode, arg=S) as (p, expect):
            if outcome == "lost-read-error":
                checked(mode, p, *p.communicate(timeout=LIMIT), "IO")
                expect(b"LSE")
                state = "ACTIVE"
            else:
                veto = outcome == "blind-veto"
                expect(b"V" if veto else b"L")
                if veto:
                    assert contents(c.root) == before
                    assert c.call(mode) == f"ACTIVE {epoch}"
                c.call("drain", epoch)
                stable = contents(c.root)
                reply = checked(mode, p, *p.communicate(b"G", timeout=LIMIT), "STALE_EPOCH" if veto else None)
                expect(b"SIA" if veto else b"SIASIA")
                if not veto:
                    assert reply == f"DRAINING {epoch}"
                assert contents(c.root) == stable
                state = "DRAINING"
        assert c.call("inspect") == f"{expected} {state} {epoch}"
        assert c.rows("SELECT count(*) FROM acquisitions") == [(epoch,)]

    if mode == "acquire":
        assert c.admit() == "false READY"
        race(2, "READY 1")
    else:
        c.ready()
        with c.paused("claimed") as resume:
            race(3, "READY 3")
            resume("STALE_EPOCH")
        assert c.rows("SELECT seq,epoch FROM events WHERE kind='ABANDONED'") == [(3, 3)]
    assert not (c.witness / "init").read_bytes()


def commit_race(c, trial):
    # The original operation pauses *after* SQLite COMMIT or ROLLBACK has
    # completed but before the status reaches Blood. A peer acts in the gap.
    if trial == "lost-claim":
        c.ready()
        with fault(c, c.root, "lost-pause", "run", arg=S) as (p, expect):
            expect(b"L")
            assert c.call("inspect") == "CLAIMED 2 ACTIVE 2"
            assert c.call("replace") == "ACTIVE 3"
            checked(trial, p, *p.communicate(b"G", timeout=LIMIT), "STALE_EPOCH")
            # Exact immutable readback, then the next writer observes loss.
            expect(b"SIAIA")
        assert c.call("inspect") == "READY 3 ACTIVE 3"
        assert not (c.witness / "init").read_bytes()
        return
    if trial == "late-drain":
        c.ready()
        with c.paused("started") as resume:
            resume(kill=True)
        c.call("drain", 2)
        with fault(c, c.root, "lost-pause", "replace", arg=S) as (p, expect):
            expect(b"L")
            assert c.call("inspect") == "UNCERTAIN 4 ACTIVE 3"
            c.call("drain", 3)
            assert checked(trial, p, *p.communicate(b"G", timeout=LIMIT)) == "DRAINING 3"
            # Readback and a second snapshot using the recovered capability.
            expect(b"SIASIA")
        c.call("finish")
        assert c.call("inspect") == "UNCERTAIN 4 IDLE 3"
        assert c.rows("SELECT count(*) FROM events WHERE kind='ABANDONED'") == [(1,)]
        return
    c.waiting()
    before = c.db.read_bytes()
    with fault(c, c.root, trial, "fire", arg=D) as (p, expect):
        if trial == "lost-pause":
            expect(b"L")
            # The fire's event still proves this writer's commit after a
            # replacement and a terminal commit at a strictly later head.
            assert c.call("replace", D) == "ACTIVE 3"
            assert c.call("run", D) == "COMPLETED 8"
            checked(trial, p, *p.communicate(b"G", timeout=LIMIT))
            expect(b"SIA")
        elif trial == "lost-read-error":
            checked(trial, p, *p.communicate(timeout=LIMIT), "IO")
            expect(b"LSE")
        else:
            expect(b"V")
            assert c.db.read_bytes() == before
            c.call("fire", D)  # identical clock, epoch, session, head and body
            checked(trial, p, *p.communicate(b"G", timeout=LIMIT), "IO")
            if trial == "blind-veto":
                expect(b"SIA")
    assert c.rows("SELECT count(*) FROM events WHERE kind='TIMER_FIRED'") == [(1,)]
    assert c.rows("SELECT fired FROM timers") == [(D,)]


def drain_race(c, mode, lost):
    c.waiting()
    if mode == "finish":
        c.call("drain", 2)
    before = c.db.read_bytes()
    with fault(c, c.root, "lost-pause" if lost else "blind-veto", mode, arg=2) as (p, expect):
        expect(b"L" if lost else b"V")
        if not lost:
            assert c.db.read_bytes() == before
            c.call(mode, 2)  # identical owner, session and intended state, different operation ID
        if mode == "drain":
            c.call("finish")
        assert c.call("acquire") == "ACTIVE 3"
        [(drain, release)] = c.rows("SELECT drain_id,release_id FROM acquisitions WHERE epoch=2")
        assert drain != release and len(bytes.fromhex(drain)) == len(bytes.fromhex(release)) == 32
        stable = contents(c.root)
        checked(mode, p, *p.communicate(b"G", timeout=LIMIT), None if lost else "IO")
        expect(b"SIAP")
        assert contents(c.root) == stable
    assert c.call("inspect") == "WAITING 4 ACTIVE 3"


def damage(c, changes):
    # Each mutation has its own quiescent private DB copy. Never open the
    # original through a writable Python connection or consult guard scratch.
    for name, sql, args, *more in changes:
        root = private(c.base / name)
        db = root / DB
        shutil.copyfile(c.db, db)
        db.chmod(0o600)
        with closing(sqlite3.connect(db)) as conn:
            for statement, values in [(sql, args), *more]:
                assert conn.execute(statement, values).rowcount == 1, name
            conn.commit()
        image = db.read_bytes()
        assert image != c.db.read_bytes(), name
        c.env["WHARFIE_DATA_ROOT"] = str(root)
        try:
            c.reader(error="INTEGRITY")
            for mode in ("show", "output", "replace"):
                c.call(mode, error="INTEGRITY")
            assert db.read_bytes() == image and list(root.iterdir()) == [db], name
        except AssertionError as error:
            raise AssertionError(name, *error.args) from error
        finally:
            c.env["WHARFIE_DATA_ROOT"] = str(c.root)


def start_damage(c):
    [(raw,)] = c.rows("SELECT start FROM attempts WHERE rowid=1")
    altered = encode(dict(json.loads(raw), input=None))
    return [("missing-start", "UPDATE attempts SET start=NULL WHERE rowid=1", ()),
            ("changed-start", "UPDATE attempts SET start=? WHERE rowid=1", (altered,))]


def corruption(c):
    c.ready()
    with c.paused("started") as resume:
        damage(c, [("early-" + name, sql, args) for name, sql, args in start_damage(c)])
        assert resume() == "WAITING 4"
    c.call("fire", D)
    assert c.call("run", D) == "COMPLETED 8"
    [(raw, exit_info)] = c.rows("SELECT transcript,exit FROM settlements WHERE rowid=1")
    projected = c.rows("SELECT settlement FROM attempts ORDER BY rowid")
    assert [json.loads(p) for p, in projected] == [a["settlement"] for a in c.snapshot()["attempts"]]
    end = 4 + int.from_bytes(raw[:4], "big")
    terminal = json.loads(raw[end + 4:])
    changed = encode(dict(terminal, result=None)).encode()
    damaged = raw[:end] + len(changed).to_bytes(4, "big") + changed
    # Even when the attacker's changed blob agrees with the updated digest
    # columns, the terminal must still match both the sealed event and output.
    forged = (damaged, digest(damaged), digest(changed), digest(b"[" + changed + b"]"))
    # Change the exit facts in the evidence and its projection together. The
    # two agree, so only verifying the facts themselves can refuse them.
    unproved = [(f"unproved-{fact}", "UPDATE settlements SET exit=? WHERE rowid=1",
                 (encode(dict(json.loads(exit_info), **{fact: False})),),
                 ("UPDATE attempts SET settlement=? WHERE rowid=1",
                  (encode(dict(json.loads(projected[0][0]), **{fact: False})),)))
                for fact in ("stdoutEnded", "groupExited", "reporterStopped")]
    # A copied fence would also fail the store-wide count of distinct fences.
    fence = digest(b"extra")
    fresh = (fence, digest(fence.encode()))
    attempt = "attempt,generation,epoch,?,?,status,start,start_digest,settlement FROM attempts WHERE rowid=1"
    settlement = "transcript,exit,start_digest,frames_digest,terminal_digest,raw_digest FROM settlements WHERE rowid=1"
    damage(c, start_damage(c) + unproved + [
        ("missing-output", "DELETE FROM outputs WHERE ordinal=0", ()),
        ("changed-output", "UPDATE outputs SET value='null',digest=? WHERE ordinal=0", (digest(b"null"),)),
        ("missing-protocol", "UPDATE settlements SET transcript=? WHERE rowid=1", (raw[:end],)),
        ("changed-protocol", "UPDATE settlements SET transcript=? WHERE rowid=1", (damaged,)),
        ("changed-settlement", "UPDATE settlements SET transcript=?,raw_digest=?,terminal_digest=?,frames_digest=? WHERE rowid=1", forged),
        ("missing-exit", "UPDATE settlements SET exit=NULL WHERE rowid=1", ()),
        ("missing-projection", "UPDATE attempts SET settlement=NULL WHERE rowid=1", ()),
        ("foreign-projection", "UPDATE attempts SET settlement=? WHERE rowid=1", projected[1]),
        ("false-exit-projection", "UPDATE attempts SET settlement=? WHERE rowid=1",
         (encode(dict(json.loads(projected[0][0]), leaderExitCode=1)),)),
        ("changed-exit", "UPDATE settlements SET exit=? WHERE rowid=1", (encode(dict(json.loads(exit_info), leaderExitCode=1)),)),
        ("missing-eof", "UPDATE settlements SET exit=? WHERE rowid=1", (encode(dict(json.loads(exit_info), stdoutEnded=False)),)),
        ("changed-generation", "UPDATE invocations SET generation=2 WHERE ordinal=0", ()),
        ("changed-selection", "UPDATE invocations SET input='null',digest=? WHERE ordinal=2", (digest(b"null"),)),
        ("wrong-attempt", "UPDATE attempts SET attempt=(SELECT attempt FROM attempts WHERE rowid=2) WHERE rowid=1", ()),
        ("wrong-cursor", "UPDATE cursors SET continuation=(SELECT continuation FROM timers)", ()),
        ("consumed-id", "UPDATE timers SET timer='wft_'||substr(continuation,5)", ()),
        ("consumed-due", "UPDATE timers SET due=due+1", ()),
        ("consumed-fire", "UPDATE timers SET fired=NULL", ()),
        ("missing-timer", "DELETE FROM timers", ()),
        ("reordered", "UPDATE events SET rowid=12 WHERE seq=2", ()),
        # No body or projection repeats a start's time. Only the seal binds it.
        ("changed-start-time", "UPDATE events SET observed=observed+1 WHERE seq=7", ()),
        ("wrong-ordinal", "UPDATE events SET txn=txn-1 WHERE seq=6", ()),
        ("wrong-fence", "UPDATE attempts SET fence=fence_digest WHERE rowid=2", ()),
        ("extra-attempt", "INSERT INTO attempts SELECT run,'extra'," + attempt, fresh),
        ("orphan-attempt", "INSERT INTO attempts SELECT 'orphan',invocation," + attempt, fresh),
        ("extra-settlement", "INSERT INTO settlements SELECT run,'extra'," + settlement, ()),
        ("orphan-settlement", "INSERT INTO settlements SELECT 'orphan',attempt," + settlement, ()),
        ("orphan-timer", "INSERT INTO timers SELECT 'orphan',continuation,timer,scheduled,due,fired FROM timers", ()),
        ("orphan-output", "INSERT INTO outputs SELECT 'orphan',step,ordinal,value,digest FROM outputs WHERE ordinal=0", ()),
        ("extra-work", "INSERT INTO work SELECT run,app,revision,1,'x','ACTIVITY','y',NULL FROM runs", ()),
        ("old-session", "UPDATE receipts SET session=(SELECT session FROM authority)", ()),
        ("receipt-nonce", "UPDATE receipts SET admission_id=session", ()),
    ])
    assert c.snapshot()["head"] == 8


def proof(c):
    c.waiting()
    a = c.snapshot()["attempts"][0]
    target = [ids(c.spec)[2], a["invocationId"], a["attemptId"], "1"]
    raw = (c.witness / "wire").read_bytes()
    image = c.db.read_bytes()
    assert c.reader(*target, data=raw) == "verified"
    c.reader(*target[:-1], "2", data=raw, error="NOT_FOUND")
    c.reader(*target, data=raw[:-1], error="INTEGRITY")
    assert image == c.db.read_bytes()
    twin = Case(private(c.base / "twin"), path=c.path)
    twin.waiting()
    other = twin.snapshot()["attempts"][0]
    assert a["attemptId"] == other["attemptId"] and a["fenceDigest"] != other["fenceDigest"]
    unchanged = twin.db.read_bytes()
    twin.reader(*target, data=raw, error="foreign-attempt")
    assert twin.db.read_bytes() == unchanged
    lost = Case(private(c.base / "lost"), path=c.path)
    lost.ready()
    with lost.paused("claimed") as resume:
        resume(kill=True)
    lost.call("replace")
    lost.call("abandon")
    assert lost.call("inspect") == "UNCERTAIN 6 ACTIVE 3"
    failed = lost.snapshot()["attempts"][1]
    assert failed["attemptId"] != a["attemptId"] and failed["generation"] == 2
    unchanged = lost.db.read_bytes()
    lost.reader(*target[:2], failed["attemptId"], "2", data=raw, error="foreign-attempt")
    assert lost.db.read_bytes() == unchanged


def ownership(c):
    guard = private(c.root / "guard")
    c.reader(error="WRONG_STORE")
    c.call("admit", encode(dict(path=str(c.path))), error="WRONG_STORE")
    assert list(c.root.iterdir()) == [guard]
    guard.rmdir()
    c.ready()
    (c.root / "guard").symlink_to(c.witness)
    c.call("replace", error="WRONG_STORE")
    (c.root / "guard").unlink()
    with c.paused("prepared") as resume:
        handler = c.engine.with_name("handler")
        saved = c.base / "saved"
        handler.rename(saved)
        shutil.copyfile(saved, handler)
        handler.chmod(0o500)
        resume("INTEGRITY")
        saved.replace(handler)
    assert c.call("inspect") == "READY 1 ACTIVE 2"
    assert not (c.witness / "init").read_bytes()


def launch_cut(c, mode, sent):
    c.ready()
    with c.paused(mode) as resume:
        assert c.call("inspect") == "STARTED 3 ACTIVE 2"
        [(start,)] = c.rows("SELECT start FROM attempts")
        [path] = (c.root / "guard").glob("*/frames")
        raw = path.read_bytes()
        facts = json.loads(os.getxattr(path, "user.wharfie.guard"))
        assert raw == len(start.encode()).to_bytes(4, "big")[:sent]
        assert facts["sent"] == sent and not facts["received"] and not facts["eligible"]
        assert facts["sha256"] == digest(raw)
        assert resume() == "UNCERTAIN 4"
    assert len((c.witness / "init").read_text().splitlines()) == 1
    assert all(not (c.witness / name).read_bytes() for name in ("entries", "synced", "wire"))
    assert not list((c.root / "guard").iterdir())
    run = c.snapshot()
    assert run["events"][-1]["type"] == "ABANDONED" and run["events"][-1]["body"]["started"]
    assert run["attempts"][0]["settlement"] is None and not run["outputs"]
    assert c.call("work") == "EMPTY 0 -1"


def withhold(c):
    c.ready()
    assert c.call("withhold-exit") == "UNCERTAIN 4"
    assert (c.witness / "synced").read_bytes() == b"\1"
    raw = (c.witness / "wire").read_bytes()
    assert json.loads(raw[8 + int.from_bytes(raw[:4], "big"):])["type"] == "completed"
    run = c.snapshot()
    assert not run["outputs"] and run["attempts"][0]["settlement"] is None
    assert run["events"][-1]["type"] == "ABANDONED" and run["events"][-1]["body"]["started"]


def exercise(name, test, *args, variant="handler", engine=ENGINE, **options):
    with TemporaryDirectory() as root:
        test(Case(Path(root), variant, engine, **options), *args)
    print("passed:", name)


if __name__ == "__main__":
    check_bundle()
    entry_sources()
    print("passed: every transaction source uses the checked entry")
    exercise("replay and consumed timer", success)
    exercise("published READY without admission or authority", published)
    exercise("worker, drain and release refusals with unchanged store", authority_refusals)
    for mode in ("claimed", "started"):
        exercise(f"live admission and retained ACTIVE drain at {mode}", occupied, mode)
        for operation in ("claim", "fire"):
            exercise(f"fence pre-polled {operation} and preserve its run on takeover at {mode}",
                     occupied_candidate, operation, mode)
    exercise("due timer fires ahead of a runnable activity", due_timer)
    exercise("future timer never holds up a runnable activity", future_timer)
    exercise("overdue timers fire in due order against run IDs", overdue_timers)
    exercise("death before start", recovery)
    for mode in ("started", "reported"):
        exercise(f"drain and replace at {mode}", replaced, mode)
    exercise("nine stale comparisons then exact settlement", stale)
    exercise("seven inconsistent reports then exact settlement", mismatches)
    exercise("six altered timer candidates then one exact fire", candidates)
    exercise("altered start refused at release without delivery", altered)
    exercise("draining owner refused for the slot and a due timer", draining_owner)
    exercise("clock behind a fire at poll: another run's activity proceeds", behind_poll)
    exercise("clock behind a fire at poll: nothing claimed until it catches up", behind_alone)
    exercise("clock behind a fire at claim: no generation, no write", behind_claim)
    exercise("clock behind a fire at start: no write", behind_start, False)
    exercise("clock behind a fire at start after takeover: lost slot reported first", behind_start, True)
    exercise("replay refuses an early STARTED and keeps an early CLAIMED", behind_history)
    exercise("same ticket and guard start once the clock catches up", retried_start, "retry")
    exercise("same ticket starts with a replacement guard during a drain", retried_start, "fresh-guard")
    exercise("takeover fences a start that was waiting for the clock", retried_start, "retry", True)
    for delta in (-1, 0):
        exercise(f"timer due at MAX_SAFE{delta:+d} survives takeover and fires", overflow_boundary, delta)
    for mode in ("reported", "stale", "mismatches"):
        exercise(f"timer overflow retains verified capture ({mode})", overflow, mode)
    exercise("unconfirmed capture stays uncertain at timer overflow", overflow_unverified,
             engine=ENGINE.with_name("observer"))
    for direct in (True, False):
        plan = dict(pause=2 if direct else 3)
        order = "after the first fire" if direct else "after verify"
        exercise(f"second timer {order}: stale first fire, takeover, completion and drain", second_timer, direct, **plan)
        for delta in (0, 1):
            exercise(f"second timer {order} due at MAX_SAFE{delta:+d}", second_overflow, direct, delta, **plan)
    for direct in (True, False):
        order = "an activity" if direct else "a timer"
        for size, selected in ((MAX_REQUEST, True), (MAX_REQUEST + 1, True), (MAX_REQUEST + 1, False)):
            use = "selected" if selected else "not selected"
            exercise(f"{size}-byte request after {order}, {use}", request_limit, direct, size, selected,
                     variant="sized", plan=sized_plan(direct, selected))
    exercise("drain at preparation, claim and eligibility; lost drain receipt", drain)
    exercise("no repeat permission for another prepared guard", duplicate)
    exercise("no permission on reopen with the original ticket and guard", reopened)
    with TemporaryDirectory() as directory:
        delayed_timer(Path(directory))
    print("passed: 60 s authored delay, late eligibility and escaped output")
    exercise("finish active supervision during drain", held, False)
    exercise("replace during a physical entry", held, True)
    for mode in ("claimed", "started"):
        exercise(f"recover verify after fire at {mode}", consumed, mode)
    exercise("both writer orderings at original due", late_fire)
    for variant in ("failed", "protocol-failed", "effect-request-failed", "request", "logs"):
        exercise(variant, terminal, variant, variant=variant)
    exercise("guard membership and changed prepared image", ownership)
    exercise("read-only spool refusal, writable provisioning and guard open errors", spool)
    for mode, sent in (("released", 0), ("mid-header", 2)):
        exercise(f"armed {mode}: {sent} bytes, no settlement", launch_cut, mode, sent,
                 engine=ENGINE.with_name("observer"))
    exercise("withheld group confirmation", withhold, engine=ENGINE.with_name("observer"))
    exercise("separate verifier and foreign fences", proof)
    exercise("isolated prefix, retained evidence and projection damage", corruption)
    exercise("reserved lock at permission write, unlocked at wait", permission)
    with TemporaryDirectory() as directory:
        attempts = attempt_link(Path(directory))
        for operation in ("start", "spend", "settle"):
            for outcome in ("lost", "veto", "unreadable"):
                if operation == "spend" and outcome == "unreadable":
                    continue  # no durable readback can establish a TEMP-only spend
                exercise(f"ambiguous {operation} COMMIT: {outcome}", attempt_commit, operation, outcome,
                         engine=attempts)
        for operation in ("start", "settle"):
            for advance in (False, True):
                when = "after advancement" if advance else "at the same head"
                exercise(f"hidden {operation} rollback: competing seal {when}", attempt_race,
                         operation, advance, engine=attempts)
        exercise("lost STARTED reply before takeover and launch", attempt_race, "start", True, True,
                 engine=attempts)
        for outcome in ("lost", "veto", "unreadable"):
            exercise(f"ambiguous abandonment before replacement: {outcome}", abandon_commit, outcome,
                     engine=attempts)
        wrapped = instrument(Path(directory))
        for status in ("WAITING", "COMPLETED"):
            exercise(f"lost admission reply after execution to {status}", admission_commit, status, False,
                     engine=wrapped)
        exercise("hidden admission rollback before competing admission and execution", admission_commit,
                 "WAITING", True, engine=wrapped)
        for mode in ("acquire", "replace"):
            for outcome in ("lost-pause", "blind-veto", "lost-read-error"):
                if mode == "replace" and outcome == "lost-pause":
                    continue  # late-drain below already interposes after successful replacement
                exercise(f"ambiguous {mode} COMMIT: {outcome}", worker_commit, mode, outcome, engine=wrapped)
        for trial in ("lost-pause", "lost-read-error", "blind-veto", "veto-lost", "late-drain", "lost-claim"):
            exercise("ambiguous commit: " + trial, commit_race, trial, engine=wrapped)
        for direct in (True, False):
            for trial in ("lost-pause", "blind-veto"):
                order = "after the first fire" if direct else "after verify"
                exercise(f"ambiguous second fire {order}: {trial}", second_commit, direct, trial,
                         engine=wrapped, pause=2 if direct else 3)
        for mode in ("drain", "finish"):
            for lost in (True, False):
                outcome = "lost reply" if lost else "hidden rollback"
                exercise(f"{mode} after reacquisition: {outcome}", drain_race, mode, lost, engine=wrapped)
        for change in ("version", "binding", "checksum", "count"):
            exercise(f"8192-byte page rollback: refuse {change} then recover original", rollback_identity,
                     change, engine=wrapped)
        exercise("8192-byte cold journal reused during its check", reused_journal, engine=wrapped)
    for second in (False, True):
        exercise(f"8192-byte {'second' if second else 'first'} synced header zeroed", damaged_header, second)
    exercise("8192-byte damaged header above a page restored in main", later_header)
    exercise("8192-byte journal trailer with and without its live writer", live_trailer)
    exercise("8192-byte page data holding the journal magic", binary_journal)
    exercise("m1.3 initial layout and admission counts", layout)
    for version in (2, 3):
        with TemporaryDirectory() as directory:
            cross_profile(Path(directory), version)
        print(f"passed: blood.m1.{5-version} refuses reads and writes on clean and hot blood.m1.{version}")
    with TemporaryDirectory() as directory:
        cross_profile(Path(directory), 3, guarded=True)
    print("passed: standalone refuses clean and hot execution roots with guard/")
    exercise("timer replay savepoint and refused overlapping calls", handoff)
    exercise("two starts on one connection with separate one-use permissions", retained)
    for mode in ("claimed", "started", "reported", "eligible", "reader"):
        exercise(f"denied SHARED at {mode}: preserve mismatched hot store", interrupted, mode, True)
    exercise("denied SHARED at started: recover then launch once", interrupted, "started", False)
