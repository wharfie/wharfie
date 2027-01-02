"""Independent, dispatch-disabled Linux proof. Never log private rows."""

from base64 import urlsafe_b64encode
from contextlib import closing, contextmanager
from copy import deepcopy
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import sqlite3
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import time


ENGINE, CONTRACT = map(Path, sys.argv[1:])
HERE = Path(__file__).resolve().parent
BUNDLE = "fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf"
SCHEMA = "blood.m1.2"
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
    def __init__(self, base, *, engine=ENGINE):
        self.base = base
        self.stage = private(base / "stage")
        self.engine = self.stage / "engine"
        self.file = self.stage / "descriptor.json"
        for name in ("engine", "handler"):
            path = self.stage / name
            source = engine if name == "engine" else ENGINE.with_name(name)
            raw = source.read_bytes()
            shutil.copyfile(source, path)
            path.chmod(0o500)
            assert path.read_bytes() == raw
        self.d = descriptor()
        if engine != ENGINE:
            image = engine.read_bytes()
            self.d["payloads"]["engine"] = {"bytes": len(image), "sha256": digest(image)}
        self.p, self.q = str(base / "input"), str(base / "other")
        self.pin(encode(self.d).encode())

    def pin(self, data):
        self.env = {"WHARFIE_PORTABLE_DESCRIPTOR": str(self.file), PIN: digest(data)}
        self.file.unlink(missing_ok=True)
        self.file.write_bytes(data)
        self.file.chmod(0o400)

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

    def trace(self, root, mode, *, error=None, recovery=False, **kw):
        # Never print the trace. Verify actual open flags even when a write
        # would leave no lasting change (SQLite recovery or transient files).
        argv, env = self.command(root, mode, **kw)
        target = self.base / "calls"
        command = [shutil.which("strace"), "-f", "-qq", "-yy", "-s", "512",
                   "-e", "trace=%file,flock,fsync,fdatasync,fcntl,pread64,close,fchmod,write,writev,pwrite64,pwritev,ftruncate",
                   "-o", target, *argv]
        proc = subprocess.run(command, env=env, capture_output=True, timeout=TIMEOUT)
        out = result(mode, proc.returncode, proc.stdout, proc.stderr, error)
        lines = target.read_text().splitlines()
        target.unlink()
        assert len([s for s in lines if "execve(" in s or "execveat(" in s]) == 1
        # strace column-aligns return values with a variable number of spaces.
        calls = [" ".join(s.split()) for s in lines if str(root) in s]
        if recovery:
            assert mode == "inspect" and error == "NOT_FOUND"
            assert_prefix(root, calls, recovery=True)
        elif error in ("INTEGRITY", "DESCRIPTOR", "UNSUPPORTED"):
            assert not calls, mode
        elif mode == "inspect" and not error:
            # Even a cold query-only handle must be able to recover on a
            # later snapshot. Check the sole O_RDWR open *after* proof and
            # forbid actual writes, journal creation and exclusive locks.
            assert_prefix(root, calls, recovery=False, verified=True)
            assert sum("O_RDWR" in s for s in calls) == 1
            for token in ("O_CREAT", "O_WRONLY", "O_TMPFILE", " linkat(", " unlink", " rename",
                          "F_WRLCK", "write(", "writev(", "pwrite64(", "pwritev(", "truncate(", "chmod("):
                assert not any(token in s for s in calls), (mode, token)
        elif error:
            for token in ("O_CREAT", "O_WRONLY", "O_RDWR", "O_TMPFILE", " linkat(", " unlink", " rename"):
                assert not any(token in s for s in calls), (mode, token)
        return out, calls

    def refused_prefix(self, root, mode, error, **kw):
        _, calls = self.trace(root, mode, error=error, **kw)
        assert_prefix(root, calls, recovery=False, hot=error == "MAPPER")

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


def outline(calls):
    # Syscall names, lock types and access modes only. Drop every quoted
    # argument: buffers can hold rows, sessions or arbitrary page bytes.
    bare = (s.partition('"')[0] + " " + s.rpartition('"')[2] if '"' in s else s for s in calls)
    return [" ".join(re.findall(r"[a-z]+[0-9]*(?=\()|F_[A-Z]+|O_(?:RDONLY|RDWR|WRONLY|CREAT|TMPFILE)", s))
            + (" journal" if DB + "-journal" in s else "") for s in bare]


