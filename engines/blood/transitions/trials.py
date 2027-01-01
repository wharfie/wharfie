"""Private operation-level Linux controls. Never print rows, frames or tokens."""

from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import os
import select
import shutil
import sqlite3
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "ledger"))
from trials import CONTRACT, DB, ENGINE, PIN, check_bundle, digest, encode, ids, lock, private

S = 1700000000000
D = S + 2000
LIMIT = 30
SCHEMA = "blood.m1.3"
FILES = json.loads((CONTRACT / "timer-replay-01.json").read_bytes())["files"]


def checked(mode, p, out, err, error=None):
    # Report fixed classifications only. In particular no witness stderr.
    safe = ("STALE_EPOCH", "INTEGRITY", "WRONG_STORE", "IO", "CONTROL", "OWNER_ACTIVE",
            "NOT_FOUND", "foreign-attempt")
    actual = next((v for v in safe if err == (v + "\n").encode()), "other")
    assert p.returncode == int(error is not None), (mode, p.returncode, actual, len(out), len(err))
    assert err == ((error + "\n").encode() if error else b""), (mode, error, actual)
    assert not error or not out, mode
    return out.decode().strip()


class Case:
    def __init__(self, base, variant="handler", engine=ENGINE, path=None):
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
        source = CONTRACT / "driver/witness.go" if variant != "logs" else HERE.parent / "guard/fixtures/control.go"
        spec["inputs"].update(
            source=digest(encode([variant, digest(source.read_bytes())]).encode()),
            runtime=lock(HERE.parent / "ledger/lib", HERE.parent / "guard/lib", HERE / "lib", HERE / "probe"),
            loader=lock(HERE.parent / "stage/lib", HERE / "workspace.blood", HERE / "build.sh"),
            dependencies=lock(HERE.parent / "codec/lib", Path.cwd() / "experiments/blood-runtime/toolchain/lock.sh"),
        )
        for name, program in (("engine", engine), ("handler", ENGINE.with_name(variant))):
            data = program.read_bytes()
            shutil.copyfile(program, stage / name)
            (stage / name).chmod(0o500)
            spec["payloads"][name] = dict(bytes=len(data), sha256=digest(data))
        self.spec = spec
        pin = stage / "descriptor.json"
        pin.write_text(encode(spec))
        pin.chmod(0o400)
        self.env = {PIN: digest(pin.read_bytes()), "WHARFIE_PORTABLE_DESCRIPTOR": str(pin),
                    "WHARFIE_DATA_ROOT": str(self.root), "WHARFIE_SETTING_WITNESS": str(self.witness)}

    def write(self, name):
        temporary = self.base / "new"
        raw = FILES[name]["utf8"].encode()
        assert len(raw) == FILES[name]["bytes"] and digest(raw) == FILES[name]["sha256"]
        temporary.write_bytes(raw)
        temporary.replace(self.path)

    def call(self, mode, arg=S, *, error=None):
        p = subprocess.run([self.engine, mode, str(arg)], env=self.env, capture_output=True, timeout=LIMIT)
        return checked(mode, p, p.stdout, p.stderr, error)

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
    def paused(self, mode, now=S):
        p = subprocess.Popen([self.engine, mode, str(now)], env=self.env,
                             stdout=subprocess.PIPE, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            assert select.select([p.stdout], [], [], LIMIT)[0], (mode, "timeout")
            if p.stdout.read(1) != b"+":
                checked(mode, p, *p.communicate(timeout=LIMIT))
                raise AssertionError((mode, "missed pause"))

            def resume(error=None, kill=False):
                if kill:
                    p.kill()
                    assert p.communicate(timeout=LIMIT) == (b"", b"") and p.returncode == -9
                    return
                return checked(mode, p, *p.communicate(b"G", timeout=LIMIT), error)

            yield resume
            assert p.poll() is not None
        finally:
            if p.poll() is None:
                p.kill()
                p.communicate(timeout=LIMIT)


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
        "logs": ("WAITING", "TIMER_WAITING")
    }[variant]
    assert c.call("run") == f"{status} 4"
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


def exercise(name, test, *args, variant="handler", engine=ENGINE):
    with TemporaryDirectory() as root:
        test(Case(Path(root), variant, engine), *args)
    print("passed:", name)


if __name__ == "__main__":
    check_bundle()
    exercise("replay and consumed timer", success)
    exercise("death before start", recovery)
    for mode in ("started", "reported"):
        exercise(f"drain and replace at {mode}", replaced, mode)
    exercise("eight stale comparisons then exact settlement", stale)
    exercise("both writer orderings at original due", late_fire)
    for variant in ("failed", "protocol-failed", "effect-request-failed", "logs"):
        exercise(variant, terminal, variant, variant=variant)
