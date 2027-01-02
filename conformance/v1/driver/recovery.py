"""Fresh roots for interrupted transactions and stale, still-live owners."""
from contextlib import closing, nullcontext
import os
from pathlib import Path
import signal
import time

from boundaries import replace
from contract import SCHEDULES, TRIALS, WATCHDOG, canonical, require, same
from processes import EntryAudit, ReceiptReads, compose, thread_group, until, wall
from schedules import Transcripts, blocked, waiting
from trial import HISTORY, NEGATIVE, auth, contents, fresh


def prepared_exit(t, pid, end):
    # Keep pumping through the guard's own EOF/exit; worker stream EOF
    # need not be the last event. Never grant a second watchdog after stop.
    t.observer.wait(lambda: pid in t.observer.exits and not t.observer.live
                    and not os.path.exists(f"/proc/{pid}"),
                    end, "prepared-guard-exit")
    require(not t.observer.apps, "initialization-before-release")


def preparation(t, change):
    t.admit()
    ready = t.stable()
    journals = contents(t.witness)
    worker = t.acquire(cuts=[t.cut("prepared", t.epoch + 1)])
    t.hit(worker)
    guard = t.observer.prepared(worker)
    # The first post-ACK read might already include an illicit claim.
    # Only acquisition may distinguish this cut from the offline receipt.
    prepared = t.snapshot()
    same(prepared, dict(ready, authority=prepared["authority"]), "preparation-ready")
    t.check(t.authority, HISTORY[:1], [t.admission], snapshot=prepared)
    t.inspect(before=prepared)
    require(t.observer.prepared(worker) == guard, "prepared-guard")
    if change:
        handler = t.stage / "handler"
        original = handler.read_bytes()
        replace(handler, original + b"\0")
        t.mark("substitute-handler")
        try:
            end = until()
            worker.resume()
            t.stop(worker, 6, "INTEGRITY")
            t.mark("integrity-exit")
        finally:
            replace(handler, original)
        t.mark("restore-handler")
    else:
        end = until()
        worker.resume(inject="IO")
        t.mark("fail-prepare")
        t.stop(worker, 6, "IO")
        t.mark("io-exit")
    prepared_exit(t, guard, end)
    same(t.inspect(), prepared, "preparation-ready")
    require(contents(t.witness) == journals, "preparation-journal")
    t.mark("inspect-ready", exit=6)


def claimed(t):
    t.admit()
    old = t.epoch + 1
    worker = t.acquire(cuts=[t.cut("claimed", old, t.ids.attempt(0))])
    t.hit(worker)
    guard = t.observer.prepared(worker)
    t.check(t.authority, HISTORY[:2], [t.admission, old])
    t.mark("after-claim")
    end = until()
    t.kill(worker)
    prepared_exit(t, guard, end)
    t.inspect()
    t.mark("inspect-claimed")
    new = old + 1
    clock = t.history.schedule = wall()
    worker = t.acquire(takeover=True, clock=clock, cuts=[
        t.cut("prepared", new), t.cut("wait-committed", new, t.ids.attempt(0, 2))])
    t.hit(worker, clock=clock)
    successor = t.observer.prepared(worker)
    prefix = HISTORY[:2] + ["ABANDONED"]
    t.check(t.authority, prefix, [t.admission, old, new])
    t.inspect()
    t.mark("check-requeue")
    worker.resume(clock)
    t.hit(worker, clock=clock)
    require(len(t.observer.apps) == 1 and t.observer.apps[0].parent == successor, "prepared-guard")
    t.check(t.authority, prefix + HISTORY[1:4], [t.admission, old]+[new]*4, [0])
    t.inspect()
    t.mark("wait-committed")
    worker.resume(clock)
    t.drain(worker)


