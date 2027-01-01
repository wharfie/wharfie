"""Focused Linux regressions for #526. Never print a row, session or trace."""

from contextlib import ExitStack, closing, contextmanager
import fcntl
import os
from pathlib import Path
import select
import shutil
import signal
import sqlite3
import stat
import struct
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from trials import (DB, ENGINE, HERE, TIMEOUT, Fixture, await_denial, check, contents, digest, directory_lock,
                    empty_store, finish, go, kill, mutate, paused, private, rendezvous, result, rows,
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
    wraps = ("main", "wf_db_shared", "wf_db_read", "wf_dir_wait",
             "wf_dir_open", "wf_dir_link", "wf_dir_stat", "pread", "wf_db_prepare", "sqlite3_step",
             "clock_gettime", "sqlite3_bind_int64")
    subprocess.run([llvm / "ld.lld", *args, obj, *("--wrap=" + fn for fn in wraps), "-o", control], check=True)
    assert control.read_bytes() != ENGINE.read_bytes()
    print("Test-only wrapped link SHA-256:", digest(control.read_bytes()))
    return control


@contextmanager
def fault(f, root, kind, mode, *, umask=-1, trace_fd=None, **kw):
    argv, env = f.command(root, mode, **kw)
    rd, wr = os.pipe()
    try:
        keep = (wr,)
        if trace_fd is not None:
            argv = [shutil.which("strace"), "--kill-on-exit", "-qq", "-yy", "-e", "trace=fcntl",
                    "-o", f"/dev/fd/{trace_fd}", *argv]
            keep = (wr, trace_fd)
        p = subprocess.Popen(argv, env=dict(env, WF_TEST_FAULT=kind, WF_TEST_PIPE=str(wr)), pass_fds=keep, umask=umask,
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


def preopened(f, active, entry="inspect", ambiguous=False):
    root = private(f.base / f"preopened-{active}-{entry}-{ambiguous}")
    f.start(root, f.p)
    if active:
        assert f.call(root, "acquire") == b"acquired 2\n"
    state, epoch = ("ACTIVE", 2) if active else ("IDLE", 1)
    prior = rows(root)
    mode = "preopened" if entry == "inspect" else entry
    with paused(f, root, mode, f"before-{mode}-{state}", epoch=epoch) as reader:
        assert set(contents(root)) == {DB}
        directory_lock(root, held=False)
        assert sum(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{reader.pid}/fd").iterdir()) == 1
        with rendezvous(f, root, "commit-write", "enter-commit", name="growth", path="/" + "x" * 4095,
                        epoch=2) as (writer, rd):
            original = stop_at_page_one(root, writer, rd)
            kill(writer)
        assert (root / (DB + "-journal")).is_file() and (root / DB).read_bytes() != original
        if ambiguous:
            foreign = root / "marker.partial"
            foreign.write_bytes(b"ambiguous")
            dirty = contents(root)
            go(reader)
            out, err = reader.communicate(timeout=TIMEOUT)
            preserved = dirty == contents(root)
            print(f"Preopened {entry} with new member: exit={reader.returncode} hot bytes preserved={preserved}")
            result(entry, reader.returncode, out, err, "WRONG_STORE")
            assert preserved
            foreign.unlink()
            f.receipt(f.call(root, "inspect"), state=state, epoch=epoch)
        else:
            go(reader)
            out = finish(reader, entry)
            if entry == "inspect":
                f.receipt(out, state=state, epoch=epoch)
            else:
                assert out == unchanged(f, root, entry)
    assert (root / DB).read_bytes() == original and rows(root) == prior
    f.receipt(unchanged(f, root, "start", path=f.p), True)
    unchanged(f, root, "inspect", name="growth", error="NOT_FOUND")
    print(f"{state} {epoch} {entry}: exact prior 25/21 recovery on", "clean reopen" if ambiguous else "same handle")


@contextmanager
def contender(f, root, mode, trace):
    if mode == "opening":
        # Even configure on a previously unopened file can reach recovery.
        # Start this case only after the growing writer holds EXCLUSIVE.
        argv, env = f.command(root, "inspect")
        p = subprocess.Popen([shutil.which("strace"), "--kill-on-exit", "-qq", "-yy", "-e", "trace=fcntl",
                              "-o", f"/dev/fd/{trace}", *argv], env=env, pass_fds=(trace,),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            yield p
        finally:
            if p.poll() is None:
                p.kill()
            p.communicate(timeout=TIMEOUT)
    else:
        boundary = mode if mode.startswith("cold-") else f"before-{mode}-ACTIVE"
        if mode == "before-writer":
            boundary = mode
        with paused(f, root, mode, boundary, epoch=2, trace_fd=trace) as p:
            directory_lock(root, held=False)
            if trace is None:
                assert sum(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{p.pid}/fd").iterdir()) == 1
            yield p


def hot_identity(f, mode, change, wait):
    root = private(f.base / f"identity-{mode}-{change}-{wait}")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    prior = rows(root)
    rd, wr = os.pipe()
    with os.fdopen(rd, "rb") as trace, os.fdopen(wr, "wb") as sink:
        # Enter the two barriers in opposite orders for a fresh open and an
        # idle, already configured connection. No sleep establishes a cut.
        with ExitStack() as stack:
            if mode != "opening":
                p = stack.enter_context(contender(f, root, mode, wr if wait else None))
            writer, events = stack.enter_context(rendezvous(
                f, root, "commit-write", "enter-commit", name="growth", path="/" + "x" * 4095, epoch=2))
            original = stop_at_page_one(root, writer, events)
            if mode == "opening":
                p = stack.enter_context(contender(f, root, mode, wr))
            sink.close()
            locked = False
            if wait:
                if mode != "opening":
                    go(p)
                assert await_denial(trace.fileno(), root) and writer.poll() is None and p.poll() is None
                try:
                    directory_lock(root, held=False)
                except AssertionError:
                    locked = True
            else:
                kill(writer)
            if change == "marker":
                (root / "marker.partial").write_bytes(b"ambiguous")
            elif change == "version":
                assert (root / DB).read_bytes()[60:64] == b"\0\0\0\2"
                with (root / DB).open("r+b") as db:
                    db.seek(63)
                    db.write(b"\1")
            else:
                assert change == "none" and wait
            dirty = contents(root)
            assert (DB + "-journal") in dirty
            if wait:
                kill(writer)
            else:
                go(p)
            out, err = p.communicate(timeout=TIMEOUT)
            preserved = dirty == contents(root)
            print(f"{mode}: denied SHARED={wait}, root locked={locked}, changed {change}, "
                  f"exit={p.returncode}, preserved hot directory={preserved}")
            if change == "none":
                result(mode, p.returncode, out, err)
                if mode == "before-writer":
                    f.receipt(out, True)
                else:
                    f.receipt(out, state="ACTIVE", epoch=2)
                assert not locked and not preserved and (root / DB).read_bytes() == original and rows(root) == prior
                return
            result(mode, p.returncode, out, err, "WRONG_STORE")
            assert preserved and not locked
    if change == "marker":
        (root / "marker.partial").unlink()
    else:
        with (root / DB).open("r+b") as db:
            db.seek(63)
            db.write(b"\2")
    f.receipt(f.call(root, "inspect"), state="ACTIVE", epoch=2)
    assert (root / DB).read_bytes() == original and rows(root) == prior
    unchanged(f, root, "inspect", name="growth", error="NOT_FOUND")
    print("Removal of only the injected change permitted exact recovery of ACTIVE 2 and the prior DB")


def journal_pages(root, prior):
    raw = (root / (DB + "-journal")).read_bytes()
    at, segments = 0, []
    while raw[at:at + 8] == bytes.fromhex("d9d505f920a163d7"):
        magic, count, seed, original, sector, page = struct.unpack_from(">8s5I", raw, at)
        assert magic == bytes.fromhex("d9d505f920a163d7")
        assert original * page == len(prior) and page == 4096 and sector in (512, 4096)
        at += sector
        pages = []
        for _ in range(count):
            number, data, checksum = struct.unpack_from(">I4096sI", raw, at)
            assert data == prior[(number - 1) * page:number * page]
            assert (seed + sum(data[page - 200:0:-200])) % (1 << 32) == checksum
            pages.append(number)
            at += page + 8
        segments.append(pages)
        at = (at + sector - 1) // sector * sector
    return segments


def interrupted(instrumented, root, kind, mode="inspect"):
    with fault(instrumented, root, kind, mode) as (p, expect):
        expect(b"K")
        kill(p)


def journal_metadata(f, instrumented, damage):
    root = private(f.base / f"metadata-{damage}")
    grown = damage.startswith("shrink")
    f.start(root, "/" + "x" * 4095 if grown else f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    with paused(f, root, "preopened", "before-preopened-ACTIVE", epoch=2) as reader:
        if not grown:
            mutate(root, "PRAGMA user_version=1")
        prior = (root / DB).read_bytes()
        assert prior[24:28] == prior[92:96] and int.from_bytes(prior[28:32], "big") * 4096 == len(prior)
        kind = {"shrink": "rewrite-spill", "shrink-no-one": "spill-only",
                "zero": "rewrite", "under": "rewrite-more"}[damage]
        interrupted(instrumented, root, kind)
        segments = journal_pages(root, prior)
        journal = root / (DB + "-journal")
        raw = bytearray(journal.read_bytes())
        if grown:
            assert len(prior) > 21 * 4096 and all(max(pages) <= 21 for pages in segments)
            assert any(1 in pages for pages in segments) == (damage == "shrink")
            at = 0
            for pages in segments:
                assert int.from_bytes(raw[at + 16:at + 20], "big") * 4096 == len(prior)
                raw[at + 16:at + 20] = (21).to_bytes(4, "big")
                sector = int.from_bytes(raw[at + 20:at + 24], "big")
                at += sector + len(pages) * 4104
                at = (at + sector - 1) // sector * sector
        else:
            assert len(segments) == 1 and segments[0][-1] == 1
            assert (len(segments[0]) == 1) == (damage == "zero")
            raw[8:12] = (len(segments[0]) - 1).to_bytes(4, "big")
            assert prior[63] == 1 and (root / DB).read_bytes()[63] == 2
        journal.write_bytes(raw)
        image = contents(root)
        # Only the size or count changed. Show the consequence on a copy.
        copy = shutil.copytree(root, f.base / (root.name + "-witness"))
        with closing(sqlite3.connect(copy / DB)) as db:
            try:
                db.execute("PRAGMA user_version").fetchone()
            except sqlite3.DatabaseError:
                assert grown
        restored = (copy / DB).read_bytes()
        assert set(contents(copy)) == {DB}
        if grown:
            assert len(restored) == 21 * 4096
        else:
            assert restored[63] == 2
        print(f"{damage}: logged segments={segments}; SQLite copy prior={len(prior) // 4096} pages, "
              f"after={len(restored) // 4096} pages, version={prior[63]}->{restored[63]}")
        go(reader)
        out, err = reader.communicate(timeout=TIMEOUT)
        print(f"{damage}: warm reader exit={reader.returncode}, hot directory preserved={contents(root) == image}")
        result("preopened", reader.returncode, out, err, "WRONG_STORE")
        assert contents(root) == image
        for mode, kw in (("inspect", {}), ("start", dict(raw="{")), ("start", dict(path=f.q))):
            f.trace(root, mode, error="WRONG_STORE", **kw)
            assert contents(root) == image


def before_mapping(f, instrumented, mode):
    root = private(f.base / ("before-mapping-" + mode))
    f.start(root, f.p)
    mutate(root, "UPDATE binding SET schema_id='blood.m1.1'")
    prior = (root / DB).read_bytes()
    interrupted(instrumented, root, "rewrite-spill")
    assert 2 in journal_pages(root, prior)[1]
    image = contents(root)
    cmd = "inspect" if mode == "inspect" else "start"
    kw = {"inspect": {}, "malformed": dict(raw="{"), "valid": dict(path=f.p)}[mode]
    _, calls = f.trace(root, cmd, error="WRONG_STORE", **kw)
    assert any("pread64(" in s and DB + "-journal" in s for s in calls)
    assert contents(root) == image
    print(f"{mode}: incompatible committed binding refused read-only before mapping or writable open")


def reuse_journal(f, instrumented, mode):
    root = private(f.base / ("reuse-" + mode))
    f.start(root, "/" + "x" * 3499)
    assert f.call(root, "acquire") == b"acquired 2\n"
    prior = (root / DB).read_bytes()
    original = rows(root)
    journal = root / (DB + "-journal")
    with paused(f, root, "commit-write", "enter-commit", name="next", epoch=2) as p:
        kill(p)  # before COMMIT, populated but unsynced
    stale = journal.read_bytes()
    inode = journal.stat().st_ino
    assert len(stale) > 8192 and stale[:8] == bytes(8) and (root / DB).read_bytes() == prior
    interrupted(instrumented, root, "rewrite" if mode == "inspect" else "reuse", mode)
    hot = journal.read_bytes()
    assert journal.stat().st_ino == inode and len(hot) == len(stale)
    [pages] = journal_pages(root, prior)
    sector = int.from_bytes(hot[20:24], "big")
    end = sector + len(pages) * 4104
    aligned = (end + sector - 1) // sector * sector
    assert aligned + sector < len(hot) and hot[aligned:] == stale[aligned:]
    print(f"Consecutive deaths ({mode}): same journal inode, old={len(stale)}, synced end={end}, "
          f"next sector={aligned}, stale nonzero={hot[aligned] != 0}")
    if mode == "inspect":
        assert hot[aligned] != 0
    copy = shutil.copytree(root, f.base / (root.name + "-witness"))
    with closing(sqlite3.connect(copy / DB)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (2,)
    assert (copy / DB).read_bytes() == prior and rows(copy) == original
    f.receipt(f.call(root, "inspect"), state="ACTIVE", epoch=2)
    assert (root / DB).read_bytes() == prior and rows(root) == original
    f.start(root, f.p, name="next")
    f.start(root, f.p, True, name="next")
    print("SQLite witness and ledger restored exact prior image and ACTIVE 2; new admission and replay passed")


def committed_identity(f, instrumented, change, spill):
    root = private(f.base / f"rollback-{change}-{spill}")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    clean = (root / DB).read_bytes()
    with paused(f, root, "preopened", "before-preopened-ACTIVE", epoch=2) as reader, \
            paused(f, root, "release", "before-release-ACTIVE", epoch=2) as writer:
        if change == "version":
            mutate(root, "PRAGMA user_version=1")
        elif change == "binding":
            mutate(root, "UPDATE binding SET schema_id='blood.m1.1'")
        prior = (root / DB).read_bytes()
        assert (prior == clean) == (change == "none")
        kind = "rewrite-spill" if spill else "rewrite"
        with fault(instrumented, root, kind, "inspect") as (rewriter, expect):
            expect(b"K")
            if change == "none":
                kill(rewriter)
            else:
                rd, wr = os.pipe()
                with os.fdopen(rd, "rb") as trace, os.fdopen(wr, "wb") as sink, \
                        contender(f, root, "opening", wr) as opener:
                    sink.close()
                    assert await_denial(trace.fileno(), root)
                    directory_lock(root, held=False)
                    image = contents(root)
                    kill(rewriter)
                    finish(opener, "opening", "WRONG_STORE")
                    assert contents(root) == image
                    print("Denied SHARED before writer death: opener refused incompatible rollback unchanged")
        dirty = contents(root)
        main = dirty[DB][-1]
        # The physical header and binding now pass, including user_version.
        for start, end in ((0, 24), (40, 92), (100, 8192)):
            assert main[start:end] == clean[start:end]
        segments = journal_pages(root, prior)
        page = 2 if change == "binding" else 1
        assert page in segments[-1] and (not spill or (len(segments) >= 2 and page not in segments[0]))
        # SQLite itself must restore exactly the old image on a disposable
        # witness copy. Never open the evidence directory with the observer.
        copy = shutil.copytree(root, f.base / (root.name + "-witness"))
        with closing(sqlite3.connect(copy / DB)) as db:
            assert db.execute("PRAGMA user_version").fetchone() == (1 if change == "version" else 2,)
            schema = "blood.m1.1" if change == "binding" else "blood.m1.2"
            assert db.execute("SELECT schema_id FROM binding").fetchone() == (schema,)
        assert set(contents(copy)) == {DB} and (copy / DB).read_bytes() == prior
        print(f"Interrupted {change}: physical v2, {len(segments)} synced header(s), "
              f"SQLite witness restored committed page {page} and exact prior DB")
        if change == "none":
            # A compatible identity cannot excuse an ambiguous journal.
            for field in ("checksum", "count", "size", "extension"):
                damaged = shutil.copytree(root, f.base / ("journal-" + field))
                journal = damaged / (DB + "-journal")
                data = bytearray(journal.read_bytes())
                if field == "extension":
                    # Keep all headers consistent with one another.
                    at = 0
                    for pages in segments:
                        assert data[at + 19] == 21
                        data[at + 19] = 22
                        sector = int.from_bytes(data[at + 20:at + 24], "big")
                        at += sector + len(pages) * 4104
                        at = (at + sector - 1) // sector * sector
                else:
                    index = {"checksum": -1, "count": 8, "size": 19}[field]
                    data[index] ^= 1
                journal.write_bytes(data)
                image = contents(damaged)
                f.call(damaged, "inspect", error="WRONG_STORE")
                assert contents(damaged) == image
            go(reader)
            f.receipt(finish(reader, "preopened"), state="ACTIVE", epoch=2)
            assert set(contents(root)) == {DB} and (root / DB).read_bytes() == prior
            go(writer)
            assert finish(writer, "release") == b"released 2\n"
            print("Matching rollback identities: warm recovery then release passed")
            return
        for mode, p in (("preopened", reader), ("release", writer)):
            go(p)
            out, err = p.communicate(timeout=TIMEOUT)
            preserved = contents(root) == dirty
            print(f"{mode}: exit={p.returncode}, hot bytes and names preserved={preserved}")
            result(mode, p.returncode, out, err, "WRONG_STORE")
            assert preserved
        for mode, kw in (("inspect", {}), ("start", dict(path=f.p))):
            f.call(root, mode, error="WRONG_STORE", **kw)
            assert contents(root) == dirty
        print("Committed mismatch: warm read and write, fresh inspect and start refused unchanged")


def grown_recovery(f):
    root = private(f.base / "grown-recovery")
    f.start(root, "/" + "x" * 4095)
    original = (root / DB).read_bytes()
    assert len(original) > 21 * 4096
    with paused(f, root, "before-commit", "before-commit", name="next", epoch=2) as writer:
        kill(writer)
    assert journal_pages(root, original)
    f.receipt(f.call(root, "inspect"))
    assert set(contents(root)) == {DB} and (root / DB).read_bytes() == original
    print(f"Recovered prior grown image of {len(original) // 4096} pages byte for byte")


@contextmanager
def blocker(root, exclusive=False, dirty=False, prove_release=False):
    # The driver can open/close as many observer fds as it needs without
    # dropping the blocking process's POSIX locks. Keep its connection open
    # through the explicit rollback, with no other opens of the main inode.
    script = """
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0)
db.execute('BEGIN ' + sys.argv[2])
if sys.argv[3] == 'dirty':
    db.execute("UPDATE binding SET schema_id='blood.m1.1'")
    db.execute("PRAGMA user_version=1")
print('locked', flush=True)
assert sys.stdin.buffer.read(1) == b'G'
db.rollback()
if sys.argv[4] == 'prove':
    db.execute('BEGIN EXCLUSIVE')
    db.rollback()
print('rolled back', flush=True)
assert sys.stdin.buffer.read(1) == b'G'
db.close()
"""
    p = subprocess.Popen([sys.executable, "-I", "-c", script, root / DB, "EXCLUSIVE" if exclusive else "IMMEDIATE",
                          "dirty" if dirty else "clean", "prove" if prove_release else "skip"],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        assert select.select([p.stdout], [], [], TIMEOUT)[0] and p.stdout.readline() == b"locked\n"
        yield p
        go(p)
        assert p.communicate(timeout=TIMEOUT) == (b"", b"") and p.returncode == 0
    finally:
        if p.poll() is None:
            p.kill()
        p.communicate(timeout=TIMEOUT)


def reserved_by(root):
    with (root / DB).open("rb") as db:
        layout = "hhqqi4x"  # struct flock, Linux x64
        request = struct.pack(layout, fcntl.F_WRLCK, os.SEEK_SET, 0x40000001, 1, 0)
        how, _, _, _, pid = struct.unpack(layout, fcntl.fcntl(db, fcntl.F_GETLK, request))
        return None if how == fcntl.F_UNLCK else pid


def rollback_blocker(root, owner):
    assert reserved_by(root) == owner.pid
    go(owner)
    assert select.select([owner.stdout], [], [], TIMEOUT)[0] and owner.stdout.readline() == b"rolled back\n"
    assert reserved_by(root) is None


def live_journal(f):
    root = private(f.base / "live-journal")
    f.start(root, f.p)
    prior = (root / DB).read_bytes()
    with blocker(root, dirty=True) as owner:
        assert reserved_by(root) == owner.pid
        image = contents(root)
        journal = image[DB + "-journal"][-1]
        assert journal[0] == 0 and len(journal) > 8192 and image[DB][-1] == prior
        f.receipt(f.call(root, "inspect"))
        f.call(root, "start", raw="{", error="MAPPER")
        assert contents(root) == image
        rollback_blocker(root, owner)
    assert set(contents(root)) == {DB} and (root / DB).read_bytes() == prior
    print("Unsynced journal with live RESERVED writer: read committed view while writer still held the lock")


def reserved_wait(f, change):
    root = private(f.base / f"reserved-{change}")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    rd, wr = os.pipe()
    with os.fdopen(rd, "rb") as trace, os.fdopen(wr, "wb") as sink, \
            blocker(root, prove_release=True) as owner, fault(f, root, "retry", "release", trace_fd=wr) as (p, expect):
        sink.close()
        assert await_denial(trace.fileno(), root, reserved=True)
        expect(b"R")
        directory_lock(root, held=False)
        assert reserved_by(root) == owner.pid
        if change in ("version", "padding"):
            with (root / DB).open("r+b") as raw:
                raw.seek(63 if change == "version" else 4096 + 32)
                raw.write(b"\1")
        if change == "marker":
            (root / "marker.partial").touch()
        image = contents(root)
        rollback_blocker(root, owner)
        if change == "padding":
            assert rows(root)["authority"][0][1] == "ACTIVE"  # SQL checks still pass
        go(p)
        expect(b"S" if change == "marker" else b"SP")
        if change == "none":
            expect(b"B")
            assert finish(p, "release") == b"released 2\n"
            assert rows(root)["authority"] == [(1, "IDLE", 2, None)]
        else:
            finish(p, "release", "WRONG_STORE")
            assert contents(root) == image
    print(f"Denied RESERVED then {change}: blocker PID retained lock through snapshot, "
          f"rollback then EXCLUSIVE during wait, physical prefix read={change != 'marker'}, SQL BEGIN={change == 'none'}")


def expired_wait(f, exclusive):
    root = private(f.base / f"deadline-{exclusive}")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    image = contents(root)
    mode = "inspect" if exclusive else "release"
    with blocker(root, exclusive) as owner, fault(f, root, "deadline", mode) as (p, expect):
        expect(b"S" if exclusive else b"R")
        pid, status = os.waitpid(p.pid, os.WUNTRACED)
        assert pid == p.pid and os.WIFSTOPPED(status) and os.WSTOPSIG(status) == signal.SIGSTOP
        directory_lock(root, held=False)
        stopped = time.monotonic()
        rollback_blocker(root, owner)
        time.sleep(1.6)
        assert time.monotonic() - stopped >= 1.5
        p.send_signal(signal.SIGCONT)
        out, err = p.communicate(timeout=TIMEOUT)
        print(f"Denied {'SHARED' if exclusive else 'RESERVED'} then SIGSTOP past deadline: "
              f"exit={p.returncode}, unchanged={contents(root) == image}")
        result(mode, p.returncode, out, err, "IO")
        assert contents(root) == image
        # fault() also rejects any post-wait VFS SHARED attempt, even a
        # successful grant that was immediately given up.


def overlap(f, op):
    root = private(f.base / f"overlap-{op}")
    f.start(root, f.p)
    original = (root / DB).read_bytes()
    with paused(f, root, "overlap", "after-" + op, name=op, epoch=1) as p:
        directory_lock(root, held=False)
        reserved = reserved_by(root) == p.pid
        print(f"Nested {op} during admission: original writer still holds RESERVED={reserved}")
        go(p)
        finish(p, op)
        assert reserved
    if op in ("stale", "thread", "pending", "idle-stale", "idle-thread"):
        assert len(rows(root)["receipts"]) == 2
        f.receipt(unchanged(f, root, "start", name=op, path="/nested"), True, name=op)
        print(f"{op}: denied handle calls left original writer able to commit and replay exactly once")
        return
    assert (root / DB).read_bytes() == original
    check(f, root, f.p)


def publication(f, op):
    root = private(f.base / f"publication-{op}")
    with paused(f, root, "publication", "publication-" + op, name=op) as p:
        directory_lock(root, held=True)
        assert contents(root) == {}
        anonymous = [fd.stat() for fd in Path(f"/proc/{p.pid}/fd").iterdir()
                     if str(root) + "/" in os.readlink(fd) and fd.stat().st_nlink == 0]
        assert len(anonymous) == 1 and anonymous[0].st_size == 21 * 4096
        go(p)
        assert finish(p, op) == b""
    directory_lock(root, held=False)
    assert (root / DB).stat().st_ino == anonymous[0].st_ino
    empty_store(f, root)
    print(f"Publication {op}: original flock and anonymous inode held; only owner published and unlocked")


def handoff(f, kind):
    root = private(f.base / f"handoff-{kind}")
    f.start(root, f.p)
    before = contents(root)
    argv, env = f.command(root, "handoff", name=kind, replace=f.p)
    proc = subprocess.run(argv, env=env, capture_output=True, timeout=TIMEOUT)
    print(f"Commit {kind}: exit={proc.returncode}, original store unchanged={before == contents(root)}")
    result(kind, proc.returncode, proc.stdout, proc.stderr, "IO")
    assert before == contents(root)
    check(f, root, f.p)


def split_identity(f, kind, markers, error):
    root = private(f.base / kind)
    f.start(root, f.p)
    before = contents(root)
    for mode, kw in (("inspect", {}), ("start", dict(path=f.p))):
        with fault(f, root, kind, mode, **kw) as (p, expect):
            expect(markers * (3 if mode == "start" and not error else 1))
            out = finish(p, kind, error)
            if not error:
                f.receipt(out, True if mode == "start" else None)
        assert contents(root) == before
    print(f"Identity 19 + 4096 + {error or '4077 bytes'}: inspect and start unchanged")


def journal_creation(f, bits, cut):
    root = private(f.base / f"creation-{bits}-{cut}")
    f.start(root, f.p)
    original = (root / DB).read_bytes()
    journal = root / (DB + "-journal")
    assert not journal.exists()
    with fault(f, root, "journal-" + cut, "start", path=f.q, name="next", umask=bits) as (p, expect):
        expect({"temp": b"T", "link": b"P", "open": b"J"}[cut])
        fds = Path(f"/proc/{p.pid}/fd")
        assert f"Umask:\t{bits:04o}" in Path(f"/proc/{p.pid}/status").read_text().splitlines()
        if cut == "temp":
            [st] = [fd.stat() for fd in fds.iterdir() if str(root) + "/" in os.readlink(fd) and not fd.stat().st_nlink]
            assert stat.S_IMODE(st.st_mode) == 0o600 & ~bits and not journal.exists()
        else:
            st = journal.lstat()
            assert st.st_nlink == 1 and stat.S_IMODE(st.st_mode) == 0o600
            assert sum(os.path.samefile(fd, journal) for fd in fds.iterdir()) == 1
        assert stat.S_ISREG(st.st_mode) and st.st_size == 0 and st.st_uid == os.getuid()
        assert (root / DB).read_bytes() == original
        print(f"umask {bits:04o}: journal {cut}, mode={stat.S_IMODE(st.st_mode):04o}, links={st.st_nlink}, bytes=0")
        kill(p)
    if cut == "temp":
        assert not journal.exists()
    else:
        assert journal.lstat().st_ino == st.st_ino and journal.lstat().st_size == 0
    assert (root / DB).read_bytes() == original
    f.receipt(f.call(root, "inspect"))
    f.call(root, "inspect", name="next", error="NOT_FOUND")
    assert (root / DB).read_bytes() == original
    f.start(root, f.q, name="next")
    f.receipt(unchanged(f, root, "start", path=f.q, name="next"), True, name="next")
    assert len(rows(root)["events"]) == 2
    print(f"SIGKILL at journal {cut}: exact prior DB readable; next admission and replay succeeded")


def invalid_journal(f, mode):
    root = private(f.base / f"wrong-journal-{mode}")
    f.start(root, f.p)
    original = contents(root)
    journal = root / (DB + "-journal")
    journal.touch()
    journal.chmod(mode)
    st = journal.lstat()
    for op, kw in (("inspect", {}), ("start", dict(path=f.q, name="next"))):
        f.trace(root, op, error="WRONG_STORE", **kw)
        assert journal.lstat() == st and (root / DB).read_bytes() == original[DB][-1]
    print(f"Preexisting empty {mode:04o} journal: read-only WRONG_STORE; no chmod or unlink")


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
    mutate(stranded, "INSERT INTO acquisitions VALUES(1,?,'WORKER','ABSENT',NULL,NULL)", (session,))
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


def damage_index(root, prior):
    uri = (root / DB).as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        page, = db.execute("SELECT rootpage FROM sqlite_schema WHERE name='eligible'").fetchone()
        size, = db.execute("PRAGMA page_size").fetchone()
    raw = (root / DB).read_bytes()
    leaf = raw[(page - 1) * size:page * size]
    assert leaf[0] == 10 and leaf.count(b"ACTIVITY") == 1
    offset = (page - 1) * size + leaf.index(b"ACTIVITY")
    assert offset > size and rows(root) == prior
    with (root / DB).open("r+b") as db:
        db.seek(offset)
        db.write(b"X")
    assert (root / DB).read_bytes() == raw[:offset] + b"X" + raw[offset + 1:]
    image = contents(root)
    with closing(sqlite3.connect(uri, uri=True)) as db:
        for table, expected in prior.items():
            assert db.execute(f"SELECT * FROM {table} NOT INDEXED ORDER BY rowid").fetchall() == expected
        assert db.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        assert any("eligible" in row for row, in db.execute("PRAGMA integrity_check"))
        assert db.execute("SELECT kind FROM work INDEXED BY eligible").fetchall() == [("XCTIVITY",)]
    assert image == contents(root)
    return image, page


def warm_index(f, mode):
    root = private(f.base / f"warm-{mode}")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    prior = rows(root)
    with paused(f, root, mode, f"before-{mode}-ACTIVE", epoch=2) as p:
        directory_lock(root, held=False)
        assert sum(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{p.pid}/fd").iterdir()) == 1
        image, page = damage_index(root, prior)
        go(p)
        out, err = p.communicate(timeout=TIMEOUT)
        preserved = contents(root) == image
        with closing(sqlite3.connect((root / DB).as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            held = db.execute("SELECT * FROM authority NOT INDEXED").fetchall() == prior["authority"]
        print(f"Warm {mode}: eligible leaf {page}, unchanged header, exit={p.returncode}, "
              f"preserved bytes={preserved}, preserved ACTIVE 2={held}")
        result(mode, p.returncode, out, err, "INTEGRITY")
        assert held and preserved


def index_only(f):
    source = private(f.base / "index-source")
    f.start(source, f.p)
    assert f.call(source, "acquire") == b"acquired 2\n"
    f.call(source, "ready")
    prior = rows(source)
    root = shutil.copytree(source, f.base / "index-damage")
    with paused(f, root, "index-ready", "index-ready", epoch=2) as ready, \
            paused(f, root, "index-release", "index-release", epoch=2) as release:
        for p in (ready, release):
            assert not any(os.path.samefile(fd, root / DB) for fd in Path(f"/proc/{p.pid}/fd").iterdir())
        image, page = damage_index(root, prior)
        for mode, p in (("ready", ready), ("release", release)):
            go(p)
            finish(p, mode, "INTEGRITY")
            assert contents(root) == image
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
    if mode != "start":
        assert f.call(root, "acquire") == b"acquired 2\n"
    if mode == "release":
        assert f.call(root, "draining") == b"draining 2\n"
    before = rows(root)
    image = (root / DB).read_bytes()
    # The BUSY reader takes a real SHARED lock, compatible with the writer's
    # RESERVED lock through all statements before the actual COMMIT.
    kw = dict(path=f.q, name="candidate") if mode == "start" else {}
    with closing(sqlite3.connect((root / DB).as_uri() + "?mode=ro", uri=True)) as reader:
        if kind == "busy":
            reader.execute("BEGIN")
            assert reader.execute("SELECT count(*) FROM receipts").fetchall() == [(1,)]
        with fault(f, root, kind, mode, **kw) as (p, expect):
            expect(b"BR" if kind == "busy" else b"V")
            assert p.poll() is None
            reader.rollback()
            assert (root / DB).read_bytes() == image and rows(root) == before
            if mode != "start":
                draining = mode == "draining"
                assert f.call(root, mode) == (b"draining 2\n" if draining else b"released 2\n")
                after = rows(root)
                state, session = ("DRAINING", before["authority"][0][3]) if draining else ("IDLE", None)
                assert after["authority"] == [(1, state, 2, session)]
                field = 4 if draining else 5
                expected = list(before["acquisitions"][1])
                assert expected[field] is None
                expected[field] = after["acquisitions"][1][field]
                assert len(bytes.fromhex(expected[field])) == 32
                assert after == {**before, "authority": after["authority"],
                                 "acquisitions": [before["acquisitions"][0], tuple(expected)]}
            else:
                f.start(root, f.q, name="candidate")
            stable = contents(root)
            evidence = {"busy": "SQLITE_BUSY in WRITE then ROLLBACK", "veto": "commit veto SQLITE_CONSTRAINT",
                        "veto-lost": "commit veto rollback, status suppressed"}[kind]
            print(f"{mode} {evidence}: rollback observed before competing commit" +
                  (" on identical request" if mode == "start" else " on identical session"))
            go(p)
            finish(p, "rolled-back " + mode, "IO")
            assert contents(root) == stable
    if mode != "start":
        f.receipt(unchanged(f, root, "inspect"), epoch=2, state=state)
    else:
        f.receipt(unchanged(f, root, "start", **kw), True, name="candidate")
    print("Only the second caller acknowledged; no readback by aborted caller")


def explicit_abort(f):
    root = private(f.base / "aborted-replay")
    f.start(root, f.p)
    unchanged(f, root, "aborted-replay", path=f.p, error="IO")
    f.receipt(unchanged(f, root, "start", path=f.p), True)
    print("Commit after explicit abort refused despite exact durable receipt")


def readback(mode):
    return b"SIA" + {"start": b"D", "acquire": b"", "draining": b"P", "release": b"P"}[mode]


def lost(f, mode, read_error):
    kind = "lost-read-error" if read_error else "lost"
    root = private(f.base / f"{kind}-{mode}")
    f.start(root, f.p)
    if mode in ("draining", "release"):
        assert f.call(root, "acquire") == b"acquired 2\n"
    if mode == "release":
        assert f.call(root, "draining") == b"draining 2\n"
    before = rows(root)
    kw = dict(path=f.q, name="candidate") if mode == "start" else {}
    with fault(f, root, kind, mode, **kw) as (p, expect):
        expect(b"LSE" if read_error else b"L" + readback(mode))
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
            assert out == {"acquire": b"acquired 2\n", "draining": b"draining 2\n", "release": b"released 2\n"}[mode]
        assert after["receipts"] == before["receipts"]
        state = {"acquire": "ACTIVE", "draining": "DRAINING", "release": "IDLE"}[mode]
        assert after["authority"] == [(1, state, 2, None if mode == "release" else after["acquisitions"][-1][1])]
        if mode == "draining":
            assert after["authority"][0][3] == before["authority"][0][3]
        f.receipt(unchanged(f, root, "inspect"), epoch=2, state=state)
    print(f"{mode}: real COMMIT DONE, status suppressed; fresh verified readback " +
          ("failed, IO without resend" if read_error else "succeeded, one durable decision"))


def interpose(f, kind, mode, steps, error):
    root = private(f.base / f"{kind}-{mode}-{steps}")
    f.start(root, f.p)
    if mode != "acquire":
        assert f.call(root, "acquire") == b"acquired 2\n"
    if mode == "release":
        assert f.call(root, "draining") == b"draining 2\n"
    prior = rows(root)
    original = contents(root)
    kw = dict(path=f.q, name="candidate") if mode == "start" else {}
    committed = kind == "lost-pause"
    with fault(f, root, kind, mode, **kw) as (p, expect):
        expect(b"L" if committed else b"V")
        assert p.poll() is None and not select.select([p.stdout, p.stderr], [], [], 0)[0]
        decision = rows(root)
        if committed:
            state = dict(start="ACTIVE", acquire="ACTIVE", draining="DRAINING", release="IDLE")[mode]
            session = decision["acquisitions"][-1][1]
            assert decision["authority"] == [(1, state, 2, None if mode == "release" else session)]
            if mode == "start":
                assert decision["receipts"][-1][6:8] == (2, session)
                assert decision["events"][-1][5:7] == (2, session)
        else:
            assert original == contents(root) and prior == decision
        # Another real process completes every step while the first is
        # suspended *inside* sqlite3_step, after SQLite ended its writer.
        for step in steps.split("+"):
            if step == "replace":
                assert f.call(root, "acquire", replace=2) == b"acquired 3\n"
            elif step == "acquire":
                assert f.call(root, "acquire") == b"acquired 3\n"
            elif step == "drain":
                assert f.call(root, "draining") == b"draining 2\n"
            else:
                assert step == "release" and f.call(root, "release") == b"released 2\n"
        after = rows(root)
        assert after["receipts"] == decision["receipts"] and after["events"] == decision["events"]
        acquisition = after["acquisitions"][1]
        assert acquisition[:4] == decision["acquisitions"][1][:4]
        for old, new in zip(decision["acquisitions"][1][4:], acquisition[4:]):
            if old:
                assert old == new
        if "drain" in steps or mode == "release" or (mode == "draining" and committed):
            assert len(bytes.fromhex(acquisition[4])) == 32
        if "release" in steps or (mode == "release" and committed):
            assert len(bytes.fromhex(acquisition[5])) == 32 and acquisition[4] != acquisition[5]
        else:
            assert acquisition[5] is None
        if steps.endswith(("acquire", "replace")):
            assert after["authority"] == [(1, "ACTIVE", 3, after["acquisitions"][-1][1])]
            assert after["authority"][0][3] != decision["acquisitions"][1][1]
        stable = contents(root)
        go(p)
        expect(readback(mode))
        out = finish(p, mode, error)
        assert stable == contents(root) and rows(root) == after
        if not error:
            if mode == "start":
                f.receipt(out, False, name="candidate")
                f.receipt(unchanged(f, root, "start", **kw), True, name="candidate")
                unchanged(f, root, "start", path=f.p, name="candidate", error="CONFLICT")
            else:
                assert out == {"acquire": b"acquired-draining 2\n", "draining": b"draining 2\n",
                               "release": b"released 2\n"}[mode]
    print(f"{mode} {'committed' if committed else 'rollback hidden'} then {steps}: {error or 'acknowledged'}, no resend")


def same_tick(f):
    root = private(f.base / "same-tick")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    prior = rows(root)
    kw = dict(path=f.q, name="candidate")
    with fault(f, root, "frozen-veto", "start", **kw) as (p, expect):
        expect(b"FV")  # actual observed-ms binding, then suppressed rollback
        assert rows(root) == prior
        with fault(f, root, "frozen", "start", **kw) as (other, bound):
            bound(b"F")
            f.receipt(finish(other, "second start"), False, name="candidate")
        winner = rows(root)
        assert winner["authority"] == prior["authority"]
        assert winner["events"][-1][4:7] == (1700000000000, 2, prior["authority"][0][3])
        image = contents(root)
        go(p)
        expect(readback("start"))
        finish(p, "first start", "IO")
        assert contents(root) == image
    f.receipt(unchanged(f, root, "start", **kw), True, name="candidate")
    print("Identical live request, epoch, session and observed millisecond: only committed caller acknowledged")


def competing_acquire(f):
    root = private(f.base / "competing-acquire")
    f.start(root, f.p)
    before = contents(root)
    with fault(f, root, "blind-veto", "acquire") as (p, expect):
        expect(b"V")
        assert contents(root) == before
        assert f.call(root, "acquire") == b"acquired 2\n"
        assert f.call(root, "draining") == b"draining 2\n"
        winner = rows(root)
        assert winner["authority"] == [(1, "DRAINING", 2, winner["acquisitions"][1][1])]
        image = contents(root)
        go(p)
        expect(readback("acquire"))
        finish(p, "aborted acquisition", "STALE_EPOCH")
        assert contents(root) == image and rows(root) == winner
    print("Acquisition rollback hidden: competing DRAINING at the same epoch, different session, STALE_EPOCH")


def damaged_transitions(f):
    root = private(f.base / "transitions")
    f.start(root, f.p)
    assert f.call(root, "acquire") == b"acquired 2\n"
    assert f.call(root, "draining") == b"draining 2\n"
    assert f.call(root, "acquire", replace=2) == b"acquired 3\n"
    assert f.call(root, "draining") == b"draining 3\n"
    assert f.call(root, "release") == b"released 3\n"
    assert f.call(root, "acquire") == b"acquired 4\n"
    before = rows(root)
    for index, assignment in enumerate((
            "release_id=NULL WHERE epoch=3", "release_id=drain_id WHERE epoch=3",
            "release_id='bad' WHERE epoch=3", "drain_id=NULL WHERE epoch=2",
            "release_id=lower(hex(randomblob(32))) WHERE epoch=2",
            "predecessor='IDLE' WHERE epoch=3", "predecessor='DRAINING' WHERE epoch=4",
            "drain_id=lower(hex(randomblob(32))) WHERE epoch=4")):
        copy = shutil.copytree(root, f.base / f"damaged-transition-{index}")
        mutate(copy, "UPDATE acquisitions SET " + assignment)
        assert rows(copy) != before
        image = contents(copy)
        for mode, kw in (("inspect", {}), ("start", dict(path=f.p)), ("acquire", dict(replace=4))):
            f.call(copy, mode, error="INTEGRITY", **kw)
            assert contents(copy) == image
    assert rows(root) == before
    print("Eight inconsistent acquisition histories: inspect, replay and takeover refused unchanged")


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
    cases += [(preopened, normal, True, entry, ambiguous) for entry in ("observe", "inspect", "ready")
              for ambiguous in (False, True) if entry != "inspect" or ambiguous]
    cases += [(split_identity, wrapped, "short", b"123", None),
              (split_identity, wrapped, "short-eof", b"12F", "WRONG_STORE"),
              (split_identity, wrapped, "short-error", b"12E", "IO")]
    cases += [(journal_creation, wrapped, bits, cut) for bits in (0o277, 0o777, 0)
              for cut in ("temp", "link", "open")]
    cases += [(invalid_journal, normal, mode) for mode in (0o400, 0, 0o644)]
    cases += [(unlink, wrapped, foreign) for foreign in (False, True)]
    cases += [(mask, normal, bits) for bits in (0o277, 0o777, 0)]
    cases += [(absent, normal), (truncated, normal), (index_only, normal), (explicit_abort, normal),
              (same_tick, wrapped), (competing_acquire, wrapped), (damaged_transitions, normal)]
    cases += [(storage_fault, wrapped, kind, b"E", "IO") for kind in
              ("root-open", "main-open", "main-stat", "prefix", "tail", "prepare-10")]
    cases += [(storage_fault, wrapped, "prepare-11", b"C", "INTEGRITY"),
              (storage_fault, wrapped, "prepare-26", b"N", "INTEGRITY")]
    cases += [(commit_abort, wrapped, kind, mode) for kind in ("busy", "veto", "veto-lost")
              for mode in ("start", "draining", "release")]
    cases += [(lost, wrapped, mode, fail) for mode in ("start", "acquire", "draining", "release") for fail in (False, True)]
    cases += [(interpose, wrapped, "lost-pause", mode, steps, error) for mode, steps, error in (
        ("start", "replace", None), ("acquire", "drain", None), ("acquire", "replace", "STALE_EPOCH"),
        ("acquire", "drain+release", "STALE_EPOCH"),
        ("draining", "release", None), ("draining", "release+acquire", None),
        ("draining", "replace", "STALE_EPOCH"), ("release", "acquire", None))]
    cases += [(interpose, wrapped, "blind-veto", mode, steps, error) for mode, steps, error in (
        ("draining", "drain", "IO"), ("draining", "drain+release+acquire", "IO"),
        ("draining", "replace", "STALE_EPOCH"),
        ("release", "release", "IO"), ("release", "release+acquire", "IO"),
        ("release", "replace", "STALE_EPOCH"))]
    assert len(cases) == 73
    entries = ("cold-read", "preopened", "observe", "ready", "cold-write", "release", "before-writer")
    cases += [(hot_identity, normal, mode, "version", False) for mode in entries]
    cases += [(hot_identity, normal, mode, change, True) for mode in ("opening", *entries)
              for change in ("marker", "version")]
    cases += [(hot_identity, normal, mode, "none", True) for mode in ("opening", "preopened", "before-writer")]
    cases += [(reserved_wait, wrapped, change) for change in ("none", "marker", "version", "padding")]
    cases += [(expired_wait, wrapped, exclusive) for exclusive in (False, True)]
    cases += [(live_journal, normal), (grown_recovery, normal)]
    cases += [(committed_identity, normal, wrapped, change, spill) for change, spill in
              (("version", False), ("version", True), ("binding", True), ("none", True))]
    cases += [(warm_index, normal, mode) for mode in ("ready", "release")]
    nested = ("preflight", "initialize", "open", "stale", "thread")
    cases += [(overlap, normal, op) for op in (*nested, "pending", "idle-stale", "idle-thread")]
    cases += [(publication, normal, op) for op in nested]
    cases += [(handoff, normal, kind) for kind in ("stale-replay", "prior-receipt", "changed-input",
                                                 "changed-view", "changed-replay")]
    assert len(cases) == 131
    cases += [(journal_metadata, normal, wrapped, damage) for damage in ("shrink", "shrink-no-one", "zero", "under")]
    cases += [(before_mapping, normal, wrapped, mode) for mode in ("malformed", "valid", "inspect")]
    cases += [(reuse_journal, normal, wrapped, mode) for mode in ("inspect", "release")]
    failed = []
    for trial, fixture, *args in cases:
        label = f"{trial.__name__} {[a for a in args if not isinstance(a, Fixture)]}"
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
