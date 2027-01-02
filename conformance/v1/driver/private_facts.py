"""Physical checks at quiet WAITING and ABANDONED cuts.

The public observation does not enumerate private records. Read the selected
layout separately; never discover permitted record families from a candidate.
"""
import errno
import hashlib
import os
import re
import sqlite3
import stat
from typing import NamedTuple

import blood_facts
import rust_facts
from contract import MIB, VERIFICATION, Violation, canonical, decoded, frames, require, same, sha
from publication import BLOOD, PEER, RUST, Publication
from trial import contents


INVALID = (OSError, sqlite3.Error, Violation, ValueError, TypeError, KeyError, IndexError, AttributeError)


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
    if schema == PEER:
        return ()
    if schema == RUST:
        return (rust_facts.DATABASE, rust_facts.DATABASE + "-journal")
    if schema == BLOOD:
        return (blood_facts.DATABASE, blood_facts.DATABASE + "-journal")
    raise Violation("unsupported-private-layout")


class Confirmation(NamedTuple):
    """What one Rust worker could learn of its guard's exit after withhold-exit.

    The process observer builds this from syscall results, never from
    anything that the engine reports. Sample a live worker only after its
    ABANDONED transaction. It reaps the guard before reading the seal, so
    an unread seal at the reap says nothing.
    """
    sent: bytes  # accepted from the guard's writes to the worker's socket
    received: bytes  # returned by the worker's reads of that socket or the receipt
    live: bool  # the worker outlived the guard


def exit_record(data, *, withheld=False, raw=None, confirmation=None):
    """Check a separate receipt and, in the withheld trials, settlement's input.

    groupExited always records the physical exit, so withholding never
    changes it. A guard that settles from this receipt must deny the
    confirmation in it, as Blood does in its attached facts. Rust settles
    from a seal on the guard's socket and writes the same receipt either
    way. Its three facts need the observed channel too. Without that, the
    abandonment alone cannot show what the worker knew.
    """
    physical = dict(leaderExitCode=0, stdoutEnded=True, groupExited=True)
    try:
        facts = canonical(decoded(data))
    except Violation:
        return False
    if not withheld:
        return facts == canonical(physical)
    if confirmation is not None and confirmation.received:
        return False
    if facts == canonical(dict(physical, group=False, eligible=False)):
        return True
    if facts != canonical(physical) or not raw or confirmation is None:
        return False
    # A live worker must have left the whole genuine seal unread. This also
    # shows that the observer followed the channel to its end. A dead one
    # closed its side before the guard could send anything.
    seal = hashlib.sha256(raw + canonical(physical)).digest()
    return confirmation.sent == (seal if confirmation.live else b"")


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
    elif t.build.schema == RUST:
        if not hasattr(t, "rust_store"):
            t.rust_store = Publication(t)
        t.rust_store.measure(ready=True, snapshot=t.history.anchor)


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


def rust_members(store, files, snapshot, wire, waiting, idle, rule):
    """Keep the original READY decision and physical members through drain."""
    store.same_root()
    store.check_members(files, ready=True)
    require(files[rust_facts.MARKER] == store.admitted[rust_facts.MARKER]
            and (not idle or store.rust_seal is not None), rule)
    image = store.read(files, rust_facts.DATABASE, ready=True)
    marker = store.read(files, rust_facts.MARKER, ready=True)
    proof = rust_facts.observe(store.t, image, marker, "WAITING" if waiting else "ABANDONED", rule,
                               wire=wire, idle=idle)
    same(proof.snapshot, snapshot, rule)
    seal = proof.head, proof.worker
    require(proof.admission == store.rust_admission and store.rust_seal in (None, seal), rule)
    store.rust_seal = seal


def spool(t, files, guard_files, wire, idle, rule):
    """Account for every guard fd, including files moved outside the root.

    Loose evidence has no reader left once the worker has drained. Until
    then only the guard's original inodes may stay linked, by exact name.
    """
    prefix = "positive"
    if t.build.schema == RUST:
        start = next(frames(wire))
        attempt = t.ids.attempt(0)
        token = start["fencingToken"]
        require(re.fullmatch(f"2:{re.escape(attempt)}:[0-9a-f]{{32}}", token), rule)
        prefix = rust_facts.ATTEMPTS + "/" + token[2:].replace(":", "-")
    seen = set()
    for key, fd in guard_files.items():
        info = os.fstat(fd)
        require(file_key(info) == key and info.st_mode == stat.S_IFREG | 0o600
                and info.st_uid == os.geteuid() and info.st_nlink <= int(not idle), rule)
        data = os.pread(fd, max(len(wire), 4096)+1, 0)
        role = "frames" if data == wire else "exit"
        require(role not in seen and (role == "frames" or len(data) <= 4096 and exit_record(data)), rule)
        seen.add(role)
        name = prefix + "." + role
        if info.st_nlink:
            require(files.pop(name, None) == (info.st_mode, sha(data))
                    and os.path.samestat(info, (t.root / name).lstat()), rule)
        elif name in files:
            raise FileNotFoundError(name)  # unlinked since the listing, or a copy
    require("frames" in seen, rule)


def peer_store(t, files, snapshot, wire, waiting, rule):
    expected = {"peer", "start"} | ({"components"} if waiting else set())
    require(files.keys() == expected, rule)

    def read(name):
        data = read_small(t.root / name, rule)
        require(files[name] == (stat.S_IFREG | 0o600, sha(data)), rule)
        return decoded(data)

    same(read("peer"), snapshot, rule)
    start = 4 + int.from_bytes(wire[:4])
    same(read("start"), decoded(wire[4:start]), rule)
    if waiting:
        terminal, = frames(wire[start:])
        same(read("components"), dict(protocol=[terminal], exit=[dict(leaderExitCode=0, stdoutEnded=True,
             reporterStopped=True, groupExited=True)]), rule)


def check_store(t, snapshot, *, capture=None, guard_files=()):
    """Inspect committed state independently of any guard-owned loose files."""
    waiting = capture is not None
    rule = "release-capture" if waiting else "effect-record"
    require(t.build.schema in (PEER, RUST, BLOOD), "unsupported-private-layout")
    try:
        if t.build.schema == BLOOD:
            return blood_store(t, snapshot, capture, guard_files, rule)
        idle = snapshot["authority"]["state"] == "IDLE"
        wire = read_small(t.witness / "wire", rule)
        require(0 < len(wire) <= VERIFICATION["maxTranscriptBytes"] and (not waiting or wire == capture)
                and bool(guard_files) == (not waiting), rule)
        # At most two guard files can disappear during ACTIVE cleanup.
        for _ in range(3):
            try:
                files = contents(t.root)
                if not waiting:
                    spool(t, files, guard_files, wire, idle, rule)
                break
            except FileNotFoundError:
                require(not waiting and not idle, rule)
        else:
            raise Violation(rule)
        if t.build.schema == RUST:
            rust_members(t.rust_store, files, snapshot, wire, waiting, idle, rule)
        else:
            peer_store(t, files, snapshot, wire, waiting, rule)
    except INVALID:
        raise Violation(rule) from None