def observe_blocked(t, worker, *, live=False, held=False):
    epoch = t.epoch
    previous = epoch if live else epoch-1
    t.history.live_failure = live
    result = t.progress("UNCERTAIN", until())
    t.check(t.authority, NEGATIVE, [t.admission, previous, previous, epoch], [0],
            held=held, killed=not held)
    same(result, t.history.inspect(t.authority), "abandoned")
    require(worker.proc.returncode is None, "blocked-alive")
    t.mark("inspect-blocked")


def watch_blocked(t, worker):
    end = until()
    while time.monotonic() < end:
        t.inspect()
        require(worker.proc.returncode is None, "blocked-alive")
        time.sleep(.15)
    t.mark("watch-no-retry")
    t.drain(worker)
    blocked(t)


def ordered_receipts(t):
    """Hold each acquisition line until a private read finds its epoch.

    Install this only where no clock bounds the command's reply, since the
    read delays it. The order within an engine is the same in every trial.
    """
    def committed(worker):
        authority = t.snapshot()["authority"]
        require(authority is not None and authority["epoch"] == t.epoch+1
                and authority["state"] == "ACTIVE", "acquisition-commit")

    t.observer.check_receipt = committed


def lost_delivery(t, boundary):
    t.admit()
    ordered_receipts(t)
    (t.witness / "observe-header").touch(0o600)
    t.observer.watch_input = boundary != "started"
    epoch = t.epoch + 1
    worker = t.acquire(cuts=[t.cut(boundary, epoch, t.ids.attempt(0))])
    t.hit(worker)
    snapshot = t.snapshot()
    t.history.check(snapshot, t.authority, NEGATIVE[:3], [t.admission, epoch, epoch])
    require(not (t.witness / "entries").stat().st_size, "entry-before-delivery")
    if boundary == "started":
        require(not t.observer.apps, "initialization-before-release")
        guard = t.observer.prepared(worker)
    else:
        expected = b"\0\0" if boundary == "mid-header" else b""
        t.observer.wait(lambda: (t.witness / "header").stat().st_size == 1, until(), "held-reader")
        t.observer.delivery(expected)
    t.mark(t.trial)
    end = time.monotonic()+5
    t.kill(worker)
    if boundary == "started":
        prepared_exit(t, guard, end)
    else:
        app, = t.observer.apps
        require(app.pid in t.observer.live and app.parent in t.observer.live
                and os.getpgid(app.pid) == app.group == app.pid, "partial-group")
        t.observer.delivery(expected)
        os.killpg(app.group, signal.SIGKILL)
        t.mark("kill-group")
        t.observer.wait(lambda: not t.observer.live, time.monotonic()+5, "guard-watchdog")
        t.observer.delivery(expected, final=True)
        t.note("delivery", bytes=len(expected), ownerReaped=True, groupReaped=True)
    t.mark("confirm-exit")
    require((t.witness / "header").read_bytes() == (b"" if boundary == "started" else b"\x01"),
            "delivery-cut")
    t.interruption = boundary
    t.inspect()
    t.mark("inspect-abandoned")
    worker = t.acquire(takeover=True)
    observe_blocked(t, worker)
    watch_blocked(t, worker)


def refuse_stale(t, action):
    recipe = SCHEDULES["probes"]["drain-01"]["interrupted"]["refusals"][action]
    held = recipe["state"] == "ACTIVE"
    same(t.authority, auth(recipe["currentEpoch"], recipe["state"]), "refusal-state")
    require(len(t.history.prefix) == recipe["head"], "refusal-head")
    before = t.stable(held=held)
    journals = contents(t.witness)
    after = t.refuse_owner(before, recipe["command"], recipe["epoch"], "STALE_EPOCH", held=held)
    t.mark(action, refused=recipe["epoch"], exit=4)
    t.inspect(before=after, held=held)
    require(contents(t.witness) == journals, "refusal-journal")
    t.mark("inspect-held" if held else "inspect-ready")


