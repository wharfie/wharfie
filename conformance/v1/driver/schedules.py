"""Concrete first-proof orders. Every cut is a real live-process boundary."""
import os
import signal
import socket
import time

from contract import (MANIFEST, VERIFICATION, WATCHDOG, canonical, frames, integer, measured,
                      packed, require, same, sha)
from processes import Command, until, wall
from trial import HISTORY, NEGATIVE, contents, sync_dir

OFFSETS = {"due-minus-one": -1, "due": 0, "due-plus-one": 1}


def correlate():
    """Lower/upper bounds on realtime minus monotonic, in milliseconds."""
    lower = time.monotonic_ns()
    reading = time.time_ns()
    upper = time.monotonic_ns()
    return (reading-upper)/1e6, (reading-lower)/1e6


def dispatch(trial, delay, earliest_due, latest_due, invoked, ack, executed):
    require(invoked <= ack <= executed and executed <= max(invoked, earliest_due)+1000*WATCHDOG,
            "dispatch-bracket")
    if trial == "before":
        require(latest_due-delay/2 <= invoked and ack <= earliest_due-delay/4, "takeover-before")
    else:
        require(invoked > latest_due, "takeover-after")
    require(executed >= latest_due and executed-invoked < delay, "original-dispatch")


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


def check_samples(t, worker, header, due, *, deferred=False):
    samples = worker.samples
    require(header["timerId"] == t.ids.timer, "poll-identity")
    decisions(t.trial, samples, due, deferred=deferred)
    if t.trial not in OFFSETS:
        require(worker.unix_ms <= samples[0][0] <= samples[-1][0] <= wall(), "poll-bracket")
    require(header["nowUnixMs"] == samples[-1][0], "poll-sample")
    t.note("decisions", samples=samples)


def waiting(t, epoch, snapshot=None):
    return t.check(t.authority, HISTORY[:4], [t.admission] + [epoch]*3, [0], snapshot=snapshot)


def completion(t, epoch, snapshot=None):
    return t.check(t.authority, HISTORY, [t.admission] + [epoch]*3 + [t.epoch]*4,
                   [0, 2], snapshot=snapshot)


def capture(t, worker, end):
    header, raw = t.hit(worker, end=end)
    try:
        require(header["hit"]["boundary"] == VERIFICATION["boundary"], "capture-cut")
        t.inspect(before=waiting(t, t.epoch))
        timer = t.history.timer
        t.mark("wait-committed", scheduled=timer["scheduledAtUnixMs"], due=timer["dueAtUnixMs"])
        require(len(list(frames(raw))) == 2, "capture-count")
        # Never source a verifier submission from the independent I/O trace.
        require(raw == t.history.physical(t.observer, [0]), "capture-bytes")
        transient = [path for path, (_, digest) in contents(t.root).items() if digest == header["sha256"]]
        require(len(transient) == 1, "transcript-source")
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
    cleanup(t, raw, transient[0])
    t.mark("cleanup-ack")
    return raw


def cleanup(t, raw, previous=None):
    require(not t.observer.apps[0].scratch.exists(), "scratch-cleanup")
    files = contents(t.root)
    digest = sha(raw)
    require(previous not in files and all(value != digest and not path.endswith(".frames")
            for path, (_, value) in files.items()), "transcript-cleanup")


