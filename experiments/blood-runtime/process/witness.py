"""Linux-only fault driver. Observe the owner, the orphaned guard and real PIDs."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time


def mono_ms():
    return time.monotonic_ns() // 1_000_000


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


def state(pid):
    # Observe the process without taking wait status away from the supervisor.
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]


def zombie(pid):
    return state(pid) == "Z"


def ignore_children():
    # Only in the launcher's child, before exec. SIG_IGN survives both execs.
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    assert signal.getsignal(signal.SIGCHLD) == signal.SIG_IGN


def settlement(root, owner, *, start="Held", notice=0, status=0, adopted=0, decision="BLOCKED", timeout=5):
    assert owner.wait(timeout=timeout) == 0
    assert owner.stdout.read().decode() == decision
    facts = dict(pair.split("=") for pair in (root / "owner-evidence").read_text().split())
    assert facts == dict(start=f"Start.{start}", notice=str(notice), guardStatus=str(status),
                         adopted=str(adopted)), facts
    proof = (root / "observed").read_text()
    if start != "Written" or notice != 1 or status or adopted:
        assert "V" not in proof
    return dict(decision=decision, proof=proof, settlement=facts)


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
    # Check the original exec image. clearenv() alone would leave the
    # OPERATOR_CANARY passed by trial() visible in both processes here.
    for pid in (owner.pid, guard):
        assert Path(f"/proc/{pid}/environ").read_bytes() == b""
        status = dict(line.split(":", 1) for line in Path(f"/proc/{pid}/status").read_text().splitlines())
        mask = int(status["SigIgn"], 16) | int(status["SigCgt"], 16)
        assert not (mask & (1 << (signal.SIGCHLD - 1)))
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


def interrupt_publisher(root, trace):
    publisher = subprocess.Popen([executable, "cancel"], cwd=root, env={})
    wait_data(root / "published")
    request = root / "request"
    original = request.stat().st_ino, request.read_bytes()
    polled = int(wait_data(root / "polled"))
    assert publisher.poll() is None
    publisher.kill()
    assert publisher.wait(timeout=2) == -9
    (root / "check-stdin").touch()
    quiet = int(wait_data(root / "quiet"))
    for name in ("authorized", "interruption", "relayed", "delivered"):
        assert not (root / name).exists(), name
    (root / "hold-publication").unlink()
    retry = mono_ms()
    assert polled <= quiet <= retry
    cancel(root, 1)
    wait_data(root / "delivered-at")
    assert (root / "authorized").read_bytes() == b"1"
    assert (root / "delivered").read_bytes() == original[1]
    cancel(root, 1)  # replay again after the reader has the entire frame
    assert (request.stat().st_ino, request.read_bytes()) == original
    (root / "replayed").touch()
    trace.update(pollMono=polled, quietMono=quiet, retryMono=retry)


def wait_data(path):
    return wait_for(lambda: path.exists() and path.read_text())


early = {"queued-s", "queued-eof", "guard-first"}
late_zero = {"late-zero", "late-grace"}
queued = {"unknown-pipe", "unknown-file"}
inconclusive = queued | {"unknown-group"}
guard_failures = {"guard-death", "owner-cap"}
helpers = guard_failures | {"leftover", "ignored-chld", "unknown", "unknown-group", "stuck", "watchdog", "ignore", "cap"}
orphans = {"released", "partial", "unacknowledged", "finish", "between", "cancel",
           "full-cancel", "after-cancel", "stuck", "ignore", "queued-eof"}
short = {"stuck", "cancel", "deadline", "late", "expired-release", "expired-write", "expired-launch",
         "no-drain", "late-log", "cleanup-log", "late-grace", "partial-live", "sample-gap"}
abandoned = {"expired-write", "partial-live"}
no_entry = abandoned | {"released", "partial", "no-drain"}
unconfirmed = abandoned | {"released", "partial", "unacknowledged", "guard-first"}
cancelled = {"cancel", "full-cancel", "after-cancel", "publication", "eintr", "cleanup-log", "late-grace"}
relayed = cancelled | {"crossed", "ignore", "cap"}
expired = abandoned | {"stuck", "deadline", "late", "late-log"}
eligible = {"pipe", "file", "leftover", "ignored-chld", "deadline", "publication", "queued-s", "eintr", "cleanup-log"}


def early_completion(root, case, owner, guard):
    if case == "guard-first":
        # S is still withheld. A successful whole reply cannot replace it.
        wait_data(root / "hold-point")
        wait_for(lambda: zombie(guard))
        assert not (root / "ack").exists() and owner.poll() is None
        (root / "resume").touch()  # real EPIPE writing S
        return int(wait_data(root / "init"))

    # Park the guard between its control read and waitid, then permit start.
    wait_data(root / "released")
    wait_data(root / "before-wait")
    (root / "resume").touch()
    assert wait_data(root / "notified") == "1"
    child = int(wait_data(root / "init"))
    wait_for(lambda: zombie(child))
    assert (root / "entry").exists() and not (root / "ack").exists()
    assert not (root / "first-response").exists()
    if case == "queued-eof":
        kill_owner(owner)
    (root / "observe-exit").touch()
    return child


def late_exit(root, child):
    # Both clock and terminal checks passed. Cross the *effective* stop
    # before the leader exits zero and only then let waitid return.
    before, stop = map(int, wait_data(root / "before-wait").split())
    assert before < stop and (root / "terminal").exists()
    wait_for(lambda: mono_ms() >= stop + 20)
    (root / "exit-zero").touch()
    wait_for(lambda: zombie(child))
    assert int(wait_data(root / "exiting")) >= stop
    (root / "observe-exit").touch()


def scheduling_gap(root, waiting, resume, trace):
    wait_data(root / waiting)
    trace["pausedMono"] = mono_ms()
    wait_for(lambda: mono_ms() >= trace["pausedMono"] + 1500)
    trace["resumedMono"] = mono_ms()
    (root / resume).touch()


def queued_reply(root, case, child, deadline, trace):
    assert int(wait_data(root / "first-response")) < deadline
    if case == "sample-gap":
        # The parent's first observation of expiry is an upper bound on
        # the crossing. Schedule from that clock, never the guard's stop.
        assert int(wait_data(root / "checking")) < deadline
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        trace["expiryMono"] = mono_ms()
        (root / "resume-check").touch()
        scheduling_gap(root, "between-clocks", "resume-sample", trace)

    # Guard has consumed only the log. Keep waitid parked until the entire
    # terminal is buffered and the kernel independently reports a zombie.
    trace["beforeWaitMono"] = int(wait_data(root / "before-wait").split()[0])
    assert not (root / "sent-2").exists()
    if case == "sample-gap":
        wait_for(lambda: mono_ms() >= trace["expiryMono"] + 5200)
    trace["replyMono"] = mono_ms()
    (root / "reply").touch()
    wait_for(lambda: zombie(child))
    trace["zombieMono"] = mono_ms()
    assert (root / "sent-2").exists() and not (root / "terminal").exists()
    (root / "observe-exit").touch()


def cut(root, case, owner, guard, deadline, trace):
    if case in early:
        return early_completion(root, case, owner, guard), None
    if case == "released":
        wait_data(root / "released")
        kill_owner(owner)
        wait_data(root / "isolated")
    elif case in {"partial", "partial-live"}:
        wait_data(root / "prefix")
        wait_data(root / "pressure")
        assert not (root / "entry").exists()
        if case == "partial-live":
            # Withhold reads until the guard consumes A from the live owner.
            wait_data(root / "abandoned")
            assert int(wait_data(root / "interruption")) >= deadline
            assert owner.poll() is None
    elif case == "unacknowledged":
        wait_data(root / "prefix")
        wait_data(root / "hold-point")
    elif case == "expired-write":
        wait_data(root / "released")
        wait_data(root / "isolated")
        assert int(wait_data(root / "interruption")) >= deadline
        (root / "resume").touch()
    elif case in {"full-cancel", "no-drain"}:
        assert wait_data(root / "full") == "4096"
        cancel(root)
        assert wait_data(root / "deferred") == "-11"
        assert (root / "authorized").exists()
        assert not (root / "relayed").exists() and not (root / "entry").exists()
    elif case in guard_failures:
        wait_data(root / "hold-point")
        assert int(wait_data(root / "entry")) == deadline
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
    if case in guard_failures:
        # Both processes ignore TERM. The live owner must reap the guard
        # and its adopted descendants, without fabricating guard proof.
        if case == "owner-cap":
            os.kill(guard, signal.SIGSTOP)
            wait_for(lambda: state(guard) == "T")
        else:
            os.kill(guard, 9)
            wait_for(lambda: zombie(guard))
        assert not (root / "ack").exists()
        assert os.getpgid(child) == os.getpgid(helper) == child
        trace["resumeOwnerMono"] = mono_ms()
        (root / "resume").touch()
        return child, helper
    if case == "no-drain":
        accepted = int(wait_data(root / "interruption"))
        wait_for(lambda: time.time_ns() // 1_000_000 >= accepted + 1200)
        cancel(root, 1)
        wait_for(lambda: time.time_ns() // 1_000_000 >= accepted + 4200)
        (root / "check-full").touch()
        assert wait_data(root / "still-full") == "4096"
        return child, helper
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
    if case in {"partial", "partial-live"}:
        (root / "read-rest").touch()
    (root / "proceed").touch()
    if case in ("cancel", "crossed", "ignore", "cap", "eintr", "cleanup-log", "late-grace"):
        cancel(root)
    if case in late_zero:
        late_exit(root, child)
    if case in queued or case == "sample-gap":
        queued_reply(root, case, child, deadline, trace)
    if case == "terminal-hang":
        scheduling_gap(root, "capping", "resume-cap", trace)
    if case == "publication":
        interrupt_publisher(root, trace)
    if case == "altered":
        assert int(wait_data(root / "checking")) < deadline
        cancel(root, 1)
        request = root / "request"
        wrong = request.read_bytes().replace(b"attempt-1", b"attempt-2")
        assert (root / "authorized").exists() and b"attempt-2" in wrong
        request.write_bytes(wrong)
        (root / "resume-check").touch()
    if case == "late":
        assert int(wait_data(root / "checking")) < deadline
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        cancel(root)
        assert (root / "authorized").exists() and not (root / "interruption").exists()
        (root / "resume-check").touch()
        assert int(wait_data(root / "interruption")) >= deadline
        (root / "reply").touch()
    if case in {"late-log", "cleanup-log"}:
        assert (int(wait_data(root / "interruption")) < deadline) == (case == "cleanup-log")
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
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
    elif case == "no-drain":
        assert received == start[:-4096] and not (root / "drain").exists()
    elif case in {"partial", "partial-live"}:
        assert 16 <= len(received) < len(start) and start.startswith(received)
        if case == "partial-live":
            # The reader held the rest of the first page until A.
            assert len(received) == int(offset)
    else:
        assert received == start
    assert (root / "ack").exists() == (facts["ack"] == "true") == (case not in unconfirmed)
    assert (root / "abandoned").exists() == (case in abandoned)
    assert (root / "relayed").exists() == (case in relayed)
    expected = "Pending" if case == "no-drain" else "Sent" if case in relayed else "None"
    assert facts["delivery"] == f"Delivery.{expected}"
    if case in relayed:
        assert (root / "relayed").read_bytes() == (root / "request").read_bytes()
        if case not in {"ignore", "cap"}:
            assert (root / "delivered").read_bytes() == (root / "request").read_bytes()
    else:
        assert not (root / "delivered").exists()
    output = (root / "stdout.bin").read_bytes()
    assert len(output) == int(facts["bytes"])
    if case in {"file", "unknown-file"} or case in early:
        assert output == (root / "stdout.file").read_bytes()
    if case in queued or case == "sample-gap":
        assert output == (root / "sent-1").read_bytes() + (root / "sent-2").read_bytes()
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
        log, *rest = decode(output)
        assert int(facts["reads"]) > 16
        assert log["type"] == "log" and log["sequence"] == 1 and log["message"] == "x" * 65536 + "✓"
        if case in {"late-log", "cleanup-log"}:
            assert int((root / "log-at").read_text()) >= int(facts["deadline"])
        assert (facts["logged"] == "true") == (case != "late-log")
        if case in {"late-log", "altered"}:
            assert not rest and facts["terminal"] == "false"
            return len(received)
        terminal, = rest
        assert terminal["sequence"] == 2 and terminal["attemptId"] == "attempt-1"
        expected = "cancelled" if case in cancelled else "completed"
        if case in {"deadline", "sample-gap"}:
            assert terminal == dict(protocol="wharfie.activity", protocolVersion=1, type="deadline-exceeded",
                                    attemptId="attempt-1", sequence=2,
                                    error=dict(code="expired", name="Deadline", message="expired", details={}))
        else:
            assert terminal["type"] == expected
    return len(received)


def check_evidence(root, case, child, helper, deadline, trace):
    facts = dict(pair.split("=") for pair in (root / "evidence").read_text().split())
    assert int(facts["pid"]) == child and int(facts["deadline"]) == deadline
    assert (facts["empty"] == "true") == (case not in inconclusive)
    assert int(facts["reaped"]) == 1 + bool(helper)
    assert int(facts["helperStatus"]) == (9 if helper else -1)
    assert (facts["lost"] == "true") == (case in orphans)
    assert (facts["badRequest"] == "true") == (case == "altered")
    assert int(facts["status"]) == {
        "watchdog": 9, "stuck": 9, "ignore": 9, "oversize": 15, "nonzero": 17 << 8,
        "crossed": 15, "trailing": 15, "late": 15, "cap": 9,
        "after-cancel": 15, "terminal-hang": 15,
        "no-drain": 15, "altered": 15, "late-log": 15,
    }.get(case, 0), facts
    at, term, kill = (int(facts[key]) for key in ("at", "term", "kill"))
    origin, stop, exited, forced, accepted = (
        int(facts[key]) for key in ("originMono", "stopMono", "exitMono", "termMono", "interruptMono"))
    assert 0 < origin < stop <= origin + (30000 if case == "watchdog" else 15000)
    assert (forced > 0) == bool(term) == (exited == 0)
    if case in relayed or case == "no-drain":
        assert facts["interruption"].endswith("Cancel") and 0 < at < deadline
        if case != "cap":
            assert stop == accepted + 5000
        if case == "publication":
            assert trace["retryMono"] <= accepted and facts["deferred"] == "0"
    elif case in expired:
        assert facts["interruption"].endswith("Expired") and deadline <= at < deadline + 750
        assert stop == accepted + 5000 - (at - deadline)
    elif case == "sample-gap":
        assert facts["interruption"].endswith("Expired") and at >= deadline + 1400
        assert trace["expiryMono"] <= accepted <= trace["pausedMono"]
        assert trace["pausedMono"] + 1500 <= trace["resumedMono"] <= trace["beforeWaitMono"]
        bound = trace["expiryMono"] + 5000
        assert trace["beforeWaitMono"] < stop <= bound < trace["replyMono"]
        assert stop == accepted + 5000 - (at - deadline)
        assert trace["replyMono"] <= int((root / "exiting").read_text()) <= trace["zombieMono"] <= exited
        assert exited < trace["resumedMono"] + 5000  # a fresh grace would admit this reply
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
    else:
        assert at == 0
    if case in {"stuck", "ignore", "after-cancel", "no-drain"}:
        # The two clocks truncate independently. Enforce the exact monotonic
        # bound above and allow one millisecond of wall-clock rounding here.
        assert 4999 <= term - (deadline if case == "stuck" else at) <= 5750
        assert 0 <= forced - stop <= 750
    elif case == "cap":
        assert stop == origin + 2000 and 0 <= forced - stop <= 1000 and forced < accepted + 5000
    elif case == "terminal-hang":
        observed = int(facts["terminalMono"])
        assert origin <= observed <= trace["pausedMono"]
        assert trace["pausedMono"] + 1500 <= trace["resumedMono"] < stop
        assert stop == observed + 5000 and 0 <= forced - stop <= 750
        assert forced <= trace["pausedMono"] + 5750 and 4999 <= term - int(facts["terminalAt"]) <= 5750
    elif case == "watchdog":
        assert stop == origin + 30000 and 0 <= forced - stop <= 2000 and kill < deadline
    elif case in {"crossed", "late", "late-log"}:
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
        assert 0 <= term - at < 1500
    elif case in ("oversize", "trailing", "altered"):
        assert 0 < term < deadline
    else:
        assert term == 0
    if term:
        assert 90 <= kill - term < 1000
    assert 0 <= time.time_ns() // 1_000_000 - kill < 3000
    valid = eligible | {"unknown", "finish", "between", "cancel", "full-cancel", "queued-eof"}
    assert (facts["valid"] == "true") == (case in valid)
    if case in valid:
        assert origin <= exited < stop
    if case in late_zero:
        before, limit = map(int, (root / "before-wait").read_text().split())
        assert before < limit == stop <= int((root / "exiting").read_text()) <= exited
        assert facts["terminal"] == facts["ended"] == "true" and facts["invalid"] == "false"
        if case == "late-zero":
            assert stop == origin + 2000
    if case == "no-drain":
        assert int(facts["deferred"]) > 1 and 0 < stop - int(facts["lastDeferredMono"]) <= 500
        assert facts["terminal"] == "false" and term > deadline
    if case == "eintr":
        assert (root / "deferred").read_text() == "-4" and facts["deferred"] == "1"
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
    if case in inconclusive:
        assert facts["ended"] == facts["invalid"] == "false"
        if case in queued:
            assert trace["beforeWaitMono"] <= trace["replyMono"] <= trace["zombieMono"] <= exited
            assert exited <= int(facts["terminalMono"]) < stop
    if case in inconclusive or case in {"terminal-hang", "after-cancel", "unacknowledged", "guard-first"}:
        assert facts["terminal"] == "true" and facts["valid"] == "false"
    if case in {"finish", "between", "unacknowledged"}:
        assert facts["terminal"] == "true" and int((root / "lost").read_text()) <= kill
    if case not in orphans:
        proof = (root / "observed").read_text()
        expected = "" if case in inconclusive else "VX" if case in eligible else "X"
        assert proof == ("V" if case == "unknown" else expected), (case, proof, facts)
    return facts


def trial(root, case):
    shutil.copyfile(Path(__file__).with_name("activity.py"), root / "activity.py")
    (root / "case").write_text(case)
    flags = {
        "short": short, "file": early | {"file", "unknown-file"},
        "watchdog": {"watchdog"}, "cap": {"cap", "late-zero"},
        "hold-ack": guard_failures | {"unacknowledged", "guard-first"}, "owner-cap": {"owner-cap"},
        "hold-start": {"released", "expired-write", "expired-release", "expired-launch", "queued-s", "queued-eof"},
        "hold-launch": {"expired-launch"}, "hold-wait": {"queued-s", "queued-eof"}, "hold-zero": late_zero,
        "withhold-exit": {"unknown"}, "inconclusive": inconclusive, "inject-eintr": {"eintr"},
        "hold-publication": {"publication"}, "hold-accept": {"late", "altered", "sample-gap"},
        "hold-log": queued, "sample-gap": {"sample-gap"}, "hold-cap": {"terminal-hang"},
        "fail-file-sync": {"fail-file-sync"}, "fail-dir-sync": {"fail-dir-sync"},
    }
    for flag, cases in flags.items():
        if case in cases:
            (root / flag).touch()
    with (root / "operator-only").open("x+b") as sentinel:
        owner = subprocess.Popen([executable], stdin=sentinel, stdout=subprocess.PIPE, stderr=sentinel,
                                 cwd=root, pass_fds=(sentinel.fileno(),),
                                 preexec_fn=ignore_children if case == "ignored-chld" else None,
                                 env={"OPERATOR_CANARY": "must-not-cross"})
    guard = int(wait_data(root / "ready"))
    wait_for(lambda: isolated(owner, guard))
    trace = dict(case=case, owner=owner.pid, guard=guard, initializations=0, isolated=True, guardEnvEmpty=True)
    if case == "ignored-chld":
        trace.update(launcherSigchld="SIG_IGN", supervisorSigchld="SIG_DFL")
    assert os.getsid(guard) == guard and os.getsid(owner.pid) != guard
    assert (root / "scratch").stat().st_mode & 0o777 == 0o700
    assert not (root / "started").exists() and not (root / "init").exists()
    if case in {"fail-file-sync", "fail-dir-sync"}:
        # Allow release in advance: only a checked sync failure can prevent it.
        (root / "release").touch()
        (root / "admit").touch()
        trace.update(settlement(root, owner))
        assert (root / "started").exists() == (case == "fail-dir-sync")
        assert (root / "pending").exists() == (case == "fail-file-sync")
        assert not (root / "synced").exists() and not (root / "init").exists()
        assert (root / "observed").read_bytes() == b""
        quiescent(root, owner.pid, guard)
        return trace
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
    if case in {"expired-release", "guard-before"}:
        if case == "guard-before":
            os.kill(guard, 9)
            wait_for(lambda: zombie(guard))
        else:
            wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        (root / "release").touch()
        trace.update(settlement(root, owner, status=9 if case == "guard-before" else 0))
        assert not (root / "released").exists() and not (root / "init").exists()
        assert not trace["proof"]
        quiescent(root, owner.pid, guard, retained=case == "guard-before")
        return trace
    (root / "release").touch()
    if case == "expired-launch":
        # Owner passed the release check. Let the guard's own gate cross
        # expiry, then let A hit the closed control channel.
        wait_data(root / "released")
        received, origin = map(int, wait_data(root / "receipt").split())
        assert received < deadline and not (root / "init").exists()
        wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
        (root / "launch").touch()
        wait_for(lambda: zombie(guard))
        (root / "resume").touch()
        trace.update(settlement(root, owner, start="Abandoned", notice=-32))
        assert not trace["proof"] and not (root / "init").exists() and not (root / "pressure").exists()
        quiescent(root, owner.pid, guard)
        return dict(trace, receiptAt=received, originMono=origin)
    child, helper = cut(root, case, owner, guard, deadline, trace)
    if case in orphans:
        wait_for(lambda: reaped(guard))
        trace.update(decision="absent", proof=None)
    elif case in guard_failures:
        trace.update(settlement(root, owner, start="Written", notice=1 if case == "owner-cap" else -32,
                                status=9, adopted=2, timeout=7))
        if case == "owner-cap":
            trace["settledMono"] = mono_ms()
            assert 1500 <= trace["settledMono"] - trace["resumeOwnerMono"] < 6000
        assert not (root / "ack").exists()
        assert not trace["proof"] and not (root / "evidence").exists()
        assert (root / "received").read_bytes() == frame
    else:
        trace.update(settlement(root, owner, start="Abandoned" if case in abandoned else "Written",
                                notice=-32 if case == "guard-first" else 1,
                                decision="ELIGIBLE" if case in eligible else "BLOCKED",
                                timeout=38 if case == "watchdog" else 15))
    assert (root / "init").read_text().splitlines() == [str(child)]
    quiescent(root, owner.pid, guard, child, *([helper] if helper else []),
              retained=case in inconclusive or case in guard_failures)
    try:
        os.killpg(child, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(("surviving process group", child))
    trace.update(initializations=1, entries=int((root / "entry").exists()), helper=helper,
                 groupGone=True, scratchRetained=(root / "scratch").exists())
    if case in guard_failures:
        return dict(trace, child=child, received=len(frame))
    facts = check_evidence(root, case, child, helper, deadline, trace)
    received = check_wire(root, case, facts, frame)
    if case in {"full-cancel", "no-drain"}:
        trace.update(queuedAtAck=int((root / "full").read_text()))
    if case == "full-cancel":
        trace.update(drainAt=int((root / "drain").read_text()))
    if case in late_zero:
        trace.update(beforeWaitMono=int((root / "before-wait").read_text().split()[0]))
    for name, field in (("delivered-at", "cancelDeliveredAt"), ("deferred", "deferredErrno"),
                        ("still-full", "stillQueued"), ("log-at", "logSentAt"), ("exiting", "exitingMono"),
                        ("lost", "ownerLostAt"), ("first-response", "firstResponseAt")):
        if (root / name).exists():
            trace[field] = int((root / name).read_text())
    trace.update(received=received, observed=facts, cancelRelayed=(root / "relayed").exists(),
                 backpressure=(root / "pressure").exists())
    return trace


if __name__ == "__main__":
    executable = Path(sys.argv[1]).resolve(strict=True)
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # adopt orphaned guards
    print(json.dumps(dict(source=os.environ["HEAD_SHA"],
                          binary=hashlib.sha256(executable.read_bytes()).hexdigest())))
    for scenario in ("unstarted", "started", "fail-file-sync", "fail-dir-sync", "stale", "guard-before",
                     "pipe", "file", "ignored-chld", "guard-first", "guard-death", "owner-cap", "queued-s", "queued-eof",
                     "released", "partial", "partial-live", "unacknowledged", "full-cancel", "eintr", "altered",
                     "publication", "between", "finish", "cancel", "crossed", "deadline", "late",
                     "expired-release", "expired-launch", "expired-write", "leftover", "unknown", "unknown-group",
                     "unknown-pipe", "unknown-file", "sample-gap",
                     "oversize", "truncated", "trailing", "nonzero", "cap", "late-zero", "late-grace",
                     "late-log", "cleanup-log", "no-drain", "after-cancel", "terminal-hang", "stuck", "ignore", "watchdog"):
        with tempfile.TemporaryDirectory() as tmp:
            try:
                print(json.dumps(trial(Path(tmp), scenario)))
            except Exception:
                records = {name: (Path(tmp) / name).read_text() for name in ("evidence", "owner-evidence")
                           if (Path(tmp) / name).exists()}
                print(json.dumps(dict(failed=scenario, files=sorted(os.listdir(tmp)), records=records)))
                raise
