"""Physical checks at quiet WAITING and ABANDONED cuts.

The public observation does not enumerate private records. Read the selected
layout separately; never discover permitted record families from a candidate.
"""
from contextlib import closing
import errno
import os
import re
import sqlite3
import stat

import blood_facts
from contract import MIB, VERIFICATION, Violation, canonical, decoded, frames, require, same, sha
from publication import BLOOD, RUST_VERSION, Publication, rust_admission
from trial import contents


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
    if schema == BLOOD:
        return (blood_facts.DATABASE, blood_facts.DATABASE + "-journal")
    raise Violation("unsupported-private-layout")


def exit_record(data):
    try:
        return canonical(decoded(data)) == canonical(dict(leaderExitCode=0, stdoutEnded=True, groupExited=True))
    except Violation:
        return False


def attached_exit(fd, app, raw, *, rejected=False, withheld=False):
    """The Blood guard attaches its own receipt to the original frames."""
    rule = "guard-exit-evidence"
    path = f"/proc/self/fd/{fd}"
    try:
        data = os.getxattr(path, "user.wharfie.guard")
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.ENOTSUP):
            return False  # A separate guard-written receipt can still qualify.
        raise Violation(rule) from None
    info = os.fstat(fd)
    require(info.st_mode == stat.S_IFREG | 0o600 and info.st_uid == os.geteuid()
            and info.st_nlink <= 1 and info.st_size == len(raw) <= VERIFICATION["maxTranscriptBytes"]
            and 0 < len(data) <= 2048, rule)
    with open(path, "rb") as stream:
        require(stream.read(len(raw)+1) == raw, rule)
    try:
        facts = decoded(data)
    except Violation:
        raise Violation(rule) from None
    start = 4 + int.from_bytes(raw[:4])
    require(4 < start <= MIB+4 and start < len(raw) and type(facts) is dict, rule)
    # Only the clean owner-loss and one-write request trials use this
    # adapter. The witness reaps its own helper in the withheld trial.
    expected = dict(pid=app.pid, status=0, sent=start, received=len(raw)-start,
                    empty=True, truncated=False, sha256=sha(raw),
                    groupExited=True, stdoutEnded=True, adopted=0, killed=0,
                    signalled=0, cleaned=True, sweep=False, direct="0", directResult=0)
    times = ("released", "grantUpper", "exit", "eof", "rejected", "detected",
             "terminalFrom", "terminalSeen", "term", "kill", "groupAt", "shutdownBy")
    flags = ("group", "ended", "eligible", "forced")
    results = ("termResult", "killResult")
    require(facts.keys() == expected.keys() | set(times + flags + results), rule)
    same({k: facts[k] for k in expected}, expected, rule)
    require(all(type(facts[k]) is bool for k in flags)
            and all(type(facts[k]) is int for k in results), rule)
    # Nanoseconds can exceed JSON's safe integer range. Zero denotes
    # unobserved; a true physical flag needs its observation too.
    for key in times:
        value = facts[key]
        require(type(value) is str and re.fullmatch("0|[1-9][0-9]{0,18}", value)
                and int(value) < 1 << 63, rule)
    release = int(facts["released"])
    upper, end = int(facts["grantUpper"]), int(facts["shutdownBy"])
    require(0 < release <= upper < release + 500_000_000
            and upper <= int(facts["exit"]) <= int(facts["groupAt"]) < end
            and upper <= int(facts["eof"]) < end, rule)
    # In the effect trials parsing stops at the first rejected request.
    # The second frame remains part of the physical record only.
    if rejected:
        require(upper <= int(facts["rejected"]) <= int(facts["detected"]) < end
                and facts["terminalFrom"] == facts["terminalSeen"] == "0", rule)
    else:
        require(facts["rejected"] == facts["detected"] == "0"
                and upper <= int(facts["terminalFrom"]) <= int(facts["terminalSeen"]) < end, rule)
    # group and ended are confirmations for settlement. Withholding group
    # confirmation leaves the physical groupExited observation intact.
    require(facts["group"] == (not withheld) and facts["ended"]
            and facts["eligible"] == (not withheld and not rejected)
            and (rejected or not facts["forced"]), rule)
    return True


def pin_store(t):
    """At offline READY, before the first worker in a private evidence trial."""
    if t.build.schema == BLOOD:
        if not hasattr(t, "blood_store"):
            t.blood_store = Publication(t)
        t.blood_store.measure(ready=True, snapshot=t.history.anchor)


