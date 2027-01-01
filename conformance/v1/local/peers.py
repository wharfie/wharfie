"""Synthetic slices of M1's public, physical and private observations."""

from copy import deepcopy
from hashlib import sha256

from codec import canonical, decode, rejects, require
from matrix import expand
from wire import frame, only, stdout


def check_admission(manifest, schedules, ids):
    race = manifest["admission"]
    require((race["case"], race["trial"], race["callers"]) == ("admission-01", "conflict-race", ["P", "Q"])
            and schedules["cuts"][race["case"]][race["trial"]] == ["fresh", "race-P-Q", "inspect-ready"],
            "admission-race")
    paths = {"P": "/trial/input", "Q": "/trial/other"}
    argv = manifest["commands"]["start"]
    require((manifest["name"], manifest["workflowId"], manifest["path"], manifest["otherPath"])
            == ("check", "check", "input", "other")
            and argv == ["wharfie", "start", "check", "--name", "N", "--json", "--", "P"]
            and race["retainedInputs"] == ["events[0].body.input", "receipt.input", "invocations[0].input"],
            "admission-binding")
    current = dict(stepId="capture", stepIndex=0, status="READY", runStatus="RUNNING",
                   invocationStatus="RUNNABLE")
    scope = dict(appId="steady-file", revisionId=ids["revision"], runId=ids["run"])
    creation = dict(schemaVersion=1, kind="wharfie.portable.start", scope=scope, name="check",
                    workflowId="check", current=current, replayed=False)
    created = dict(exit=0, stderr="", stdout=canonical(creation) + b"\n")
    conflict = dict(exit=4, stderr="CONFLICT\n", stdout=b"")
    require(canonical(race["created"]) == canonical(dict(exit=0, stderr="", replayed=False, current=current))
            and race["conflict"] == dict(conflict, stdout=""), "admission-replies")

    def ready(path):
        caller = dict(metadata={})
        body = dict(name="check", workflowId="check", input=dict(path=path), caller=caller, planId=ids["plan"])
        event = dict(sequence=1, transaction=1, type="ADMITTED", observedAtUnixMs=90, epoch=1,
                     stepId="capture", stepIndex=0, body=body)
        receipt = dict(name="check", workflowId="check", input=dict(path=path), caller=caller,
                       admissionEpoch=1, admissionSessionDigest=sha256(b"admitting").hexdigest())
        invocation = dict(invocationId=ids["capture-invocation"], activityId="capture", stepId="capture",
                          input=dict(path=path), status="RUNNABLE", generation=0)
        work = dict(kind="ACTIVITY", targetId=invocation["invocationId"], runId=scope["runId"],
                    revisionId=scope["revisionId"], head=1, continuationId=ids["capture-continuation"],
                    dueAtUnixMs=None)
        cursor = dict(continuationId=work["continuationId"], current=current, disposition="ACTIVITY_RUNNABLE")
        return dict(scope=scope, head=1, events=[event], receipt=receipt, cursor=cursor, invocations=[invocation],
                    attempts=[], timer=None, outputs=[], authority=dict(state="IDLE", epoch=1, sessionDigest=None),
                    work=[work], holds=[], launches=0, entries=0, dispatches=0)

    def inputs(facts):
        return facts["events"][0]["body"], facts["receipt"], facts["invocations"][0]

    def verify(calls, facts):
        # Establish the winner from the two pre-labelled processes. A join
        # on the run ID, completion order or stored choice loses this fact.
        require(calls.keys() == paths.keys(), "admission-winner")
        winners = []
        for label, (args, mapper, reply) in calls.items():
            mapped = only(mapper["stdout"])
            require(args == ["wharfie", "start", "check", "--name", "check", "--json", "--", paths[label]]
                    and mapper["argv"] == args[-1:] and mapper["exit"] == 0 and mapper["eof"] is True
                    and canonical(mapped) == canonical(dict(processVersion=1, input=dict(path=args[-1]))),
                    "admission-winner")
            if reply["exit"] == 0:
                raw = reply["stdout"]
                require(reply.keys() == created.keys() and reply["stderr"] == "" and raw.endswith(b"\n")
                        and raw.count(b"\n") == 1 and canonical(decode(raw)) == canonical(creation),
                        "admission-winner")
                winners.append(mapped["input"])
            else:
                require(reply == conflict, "admission-winner")
        require(len(winners) == 1 and all(record["input"] == winners[0] for record in inputs(facts)),
                "admission-winner")
        require(canonical(facts) == canonical(ready(winners[0]["path"])), "projection")

    controls = race["controls"]
    for peer, winner, loser in (("admission-p", "P", "Q"), ("admission-q", "Q", "P")):
        control = controls[peer]
        require(control == dict(created=winner, conflict=loser, retained=winner), "winner-peer")
        calls = {}
        for label, path in paths.items():
            args = ["check" if token == "N" else path if token == "P" else token for token in argv]
            mapper = dict(argv=[path], stdout=frame(canonical(dict(processVersion=1, input=dict(path=path)))),
                          exit=0, eof=True)
            calls[label] = (args, mapper, created if label == control["created"] else conflict)
        facts = ready(paths[control["retained"]])
        verify(calls, facts)
        verify(dict(reversed(calls.items())), facts)
        rejects("projection", verify, calls, dict(facts, work=[]))
        args, mapper, reply = calls[winner]
        rejects("admission-winner", verify, {**calls, winner: (args, mapper, conflict)}, facts)
        rejects("admission-winner", verify, {**calls, loser: (*calls[loser][:2], created)}, facts)
        rejects("admission-winner", verify, {**calls, winner: (args, calls[loser][1], reply)}, facts)
        for patch in (dict(stdout=calls[loser][1]["stdout"]), dict(eof=False), dict(exit=1)):
            rejects("admission-winner", verify, {**calls, winner: (args, dict(mapper, **patch), reply)}, facts)
        replay = dict(created, stdout=canonical(dict(creation, replayed=True)) + b"\n")
        rejects("admission-winner", verify, {**calls, winner: (args, mapper, replay)}, facts)
        for i in range(3):
            bad = deepcopy(facts)
            inputs(bad)[i]["input"] = dict(path=paths[loser])
            rejects("admission-winner", verify, calls, bad)
        if peer == "admission-p":
            mixed = controls["mixed-admission"]
            require(mixed == {"from": peer, "retained": loser, "assertion": "admission-winner",
                              "before": "projection"}, "winner-mutant")
            bad = deepcopy(facts)
            for record in inputs(bad):
                record["input"] = dict(path=paths[mixed["retained"]])
            require(bad == ready(paths["Q"]), "consistent-loser")
            rejects(mixed["assertion"], verify, calls, bad)


