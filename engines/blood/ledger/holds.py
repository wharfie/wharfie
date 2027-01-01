"""Focused Linux regressions for #526. Never print a row, session or trace."""

from contextlib import closing, contextmanager
import os
from pathlib import Path
import select
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parent))
from trials import (DB, ENGINE, HERE, TIMEOUT, Fixture, check, contents, digest, directory_lock,
                    empty_store, finish, go, kill, mutate, paused, private, rendezvous, rows,
                    stop_at_page_one, unchanged)


def instrument(base):
    # Second, test-only link from the primary probe's exact object files.
    # Read only referenced objects from LLD's reproduction archive. No source
    # edits, recompilation of the ledger, or wrappers in the primary engine.
    llvm = Path("/usr/lib/llvm-18/bin")
    trace = ENGINE.with_name("engine.trace")
    obj = base / "faults.o"
    control = base / "instrumented"
    subprocess.run([llvm / "clang", "-Wall", "-Werror", "-O2", "-fPIC", "-c", HERE / "probe/faults.c",
                    "-I", ENGINE.parent / "ledger/lib", "-o", obj], check=True)
    args = (trace / "link.args").read_text().splitlines()
    assert args[-4] == "-o" and args[-1].endswith("/link.tar")
    args = [a for a in args[:-4] if not a.startswith("--symbol-ordering-file=")]
    with tarfile.open(trace / "link.tar") as archive:
        objects = {"/" + m.name.partition("/")[2]: m for m in archive if m.isfile() and m.name.endswith(".o")}
        for i, arg in enumerate(args):
            if arg.endswith(".o"):
                path = base / f"link-{i}.o"
                path.write_bytes(archive.extractfile(objects[arg]).read())
                args[i] = str(path)
    wraps = ("wf_dir_open", "wf_dir_stat", "pread", "wf_db_prepare", "sqlite3_step")
    subprocess.run([llvm / "ld.lld", *args, obj, *("--wrap=" + fn for fn in wraps), "-o", control], check=True)
    assert control.read_bytes() != ENGINE.read_bytes()
    print("Test-only wrapped link SHA-256:", digest(control.read_bytes()))
    return control