def held(t, boundaries=(), *, helper=False, clock=None, audit=None):
    t.admit()
    ordered_receipts(t)
    if t.case == "drain-01":
        refuse_stale(t, "takeover-idle")
    (t.witness / "hold-entry").touch(0o600)
    t.mark("hold-entry")
    if helper:
        (t.witness / "spawn-helper").touch(0o600)
        t.mark("spawn-helper")
    epoch = t.epoch + 1
    old = t.acquire(cuts=[t.cut(b, epoch, t.ids.attempt(0)) for b in boundaries],
                    clock=clock, audit=audit)
    ready = t.witness / ("helper-ready" if helper else "synced")
    t.observer.wait(lambda: ready.stat().st_size > 0, until(), "entry-ack")
    t.check(t.authority, NEGATIVE[:3], [t.admission, epoch, epoch], [0], held=True)
    t.inspect(held=True)
    app, = t.observer.apps
    if helper:
        child, = t.observer.helpers
        require(child.pid in t.observer.live and child.parent == app.pid and
                os.getpgid(child.pid) == os.getpgid(app.pid) == app.pid, "helper-alive")
    t.mark("helper-ack" if helper else "await-entry")
    return old, app


def remove_gate(t):
    (t.witness / "spawn-helper").unlink(missing_ok=True)
    (t.witness / "hold-entry").unlink()
    t.mark("remove-gate")


def private_evidence(t, app, files, raw, reads=None):
    """Check the guard's own files, by the descriptors pinned at its writes."""
    live = t.observer.caller(app.parent) in t.observer.live
    # A live owner may unlink the pair after its abandonment but need not.
    # A dead one cannot have touched it, so there it must still be linked.
    source = files.match(app, raw, retained=None if live else "guard-evidence")
    files.exit_facts(app, source, raw, withheld=reads is not None,
                     confirmation=reads.confirmation(app, source) if reads else None)
    t.note("guard-evidence", transcript=True, separateExitFacts=True, withheld=reads is not None)


def finish_app(t, app, files=None, reads=None):
    remove_gate(t)
    t.observer.wait(lambda: app.parent in t.observer.exits, until())
    t.interruption = "guard-finished"
    raw = t.history.physical(t.observer, [0])
    if files is not None:
        private_evidence(t, app, files, raw, reads)
    for child in t.observer.helpers:
        require(t.observer.exits.get(child.pid) == 0 and
                t.observer.exit_times[child.pid] <= t.observer.exit_times[app.pid], "helper-exit")
    t.mark("confirm-finish")
    return raw


def guard(t):
    helper = t.trial != "owner-finish"
    withheld = t.trial.endswith("-unconfirmed")
    live = t.trial.startswith("live-")
    stuck = helper and not withheld
    stopped = False
    leaving = set()

    def before_exit(pid, number, args):
        # The command is still running at the syscall that ends its guard.
        # Any thread may make it: exit_group, or the last remaining exit.
        # Only the external judge can see this pause. An early ABANDONED
        # remains observable even if the worker then waits for a real reap.
        nonlocal stopped
        obs = t.observer
        if stopped or not obs.apps or thread_group(pid) != obs.apps[0].parent:
            return
        reporter = obs.apps[0].parent
        if number == 60:
            leaving.add(pid)
            if {int(task.name) for task in Path(f"/proc/{reporter}/task").iterdir()} - leaving:
                return  # another thread still runs the guard
        require(not obs.reading, "reporter-stop")
        at = time.monotonic()
        same(t.snapshot(), started, "live-before-stop")
        obs.judge_holds[reporter] = time.monotonic() - at
        stopped = True

    # An expired guard has no complete evidence to check.
    with (nullcontext() if stuck else closing(Transcripts(t))) as files:
        reads = ReceiptReads(files) if withheld else None
        audit = compose(files, EntryAudit((60, 231), before_exit) if live else None, reads)
        started = None
        worker, app = held(t, ["withhold-exit"] if withheld else [], helper=helper, audit=audit)
        if live:
            started = t.stable(held=True)
        if withheld:
            t.hit(worker)
            t.mark("withhold-exit")
            if live:
                worker.resume()
        if not live:
            # Reap the owner while the application is still held. Its side
            # of the channel is then closed before the guard can finish.
            t.kill(worker)
            require(app.parent in t.observer.live and app.pid in t.observer.live, "guard-survival")
        if stuck:
            child, = t.observer.helpers
            t.mark("watchdog", **t.observer.watchdog(worker, app, child, t.note))
            t.mark("confirm-exit")
        else:
            raw = finish_app(t, app, None if live else files, reads)
        require(not live or stopped, "reporter-stop")
        if live:
            observe_blocked(t, worker, live=True)
            if withheld:
                # Rust reaps its guard before it reads the seal. Until the
                # abandonment is committed, an unread seal proves nothing.
                private_evidence(t, app, files, raw, reads)
    if not live:
        t.inspect(killed=stuck)
        t.mark("inspect-abandoned")
        worker = t.acquire(takeover=True)
        observe_blocked(t, worker)
    if stuck:
        remove_gate(t)
    watch_blocked(t, worker)