def first_worker(t, clock, collect):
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
    worker = t.acquire(cuts=cuts, clock=clock, offer=offer)
    end = worker.begin + WATCHDOG
    proof = capture(t, worker, end) if collect else None
    if not collect:
        if cuts:
            t.hit(worker, clock=clock, end=end)
        result = t.progress("WAITING", end)
        waiting(t, t.epoch)
        same(result, t.history.inspect(t.authority), "waiting")
        cleanup(t, t.history.physical(t.observer, [0]))
    scheduled = t.history.timer["scheduledAtUnixMs"]
    due = t.history.timer["dueAtUnixMs"]
    require(clock is not None or worker.unix_ms <= scheduled <= wall() < due, "wait-order")
    if not collect:
        t.mark("wait-committed", scheduled=scheduled, due=due)
    if offer:
        attempt, = t.history.attempts
        same(offer, [t.key(VERIFICATION["boundary"], attempt["epoch"], attempt["attemptId"])],
             "release-key")
        require(attempt["epoch"] == t.epoch and not t.observer.apps[0].scratch.exists(),
                "release-cleanup")
    t.kill(worker)
    if offer:
        require(worker.control_end and worker.unread is None and not worker.pending, "release-arm")
        t.note("release-arm-ignored", unread=True, replyBytes=0)
    require(clock is not None or wall() < due, "missed-wait")
    return proof, waiting(t, t.epoch)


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
        target = due - t.ids.delay//2 + 5 if trial == "before" else due + 5
        remaining = (target - wall()) / 1000
        require(remaining <= t.ids.delay / 1000 + .01, "wall-jump")
        if remaining > 0:
            time.sleep(remaining)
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
        require(target <= worker.unix_ms <= worker.receipt_ms <= due - t.ids.delay//4, "takeover-before")
    if trial == "after":
        require(worker.unix_ms > due, "takeover-after")
    dispatch_from = worker.begin
    if not controlled:
        dispatch_from += max(0, due - worker.unix_ms) / 1000
        if trial == "before":
            t.inspect()
    if cuts:
        if controlled and now < due:
            header, _ = t.hit(worker, clock=now)
            check_samples(t, worker, header, due, deferred=True)
            t.inspect()
            waiting(t, epoch)
            dispatch_from = time.monotonic()
            worker.resume(eligible)
        header, _ = t.hit(worker, clock=eligible, end=dispatch_from + WATCHDOG)
        snapshot = t.snapshot()
        n = len(snapshot["runs"][0]["events"])
        require(5 <= n <= 7, "first-eligible-poll")
        # Even co-committed STARTED must not release before this observation.
        t.history.check(snapshot, t.authority, HISTORY[:n], [t.admission]+[epoch]*3+[t.epoch]*(n-4))
        require(len({e["transaction"] for e in t.history.prefix[4:]}) == 1, "first-transaction")
        require(len(t.observer.apps) == 1, "fire-release-order")
        worker.resume(eligible)
    end = dispatch_from + WATCHDOG
    t.observer.wait(lambda: len(t.observer.apps) >= 2, end, "dispatch-watchdog")
    release = t.observer.apps[1]
    require(dispatch_from - .002 <= release.at <= end, "dispatch-bound")
    elapsed = release.at - worker.begin
    if not controlled:
        final = correlate()
        lo, hi = min(offset[0], final[0]), max(offset[1], final[1])
        require(hi-lo <= 2+t.ids.delay*.0005, "clock-step")
        t.note("dispatch-bracket", uncertaintyUs=int((hi-lo+2)*1000)+1,
               receiptAfterInvokeUs=int((worker.ack-worker.begin)*1e6),
               execAfterInvokeUs=int(elapsed*1e6))
        # Include millisecond storage precision and the full clock brackets.
        dispatch(trial, t.ids.delay, due-hi-1, due-lo+1, worker.begin*1000,
                 worker.ack*1000, release.at*1000)
    if cuts:
        check_samples(t, worker, header, due)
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
    t.replay()
    t.inspect()
    t.mark("inspect-final")
    same(t.output(), output, "immutable-output")
    t.conflict()
    require(not t.path.exists(), "deleted-replay")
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


def verify(positive, lost, sibling, transcript):
    verifier = positive.build.verifier
    verifier_sha = measured(verifier)["sha256"]
    digest = sha(transcript)
    targets = [(positive, "matching-proof", "evidence-match"),
               (lost, "foreign-proof", "evidence-foreign"),
               (sibling, "fence-proof", "evidence-fence")]
    require(positive.ids.scope == sibling.ids.scope and positive.path == sibling.path
            and positive.ids.run != lost.ids.run, "proof-identity")
    require(len({t.history.attempts[0]["fenceDigest"] for t, _, _ in targets}) == 3,
            "proof-distinct-fences")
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
