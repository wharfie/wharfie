"""Concrete first-proof orders. Every cut is a real live-process boundary."""
from contextlib import closing
import os
from pathlib import Path
import signal
import socket
import stat
import time

from contract import (MANIFEST, VERIFICATION, WATCHDOG, Violation, canonical, decoded, frames,
                      integer, measured, packed, require, same, sha)
from processes import (Command, FileHistory, FileInputs, LaunchAudit, accepted_bytes, buffers,
                       int32, opened, thread_group, until, wall)
from private_facts import attached_exit, check_store, exit_record, file_key, pin_store
from trial import HISTORY, NEGATIVE, contents, correlate, sync_dir

OFFSETS = {"due-minus-one": -1, "due": 0, "due-plus-one": 1}


def clock_step(delay):
    """Most that two readings of the clock offset may differ, in nanoseconds.

    This covers the sampling width and a 500 ppm slew over the whole delay.
    """
    return 2_000_000 + delay*500


def due_bounds(due, first, last, delay):
    """Earliest and latest monotonic ms at which host Unix time reaches D.

    D = S+L is exact. An engine's sample is truncated to whole milliseconds,
    and floor(t) >= D is the same as t >= D, so truncation moves neither
    end. Only the correlation of the two clocks is uncertain.
    """
    lo, hi = min(first[0], last[0]), max(first[1], last[1])
    require(hi-lo <= clock_step(delay), "clock-step")
    # Subtract the Unix epoch offset before converting to milliseconds.
    return (due*1_000_000-hi)/1_000_000, (due*1_000_000-lo)/1_000_000


def provably_early(launch, bounds):
    """A grant inside the clock uncertainty can be lawful. Exec is bounded separately."""
    return launch*1000 < bounds[0]


def dispatch(trial, delay, earliest_due, latest_due, invoked, ack, executed):
    require(invoked <= ack <= executed and executed <= max(invoked, earliest_due)+1000*WATCHDOG,
            "dispatch-bracket")
    if trial == "before":
        require(latest_due-delay/2 <= invoked and ack <= earliest_due-delay/4, "takeover-before")
    else:
        require(invoked > latest_due, "takeover-after")
    require(executed >= latest_due and executed-invoked < delay, "original-dispatch")


