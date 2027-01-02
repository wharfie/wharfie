"""Private reads that are individually valid need not form a valid sequence."""
from copy import deepcopy
import unittest

from contract import CALLER, IDs, Violation, canonical, coordinates, fingerprint, read, sha
from continuity import check_observation
from oracle import History, current


def examples():
    """Concrete cuts through capture, fire and both kinds of abandoned verify."""
    ids = IDs(read("descriptor.json"), "check")
    path = "/sample"
    original = fingerprint(path, "A")
    request = dict(input=dict(path=path), name=ids.name, workflowId="check", caller=CALLER)
    run = dict(scope=ids.scope, planId=ids.plan, definition=ids.definition,
               receipt=dict(request, admissionEpoch=1, admissionSessionDigest="1"*64),
               events=[], attempts=[], invocations=[], outputs=[], timer=None)
    store = dict(engine="rust", appId=ids.app, revisionId=ids.revision, schema="sample")

    def append(step, kind, epoch, body, at):
        n = len(run["events"]) + 1
        run["events"].append(dict(sequence=n, transaction=n, type=kind, epoch=epoch,
                                  body=body, observedAtUnixMs=at, **coordinates(step)))

    def cut(epoch, step, status, disposition, kind=None, target=None, due=None):
        run["head"] = len(run["events"])
        run["cursor"] = dict(continuationId=ids.cont[step], current=current(status, step),
                             disposition=disposition)
        work = []
        if kind:
            work.append(dict(runId=ids.run, revisionId=ids.revision, head=run["head"],
                             continuationId=ids.cont[step], kind=kind, targetId=target, dueAtUnixMs=due))
        authority = dict(state="ACTIVE", epoch=epoch)
        snap = dict(observationVersion=1, store=store, runs=[run], work=work, holds=[],
                    authority=dict(authority, sessionDigest=str(epoch)*64))
        # Check each fixture in isolation so the pairwise tests exercise only continuity.
        History(ids, path, store["engine"], store["schema"]).check(
            snap, authority, [e["type"] for e in run["events"]], [e["epoch"] for e in run["events"]])
        return deepcopy(snap)

    def claim(step, generation, fence):
        return dict(invocationId=ids.inv[step], attemptId=ids.attempt(step, generation),
                    generation=generation, fenceDigest=fence*64)

    def start(binding, activity, value):
        fields = {k: binding[k] for k in ("invocationId", "attemptId", "fenceDigest")}
        return sha(canonical(dict(protocol="wharfie.activity", protocolVersion=1, type="start",
                                  runId=ids.run, revisionId=ids.revision, activityId=activity,
                                  input=value, caller=CALLER, **fields)))

    append(0, "ADMITTED", 1, dict(request, planId=ids.plan), 10)
    run["invocations"].append(dict(invocationId=ids.inv[0], activityId="capture", stepId="capture",
                                   input=request["input"], status="RUNNABLE", generation=0))
    admitted = cut(1, 0, "READY", "ACTIVITY_RUNNABLE", "ACTIVITY", ids.inv[0])
    capture = claim(0, 1, "a")
    append(0, "CLAIMED", 2, capture, 20)
    append(0, "STARTED", 2, capture, 20)
    due = 20 + ids.delay
    timer = dict(timerId=ids.timer, scheduledAtUnixMs=20, dueAtUnixMs=due, firedAtUnixMs=None)
    append(0, "COMPLETED", 2, dict(invocationId=ids.inv[0], attemptId=ids.attempt(0),
                                   value=original, timer=timer), 20)
    reply = dict(protocol="wharfie.activity", protocolVersion=1, type="completed",
                 attemptId=ids.attempt(0), result=original, sequence=1)
    digest = start(capture, "capture", request["input"])
    settlement = dict(startDigest=digest, framesDigest=sha(canonical([reply])),
                      terminalDigest=sha(canonical(reply)), leaderExitCode=0, stdoutEnded=True,
                      reporterStopped=True, groupExited=True)
    run["attempts"].append(dict(capture, status="COMPLETED", epoch=2,
                                startDigest=digest, settlement=settlement))
    run["invocations"][0].update(status="COMPLETED", generation=1)
    run["outputs"].append(dict(**coordinates(0), value=original))
    run["timer"] = timer.copy()
    waiting = cut(2, 1, "WAITING", "TIMER_WAITING", "TIMER", ids.timer, due)
    fire = dict(scheduledAt=20, dueAt=due, firedAt=due)
    append(1, "TIMER_FIRED", 3, dict(timerId=ids.timer, value=fire), due)
    run["timer"]["firedAtUnixMs"] = due
    run["outputs"].append(dict(**coordinates(1), value=fire))
    run["invocations"].append(dict(invocationId=ids.inv[2], activityId="verify", stepId="verify",
                                   input=original, status="RUNNABLE", generation=0))
    fired = cut(3, 2, "READY", "ACTIVITY_RUNNABLE", "ACTIVITY", ids.inv[2])
    verify = claim(2, 1, "b")
    append(2, "CLAIMED", 3, verify, due)
    run["invocations"][1].update(status="RUNNING", generation=1)
    run["attempts"].append(dict(verify, status="CLAIMED", epoch=3, startDigest=None, settlement=None))
    claimed = cut(3, 2, "CLAIMED", "ACTIVITY_RUNNING", "RECOVERY", ids.attempt(2))
    append(2, "STARTED", 3, verify, due)
    run["attempts"][1].update(status="STARTED", startDigest=start(verify, "verify", original))
    started = cut(3, 2, "STARTED", "ACTIVITY_RUNNING", "RECOVERY", ids.attempt(2))
    abandoned = dict(invocationId=ids.inv[2], attemptId=ids.attempt(2), started=True)
    append(2, "ABANDONED", 4, abandoned, due)
    run["attempts"][1]["status"] = "ABANDONED"
    run["invocations"][1]["status"] = "UNCERTAIN"
    blocked = cut(4, 2, "UNCERTAIN", "ACTIVITY_UNCERTAIN")

    run = deepcopy(claimed["runs"][0])
    append(2, "ABANDONED", 4, dict(abandoned, started=False), due)
    run["attempts"][1]["status"] = "ABANDONED"
    run["invocations"][1]["status"] = "RUNNABLE"
    requeued = cut(4, 2, "READY", "ACTIVITY_RUNNABLE", "ACTIVITY", ids.inv[2])
    retry = claim(2, 2, "c")
    append(2, "CLAIMED", 4, retry, due)
    run["invocations"][1].update(status="RUNNING", generation=2)
    run["attempts"].append(dict(retry, status="CLAIMED", epoch=4, startDigest=None, settlement=None))
    reclaimed = cut(4, 2, "CLAIMED", "ACTIVITY_RUNNING", "RECOVERY", ids.attempt(2, 2))
    return admitted, waiting, fired, claimed, started, blocked, requeued, reclaimed