def delayed_reporter(t):
    old, app = held(t)
    successor = t.acquire(takeover=True)
    t.observe()
    t.mark("ack-winner")
    observe_blocked(t, successor, held=True)
    require(old.proc.returncode is None, "stale-owner-alive")
    finish_app(t, app)
    t.stop(old, 4, "STALE_EPOCH")
    require(t.observer.exit_times[app.parent] <= t.observer.exit_times[old.proc.pid],
            "stale-supervision")
    t.mark("stale-exit")
    watch_blocked(t, successor)


def stale_binding(t):
    now = t.history.schedule = wall()
    worker, app = held(t, ["reporter-ready", "stale-rejected", "wait-committed"], clock=now)
    remove_gate(t)
    t.hit(worker, clock=now)
    t.observer.stopped(app, 0)
    before = t.stable()
    require(before["runs"][0]["head"] == 3, "reporter-head")
    journals = contents(t.witness)
    t.mark("pause-reporter")
    worker.resume(now, inject=t.trial)
    t.hit(worker, clock=now)
    require(worker.proc.returncode is None and not worker.err and worker.out == worker.line,
            "stale-reporter-alive")
    t.mark("submit-stale", expectedHead=2 if t.trial == "stale-head" else 3,
           expectedEpoch=1 if t.trial == "stale-epoch" else 2, inject=t.trial)
    same(t.stable(), before, "stale-commit")
    t.inspect(before=before)
    require(contents(t.witness) == journals, "stale-journal")
    t.mark("inspect-started")
    worker.resume(now)
    t.mark("resume-reporter")
    t.hit(worker, clock=now)
    waiting(t, t.epoch)
    t.inspect()
    t.mark("wait-committed")
    worker.resume(now)
    t.drain(worker)


def interrupted_drain(t):
    worker, app = held(t)
    for action in ("takeover-older", "drain-older"):
        refuse_stale(t, action)
    drainer = t.request_drain(worker)
    t.mark("request-drain")
    def read_drain():
        snapshot = t.snapshot()
        state = snapshot["authority"]["state"]
        require(state in ("ACTIVE", "DRAINING"), "drain-progress")
        unchanged = state == t.authority["state"]
        t.authority = auth(t.epoch, state)
        t.stable(snapshot=snapshot, held=True, stable=unchanged)
        return canonical(t.history.inspect(t.authority))

    end = until()
    while True:
        before = read_drain()
        view = t.call("inspect", end=end, caller_observes=True)
        after = read_drain()
        require(canonical(view) in (before, after) and not drainer.out and not drainer.err
                and drainer.proc.returncode is None, "drain-progress")
        if view["authority"]["state"] == "DRAINING":
            break
    t.stable(held=True)
    t.mark("inspect-draining")
    drainer.kill()
    t.finish(drainer, expected=-9)
    t.mark("kill-drainer")
    t.kill(worker)
    require(app.parent in t.observer.live and os.getpgid(app.pid) == app.pid, "drain-held")
    os.killpg(app.group, signal.SIGKILL)
    t.mark("kill-group")
    t.observer.wait(lambda: not t.observer.live, time.monotonic()+5, "drain-guard")
    t.observer.stopped(app, -9)
    t.mark("confirm-exit")
    t.inspect(killed=True)
    t.mark("inspect-draining")
    for op, reason, label in [("takeover", "STALE_EPOCH", "wrong-epoch"),
                              ("worker", "OWNER_ACTIVE", "owner-active")]:
        t.call(op, epoch=t.epoch+1, expected=4, error=reason)
        t.mark(label)
        t.inspect(killed=True)
        t.mark("inspect-draining")
    worker = t.acquire(takeover=True)
    observe_blocked(t, worker)
    remove_gate(t)
    watch_blocked(t, worker)