@contextmanager
def fault(f, root, kind, mode, **kw):
    argv, env = f.command(root, mode, **kw)
    rd, wr = os.pipe()
    try:
        p = subprocess.Popen(argv, env=dict(env, WF_TEST_FAULT=kind, WF_TEST_PIPE=str(wr)), pass_fds=(wr,),
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    finally:
        os.close(wr)
    try:
        def expect(markers):
            for expected in markers:
                assert select.select([rd], [], [], TIMEOUT)[0], (kind, "missing boundary")
                assert os.read(rd, 1) == bytes([expected]), (kind, mode, "wrong boundary", chr(expected))
        yield p, expect
        assert p.poll() is not None and not os.read(rd, 1), (kind, "unexpected extra event")
    finally:
        os.close(rd)
        if p.poll() is None:
            p.kill()
        p.communicate(timeout=TIMEOUT)


def preopened(f, active):
    root = private(f.base / f"preopened-{active}")
    f.start(root, f.p)
    if active:
        assert f.call(root, "acquire") == b"acquired 2\n"
    state, epoch = ("ACTIVE", 2) if active else ("IDLE", 1)
    prior = rows(root)
    with paused(f, root, "preopened", "before-preopened-" + state, epoch=epoch) as reader:
        assert set(contents(root)) == {DB}
        directory_lock(root, held=False)
        assert sum(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{reader.pid}/fd").iterdir()) == 1
        with rendezvous(f, root, "commit-write", "enter-commit", name="growth", path="/" + "x" * 4095,
                        epoch=2) as (writer, rd):
            original = stop_at_page_one(root, writer, rd)
            kill(writer)
        assert (root / (DB + "-journal")).is_file() and (root / DB).read_bytes() != original
        go(reader)
        f.receipt(finish(reader, "preopened"), state=state, epoch=epoch)
    assert (root / DB).read_bytes() == original and rows(root) == prior
    f.receipt(unchanged(f, root, "start", path=f.p), True)
    unchanged(f, root, "inspect", name="growth", error="NOT_FOUND")
    print(f"Preopened {state} {epoch} reader: same handle recovered 25/21 hot journal, exact bytes and prior decision")


def unlink(f, replacement):
    root = private(f.base / f"unlink-{replacement}")
    f.start(root, f.p)
    journal = root / (DB + "-journal")
    with rendezvous(f, root, "commit-write", "enter-commit", name="growth", path="/" + "x" * 4095,
                    epoch=2) as (writer, rd):
        stop_at_page_one(root, writer, rd)
        with fault(f, root, "unlink", "inspect", name="growth") as (reader, expect):
            expect(b"J")
            assert journal.exists()
            go(writer)
            f.receipt(finish(writer, "commit-write"), False, name="growth")
            assert not journal.exists()
            if replacement:
                journal.symlink_to(root / DB)
            image = contents(root)
            go(reader)
            expect(b"Z")
            out = finish(reader, "zero links", "WRONG_STORE" if replacement else None)
            assert contents(root) == image
            if not replacement:
                f.receipt(out, name="growth", epoch=2)
    print("Concurrent unlink: real nlink=0,", "replacement link refused" if replacement else "new decision visible")


def mask(f, bits):
    root = private(f.base / f"mask-{bits}")
    with paused(f, root, "before-publication", "root-before-publication", umask=bits) as writer:
        anonymous = [fd.stat() for fd in Path(f"/proc/{writer.pid}/fd").iterdir()
                     if str(root) + "/" in os.readlink(fd) and fd.stat().st_nlink == 0]
        assert len(anonymous) == 1 and not contents(root)
        print(f"umask {bits:04o}: synced anonymous file {stat.S_IMODE(anonymous[0].st_mode):04o}")
        assert anonymous[0].st_mode == stat.S_IFREG | 0o600
        go(writer)
        f.receipt(finish(writer, "publication"), False)
    check(f, root, f.p)
    original = (root / DB).read_bytes()
    with paused(f, root, "before-commit", "before-commit", name="another", epoch=2, umask=bits) as writer:
        journal = root / (DB + "-journal")
        for leaf in (root / DB, journal):
            assert leaf.stat().st_mode == stat.S_IFREG | 0o600
        assert journal.read_bytes()[:8] == bytes.fromhex("d9d505f920a163d7")
        kill(writer)
    f.receipt(f.call(root, "inspect"))
    assert (root / DB).read_bytes() == original
    check(f, root, f.p)
    print("Published DB and later hot journal both 0600, exact recovery")


def absent(f):
    root = private(f.base / "ordinary")
    with paused(f, root, "after-publication", "root-published") as writer:
        kill(writer)
    empty_store(f, root)
    before = contents(root)
    f.call(root, "ordinary", error="NOT_FOUND")
    empty_store(f, root)
    assert contents(root) == before
    # A session already stranded by an older build must not admit new work.
    stranded = shutil.copytree(root, f.base / "stranded")
    session = digest(b"stranded")
    mutate(stranded, "INSERT INTO acquisitions VALUES(1,?,'WORKER')", (session,))
    mutate(stranded, "INSERT INTO authority VALUES(1,'ACTIVE',1,?)", (session,))
    damaged = contents(stranded)
    f.call(stranded, "inspect", error="INTEGRITY")
    f.call(stranded, "start", path=f.p, error="INTEGRITY")
    assert contents(stranded) == damaged
    f.start(root, f.p)
    check(f, root, f.p)
    unchanged(f, root, "query-only", error="IO")
    print("ABSENT ordinary acquisition refused unchanged; first start IDLE 1, query-only acquisition refused")


def storage_fault(f, kind, marker, code):
    root = private(f.base / kind)
    f.start(root, f.p)
    before = contents(root)
    for mode, kw in (("inspect", {}), ("start", dict(path=f.q, name="next"))):
        with fault(f, root, kind, mode, **kw) as (p, expect):
            expect(marker)
            finish(p, kind, code)
        assert contents(root) == before
    print(f"{kind}: {code} on inspect and start, unchanged")


def truncated(f):
    root = private(f.base / "truncated")
    f.start(root, f.p)
    with (root / DB).open("r+b") as db:
        assert os.fstat(db.fileno()).st_size == 21 * 4096
        db.truncate(21 * 4096 - 1)
    before = contents(root)
    f.call(root, "inspect", error="INTEGRITY")
    f.call(root, "start", path=f.p, error="INTEGRITY")
    assert contents(root) == before
    print("Matching catalog and binding, physical base truncated by one byte: INTEGRITY")


def index_only(f):
    source = private(f.base / "index-source")
    f.start(source, f.p)
    assert f.call(source, "acquire") == b"acquired 2\n"
    f.call(source, "ready")
    prior = rows(source)
    root = shutil.copytree(source, f.base / "index-damage")
    uri = (root / DB).as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        page, = db.execute("SELECT rootpage FROM sqlite_schema WHERE name='eligible'").fetchone()
        size, = db.execute("PRAGMA page_size").fetchone()
    raw = (root / DB).read_bytes()
    leaf = raw[(page - 1) * size:page * size]
    assert leaf[0] == 10 and leaf.count(b"ACTIVITY") == 1
    offset = (page - 1) * size + leaf.index(b"ACTIVITY")
    with paused(f, root, "index-ready", "index-ready", epoch=2) as ready, \
            paused(f, root, "index-release", "index-release", epoch=2) as release:
        for p in (ready, release):
            assert not any(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{p.pid}/fd").iterdir())
        assert rows(root) == prior
        with (root / DB).open("r+b") as db:
            db.seek(offset)
            db.write(b"X")
        assert (root / DB).read_bytes() == raw[:offset] + b"X" + raw[offset + 1:]
        image = contents(root)
        for mode, p in (("ready", ready), ("release", release)):
            go(p)
            finish(p, mode, "INTEGRITY")
            assert contents(root) == image
    with closing(sqlite3.connect(uri, uri=True)) as db:
        for table, expected in prior.items():
            assert db.execute(f"SELECT * FROM {table} NOT INDEXED ORDER BY rowid").fetchall() == expected
        assert db.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        assert any("eligible" in row for row, in db.execute("PRAGMA integrity_check"))
        assert db.execute("SELECT kind FROM work INDEXED BY eligible").fetchall() == [("XCTIVITY",)]
    for mode, kw in (("inspect", {}), ("ready", {}), ("release", {}), ("start", dict(path=f.p)),
                     ("start", dict(path=f.q, name="unrelated"))):
        f.call(root, mode, error="INTEGRITY", **kw)
        assert contents(root) == image
    assert rows(source) == prior
    print(f"eligible leaf page {page} only: tables unchanged, quick_check ok, integrity_check detected damage; "
          "direct ready and release, inspect, replay and new admission refused")


def commit_abort(f, kind, mode):
    root = private(f.base / f"abort-{kind}-{mode}")
    f.start(root, f.p)
    drain = mode == "draining"
    if drain:
        assert f.call(root, "acquire") == b"acquired 2\n"
    before = rows(root)
    image = (root / DB).read_bytes()
    # The BUSY reader takes a real SHARED lock, compatible with the writer's
    # RESERVED lock through all statements before the actual COMMIT.
    kw = {} if drain else dict(path=f.q, name="candidate")
    with closing(sqlite3.connect((root / DB).as_uri() + "?mode=ro", uri=True)) as reader:
        if kind == "busy":
            reader.execute("BEGIN")
            assert reader.execute("SELECT count(*) FROM receipts").fetchall() == [(1,)]
        with fault(f, root, kind, mode, **kw) as (p, expect):
            expect(b"BR" if kind == "busy" else b"V")
            assert p.poll() is None
            reader.rollback()
            assert (root / DB).read_bytes() == image and rows(root) == before
            if drain:
                assert f.call(root, "draining") == b"draining 2\n"
                after = rows(root)
                assert after["authority"] == [(1, "DRAINING", 2, before["authority"][0][3])]
                assert {**after, "authority": before["authority"]} == before
            else:
                f.start(root, f.q, name="candidate")
            stable = contents(root)
            evidence = {"busy": "SQLITE_BUSY in WRITE then ROLLBACK", "veto": "commit veto SQLITE_CONSTRAINT",
                        "veto-lost": "commit veto rollback, status suppressed"}[kind]
            print(f"{mode} {evidence}: rollback observed before competing commit" +
                  (" on identical session" if drain else " on identical request"))
            go(p)
            finish(p, "rolled-back " + mode, "IO")
            assert contents(root) == stable
    if drain:
        f.receipt(unchanged(f, root, "inspect"), epoch=2, state="DRAINING")
    else:
        f.receipt(unchanged(f, root, "start", **kw), True, name="candidate")
    print("Only the second caller acknowledged; no readback by aborted caller")


def explicit_abort(f):
    root = private(f.base / "aborted-replay")
    f.start(root, f.p)
    unchanged(f, root, "aborted-replay", path=f.p, error="IO")
    f.receipt(unchanged(f, root, "start", path=f.p), True)
    print("Commit after explicit abort refused despite exact durable receipt")


def lost(f, mode, read_error):
    kind = "lost-read-error" if read_error else "lost"
    root = private(f.base / f"{kind}-{mode}")
    f.start(root, f.p)
    if mode == "draining":
        assert f.call(root, "acquire") == b"acquired 2\n"
    before = rows(root)
    kw = dict(path=f.q, name="candidate") if mode == "start" else {}
    with fault(f, root, kind, mode, **kw) as (p, expect):
        expect(b"LSE" if read_error else b"LSIA" + (b"D" if mode == "start" else b""))
        out = finish(p, mode, "IO" if read_error else None)
    after = rows(root)
    assert after["receipts"][0] == before["receipts"][0] and len(after["acquisitions"]) == 2
    if mode == "start":
        if not read_error:
            f.receipt(out, False, name="candidate")
        assert len(after["receipts"]) == len(after["events"]) == len(after["work"]) == 2
        f.receipt(unchanged(f, root, "start", **kw), True, name="candidate")
        unchanged(f, root, "start", path=f.p, name="candidate", error="CONFLICT")
    else:
        if not read_error:
            assert out == (b"acquired 2\n" if mode == "acquire" else b"draining 2\n")
        assert after["receipts"] == before["receipts"]
        assert after["authority"][0][3] == after["acquisitions"][-1][1]
        if mode == "draining":
            assert after["authority"][0][3] == before["authority"][0][3]
        f.receipt(unchanged(f, root, "inspect"), epoch=2, state="ACTIVE" if mode == "acquire" else "DRAINING")
    print(f"{mode}: real COMMIT DONE, status suppressed; fresh verified readback " +
          ("failed, IO without resend" if read_error else "succeeded, one durable decision"))


def main(base):
    normal = Fixture(private(base / "normal"))
    wrapped = Fixture(private(base / "wrapped"), engine=instrument(base))
    assert normal.d["inputs"] == wrapped.d["inputs"]
    # A forwarding failure is an instrumentation error, never a red case.
    smoke = private(base / "forward")
    argv, env = wrapped.command(smoke, "start", path=wrapped.p)
    proc = subprocess.run(argv, env=env, capture_output=True, timeout=TIMEOUT)
    assert (proc.returncode, len(proc.stderr)) == (0, 0), "wrapped link failed before any fault"
    wrapped.receipt(proc.stdout, False)
    check(wrapped, smoke, wrapped.p)
    cases = [(preopened, normal, live) for live in (False, True)]
    cases += [(unlink, wrapped, foreign) for foreign in (False, True)]
    cases += [(mask, normal, bits) for bits in (0o277, 0o777, 0)]
    cases += [(absent, normal), (truncated, normal), (index_only, normal), (explicit_abort, normal)]
    cases += [(storage_fault, wrapped, kind, b"E", "IO") for kind in
              ("root-open", "main-open", "main-stat", "prefix", "tail", "prepare-10")]
    cases += [(storage_fault, wrapped, "prepare-11", b"C", "INTEGRITY"),
              (storage_fault, wrapped, "prepare-26", b"N", "INTEGRITY")]
    cases += [(commit_abort, wrapped, kind, mode) for kind in ("busy", "veto", "veto-lost")
              for mode in ("start", "draining")]
    cases += [(lost, wrapped, mode, fail) for mode in ("start", "acquire", "draining") for fail in (False, True)]
    failed = []
    for trial, fixture, *args in cases:
        label = f"{trial.__name__} {args}"
        print("Control:", label)
        try:
            trial(fixture, *args)
        except AssertionError as error:
            print("FAILED:", label, error, "line", error.__traceback__.tb_next.tb_lineno)
            failed.append(label)
    assert not failed, failed
    print(f"All {len(cases)} ledger review controls passed")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("proof requires assertions")
    with TemporaryDirectory() as temp:
        main(Path(temp))