def blood_members(store, waiting, idle, wire, guard_files, rule):
    t = store.t
    app, = t.observer.apps
    attempt = app.scratch.parent.name
    require(re.fullmatch("[0-9a-f]{32}", attempt)
            and app.scratch == t.root.resolve(strict=True) / "guard" / attempt / "scratch", rule)
    directory = "guard/" + attempt
    # A guard file is never an additional store role. Its source must be
    # a descriptor retained at the actual guard write, even after unlink.
    require(bool(guard_files) == (not waiting), rule)
    evidence = {}
    for key, fd in (guard_files or {}).items():
        info = os.fstat(fd)
        require(file_key(info) == key and info.st_mode == stat.S_IFREG | 0o600
                and info.st_uid == os.geteuid() and info.st_nlink <= 1, rule)
        data = os.pread(fd, max(len(wire), 4096)+1, 0)
        role = "frames" if data == wire else "exit"
        require(role not in evidence and (role == "frames" or len(data) <= 4096 and exit_record(data)), rule)
        evidence[role] = fd, sha(data)
    if evidence:
        require("frames" in evidence, rule)
        attached = attached_exit(evidence["frames"][0], app, wire, rejected=True)
        require(attached != ("exit" in evidence), rule)

    store.same_root()
    files = contents(t.root)
    database = blood_facts.DATABASE
    require({database, "guard"} <= files.keys(), rule)
    linked = set()
    for name, (mode, digest) in files.items():
        if name in ("guard", directory):
            # After unlink the owner can die before the final rmdir.
            require((name == "guard" or not idle) and mode == stat.S_IFDIR | 0o700, rule)
        else:
            require(mode == stat.S_IFREG | 0o600, rule)
        info = store.pin(name, ready=True)
        require(info.st_mode == mode, rule)
        if stat.S_ISREG(mode):
            require(info.st_nlink == 1, rule)
            if name != database:
                # The separate receipt role is established by guard writes
                # and content. A filename alone cannot stand in for either.
                role = "frames" if name == directory + "/frames" else "exit"
                require(not idle and name.rpartition("/")[0] in ("", directory)
                        and not name.startswith(database + "-") and name != directory + "/scratch"
                        and role in evidence and role not in linked, rule)
                fd, expected = evidence[role]
                require(os.path.samestat(info, os.fstat(fd)) and digest == expected, rule)
                linked.add(role)
    require(all(role in linked or not os.fstat(fd).st_nlink for role, (fd, _) in evidence.items()), rule)
    return store.read(files, database, ready=True)


def blood_store(t, snapshot, capture, guard_files, rule):
    waiting = capture is not None
    idle = snapshot["authority"]["state"] == "IDLE"
    wire = read_small(t.witness / "wire", rule)
    require(0 < len(wire) <= VERIFICATION["maxTranscriptBytes"] and (not waiting or wire == capture), rule)
    require(hasattr(t, "blood_store"), rule)
    store = t.blood_store
    require(not idle or store.blood_seal is not None, rule)
    # At ACTIVE abandonment cleanup can still be unlinking frames and
    # removing its parent. Re-enumerate on disappearance only, never skip
    # the check of a replacement or tolerate a missing durable member.
    for _ in range(3):
        try:
            image = blood_members(store, waiting, idle, wire, guard_files, rule)
            break
        except FileNotFoundError:
            require(not waiting and not idle, rule)
    else:
        raise Violation(rule)
    anchor, seal = blood_facts.execution(t, image, snapshot, wire, waiting, rule)
    require(store.blood_admission == anchor and store.blood_seal in (None, seal), rule)
    store.blood_seal = seal


def rust_records(path, snapshot, raw, rule):
    """Closed Rust schema 103. Even a new, unexported table fails this cut."""
    waiting = raw is not None
    drained = int(snapshot["authority"]["state"] == "IDLE")
    counts = dict(destination=0, runs=1, authority=1, events=4, pending=int(waiting),
                  deliveries=0, writers=0, cancellations=0, binding=1, projections=1,
                  drain_requests=drained, worker_releases=drained)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        require(db.execute("PRAGMA user_version").fetchone() == (RUST_VERSION,), rule)
        tables = {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        require(tables == counts.keys(), rule)
        for table, count in counts.items():
            require(db.execute(f"SELECT count(*) FROM {table}").fetchone() == (count,), rule)
        records = list(db.execute("SELECT event,private,transcript FROM events ORDER BY seq"))
        same([decoded(row[0].encode()) for row in records], snapshot["runs"][0]["events"], rule)
        digest = rust_admission(records[0][1], snapshot["store"], rule)
        same(digest, snapshot["runs"][0]["receipt"]["admissionSessionDigest"], rule)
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
    elif t.build.schema == BLOOD:
        try:
            return blood_store(t, snapshot, capture, guard_files, rule)
        except (OSError, sqlite3.Error, Violation, ValueError, TypeError, KeyError, IndexError, AttributeError):
            raise Violation(rule) from None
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
