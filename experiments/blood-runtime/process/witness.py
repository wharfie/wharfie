"""Linux-only fault driver. Observe the owner, the orphaned guard and real PIDs."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def wait_for(observe, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = observe()
        if value:
            return value
        time.sleep(.005)
    raise TimeoutError(observe)


def reaped(pid):
    found, status = os.waitpid(pid, os.WNOHANG)
    if not found:
        return False
    assert status == 0, (pid, status)
    return True


def kill_owner(owner):
    owner.kill()
    assert owner.wait(timeout=2) == -9
    # Read EOF while the guard is still alive: it has no settlement descriptor.
    os.set_blocking(owner.stdout.fileno(), False)
    assert owner.stdout.read() == b""


def quiescent(root, *pids):
    for pid in pids:
        assert not Path(f"/proc/{pid}").exists(), pid  # zombies count too
    assert not (root / "scratch").exists() and not (root / "escaped").exists()
    try:
        leftover = os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        return
    raise AssertionError(("adopted descendant", leftover))


def decode(data):
    while data:
        assert len(data) >= 4
        size = int.from_bytes(data[:4], "big")
        assert 0 < size <= 1048576 and len(data) >= size + 4
        yield json.loads(data[4:size + 4])
        data = data[size + 4:]


def cancel(root):
    for _ in range(2):
        subprocess.run([executable, "cancel"], cwd=root, check=True, timeout=2)


def wait_data(path):
    return wait_for(lambda: path.exists() and path.read_text())


helpers = {"leftover", "unknown", "stuck", "watchdog", "ignore"}
orphans = {"released", "partial", "unacknowledged", "finish", "cancel", "stuck", "ignore"}
short = {"stuck", "cancel", "deadline"}


def cut(root, case, owner, deadline):
    if case == "released":
        wait_data(root / "released")
        kill_owner(owner)
        wait_data(root / "isolated")
    elif case == "partial":
        wait_data(root / "prefix")
        wait_data(root / "pressure")
        assert not (root / "entry").exists()
    elif case == "unacknowledged":
        wait_data(root / "prefix")
        wait_data(root / "hold-point")
    else:
        assert int(wait_data(root / "entry")) == deadline
        wait_data(root / "ack")
    child = int((root / "init").read_text())
    assert os.getpgid(child) == child
    helper = None
    if case in helpers:
        helper, group = map(int, wait_data(root / "helper").split())
        assert os.getpgid(helper) == group == child
        assert owner.poll() is None
    if case in orphans:
        if case == "stuck":
            # Re-starting the full timeout at death must be observably too late.
            wait_for(lambda: time.time_ns() // 1_000_000 >= deadline - 1000)
        if case != "released":
            kill_owner(owner)
        assert int(wait_data(root / "lost")) < deadline
    if case == "finish":
        (root / "finish").touch()
    if case == "partial":
        (root / "read-rest").touch()
    (root / "proceed").touch()
    if case in ("cancel", "crossed", "ignore"):
        cancel(root)
    if case in ("stuck", "deadline"):
        assert int(wait_data(root / "interruption")) >= deadline
        cancel(root)  # too late; cannot displace the original expiry
        (root / "reply").touch()
    return child, helper


def check_wire(root, case, facts, start):
    received = (root / "received").read_bytes()
    assert (root / "isolated").exists()
    if case != "released":
        offset, partial_write = (root / "pressure").read_text().split()
        assert partial_write == "true" and 1 < int(offset) < len(start)
    assert (root / "entry").exists() == (case not in {"released", "partial"})
    if case == "released":
        assert not received
    elif case == "partial":
        assert 16 <= len(received) < len(start) and start.startswith(received)
    else:
        assert received == start
    assert (root / "ack").exists() == (case not in {"released", "partial", "unacknowledged"})
    assert (root / "relayed").exists() == (case in {"cancel", "crossed", "ignore"})
    if case in {"cancel", "crossed", "ignore"}:
        assert (root / "relayed").read_bytes() == (root / "request").read_bytes()
        if case != "ignore":
            assert (root / "delivered").read_bytes() == (root / "request").read_bytes()
    output = (root / "stdout.bin").read_bytes()
    assert len(output) == int(facts["bytes"])
    if case == "file":
        assert output == (root / "stdout.file").read_bytes()
    if case in ("stuck", "ignore", "watchdog", "released", "partial"):
        assert output == b""
    elif case == "truncated":
        assert output == b"\0\0\0\x08{"
    elif case == "oversize":
        assert output == (1048577).to_bytes(4, "big")
    else:
        if case == "trailing":
            assert output[-1:] == b"!" and facts["invalid"] == "true"
            output = output[:-1]
        log, terminal = decode(output)
        assert int(facts["reads"]) > 16
        assert log["sequence"] == 1 and log["message"] == "x" * 65536 + "✓"
        assert terminal["sequence"] == 2 and terminal["attemptId"] == "attempt-1"
        assert terminal["type"] == {"cancel": "cancelled", "deadline": "deadline-exceeded"}.get(case, "completed")
    return len(received)


def check_evidence(root, case, child, helper, deadline, released):
    facts = dict(pair.split("=") for pair in (root / "evidence").read_text().split())
    assert int(facts["pid"]) == child and int(facts["deadline"]) == deadline
    assert facts["empty"] == "true" and int(facts["reaped"]) == 1 + bool(helper)
    assert int(facts["helperStatus"]) == (9 if helper else -1)
    assert (facts["lost"] == "true") == (case in orphans)
    assert int(facts["status"]) == {
        "watchdog": 9, "stuck": 9, "ignore": 9, "oversize": 15, "nonzero": 17 << 8,
        "crossed": 15, "trailing": 15,
    }.get(case, 0), facts
    at, term, kill = (int(facts[key]) for key in ("at", "term", "kill"))
    if case in {"cancel", "crossed", "ignore"}:
        assert facts["interruption"].endswith("Cancel") and 0 < at < deadline
    elif case in {"deadline", "stuck"}:
        assert facts["interruption"].endswith("Expired") and deadline <= at < deadline + 750
    else:
        assert at == 0
    if case in {"stuck", "ignore"}:
        assert 5000 <= term - (deadline if case == "stuck" else at) <= 5750
    elif case == "watchdog":
        assert 30000 <= term - released <= 32000 and kill < deadline
    elif case in ("oversize", "crossed", "trailing"):
        assert 0 < term < deadline
    else:
        assert term == 0
    if term:
        assert 90 <= kill - term < 1000
    assert 0 <= time.time_ns() // 1_000_000 - kill < 3000
    if case == "cancel":
        assert kill > deadline and facts["valid"] == "true"
    if case in {"finish", "unacknowledged"}:
        assert facts["terminal"] == "true" and int((root / "lost").read_text()) <= kill
    if case not in orphans:
        proof = (root / "observed").read_text()
        assert proof == {
            "pipe": "VX", "file": "VX", "leftover": "VX", "deadline": "VX",
            "unknown": "V",
        }.get(case, "X"), (case, proof, facts)
    return facts


def trial(root, case):
    shutil.copyfile(Path(__file__).with_name("activity.py"), root / "activity.py")
    (root / "case").write_text(case)
    flags = {"unknown": "withhold-exit", "unacknowledged": "hold-ack", "released": "hold-start",
             "watchdog": "watchdog", "file": "file"}
    if case in flags:
        (root / flags[case]).touch()
    if case in short:
        (root / "short").touch()
    with (root / "operator-only").open("xb") as sentinel:
        owner = subprocess.Popen([executable], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 cwd=root, pass_fds=(sentinel.fileno(),),
                                 env={"OPERATOR_CANARY": "must-not-cross"})
    guard = int(wait_data(root / "ready"))
    trace = dict(case=case, owner=owner.pid, guard=guard, initializations=0)
    assert os.getsid(guard) == guard and os.getsid(owner.pid) != guard
    assert (root / "scratch").stat().st_mode & 0o777 == 0o700
    assert not (root / "started").exists() and not (root / "init").exists()
    if case != "unstarted":
        (root / "admit").touch()
        deadline = int(wait_data(root / "synced"))
        frame = (root / "started").read_bytes()
        (start,) = decode(frame)
        assert start["deadlineUnixMs"] == deadline and not (root / "init").exists()
        trace.update(deadline=deadline, startBytes=len(frame))
    if case in ("unstarted", "started"):
        kill_owner(owner)
        wait_for(lambda: reaped(guard))
        quiescent(root, owner.pid, guard)
        assert not (root / "init").exists() and not (root / "entry").exists()
        assert (root / "started").exists() == (case == "started")
        return trace
    released = time.time_ns() // 1_000_000
    (root / "release").touch()
    child, helper = cut(root, case, owner, deadline)
    if case in orphans:
        wait_for(lambda: reaped(guard))
        decision = "absent"
    else:
        assert owner.wait(timeout=38 if case == "watchdog" else 15) == 0
        decision = owner.stdout.read().decode()
        expected = "ELIGIBLE" if case in {"pipe", "file", "leftover", "deadline"} else "BLOCKED"
        assert decision == expected, (case, decision, (root / "evidence").read_text())
    assert (root / "init").read_text().splitlines() == [str(child)]
    quiescent(root, owner.pid, guard, child, *([helper] if helper else []))
    try:
        os.killpg(child, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(("surviving process group", child))
    facts = check_evidence(root, case, child, helper, deadline, released)
    received = check_wire(root, case, facts, frame)
    trace.update(initializations=1, entries=int((root / "entry").exists()), received=received,
                 helper=helper, observed=facts, decision=decision, groupGone=True,
                 releasedAt=released, ownerLostAt=int(wait_data(root / "lost")) if case in orphans else None,
                 proof=(root / "observed").read_text() if case not in orphans else None,
                 cancelRelayed=(root / "relayed").exists(), backpressure=(root / "pressure").exists())
    return trace


if __name__ == "__main__":
    executable = Path(sys.argv[1]).resolve(strict=True)
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # adopt orphaned guards
    print(json.dumps(dict(source=os.environ["HEAD_SHA"],
                          binary=hashlib.sha256(executable.read_bytes()).hexdigest())))
    for scenario in ("unstarted", "started", "pipe", "file", "released", "partial", "unacknowledged",
                     "finish", "cancel", "crossed", "deadline", "leftover", "unknown",
                     "oversize", "truncated", "trailing", "nonzero", "stuck", "ignore", "watchdog"):
        with tempfile.TemporaryDirectory() as tmp:
            try:
                print(json.dumps(trial(Path(tmp), scenario)))
            except Exception:
                print(json.dumps(dict(failed=scenario, files=sorted(os.listdir(tmp)))))
                raise
