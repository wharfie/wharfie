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


def quiescent(root, *pids, retained=False):
    for pid in pids:
        assert not Path(f"/proc/{pid}").exists(), pid  # zombies count too
    assert (root / "scratch").exists() == retained and not (root / "escaped").exists()
    try:
        leftover = os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        return
    raise AssertionError(("adopted descendant", leftover))


def isolated(owner, guard):
    def targets(pid):
        return {int(p.name): os.readlink(p) for p in Path(f"/proc/{pid}/fd").iterdir()}

    # Wait out a transient open of the ready file. Apart from stdio there
    # must be exactly three private channels and the guard's second stdin end.
    try:
        parent, child = targets(owner.pid), targets(guard)
    except FileNotFoundError:
        return False
    if len(parent) != 6 or len(child) != 7:
        return False
    assert parent.pop(1) == os.readlink(f"/proc/self/fd/{owner.stdout.fileno()}")
    assert parent.pop(0) == parent.pop(2) == "/dev/null"
    assert child.pop(0) == child.pop(1) == child.pop(2) == "/dev/null"
    assert all(fd.startswith("pipe:[") for fd in parent.values())
    assert len(set(parent.values())) == 3 and set(parent.values()) == set(child.values())
    return True


def decode(data):
    while data:
        assert len(data) >= 4
        size = int.from_bytes(data[:4], "big")
        assert 0 < size <= 1048576 and len(data) >= size + 4
        yield json.loads(data[4:size + 4])
        data = data[size + 4:]


def cancel(root, count=2):
    for _ in range(count):
        subprocess.run([executable, "cancel"], cwd=root, env={}, check=True, timeout=2)


def interrupt_publisher(root):
    publisher = subprocess.Popen([executable, "cancel"], cwd=root, env={})
    wait_data(root / "published")
    publisher.kill()
    assert publisher.wait(timeout=2) == -9
    assert not (root / "authorized").exists() and not (root / "relayed").exists()
    request = root / "request"
    original = request.stat().st_ino, request.read_bytes()
    (root / "hold-publication").unlink()
    cancel(root)
    assert (request.stat().st_ino, request.read_bytes()) == original


def wait_data(path):
    return wait_for(lambda: path.exists() and path.read_text())


helpers = {"leftover", "unknown", "unknown-group", "stuck", "watchdog", "ignore", "cap"}
orphans = {"released", "partial", "unacknowledged", "finish", "between", "cancel",
           "full-cancel", "after-cancel", "stuck", "ignore"}
