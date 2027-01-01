"""Black-box test driver. Never open a database with a second SQLite implementation."""

import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time


HOST = Path(sys.argv[1]).resolve(strict=True)
SETTINGS = "journal=delete synchronous=2 busy_ms=150\n"
ACTORS = {"a": 11, "b": 22}


def prefix(*updates):
    # Full, ordered (table, key, epoch, owner) rows. No per-field normalization.
    owners = (7, *updates)
    current = f"1 {len(owners)} {owners[-1]}\n"
    history = "".join(f"2 {n} {n} {owner}\n" for n, owner in enumerate(owners, 1))
    return f"1 {current}{history}3 {current}"


def command(folder, mode, expected="", *, missing=False):
    result = subprocess.run(
        [HOST, mode], cwd=folder, env={}, stdin=subprocess.DEVNULL,
        capture_output=True, timeout=5, text=True,
    )
    want = (1, "", "open: 14\n") if missing else (0, expected, "")
    actual = (result.returncode, result.stdout, result.stderr)
    if actual != want:
        raise AssertionError((mode, actual, want))


def line(proc, deadline):
    data = b""
    while len(data) < 128:
        wait = deadline - time.monotonic()
        if wait <= 0 or not select.select([proc.stdout], [], [], wait)[0]:
            raise TimeoutError((proc.args, data))
        chunk = os.read(proc.stdout.fileno(), 128 - len(data))
        if not chunk:
            raise AssertionError((proc.args, data, proc.communicate(timeout=1)))
        data += chunk
        if data.endswith(b"\n"):
            return data[:-1].decode("ascii")
    raise AssertionError(("oversized barrier", data))


def reap(proc, code):
    assert proc.wait(timeout=2) == code, (proc.args, proc.returncode)
    assert proc.communicate(timeout=1) == (b"", b""), proc.args


def race(folder, cut, index):
    db = folder / "probe.db"
    journal = folder / "probe.db-journal"
    original = db.read_bytes()
    children = {}
    try:
        deadline = time.monotonic() + 5
        mode = "delay" if cut == "after" and index == 1 else cut
        for tag, actor in ACTORS.items():
            children[actor] = subprocess.Popen(
                [HOST, f"{mode}-{tag}"], cwd=folder, env={}, bufsize=0,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
        for actor, proc in children.items():
            observed = line(proc, deadline)
            assert observed == f"ready {actor} 1 7", observed

        # No sleeps: both have read the same predecessor and neither owns a lock.
        start = time.monotonic()
        for proc in children.values():
            proc.stdin.write(b"G")
        replies = {actor: line(p, start + 4) for actor, p in children.items()}
        print(f"{cut} {index}: both ready 1:7 -> {replies}", flush=True)
        if mode == "delay":
            # Force a real busy window, without sleeping or choosing a winner.
            holder, = [a for a, msg in replies.items() if msg == f"holding {a}"]
            assert journal.exists() and db.read_bytes() != original
            children[holder].stdin.write(b"G")
            replies[holder] = line(children[holder], start + 4)
        winners = [actor for actor, msg in replies.items() if msg == f"{cut} {actor}"]
        assert len(winners) == 1, replies
        winner, = winners
        loser, = children.keys() - {winner}
        if cut == "before":
            status, identity, ns = replies[loser].split()
            assert (status, identity) == ("busy", str(loser))
            assert 150_000_000 <= int(ns) < 2_000_000_000, ns
            assert 0.15 <= time.monotonic() - start < 3
            # The database actually contains uncommitted changes. Recovery must
            # undo them, rather than merely discarding an in-memory page cache.
            assert journal.stat().st_size > 512
            assert journal.read_bytes()[:8] == bytes.fromhex("d9d505f920a163d7")
        else:
            assert not journal.exists()
            if mode == "delay" or replies[loser].startswith("retry "):
                status, identity, epoch, owner, ns = replies[loser].split()
                assert (status, identity, epoch, owner) == ("retry", str(loser), "1", "7")
                assert 150_000_000 <= int(ns) < 2_000_000_000, ns
                children[loser].stdin.write(b"G")
                replies[loser] = line(children[loser], start + 4)
                print(f"{cut} {index}: retry after commit -> {replies}", flush=True)
            assert replies[loser] == f"stale {loser}"
        assert db.read_bytes() != original
        reap(children[loser], 0)
        held = children[winner]
        assert held.poll() is None
        held.kill()
        reap(held, -signal.SIGKILL)
        assert journal.exists() == (cut == "before")
        return winner
    finally:
        for proc in children.values():
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=2)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                stream.close()


def trial(folder, cut, index):
    command(folder, "read", missing=True)
    assert not list(folder.iterdir())
    command(folder, "init", SETTINGS)
    command(folder, "read", prefix())
    winner = race(folder, cut, index)
    updates = (winner,) if cut == "after" else ()
    expected = prefix(*updates)
    # A fresh writable connection is required to recover a hot journal.
    command(folder, "recover", expected)
    assert not (folder / "probe.db-journal").exists()
    db = folder / "probe.db"
    recovered = db.read_bytes()
    refused = (f"refused epoch {len(updates)} {winner if updates else 7} changes=0\n"
               f"refused owner {len(updates) + 1} 99 changes=0\n")
    command(folder, "stale", refused + prefix(*updates, 99) + "rolled back\n")
    command(folder, "read", expected)
    assert db.read_bytes() == recovered
    assert list(folder.iterdir()) == [db]
    if index == 1:
        command(folder, "backup")
        assert db.read_bytes() == recovered
        assert (folder / "backup.db").stat().st_size > 0
        assert not (folder / "restored.db").exists()
        db.unlink()
        assert list(folder.iterdir()) == [folder / "backup.db"]
        command(folder, "restore")
        (folder / "backup.db").unlink()
        command(folder, "restored", expected)
        assert not db.exists()
    print(f"{cut} {index}: killed={winner} signal=9 stale=refused {refused.splitlines()} "
          f"advance=rolled-back rows={expected.splitlines()}", flush=True)


if not __debug__:
    raise RuntimeError("Assertions are required")
for phase in ("before", "after"):
    for number in range(1, 11):
        with tempfile.TemporaryDirectory() as root:
            trial(Path(root), phase, number)
print("20/20 two-writer SIGKILL trials; both prefixes backed up and restored")