def assert_prefix(root, calls, *, recovery, verified=False, hot=False):
    # Require the raw read and close before any SQLite handle or lock. A
    # read-only SQLite open might touch the journal too, so count all opens.
    # Match SQLite's whole journal name: a trial's own root can end the same way.
    db, hot_name = f"<{root / DB}>", DB + "-journal"
    opens = [i for i, s in enumerate(calls) if " open" in s and db in s]
    assert len(opens) == 1 + int(recovery or verified) + int(recovery or hot), ("main-file opens", outline(calls))
    first = opens[0]
    assert "openat2(" in calls[first] and "O_RDONLY" in calls[first], ("raw open", outline(calls))
    prefix = calls[:opens[1]] if len(opens) > 1 else calls
    assert not any("O_RDWR" in s or "O_WRONLY" in s or "O_CREAT" in s for s in prefix), ("raw access", outline(prefix))
    assert not any("F_SETLK" in s or (" open" in s and hot_name in s) for s in prefix), ("raw lock", outline(prefix))
    reads = [s for s in prefix if "pread64(" in s and db in s]
    assert (len(reads) == 2 and reads[0].endswith("8192, 0) = 8192") and reads[1].endswith("1, 86015) = 1")), \
        ("raw reads", outline(prefix))
    assert any("close(" in s and db in s and s.endswith(" = 0") for s in prefix[first + 1:]), ("raw close", outline(prefix))
    if recovery or hot:
        proof = calls[opens[1]:opens[2] if recovery else len(calls)]
        assert "O_RDONLY" in proof[0] and not any("O_RDWR" in s or "O_CREAT" in s for s in proof), \
            ("proof access", outline(proof))
        locked = next(i for i, s in enumerate(proof) if db in s and "F_RDLCK" in s and "F_SETLK" in s)
        journal = next(i for i, s in enumerate(proof) if f"{hot_name}>" in s and "pread64(" in s)
        assert locked < journal and any(db in s and "close(" in s for s in proof[journal + 1:]), \
            ("proof order", outline(proof))
        assert not any("F_WRLCK" in s and "F_SETLK" in s or "unlink(" in s for s in proof), ("proof lock", outline(proof))
    if recovery or verified:
        last = opens[-1]
        assert "O_RDWR" in calls[last]
    if recovery:
        assert any("F_SETLK" in s and "F_WRLCK" in s and db in s for s in calls[last:])
        assert any(f'unlink("{root}/{DB}-journal") = 0' in s for s in calls[last:])


def rows(root):
    # Never allow the external observer to perform SQLite recovery.
    assert set(contents(root)) == {DB}
    uri = (root / DB).as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA user_version").fetchone() == (2,)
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
    [(epoch, session, origin, predecessor, drain, release)] = data["acquisitions"]
    assert (epoch, origin) == (1, "OFFLINE") and len(bytes.fromhex(session)) == 32
    assert (predecessor, drain) == ("ABSENT", None)
    admission = data["receipts"][0][11]
    assert len({session, release, admission}) == 3
    assert all(len(bytes.fromhex(value)) == 32 for value in (release, admission))
    session_hash = digest(session.encode())
    caller, value = {"metadata": {}}, {"path": path}
    binding = dict(caller=caller, input=value, workflowId="check", planId=plan, revisionId=rev)
    body = dict(caller=caller, input=value, workflowId="check", planId=plan, name="check")
    [(rid, seq, txn, kind, observed, ep, raw, step, ordinal, payload, seal)] = data["events"]
    assert (rid, seq, txn, kind, ep, raw, step, ordinal) == (run, 1, 1, "ADMITTED", 1, session, "capture", 0)
    assert payload == encode(body) and 0 < observed <= time.time_ns() // 1_000_000
    assert seal == digest("\0".join([SCHEMA, "blood", app, rev, run, "1", "1", "ADMITTED",
                                     str(observed), "1", session, "capture", "0", payload, admission]).encode())
    assert data["receipts"] == [(run, "check", "check", plan, encode(value), encode(caller),
                                 1, session, session_hash, seal, encode(binding), admission)]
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
    f.trace(root, "inspect", error="NOT_FOUND")
    f.call(root, "start", path="relative", error="MAPPER")
    assert not contents(root)
    out, calls = f.trace(root, "start", path=f.p)
    f.receipt(out, False)
    # Check physical ordering on the pinned VFS and the publication path.
    marks = ("O_TMPFILE", "fchmod(", "fsync(", " linkat(", f"<{root}>)", f"{DB}-journal>)",
             f"{DB}>)", f'unlink("{root}/{DB}-journal")')
    pos = 0
    for i, mark in enumerate(marks):
        while pos < len(calls):
            line = calls[pos]
            pos += 1
            if i and not line.endswith(" = 0"):
                continue
            if mark in line and (i not in (4, 5, 6) or "sync(" in line) and " = -1" not in line:
                if i == 1:
                    assert ", 0600)" in line
                break
        else:
            raise AssertionError(("publication or commit order", i))
    assert any("flock(" in s and "LOCK_EX" in s for s in calls)
    check(f, root, f.p)
    before = contents(root)
    out, _ = f.trace(root, "inspect")
    f.receipt(out)
    f.start(root, f.p, True)
    f.call(root, "start", path=f.q, error="CONFLICT")
    assert before == contents(root)
    print("strace: anonymous 0600 before sync/link/directory sync, journal sync/DB sync/unlink, no dispatch")
    print("Cold inspect: read-only prefix before query-only handle, no data writes or writer lock")
    print("Cold read, immutable request, exact replay and changed-input conflict passed")


