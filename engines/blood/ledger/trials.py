"""Independent, dispatch-disabled Linux proof. Never log private rows."""

from base64 import urlsafe_b64encode
from contextlib import closing, contextmanager
from copy import deepcopy
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import select
import shutil
import signal
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time


ENGINE, CONTRACT = map(Path, sys.argv[1:])
HERE = Path(__file__).resolve().parent
BUNDLE = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"
SCHEMA = "blood.m1.1"
DB = "blood.sqlite3"
PIN = "WHARFIE_PORTABLE_DESCRIPTOR_SHA256"
EXIT = {"USAGE": 2, "MAPPER": 2, "DESCRIPTOR": 2, "NOT_FOUND": 3,
        "CONFLICT": 4, "OWNER_ACTIVE": 4, "STALE_EPOCH": 4,
        "WRONG_STORE": 5, "UNSUPPORTED": 5, "INTEGRITY": 6, "IO": 6}
TIMEOUT = 10


def digest(data):
    return sha256(data).hexdigest()


def encode(value):
    # Independent subset: ASCII non-index keys and small integer numbers.
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def identity(domain, prefix, body):
    raw = sha256(domain.encode() + b"\0" + encode(body).encode()).digest()
    return prefix + "_" + urlsafe_b64encode(raw).rstrip(b"=").decode()


def check_bundle():
    members = json.loads((CONTRACT / "profiles.json").read_bytes())["suiteFiles"]
    files = [CONTRACT / p for p in members]
    files += [p for p in (CONTRACT / "vectors").rglob("*") if p.is_file()]
    h = sha256()
    for p in sorted(files, key=lambda p: p.as_posix().encode()):
        data = p.read_bytes()
        h.update(p.relative_to(CONTRACT).as_posix().encode() + b"\0")
        h.update(str(len(data)).encode() + b"\0" + data)
    assert len(files) == 32 and h.hexdigest() == BUNDLE
    print("Case bundle SHA-256 (32 files):", BUNDLE)


def lock(*paths):
    files = [p for path in paths for p in (path.rglob("*") if path.is_dir() else [path]) if p.is_file()]
    return digest(encode({str(p.relative_to(Path.cwd())): digest(p.read_bytes()) for p in files}).encode())


def descriptor():
    d = json.loads((CONTRACT / "descriptor.json").read_bytes())
    d["engine"] = "blood"
    d["inputs"].update(
        source=lock(HERE / "sentinel"),
        dependencies=lock(Path.cwd() / "experiments/blood-runtime/toolchain/lock.sh"),
        runtime=lock(HERE / "lib", HERE / "probe", HERE.parent / "codec/lib"),
        loader=lock(HERE.parent / "stage/lib", HERE / "workspace.blood", HERE / "build.sh"),
    )
    for name in ("engine", "handler"):
        raw = ENGINE.with_name(name).read_bytes()
        d["payloads"][name] = {"bytes": len(raw), "sha256": digest(raw)}
    return d


def ids(d, name="check", workflow="check"):
    c = d["contract"]
    app, definition = c["appId"], c["workflows"][workflow]
    revision = identity("wharfie:portable-revision:v1", "wrv1", dict(
        kind="portableRevision", descriptorVersion=1, schemaVersion=1, engine="blood",
        inputs=d["inputs"], contract=c))
    plan = identity("wharfie:workflow-plan:v1", "wfp", dict(
        kind="workflowPlan", schemaVersion=1, appId=app, workflowId=workflow,
        revisionId=revision, definition=definition))
    run = identity("wharfie:workflow-run:v1", "wfr", dict(appId=app, idempotencyKey=name))
    first = definition["steps"][0]
    step = dict(runId=run, stepId=first["id"], stepIndex=0)
    cont = identity("wharfie:workflow-continuation:v1", "wfc", dict(step, planId=plan))
    invocation = identity("wharfie:workflow-invocation:v1", "wfi", dict(
        step, activityId=first["activity"], continuationId=cont))
    return app, revision, run, plan, cont, invocation


def private(path):
    path.mkdir(mode=0o700)
    return path