class Continuity(unittest.TestCase):
    def setUp(self):
        (self.admitted, self.waiting, self.fired, self.claimed, self.started, self.blocked,
         self.requeued, self.reclaimed) = examples()

    def reject(self, previous, good, path, value, rule="projection"):
        with self.subTest(path=path):
            changed = check_observation(previous, good)
            row = changed
            for key in path[:-1]:
                row = row[key]
            row[path[-1]] = value
            with self.assertRaisesRegex(Violation, "^" + rule + "$"):
                check_observation(previous, changed)

    def test_reads_cannot_split_an_otherwise_valid_commit(self):
        for claim, start in ((5, 5), (5, 6), (6, 6), (6, 7)):
            with self.subTest(claim=claim, start=start):
                whole = deepcopy(self.started)
                events = whole["runs"][0]["events"]
                events[5]["transaction"], events[6]["transaction"] = claim, start
                check_observation(self.waiting, whole)
                if claim == 5:
                    with self.assertRaisesRegex(Violation, "^transaction$"):
                        check_observation(self.fired, whole)
                else:
                    check_observation(self.fired, whole)
        self.reject(self.claimed, self.started, ("runs", 0, "events", 6, "transaction"), 6,
                    "transaction")

    def test_authority_and_stable_reads(self):
        anchor = check_observation(None, self.waiting)
        takeover = dict(anchor, authority=self.fired["authority"])
        check_observation(anchor, takeover)
        check_observation(None, takeover)
        check_observation(takeover, deepcopy(takeover), stable=True)
        with self.assertRaisesRegex(Violation, "^authority-session$"):
            check_observation(anchor, takeover, stable=True)
        with self.assertRaisesRegex(Violation, "^projection$"):
            check_observation(takeover, self.fired, stable=True)
        draining = dict(takeover, authority=dict(takeover["authority"], state="DRAINING"))
        idle = dict(draining, authority=dict(epoch=3, state="IDLE", sessionDigest=None))
        check_observation(takeover, draining)
        check_observation(draining, idle)
        self.reject(draining, draining, ("authority", "state"), "ACTIVE", "authority-session")
        self.reject(takeover, takeover, ("authority", "epoch"), 2, "authority-session")
        for before, good, digit in ((anchor, anchor, "9"), (anchor, takeover, "2"),
                                    (anchor, self.started, "1"), (takeover, draining, "4")):
            self.reject(before, good, ("authority", "sessionDigest"), digit*64, "authority-session")

    def test_pre_read_and_same_head(self):
        offline = dict(self.admitted, authority=dict(state="IDLE", epoch=1, sessionDigest=None))
        check_observation(None, self.admitted)
        first = check_observation(None, offline)
        check_observation(first, self.waiting)
        self.reject(first, offline, ("runs",), [], "run-membership")
        self.reject(first, offline, ("runs",), "x", "run-membership")
        self.reject(first, offline, ("runs",), offline["runs"]*2, "run-membership")
        self.reject(first, offline, ("observationVersion",), True)
        self.reject(first, offline, ("runs", 0, "receipt"), None)
        self.reject(first, offline, ("runs", 0, "receipt", "name"), "different")
        self.reject(first, offline, ("runs", 0, "cursor", "disposition"), "ACTIVITY_RUNNING")
        self.reject(first, offline, ("work", 0, "head"), True)
        self.reject(self.waiting, self.waiting, ("runs", 0, "timer", "dueAtUnixMs"), 9999,
                    "original-due")

    def test_progress_does_not_erase_facts(self):
        self.reject(self.waiting, self.started, ("store", "schema"), "different")
        for path, value in [(("receipt", "admissionSessionDigest"), "3"*64),
                            (("planId",), "different"), (("definition",), {}),
                            (("invocations", 0, "generation"), 2), (("attempts",), []),
                            (("attempts", 0, "settlement", "leaderExitCode"), False),
                            (("outputs", 0, "value"), {}), (("timer",), None)]:
            self.reject(self.waiting, self.started, ("runs", 0, *path), value)
        self.reject(self.waiting, self.started, ("runs", 0, "events", 1, "observedAtUnixMs"), 19,
                    "immutable-prefix")
        self.reject(self.waiting, self.started, ("runs", 0, "events", 1, "sequence"), 3,
                    "history-order")
        self.reject(self.waiting, self.started, ("runs", 0, "events", 4, "transaction"), True,
                    "transaction")
        with self.assertRaisesRegex(Violation, "^immutable-prefix$"):
            check_observation(self.claimed, self.fired)

    def test_abandonment_with_and_without_start(self):
        check_observation(self.claimed, self.blocked)
        check_observation(self.claimed, self.requeued)
        check_observation(self.claimed, self.reclaimed)
        path = ("runs", 0, "attempts", 1)
        self.reject(self.claimed, self.reclaimed, (*path, "fenceDigest"), "d"*64)
        self.reject(self.claimed, self.requeued, (*path, "startDigest"), "e"*64)
        self.reject(self.requeued, self.reclaimed, (*path, "startDigest"), "e"*64)
        self.reject(self.started, self.blocked, (*path, "startDigest"), "e"*64)
        self.reject(self.started, self.blocked, (*path, "startDigest"), None)


if __name__ == "__main__":
    unittest.main()