def invocation(trial, due, delay):
    """Wall time at which to invoke a real takeover, and its margin, in ms.

    `dispatch` uses the worst end of the clock interval. Even the largest
    step that `due_bounds` accepts must leave this target on the right side.
    """
    margin = max(5, clock_step(delay)//1_000_000 + 1)
    return (due - delay//2 if trial == "before" else due) + margin, margin


def sleep_until(target, longest):
    # A sleep follows the monotonic clock. The wall clock can run slower, so
    # one sleep can end before the target.
    while (remaining := target - wall()) > 0:
        require(remaining <= longest, "wall-jump")
        time.sleep(remaining / 1000)


def decisions(trial, samples, due, *, deferred=False):
    require(samples, "decision-count")
    if trial in OFFSETS:
        offsets = MANIFEST["timing"][trial]["passesFromDueMs"]
        same([row[0] for row in samples], [due+n for n in offsets[:1 if deferred else None]],
             "poll-offset")
    else:
        require((samples[0][0] < due) == (trial == "before"), "first-pass")
    last = -1
    for index, row in enumerate(samples):
        at = integer(row[0], "poll-time", 0)
        require(last <= at, "poll-time")
        if not deferred and index == len(samples)-1:
            require(at >= due, "early-fire")
            same(row, [at, due, None, 5], "eligible-poll")
        else:
            require(at < due, "eligible-noop")
            same(row, [at, due, due, None], "wake-target")
        last = at


def check_samples(t, worker, header, due, *, deferred=False, received=None):
    samples = worker.samples
    require(header["timerId"] == t.ids.timer, "poll-identity")
    decisions(t.trial, samples, due, deferred=deferred)
    if t.trial not in OFFSETS:
        require(received is not None and worker.unix_ms <= samples[0][0] <= samples[-1][0] <= received,
                "poll-bracket")
    require(header["nowUnixMs"] == samples[-1][0], "poll-sample")
    t.note("decisions", samples=samples)


def waiting(t, epoch, snapshot=None):
    return t.check(t.authority, HISTORY[:4], [t.admission] + [epoch]*3, [0], snapshot=snapshot)


def completion(t, epoch, snapshot=None):
    return t.check(t.authority, HISTORY, [t.admission] + [epoch]*3 + [t.epoch]*4,
                   [0, 2], snapshot=snapshot)


class Transcripts(FileInputs):
    """Pin guard-written files, even if cleanup wins the race with inspect."""

    def __init__(self, t):
        self.root = t.root.resolve(strict=True)
        self.scratch = None
        self.sources = {}
        super().__init__(t.observer)

    def reject(self, key):
        require(key not in self.bound, "transcript-source")
        self.files[key] = None

    def observe(self, pid, number, args):
        if not self.observer:
            return
        if number not in LaunchAudit.WRITE:
            # Share the input audit's exclusions for truncation, mappings,
            # kernel copies and asynchronous I/O on any alias of the inode.
            return super().observe(pid, number, args)
        worker = self.observer.caller(pid)
        if pid != worker and self.scratch is None and self.observer.apps:
            # The witness must write its initializer while the group is live.
            # Pin the actual cwd before a rename could look like removal.
            app = self.observer.apps[0]
            self.scratch = os.open(f"/proc/{app.pid}/cwd", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            require(os.path.samestat(app.scratch.lstat(), os.fstat(self.scratch)), "scratch-source")
        source = Path(f"/proc/{pid}/fd/{int32(args[0])}")
        info = opened(source, os.stat)
        if not stat.S_ISREG(info.st_mode):
            return
        key = file_key(info)
        if key not in self.files:
            # The launch audit pins all regular files, including worker
            # writes before the guard exists. Never credit a later alias.
            require(len(self.files) < 256, "transcript-files")
            if pid == worker or not source.readlink().is_relative_to(self.root):
                return self.reject(key)
            owner = thread_group(pid)
            if owner == worker or any(app.pid == owner for app in self.observer.apps):
                return self.reject(key)
            require(len(self.sources) < 128, "transcript-files")
            fd = os.open(source, os.O_PATH | os.O_CLOEXEC)
            self.sources[key] = owner, fd
            require(os.path.samestat(info, os.fstat(fd)), "transcript-inode")
            self.files[key] = FileHistory(fd)
        elif self.files[key] is None:
            return
        elif key in self.bound or thread_group(pid) != self.sources[key][0]:
            return self.reject(key)
        history = self.files[key]
        if history.pending or info.st_size != history.length:
            return self.reject(key)
        vectors = buffers(pid, number, args)
        history.pending = True

        def accepted(size):
            history.pending = False
            if size <= 0:
                return
            # Growth by exactly the accepted count proves a contiguous
            # append even with pwrite[v], O_APPEND or a shared file offset.
            length = history.length + size
            if length > VERIFICATION["maxTranscriptBytes"] or os.fstat(history.fd).st_size != length:
                return self.reject(key)
            history.digest.update(accepted_bytes(pid, vectors, size, size))
            history.length = length

        return accepted

    def candidates(self, app, minimum, maximum):
        if self.opaque:
            return
        for key, (owner, fd) in self.sources.items():
            history = self.files[key]
            if owner != app.parent or history is None or history.pending:
                continue
            size = os.fstat(fd).st_size
            if not minimum <= size <= maximum or history.length != size:
                continue
            with open(f"/proc/self/fd/{fd}", "rb", buffering=0) as stream:
                data = stream.read(size+1)
            require(len(data) == size, "transcript-size")
            if history.matches(data):
                yield fd, data

    def retained(self, fd, rule):
        info = os.fstat(fd)
        path = Path(os.readlink(f"/proc/self/fd/{fd}"))
        require(info.st_nlink and path.is_relative_to(self.root) and
                os.path.samestat(info, path.lstat()) and not info.st_mode & 0o077, rule)

    def match(self, app, raw, *, retained=None):
        # A separately retained settlement may contain exactly the same
        # bytes. Only a file written by this launch's guard can be the source.
        require(0 < len(raw) <= VERIFICATION["maxTranscriptBytes"], "transcript-size")
        matches = [fd for fd, data in self.candidates(app, len(raw), len(raw)) if data == raw]
        require(len(matches) == 1, retained or "transcript-source")
        fd, = matches
        require(not os.fstat(fd).st_mode & 0o077, "transcript-private")
        if retained:
            self.retained(fd, retained)
        self.bound.add(file_key(os.fstat(fd)))
        return fd

    def exit_facts(self, app, source, raw, *, withheld, confirmation=None):
        # Accept a guard-written receipt or facts attached to the exact
        # guard-written transcript. Neither can be inferred from waitpid.
        rule = "guard-exit-evidence"
        times = self.observer.exit_times
        live = times.get(self.observer.caller(app.parent), float("inf")) > times[app.parent]
        require(confirmation is None or confirmation.live == live, rule)
        receipts = [fd for fd, data in self.candidates(app, 1, 4096) if fd != source
                    and exit_record(data, withheld=withheld, raw=raw, confirmation=confirmation)]
        if attached_exit(source, app, raw, withheld=withheld):
            receipts.append(source)
        require(len(receipts) == 1, rule)
        if not live:
            # No owner remained to settle, so the evidence must still be there.
            self.retained(receipts[0], rule)
        else:
            # A live owner may already have unlinked it. Identify it only by
            # the descriptor pinned at the guard's own write, never by name.
            require(not os.fstat(receipts[0]).st_mode & 0o077, rule)

    def close(self):
        self.observer = None
        if self.scratch is not None:
            os.close(self.scratch)
            self.scratch = None
        for _, fd in self.sources.values():
            os.close(fd)
        self.sources.clear()
        self.files.clear()


class CaptureClock:
    """Bound the real completion sample before acknowledging the wait."""

    def __init__(self, t, clock):
        self.t = t
        self.read_ms = self.hit_ms = None
        self.offset = None if clock is not None else correlate()
        if self.offset is not None:
            t.observer.on_capture_read = self.read

    def read(self, ms):
        # Each private read is folded before the next one. Freeze its first
        # byte as soon as that fold exposes the timer, even in a poll's
        # pre- or post-read whose public reply still says STARTED.
        if self.t.history.timer is None:
            self.read_ms = ms

    def check(self, worker, public_ms=None):
        if self.offset is None:
            return
        t = self.t
        app, = t.observer.apps
        # At the guard's exit stop the observer has seen the leader exit
        # and verified group disappearance. The guard cannot finish exiting
        # until resumed. A later waitpid on the reporter could race settlement.
        reaped = t.observer.guard_reaped_at[app.pid]
        require(app.at <= t.observer.exit_times[app.pid] <= reaped, "capture-exit")
        final = correlate()
        lo, hi = min(self.offset[0], final[0]), max(self.offset[1], final[1])
        require(self.read_ms is not None, "schedule-observation")
        visible = min(ms for ms in (self.read_ms, self.hit_ms, public_ms) if ms is not None)
        scheduled = t.history.timer["scheduledAtUnixMs"]
        # Compare whole Unix milliseconds, using the latest plausible
        # lower bound; an uncertain offset never buys an earlier sample.
        lower = (int(reaped*1e9) + hi) // 1_000_000
        t.note("schedule-bracket", captureReapedMs=lower, scheduled=scheduled,
               privateMs=self.read_ms, hitMs=self.hit_ms, inspectMs=public_ms,
               firstWaitingMs=visible, uncertaintyUs=(hi-lo)//1000+2001)
        require(hi-lo <= clock_step(t.ids.delay), "clock-step")
        require(worker.unix_ms <= lower <= scheduled <= visible, "schedule-bracket")

    def close(self):
        if self.offset is not None:
            self.t.observer.on_capture_read = None


def capture(t, worker, end, files, bracket):
    header, raw = t.hit(worker, end=end)
    try:
        require(header["hit"]["boundary"] == VERIFICATION["boundary"], "capture-cut")
        t.inspect(before=waiting(t, t.epoch))
        bracket.check(worker)
        timer = t.history.timer
        t.mark("wait-committed", scheduled=timer["scheduledAtUnixMs"], due=timer["dueAtUnixMs"])
        require(len(list(frames(raw))) == 2, "capture-count")
        # Never source a verifier submission from the independent I/O trace.
        require(raw == t.history.physical(t.observer, [0]), "capture-bytes")
        transient = files.match(t.observer.apps[0], raw, retained="transcript-source")
        require(wall() < t.history.timer["dueAtUnixMs"], "capture-late")
        t.mark("capture-ack")
    except Exception:
        # EOF triggers ordinary cleanup, never an acknowledgement of invalid bytes.
        worker.control.shutdown(socket.SHUT_WR)
        t.observer.wait(lambda: worker.control_end, end, "capture-abort")
        raise
    worker.resume(release=header["hit"])
    t.mark("release-capture")
    t.hit(worker, end=end)
    cleanup(t, transient, files.scratch, end)
    t.mark("cleanup-ack")
    return raw


def cleanup(t, transient, directory, end):
    scratch = t.observer.apps[0].scratch
    require(directory is not None, "scratch-source")

    def removed():
        return os.fstat(directory).st_nlink == 0 and not os.path.lexists(scratch)

    if t.build.release:
        # WAITING is committed before ordinary unlink. Neither that first
        # observation nor the last reader gives the worker a fresh deadline.
        def complete():
            require(wall() < t.history.timer["dueAtUnixMs"], "release-cleanup")
            # unlink is visible before the observer has necessarily consumed
            # its return stop. Keep the same deadline through that stop. An
            # idle thread can wait in a read for as long as it likes.
            obs = t.observer
            return (removed() and os.fstat(transient).st_nlink == 0
                    and obs.receiving.issuperset(obs.io_stops))

        t.observer.wait(complete, end, "release-cleanup")
    require(removed(), "scratch-cleanup")
    require(os.fstat(transient).st_nlink == 0, "transcript-cleanup")
    t.note("capture-cleanup", scratchRemoved=True, transcriptUnlinked=True)


def first_worker(t, clock, collect):
    pin_store(t)
    t.history.schedule = clock
    cuts = []
    offer = []
    if t.build.release and (t.case, t.trial) == ("timer-replay-01", "before"):
        offer = [t.key(VERIFICATION["boundary"], t.epoch+1, t.ids.attempt(0))]
        recipe = MANIFEST["releaseProbe"]["arm"]
        key, = recipe["cuts"]
        same(dict(version=1, clockUnixMs=clock, cuts=offer),
             dict(recipe, cuts=[dict(key, runId=t.ids.run, attemptId=t.ids.attempt(0))]),
             "release-arm")
    if not t.build.release:
        if collect:
            cuts.append(t.cut(VERIFICATION["boundary"], t.epoch + 1, t.ids.attempt(0)))
        cuts.append(t.cut("wait-committed", t.epoch + 1, t.ids.attempt(0)))
    with closing(Transcripts(t)) as files, closing(CaptureClock(t, clock)) as bracket:
        worker = t.acquire(cuts=cuts, clock=clock, offer=offer, audit=files)
        end = worker.begin + WATCHDOG
        if cuts and clock is None:
            # Command.hit consumes this timestamp along with the frame.
            t.observer.wait(lambda: worker.control_ms is not None or worker.control_end,
                            end, "cut-watchdog")
            bracket.hit_ms = worker.control_ms
            require(bracket.hit_ms is not None, "missed-cut")
        proof = capture(t, worker, end, files, bracket) if collect else None
        if not collect:
            if cuts:
                t.hit(worker, clock=clock, end=end)
            result = t.progress("WAITING", end)
            waiting(t, t.epoch)
            same(result, t.history.inspect(t.authority), "waiting")
            bracket.check(worker, t.poll_ms)
            raw = t.history.physical(t.observer, [0])
            cleanup(t, files.match(t.observer.apps[0], raw), files.scratch, end)
    scheduled = t.history.timer["scheduledAtUnixMs"]
    due = t.history.timer["dueAtUnixMs"]
    require(clock is not None or worker.unix_ms <= scheduled <= wall() < due, "wait-order")
    if not collect:
        t.mark("wait-committed", scheduled=scheduled, due=due)
    if offer:
        attempt, = t.history.attempts
        same(offer, [t.key(VERIFICATION["boundary"], attempt["epoch"], attempt["attemptId"])],
             "release-key")
        require(attempt["epoch"] == t.epoch, "release-key")
    t.kill(worker)
    if offer:
        require(worker.control_end and worker.unread is None and not worker.pending, "release-arm")
        t.note("release-arm-ignored", unread=True, replyBytes=0)
    require(clock is not None or wall() < due, "missed-wait")
    snapshot = waiting(t, t.epoch)
    if t.build.release:
        check_store(t, snapshot, capture=raw)
    return proof, snapshot


def watch_wait(t, due, end):
    """A future-dated fire can already be public long before hit or exec.

    It also stays public, so a few spaced reads and one shortly before D
    suffice. Leave the observer free across D: a private read in progress
    there would postpone its check of the actual launch.
    """
    count = 0
    while (begin := wall()) < due:
        # Private reads (including receipt) are timed at their own stdout.
        # A valid inspect can cross D and have a strictly newer post-read.
        require(t.history.timer["firedAtUnixMs"] is None, "early-fire")
        view = t.poll(end)
        if view["current"]["status"] != "WAITING":
            fired = t.history.timer["firedAtUnixMs"]
            require(fired is not None and due <= fired <= t.poll_ms, "early-fire")
            break
        if t.poll_ms < due:
            count += 1
        now = wall()
        # Start the last poll with twice its measured duration to spare.
        last = due - max(100, 2*(now-begin))
        resume = due if now >= last else min(now + t.ids.delay//40, last)
        # Keep collecting process events. A launch here still gets its own read.
        t.observer.wait(lambda: wall() >= resume, end, "dispatch-watchdog")
    t.note("pre-due-inspect", waiting=count)


def success(t, *, collect=False):
    trial = t.trial
    t.admit(full=True)
    controlled = trial in OFFSETS
    offset = correlate()
    proof, before = first_worker(t, wall() if controlled else None, collect)
    epoch = t.epoch
    due = t.history.timer["dueAtUnixMs"]
    t.write("B")
    before = t.inspect(before=before)
    t.mark("inspect-wait")
    before = t.refuse_owner(before, "takeover", epoch+1, "STALE_EPOCH")
    t.mark("wrong-epoch", refused=epoch + 1)
    before = t.inspect(before=before)
    t.mark("reinspect-wait")
    before = t.refuse_owner(before, "worker", None, "OWNER_ACTIVE")
    t.mark("owner-active")
    t.inspect(before=before)
    t.mark("reinspect-owner")
    if not controlled:
        target, margin = invocation(trial, due, t.ids.delay)
        sleep_until(target, t.ids.delay + 2*margin)
        if trial == "after":
            require(wall() > due, "late-takeover")
            t.inspect()
    cuts = []
    now = eligible = None
    if controlled:
        now = due + OFFSETS[trial]
        eligible = max(due, now)
        t.history.eligible = eligible
        if now < due:
            cuts.append(t.cut("poll-empty", epoch + 1))
    if not t.build.release:
        cuts.append(t.cut("fire-committed", epoch + 1))
    worker = t.acquire(takeover=True, cuts=cuts, clock=now)
    if trial == "before":
        # Not `target`: its margin is for a clock that steps back before the
        # invocation. `dispatch` checks the order on the monotonic clock.
        require(due - t.ids.delay//2 <= worker.unix_ms and worker.receipt_ms <= due - t.ids.delay//4,
                "takeover-before")
    if trial == "after":
        require(worker.unix_ms > due, "takeover-after")
    dispatch_from = worker.begin
    if not controlled:
        dispatch_from += max(0, due - worker.unix_ms) / 1000
        if trial == "before":
            watch_wait(t, due, dispatch_from + WATCHDOG)
    if cuts:
        received = None
        if controlled and now < due:
            header, _ = t.hit(worker, clock=now)
            check_samples(t, worker, header, due, deferred=True)
            t.inspect()
            waiting(t, epoch)
            dispatch_from = time.monotonic()
            worker.resume(eligible)
        if not controlled:
            # Save the independent time of the first control byte, even if
            # the rest of the hit is blocked behind a concurrent read.
            t.observer.wait(lambda: worker.control_ms is not None or worker.control_end,
                            dispatch_from + WATCHDOG, "cut-watchdog")
            received = worker.control_ms
            require(received is not None, "missed-cut")
            require(received >= due, "early-fire")
        header, _ = t.hit(worker, clock=eligible, end=dispatch_from + WATCHDOG)
        snapshot = t.snapshot()
        n = len(snapshot["runs"][0]["events"])
        require(5 <= n <= 7, "first-eligible-poll")
        # Even co-committed STARTED must not release before this observation.
        t.history.check(snapshot, t.authority, HISTORY[:n], [t.admission]+[epoch]*3+[t.epoch]*(n-4))
        require(len({e["transaction"] for e in t.history.prefix[4:]}) == 1, "first-transaction")
        require(len(t.observer.apps) == 1 and not t.observer.pending_launch, "fire-release-order")
        resumed = time.monotonic()
        worker.resume(eligible)
    end = dispatch_from + WATCHDOG
    t.observer.wait(lambda: len(t.observer.apps) >= 2, end, "dispatch-watchdog")
    release = t.observer.apps[1]
    launch = t.observer.releases[release.pid]
    require(not cuts or resumed <= launch, "fire-release-order")
    require(worker.ack <= launch <= release.at <= end and (not controlled or dispatch_from <= launch),
            "dispatch-bound")
    elapsed = release.at - worker.begin
    if not controlled:
        bounds = due_bounds(due, offset, correlate(), t.ids.delay)
        t.note("dispatch-bracket", uncertaintyUs=int((bounds[1]-bounds[0])*1000)+1,
               receiptAfterInvokeUs=int((worker.ack-worker.begin)*1e6),
               launchAfterInvokeUs=int((launch-worker.begin)*1e6),
               execAfterInvokeUs=int(elapsed*1e6))
        # The contract proves O, R and X at the worst end of the interval, so
        # an inconclusive exec still fails. The grant before it only fails
        # when no permitted clock offset can place it at or after D.
        dispatch(trial, t.ids.delay, *bounds, worker.begin*1000,
                 worker.ack*1000, release.at*1000)
        require(not provably_early(launch, bounds), "early-release")
    if cuts:
        check_samples(t, worker, header, due, received=received)
        require(worker.samples[-1][0] == t.history.timer["firedAtUnixMs"], "sampled-fire")
    result = t.progress("COMPLETED", release.at + WATCHDOG, after_fire=controlled)
    completion(t, epoch)
    same(result, t.history.inspect(t.authority), "completed")
    fired, started = (t.history.prefix[i]["observedAtUnixMs"] for i in (4, 6))
    if not controlled:
        require(worker.unix_ms <= fired <= started <= release.unix_ms, "dispatch-wall-order")
    t.mark("await-terminal", fired=fired, started=started,
           takeoverToExecMs=int(elapsed*1000),
           releaseAfterEligibilityMs=int((release.at-dispatch_from)*1000))
    output = t.output()
    t.drain(worker)
    t.inspect()
    t.mark("inspect-idle")
    t.path.unlink()
    sync_dir(t.path.parent)
    t.mark("delete")
    retained = contents(t.root)

    def unchanged():
        require(contents(t.root) == retained and not os.path.lexists(t.path)
                and not os.path.lexists(t.other), "deleted-replay")

    t.replay()
    unchanged()
    t.inspect()
    unchanged()
    t.mark("inspect-final")
    same(t.output(), output, "immutable-output")
    unchanged()
    t.conflict()
    unchanged()
    expected = list(MANIFEST["actions"])
    if collect:
        insert = expected.index(VERIFICATION["capture"]["insertBefore"])
        expected[insert:insert] = VERIFICATION["capture"]["actions"]
    same(t.actions, expected, "manifest-order")
    return proof


def lose(t):
    t.admit()
    gate = t.witness / "hold-entry"
    gate.touch(0o600)
    t.mark("hold-entry")
    worker = t.acquire()
    epoch = t.epoch
    t.observer.wait(lambda: (t.witness / "synced").stat().st_size > 0, until(), "held-entry")
    t.check(t.authority, NEGATIVE[:3], [t.admission, epoch, epoch], [0], held=True)
    t.inspect(held=True)
    t.mark("await-entry")
    app, = t.observer.apps
    t.kill(worker)
    require(app.parent in t.observer.live and app.pid in t.observer.live, "guard-survival")
    require(os.getpgid(app.pid) == app.group == app.pid, "held-group")
    os.killpg(app.group, signal.SIGKILL)
    t.mark("kill-group")
    t.observer.wait(lambda: not t.observer.live, time.monotonic()+5, "guard-watchdog")
    t.observer.stopped(app, -signal.SIGKILL)
    t.mark("confirm-exit")
    t.inspect(killed=True)
    t.mark("inspect-abandoned")
    worker = t.acquire(takeover=True)
    result = t.progress("UNCERTAIN", until())
    t.check(t.authority, NEGATIVE, [t.admission, epoch, epoch, epoch+1], [0], killed=True)
    same(result, t.history.inspect(t.authority), "blocked")
    t.mark("inspect-blocked")
    gate.unlink()
    t.mark("remove-gate")
    t.drain(worker)
    worker = t.acquire()
    t.replay()
    # Observe the entire independent watchdog, even if already BLOCKED.
    begin = time.monotonic()
    while time.monotonic() < begin + WATCHDOG:
        t.inspect()
        require(worker.proc.returncode is None, "restart-alive")
        time.sleep(.15)
    t.mark("watch-no-retry", elapsedMs=int((time.monotonic()-begin)*1000))
    t.drain(worker)


def blocked(t):
    t.inspect()
    t.mark("inspect-blocked")
    t.output()


def verdict(code, raw, err, identity, digest, original, assertion):
    require(code == 0 and not err, "verifier-transport")
    replies = list(frames(raw, VERIFICATION["maxControlBytes"]))
    require(len(replies) == 1, "verifier-reply")
    common = dict(verificationVersion=1, verifierSha256=identity, transcriptSha256=digest)
    match = dict(**common, status="VERIFIED", terminal={"type": "completed", "result": original})
    mismatch = dict(**common, status="REJECTED", reason="foreign-attempt")
    # A broken transport, false digest, or generic refusal isn't a caught mutant.
    require(canonical(replies[0]) in (canonical(match), canonical(mismatch)), "verifier-shape")
    same(replies[0], match if assertion == "evidence-match" else mismatch, assertion)


def check_fences(positive, lost, sibling):
    # History verifies each stored start digest and its physical frame
    # against these bindings. Corresponding claims must be independent
    # even at verify, where the paired verifier itself is never invoked.
    fields = ("invocationId", "attemptId", "generation", "epoch")

    def bindings(t):
        return [[a[k] for k in fields] for a in t.history.attempts]

    same(bindings(positive), bindings(sibling), "proof-starts")
    fences = [a["fenceDigest"] for t in (positive, lost, sibling) for a in t.history.attempts]
    require(len(set(fences)) == len(fences) == 5, "proof-distinct-fences")


def verify(positive, lost, sibling, transcript):
    verifier = positive.build.verifier
    verifier_sha = measured(verifier)["sha256"]
    digest = sha(transcript)
    targets = [(positive, "matching-proof", "evidence-match"),
               (lost, "foreign-proof", "evidence-foreign"),
               (sibling, "fence-proof", "evidence-fence")]
    require(positive.ids.scope == sibling.ids.scope and positive.path == sibling.path
            and positive.ids.run != lost.ids.run, "proof-identity")
    require(len({t.root for t, _, _ in targets}) == 3 and
            all(t.ids.revision == positive.ids.revision for t, _, _ in targets), "proof-stores")
    first_request = None
    for selected, action, assertion in targets:
        before = [t.stable() for t, _, _ in targets]
        files = [(contents(t.root), contents(t.witness)) for t, _, _ in targets]
        require(measured(verifier)["sha256"] == verifier_sha == selected.build.locks["verifier"]["sha256"],
                "verifier-identity")
        ids = selected.ids
        target = dict(scope=ids.scope, invocationId=ids.inv[0], attemptId=ids.attempt(0), generation=1)
        header = dict(verificationVersion=1, operation="verify-only", target=target,
                      transcriptBytes=len(transcript), transcriptSha256=digest,
                      exit=dict(leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True))
        request = packed(header)
        if selected is positive:
            first_request = request
        if selected is sibling:
            require(request == first_request, "fence-request")
        cmd = Command(selected.observer, [verifier], selected.env, data=request+transcript, limit=65540)
        response = cmd.finish(cmd.begin + WATCHDOG)
        require(sha(transcript) == digest and measured(verifier)["sha256"] == verifier_sha, "proof-changed")
        for (t, _, _), snapshot, original in zip(targets, before, files):
            require((contents(t.root), contents(t.witness)) == original, "proof-side-effect")
            same(t.stable(), snapshot, "verification-only")
        verdict(*response, verifier_sha, digest, positive.history.original, assertion)
        lost.mark(action, assertion=assertion)