def contents(root):
    result = {}
    for p in root.rglob("*"):
        data = os.readlink(p) if p.is_symlink() else p.read_bytes() if p.is_file() else None
        st = p.lstat()
        result[str(p.relative_to(root))] = (st.st_mode, st.st_ino, st.st_mtime_ns, data)
    return result


def result(mode, rc, out, err, error=None):
    expected = (EXIT[error], (error + "\n").encode()) if error else (0, b"")
    # Never dump arbitrary process output, environment, rows or request data.
    actual = next((k for k in EXIT if err == (k + "\n").encode()), "other")
    assert (rc, err) == expected, (mode, error, rc, actual, len(out), len(err))
    assert not error or not out, mode
    return out


class Fixture:
    def __init__(self, base):
        self.base = base
        self.stage = private(base / "stage")
        self.engine = self.stage / "engine"
        self.file = self.stage / "descriptor.json"
        for name in ("engine", "handler"):
            path = self.stage / name
            shutil.copyfile(ENGINE.with_name(name), path)
            path.chmod(0o500)
        self.d = descriptor()
        self.p, self.q = str(base / "input"), str(base / "other")
        self.pin(encode(self.d).encode())

    def pin(self, data):
        self.file.unlink(missing_ok=True)
        self.file.write_bytes(data)
        self.file.chmod(0o400)
        self.env = {"WHARFIE_PORTABLE_DESCRIPTOR": str(self.file), PIN: digest(data)}

    def command(self, root, mode, name="check", path=None, workflow="check", raw=None, replace=None):
        argv = [self.engine, mode, name]
        if replace is not None:
            argv.append(str(replace))
        if path is not None or raw is not None:
            argv.extend([workflow, raw if raw is not None else encode(dict(path=path))])
        return argv, dict(self.env, WHARFIE_DATA_ROOT=str(root))

    def call(self, root, mode, *, error=None, **kw):
        argv, env = self.command(root, mode, **kw)
        proc = subprocess.run(argv, env=env, capture_output=True, timeout=TIMEOUT)
        return result(mode, proc.returncode, proc.stdout, proc.stderr, error)

    def receipt(self, out, replayed=None, *, name="check", epoch=1, state="IDLE", workflow="check"):
        app, rev, run, *_ = ids(self.d, name, workflow)
        first = self.d["contract"]["workflows"][workflow]["steps"][0]
        doc = dict(schemaVersion=1, scope=dict(appId=app, revisionId=rev, runId=run),
                   current=dict(stepId=first["id"], stepIndex=0, status="READY",
                                runStatus="RUNNING", invocationStatus="RUNNABLE"))
        if replayed is None:
            doc.update(kind="wharfie.portable.inspect", authority=dict(state=state, epoch=epoch), timer=None)
        else:
            doc.update(kind="wharfie.portable.start", name=name, workflowId=workflow, replayed=replayed)
        assert out.endswith(b"\n") and out.count(b"\n") == 1 and json.loads(out) == doc

    def start(self, root, path, replayed=False, name="check", workflow="check"):
        out = self.call(root, "start", name=name, path=path, workflow=workflow)
        self.receipt(out, replayed, name=name, workflow=workflow)