def stale_key(boundary, epoch, run, attempt):
    return dict(case="stale-owner-01", boundary=boundary, occurrence=1, runId=run,
                attemptId=None if boundary in ("fire-before-commit", "takeover-acquired") else attempt,
                epoch=epoch)


def check_channel(ids, epoch, steps, trial=None):
    """One worker's private arm and ordered hit/release pairs, not a shared clock."""
    keys = [stale_key(name, epoch, ids["run"], ids["capture-attempt"]) for name, _, _ in steps]
    arm = dict(version=1, clockUnixMs=steps[0][1], cuts=keys)
    messages = [arm]
    for key, (name, now, resume) in zip(keys, steps, strict=True):
        release = dict(clockUnixMs=resume)
        if name == "reporter-ready":
            release["inject"] = trial
        messages.extend([dict(hit=key, nowUnixMs=now, bytes=0), release])

    def verify(packets):
        require(len(packets) == 1 + 2 * len(steps), "control-order")
        for raw, expected in zip(packets, messages, strict=True):
            require(1 <= len(raw) - 4 <= 65536 and int.from_bytes(raw[:4], "big") == len(raw) - 4
                    and raw[4:] == canonical(expected), "control-frame")

    packets = [frame(canonical(message)) for message in messages]
    verify(packets)
    rejects("control-order", verify, packets + packets[1:3])
    for field in ("passes", "sessionDigest", "fence", "inject"):
        extra = frame(canonical(dict(messages[1], **{field: 0})))
        rejects("control-frame", verify, [packets[0], extra, *packets[2:]])
    if trial:
        plain = frame(canonical(dict(clockUnixMs=steps[0][2])))
        rejects("control-frame", verify, [*packets[:2], plain, *packets[3:]])
        rejects("control-frame", verify, [*packets[:4], packets[2], *packets[5:]])


