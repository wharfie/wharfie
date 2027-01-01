"""Physical checks at quiet WAITING and ABANDONED cuts.

The public observation does not enumerate private records. Read the selected
layout separately; never discover permitted record families from a candidate.
"""
from contextlib import closing
import os
import sqlite3
import stat

from contract import MIB, Violation, canonical, decoded, frames, require, same, sha


def read_small(path, rule):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_size <= 16*MIB and info.st_nlink == 1, rule)
    with path.open("rb") as f:
        raw = f.read(info.st_size + 1)
    require(len(raw) == info.st_size, rule)
    return raw


def file_key(info):
    return info.st_dev, info.st_ino


def store_targets(schema):
    # Only predeclared database and journal paths can be rewritten in place.
    # The peer publishes whole snapshots by rename, under arbitrary names.
    if schema == "peer-1":
        return ()
    if schema == "rust-portable-1":
        return ("portable-rust/ledger", "portable-rust/ledger-journal")
    raise Violation("unsupported-private-layout")


def exit_record(data):
    try:
        return canonical(decoded(data)) == canonical(dict(leaderExitCode=0, stdoutEnded=True, groupExited=True))
    except Violation:
        return False


def attached_exit(fd, app, raw):
    """The Blood guard attaches its own receipt to the original frames."""
    try:
        data = os.getxattr(f"/proc/self/fd/{fd}", "user.wharfie.guard")
    except OSError:
        return False
    require(len(data) <= 4096, "guard-exit-evidence")
    facts = decoded(data)
    start = 4 + int.from_bytes(raw[:4])
    expected = dict(pid=app.pid, status=0, sent=start, received=len(raw)-start,
                    ended=True, empty=True, group=True, truncated=False, sha256=sha(raw),
                    groupExited=True, stdoutEnded=True)
    require(isinstance(facts, dict), "guard-exit-evidence")
    same({k: facts.get(k) for k in expected}, expected, "guard-exit-evidence")
    return True


def rust_records(path, snapshot, raw, rule):
    """Closed Rust schema 102. Even a new, unexported table fails this cut."""
    waiting = raw is not None
    drained = int(snapshot["authority"]["state"] == "IDLE")
    counts = dict(destination=0, runs=1, authority=1, events=4, pending=int(waiting),
                  deliveries=0, writers=0, cancellations=0, binding=1, projections=1,
                  drain_requests=drained, worker_releases=drained)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        require(db.execute("PRAGMA user_version").fetchone() == (102,), rule)
        tables = {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        require(tables == counts.keys(), rule)
        for table, count in counts.items():
            require(db.execute(f"SELECT count(*) FROM {table}").fetchone() == (count,), rule)
        records = list(db.execute("SELECT event,private,transcript FROM events ORDER BY seq"))
        same([decoded(row[0].encode()) for row in records], snapshot["runs"][0]["events"], rule)
        require([row[2] for row in records] == [b"", b"", b"", raw or b""], rule)
        last = decoded(records[-1][1].encode())
        if waiting:
            same(last, dict(action="Settle", exit=dict(leaderExitCode=0, stdoutEnded=True,
                                                       reporterStopped=True, groupExited=True)), rule)
        else:
            same(last, {"action": "Abandon"}, rule)
        # Look inside all retained columns as well as checking multiplicity.
        # Only the guard transcript, never a committed field, can contain
        # this fixed probe's effect ID or wire request.
        copies = 0
        for table in counts:
            rows = db.execute(f"SELECT * FROM {table}")
            for row in rows:
                for (column, *_), cell in zip(rows.description, row):
                    if isinstance(cell, (str, bytes)):
                        value = cell.encode() if isinstance(cell, str) else cell
                        require(len(value) <= 16*MIB, rule)
                        if not waiting:
                            require(b"effect-1" not in value and b"effect-request" not in value, rule)
                        elif raw in value:
                            require((table, column) == ("events", "transcript") and value == raw, rule)
                            copies += 1
        require(copies == int(waiting), rule)


def check_store(t, snapshot, *, capture=None, guard_files=()):
    """Inspect committed state independently of any guard-owned loose files."""
    waiting = capture is not None
    rule = "release-capture" if waiting else "effect-record"
    root = t.root
    allowed = set()
    if t.build.schema == "peer-1":
        allowed.update(("peer", "start"))
        same(decoded(read_small(root / "peer", rule)), snapshot, rule)
        wire = capture if waiting else read_small(t.witness / "wire", rule)
        start = 4 + int.from_bytes(wire[:4])
        same(decoded(read_small(root / "start", rule)), decoded(wire[4:start]), rule)
        if waiting:
            allowed.add("components")
            terminal, = frames(wire[start:])
            same(decoded(read_small(root / "components", rule)),
                 dict(protocol=[terminal], exit=[dict(leaderExitCode=0, stdoutEnded=True,
                                                      reporterStopped=True, groupExited=True)]), rule)
    elif t.build.schema == "rust-portable-1":
        base = root / "portable-rust"
        allowed.update(("portable-rust", "portable-rust/binding", "portable-rust/attempts",
                        "portable-rust/ledger"))
    else:
        raise Violation("unsupported-private-layout")
    for entry in root.rglob("*"):
        name = entry.relative_to(root).as_posix()
        info = entry.lstat()
        require(not stat.S_ISLNK(info.st_mode), rule)
        if name in allowed:
            if name in ("portable-rust", "portable-rust/attempts"):
                require(stat.S_ISDIR(info.st_mode), rule)
            else:
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, rule)
            allowed.remove(name)
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and file_key(info) in guard_files, rule)
    require(not allowed, rule)
    if t.build.schema == "rust-portable-1":
        rust_records(base / "ledger", snapshot, capture, rule)