def rows(root):
    # Never allow the external observer to perform SQLite recovery.
    assert set(contents(root)) == {DB}
    uri = (root / DB).as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        tables = {t for (t,) in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        assert tables == {"binding", "acquisitions", "authority", "events", "receipts",
                          "runs", "plans", "cursors", "invocations", "work"}
        return {t: db.execute(f"SELECT * FROM {t} ORDER BY rowid").fetchall() for t in tables}


def check(f, root, path):
    app, rev, run, plan, cont, invocation = ids(f.d)
    definition = f.d["contract"]["workflows"]["check"]
    before = contents(root)
    data = rows(root)
    assert data["binding"] == [("blood", app, rev, SCHEMA, "READY")]
    assert data["authority"] == [(1, "IDLE", 1, None)]
    [(epoch, session, origin)] = data["acquisitions"]
    assert (epoch, origin) == (1, "OFFLINE") and len(bytes.fromhex(session)) == 32
    session_hash = digest(session.encode())
    caller, value = {"metadata": {}}, {"path": path}
    binding = dict(caller=caller, input=value, workflowId="check", planId=plan, revisionId=rev)
    body = dict(caller=caller, input=value, workflowId="check", planId=plan, name="check")
    [(rid, seq, txn, kind, observed, ep, raw, step, ordinal, payload, seal)] = data["events"]
    assert (rid, seq, txn, kind, ep, raw, step, ordinal) == (run, 1, 1, "ADMITTED", 1, session, "capture", 0)
    assert payload == encode(body) and 0 < observed <= time.time_ns() // 1_000_000
    assert seal == digest("\0".join([SCHEMA, "blood", app, rev, run, "1", "1", "ADMITTED",
                                     str(observed), "1", session, "capture", "0", payload]).encode())
    assert data["receipts"] == [(run, "check", "check", plan, encode(value), encode(caller),
                                 1, session, session_hash, seal, encode(binding))]
    assert data["runs"] == [(run, app, rev, 1)]
    assert data["plans"] == [(run, plan, encode(definition))]
    assert data["cursors"] == [(run, 1, plan, cont, "capture", 0, "READY", "RUNNING", "RUNNABLE", "ACTIVITY_RUNNABLE")]
    assert data["invocations"] == [(run, invocation, "capture", "capture", 0, cont,
                                    encode(value), digest(encode(value).encode()), "RUNNABLE", 0)]
    assert data["work"] == [(run, app, rev, 1, cont, "ACTIVITY", invocation, None)]
    f.receipt(f.call(root, "inspect"))
    assert f.call(root, "audit") == f"1 {session_hash} null\n".encode()
    assert before == contents(root)


def basic(f):
    root = private(f.base / "basic")
    f.call(root, "inspect", error="NOT_FOUND")
    f.call(root, "start", path="relative", error="MAPPER")
    assert not contents(root)
    f.start(root, f.p)
    check(f, root, f.p)
    before = contents(root)
    f.start(root, f.p, True)
    f.call(root, "start", path=f.q, error="CONFLICT")
    assert before == contents(root)
    print("Cold read, immutable request, exact replay and changed-input conflict passed")


@contextmanager
def paused(f, root, mode, boundary, *, path=None, epoch=None, name="check"):
    """Associate one process and request with one dedicated notification pipe."""
    argv, env = f.command(root, mode, name=name, path=path or f.p)
    rd, wr = os.pipe()
    try:
        p = subprocess.Popen([*argv, str(wr)], env=env, pass_fds=(wr,),
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    finally:
        os.close(wr)
    try:
        assert select.select([rd], [], [], TIMEOUT)[0], mode
        line = os.read(rd, 256)
        if not line:
            result(mode, p.wait(TIMEOUT), *p.communicate(timeout=TIMEOUT))
        run = ids(f.d, name)[2]
        assert line == f"{boundary} 1 {run} null {epoch or 'null'}\n".encode(), mode
        assert p.poll() is None and not select.select([p.stdout, p.stderr], [], [], 0)[0]
        yield p
    finally:
        os.close(rd)
        if p.poll() is None:
            p.kill()
        p.communicate(timeout=TIMEOUT)


def go(p):
    p.stdin.write(b"G")
    p.stdin.flush()


def finish(p, mode, error=None):
    out, err = p.communicate(timeout=TIMEOUT)
    return result(mode, p.returncode, out, err, error)


def kill(p):
    p.kill()
    assert p.communicate(timeout=TIMEOUT) == (b"", b"")
    assert p.returncode == -signal.SIGKILL


def directory_lock(root, *, held):
    fd = os.open(root, os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        assert held
    else:
        assert not held
    finally:
        os.close(fd)


def races(f):
    for mode, boundary in (("race", "before-initialization"), ("before-writer", "before-writer")):
        for kind, other in (("duplicate", f.p), ("conflict", f.q)):
            root = private(f.base / f"{mode}-{kind}")
            with paused(f, root, mode, boundary) as p, paused(f, root, mode, boundary, path=other) as q:
                assert p.pid != q.pid
                directory_lock(root, held=False)
                if mode == "race":
                    assert not contents(root)
                else:
                    assert not rows(root)["authority"]
                go(p)
                go(q)
                calls = [(path, proc.wait(TIMEOUT), *proc.communicate(timeout=TIMEOUT))
                         for proc, path in ((p, f.p), (q, other))]
            winning = []
            for path, rc, out, err in calls:
                result(mode, rc, out, err, "CONFLICT" if rc and kind == "conflict" else None)
                if not rc:
                    replay = json.loads(out)["replayed"]
                    assert isinstance(replay, bool) and (not replay or kind == "duplicate")
                    f.receipt(out, replay)
                    if not replay:
                        winning.append(path)
            [winner] = winning
            check(f, root, winner)
            before = contents(root)
            f.start(root, winner, True)
            f.call(root, "start", path=f.p if winner == f.q else f.q, error="CONFLICT")
            assert contents(root) == before
            print(f"{mode} / {kind}: two processes, one READY decision, winner bound at all three inputs")


def empty_store(f, root):
    data = rows(root)
    assert data.pop("binding") == [("blood", *ids(f.d)[:2], SCHEMA, "READY")]
    assert not any(data.values())


def cuts(f):
    for mode, boundary in (("before-publication", "root-before-publication"),
                           ("after-publication", "root-published")):
        root = private(f.base / mode)
        with paused(f, root, mode, boundary) as p:
            directory_lock(root, held=True)
            if mode == "before-publication":
                assert not contents(root)
            else:
                empty_store(f, root)
            kill(p)
        directory_lock(root, held=False)
        before = contents(root)
        f.call(root, "inspect", error="NOT_FOUND")
        assert before == contents(root)
        f.start(root, f.p)
        check(f, root, f.p)
        print(f"{boundary}: SIGKILL under exclusive directory lock, inspect absent, restart IDLE 1")

    root = private(f.base / "abort")
    assert f.call(root, "abort", path=f.p) == b"rolled-back 1\n"
    empty_store(f, root)
    f.start(root, f.p)
    check(f, root, f.p)
    print("Flushed rollback: no consumed epoch, no partial rows")

    for mode in ("before-commit", "after-commit"):
        root = private(f.base / mode)
        with paused(f, root, mode, mode, epoch=1) as p:
            directory_lock(root, held=False)
            if mode == "before-commit":
                assert (root / (DB + "-journal")).read_bytes().startswith(bytes.fromhex("d9d505f920a163d7"))
            else:
                check(f, root, f.p)
            kill(p)
        before = contents(root)
        if mode == "before-commit":
            other_revision(f, root)
            f.call(root, "start", path="relative", error="MAPPER")
            assert before == contents(root)
            f.call(root, "inspect", error="NOT_FOUND")
            empty_store(f, root)
            f.start(root, f.q)
            f.start(root, f.q, True)
            f.call(root, "start", path=f.p, error="CONFLICT")
        else:
            f.start(root, f.p, True)
            f.call(root, "start", path=f.q, error="CONFLICT")
            assert before == contents(root)
        check(f, root, f.q if mode == "before-commit" else f.p)
        print(f"{mode}: SIGKILL with empty streams; verified recovery, decision and original authority")


def other_revision(f, root):
    changed = deepcopy(f.d)
    changed["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = 60000
    a, b = ids(f.d), ids(changed)
    assert a[2] == b[2] and a[1] != b[1] and a[3] != b[3]
    f.pin(encode(changed).encode())
    before = contents(root)
    f.call(root, "inspect", error="WRONG_STORE")
    assert before == contents(root)
    f.call(root, "start", path=f.q, error="WRONG_STORE")
    assert before == contents(root)
    f.call(root, "start", raw="{", error="WRONG_STORE")
    assert before == contents(root)
    f.pin(encode(f.d).encode())


def unchanged(f, root, mode, **kw):
    before, image = rows(root), contents(root)
    out = f.call(root, mode, **kw)
    after = rows(root)
    assert after["authority"] == before["authority"], mode
    assert after["receipts"] == before["receipts"], mode
    assert before == after and image == contents(root), mode
    return out


def owners(f):
    root = private(f.base / "fences")
    f.start(root, f.p)
    original = rows(root)
    unchanged(f, root, "acquire", replace=1, error="STALE_EPOCH")
    assert f.call(root, "acquire") == b"acquired 2\n"
    active = rows(root)
    [(_, state, epoch, session)] = active["authority"]
    assert (state, epoch) == ("ACTIVE", 2)
    assert active["acquisitions"] == original["acquisitions"] + [(2, session, "WORKER")]
    assert session != original["acquisitions"][0][1]
    for field in ("epoch", "session", "head", "cursor"):
        unchanged(f, root, "stale-" + field, error="STALE_EPOCH")
    unchanged(f, root, "acquire", error="OWNER_ACTIVE")
    unchanged(f, root, "acquire", replace=1, error="STALE_EPOCH")
    print("READY 1 / ACTIVE 2: separate old epoch, wrong session, head and cursor failed unchanged")

    # This is a distinct, new run. Compare the admitting session immediately
    # after the live commit, before any worker or submitter can replace it.
    name = "live"
    f.start(root, f.q, name=name)
    admitted = rows(root)
    assert admitted["authority"] == active["authority"]
    assert admitted["acquisitions"] == active["acquisitions"]
    first, live = admitted["receipts"]
    assert [first] == original["receipts"]
    current = digest(session.encode())
    assert live[:2] == (ids(f.d, name)[2], name)
    assert live[6:9] == (2, session, current)
    assert admitted["events"][1][5:7] == (2, session)
    assert len(admitted["work"]) == 2

    def retained(state, epoch, expected):
        data = rows(root)
        assert data["authority"] == [(1, state, epoch, expected)]
        for t in set(data) - {"authority", "acquisitions"}:
            assert data[t] == admitted[t], t
        witness = digest(expected.encode()) if expected else "null"
        assert unchanged(f, root, "audit", name=name) == f"2 {current} {witness}\n".encode()
        f.receipt(unchanged(f, root, "inspect", name=name), name=name, epoch=epoch, state=state)
        f.receipt(unchanged(f, root, "start", name=name, path=f.q), True, name=name)
        unchanged(f, root, "start", name=name, path=f.p, error="CONFLICT")

    retained("ACTIVE", 2, session)
    print("Fresh live commit: exact private receipt/ADMITTED/session equality, unchanged ACTIVE 2")
    with paused(f, root, "before-writer", "before-writer", epoch=2, name="late") as p:
        directory_lock(root, held=False)
        assert f.call(root, "draining") == b"draining 2\n"
        retained("DRAINING", 2, session)
        unchanged(f, root, "acquire", error="OWNER_ACTIVE")
        unchanged(f, root, "acquire", replace=3, error="STALE_EPOCH")
        unchanged(f, root, "draining", error="STALE_EPOCH")
        unchanged(f, root, "start", name="new", path=f.p, error="OWNER_ACTIVE")
        before = contents(root)
        go(p)
        finish(p, "before-writer", "STALE_EPOCH")
        assert before == contents(root)
    print("DRAINING 2: same session; ordinary acquisition, new work and paused ACTIVE submission refused")

    assert f.call(root, "acquire", replace=2) == b"acquired 3\n"
    replacement = rows(root)["authority"][0][3]
    assert digest(replacement.encode()) != current
    retained("ACTIVE", 3, replacement)
    with paused(f, root, "before-writer", "before-writer", epoch=3, name="late") as p:
        assert f.call(root, "acquire", replace=3) == b"acquired 4\n"
        installed = rows(root)["authority"][0][3]
        assert len({t[1] for t in rows(root)["acquisitions"]}) == 4
        before = contents(root)
        go(p)
        finish(p, "before-writer", "STALE_EPOCH")
        assert before == contents(root)
        retained("ACTIVE", 4, installed)
    assert f.call(root, "draining") == b"draining 4\n"
    retained("DRAINING", 4, installed)
    assert f.call(root, "release") == b"released 4\n"
    retained("IDLE", 4, None)
    f.start(root, f.p, name="late")
    after = rows(root)
    assert after["authority"] == [(1, "IDLE", 5, None)]
    assert after["receipts"][:2] == admitted["receipts"]
    assert len({t[1] for t in after["acquisitions"]}) == 5
    print("Replacement of DRAINING and ACTIVE: stale process fenced, receipts fixed through IDLE 4 and offline 5")


if __name__ == "__main__":
    check_bundle()
    with TemporaryDirectory() as tmp:
        fixture = Fixture(Path(tmp))
        basic(fixture)
        races(fixture)
        cuts(fixture)
        owners(fixture)
