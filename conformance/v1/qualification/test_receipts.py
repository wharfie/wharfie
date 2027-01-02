"""Deterministic driver-shaped reports, no driver, toolchains or engine processes."""

from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from batch import bind
from compare import Rejected
from plan import CASE_SHA, PROFILE, SUITE, encode, prepare, sha
import receipts
from test_plan import SCOPE, controls as control_cases, digest, expected_actions


def stream(rows):
    return b"".join(map(encode, rows))


def payload(label):
    data = label.encode()
    return dict(bytes=len(data), sha256=sha(data))


def item(rows, **key):
    return next(row for row in rows if all(row.get(k) == v for k, v in key.items()))


BUILDS = [(e, k) for e in ("rust", "blood") for k in ("test", "release")]
TIMER = "timer-replay-01"
LOST = ("lost-start-01", "after-entry")


class Fixture:
    """Build trusted inputs first. Use independent action lists from the plan tests."""

    def __init__(self, mode):
        index, files = prepare(mode)
        variants = {p["stagedVariant"]: payload(p["stagedVariant"]) for p in index["partitions"]}
        self.pins = dict(variants=variants, witness=payload("witness.go"), changedHandler=payload("ordinary\0"))
        self.changed = self.pins["changedHandler"]
        self.template = json.loads((SUITE / "descriptor.json").read_bytes())
        self.timer = json.loads((SUITE / "timer-replay-01.json").read_bytes())
        self.probes = json.loads((SUITE / "schedules.json").read_bytes())["probes"]
        self.cases = json.loads((SUITE / "trials.json").read_bytes())["cases"]
        self.orders = expected_actions()
        self.inventory = dict(commit=SCOPE["candidateSha"], caseBundleCommit=SCOPE["candidateSha"],
                              caseBundleSha256=CASE_SHA, caseBundleFiles=32, driverSha256=digest("driver"))
        self.info = dict(**self.inventory, command="engine", profile=PROFILE, target=SCOPE["platform"],
                         platform="glibc 2.43", python="3.14.1", go="go1.26.1",
                         witnessSha256=variants["ordinary"]["sha256"], delayMs=2000, promotion=mode == "promotion")
        self.judge = dict(self.info, command="controls", promotion=False)
        self.subjects = {build: {} for build in BUILDS}
        stages = []
        for p in index["partitions"]:
            builds = []
            for e, k in BUILDS:
                subject, doc = self.identify(e, k, p["stagedVariant"], p["delayMs"])
                self.subjects[e, k][p["file"]] = subject
                builds.append(dict(engine=e, buildKind=k, revisionId=receipts.revision(doc),
                                   artifactSha256=doc["payloads"]["engine"]["sha256"],
                                   toolchainSha256=digest("tools", e)))
            stages.append(dict(file=p["file"], stagedVariant=p["stagedVariant"], delayMs=p["delayMs"],
                               builds=builds))
        with TemporaryDirectory() as path:
            root = Path(path)
            (root / "index.json").write_bytes(encode(index))
            for name, raw in files.items():
                (root / name).write_bytes(raw)
            self.batch = bind(mode, root, SCOPE, {k: v["sha256"] for k, v in variants.items()}, stages)

    def identify(self, engine, kind, variant, delay, peer=None):
        label = "valid" if peer in ("role-peer", "separate-peer", "combined-peer") else peer
        image = payload(f"{engine}:{kind}:{label}")
        locks = dict(handler=self.pins["variants"][variant], engine=image,
                     reader=image if peer else payload(engine+":reader"))
        if kind == "test":
            locks.update(verifier=image if peer else payload(engine+":verifier"),
                         probe=image if peer else payload(engine+":probe"))
        doc = deepcopy(self.template)
        doc.update(engine=engine, payloads=dict(engine=image, handler=locks["handler"]))
        doc["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = delay
        source = self.pins["witness"]["sha256"] if variant == "ordinary" else sha(
            encode(dict(variant=variant, witness=self.pins["witness"]))[:-1])
        doc["inputs"].update(runtime=image["sha256"] if peer else digest(engine, "runtime"),
                             loader=digest("loader", bool(peer)), source=source,
                             dependencies=sha(b'{"cgo":false,"modules":[],"stdlib":"go1.26.1"}'))
        return dict(subject=peer or engine, buildMode="instrumented" if kind == "test" else "release",
                    payloads=locks, sourceLocks=doc["inputs"], seed=1,
                    descriptorSha256=sha(encode(doc)[:-1])), doc

    def engine_rows(self, engine="rust", kind="test"):
        subjects = self.subjects[engine, kind]
        rows = [self.info, subjects["ordinary-2000.json"]]
        for (case, name, build) in self.orders:
            if build == kind and case != "timer-replay-60":
                rows.append(self.trial(engine, kind, case, name))
        if self.info["promotion"]:
            rows.append(subjects["ordinary-60000.json"])
            for name in self.timer["trials"][:2 if kind == "release" else None]:
                rows.append(self.trial(engine, kind, "timer-replay-60", name))
        count = sum(r.get("result") == "pass" for r in rows)
        rows.append(dict(**self.inventory, result="complete", command="engine", cells=count))
        return deepcopy(rows)

    def trial(self, engine, kind, case, name, peer=None):
        variant = name if case == "wire-01" else "ordinary"
        if (case, name) == ("mapper-01", "timeout"):
            variant = "mapper-timeout"
        delay = 60000 if case == "timer-replay-60" else 2000
        subject, doc = self.identify(engine, kind, variant, delay, peer)
        schedule = self.orders[case, name, kind]
        actions = schedule[1:]
        self.mode = subject["buildMode"]
        row = dict(result="exercise" if peer else "pass", case=case, trial=name, seed=1, actions=actions,
                   engine=engine, buildMode=self.mode, revision=receipts.revision(doc),
                   stagedVariant=variant, delayMs=delay, descriptorSha256=subject["descriptorSha256"],
                   engineSha256=doc["payloads"]["engine"]["sha256"],
                   witnessSha256=doc["payloads"]["handler"]["sha256"])
        if not peer:
            row["schedule"] = schedule
        if case == "evidence-pair-01":
            return dict(row, order=actions, verifierSha256=subject["payloads"]["verifier"]["sha256"],
                        assertion=self.timer["verification"][name]["assertion"])
        # Reuse only the byte recipes; supply separate trial logs, counts and verdicts.
        row["probes"], exits = receipts.probe_records(self, doc, case, name)
        log = row["order"] = []
        private = kind == "test"
        combined = engine == "blood"
        timer = case.startswith("timer-replay-")
        wait = timer or case == "settings-01" and name.startswith("takeover-")
        due = 100000 + delay
        invoke = due - delay//2 + 100 if name == "before" else due + 100
        fire = {"before": due+5, "after": invoke+15, "due-plus-one": due+1}.get(name, due)
        elapsed = fire-invoke+50 if timer and name in ("before", "after") else 50
        epoch = 1
        head = starts = 0
        inspect = canonical = 0

        def note(action, **facts):
            log.append(dict(ms=len(log), action=action, **facts))

        def hit(boundary, at=100000, owner=2):
            note(boundary, occurrence=1, epoch=owner, clock=at)

        def checkpoint(n):
            nonlocal head
            head = n
            count = int(n >= (5 if name == "claimed" else 3)) + int(n >= 7)
            note("checkpoint", epoch=epoch if head else None, entries=count, head=head)

        def launch(n):
            nonlocal starts
            starts += 1
            after_ack = elapsed * 1000 - 10000 if timer and n == 7 and name in ("before", "after") else 1500
            note("dispatch", head=n, epoch=epoch, afterAckUs=after_ack)

        for action in actions:
            facts = {}
            if action == "direct-handler":
                row["direct"] = dict(transport="file" if name == "regular-file" else "pipe",
                                     bytes=1048580 if name == "backpressure" else 320,
                                     writes=4, pressure=name == "backpressure")
                continue
            if action == "fresh" and log:
                log = row["unreleased"] = []
                epoch = 1
            if action == "write-A" and not timer and name != "first-use-race":
                checkpoint(0)
            if action in ("inspect-missing", "invalid-mapper") and timer:
                if action == "inspect-missing":
                    checkpoint(0)
                checkpoint(0)
            if action == "start-discard" or (action == "start" and not name.startswith("mapper-")):
                checkpoint(1)
            if timer and action in ("start-replay", "conflict"):
                checkpoint(head)
            if exits and action in (actions[1], "check-unchanged"):
                checkpoint(0)
            if action in ("ordinary-argv", "not-found", "invoke") or (
                    action == "start" and name.startswith("mapper-")):
                checkpoint(0)
            if action == "check-unchanged" and case in ("usage-01", "mapper-01", "wire-01"):
                checkpoint(0)
            if action == "inspect-ready" and name in ("before-commit", "after-commit"):
                checkpoint(1)
            if action == "inspect-ready" and name in ("same-race", "conflict-race", "path-4095", "path-4096"):
                for _ in range(3):
                    checkpoint(1)
            if action == "one-winner":
                for _ in range(4):
                    checkpoint(1)
            if case == "consent-01" and action == name:
                checkpoint(head)
            if action in ("worker", "takeover", "ack-takeover"):
                epoch += 1
                start = invoke if wait and epoch == 3 else 99000
                facts = dict(epoch=epoch, bracket=[start, start+10])
            elif action in ("kill-reap", "drain"):
                facts = dict(epoch=epoch)
            elif action == "start-to-cut":
                if case == "root-01":
                    hit("root-published" if name == "after-publication" else "root-before-publication", owner=None)
                else:
                    hit("admission-committed" if name == "after-commit" else "admission-before-commit", owner=1)
            elif action.startswith("race-"):
                facts = dict(winner=0, mapped=2)
            elif action == "wrong-store":
                facts = dict(operation="start" if log[-1]["action"] == "wrong-store" else "inspect")
            elif action == "queued-both":
                note("first-waiter", holder="driver", waiter=engine)
                other = "rust" if engine == "blood" else "blood"
                facts = dict(holder=engine, waiter=other)
            elif action == "one-winner":
                facts = dict(contender=other, members=4 if engine == "rust" else 1,
                             payload=payload(f"{other}:{kind}:None"))
            elif name == "other-revision" and action in ("inspect", "start-Q"):
                facts = dict(exit=5)
            elif action == "ordinary-argv":
                facts = dict(exit=7)
            elif action == "invoke" and case == "usage-01":
                facts = dict(exit=2)
            elif action == "canonical":
                entry = row["probes"]["canonical"][canonical]
                canonical += 1
                facts = dict(bytes=entry["inputBytes"], exit=entry["exit"])
            elif action.startswith("document-"):
                facts = dict(exit=2 if name.endswith("129") else 0)
            elif action == "consent-refused":
                facts = dict(resolverCalls=0, usableStage=log[-1]["action"] != action)
                checkpoint(head)
                checkpoint(head)
            elif action in ("completed-copy", "unreleased-copy", "replace-link"):
                if action == "unreleased-copy":
                    checkpoint(3)
                    checkpoint(3)
                note("physical-delta", fields=8 if action == "unreleased-copy" else 10)
                if action == "unreleased-copy":
                    checkpoint(3)
                if action != "replace-link":
                    facts = dict(healthy=True, exactDelta=True, head=8 if action == "completed-copy" else 3)
            elif case == "identity-01" and action == "wait-committed":
                hit("wait-committed")
            elif case == "identity-01" and (action == "export" or action == "output" and log[-1]["action"] == "export"):
                facts = dict(exit=6)
            elif action == "wait-committed" and wait:
                collect = (case, name, kind) == (TIMER, "before", "test")
                real = not timer or name in ("before", "after")
                if private:
                    hit("capture-before-cleanup" if collect else "wait-committed", 100001 if real else 100000)
                checkpoint(4)
                if collect:
                    checkpoint(4)
                if real:
                    note("schedule-bracket", captureReapedMs=99998, scheduled=100000, privateMs=100006,
                         hitMs=100002 if private else None, inspectMs=None if collect else 100008,
                         firstWaitingMs=100002 if private else 100006, uncertaintyUs=2002)
                if not collect:
                    note("capture-cleanup", scratchRemoved=True, transcriptUnlinked=True)
                facts = dict(scheduled=100000, due=due)
            elif action == "cleanup-ack":
                hit("wait-committed", 100012)
                note("capture-cleanup", scratchRemoved=True, transcriptUnlinked=True)
            elif action == "wrong-epoch" and timer:
                facts = dict(refused=3)
            elif action == "await-terminal" and timer:
                if name == "before":
                    note("pre-due-inspect", waiting=2)
                samples = []
                if name == "due-minus-one":
                    hit("poll-empty", due-1, 3)
                    samples = [[due-1, due, due, None]]
                    note("decisions", samples=samples)
                if private:
                    hit("fire-committed", fire, 3)
                launch(7)
                if name in ("before", "after"):
                    note("dispatch-bracket", uncertaintyUs=2001, receiptAfterInvokeUs=10000,
                         launchAfterInvokeUs=elapsed*1000-100, execAfterInvokeUs=elapsed*1000)
                    if name == "before":
                        samples = [[invoke+10, due, due, None]]
                if private:
                    note("decisions", samples=samples + [[fire, due, None, 5]])
                facts = dict(fired=fire, started=fire, takeoverToExecMs=elapsed,
                             releaseAfterEligibilityMs=elapsed - max(0, due-invoke))
                checkpoint(8)
            elif case == "wire-01" and action == "wait-committed":
                facts = row["direct"]
                for size in (1, 4, 5):
                    note("fragment", transport=facts["transport"], bytes=size)
            elif case == "wire-01" and (action in ("inspect-blocked", "inspect-failed")
                                         or action == "start" and name.startswith("mapper-")):
                wire = self.probes[case]
                recipe = {**wire["malformed"]["trials"], **wire["mapperFaults"]["trials"]}.get(name, {})
                if recipe:
                    note("whole-group-exit", elapsedUs=500)
                size = len(bytes.fromhex(recipe["hex"])) if "hex" in recipe else 320
                if action == "inspect-failed":
                    size = 218 if name == "failed" else 227
                if "prependBody" in recipe:
                    size = 489 if name.endswith("-failed") else 591
                    note("ordinary-component", hostReplyBytes=0, externalRequests=0, effectRecords=0,
                         stdoutEnded=True, writes=1, acceptedBytes=size, exit=0)
                facts = dict(bytes=size, exit=recipe.get("exit", 0))
                if action == "start":
                    facts.update(mapperExit=facts["exit"], exit=2)
            elif action in ("fail-prepare", "substitute-handler"):
                hit("prepared")
                checkpoint(1)
            elif action == "inspect-ready" and case == "pre-start-01":
                checkpoint(1)
                facts = dict(exit=6)
            elif action == "after-claim":
                hit("claimed")
                checkpoint(2)
            elif action == "check-requeue":
                hit("prepared", owner=3)
                checkpoint(3)
            elif action == "wait-committed" and case == "pre-start-01":
                launch(5)
                hit("wait-committed", owner=3)
            elif action in ("before-release", "before-delivery", "mid-header", "withhold-exit"):
                hit({"before-release": "started", "before-delivery": "released"}.get(action, action))
            elif action == "confirm-exit" and name in ("before-delivery", "mid-header"):
                note("delivery", bytes=2 if name == "mid-header" else 0, ownerReaped=True, groupReaped=True)
            elif action == "watch-no-retry" and name == "after-entry":
                facts = dict(elapsedMs=10020)
            elif action in ("takeover-older", "drain-older", "takeover-idle"):
                facts = dict(refused=1, exit=4)
            elif action == "confirm-finish" and name.startswith("owner-"):
                note("guard-evidence", transcript=True, separateExitFacts=True)
            elif action == "watchdog":
                note("guard-deadline", **guard_deadline(peer))
                facts = dict(elapsedMs=60020, releaseBracketUs=101 if peer else 81, reapedByMs=60031)
            elif action == "pause-reporter":
                hit("reporter-ready")
            elif action == "submit-stale":
                hit("stale-rejected")
                facts = dict(inject=name, expectedHead=2 if name == "stale-head" else 3,
                             expectedEpoch=1 if name == "stale-epoch" else 2)
            elif action == "wait-committed" and case in ("timer-consumed-01", "stale-owner-01"):
                hit("wait-committed")
            elif action == "pause-takeover":
                hit("takeover-observed", due+1)
            elif action in ("after-fire", "before-fire", "pause-before-writer"):
                hit("fire-committed" if action == "after-fire" else "fire-before-commit", due)
            elif action == "pause-winner":
                hit("takeover-acquired", due+1, 3)
            elif action == "stale-exit" and name != "delayed-reporter":
                facts = dict(exit=4)
            elif action == "check-wait":
                facts = dict(head=4, epoch=3, entries=1)
            elif action in ("inspect-completed", "await-terminal", "check-fired-prefix"):
                if not (action == "check-fired-prefix" and combined):
                    launch(7)
                if name == "takeover-first":
                    note("takeover-dispatch", head=7, execAfterInvokeUs=40000)
                checkpoint(8)
            note(action, **facts)
            if action == "inspect" and exits:
                note(name, exit=exits[inspect])
                inspect += 1
            if action == "start-to-cut":
                if case == "admission-01":
                    note("admission-root-unlocked")
                elif name == "after-publication":
                    note("publication-membership", members=4 if engine == "rust" and not peer else 1)
            if action == "worker" and epoch == 2:
                if log is not row["order"]:
                    hit("started")
                elif case != "pre-start-01" and name != "before-release":
                    launch(3)
            if action == "kill-reap" and wait:
                if (case, name, kind) == (TIMER, "before", "release"):
                    note("release-arm-ignored", unread=True, replyBytes=0)
                checkpoint(4)
            if action in ("inspect-blocked", "inspect-failed") or action == "wait-committed" and not wait:
                checkpoint(6 if name == "claimed" else 4)
            if action == "after-fire":
                checkpoint(7 if combined else 5)
            if action in ("before-fire", "pause-before-writer"):
                checkpoint(4)
        if case == "mapper-01":
            if name == "timeout":
                note("mapper-deadline", limitMs=5000, exit=-9, forkToExecUs=200, firstSignal=9,
                     signalUs=5000100, signalAcceptedUs=5000200, signalBoundUs=5500000, exitUs=5000300,
                     refusalUs=5000500, reapedBeforeRefusal=True, engineReapConfirmed=True,
                     reapedByUs=5000500, operatorExitUs=5000600)
                note(name, exit=-9, elapsedMs=5000)
            else:
                note(name, exit=0 if head else 2, elapsedMs=50)
        if "unreleased" in row:
            head = 8  # Top-level transactions belong to the completed source.
        tx = [1, 2, 3, 4, 5, 5, 5, 6] if combined and head == 8 else list(range(1, head+1))
        entries = 0 if name in ("before-delivery", "mid-header") else starts
        return dict(row, transactions=tx, starts=starts, entries=entries)


def guard_deadline(peer):
    member = dict(firstSignal=9, signalUs=60010000, signalFromGuardUs=60011000, signalAcceptedUs=60010100,
                  killUs=60010000, killFromGuardUs=60011000, killAcceptedUs=60010100, exit=-9,
                  exitUs=60020100, exitFromGuardUs=60021100)
    return dict(releaseBracketUs=101 if peer else 81, clockSource="send" if peer else "grant",
                releaseSendUs=0 if peer else 20, releaseUpperUs=100,
                guardUs=-1000, releaseBeginUs=-200 if peer else 10, releaseAcceptedUs=100, releaseReceivedUs=120,
                exerciseUs=60000000, signalBoundUs=60500000, cleanupBoundUs=65000000,
                reapedByUs=60030000, createUs=200, forkUs=250, execUs=300, reporterExitUs=60040000,
                reporterFromGuardUs=60041000, members=[member, member.copy()])


def failure(change, original, timer):
    """Record exactly the interrupted prefix, or just the calls of a replaced verifier."""
    order, actions = deepcopy(original["order"]), original["actions"].copy()
    if original["case"] == "lost-start-01":
        # run.py:283 empties the log and the actions. The clock keeps running.
        ms = order[-1]["ms"] + 1
        order, actions = [], []
        for name in ("matching-proof", "foreign-proof", "fence-proof"):
            for _ in range(2):  # schedules.py:628 and 647
                order.append(dict(action="checkpoint", ms=ms, head=4, entries=1, epoch=4))
            if timer["verification"][name]["mutant"] == change:
                break
            actions.append(name)
            order.append(dict(action=name, ms=ms, assertion=timer["verification"][name]["assertion"]))
    else:
        end = {"duplicate-entry": "decisions", "reset-timer": "takeover", "reset-dispatch": "dispatch-bracket",
               "session-drift": "inspect-wait", "forged-replay": "start-discard",
               "same-wrong-answer": "await-terminal", "leaked-fence": "capture-before-cleanup",
               "swapped-history": "worker", "projection-drift": "capture-before-cleanup",
               "disposition-drift": "dispatch", "admission-drift": "decisions",
               "mixed-admission": "race-P-Q", "wrong-cut": "dispatch", "short-capture": "wait-committed"}[change]
        # The leaked field is in public inspect, after the first private
        # WAITING check. Projection drift fails in that private check itself.
        stop = order.index(item(order, action=end)) + 1
        if change == "leaked-fence":
            stop += 1
        order = order[:stop]
        if change == "reset-dispatch":
            order[-1].update(launchAfterInvokeUs=2010000, execAfterInvokeUs=2020000)
            item(order, action="dispatch", head=7)["afterAckUs"] = 2010000
        actions = [e["action"] for e in order if e["action"] in actions and "occurrence" not in e]
    return dict(case=original["case"], trial=original["trial"], seed=1, order=order, actions=actions)


def peers(f):
    """Wrap the independent test_plan verdicts in the driver's setup and identity records."""
    rows, subjects = [f.judge], []
    controls = control_cases()

    def identify(label, combined=False):
        nonlocal engine, current
        current = label
        engine = "blood" if combined else "rust"
        variant = "protocol-failed" if label == "disposition-drift" else "ordinary"
        record, _ = f.identify(engine, "test", variant, 2000, label)
        subjects.append(record)
        rows.append(record)
        return record["descriptorSha256"]

    def exercise(case, trial):
        row = f.trial(engine, "test", case, trial, current)
        rows.append(row)
        return row

    def verifiers(valid, origin):
        """run.py:269-299. No new descriptor, and no paired runs of their own."""
        for name in ("accept-all", "reject-all", "attempt-id-only"):
            script, _ = f.identify("rust", "test", "ordinary", 2000, name)
            record = deepcopy(valid)
            record["subject"] = name
            record["payloads"]["verifier"] = script["payloads"]["verifier"]
            subjects.append(record)
            rows.append(record)
            rows.append(dict(item(controls, control=name), replay=failure(name, origin, f.timer)))
            verdict = item(controls, case=name).copy()
            del verdict["actions"]
            rows.append(dict(verdict, variants=[dict(change=name, combined=False, trial="before",
                                                     descriptorSha256=valid["descriptorSha256"])]))

    engine = current = None
    identify("role-peer")
    races = []
    for name in ("admission-p", "admission-q"):
        verdict = item(controls, trial=name)
        base = f.trial("rust", "test", "admission-01", "conflict-race", current)
        base.update(order=verdict["order"])
        races.append(base)
        rows.append(dict(base, result="pass", case="valid-orderings", trial=name, schedule=verdict["schedule"]))
    for case in ("wire-01", "descriptor-01", "codec-01", "cli-01", "usage-01", "mapper-01",
                 "admission-01", "root-01", "settings-01", "consent-01"):
        for column, trials in f.cases[case].items():
            if column == "both" and case != "root-01" or column == "instrumented" and case in ("admission-01", "root-01"):
                for name in trials:
                    exercise(case, name)
    for combined, writer in ((False, "separate"), (True, "combined")):
        descriptor = identify(writer + "-peer", combined)
        for leg in ("before", "after"):
            trial = leg + "-" + writer
            setup = exercise(TIMER, leg)
            rows.append(dict(setup, result="pass", case="valid-orderings", trial=trial,
                             schedule=item(controls, trial=trial)["schedule"]))
            if not combined:
                dispatch = "dispatch-"+leg
                answer = item(controls, trial=dispatch)
                rows.append(dict(result="pass", case="valid-orderings", trial=dispatch, seed=1,
                                 schedule=answer["schedule"], offsets=answer["offsets"], samples=answer["samples"],
                                 descriptorSha256=descriptor))
                rows.append(item(controls, result="exercise", timing=dispatch))
        if not combined:
            lost = exercise(*LOST)
            verifiers(subjects[-1], lost)
            for name in ("matching-proof", "foreign-proof", "fence-proof"):
                exercise("evidence-pair-01", name)
            rows.append(dict(result="pass", case="valid-orderings", trial="verifier", seed=1,
                             schedule=["trial:verifier"], descriptorSha256=descriptor,
                             order=item(controls, trial="verifier")["order"]))
        for name in ("due-minus-one", "due", "due-plus-one"):
            exercise(TIMER, name)
        if combined:
            exercise("stale-owner-01", "fire-first")
            exercise("timer-consumed-01", "after-fire")

    for name in ("duplicate-entry", "reset-timer", "reset-dispatch", "session-drift", "forged-replay",
                 "same-wrong-answer", "leaked-fence", "swapped-history", "projection-drift",
                 "mixed-admission", "wrong-cut", "short-capture"):
        variants = []
        for catch in (c for c in controls if c.get("control") == name):
            change, combined, timing = catch["change"], catch["combined"], catch["timing"]
            descriptor = identify(change, combined)
            if name == "mixed-admission":
                origin = races[0]
            else:
                case = "wire-01" if change == "disposition-drift" else TIMER
                origin = f.trial(engine, "test", case, timing, current)
            rows.append(dict(catch, replay=failure(change, origin, f.timer)))
            variants.append(dict(change=change, combined=combined, trial=timing, descriptorSha256=descriptor))
        if name not in ("wrong-cut", "short-capture"):
            verdict = item(controls, case=name).copy()
            del verdict["actions"]
            rows.append(dict(verdict, variants=variants))
    engine, current = "rust", "role-peer"
    for case in ("drain-01", "stale-owner-01", "pre-start-01", "lost-start-01", "timer-consumed-01", "guard-01"):
        for names in f.cases[case].values():
            for name in names:
                if name != "after-entry":
                    exercise(case, name)
    rows.append(dict(**f.inventory, result="complete", command="controls", cells=22))
    return deepcopy(rows), subjects


class Receipts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.f = Fixture("promotion")
        cls.engine = cls.f.engine_rows()
        cls.judge, cls.subjects = peers(cls.f)

    def read(self, data, engine="rust", kind="test"):
        f = self.f
        return receipts.engine(data, f.info, f.batch, engine, kind, f.subjects[engine, kind], pins=f.pins)

    def compare(self, f, directory, rows, totals):
        selected = receipts.controls(stream(rows), f.judge, f.batch, self.subjects, pins=f.pins)
        self.assertEqual(Counter(r["result"] for r in selected), {"caught": 19, "exercise": 2, "pass": 22})
        results = {name: [] for name in f.batch.subjects}
        for engine, kind in BUILDS:
            raw = stream(f.engine_rows(engine, kind))
            converted = receipts.engine(raw, f.info, f.batch, engine, kind, f.subjects[engine, kind], pins=f.pins)
            self.assertEqual(set(converted), set(results))
            self.assertEqual(sum(map(len, converted.values())), totals[kind])
            for name, group in converted.items():
                results[name].extend(group)
        paths = {name: directory / (name+"l") for name in results}
        for name, group in results.items():
            paths[name].write_bytes(stream(group))
        self.assertEqual(f.batch.check(SCOPE, selected, paths.items()), 2*sum(totals.values()))
        for name, group in results.items():
            paths[name].write_bytes(stream(r for r in group if r["engine"] == "rust"))
        with self.assertRaisesRegex(Rejected, "^missing-engine$"):
            f.batch.check(SCOPE, selected, paths.items())

    def test_all_builds_and_omitted_engine(self):
        with TemporaryDirectory() as path:
            self.compare(Fixture("pr"), Path(path), self.judge, dict(test=183, release=129))
            self.compare(self.f, Path(path), self.judge, dict(test=188, release=131))

    def test_real_capture_windows(self):
        expected = [(case, leg) for case in (TIMER, "timer-replay-60") for leg in ("before", "after")]
        expected += [("settings-01", "takeover-" + suffix) for suffix in ("missing", "relative")]
        for kind, total in (("test", 188), ("release", 131)):
            rows = self.f.engine_rows(kind=kind)
            actual = [(r["case"], r["trial"]) for r in rows for e in r.get("order", [])
                      if isinstance(e, dict) and e["action"] == "schedule-bracket"]
            self.assertCountEqual(actual, expected)
            for case, trial in expected:
                row = item(rows, case=case, trial=trial)
                stamp = item(row["order"], action="schedule-bracket")
                self.assertEqual(stamp["hitMs"] is None, kind == "release")
                self.assertEqual(stamp["inspectMs"] is None, (case, trial, kind) == (TIMER, "before", "test"))
                # Same-millisecond completion and visibility are legal. A public
                # WAITING reply can beat the private post-read on release.
                stamp["captureReapedMs"] = stamp["scheduled"]
                stamp["uncertaintyUs"] = 34001 if case == "timer-replay-60" else 5001
                if kind == "release":
                    stamp["inspectMs" if trial == "before" else "privateMs"] = stamp["scheduled"]
                    stamp["firstWaitingMs"] = stamp["scheduled"]
                elif trial == "after":
                    stamp["uncertaintyUs"] = 2001
                    stamp["privateMs"] = stamp["hitMs"]
            flat = [r for group in self.read(stream(rows), kind=kind).values() for r in group]
            self.assertEqual(len(flat), total)
            self.assertTrue(all("schedule-bracket" not in r["schedule"] for r in flat))

    def test_invalid_capture_times_and_sources(self):
        sources = {"test": self.engine, "release": self.f.engine_rows(kind="release")}
        for kind, case, trial, change in (
                ("test", TIMER, "before", dict(captureReapedMs=98999)),  # before invocation
                ("test", TIMER, "before", dict(captureReapedMs=100001)),  # S before reap
                ("test", TIMER, "before", dict(scheduled=99999)),  # inside bracket, different wait
                ("test", TIMER, "before", dict(privateMs=None)),
                ("test", TIMER, "before", dict(privateMs=True)),
                ("test", TIMER, "before", dict(privateMs=99999, firstWaitingMs=99999)),
                ("test", TIMER, "before", dict(hitMs=None, firstWaitingMs=100006)),
                ("test", TIMER, "before", dict(hitMs=100000, firstWaitingMs=100000)),  # before cut clock
                ("test", TIMER, "before", dict(inspectMs=100008)),
                ("test", TIMER, "before", dict(firstWaitingMs=100006)),  # ignores earlier hit
                ("test", TIMER, "after", dict(inspectMs=None)),
                ("test", TIMER, "after", dict(inspectMs=102000)),
                ("test", TIMER, "after", dict(uncertaintyUs=2000)),
                ("test", TIMER, "after", dict(uncertaintyUs=5002)),
                ("test", "timer-replay-60", "before", dict(inspectMs=None)),
                ("test", "timer-replay-60", "after", dict(uncertaintyUs=34002)),
                ("test", "settings-01", "takeover-missing", dict(hitMs=False)),
                ("release", "settings-01", "takeover-relative", dict(hitMs=100007)),
                ("release", TIMER, "before", dict(inspectMs=99999, firstWaitingMs=99999)),
                ("release", TIMER, "before", dict(inspectMs=100005)),  # ignores earlier inspect
                ("release", TIMER, "after", dict(inspectMs=None)),
                ("release", "timer-replay-60", "before", dict(extra=0))):
            rows = deepcopy(sources[kind])
            order = item(rows, case=case, trial=trial)["order"]
            item(order, action="schedule-bracket").update(change)
            with self.subTest(kind=kind, case=case, trial=trial, change=change), self.assertRaises(Rejected):
                self.read(stream(rows), kind=kind)

    def test_capture_order_and_cardinality(self):
        for case, trial, change in (
                (TIMER, "before", "duplicate"), (TIMER, "before", "missing-field"),
                (TIMER, "before", "early"), (TIMER, "before", "late"), (TIMER, "before", "action"),
                (TIMER, "after", "wrong-head"), ("timer-replay-60", "before", "late"),
                ("timer-replay-60", "after", "missing"), ("settings-01", "takeover-relative", "missing"),
                ("settings-01", "takeover-missing", "due")):
            rows = deepcopy(self.engine)
            row = item(rows, case=case, trial=trial)
            order = row["order"]
            stamp = item(order, action="schedule-bracket")
            i = order.index(stamp)
            if change == "missing":
                del order[i]
            elif change == "duplicate":
                order.insert(i, stamp)
            elif change == "missing-field":
                del stamp["inspectMs"]  # null is required
            elif change == "action":
                row["actions"].insert(row["actions"].index("wait-committed"), "schedule-bracket")
                row["schedule"] = ["trial:" + trial, *row["actions"]]
            elif change == "wrong-head":
                order[i-1]["head"] = 3
            elif change == "due":
                item(order, action="wait-committed", scheduled=100000)["due"] += 1
            else:
                j = i-1 if change == "early" else i+1
                order[i], order[j] = order[j], order[i]
                order[i]["ms"], order[j]["ms"] = order[j]["ms"], order[i]["ms"]
            with self.subTest(case=case, trial=trial, change=change), self.assertRaises(Rejected):
                self.read(stream(rows))

    def test_unexpected_capture_bracket(self):
        source = item(self.engine, case=TIMER, trial="after")["order"]
        stamp = item(source, action="schedule-bracket")
        for case, trial in ((TIMER, "due-minus-one"), ("timer-replay-60", "due"),
                            ("settings-01", "worker-relative"), ("wire-01", "split"),
                            ("timer-consumed-01", "before-fire")):
            rows = deepcopy(self.engine)
            order = item(rows, case=case, trial=trial)["order"]
            i = next(i for i, event in enumerate(order) if "occurrence" not in event
                     and event["action"] in ("capture-cleanup", "wait-committed"))
            order.insert(i, dict(stamp, ms=order[i]["ms"]))
            with self.subTest(case=case, trial=trial), self.assertRaises(Rejected):
                self.read(stream(rows))

    def test_verify_exec_requires_the_successor_and_committed_fire(self):
        for kind, trial in (("test", "before"), ("test", "due-minus-one"), ("release", "after")):
            rows = self.f.engine_rows(kind=kind)
            order = item(rows, case=TIMER, trial=trial)["order"]
            dispatch = item(order, action="dispatch", head=7)
            order.remove(dispatch)
            if kind == "release":
                anchor = item(order, action="takeover")
                dispatch["epoch"] = 2  # still the dead owner's epoch
            else:
                anchor = item(order, action="fire-committed")
            dispatch["ms"] = anchor["ms"]
            order.insert(order.index(anchor), dispatch)
            with self.subTest(kind=kind, trial=trial), self.assertRaisesRegex(Rejected, "observation-order"):
                self.read(stream(rows), kind=kind)

    def test_dispatch_clocks_must_fit_the_real_window(self):
        rows = deepcopy(self.engine)
        order = item(rows, case=TIMER, trial="before")["order"]
        bounds = item(order, action="dispatch-bracket")
        bounds["receiptAfterInvokeUs"] = 600000
        item(order, action="dispatch", head=7)["afterAckUs"] = bounds["execAfterInvokeUs"] - 600000
        with self.assertRaisesRegex(Rejected, "dispatch-window"):
            self.read(stream(rows))

        for leg in ("before", "after"):
            rows = deepcopy(self.judge)
            order = item(rows, change="reset-dispatch", timing=leg)["replay"]["order"]
            bounds = item(order, action="dispatch-bracket")
            bounds["execAfterInvokeUs"] = 12000000
            item(order, action="dispatch", head=7)["afterAckUs"] = 12000000 - bounds["receiptAfterInvokeUs"]
            with self.subTest(leg=leg), self.assertRaisesRegex(Rejected, "dispatch-window"):
                receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects, pins=self.f.pins)

    def test_guard_deadline_is_one_timeline(self):
        for target, key, value in (("deadline", "reporterFromGuardUs", 1),
                                   ("deadline", "execUs", 60015000),
                                   ("deadline", "guardUs", -5000),
                                   ("leader", "signalFromGuardUs", 42),
                                   ("leader", "killAcceptedUs", 60020000),
                                   ("helper", "exitFromGuardUs", 59000000),
                                   ("watchdog", "elapsedMs", 64999)):
            rows = deepcopy(self.engine)
            order = item(rows, trial="owner-stuck")["order"]
            deadline = item(order, action="guard-deadline")
            targets = dict(deadline=deadline, leader=deadline["members"][0], helper=deadline["members"][1],
                           watchdog=item(order, action="watchdog"))
            targets[target][key] = value
            with self.subTest(target=target, key=key), self.assertRaises(Rejected):
                self.read(stream(rows))

        rows = deepcopy(self.engine)
        order = item(rows, trial="live-watchdog")["order"]
        deadline = item(order, action="guard-deadline")
        # Separate termination and escalation. A guard-relative sample may
        # include the carry from two independently truncated intervals.
        deadline["members"][1].update(firstSignal=15, signalUs=60008000, signalFromGuardUs=60009001,
                                      signalAcceptedUs=60008100)
        self.read(stream(rows))

    def test_known_probe_bytes(self):
        vectors = json.loads((SUITE / "vectors/ids.json").read_bytes())["vectors"]
        identity = item(self.engine, trial="fixed-vectors")["probes"]["identity"]
        self.assertEqual(identity, dict(engine="rust", revision=item(vectors, name="revision")["id"]))
        subject, doc = self.f.identify("rust", "test", "ordinary", 2000)
        original = encode(doc)[:-1]
        doc["payloads"]["handler"] = self.f.changed
        for name, raw in (("stale-pin", encode(doc)[:-1]), ("changed-handler", original)):
            probe = item(self.engine, trial=name)["probes"]["declarations"]
            self.assertEqual(probe, [dict(bytes=len(raw), sha256=sha(raw), pin=subject["descriptorSha256"],
                                          handler=self.f.changed)])
        extra = original + b"[]"
        trailing = item(self.engine, trial="trailing")["probes"]
        self.assertEqual(trailing["declarations"][1]["pin"], sha(extra))
        self.assertEqual(trailing["canonical"][1], dict(inputBytes=len(extra), inputSha256=sha(extra),
                                                        exit=2, stdoutBytes=0, stdoutSha256=sha(b"")))

    def test_fire_and_claim_in_one_commit(self):
        rows = deepcopy(self.engine)
        item(rows, case=TIMER, trial="before")["transactions"] = [1, 2, 3, 4, 5, 5, 6, 7]
        # Takeover abandons the interrupted claim, then reclaims before launching.
        row = item(rows, case="timer-consumed-01", trial="after-fire")
        row["transactions"] = [1, 2, 3, 4, 5, 5, 6, 7, 8, 9]
        item(row["order"], action="checkpoint", head=5)["head"] = 6
        item(row["order"], action="checkpoint", head=8)["head"] = 10
        second = item(row["order"], action="dispatch", head=7)
        second["head"] = 9
        self.assertEqual(sum(map(len, self.read(stream(rows)).values())), 188)
        second["head"] = 7
        with self.assertRaises(Rejected):
            self.read(stream(rows))

    def test_private_reads_cannot_be_replaced_by_the_last_head(self):
        for trial, head in (("changed-handler", 0), ("trailing", 0), ("flag-order", 0),
                            ("mapper-exit", 0), ("missing-omit", 0), ("same-race", 1),
                            ("first-use-race", 1), ("claimed", 2), ("claimed", 3),
                            ("due", 1), ("missing-start", 3)):
            rows = deepcopy(self.engine)
            row = item(rows, trial=trial)
            order = row["unreleased" if trial == "missing-start" else "order"]
            order.remove(item(order, action="checkpoint", head=head))
            with self.subTest(trial=trial, head=head), self.assertRaises(Rejected):
                self.read(stream(rows))

    def test_hit_cannot_move_across_the_action_it_proves(self):
        for trial, hit, mark in (("before-commit", "admission-before-commit", "kill-submitter"),
                                 ("after-publication", "root-published", "kill-submitter"),
                                 ("before-release", "started", "kill-reap"),
                                 ("claimed", "claimed", "kill-reap"),
                                 ("stale-head", "stale-rejected", "resume-reporter"),
                                 ("before-fire", "fire-before-commit", "kill-reap")):
            rows = deepcopy(self.engine)
            order = item(rows, trial=trial)["order"]
            event = item(order, action=hit, occurrence=1)
            order.remove(event)
            anchor = item(order, action=mark)
            event["ms"] = anchor["ms"]
            order.insert(order.index(anchor)+1, event)
            with self.subTest(trial=trial), self.assertRaisesRegex(Rejected, "observation-order"):
                self.read(stream(rows))

    def test_identify_only_and_additional_measurements(self):
        f = self.f
        subjects = f.subjects["rust", "test"]
        data = stream(self.engine)
        self.assertEqual(receipts.engine(data, f.info, f.batch, "rust", "test", subjects), self.read(data))
        raw = stream(self.judge)
        self.assertEqual(receipts.controls(raw, f.judge, f.batch, self.subjects),
                         receipts.controls(raw, f.judge, f.batch, self.subjects, pins=f.pins))
        rows = deepcopy(self.engine)
        item(rows, trial="changed-handler")["probes"]["declarations"][0]["handler"]["sha256"] = digest("other")
        with self.assertRaises(Rejected):
            receipts.engine(stream(rows), f.info, f.batch, "rust", "test", subjects)
        for field in ("revision", "descriptorSha256", "witnessSha256"):
            rows = deepcopy(self.judge)
            item(rows, trial="split")[field] = item(rows, trial="regular-file")[field]
            with self.subTest(field=field), self.assertRaises(Rejected):
                receipts.controls(stream(rows), f.judge, f.batch, self.subjects)
        for field in ("witness", "changedHandler", "variants"):
            pins = deepcopy(f.pins)
            if field == "variants":
                pins[field]["split"]["bytes"] += 1
            else:
                pins[field]["sha256"] = digest("other")
            with self.subTest(field=field), self.assertRaises(Rejected):
                receipts.controls(raw, f.judge, f.batch, self.subjects, pins=pins)

    def test_strict_jsonl_and_redaction(self):
        data = stream(self.engine)
        for invalid in (b"", b"\xef\xbb\xbf"+data, b"\xff"+data, data[:-1], data+b"\n",
                        data.replace(b"\n", b"\r\n", 1), data + data,
                        b" " * receipts.LINE_LIMIT + data, b"x" * (receipts.REPORT_LIMIT + 1),
                        data.replace(b'"seed":1', b'"seed":1,"se\\u0065d":1', 1),
                        data.replace(b'"bytes":', b'"bytes":1,"bytes":', 1),
                        data.replace(b'"seed":1', b'"seed":1e0', 1),
                        data.replace(b'"seed":1', b'"seed":-0', 1),
                        data.replace(b'"seed":1', b'"seed":NaN', 1),
                        data.replace(b'"seed":1', b'"seed":9007199254740992', 1),
                        data.replace(b'"seed":1', b'"seed":"private-sentinel"', 1)):
            with self.assertRaises(Rejected) as caught:
                self.read(invalid)
            self.assertRegex(str(caught.exception), r"^[a-z-]{1,64}$")

    def test_header_subject_and_completion(self):
        for i, change in ((0, dict(driverSha256="0"*64)), (0, dict(promotion=1)),
                          (0, dict(command="controls")), (0, dict(commit="2"*40)), (0, dict(extra=None)),
                          (1, dict(subject="blood")), (1, dict(seed=True)), (1, dict(payloads={})),
                          (1, dict(sourceLocks={})), (-1, dict(cells=183)), (-1, dict(command="controls")),
                          (-1, dict(caseBundleCommit="2"*40)), (-1, dict(result="incomplete"))):
            rows = deepcopy(self.engine)
            rows[i].update(change)
            with self.subTest(change=change), self.assertRaises(Rejected):
                self.read(stream(rows))
        rows = self.engine
        for altered in (rows[:-1], rows[1:], rows[:1]+rows[2:], rows[:2]+rows[1:], rows+rows[-1:],
                        rows[:-7]+rows[-6:], rows[:2]+rows[3:], rows[:3]+rows[2:], rows[:3]+rows[2:3]+rows[4:]):
            with self.assertRaises(Rejected):
                self.read(stream(altered))
        for build in (("blood", "test"), ("rust", "release")):
            with self.assertRaises(Rejected):
                self.read(stream(rows), *build)

    def test_subjects_for_every_partition(self):
        f = self.f
        for action in ("omit", "swap", "stale"):
            subjects = deepcopy(f.subjects["rust", "test"])
            name, other = "effect-request-2000.json", "effect-request-failed-2000.json"
            if action == "omit":
                del subjects[name]
            elif action == "swap":
                subjects[name], subjects[other] = subjects[other], subjects[name]
            else:
                subjects[name]["sourceLocks"]["runtime"] = digest("stale")
            with self.subTest(action=action), self.assertRaises(Rejected):
                receipts.engine(stream(self.engine), f.info, f.batch, "rust", "test", subjects, pins=f.pins)

    def test_pass_cannot_override_a_missing_or_failed_trial(self):
        for change in ([dict(result=s) for s in ("skipped", "unsupported", "timeout", "failed", "unknown")] +
                       [dict(status="unsupported"), dict(assertion="timeout"), dict(engine="blood"),
                        dict(buildMode="release"), dict(seed=True), dict(seed=2), dict(delayMs=60000),
                        dict(revision="stale"), dict(descriptorSha256=digest("old")),
                        dict(engineSha256=digest("old")), dict(witnessSha256=digest("old")),
                        dict(stagedVariant="effect-request-failed"), dict(trial="effect-request-failed"),
                        dict(schedule=[]), dict(actions=[]), dict(order=[]), dict(entries=True),
                        dict(transactions=[1, 2, 3, 3])]):
            rows = deepcopy(self.engine)
            item(rows, trial="effect-request").update(change)
            with self.subTest(change=change), self.assertRaises(Rejected):
                self.read(stream(rows))
        rows = deepcopy(self.engine)
        stale = item(rows, case="stale-owner-01", trial="stale-epoch")
        stale["actions"].remove("submit-stale")
        stale["schedule"] = ["trial:stale-epoch", *stale["actions"]]
        with self.assertRaises(Rejected):
            self.read(stream(rows))

    def test_required_probe_evidence(self):
        for name, mutate in (
                ("stale-pin", lambda r: r["probes"]["declarations"][0].update(pin=digest("other"))),
                ("changed-handler", lambda r: r["probes"]["declarations"][0].update(handler=self.f.pins["variants"]["ordinary"])),
                ("order-equivalent", lambda r: r["probes"]["canonical"].reverse()),
                ("trailing", lambda r: r["probes"]["declarations"].pop()),
                ("bom", lambda r: r["probes"]["canonical"][0].update(exit=0)),
                ("other-revision", lambda r: r["probes"]["changed"].update(revision=r["revision"])),
                ("fixed-vectors", lambda r: r.update(probes={})),
                ("changed-start", lambda r: r.pop("unreleased")),
                ("missing-start", lambda r: item(r["unreleased"], action="unreleased-copy").update(head=8)),
                ("matching-proof", lambda r: r.update(verifierSha256=digest("other"))),
                ("foreign-proof", lambda r: r.update(assertion="evidence-fence")),
                ("split", lambda r: r.pop("direct")),
                ("backpressure", lambda r: r["direct"].update(pressure=False)),
                ("effect-request-failed", lambda r: item(r["order"], action="ordinary-component").update(writes=2)),
                ("first-use-race", lambda r: item(r["order"], action="one-winner").update(contender="rust")),
                ("first-use-race", lambda r: item(r["order"], action="one-winner").update(members=1)),
                ("after-publication", lambda r: item(r["order"], action="publication-membership").update(members=3)),
                ("timeout", lambda r: item(r["order"], action="mapper-deadline").update(signalUs=1)),
                ("live-watchdog", lambda r: item(r["order"], action="guard-deadline")["members"].pop()),
                ("due-minus-one", lambda r: item(r["order"], action="decisions").update(samples=[])),
                ("before", lambda r: item(r["order"], action="takeover").update(bracket=[102001, 102002])),
                ("after", lambda r: item(r["order"], action="dispatch-bracket").update(execAfterInvokeUs=2000000))):
            rows = deepcopy(self.engine)
            mutate(item(rows, trial=name))
            with self.subTest(name=name), self.assertRaises(Rejected):
                self.read(stream(rows))
        rows = self.f.engine_rows(kind="release")
        trial = item(rows, case=TIMER, trial="before")
        trial["order"].remove(item(trial["order"], action="release-arm-ignored"))
        with self.assertRaises(Rejected):
            self.read(stream(rows), kind="release")

    def test_both_wrong_peers_and_both_restart_legs(self):
        for name in ("same-wrong-answer", "reset-dispatch"):
            for index in (0, 1):
                for mutation in ("missing", "duplicate", "wrong-subject", "wrong-assertion", "wrong-summary"):
                    rows = deepcopy(self.judge)
                    a, b = [i for i, r in enumerate(rows) if r.get("control") == name]
                    i, j = (a, b) if index == 0 else (b, a)
                    if mutation == "missing":
                        del rows[i]
                    elif mutation == "duplicate":
                        rows[i] = rows[j]
                    elif mutation == "wrong-subject":
                        rows[i-1]["descriptorSha256"] = digest("other")
                    elif mutation == "wrong-assertion":
                        rows[i]["assertion"] = "timeout"
                    else:
                        item(rows, case=name)["variants"][index]["descriptorSha256"] = digest("other")
                    with self.subTest(name=name, index=index, mutation=mutation), self.assertRaises(Rejected):
                        receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects, pins=self.f.pins)

    def test_controls_require_setup_and_positive_evidence(self):
        for key, change in ((dict(subject="role-peer"), dict(seed=False)),
                            (dict(trial="admission-p"), dict(order=[])),
                            (dict(trial="after-combined"), dict(transactions=list(range(1, 9)))),
                            (dict(trial="before-separate"), dict(descriptorSha256=digest("other"))),
                            (dict(trial="verifier"), dict(order=[])),
                            (dict(trial="dispatch-before"), dict(samples=[])),
                            (dict(timing="dispatch-after"), dict(offsets=[])),
                            (dict(change="disposition-drift"), dict(replay=None)),
                            (dict(change="mixed-admission"), dict(matrix=1)),
                            (dict(change="leaked-fence"), dict(isolated=False)),
                            (dict(change="reject-all"), dict(isolated=1)),
                            (dict(change="wrong-cut"), dict(result="failed")),
                            (dict(trial="timeout"), dict(result="skipped")),
                            (dict(trial="effect-request"), dict(status="unsupported")),
                            (dict(trial="owner-stuck"), dict(result="timeout")),
                            (dict(result="complete"), dict(cells=43))):
            rows = deepcopy(self.judge)
            target = item(rows, **key)
            target.update(change)
            with self.subTest(key=key), self.assertRaises(Rejected):
                receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects, pins=self.f.pins)

    def test_real_dispatch_required_even_when_setup_and_pass_agree(self):
        for leg in ("before", "after"):
            for writer in ("separate", "combined"):
                for evidence in ("dispatch-bracket", "schedule-bracket"):
                    rows = deepcopy(self.judge)
                    passed = item(rows, trial=leg+"-"+writer)
                    setup = rows[rows.index(passed)-1]
                    for row in (setup, passed):
                        row["order"] = [e for e in row["order"] if e["action"] != evidence]
                    with self.subTest(leg=leg, writer=writer, evidence=evidence), self.assertRaises(Rejected):
                        receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)

    def test_capture_in_unpaired_exercises(self):
        for case, trial, peer in (("settings-01", "takeover-missing", "role-peer"),
                                  (TIMER, "before", "separate-peer"), (TIMER, "after", "combined-peer")):
            rows = deepcopy(self.judge)
            start = rows.index(item(rows, subject=peer))
            order = item(rows[start+1:], result="exercise", case=case, trial=trial)["order"]
            item(order, action="schedule-bracket")["scheduled"] -= 1
            with self.subTest(peer=peer), self.assertRaises(Rejected):
                receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects, pins=self.f.pins)

    def test_capture_in_interrupted_replays(self):
        reached = {"duplicate-entry", "reset-timer", "reset-dispatch", "session-drift",
                   "same-wrong-answer", "admission-drift", "short-capture"}
        source = item(self.judge, change="short-capture")["replay"]["order"]
        self.assertEqual([e["action"] for e in source[-2:]], ["schedule-bracket", "wait-committed"])
        for i, caught in enumerate(self.judge):
            if caught.get("result") != "caught":
                continue
            rows = self.judge.copy()
            rows[i] = deepcopy(caught)
            order = rows[i]["replay"]["order"]
            stamps = [e for e in order if e["action"] == "schedule-bracket"]
            key = caught["change"], caught["timing"], caught["combined"]
            with self.subTest(peer=key):
                self.assertEqual(len(stamps), int(caught["change"] in reached))
                if stamps:
                    order.remove(stamps[0])
                else:
                    order.append(dict(source[-2], ms=order[-1]["ms"]))
                with self.assertRaises(Rejected):
                    receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects, pins=self.f.pins)

        for change, fields in (("short-capture", dict(inspectMs=100008)),
                               ("session-drift", dict(captureReapedMs=100001)),
                               ("admission-drift", dict(firstWaitingMs=100006))):
            rows = deepcopy(self.judge)
            order = item(rows, change=change)["replay"]["order"]
            item(order, action="schedule-bracket").update(fields)
            with self.subTest(change=change), self.assertRaises(Rejected):
                receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)

    def test_interrupted_calls_need_the_actual_failure_boundary(self):
        for change in ("reject-all", "accept-all", "attempt-id-only"):
            for mutation in ("missing", "advanced", "empty"):
                rows = deepcopy(self.judge)
                order = item(rows, change=change)["replay"]["order"]
                self.assertEqual([r["action"] for r in order[-2:]], ["checkpoint"] * 2)
                if mutation == "missing":
                    order.pop()
                elif mutation == "advanced":
                    order[-1]["head"] = 5
                else:
                    order[-1]["entries"] = 0
                with self.subTest(change=change, mutation=mutation), self.assertRaises(Rejected):
                    receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)

        for mutation in ("lost-prefix", "earlier", "epoch", "extra-proof"):
            rows = deepcopy(self.judge)
            replay = item(rows, change="attempt-id-only")["replay"]
            order = replay["order"]
            if mutation == "lost-prefix":
                lost = item(rows, case=LOST[0], trial=LOST[1])
                replay.update(order=lost["order"] + order, actions=lost["actions"] + replay["actions"])
            elif mutation == "earlier":  # not on the lost trial's clock
                for event in order:
                    event["ms"] = 0
            elif mutation == "epoch":
                order[-1]["epoch"] = 3
            else:
                replay["actions"].append("fence-proof")
                order.append(dict(action="fence-proof", ms=order[-1]["ms"], assertion="evidence-fence"))
            with self.subTest(mutation=mutation), self.assertRaises(Rejected):
                receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)

        rows = deepcopy(self.judge)
        order = item(rows, change="mixed-admission")["replay"]["order"]
        order.append(dict(action="checkpoint", ms=order[-1]["ms"], head=1, entries=0, epoch=1))
        with self.assertRaisesRegex(Rejected, "mixed-admission"):
            receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)

    def test_replaced_verifiers_belong_to_the_separate_peer(self):
        names = [r["subject"] for r in self.subjects]
        self.assertEqual(names[:6], ["role-peer", "separate-peer", "accept-all", "reject-all",
                                     "attempt-id-only", "combined-peer"])
        valid = self.subjects[1]
        for i in (2, 3, 4):
            with self.subTest(verifier=names[i]):
                record = self.subjects[i]
                self.assertEqual(record["descriptorSha256"], valid["descriptorSha256"])
                self.assertEqual([k for k in valid["payloads"] if record["payloads"][k] != valid["payloads"][k]],
                                 ["verifier"])
            for mutation in ("unchanged", "engine", "shared"):
                # Keep the trusted list and the stream in agreement.
                rows, subjects = deepcopy(self.judge), deepcopy(self.subjects)
                for target in (subjects[i], item(rows, subject=names[i])):
                    if mutation == "engine":
                        target["payloads"]["engine"] = target["payloads"]["verifier"]
                    else:
                        source = valid if mutation == "unchanged" else self.subjects[3 if i == 2 else 2]
                        target["payloads"]["verifier"] = source["payloads"]["verifier"]
                with self.subTest(verifier=names[i], mutation=mutation), self.assertRaises(Rejected):
                    receipts.controls(stream(rows), self.f.judge, self.f.batch, subjects)
        # The three substitutions run before the separate peer's own verdicts.
        rows = self.judge
        start = rows.index(item(rows, subject="accept-all"))
        proof = rows.index(item(rows, case="evidence-pair-01"))
        self.assertEqual(proof - start, 9)
        with self.assertRaises(Rejected):
            receipts.controls(stream(rows[:start] + rows[proof:proof+4] + rows[start:proof] + rows[proof+4:]),
                              self.f.judge, self.f.batch, self.subjects)

    def test_private_and_public_capture_failures_have_distinct_prefixes(self):
        rows = deepcopy(self.judge)
        inspect = item(rows, change="leaked-fence")["replay"]["order"]
        private = item(rows, change="projection-drift")["replay"]["order"]
        self.assertEqual(inspect[-1]["action"], "checkpoint")
        self.assertEqual(private[-1]["action"], "capture-before-cleanup")
        checkpoint = inspect.pop()
        with self.assertRaises(Rejected):
            receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)
        inspect.append(checkpoint)
        private.append(dict(checkpoint, ms=private[-1]["ms"]))
        with self.assertRaises(Rejected):
            receipts.controls(stream(rows), self.f.judge, self.f.batch, self.subjects)


if __name__ == "__main__":
    unittest.main()
