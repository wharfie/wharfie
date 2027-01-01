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


def children(pid):
    return set(map(int, Path(f"/proc/{pid}/task/{pid}/children").read_text().split()))


def ignore_children():
    # Only in the launcher's child, before exec. SIG_IGN survives both execs.
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    assert signal.getsignal(signal.SIGCHLD) == signal.SIG_IGN


def settlement(root, owner, *, start="Held", notice=0, status=0, adopted=0, broken=False, decision="BLOCKED", timeout=5):
    assert owner.wait(timeout=timeout) == 0
    assert owner.stdout.read().decode() == decision
    case = (root / "case").read_text()
    facts = dict(pair.split("=") for pair in (root / "owner-evidence").read_text().split())
    times = {key: int(facts.pop(key)) for key in ("waitMono", "waitedMono", "guardRetryMono", "adoptMono", "checkedMono")}
    waiting, waited, retry, adopting, checked = times.values()
    assert 0 < waiting <= waited <= adopting <= checked <= mono_ms()
    budget = 1500 if (root / "owner-cap").exists() else 40000
    late = case in primary_timeout or case == "late-guard"
    assert (waited - waiting >= budget) == late
    assert (checked - adopting >= 2000) == (case in {"adopt-gap", "late-owner-empty", "owner-cap-sweep"})
    if case in primary_timeout:
        assert waited <= retry <= adopting
        assert (adopting - retry >= 2000) == (case in secondary_timeout)
    else:
        assert retry == 0
    sent, result, errors = (int(facts.pop(key)) for key in ("startSent", "startResult", "startErrors"))
    assert errors == int(broken)
    if start == "Written":
        assert sent == (root / "started").stat().st_size and result == 4096
    elif start == "Abandoned" and (root / "pressure").exists():
        assert sent == int((root / "pressure").read_text().split()[0])
        assert result == (-32 if broken else -11)
    else:
        assert sent == result == 0 and not broken
    guard = (root / "ready").read_text()
    second = "0" if case in secondary_timeout else guard if case in primary_timeout else "-1"
    assert facts == dict(start=f"Start.{start}", notice=str(notice), guardStatus=str(status),
                         guardWait="0" if case in primary_timeout else guard, guardSecondWait=second,
                         guardFallback=guard if case in secondary_timeout else "0",
                         guardFallbackCleanup=str(case == "owner-cap-sweep").lower(),
                         guardTimely=str(not late).lower(), guardSignalled=str(case in forced_guard).lower(),
                         adopted=str(adopted), adoptKilled=str(adopted), adoptComplete="true",
                         adoptCleanup="2" if case in {"adopt-gap", "owner-cap-sweep"} else "0"), facts
    proof = (root / "observed").read_text()
    if start != "Written" or notice != 1 or status or adopted:
        assert "V" not in proof
    return dict(decision=decision, proof=proof, settlement=facts, **times,
                startWrite=dict(sent=sent, result=result, errors=errors))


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


early = {"queued-s", "queued-eof", "guard-first", "late-file"}
late_zero = {"late-zero", "late-grace"}
late_raw = {"late-file", "late-pipe"}
terminal_stall = {"terminal-hang", "terminal-gap"}
stop_reap = {"reap-pipe", "reap-file", "reap-file-post", "reap-owner", "reap-cap"}
reap_timeout = stop_reap | {"late-group"}
drain_timeout = {"late-read", "late-eof"}
pending_helper = {"pending-helper", "pending-owner"}
queued = {"unknown-pipe", "unknown-file", "late-pipe"} | pending_helper | reap_timeout | drain_timeout
inconclusive = {"unknown-group", "unknown-pipe", "unknown-file"}
unknown_exit = inconclusive | reap_timeout | pending_helper
broken_stdin = {"start-epipe", "cancel-epipe"}
secondary_timeout = {"owner-cap-gap", "owner-cap-sweep"}
forced_guard = secondary_timeout | {"owner-cap"}
primary_timeout = forced_guard | {"owner-zombie"}
guard_failures = forced_guard | {"guard-death", "adopt-gap"}
late_owner = {"late-guard", "late-owner-empty", "owner-zombie"}
helpers = guard_failures | broken_stdin | pending_helper | {
    "leftover", "ignored-chld", "unknown", "unknown-group", "stuck", "watchdog", "ignore", "cap", "reap-cap"}
