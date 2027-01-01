"""Fresh roots for interrupted transactions and stale, still-live owners."""
import os
import signal
import time

from boundaries import replace
from contract import require, same
from processes import until, wall
from schedules import blocked, waiting
from trial import HISTORY, NEGATIVE, fresh


def preparation(t, change):
    t.admit()
    worker = t.acquire(cuts=[t.cut("prepared", t.epoch + 1)])
    t.hit(worker)
    t.inspect()
    if change:
        handler = t.stage / "handler"
        original = handler.read_bytes()
        replace(handler, original + b"\0")
        worker.resume()
        t.stop(worker, 6, "INTEGRITY")
        replace(handler, original)
    else:
        worker.resume(inject="IO")
        t.stop(worker, 6, "IO")
    t.inspect()
    t.note("unstarted", exit=6)


def claimed(t):
    t.admit()
    old = t.epoch + 1
    worker = t.acquire(cuts=[t.cut("claimed", old, t.ids.attempt(0))])
    t.hit(worker)
    t.check(t.authority, HISTORY[:2], [t.admission, old])
    t.kill(worker)
    t.observer.wait(lambda: not t.observer.live, until())
    t.inspect()
    new = old + 1
    worker = t.acquire(takeover=True, cuts=[
        t.cut("prepared", new), t.cut("wait-committed", new, t.ids.attempt(0, 2))])
    t.hit(worker)
    prefix = HISTORY[:2] + ["ABANDONED"]
    t.check(t.authority, prefix, [t.admission, old, new])
    t.inspect()
    worker.resume()
    t.hit(worker)
    t.check(t.authority, prefix + HISTORY[1:4], [t.admission, old]+[new]*4, [0])
    t.inspect()
    worker.resume()
    t.drain(worker)


def observe_blocked(t, worker):
    epoch = t.epoch
    result = t.progress("UNCERTAIN", until())
    t.check(t.authority, NEGATIVE, [t.admission, epoch-1, epoch-1, epoch], [0])
    same(result, t.history.inspect(t.authority), "abandoned")
    t.mark("inspect-blocked")
    watch_blocked(t, worker)


def watch_blocked(t, worker):
    end = until()
    while time.monotonic() < end:
        t.inspect()
        require(worker.proc.returncode is None, "blocked-alive")
        time.sleep(.15)
    t.mark("watch-no-retry")
    t.drain(worker)
    blocked(t)


def lost_delivery(t, boundary):
    t.admit()
    epoch = t.epoch + 1
    worker = t.acquire(cuts=[t.cut(boundary, epoch, t.ids.attempt(0))])
    t.hit(worker)
    snapshot = t.snapshot()
    t.history.check(snapshot, t.authority, NEGATIVE[:3], [t.admission, epoch, epoch])
    require(not (t.witness / "entries").stat().st_size, "entry-before-delivery")
    if boundary == "started":
        require(not t.observer.apps, "initialization-before-release")
    t.kill(worker)
    if boundary != "started":
        app, = t.observer.apps
        require(app.pid in t.observer.live and app.parent in t.observer.live
                and os.getpgid(app.pid) == app.group == app.pid, "partial-group")
        os.killpg(app.group, signal.SIGKILL)
        t.mark("kill-group")
    t.observer.wait(lambda: not t.observer.live, time.monotonic()+5, "guard-watchdog")
    t.mark("confirm-exit")
    t.interruption = boundary
    t.inspect()
    t.mark("inspect-abandoned")
    observe_blocked(t, t.acquire(takeover=True))


def guard_completion(t, delayed):
    t.admit()
    gate = t.witness / "hold-entry"
    gate.touch(0o600)
    old = t.acquire()
    epoch = t.epoch
    t.observer.wait(lambda: (t.witness / "synced").stat().st_size > 0, until())
    t.check(t.authority, NEGATIVE[:3], [t.admission, epoch, epoch], [0], held=True)
    app, = t.observer.apps
    if delayed:
        successor = t.acquire(takeover=True)
        require(old.proc.returncode is None, "stale-owner-alive")
        result = t.progress("UNCERTAIN", until())
        t.check(t.authority, NEGATIVE, [t.admission, epoch, epoch, epoch+1], [0], held=True)
        same(result, t.history.inspect(t.authority), "delayed-reporter")
    else:
        t.kill(old)
        require(app.parent in t.observer.live and app.pid in t.observer.live, "guard-survival")
    gate.unlink()
    t.note("guard-release")
    t.observer.wait(lambda: app.parent in t.observer.exits, until())
    t.interruption = "guard-finished"
    t.observer.stopped(app, 0)
    if delayed:
        t.stop(old, 4, "STALE_EPOCH")
        watch_blocked(t, successor)
    else:
        t.inspect()
        successor = t.acquire(takeover=True)
        observe_blocked(t, successor)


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
    t.write("B")
    due = t.history.timer["dueAtUnixMs"]
    if live and after:
        contender = t.command("takeover", epoch=epoch, clock=due+1,
                              cuts=[t.cut("takeover-observed", epoch)])
        t.hit(contender, clock=due+1)
        require(not contender.out, "takeover-before-lock")
    old.resume(due)
    t.hit(old, clock=due)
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
    if not live:
        t.kill(old)
        t.observer.wait(lambda: not t.observer.live, until())
        t.inspect()
    new = epoch + 1
    # Observe the successful takeover *before* allowing the paused writer to
    # try its original decision. No stale lock is held across this barrier.
    if live and after:
        contender.resume(due+1)
        worker = t.receipt(contender, "takeover")
    else:
        worker = t.acquire(takeover=True, clock=due+1)
    if live:
        same(t.snapshot()["authority"], t.authority, "winner-authority")
        require(old.proc.returncode is None, "stale-owner-alive")
        old.resume(due)
        t.stop(old, 4, "STALE_EPOCH")
        t.note("stale-refused", exit=4)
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
    t.output()
    t.drain(worker)


def recovery_checks(config):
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
    for delayed in ((False,) if config.release else (False, True)):
        case = "stale-owner-01" if delayed else "guard-01"
        with fresh(config, case, "delayed-reporter" if delayed else "owner-finish") as t:
            guard_completion(t, delayed)
            yield t.trace()