def release_winner(t, worker, due):
    # The closed takeover-acquired hit is the pre-pass barrier, not a
    # decision report. The real scheduler must fail a skipped first turn.
    # Check its externally observable consequences independently at exec.
    t.history.eligible = due+1
    released = time.monotonic()
    worker.resume(due+1)
    t.mark("release-winner")
    t.observer.wait(lambda: len(t.observer.apps) >= 2, worker.begin+WATCHDOG, "dispatch-watchdog")
    launched = t.observer.apps[1]
    require(worker.ack <= released <= t.observer.releases[launched.pid] <= launched.at
            < worker.begin + t.ids.delay/1000, "original-dispatch")
    prefix = t.history.prefix
    same([e["type"] for e in prefix], HISTORY[:7], "takeover-dispatch")
    same([[e["epoch"], e["observedAtUnixMs"]] for e in prefix[4:]],
         [[worker.epoch, due+1]]*3, "takeover-clock")
    t.note("takeover-dispatch", head=len(prefix), execAfterInvokeUs=int((launched.at-worker.begin)*1e6))


def fire_cut(t, *, after, live):
    t.admit()
    epoch = t.epoch + 1
    cut = "fire-committed" if after else "fire-before-commit"
    now = t.history.schedule = wall()
    old = t.acquire(clock=now, cuts=[
        t.cut("wait-committed", epoch, t.ids.attempt(0)), t.cut(cut, epoch)])
    t.hit(old, clock=now)
    waiting(t, epoch)
    t.inspect()
    t.mark("wait-committed")
    t.write("B")
    due = t.history.timer["dueAtUnixMs"]
    if live and after:
        contender = t.command("takeover", epoch=epoch, clock=due+1,
                              cuts=[t.cut("takeover-observed", epoch)])
        t.hit(contender, clock=due+1)
        require(not contender.out, "takeover-before-lock")
        t.mark("pause-takeover")
    old.resume(due)
    t.mark("set-due")
    t.hit(old, clock=due)
    t.mark("after-fire" if after else ("pause-before-writer" if live else "before-fire"))
    snap = t.snapshot()
    count = len(snap["runs"][0]["events"])
    require((5 <= count <= 7) if after else count == 4, "fire-cut-prefix")
    if count == 7:
        t.interruption = "started"
    steps = [0, 2] if count == 7 else [0]
    prefix, epochs = HISTORY[:count], [t.admission]+[epoch]*(count-1)
    t.check(t.authority, prefix, epochs, steps, snapshot=snap)
    if after:
        require(t.history.timer["firedAtUnixMs"] == due, "committed-fire-clock")
        require(len({event["transaction"] for event in t.history.prefix[4:]}) == 1, "fire-transaction")
    if not live:
        t.kill(old)
        t.observer.wait(lambda: not t.observer.live, until())
        t.inspect()
        t.mark("inspect-fired" if after else "inspect-wait")
    new = epoch + 1
    # Observe the successful takeover *before* allowing the paused writer to
    # try its original decision. No stale lock is held across this barrier.
    if live and after:
        t.mark("ack-winner")
        contender.resume(due+1)
        t.mark("resume-takeover")
        worker = t.receipt(contender, "ack-takeover")
    else:
        if live:
            journals = contents(t.witness)
        cuts = [t.cut("takeover-acquired", new)] if live else []
        worker = t.acquire(takeover=True, cuts=cuts, clock=due+1)
    if live:
        if not after:
            t.mark("ack-winner")
            require(worker.control_ms is None or worker.receipt_ms <= worker.control_ms,
                    "takeover-before-ack")
            t.hit(worker, clock=due+1, end=worker.begin+WATCHDOG)
            t.mark("pause-winner")
            # Only the authority changes. E must see the original head
            # when it loses, not an already consumed timer.
            unchanged = t.inspect(before=waiting(t, epoch))
            same(unchanged, dict(snap, authority=unchanged["authority"]), "takeover-wait")
            require(contents(t.witness) == journals, "takeover-journal")
        else:
            t.observe()
        require(old.proc.returncode is None, "stale-owner-alive")
        old.resume(due)
        t.mark("resume-old" if after else "resume-loser")
        t.stop(old, 4, "STALE_EPOCH")
        t.mark("stale-exit", exit=4)
        if not after:
            same(t.inspect(), unchanged, "loser-mutation")
            require(contents(t.witness) == journals and worker.proc.returncode is None and
                     not worker.err and worker.out == worker.line, "loser-journal")
            t.mark("check-wait", head=4, epoch=new, entries=1)
            release_winner(t, worker, due)
    if count in (6, 7):
        prefix = prefix + ["ABANDONED"]
        epochs.append(new)
    if count == 7:
        result = t.progress("UNCERTAIN", until())
    else:
        next_event = min(5, count)
        prefix += HISTORY[next_event:]
        epochs += [new]*(8-next_event)
        result = t.progress("COMPLETED", until())
    t.check(t.authority, prefix, epochs, [0, 2])
    require(t.history.timer["firedAtUnixMs"] == (due if after else due+1), "fenced-fire")
    same(result, t.history.inspect(t.authority), "fire-recovery")
    t.mark("check-fired-prefix" if after else "await-terminal")
    t.output()
    t.drain(worker)