orphans = {"released", "partial", "unacknowledged", "finish", "between", "cancel",
           "full-cancel", "after-cancel", "stuck", "ignore", "queued-eof", "reap-owner", "pending-owner"}
short = late_raw | {"stuck", "cancel", "deadline", "late", "expired-release", "expired-write", "expired-launch",
                    "no-drain", "late-log", "cleanup-log", "late-grace", "partial-live", "sample-gap", "start-epipe"}
abandoned = {"expired-write", "partial-live", "start-epipe"}
no_entry = abandoned | {"released", "partial", "no-drain"}
unconfirmed = abandoned | {"released", "partial", "unacknowledged", "guard-first"}
cancelled = {"cancel", "full-cancel", "after-cancel", "publication", "eintr", "cleanup-log", "late-grace"}
relayed = cancelled | {"crossed", "ignore", "cap", "cancel-gap"}
expired = abandoned | late_raw | {"stuck", "deadline", "late", "late-log"}
eligible = {"pipe", "file", "leftover", "ignored-chld", "deadline", "publication", "queued-s", "eintr", "cleanup-log"}


def cross_expiry(root, deadline, trace):
    assert time.time_ns() // 1_000_000 < deadline
    wait_for(lambda: time.time_ns() // 1_000_000 >= deadline)
    trace["expiryMono"] = mono_ms()
    assert not (root / "terminal").exists()


def early_completion(root, case, owner, guard, deadline, trace):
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
    if case == "late-file":
        # Both frames are on disk; expire before either can be parsed.
        trace["zombieMono"] = mono_ms()
        cross_expiry(root, deadline, trace)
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
    trace["resumedAt"] = time.time_ns() // 1_000_000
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
    trace["beforeWaitMono"], trace["beforeWaitStopMono"] = map(int, wait_data(root / "before-wait").split())
    assert not (root / "sent-2").exists()
    if case == "sample-gap":
        wait_for(lambda: mono_ms() >= trace["expiryMono"] + 5200)
    trace["replyMono"] = mono_ms()
    (root / "reply").touch()
    wait_for(lambda: zombie(child))
    trace["zombieMono"] = mono_ms()
    assert (root / "sent-2").exists() and not (root / "terminal").exists()
    if case == "late-pipe":
        cross_expiry(root, deadline, trace)
    (root / "observe-exit").touch()


def exhaust_phase(root, case, owner, guard, child, helper, trace):
    # Observe a real stop, independently of the guard's clock samples.
    phase = "reap" if case in reap_timeout else "drain"
    wait_for(lambda: state(guard) == "T")
    trace[f"{phase}PausedMono"] = mono_ms()
    wait_for(lambda: mono_ms() >= trace[f"{phase}PausedMono"] + 2050)
    assert owner.poll() is None and state(guard) == "T"
    if case in stop_reap:
        waiting = {child, helper} if helper else {child}
        assert children(guard) == waiting and all(zombie(pid) for pid in waiting)
    else:
        # Held after ECHILD, or inside the final drain read.
        assert not children(guard) and not Path(f"/proc/{child}").exists()
    assert (root / "terminal").exists() == (case == "late-eof")
    assert (root / "scratch").is_dir() and not (root / "evidence").exists()
    trace[f"{phase}ResumedMono"] = mono_ms()
    os.kill(guard, signal.SIGCONT)


def lose_owner_during_drain(root, owner, guard, child, trace):
    wait_data(root / "capping")
    trace["pausedMono"] = mono_ms()
    assert owner.poll() is None and not (root / "terminal").exists()
    kill_owner(owner)
    trace["ownerGoneMono"] = mono_ms()
    # The owner is gone before the guard can finish the queued terminal.
    assert zombie(child) and children(guard) == {child}
    assert not (root / "lost").exists() and not (root / "evidence").exists()
    trace["resumedMono"] = mono_ms()
    (root / "resume-cap").touch()


def delay_required_body(root, guard, trace):
    stamp, offset, size = map(int, wait_data(root / "before-body").split())
    trace.update(headerMono=stamp, bodyOffset=offset, bodyBytes=size, pausedMono=mono_ms())
    wait_for(lambda: mono_ms() >= trace["pausedMono"] + 1500)
    first, second = (root / "sent-1").read_bytes(), (root / "sent-2").read_bytes()
    output = (root / "stdout.file").resolve()
    assert output.read_bytes() == first + second
    assert offset == len(first) + 4 and size == int.from_bytes(second[:4], "big") == len(second) - 4 > 0
    # The writer already exited. Verify the guard's independent file offset
    # still points to the first byte of the required terminal body.
    fd, = (p for p in Path(f"/proc/{guard}/fd").iterdir() if p.resolve() == output)
    pos = Path(f"/proc/{guard}/fdinfo/{fd.name}").read_text().splitlines()[0]
    assert pos.split() == ["pos:", str(offset)] and not (root / "terminal").exists()
    trace["resumedMono"] = mono_ms()
    (root / "resume-body").touch()


def pause_owner(root, case, owner, guard, child, helper, trace):
    wait_for(lambda: state(owner.pid) == "T")
    trace["ownerPausedMono"] = mono_ms()
    if case in {"late-guard", "owner-zombie"}:
        if case == "late-guard":
            # Neither the activity nor the guard can finish before the cap.
            wait_for(lambda: mono_ms() >= trace["ownerPausedMono"] + 1550)
        assert children(owner.pid) == {guard} and children(guard) == {child}
        assert not (root / "first-response").exists()
        trace["proceedMono"] = mono_ms()
        (root / "proceed").touch()
        wait_for(lambda: zombie(guard))
        trace["guardZombieMono"] = mono_ms()
        assert (root / "evidence").exists() and not Path(f"/proc/{child}").exists()
        if case == "owner-zombie":
            # Expire before entering the wait loop with a pinned zombie.
            wait_for(lambda: mono_ms() >= trace["ownerPausedMono"] + 1550)
            assert children(owner.pid) == {guard} and zombie(guard)
    else:
        wait_for(lambda: mono_ms() >= trace["ownerPausedMono"] + 2050)
        assert not Path(f"/proc/{guard}").exists()
        if case == "adopt-gap":
            # The leader is waitable and its *live* helper is now a direct
            # child. Merely collecting zombies on timeout would leak it.
            assert children(owner.pid) == {child, helper}
            assert zombie(child) and not zombie(helper) and os.getpgid(helper) == child
        else:
            assert not children(owner.pid) and (root / "evidence").exists()
    assert state(owner.pid) == "T" and not (root / "observed").exists()
    trace["ownerResumedMono"] = mono_ms()
    os.kill(owner.pid, signal.SIGCONT)


def expire_guard_reap(owner, guard, child, helper, trace, phase):
    wait_for(lambda: state(owner.pid) == "T")
    trace[f"{phase}PausedMono"] = mono_ms()
    if phase == "retry":
        wait_for(lambda: zombie(guard))
        trace["guardZombieMono"] = mono_ms()
    wait_for(lambda: mono_ms() >= trace[f"{phase}PausedMono"] + 2050)
    # The guard is still waitable, distinct from the two live descendants.
    assert state(owner.pid) == "T" and zombie(guard)
    assert children(owner.pid) == {guard, child} and children(child) == {helper}
    assert not zombie(child) and not zombie(helper) and os.getpgid(helper) == child
    trace[f"{phase}ResumedMono"] = mono_ms()
    os.kill(owner.pid, signal.SIGCONT)


def cut(root, case, owner, guard, deadline, trace):
    if case in early:
        return early_completion(root, case, owner, guard, deadline, trace), None
    if case == "released":
        wait_data(root / "released")
        kill_owner(owner)
        wait_data(root / "isolated")
    elif case in {"partial", "partial-live", "start-epipe"}:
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
    if case in broken_stdin:
        wait_for(lambda: all(not os.path.lexists(f"/proc/{pid}/fd/0") for pid in (child, helper)))
        if case == "start-epipe":
            wait_data(root / "abandoned")
            assert owner.poll() is None and time.time_ns() // 1_000_000 < deadline
            cancel(root)  # no S: even a published and replayed request cannot authorize a relay
            return child, helper
    if case in guard_failures:
        # Both processes ignore TERM. The live owner must reap the guard
        # and its adopted descendants, without fabricating guard proof.
        if case in forced_guard:
            os.kill(guard, signal.SIGSTOP)
            wait_for(lambda: state(guard) == "T")
        else:
            os.kill(guard, 9)
            wait_for(lambda: zombie(guard))
        assert not (root / "ack").exists()
        assert os.getpgid(child) == os.getpgid(helper) == child
        trace["resumeOwnerMono"] = mono_ms()
        (root / "resume").touch()
        if case == "adopt-gap":
            pause_owner(root, case, owner, guard, child, helper, trace)
        if case in secondary_timeout:
            expire_guard_reap(owner, guard, child, helper, trace, "retry")
            if case == "owner-cap-sweep":
                trace["adoptStartMono"] = int(wait_data(root / "adopting"))
                expire_guard_reap(owner, guard, child, helper, trace, "owner")
        return child, helper
    if case in {"late-guard", "owner-zombie"}:
        pause_owner(root, case, owner, guard, child, helper, trace)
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
    if case in orphans and case not in {"reap-owner", "pending-owner"}:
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
    if case in terminal_stall:
        trace["proceedMono"] = mono_ms()
    (root / "proceed").touch()
    if case == "late-owner-empty":
        pause_owner(root, case, owner, guard, child, helper, trace)
    if case in ("cancel", "crossed", "ignore", "cap", "eintr", "cleanup-log", "late-grace"):
        cancel(root)
    if case in late_zero:
        late_exit(root, child)
    if case in queued or case == "sample-gap":
        queued_reply(root, case, child, deadline, trace)
    if case in reap_timeout | drain_timeout:
        exhaust_phase(root, case, owner, guard, child, helper, trace)
    if case == "reap-owner":
        lose_owner_during_drain(root, owner, guard, child, trace)
    if case in pending_helper:
        wait_for(lambda: state(guard) == "T")
        assert owner.poll() is None and children(guard) == {helper} and not zombie(helper)
        assert os.getpgid(helper) == child and not Path(f"/proc/{child}").exists()
        trace["pendingMono"] = mono_ms()
        if case == "pending-owner":
            kill_owner(owner)
            trace["ownerGoneMono"] = mono_ms()
            assert children(os.getpid()) == {guard} and state(guard) == "T"
            assert children(guard) == {helper} and not zombie(helper) and not (root / "lost").exists()
        trace["cleanupResumedMono"] = mono_ms()
        os.kill(guard, signal.SIGCONT)
    if case == "reap-file":
        delay_required_body(root, guard, trace)
    if case in {"terminal-hang", "reap-file-post"}:
        scheduling_gap(root, "capping", "resume-cap", trace)
    if case == "terminal-gap":
        scheduling_gap(root, "between-clocks", "resume-sample", trace)
    if case in {"cancel-epipe", "cancel-gap"}:
        assert int(wait_data(root / "checking")) < deadline
        cancel(root, 1)
        trace["requestMono"] = mono_ms()
        if case == "cancel-epipe":
            wait_for(lambda: (root / "sent-2").exists())
            assert not (root / "interruption").exists() and owner.poll() is None
            cancel(root, 1)
        (root / "resume-check").touch()
        if case == "cancel-gap":
            scheduling_gap(root, "between-clocks", "resume-sample", trace)
            wait_data(root / "delivered-at")
            cancel(root, 1)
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
    elif case == "start-epipe":
        discarded = int((root / "discarded").read_text())
        assert received == start[:16] and discarded > 0 and len(received) + discarded == int(offset)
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
    expected = {"no-drain": "Pending", "cancel-epipe": "Failed"}.get(case, "Sent" if case in relayed else "None")
    assert facts["delivery"] == f"Delivery.{expected}"
    retries = int(facts["deferred"]) - int(case == "eintr")  # injected EINTR isn't a syscall
    assert int(facts["cancelWrites"]) == retries + int(case in relayed or case == "cancel-epipe")
    if case in broken_stdin:
        request, = decode((root / "request").read_bytes())
        assert (root / "authorized").read_bytes() == b"1"
        assert request == dict(protocol="wharfie.activity", protocolVersion=1, type="cancel", attemptId="attempt-1",
                               reason=dict(code="stop", name="Cancel", message="stop", details={}))
        assert retries == 0
    if case in relayed:
        assert int(facts["cancelResult"]) == (root / "request").stat().st_size
        assert (root / "relayed").read_bytes() == (root / "request").read_bytes()
        if case not in {"ignore", "cap"}:
            assert (root / "delivered").read_bytes() == (root / "request").read_bytes()
    else:
        assert int(facts["cancelResult"]) == {"cancel-epipe": -32, "no-drain": -11}.get(case, 0)
        assert not (root / "delivered").exists()
    output = (root / "stdout.bin").read_bytes()
    assert len(output) == int(facts["bytes"]) <= 2097161
    if (root / "file").exists():
        assert output == (root / "stdout.file").read_bytes()
    if case == "late-pipe":
        assert output.endswith(b"\0\xfftail")
        output = output[:-6]
    if case in queued | late_owner | {"sample-gap", "late-file", "cancel-epipe"}:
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
        assert (facts["logged"] == "true") == (case not in {"late-log", "late-file"})
        if case in {"late-log", "altered", "cancel-gap"}:
            assert not rest and facts["terminal"] == "false"
            return len(received)
        terminal, = rest
        assert terminal["sequence"] == 2 and terminal["attemptId"] == "attempt-1"
        expected = "cancelled" if case in cancelled else "completed"
        if case == "cancel-epipe":
            assert terminal["type"] == "cancelled" and terminal["error"] == request["reason"]
        elif case in {"deadline", "sample-gap"}:
            assert terminal == dict(protocol="wharfie.activity", protocolVersion=1, type="deadline-exceeded",
                                    attemptId="attempt-1", sequence=2,
                                    error=dict(code="expired", name="Deadline", message="expired", details={}))
        else:
            assert terminal["type"] == expected
    return len(received)


def check_collection(root, case, facts, helper, trace):
    # The final cleanup pass reports its own physical statuses. It
    # cannot substitute for timely reap, group absence or authoritative EOF.
    swept = case in stop_reap
    pending = case in pending_helper
    count = 1 + bool(helper)
    late_reaps = count if swept else int(pending)
    assert int(facts["reaped"]) == count - late_reaps
    assert int(facts["helperStatus"]) == (9 if helper and not swept and not pending else -1)
    assert int(facts["cleanupReaped"]) == late_reaps
    assert int(facts["cleanupStatus"]) == (0 if swept else -1)
    assert int(facts["cleanupHelperStatus"]) == (9 if helper and late_reaps else -1)
    assert facts["cleanupComplete"] == str(case in unknown_exit).lower()
    assert facts["cleanupPending"] == str(pending).lower()
    assert int(facts["cleanupTarget"]) == (helper if pending else 0)
    assert (int(facts["cleanupSignalMono"]) > 0) == pending
    assert int(facts["killResult"]) in ((-22,) if pending else (0, -3))
    assert (facts["empty"] == "true") == (case not in unknown_exit)

    reap, drain, drained = (int(facts[key]) for key in ("reapMono", "drainMono", "drainedMono"))
    for phase, start, end, delayed in (("reap", reap, drain, reap_timeout), ("drain", drain, drained, drain_timeout)):
        if case in delayed:
            paused, resumed = trace[f"{phase}PausedMono"], trace[f"{phase}ResumedMono"]
            assert start <= paused <= resumed - 2050 and resumed <= end <= start + 2800
        elif phase == "reap" and pending:
            assert 2000 <= end - start <= 2750
            assert drained <= trace["pendingMono"] <= trace["cleanupResumedMono"]
            assert trace["cleanupResumedMono"] <= int(facts["cleanupSignalMono"]) <= trace["finishedMono"]
            if case == "pending-owner":
                assert trace["pendingMono"] <= trace["ownerGoneMono"] <= trace["cleanupResumedMono"]
            else:
                assert int(facts["cleanupSignalMono"]) <= trace["waitedMono"]
        else:
            assert 0 <= end - start < 2000
    parked = trace["ownerResumedMono"] - trace["ownerPausedMono"] if case == "late-owner-empty" else 0
    if case == "owner-zombie":
        parked = trace["ownerResumedMono"] - trace["guardZombieMono"]
    assert 0 <= trace["finishedMono"] - drained - parked < 1000
    if case not in unknown_exit | drain_timeout:
        return
    rejected = case in {"reap-cap", "late-read"}
    assert facts["ended"] == facts["valid"] == "false"
    assert facts["invalid"] == ("true" if rejected else "false")
    assert facts["terminal"] == ("false" if rejected else "true")
    if case not in queued:
        return
    original = trace["beforeWaitStopMono"]
    exited, stop, terminal = (int(facts[key]) for key in ("exitMono", "stopMono", "terminalMono"))
    assert original == int(facts["originMono"]) + (2000 if case == "reap-cap" else 15000)
    assert trace["beforeWaitMono"] <= trace["replyMono"] <= trace["zombieMono"] <= exited <= reap < original
    if rejected:
        assert stop == original and terminal == 0 and not (root / "terminal").exists()
        if case == "reap-cap":
            assert stop <= drain  # watchdog expired even before the first drain read
        else:
            assert drain + 2000 <= drained < stop  # only the read budget expired
        return
    assert drain <= terminal <= drained and terminal < drain + 2000
    assert terminal < stop == min(original, terminal + 5000)
    assert int((root / "terminal").read_text()) == int(facts["terminalAt"]) < int(facts["deadline"])
    if case == "reap-file":
        assert drain <= trace["headerMono"] <= trace["pausedMono"] <= trace["resumedMono"] - 1500
        assert reap + 3000 < trace["resumedMono"] <= terminal < drain + 2000
        assert int(facts["bytes"]) == trace["bodyOffset"] + trace["bodyBytes"]
        assert terminal - reap >= 3550
    if case == "reap-file-post":
        assert terminal <= trace["pausedMono"] <= trace["resumedMono"] - 1500
        assert trace["resumedMono"] <= drained and drained - reap >= 3550
    if case == "reap-owner":
        assert terminal <= trace["pausedMono"] <= trace["ownerGoneMono"] <= trace["resumedMono"] <= drained
        assert int(facts["terminalAt"]) <= int((root / "lost").read_text())


def check_evidence(root, case, child, helper, deadline, trace):
    facts = dict(pair.split("=") for pair in (root / "evidence").read_text().split())
    assert int(facts["pid"]) == child and int(facts["deadline"]) == deadline
    check_collection(root, case, facts, helper, trace)
    assert (facts["lost"] == "true") == (case in orphans)
    assert (facts["badRequest"] == "true") == (case == "altered")
    assert int(facts["status"]) == {
        "watchdog": 9, "stuck": 9, "ignore": 9, "oversize": 15, "nonzero": 17 << 8,
        "crossed": 15, "trailing": 15, "late": 15, "cap": 9,
        "after-cancel": 15, "terminal-hang": 15, "terminal-gap": 15, "cancel-gap": 15,
        "start-epipe": 9, "cancel-epipe": 9,
        "no-drain": 15, "altered": 15, "late-log": 15,
    }.get(case, -1 if case in stop_reap else 0), facts
    at, term, kill = (int(facts[key]) for key in ("at", "term", "kill"))
    origin, stop, exited, forced, accepted = (
        int(facts[key]) for key in ("originMono", "stopMono", "exitMono", "termMono", "interruptMono"))
    assert 0 < origin < stop <= origin + (30000 if case == "watchdog" else 15000)
    assert (forced > 0) == bool(term) == (exited == 0)
    reap = int(facts["reapMono"])
    assert origin <= (forced or exited) <= reap < (forced or exited) + 1000
    if case in relayed or case in {"no-drain", "cancel-epipe"}:
        assert facts["interruption"].endswith("Cancel") and 0 < at < deadline
        if case != "cap":
            assert stop == accepted + 5000
        if case == "publication":
            assert trace["retryMono"] <= accepted and facts["deferred"] == "0"
        if case in {"cancel-epipe", "cancel-gap"}:
            assert trace["requestMono"] <= accepted and facts["deferred"] == "0"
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
    if case in {"stuck", "ignore", "after-cancel", "no-drain", "start-epipe", "cancel-gap"}:
        # The wall sample follows the monotonic anchor, possibly after a
        # deschedule. Only monotonic time supplies the full lower bound.
        assert at <= term <= (deadline if case in expired else at) + 5750
        assert 0 <= forced - stop <= 750
    elif case == "cap":
        assert stop == origin + 2000 and 0 <= forced - stop <= 1000 and forced < accepted + 5000
    elif case in terminal_stall:
        observed = int(facts["terminalMono"])
        assert origin <= trace["proceedMono"] <= observed <= trace["pausedMono"]
        assert trace["pausedMono"] + 1500 <= trace["resumedMono"] < stop
        assert stop == observed + 5000 and 0 <= forced - stop <= 750
        assert forced <= trace["pausedMono"] + 5750 and 0 <= term - int(facts["terminalAt"]) <= 5750
    elif case == "watchdog":
        assert stop == origin + 30000 and 0 <= forced - stop <= 2000 and kill < deadline
    elif case in {"crossed", "late", "late-log"}:
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
        assert 0 <= term - at < 1500
    elif case == "cancel-epipe":
        # Fatal transport failure, not an unresponsive delivered cancel.
        assert 0 <= forced - accepted < 1500 and forced < stop
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
    elif case in ("oversize", "trailing", "altered"):
        assert 0 < term < deadline
    else:
        assert term == 0
    if case in {"cancel-gap", "terminal-gap"}:
        anchor, wall = (accepted, at) if case == "cancel-gap" else (observed, int(facts["terminalAt"]))
        assert anchor <= trace["pausedMono"] <= trace["resumedMono"] - 1500
        assert trace["resumedMono"] < stop <= forced <= trace["pausedMono"] + 5750
        assert trace["resumedAt"] <= wall <= term < wall + 4500
    if case in late_raw:
        assert trace["zombieMono"] <= trace["expiryMono"] <= exited <= accepted
        assert facts["invalid"] == "true" and facts["terminal"] == "false"
        assert not (root / "terminal").exists()
    if term:
        assert 90 <= kill - term < 1000 and 90 <= reap - forced < 1000
    valid = eligible | late_owner | {"unknown", "finish", "between", "cancel", "full-cancel", "queued-eof"}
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
    if case in terminal_stall | {"after-cancel", "unacknowledged", "guard-first"}:
        assert facts["terminal"] == "true" and facts["valid"] == "false"
    if case in {"finish", "between", "unacknowledged"}:
        assert facts["terminal"] == "true" and int((root / "lost").read_text()) <= kill
    if case not in orphans:
        proof = (root / "observed").read_text()
        expected = "" if case in unknown_exit else "VX" if case in eligible | late_owner else "X"
        assert proof == ("V" if case == "unknown" else expected), (case, proof, facts)
    return facts


def trial(root, case):
    shutil.copyfile(Path(__file__).with_name("activity.py"), root / "activity.py")
    (root / "case").write_text(case)
    flags = {
        "short": short, "file": early | {"file", "unknown-file", "reap-file", "reap-file-post", "late-eof"},
        "watchdog": {"watchdog"}, "cap": {"cap", "late-zero", "reap-cap"},
        "hold-ack": guard_failures | {"unacknowledged", "guard-first"}, "owner-cap": primary_timeout | {"late-guard"},
        "stop-primary": {"owner-zombie"}, "stop-secondary": secondary_timeout, "stop-adopt-start": {"owner-cap-sweep"},
        "stop-owner-wait": {"late-guard"}, "stop-adopt": {"adopt-gap"}, "stop-adopt-empty": {"late-owner-empty"},
        "hold-start": {"released", "expired-write", "expired-release", "expired-launch", "queued-s", "queued-eof",
                       "late-file"},
        "hold-launch": {"expired-launch"}, "hold-wait": {"queued-s", "queued-eof", "late-file"}, "hold-zero": late_zero,
        "withhold-exit": {"unknown"}, "inconclusive": inconclusive, "inject-eintr": {"eintr"},
        "hold-publication": {"publication"}, "hold-accept": {"late", "altered", "sample-gap", "cancel-gap", "cancel-epipe"},
        "hold-log": queued, "stop-reap": stop_reap, "stop-group": {"late-group"},
        "stop-read": {"late-read"}, "stop-eof": {"late-eof"}, "sample-gap": {"sample-gap", "cancel-gap"},
        "hold-body": {"reap-file"}, "hold-cap": {"terminal-hang", "reap-owner", "reap-file-post"},
        "hold-terminal-clock": {"terminal-gap"}, "fail-group-kill": pending_helper, "stop-cleanup": pending_helper,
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
        assert not (root / "observed").exists() and not (root / "owner-evidence").exists()
        trace.update(decision="absent", proof=None)
    elif case in guard_failures:
        trace.update(settlement(root, owner, start="Written", notice=1 if case in forced_guard else -32,
                                status=9, adopted=2, timeout=7))
        if case in forced_guard:
            trace["settledMono"] = mono_ms()
            assert trace["resumeOwnerMono"] <= trace["waitMono"] <= trace["waitedMono"] - 1500
            if case in secondary_timeout:
                assert trace["waitedMono"] <= trace["guardRetryMono"] <= trace["retryPausedMono"]
                assert trace["retryPausedMono"] <= trace["guardZombieMono"] < trace["guardRetryMono"] + 2000
                assert trace["retryPausedMono"] + 2050 <= trace["retryResumedMono"] <= trace["adoptMono"]
                assert trace["adoptMono"] <= trace["guardRetryMono"] + 2800
                assert 0 <= trace["settledMono"] - trace["checkedMono"] < 1000
            else:
                assert 1500 <= trace["settledMono"] - trace["resumeOwnerMono"] < 6000
        assert not (root / "ack").exists()
        assert not trace["proof"] and not (root / "evidence").exists()
        assert (root / "received").read_bytes() == frame
    else:
        trace.update(settlement(root, owner, start="Abandoned" if case in abandoned else "Written",
                                notice=-32 if case == "guard-first" else 1,
                                broken=case == "start-epipe",
                                decision="ELIGIBLE" if case in eligible else "BLOCKED",
                                timeout=38 if case == "watchdog" else 15))
    trace["finishedMono"] = mono_ms()
    if case == "owner-cap-sweep":
        assert trace["adoptStartMono"] == trace["adoptMono"]
    if case in {"adopt-gap", "late-owner-empty", "owner-cap-sweep"}:
        assert trace["adoptMono"] <= trace["ownerPausedMono"] <= trace["ownerResumedMono"] - 2050
        assert trace["ownerResumedMono"] <= trace["checkedMono"] <= trace["adoptMono"] + 2800
        assert 0 <= trace["finishedMono"] - trace["checkedMono"] < 1000
    assert (root / "init").read_text().splitlines() == [str(child)]
    quiescent(root, owner.pid, guard, child, *([helper] if helper else []),
              retained=case in unknown_exit or case in guard_failures)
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
    if case in {"late-guard", "owner-zombie"}:
        assert trace["waitMono"] <= trace["ownerPausedMono"] <= trace["proceedMono"]
        if case == "late-guard":
            assert trace["ownerPausedMono"] + 1550 <= trace["proceedMono"]
        else:
            assert trace["guardZombieMono"] < trace["waitMono"] + 1500
            assert trace["ownerPausedMono"] + 1550 <= trace["ownerResumedMono"]
        assert trace["proceedMono"] <= int(facts["terminalMono"]) <= int(facts["drainedMono"]) <= trace["guardZombieMono"]
        assert trace["guardZombieMono"] <= trace["ownerResumedMono"] <= trace["waitedMono"] < trace["waitMono"] + 2500
    if case == "late-owner-empty":
        assert int(facts["drainedMono"]) <= trace["waitedMono"] <= trace["adoptMono"]
    received = check_wire(root, case, facts, frame)
    if case in {"full-cancel", "no-drain"}:
        trace.update(queuedAtAck=int((root / "full").read_text()))
    if case == "full-cancel":
        trace.update(drainAt=int((root / "drain").read_text()))
    if case in late_zero:
        trace.update(beforeWaitMono=int((root / "before-wait").read_text().split()[0]))
    for name, field in (("delivered-at", "cancelDeliveredAt"), ("deferred", "deferredErrno"), ("discarded", "discarded"),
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
                     "pipe", "file", "ignored-chld", "guard-first", "guard-death", "owner-cap",
                     "owner-cap-gap", "owner-cap-sweep", "owner-zombie", "late-guard", "adopt-gap", "late-owner-empty",
                     "queued-s", "queued-eof",
                     "released", "partial", "partial-live", "start-epipe", "cancel-epipe", "unacknowledged",
                     "full-cancel", "eintr", "altered",
                     "publication", "between", "finish", "cancel", "crossed", "deadline", "late",
                     "expired-release", "expired-launch", "expired-write", "leftover", "unknown", "unknown-group",
                     "unknown-pipe", "unknown-file", "reap-pipe", "reap-file", "reap-file-post", "reap-owner", "reap-cap",
                     "pending-helper", "pending-owner",
                     "late-group", "late-read", "late-eof", "late-pipe", "late-file",
                     "sample-gap", "cancel-gap", "terminal-gap",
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