@contextmanager
def rendezvous(f, root, mode, boundary, *, path=None, epoch=None, name="check", replace=None, umask=-1,
               trace_fd=None):
    """Associate one process and request with one dedicated notification pipe."""
    if mode in ("acquire", "draining", "preopened", "observe", "ready", "release"):
        argv, env = f.command(root, mode, name=name, replace=replace or "-")
    elif mode in ("index-ready", "index-release", "cold-read", "cold-write", "overlap", "publication"):
        argv, env = f.command(root, mode, name=name)
    else:
        argv, env = f.command(root, mode, name=name, path=path or f.p)
    rd, wr = os.pipe()
    try:
        keep = (wr,)
        if trace_fd is not None:
            argv = [shutil.which("strace"), "--kill-on-exit", "-qq", "-yy", "-e", "trace=fcntl",
                    "-o", f"/dev/fd/{trace_fd}", *argv]
            keep = (wr, trace_fd)
        p = subprocess.Popen([*argv, str(wr)], env=env, pass_fds=keep, umask=umask,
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
        yield p, rd
    finally:
        os.close(rd)
        if p.poll() is None:
            p.kill()
        p.communicate(timeout=TIMEOUT)


@contextmanager
def paused(*args, **kw):
    with rendezvous(*args, **kw) as (p, _):
        yield p


def go(p, command=b"G"):
    p.stdin.write(command)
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


def stale_acquisition(f, scenario):
    root = private(f.base / ("prior-" + scenario))
    f.start(root, f.p)
    if scenario in ("ACTIVE", "DRAINING", "IDLE"):
        # Both processes observed exactly IDLE 1. Select the first winner
        # only after both have finished their read transactions.
        with paused(f, root, "acquire", "before-acquire-IDLE", epoch=1) as loser, \
                paused(f, root, "acquire", "before-acquire-IDLE", epoch=1) as winner:
            directory_lock(root, held=False)
            assert winner.pid != loser.pid and rows(root)["authority"] == [(1, "IDLE", 1, None)]
            go(winner)
            assert finish(winner, "acquire") == b"acquired 2\n"
            if scenario == "DRAINING":
                assert f.call(root, "draining") == b"draining 2\n"
            elif scenario == "IDLE":
                assert f.call(root, "release") == b"released 2\n"
            f.receipt(unchanged(f, root, "inspect"), state=scenario, epoch=2)
            resume_refused(root, loser, "acquire", "STALE_EPOCH" if scenario == "IDLE" else "OWNER_ACTIVE")
    else:
        assert f.call(root, "acquire") == b"acquired 2\n"
        mode = "draining" if scenario == "drain" else "acquire"
        expected = 2 if mode == "acquire" else None
        with paused(f, root, mode, "before-" + mode + "-ACTIVE", epoch=2, replace=expected) as loser:
            directory_lock(root, held=False)
            if mode == "draining":
                assert f.call(root, "acquire", replace=2) == b"acquired 3\n"
            else:
                # Same epoch and session; the predecessor state alone changed.
                assert f.call(root, "draining") == b"draining 2\n"
            resume_refused(root, loser, mode, "STALE_EPOCH")


def resume_refused(root, p, mode, expected):
    before, image = rows(root), contents(root)
    go(p)
    out, err = p.communicate(timeout=TIMEOUT)
    after = rows(root)
    assert before["authority"] == after["authority"] and before["receipts"] == after["receipts"]
    assert before == after and image == contents(root)
    result(mode, p.returncode, out, err, expected)
    print(f"{mode} against {before['authority'][0][1]}: {expected}, authority, receipts and full store unchanged")


def header(root):
    with (root / DB).open("rb") as db:
        raw = db.read(100)
        length = os.fstat(db.fileno()).st_size
    assert raw[:16] == b"SQLite format 3\0" and raw[24:28] == raw[92:96]
    return (int.from_bytes(raw[16:18], "big"), int.from_bytes(raw[28:32], "big"),
            int.from_bytes(raw[24:28], "big"), length)


def stop_at_page_one(root, p, rd):
    page, old, change, size = header(root)
    assert page == 4096 and size == old * page
    original = (root / DB).read_bytes()
    go(p)
    for _ in range(128):
        assert select.select([rd], [], [], TIMEOUT)[0], "no VFS write notification"
        record = os.read(rd, 32)
        assert len(record) == 32, "writer exited before page 1"
        fd, offset, requested, actual = struct.unpack("<4q", record)
        if os.path.samefile(f"/proc/{p.pid}/fd/{fd}", root / DB):
            assert requested == actual == page
            if offset == 0:
                break
        go(p, b"N")
    else:
        raise AssertionError("no main page-1 write")
    new_page, new, version, length = header(root)
    print(f"COMMIT page 1: offset=0 wrote={actual} original={old} pages header={new} "
          f"valid-for={version} expected={new * new_page} physical={length} bytes")
    assert page == new_page and change != version and old < new and size <= length < new * page
    assert (old, new, length) == (21, 25, 86016)
    journal = (root / (DB + "-journal")).read_bytes()
    assert journal[:8] == bytes.fromhex("d9d505f920a163d7") and int.from_bytes(journal[16:20], "big") == old
    directory_lock(root, held=False)
    assert sum(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{p.pid}/fd").iterdir()) == 1
    assert p.poll() is None
    return original


def await_denial(rd, root, *, reserved=False):
    buf = b""
    while True:
        assert select.select([rd], [], [], TIMEOUT)[0], "no read-lock evidence"
        data = os.read(rd, 4096)
        if not data:
            return False
        *lines, buf = (buf + data).split(b"\n")
        if any(str(root / DB).encode() in s and b"F_SETLK" in s and (b"EAGAIN" in s or b"EACCES" in s)
               and ((b"F_WRLCK" in s and b"l_start=1073741825" in s) if reserved else b"F_RDLCK" in s)
               for s in lines):
            return True


def concurrent_read(f, root, writer, epoch):
    # Release only after a real SQLite read lock was denied by this writer.
    # Early WRONG_STORE must fail even if a retry after COMMIT would succeed.
    argv, env = f.command(root, "inspect", name="growth")
    rd, wr = os.pipe()
    try:
        proc = subprocess.Popen([shutil.which("strace"), "-qq", "-yy", "-e", "trace=fcntl",
                                 "-o", f"/dev/fd/{wr}", *argv], env=env, pass_fds=(wr,),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    finally:
        os.close(wr)
    try:
        blocked = await_denial(rd, root)
        go(writer)
        f.receipt(finish(writer, "commit-write"), False, name="growth")
        out = finish(proc, "concurrent inspect")
        assert blocked, "inspect did not contend with page-1 writer"
        f.receipt(out, name="growth", epoch=epoch)
    finally:
        os.close(rd)
        if proc.poll() is None:
            proc.kill()
            proc.communicate(timeout=TIMEOUT)
    print("Concurrent inspect reached SQLite read lock in growth window and saw committed READY after release")


def damaged_hot_prefix(f, root):
    # Change only one stable field in a copy of the interrupted image. Keep
    # the authentic journal, page count and short physical length intact.
    raw = (root / DB).read_bytes()
    assert int.from_bytes(raw[60:64], "big") == 2
    probes = {"rollback": 18, "previous-version": 63, "application": 68,
              "explicit": raw.index(b"CREATE INDEX eligible", 100, 4096),
              "implicit": raw.index(b"sqlite_autoindex_work_1", 100, 4096),
              "engine": raw.index(b"blood", 4096, 8192)}
    for label, offset in probes.items():
        copy = shutil.copytree(root, f.base / ("hot-" + label))
        with (copy / DB).open("r+b") as db:
            db.seek(offset)
            db.write(bytes([1 if label == "previous-version" else raw[offset] ^ 1]))
        dirty = contents(copy)
        f.refused_prefix(copy, "inspect", "WRONG_STORE")
        f.refused_prefix(copy, "start", "WRONG_STORE", path=f.q)
        assert dirty == contents(copy), label
    print("Hot copies: rollback format, user_version 1, application ID, catalog entries and engine refused read-only")


def growth(f, state, crash):
    root = private(f.base / f"growth-{state}-{crash}")
    prior = state != "fresh"
    live = state == "ACTIVE"
    if prior:
        f.start(root, f.p)
        check(f, root, f.p)
    if live:
        assert f.call(root, "acquire") == b"acquired 2\n"
    previous = rows(root) if prior else None
    epoch = 2 if prior else 1
    path = "/" + "x" * 4095
    with rendezvous(f, root, "commit-write", "enter-commit", name="growth", path=path, epoch=epoch) as (p, rd):
        original = stop_at_page_one(root, p, rd)
        if crash:
            kill(p)
        else:
            concurrent_read(f, root, p, epoch)
    if crash:
        dirty = contents(root)
        if not prior:
            damaged_hot_prefix(f, root)
        other_revision(f, root)
        assert dirty == contents(root)
        print("SIGKILL: wrong revision refused read-only with hot journal intact")
        f.refused_prefix(root, "start", "MAPPER", path="relative", name="growth")
        assert dirty == contents(root)
        f.trace(root, "inspect", name="growth", error="NOT_FOUND", recovery=True)
        assert (root / DB).read_bytes() == original
        if prior:
            assert rows(root) == previous
            if live:
                f.receipt(unchanged(f, root, "inspect"), state="ACTIVE", epoch=2)
            else:
                check(f, root, f.p)
            f.receipt(unchanged(f, root, "start", path=f.p), True)
        else:
            empty_store(f, root)
        print("Read-only prefix before recovery; invalid mapping left hot files untouched; restored exact prior image")
        f.start(root, path, name="growth")
    f.receipt(unchanged(f, root, "start", name="growth", path=path), True, name="growth")
    unchanged(f, root, "start", name="growth", path=f.q, error="CONFLICT")
    data = rows(root)
    if live:
        assert data["authority"] == previous["authority"] and data["acquisitions"] == previous["acquisitions"]
    else:
        assert data["authority"] == [(1, "IDLE", epoch, None)]
    assert len(data["acquisitions"]) == len(data["receipts"]) == len(data["work"]) == epoch
    if prior:
        assert data["binding"] == previous["binding"]
        if not live:
            assert data["acquisitions"][:-1] == previous["acquisitions"]
        for table in set(data) - {"authority", "binding", "acquisitions"}:
            assert data[table][:-1] == previous[table], table
    receipt = data["receipts"][-1]
    assert receipt[0] == ids(f.d, "growth")[2] and receipt[4] == encode(dict(path=path))
    assert receipt[6:9] == (epoch, data["acquisitions"][-1][1], digest(receipt[7].encode()))
    assert data["events"][-1][5:7] == (epoch, receipt[7])
    print(f"4096-byte path admitted once at {data['authority'][0][1]} {epoch}; exact replay and changed-input conflict")


def regressions(f):
    # Report every independent cut on a failing revision, always fail the job.
    cases = [("ordinary/explicit " + k, stale_acquisition, (k,))
             for k in ("ACTIVE", "DRAINING", "IDLE", "takeover", "drain")]
    cases += [(f"{prefix} {cut}", growth, (prefix, crash))
              for prefix in ("fresh", "acknowledged")
              for crash, cut in ((False, "concurrent"), (True, "death"))]
    cases.append(("acknowledged with live owner death", growth, ("ACTIVE", True)))
    failed = []
    for label, trial, args in cases:
        print("Regression:", label)
        try:
            trial(f, *args)
        except AssertionError as error:
            print("FAILED:", label, error)
            failed.append(label)
    assert not failed, failed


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
    # The live label matches the physical store, the private snapshot does
    # not. Even a hot journal must remain untouched on this forged handoff.
    for op in ("preflight", "open", "readonly"):
        f.trace(root, "drift", name=op, workflow="revision", raw=a[1], error="INTEGRITY")
        assert before == contents(root)
    f.refused_prefix(root, "inspect", "WRONG_STORE")
    assert before == contents(root)
    f.refused_prefix(root, "start", "WRONG_STORE", path=f.q)
    assert before == contents(root)
    f.refused_prefix(root, "start", "WRONG_STORE", raw="{")
    assert before == contents(root)
    f.pin(encode(f.d).encode())


def labels(f):
    pin = digest(encode(f.d).encode())
    assert pin == f.env[PIN] == digest(f.file.read_bytes())
    alternate = deepcopy(f.d)
    alternate["contract"]["appId"] = "different"
    app, revision = ids(alternate)[:2]
    assert app != ids(f.d)[0] and revision != ids(f.d)[1]
    for field, label in (("app", app), ("revision", revision)):
        root = private(f.base / ("drift-" + field))
        kw = dict(workflow=field, raw=label, error="INTEGRITY")
        for op in ("preflight", "prepare", "initialize", "open", "readonly"):
            f.trace(root, "drift", name=op, **kw)
            assert not contents(root)
        f.call(root, "drift", name="publish", **kw)
        assert not contents(root)
        directory_lock(root, held=False)
        f.start(root, f.p)
        original = rows(root)["receipts"][0]
        assert original[8] == digest(original[7].encode())
        for op in ("publish", "acquire", "begin_admission", "commit"):
            unchanged(f, root, "drift", name=op, **kw)
        assert f.call(root, "acquire") == b"acquired 2\n"
        active = digest(rows(root)["authority"][0][3].encode())
        for op in ("observe", "inspect", "ready", "replace", "draining", "release", "begin_admission", "commit"):
            unchanged(f, root, "drift", name=op, **kw)
        f.call(root, "inspect", name="candidate", error="NOT_FOUND")
        f.receipt(unchanged(f, root, "inspect"), state="ACTIVE", epoch=2)
        assert unchanged(f, root, "audit") == f"1 {original[8]} {active}\n".encode()
        f.receipt(unchanged(f, root, "start", path=f.p), True)
        assert pin == f.env[PIN] == digest(f.file.read_bytes())
        print(f"Stage {field} drift: INTEGRITY at all 13 Stage entry points, pending offline and live commits rolled back")


def validation(f):
    root = private(f.base / "validation")
    raw = encode(f.d).encode()

    def refuse(data, code="DESCRIPTOR"):
        f.pin(data)
        f.trace(root, "inspect", error=code)
        f.trace(root, "start", path=f.p, error=code)
        assert not contents(root)

    # The trusted pin and both native payloads are checked on the very
    # process which would mutate the database. Verify precedence by syscall.
    handler = f.stage / "handler"
    handler.chmod(0o700)
    changed = handler.read_bytes() + b"x"
    handler.write_bytes(changed)
    handler.chmod(0o500)
    refuse(raw, "INTEGRITY")
    d = deepcopy(f.d)
    d["payloads"]["handler"] = dict(bytes=len(changed), sha256=digest(changed))
    f.pin(encode(d).encode())
    f.env[PIN] = digest(raw)
    f.trace(root, "start", path=f.p, error="INTEGRITY")
    handler.unlink()
    shutil.copyfile(ENGINE.with_name("handler"), handler)
    handler.chmod(0o500)
    d = deepcopy(f.d)
    d["payloads"]["engine"]["sha256"] = "0" * 64
    refuse(encode(d).encode(), "INTEGRITY")
    refuse(encode(dict(f.d, engine="rust")).encode(), "INTEGRITY")
    refuse(encode(dict(f.d, descriptorVersion=2)).encode())
    refuse(encode(dict(f.d, workloads=[])).encode())
    for key in ("operatorVersion", "protocolVersion", "processVersion"):
        d = deepcopy(f.d)
        d["contract"][key] = 2
        refuse(encode(d).encode())
    d = deepcopy(f.d)
    d["contract"]["roles"]["mapper"] = "engine"
    refuse(encode(d).encode())
    d = deepcopy(f.d)
    d["contract"]["profile"] = "local.v1"
    refuse(encode(d).encode(), "UNSUPPORTED")
    refuse(encode(dict(d, workloads=[])).encode())
    d = deepcopy(f.d)
    d["contract"]["capabilities"][1] = "signals"
    refuse(encode(d).encode(), "UNSUPPORTED")
    d["contract"]["workflows"]["check"]["steps"][1]["id"] = "capture"
    refuse(encode(d).encode())
    probes = json.loads((CONTRACT / "schedules.json").read_bytes())["probes"]
    for replacement in probes["descriptor-01"]["contract"].values():
        d = deepcopy(f.d)
        d["contract"].update(replacement)
        refuse(encode(d).encode())
    print("Pre-store validation: payloads, stale pin, versions, roles, unknown fields, feature precedence and order")

    d = deepcopy(f.d)
    d["contract"]["workflows"]["check"]["steps"][0]["input"] = dict(kind="literal", value=None)
    prefix, tail = encode(d).encode().split(b"null")
    vectors = CONTRACT / "vectors"
    rejected = sorted((vectors / "reject").glob("*.raw"))
    assert len(rejected) == 14
    for p in rejected:
        refuse(prefix + p.read_bytes() + tail)
    refuse((vectors / "reject/duplicate.raw").read_bytes())
    refuse(b"\xef\xbb\xbf" + raw)
    refuse(raw + b"[]")
    answers = (vectors / "canonical.raw").read_bytes().split(b"\n")
    inputs = [(s, (vectors / f"{s}.raw").read_bytes(), answers[i]) for s, i in
              (("order", 11), ("order-equivalent", 11), ("escapes", 12))]
    for label, literal, expected in inputs + [("numbers", b"[1.0,1e2,1.50]", b"[1,100,1.5]")]:
        store = private(f.base / label)
        f.pin(prefix + literal + tail)
        f.call(store, "inspect", error="NOT_FOUND")
        assert not contents(store)
        first = json.loads(f.call(store, "start", path=f.p))
        assert first["replayed"] is False
        data = rows(store)
        assert data["invocations"][0][6].encode() == expected
        assert data["receipts"][0][4] == encode({"path": f.p})
        assert json.loads(f.call(store, "start", path=f.p)) == dict(first, replayed=True)
        unchanged(f, store, "start", path=f.q, error="CONFLICT")
    print("Real admission: 14 raw literal refusals, matched trailing descriptor, four exact selected values")

    f.pin(raw)
    for bad in ("{}", "null", '{"path":"/a","path":"/b"}', '{"path":"/p","extra":1}',
                '{"path":"/a\\u0000"}', encode({"path": "/" + "a" * 4096})):
        f.call(root, "start", raw=bad, error="MAPPER")
    f.call(root, "start", name="bad/name", path=f.p, error="USAGE")
    f.call(root, "start", workflow="unknown", path=f.p, error="USAGE")
    assert not contents(root)
    d = deepcopy(f.d)
    d["contract"]["workflows"]["other"] = deepcopy(d["contract"]["workflows"]["check"])
    f.d = d
    f.pin(encode(d).encode())
    f.start(root, f.p)
    unchanged(f, root, "start", path=f.p, workflow="other", error="CONFLICT")
    f.receipt(unchanged(f, root, "start", raw=' { "path" : ' + encode(f.p).replace("/", "\\/") + " } "), True)
    f.d = json.loads(raw)
    f.pin(raw)
    print("Invalid mapped values fail before publication; canonical spelling replays, changed workflow conflicts")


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
    assert active["acquisitions"] == original["acquisitions"] + [(2, session, "WORKER", "IDLE", None, None)]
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
        if state == "ACTIVE":
            first, path = min((ids(f.d, n), p) for n, p in (("check", f.p), (name, f.q)))
            _, _, run, plan, cont, invocation = first
            selected = digest(encode(dict(path=path)).encode())
            assert unchanged(f, root, "ready") == f"{run} 1 {cont} {invocation} {plan} capture capture {selected}\n".encode()
        else:
            unchanged(f, root, "ready", error="STALE_EPOCH")

    retained("ACTIVE", 2, session)
    print("Fresh live commit: exact private receipt/ADMITTED/session equality, unchanged ACTIVE 2, indexed READY candidate")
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
    assert [(row[3], row[4] is not None, row[5] is not None) for row in after["acquisitions"]] == [
        ("ABSENT", False, True), ("IDLE", True, False), ("DRAINING", False, False),
        ("ACTIVE", True, True), ("IDLE", False, True)]
    print("Replacement of DRAINING and ACTIVE: stale process fenced, receipts fixed through IDLE 4 and offline 5")


def mutate(root, sql, args=()):
    # Driver writes only to disposable, cold corruption fixtures.
    with closing(sqlite3.connect((root / DB).as_uri() + "?mode=rw", uri=True)) as db:
        with db:
            db.execute(sql, args)


def roots(f):
    missing = f.base / "absent"
    f.trace(missing, "inspect", error="NOT_FOUND")
    assert not missing.exists()
    source = f.base / "basic"
    before = contents(source)
    other_revision(f, source)

    def wrong(root):
        image = contents(root)
        f.trace(root, "inspect", error="WRONG_STORE")
        assert contents(root) == image
        f.trace(root, "start", path=f.q, error="WRONG_STORE")
        assert contents(root) == image

    names = ["applications/steady-file/state/control", "applications/steady-file/state/application-state",
             "rust-demo/control.sqlite3", "unknown", "marker.partial", DB, DB + "-journal"]
    names += [f"{p}/{kind}-steady-file.sqlite3" for p in ("rust-demo", "wharfie") for kind in ("app", "state")]
    for i, name in enumerate(names):
        root = private(f.base / f"legacy-{i}")
        leaf = root / name
        leaf.parent.mkdir(parents=True, exist_ok=True)
        leaf.write_bytes(b"incomplete")
        leaf.chmod(0o600)
        wrong(root)
    for field, value in (("engine", "rust"), ("app", "different"), ("revision", "old"),
                         ("schema_id", "blood.m1.1"), ("phase", "PENDING")):
        root = shutil.copytree(source, f.base / f"foreign-{field}")
        mutate(root, f"UPDATE binding SET {field}=?", (value,))
        wrong(root)
    for i, sql in enumerate(("PRAGMA user_version=1", "PRAGMA journal_mode=WAL", "DROP INDEX eligible",
                             "INSERT INTO binding SELECT * FROM binding", "CREATE TABLE unknown(x)")):
        root = shutil.copytree(source, f.base / f"schema-{i}")
        mutate(root, sql)
        wrong(root)
    root = shutil.copytree(source, f.base / "ambiguous")
    (root / ".foreign").touch()
    wrong(root)
    linked = private(f.base / "linked")
    (linked / DB).symlink_to(source / DB)
    wrong(linked)
    (linked / DB).unlink()
    os.link(source / DB, linked / DB)
    wrong(linked)
    (linked / DB).unlink()
    alias = f.base / "alias"
    alias.symlink_to(source, target_is_directory=True)
    wrong(alias)
    assert contents(source) == before
    print("Read-only WRONG_STORE: Node and Cargo families, unknown, partial, mixed, links, binding and physical schema")

    # Constrain first-use arrival order only after both live processes have
    # preflighted the same empty directory under their distinct stage pins.
    other = Fixture(private(f.base / "revision"))
    other.d["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = 60000
    other.pin(encode(other.d).encode())
    for i, (winner, loser) in enumerate(((f, other), (other, f))):
        root = private(f.base / f"competing-{i}")
        with paused(winner, root, "race", "before-initialization") as p, \
                paused(loser, root, "race", "before-initialization") as q:
            assert not contents(root)
            go(p)
            winner.receipt(finish(p, "race"), False)
            image = contents(root)
            go(q)
            finish(q, "race", "WRONG_STORE")
            assert image == contents(root)
        check(winner, root, winner.p)
    root = private(f.base / "new-member")
    with paused(f, root, "before-publication", "root-before-publication") as p:
        (root / "foreign").touch()
        image = contents(root)
        go(p)
        finish(p, "before-publication", "WRONG_STORE")
        assert image == contents(root)
    for target in ("root", "database", "membership"):
        root = private(f.base / f"swap-{target}")
        with paused(f, root, "before-writer", "before-writer") as p:
            old = f.base / f"moved-{target}"
            if target == "root":
                root.rename(old)
                shutil.copytree(old, root)
            elif target == "database":
                (root / DB).rename(old)
                shutil.copy2(old, root / DB)
            else:
                (root / "foreign").touch()
            image = contents(f.base)
            go(p)
            finish(p, "before-writer", "WRONG_STORE")
            assert image == contents(f.base)
    print("Competing Blood revisions: both winner orders; changed membership, directory and DB inodes refused")


def corruption(f):
    source = f.base / "basic"
    before = contents(source)
    data = rows(source)
    app, rev, run, plan, cont, inv = ids(f.d)
    sibling = identity("wharfie:workflow-continuation:v1", "wfc",
                       dict(planId=plan, runId=run, stepId="verify", stepIndex=0))
    swapped = identity("wharfie:workflow-timer:v1", "wfi",
                       dict(runId=run, stepId="capture", stepIndex=0, activityId="capture", continuationId=cont))
    assert sibling != cont and swapped != inv
    old = data["acquisitions"][0][1]
    different = digest(old.encode())
    assert old != different
    changes = [
        ("events", "seq", 2), ("events", "txn", 2), ("events", "kind", "CLAIMED"),
        ("events", "epoch", 2), ("events", "session", different), ("events", "observed", 0),
        ("events", "body", "{}"), ("events", "seal", "0" * 64),
        ("receipts", "input", encode(dict(path=f.q))), ("receipts", "caller", "{}"),
        ("receipts", "name", "other"), ("receipts", "workflow", "other"), ("receipts", "request", "{}"),
        ("receipts", "session_digest", different[::-1]), ("receipts", "session", different),
        ("receipts", "epoch", 2), ("receipts", "event_seal", "0" * 64), ("receipts", "admission_id", different),
        ("runs", "head", 2), ("runs", "app", app + "-other"), ("runs", "revision", rev + "\0"),
        ("plans", "definition", "{}"), ("plans", "plan", plan + "\0"),
        ("cursors", "continuation", sibling), ("cursors", "disposition", "ACTIVITY_RUNNING"),
        ("cursors", "ordinal", 1), ("cursors", "invocation_status", None),
        ("invocations", "invocation", swapped), ("invocations", "input", encode(dict(path=f.q))),
        ("invocations", "generation", 1), ("invocations", "digest", "0" * 64),
        ("work", "target", swapped), ("work", "head", 2), ("work", "kind", "RECOVERY"),
        ("work", "due", 0), ("work", "continuation", sibling),
        ("authority", "epoch", 2), ("authority", "session", different),
        ("acquisitions", "session", different), ("acquisitions", "predecessor", "IDLE"),
        ("acquisitions", "drain_id", different), ("acquisitions", "release_id", None),
    ]
    mutations = [(f"UPDATE {t} SET {col}=?", (value,)) for t, col, value in changes]
    mutations += [(f"DELETE FROM {t}", ()) for t in data if t != "binding"]
    mutations += [
        ("INSERT INTO work SELECT 'orphan',app,revision,head,continuation,kind,target,due FROM work", ()),
        ("INSERT INTO events SELECT run,2,txn,kind,observed,epoch,session,step,ordinal,body,seal FROM events", ()),
        ("INSERT INTO invocations SELECT run,?,activity,step,ordinal,continuation,input,digest,status,generation FROM invocations", (swapped,)),
    ]
    for i, (sql, args) in enumerate(mutations):
        root = shutil.copytree(source, f.base / f"copy-{i}")
        assert rows(root) == data
        mutate(root, sql, args)
        assert rows(root) != data, i
        image = contents(root)
        for mode, kw in (("inspect", {}), ("audit", {}), ("start", dict(path=f.p)),
                         ("start", dict(name="unrelated", path=f.q))):
            f.call(root, mode, error="INTEGRITY", **kw)
            assert contents(root) == image, i
        assert contents(source) == before
    check(f, source, f.p)
    print(f"{len(mutations)} isolated corrupt copies: inspect, private audit, replay and unrelated admission refused unchanged")


if __name__ == "__main__":
    check_bundle()
    with TemporaryDirectory() as tmp:
        fixture = Fixture(Path(tmp))
        regressions(fixture)
        labels(fixture)
        basic(fixture)
        validation(fixture)
        races(fixture)
        cuts(fixture)
        owners(fixture)
        roots(fixture)
        corruption(fixture)