def check_reporters(manifest, schedules, ids):
    cuts = schedules["cuts"]["stale-owner-01"]
    held = "fresh write-A start hold-entry worker await-entry".split()
    delayed = held + "takeover ack-winner inspect-blocked remove-gate confirm-finish stale-exit".split()
    delayed += "watch-no-retry drain inspect-blocked output".split()
    require(expand(schedules, cuts["delayed-reporter"]) == delayed and manifest["watchdogMs"] == 10000,
            "delayed-order")
    history = manifest["history"]
    require(history[:4] == ["ADMITTED", "CLAIMED", "STARTED", "COMPLETED"]
            and manifest["negative"]["history"] == history[:3] + ["ABANDONED"], "reporter-history")
    attempt = ids["capture-attempt"]
    result = dict(path="/trial/input", bytes=6, sha256=manifest["files"]["A"]["sha256"])
    terminal = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt, sequence=1,
                    type="completed", result=result)
    physical = frame(canonical(terminal))
    # Held through public takeover: the *same* genuine physical success
    # below the gate has no right to replace head 4 or start a timer.
    blocked = dict(head=4, epoch=3, history=history[:3] + ["ABANDONED"], started=True, attempt="ABANDONED",
                   invocation="UNCERTAIN", run="BLOCKED", disposition="ACTIVITY_UNCERTAIN", work=[],
                   outputs=[], terminal=None, settlement=None)
    stale = dict(exit=4, stderr="STALE_EPOCH\n", acknowledgements=1, launches=1, entries=1,
                 leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
    gate = dict(realTime=True, syncedEntry=attempt, ownerAlive=True, handlerAlive=True,
                privatePause=False, replacementAck=3, held=True)

    def delayed_finish(at_takeover, before_gate, wire, reporter, after):
        require(at_takeover == gate and before_gate == dict(blocked, state="ACTIVE") and wire == physical
                and stdout(wire, attempt) == terminal, "delayed-evidence")
        require(reporter == stale and after == dict(blocked, state="IDLE"), "stale-publication")

    active, idle = dict(blocked, state="ACTIVE"), dict(blocked, state="IDLE")
    delayed_finish(gate, active, physical, stale, idle)
    for patch in (dict(held=False), dict(ownerAlive=False), dict(handlerAlive=False), dict(privatePause=True),
                  dict(realTime=False), dict(syncedEntry=None), dict(replacementAck=2)):
        rejects("delayed-evidence", delayed_finish, dict(gate, **patch), active, physical, stale, idle)
    rejects("delayed-evidence", delayed_finish, gate, dict(active, head=3), physical, stale, idle)
    rejects("delayed-evidence", delayed_finish, gate, active, b"", stale, idle)
    for patch in (dict(exit=0), dict(acknowledgements=2), dict(launches=2), dict(entries=2),
                  dict(leaderExitCode=1), dict(stdoutEnded=False), dict(reporterStopped=False), dict(groupExited=False)):
        rejects("stale-publication", delayed_finish, gate, active, physical, dict(stale, **patch), idle)
    for patch in (dict(head=5), dict(settlement="verified"), dict(outputs=[result]), dict(work=["TIMER"])):
        rejects("stale-publication", delayed_finish, gate, active, physical, stale, dict(idle, **patch))

    # Contrast a current reporter paused before the writer. The rejection
    # must be attributable to one stale comparison, not a rewound store.
    owner = schedules["probes"]["stale-owner-01"]
    probe = owner["stale-head"]
    shared = owner["stale-binding"]
    boundaries = ["reporter-ready", "stale-rejected", "wait-committed"]
    require(shared["cuts"] == boundaries and shared["clockUnixMs"] == "S" and shared["epoch"] == 2
            and shared["attemptId"] == "capture.attemptId" and shared["occurrence"] == 1
            and shared["bytes"] == 0 and shared["inject"] == "trial", "reporter-cuts")
    require(probe["at"] == "submit-stale" and (probe["field"], probe["from"], probe["to"])
            == ("expectedHead", 3, 2), "stale-cut")
    require(owner["stale-epoch"] == {"at": "submit-stale", "field": "expectedEpoch", "from": 2, "to": 1}
            and owner["stale-session"] == dict(at="submit-stale", field="presentedSession",
                                               to="distinct-same-length-opaque-bytes", epoch=2, disclose=False),
            "authority-cut")
    # Only the private comparison takes the actual opaque bytes. Neither
    # the digest in the export nor the control message grants authority.
    session = b"first"
    binding = dict(expectedEpoch=2, presentedSession=session, revisionId=ids["revision"],
                   runId=ids["run"], continuationId=ids["capture-continuation"], expectedHead=3,
                   invocationId=ids["capture-invocation"], attemptId=attempt, generation=1,
                   fence="capture-fence",
                   framesDigest=sha256(canonical([terminal])).hexdigest())
    work = dict(runId=ids["run"], revisionId=ids["revision"], head=3, kind="RECOVERY", targetId=attempt,
                continuationId=ids["capture-continuation"], dueAtUnixMs=None)
    authority = dict(state="ACTIVE", epoch=2, sessionDigest=sha256(session).hexdigest())
    journals = dict(initializers=1, entries=[attempt], helpers=[])
    held_state = dict(head=3, status="STARTED", authority=authority, work=[work], history=history[:3],
                      generation=1, fenceDigest=sha256(binding["fence"].encode()).hexdigest(),
                      entries=[attempt], serving=True, settlement=None, clock=90, journals=journals,
                      releases=1, timer=None, outputs=[])
    timer = dict(work, head=4, kind="TIMER", targetId=ids["timer"], continuationId=ids["wait-continuation"],
                 dueAtUnixMs=90 + manifest["delayMs"])
    waiting = dict(head=4, authority=authority, history=history[:4], journals=journals, releases=1,
                   status="WAITING", work=[timer], entries=[attempt], clock=90,
                   outputs=[dict(stepId="capture", stepIndex=0, value=result)],
                   drained=True, afterDrain=dict(state="IDLE", epoch=2, sessionDigest=None))

    refusal = dict(rejected=True, head=3, status="STARTED", unchanged=["authority", "snapshot", "journals"])
    require(probe["expect"] == dict(refusal, authenticCommits=1)
            and shared["resumed"] == dict(head=4, status="WAITING", authenticCommits=1), "reporter-expect")
    finish = dict(terminal=physical, exit=0, eof=True, groupExited=True, beforeWriter=True, submissions=1)

    def verify(changed, submission, proof=finish, observed=shared["refused"], readback=held_state,
               authentic=binding, final=waiting):
        require(proof == finish and stdout(proof["terminal"], attempt) == terminal, "reporter-evidence")
        require(submission.keys() == binding.keys()
                and {key for key in binding if submission[key] != binding[key]} == {changed}
                and type(submission["presentedSession"]) is bytes
                and len(submission["presentedSession"]) == len(session), "stale-comparison")
        require(canonical(observed) == canonical(dict(refusal, work="RECOVERY"))
                and readback == held_state, "stale-refusal")
        require(authentic == binding and final == waiting, "authentic-commit")

    changes = {"stale-attempt": ("attemptId", ids["verify-attempt"]), "stale-generation": ("generation", 2),
               "stale-fence": ("fence", "other"),
               "stale-head": (probe["field"], probe["to"]),
               "stale-epoch": ("expectedEpoch", 1), "stale-session": ("presentedSession", b"other")}
    for name, (field, wrong) in changes.items():
        require(expand(schedules, cuts[name]) == held + [
            "remove-gate", "pause-reporter", "submit-stale", "inspect-started", "resume-reporter",
            "wait-committed", "drain"], "binding-order")
        check_channel(ids, 2, [(cut, 90, 90) for cut in shared["cuts"]], name)
        bad = {**binding, field: wrong}
        verify(field, bad)

        def reject(reason, **change):
            rejects(reason, lambda: verify(field, bad, **change))

        extra = dict(expectedHead=2) if field == "expectedEpoch" else dict(expectedEpoch=1)
        for invalid in (binding, dict(bad, **extra), dict(bad, presentedSession=b"x"),
                        dict(bad, presentedSession=authority["sessionDigest"])):
            rejects("stale-comparison", verify, field, invalid)
        for patch in (dict(terminal=b""), dict(exit=1), dict(eof=False), dict(groupExited=False),
                      dict(beforeWriter=False), dict(submissions=2)):
            reject("reporter-evidence", proof=dict(finish, **patch))
        for patch in (dict(head=2), dict(history=history[:2]), dict(work=[]), dict(work=[dict(work, head=2)]),
                      dict(serving=False), dict(generation=2), dict(clock=91),
                      dict(entries=[]), dict(authority=dict(authority, epoch=3)),
                      dict(authority=dict(authority, sessionDigest=sha256(b"other").hexdigest())),
                      dict(journals=dict(journals, initializers=2)), dict(releases=2),
                      dict(settlement="verified"), dict(timer=timer)):
            reject("stale-refusal", readback=dict(held_state, **patch))
        reject("stale-refusal", observed=dict(shared["refused"], rejected=False))
        reject("authentic-commit", authentic=bad)
        for patch in (dict(head=5), dict(drained=False), dict(clock=91), dict(work=[timer, timer]),
                      dict(afterDrain=authority), dict(work=[dict(timer, dueAtUnixMs=timer["dueAtUnixMs"] + 1)]),
                      dict(entries=[attempt] * 2)):
            reject("authentic-commit", final=dict(waiting, **patch))


def check_takeover(manifest, schedules, ids):
    case = "stale-owner-01"
    cuts = schedules["cuts"][case]
    race = schedules["probes"][case]["takeover-first"]
    waiting = "fresh write-A start worker wait-committed replace-B".split()
    require(expand(schedules, cuts["takeover-first"]) == waiting + (
        "set-due pause-before-writer takeover ack-winner pause-winner resume-loser stale-exit "
        "check-wait release-winner await-terminal output drain").split(), "takeover-order")
    require(expand(schedules, cuts["fire-first"]) == waiting + (
        "pause-takeover set-due after-fire ack-winner resume-takeover ack-takeover resume-old "
        "stale-exit check-fired-prefix output drain").split(), "fire-order")

    def hit(name, epoch, time):
        return dict(key=stale_key(name, epoch, "runId", "capture.attemptId"), nowUnixMs=time, bytes=0)

    require(race["wait-committed"] == hit("wait-committed", 2, "S")
            and race["pause-before-writer"] == hit("fire-before-commit", 2, "D")
            and race["pause-winner"] == dict(hit("takeover-acquired", 3, "D+1"), passes=0)
            and race["set-due"] == race["resume-loser"] == dict(clockUnixMs="D")
            and race["takeover"] == dict(expectedEpoch=2, clockUnixMs="D+1")
            and race["release-winner"] == dict(clockUnixMs="D+1"), "takeover-cuts")
    s = 90
    due = s + manifest["delayMs"]
    check_channel(ids, 2, [("wait-committed", s, due), ("fire-before-commit", due, due)])
    check_channel(ids, 3, [("takeover-acquired", due + 1, due + 1)])

    # The old worker saw this exact timer and head before losing its
    # authority. The replacement must not change either to force a refusal.
    require(race["check-wait"] == dict(head=4, status="WAITING", epoch=3, work="TIMER", due="D",
                                       fire=None, entries=["capture"])
            and race["expect"] == dict(firstPass="fire", fire="D+1", verifyStart="D+1"), "waiting-cut")
    first = dict(state="ACTIVE", epoch=2, sessionDigest=sha256(b"first").hexdigest())
    replacement = dict(state="ACTIVE", epoch=3, sessionDigest=sha256(b"next").hexdigest())
    timer = dict(timerId=ids["timer"], scheduledAtUnixMs=s, dueAtUnixMs=due, firedAtUnixMs=None)
    work = dict(kind="TIMER", runId=ids["run"], head=4, targetId=ids["timer"], revisionId=ids["revision"],
                continuationId=ids["wait-continuation"], dueAtUnixMs=due)
    original = dict(authority=first, admission=(1, sha256(b"admitting").hexdigest()), head=4, status="WAITING",
                    history=manifest["history"][:4], timer=timer, work=[work], claims=1, releases=1,
                    journals=dict(initializers=1, entries=[ids["capture-attempt"]], helpers=[]))
    acquired = dict(original, authority=replacement)
    # passes is a position in the private observation, never a hit field.
    pause = dict(ack=race["ack-winner"], passes=race["pause-winner"]["passes"], loserLive=True, lockHeld=False)
    loser = dict(race["stale-exit"], receipts=[2], fencedWrite=True, reaped=True, winnerStillPaused=True)
    success = dict(firstPass=manifest["dispatch"]["firstEligible"], fires=1, fire=due + 1, verifyStart=due + 1,
                   history=manifest["history"], entries=manifest["entries"], outputs=["A(P)", "T", "V"],
                   workerEpochs=[2, 3], drained=3)

    def verify(position, before, refusal, after, outcome, elapsed):
        require(position == dict(ack=dict(epoch=3, flushed=True), passes=0, loserLive=True, lockHeld=False)
                and before == acquired, "winner-pause")
        require(refusal == dict(exit=4, stderr="STALE_EPOCH\n", receipts=[2], fencedWrite=True, reaped=True,
                                winnerStillPaused=True)
                and after == before, "unchanged-wait")
        require(outcome == success and outcome["firstPass"] == "fire"
                and outcome["history"] == original["history"] + ["TIMER_FIRED", "CLAIMED", "STARTED", "COMPLETED"]
                and outcome["entries"] == ["capture", "verify"]
                and 0 <= elapsed <= manifest["watchdogMs"], "first-pass")

    verify(pause, acquired, loser, acquired, success, 100)
    for patch in (dict(ack=dict(epoch=3, flushed=False)), dict(passes=1), dict(loserLive=False), dict(lockHeld=True)):
        rejects("winner-pause", verify, dict(pause, **patch), acquired, loser, acquired, success, 100)
    for patch in (dict(exit=0), dict(receipts=[2, 3]), dict(fencedWrite=False), dict(reaped=False),
                  dict(winnerStillPaused=False)):
        rejects("unchanged-wait", verify, pause, acquired, dict(loser, **patch), acquired, success, 100)
    for patch in (dict(head=5), dict(authority=first), dict(authority=dict(replacement, sessionDigest="0" * 64)),
                  dict(timer=dict(timer, firedAtUnixMs=due)), dict(work=[]), dict(work=[dict(work, dueAtUnixMs=due + 1)]),
                  dict(claims=2), dict(releases=2), dict(journals={}), dict(admission=None)):
        bad = dict(acquired, **patch)
        rejects("winner-pause", verify, pause, bad, loser, bad, success, 100)
        rejects("unchanged-wait", verify, pause, acquired, loser, bad, success, 100)
    for patch in (dict(firstPass="defer"), dict(fires=2), dict(fire=due), dict(verifyStart=due + 2),
                  dict(workerEpochs=[2, 2]), dict(outputs=["A(P)", "T"])):
        rejects("first-pass", verify, pause, acquired, loser, acquired, dict(success, **patch), 100)
    rejects("first-pass", verify, pause, acquired, loser, acquired, success, manifest["watchdogMs"] + 1)


def check_release(manifest, ids):
    probe = manifest["releaseProbe"]
    capture = manifest["verification"]["capture"]
    require((probe["case"], probe["trial"], probe["build"], probe["armBefore"]) ==
            ("timer-replay-01", "before", "release", "worker")
            and manifest["timing"][probe["trial"]]["clock"] == "real"
            and (probe["env"], probe["transport"], probe["length"], probe["body"]) ==
            ("WHARFIE_TEST_CONTROL_FD", "unix-stream", "uint32be", "canonical-utf8"), "release-probe")
    actions = manifest["actions"]
    start = actions.index(probe["armBefore"])
    require(actions[start:start + 3] == ["worker", "wait-committed", "kill-reap"]
            and probe["armBefore"] == capture["armBefore"] and capture["insertBefore"] == "kill-reap"
            and capture["actions"] == ["capture-ack", "release-capture", "cleanup-ack"]
            and not set(capture["actions"]).intersection(actions), "release-order")

    arm = deepcopy(probe["arm"])
    cut, = arm["cuts"]
    require((cut["runId"], cut["attemptId"]) == ("runId", "capture.attemptId"), "arm-input")
    cut.update(runId=ids["run"], attemptId=ids["capture-attempt"])
    sent = frame(canonical(arm))
    key = dict(case="timer-replay-01", boundary="capture-before-cleanup", occurrence=1,
               runId=ids["run"], attemptId=ids["capture-attempt"], epoch=2)
    expected = dict(version=1, clockUnixMs=None, cuts=[key])
    clean = dict(reads=0, responseBytes=0, unread="entire-arm", activated=False,
                 privateCaptures=0, stalls=0, cleanupBefore="kill-reap")
    # Driver-only facts supplement the manifest counters. Unread bytes
    # alone cannot exclude a peek, poll, fd leak or early worker refusal.
    external = dict(peeks=0, waits=0, appFd=False, appEnv=False, peerOpen=True, driverRelease=False,
                    state="WAITING", head=4, workerExit="SIGKILL", reaped=True)

    def verify(queued, retained, observed, facts):
        require(1 <= len(queued) - 4 <= 65536 and int.from_bytes(queued[:4], "big") == len(queued) - 4
                and queued[4:] == canonical(expected), "arm-key")
        require(retained == queued and canonical(observed) == canonical(clean)
                and canonical(facts) == canonical(external), "release-isolation")

    verify(sent, sent, probe["expect"], external)
    for patch in (dict(epoch=1), dict(occurrence=2), dict(runId="runId"), dict(attemptId=ids["verify-attempt"])):
        wrong = frame(canonical(dict(arm, cuts=[dict(cut, **patch)])))
        rejects("arm-key", verify, wrong, wrong, clean, external)
    rejects("arm-key", verify, sent[4:], sent[4:], clean, external)
    rejects("release-isolation", verify, sent, sent[1:], clean, external)
    for patch in (dict(reads=1), dict(responseBytes=1), dict(activated=True), dict(stalls=1),
                  dict(privateCaptures=1), dict(cleanupBefore="takeover")):
        rejects("release-isolation", verify, sent, sent, dict(clean, **patch), external)
    for patch in (dict(peeks=1), dict(waits=1), dict(appFd=True), dict(appEnv=True), dict(peerOpen=False),
                  dict(driverRelease=True), dict(head=3), dict(workerExit=2), dict(reaped=False)):
        rejects("release-isolation", verify, sent, sent, clean, dict(external, **patch))