short = {"stuck", "cancel", "deadline", "late", "expired-release", "expired-write"}
no_entry = {"released", "partial", "expired-write"}
cancelled = {"cancel", "full-cancel", "after-cancel", "publication"}
relayed = cancelled | {"crossed", "ignore", "cap"}
expired = {"stuck", "deadline", "late", "expired-write"}
eligible = {"pipe", "file", "leftover", "deadline", "publication"}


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
    elif case == "expired-write":
        wait_data(root / "released")
        wait_data(root / "isolated")
        assert int(wait_data(root / "interruption")) >= deadline
        (root / "resume").touch()
    elif case == "full-cancel":
        assert wait_data(root / "full") == "4096"
        cancel(root)
        assert wait_data(root / "deferred") == "-11"
        assert (root / "authorized").exists()
        assert not (root / "relayed").exists() and not (root / "entry").exists()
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
    if case in {"between", "after-cancel"}:
        (root / "proceed").touch()
        wait_data(root / "first-response")
        if case == "after-cancel":
            cancel(root, 1)
            wait_data(root / "delivered-at")
            accepted = int(wait_data(root / "interruption"))
            wait_for(lambda: time.time_ns() // 1_000_000 >= accepted + 1200)
        assert not (root / "terminal").exists()
    if case in orphans:
        if case == "stuck":
            # Re-starting the full timeout at death must be observably too late.
            wait_for(lambda: time.time_ns() // 1_000_000 >= deadline - 1000)
        if case != "released":
            kill_owner(owner)
        assert int(wait_data(root / "lost")) < deadline
    if case in {"after-cancel", "unacknowledged", "full-cancel"}:
        cancel(root)
    if case in {"finish", "between", "after-cancel"}:
        (root / "finish").touch()
    if case == "full-cancel":
        assert not (root / "relayed").exists()
        (root / "drain").write_text(str(time.time_ns() // 1_000_000))
        assert int(wait_data(root / "entry")) == deadline
    if case == "partial":
        (root / "read-rest").touch()
    (root / "proceed").touch()
    if case in ("cancel", "crossed", "ignore", "cap"):
        cancel(root)
    if case == "publication":
        interrupt_publisher(root)
    if case == "late":
        assert int(wait_data(root / "checking")) < deadline
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        cancel(root)
        assert (root / "authorized").exists() and not (root / "interruption").exists()
        (root / "resume-check").touch()
        assert int(wait_data(root / "interruption")) >= deadline
        (root / "reply").touch()
    if case in ("stuck", "deadline"):
        assert int(wait_data(root / "interruption")) >= deadline
        cancel(root)  # too late; cannot displace the original expiry
        (root / "reply").touch()
    return child, helper


def check_wire(root, case, facts, start):
    received = (root / "received").read_bytes()
    assert (root / "isolated").exists()
    if case not in {"released", "expired-write"}:
        offset, partial_write = (root / "pressure").read_text().split()
        assert partial_write == "true" and 1 < int(offset) < len(start)
    assert (root / "entry").exists() == (case not in no_entry)
    if case in {"released", "expired-write"}:
        assert not received
    elif case == "partial":
        assert 16 <= len(received) < len(start) and start.startswith(received)
    else:
        assert received == start
    assert (root / "ack").exists() == (facts["ack"] == "true") == (case not in no_entry | {"unacknowledged"})
    assert (root / "relayed").exists() == (case in relayed)
    assert facts["delivery"] == ("Delivery.Sent" if case in relayed else "Delivery.None")
    if case in relayed:
        assert (root / "relayed").read_bytes() == (root / "request").read_bytes()
        if case not in {"ignore", "cap"}:
            assert (root / "delivered").read_bytes() == (root / "request").read_bytes()
    output = (root / "stdout.bin").read_bytes()
    assert len(output) == int(facts["bytes"])
    if case == "file":
        assert output == (root / "stdout.file").read_bytes()
    if case in no_entry | {"stuck", "ignore", "watchdog", "cap"}:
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
        expected = "cancelled" if case in cancelled else "completed"
        assert terminal["type"] == ("deadline-exceeded" if case == "deadline" else expected)
    return len(received)


def check_evidence(root, case, child, helper, deadline, released):
    facts = dict(pair.split("=") for pair in (root / "evidence").read_text().split())
    assert int(facts["pid"]) == child and int(facts["deadline"]) == deadline
    assert (facts["empty"] == "true") == (case != "unknown-group")
    assert int(facts["reaped"]) == 1 + bool(helper)
    assert int(facts["helperStatus"]) == (9 if helper else -1)
    assert (facts["lost"] == "true") == (case in orphans)
    assert int(facts["status"]) == {
        "watchdog": 9, "stuck": 9, "ignore": 9, "oversize": 15, "nonzero": 17 << 8,
        "crossed": 15, "trailing": 15, "late": 15, "cap": 9,
        "after-cancel": 15, "terminal-hang": 15,
    }.get(case, 0), facts
    at, term, kill = (int(facts[key]) for key in ("at", "term", "kill"))
    if case in relayed:
        assert facts["interruption"].endswith("Cancel") and 0 < at < deadline
    elif case in expired:
        assert facts["interruption"].endswith("Expired") and deadline <= at < deadline + 750
    else:
        assert at == 0
    if case in {"stuck", "ignore", "after-cancel"}:
        assert 5000 <= term - (deadline if case == "stuck" else at) <= 5750
    elif case == "cap":
        assert 2000 <= term - released <= 3000 and term < at + 5000
    elif case == "terminal-hang":
        assert 5000 <= term - int(facts["terminalAt"]) <= 5750
    elif case == "watchdog":
        assert 30000 <= term - released <= 32000 and kill < deadline
    elif case in {"crossed", "late"}:
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
        assert 0 <= term - at < 1500
    elif case in ("oversize", "trailing"):
        assert 0 < term < deadline
    else:
        assert term == 0
    if term:
        assert 90 <= kill - term < 1000
    assert 0 <= time.time_ns() // 1_000_000 - kill < 3000
    valid = eligible | {"unknown", "finish", "between", "cancel", "full-cancel"}
    assert (facts["valid"] == "true") == (case in valid)
    if case == "cancel":
        assert kill > deadline
    if case == "full-cancel":
        assert int(facts["deferred"]) > 0
        drain = int((root / "drain").read_text())
        assert at <= int((root / "lost").read_text()) <= drain <= int((root / "delivered-at").read_text())
    if case in {"between", "after-cancel"}:
        lost = int((root / "lost").read_text())
        assert int((root / "first-response").read_text()) <= lost <= int(facts["terminalAt"])
        if case == "after-cancel":
            assert at <= int((root / "delivered-at").read_text()) <= lost
            assert at + 1200 <= lost < at + 5000
    if case in {"terminal-hang", "after-cancel", "unknown-group", "unacknowledged"}:
        assert facts["terminal"] == "true" and facts["valid"] == "false"
    if case in {"finish", "between", "unacknowledged"}:
        assert facts["terminal"] == "true" and int((root / "lost").read_text()) <= kill
    if case not in orphans:
        proof = (root / "observed").read_text()
        expected = "VX" if case in eligible else "X"
        assert proof == {"unknown": "V", "unknown-group": ""}.get(case, expected), (case, proof, facts)
    return facts


def trial(root, case):
    shutil.copyfile(Path(__file__).with_name("activity.py"), root / "activity.py")
    (root / "case").write_text(case)
    flags = {"unknown": "withhold-exit", "unknown-group": "inconclusive",
             "unacknowledged": "hold-ack", "released": "hold-start",
             "expired-write": "hold-start", "expired-release": "hold-start",
             "publication": "hold-publication", "late": "hold-accept", "cap": "cap",
             "fail-file-sync": "fail-file-sync", "fail-dir-sync": "fail-dir-sync",
             "watchdog": "watchdog", "file": "file"}
    if case in flags:
        (root / flags[case]).touch()
    if case in short:
        (root / "short").touch()
    with (root / "operator-only").open("x+b") as sentinel:
        owner = subprocess.Popen([executable], stdin=sentinel, stdout=subprocess.PIPE, stderr=sentinel,
                                 cwd=root, pass_fds=(sentinel.fileno(),),
                                 env={"OPERATOR_CANARY": "must-not-cross"})
    guard = int(wait_data(root / "ready"))
    wait_for(lambda: isolated(owner, guard))
    trace = dict(case=case, owner=owner.pid, guard=guard, initializations=0, isolated=True)
    assert os.getsid(guard) == guard and os.getsid(owner.pid) != guard
    assert (root / "scratch").stat().st_mode & 0o777 == 0o700
    assert not (root / "started").exists() and not (root / "init").exists()
    if case in {"fail-file-sync", "fail-dir-sync"}:
        # Allow release in advance: only a checked sync failure can prevent it.
        (root / "release").touch()
        (root / "admit").touch()
        assert owner.wait(timeout=3) == 0 and owner.stdout.read() == b"BLOCKED"
        assert (root / "started").exists() == (case == "fail-dir-sync")
        assert (root / "pending").exists() == (case == "fail-file-sync")
        assert not (root / "synced").exists() and not (root / "init").exists()
        assert (root / "observed").read_bytes() == b""
        quiescent(root, owner.pid, guard)
        return dict(trace, decision="BLOCKED")
    if case != "unstarted":
        (root / "admit").touch()
        deadline = int(wait_data(root / "synced"))
        frame = (root / "started").read_bytes()
        (start,) = decode(frame)
        assert start["deadlineUnixMs"] == deadline and not (root / "init").exists()
        trace.update(deadline=deadline, startBytes=len(frame))
    if case == "stale":
        # A visibility latch must not make an altered request replayable.
        cancel(root, 1)
        (root / "request").write_bytes(b"wrong attempt")
        assert subprocess.run([executable, "cancel"], cwd=root, env={}, timeout=2).returncode == 3
        assert (root / "request").read_bytes() == b"wrong attempt"
    if case in ("unstarted", "started", "stale"):
        kill_owner(owner)
        wait_for(lambda: reaped(guard))
        quiescent(root, owner.pid, guard)
        assert not (root / "init").exists() and not (root / "entry").exists()
        assert (root / "started").exists() == (case != "unstarted")
        return trace
    if case == "expired-release":
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        (root / "release").touch()
        assert owner.wait(timeout=3) == 0 and owner.stdout.read() == b"BLOCKED"
        assert not (root / "released").exists() and not (root / "init").exists()
        assert (root / "observed").read_bytes() == b""
        quiescent(root, owner.pid, guard)
        return dict(trace, decision="BLOCKED")
    released = time.time_ns() // 1_000_000
    (root / "release").touch()
    child, helper = cut(root, case, owner, deadline)
    if case in orphans:
        wait_for(lambda: reaped(guard))
        decision = "absent"
    else:
        assert owner.wait(timeout=38 if case == "watchdog" else 15) == 0
        decision = owner.stdout.read().decode()
        expected = "ELIGIBLE" if case in eligible else "BLOCKED"
        assert decision == expected, (case, decision, (root / "evidence").read_text())
    assert (root / "init").read_text().splitlines() == [str(child)]
    quiescent(root, owner.pid, guard, child, *([helper] if helper else []), retained=case == "unknown-group")
    try:
        os.killpg(child, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(("surviving process group", child))
    facts = check_evidence(root, case, child, helper, deadline, released)
    received = check_wire(root, case, facts, frame)
    if case == "full-cancel":
        trace.update(queuedAtAck=int((root / "full").read_text()), deferredErrno=int((root / "deferred").read_text()),
                     drainAt=int((root / "drain").read_text()))
    if (root / "delivered-at").exists():
        trace.update(cancelDeliveredAt=int((root / "delivered-at").read_text()))
    trace.update(initializations=1, entries=int((root / "entry").exists()), received=received,
                 helper=helper, observed=facts, decision=decision, groupGone=True,
                 scratchRetained=(root / "scratch").exists(),
                 firstResponseAt=int((root / "first-response").read_text()) if (root / "first-response").exists() else None,
                 releasedAt=released, ownerLostAt=int(wait_data(root / "lost")) if case in orphans else None,
                 proof=(root / "observed").read_text() if case not in orphans else None,
                 cancelRelayed=(root / "relayed").exists(), backpressure=(root / "pressure").exists())
    return trace


if __name__ == "__main__":
    executable = Path(sys.argv[1]).resolve(strict=True)
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # adopt orphaned guards
    print(json.dumps(dict(source=os.environ["HEAD_SHA"],
                          binary=hashlib.sha256(executable.read_bytes()).hexdigest())))
    for scenario in ("unstarted", "started", "fail-file-sync", "fail-dir-sync", "stale",
                     "pipe", "file", "released", "partial", "unacknowledged", "full-cancel",
                     "publication", "between", "finish", "cancel", "crossed", "deadline", "late",
                     "expired-release", "expired-write", "leftover", "unknown", "unknown-group",
                     "oversize", "truncated", "trailing", "nonzero", "cap", "after-cancel",
                     "terminal-hang", "stuck", "ignore", "watchdog"):
        with tempfile.TemporaryDirectory() as tmp:
            try:
                print(json.dumps(trial(Path(tmp), scenario)))
            except Exception:
                print(json.dumps(dict(failed=scenario, files=sorted(os.listdir(tmp)))))
                raise