def recovery_checks(config):
    with fresh(config, "drain-01", "interrupted") as t:
        interrupted_drain(t)
        yield t.trace()
    with fresh(config, "stale-owner-01", "delayed-reporter") as t:
        delayed_reporter(t)
        yield t.trace()
    if not config.release:
        for trial in ("prepare", "substitution", "claimed"):
            with fresh(config, "pre-start-01", trial) as t:
                if trial == "claimed":
                    claimed(t)
                else:
                    preparation(t, trial == "substitution")
                yield t.trace()
        for trial, cut in [("before-release", "started"), ("before-delivery", "released"),
                           ("mid-header", "mid-header")]:
            with fresh(config, "lost-start-01", trial, name="lost-start") as t:
                lost_delivery(t, cut)
                yield t.trace()
        for live in (False, True):
            case = "stale-owner-01" if live else "timer-consumed-01"
            for after in (False, True):
                trial = ("takeover-first", "fire-first") if live else ("before-fire", "after-fire")
                with fresh(config, case, trial[after]) as t:
                    fire_cut(t, after=after, live=live)
                    yield t.trace()
        for trial in TRIALS["cases"]["stale-owner-01"]["instrumented"]:
            if not trial.startswith("stale-"):
                continue
            with fresh(config, "stale-owner-01", trial) as t:
                stale_binding(t)
                yield t.trace()
    trials = ["owner-finish", "owner-stuck", "live-watchdog"]
    if not config.release:
        trials += ["owner-exit-unconfirmed", "live-exit-unconfirmed"]
    for trial in trials:
        with fresh(config, "guard-01", trial) as t:
            guard(t)
            yield t.trace()
