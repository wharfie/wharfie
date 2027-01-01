"""Check independently sized inputs, full disclosures and compound failure examples."""

import json
from hashlib import sha256

from codec import SAFE, Refusal, authored, canonical, decode, exact, rejects, require
from identities import LOCAL, answer, chain
from values import descriptor, positive, triplet
from wire import frame, mapper, request_body, result_value


def request(value, **metadata):
    return dict(input=value, caller=dict(metadata=metadata))


def signal(raw):
    require(0 < len(raw) <= 1048576, "signal-file")
    value = authored(decode(raw))
    wrapped = dict(schemaVersion=1, kind="workflowOutput", value=value)
    require(len(canonical(wrapped)) <= 983040, "signal-output")
    return value


def instant(start, delta):
    positive(delta)
    require(type(start) is int and 0 <= start <= SAFE - delta, "sum")
    return start + delta


def check_inputs():
    # Deliberately use a separate serializer for recipe overheads. These
    # skeletons have only strings, small integers and ASCII keys.
    def selected(n, metadata):
        def envelope(pad):
            return request("é", m=pad) if metadata else request(pad, m="é")

        overhead = len(compact(envelope(""), False))
        chosen = envelope("x" * (n - overhead))
        mapper(frame(compact(dict(chosen, processVersion=2), False)))
        require(len(canonical(chosen)) == n, "request-recipe")
        request_body(chosen)

    for metadata in (True, False):
        triplet(983040, "selected-request", lambda n: selected(n, metadata))

    def whole(n):
        skeleton = b'{"kind":"workflowOutput","schemaVersion":1,"value":""}'
        raw = b'"' + b"x" * (n - len(skeleton)) + b'"'
        require(signal(raw).encode() == raw[1:-1], "signal-value")

    triplet(983040, "signal-output", whole)
    triplet(1048576, "signal-file", lambda n: signal(b'"x"'.ljust(n)))
    triplet(1048576, "result-value", lambda n: result_value("x" * (n - 2)))
    signal(b'"' + b"x" * 65535 + b'"')
    for first in (9007199254740986, 90):
        def observed(n):
            require(instant(first, n - first) == n, "instant")

        triplet(9007199254740991, "sum", observed)
    rejects("positive", instant, 1, 0)
    rejects("positive", instant, 1, -1)
    big = "x" * 1047552
    result_value(big)
    rejects("selected-request", request_body, request(big))
    request_body(request("small"))  # the same big output need not be selected
    full_signal = signal(b'"' + b"x" * 982980 + b'"')
    request_body(request(full_signal))
    rejects("selected-request", request_body, request(full_signal, note="x" * 64))


def compact(value, ascii_only=True):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=ascii_only).encode()


def render(doc):
    # Budget the entire escaped document, including both occurrences of the
    # final value. This check intentionally runs before writing any bytes.
    raw = canonical(doc, ascii_only=True)
    require(len(raw) <= 67108864, "snapshot-bytes")
    return raw


def check_snapshot(ids):
    steps = [dict(stepIndex=i, stepId=f"s{i}", value="") for i in range(64)]
    doc = dict(schemaVersion=2, kind="wharfie.portable.output",
               authority="none", authoritative=False, disclosure="application-sensitive-unredacted",
               integrity=dict(verified=True),
               scope=dict(appId="paper", revisionId=ids["revision"], runId=ids["run"]),
               snapshot=dict(runKind="workflow", status="COMPLETED", lastSequence=193),
               outputs=steps, terminal=dict(type="completed", result=""))
    overhead = len(canonical(doc))
    size = 1040000
    for i in range(63):
        steps[i]["value"] = str(i).ljust(size, "x")

    def snapshot(n):
        half, odd = divmod(n - overhead - size * 63, 2)
        steps[0]["value"] = "0".ljust(size + odd, "x")
        doc["terminal"]["result"] = steps[-1]["value"] = "y" * half
        for step in steps:
            evidence = dict(protocol="wharfie.activity", protocolVersion=1, sequence=1,
                            type="completed", attemptId=ids["write-attempt"], result=step["value"])
            require(len(compact(evidence)) <= 1048576, "frame-fit")
        require(len(render(doc)) == n, "snapshot-recipe")

    triplet(67108864, "snapshot-bytes", snapshot)
    snapshot(67108860)
    steps[1]["value"] = "\u202e" + steps[1]["value"][1:]
    require(len(canonical(doc)) < 67108864, "unescaped-size")
    rejects("snapshot-bytes", render, doc)
    text = {"𐀀": "\x1b\x7f\u202e"}
    require(render(text) == b'{"\\ud800\\udc00":"\\u001b\\u007f\\u202e"}'
            and decode(render(text)) == text, "inert")
    require(render(decode(b"[1e-06,1e-07]")) == b"[0.000001,1e-7]", "rendered-numbers")


def reject_locators(reason, verify, row, other_target, other_continuation):
    # Preserve the kind for all single-coordinate substitutions. A valid
    # row on another revision of the same app/name must not authorize work.
    wrong_kind = "ACTIVITY" if row["kind"] == "RECOVERY" else "RECOVERY"
    for bad in (None, [], [row, row], [row["kind"]], [dict(row, kind=wrong_kind)]):
        rejects(reason, verify, bad)
    for key in row:
        rejects(reason, verify, [{k: v for k, v in row.items() if k != key}])
    if row["head"] == 1:
        rejects(reason, verify, [dict(row, head=True)])
    due = row["dueAtUnixMs"]
    changes = dict(head=row["head"] - 1, continuationId=other_continuation, targetId=other_target,
                   dueAtUnixMs=0 if due is None else due - 1)
    for key in ("runId", "revisionId"):
        prefix, _, digest = row[key].partition("_")
        changes[key] = prefix + "_" + ("A" if digest[0] != "A" else "B") + digest[1:]
    for key, value in changes.items():
        rejects(reason, verify, [dict(row, **{key: value})])
    if due is not None:
        rejects(reason, verify, [dict(row, dueAtUnixMs=None)])


def verify_activity_cut(source, fact, selected, event, ids, committed):
    head, tx = event["sequence"], event["transaction"]
    # The retained suffix, including each event time, selects the cut.
    # Moving a projection between two legal schedules must still fail.
    require(len(committed) <= 2 and (not committed or source == "timer"), "combined-fire")
    status = ("READY", "CLAIMED", "STARTED")[len(committed)]
    previous = event["observedAtUnixMs"]
    for i, (seq, ordinal, kind, at) in enumerate(committed, 1):
        require(exact((seq, ordinal, kind), (head + i, tx, ("CLAIMED", "STARTED")[i - 1])), "fire-prefix")
        require(type(at) is int and previous <= at <= SAFE, "start-time")
        previous = at
    require(fact["status"] == status and exact(fact["head"], head + len(committed))
            and exact(fact["suffix"], list(committed)), "fire-prefix")
    claimed = status != "READY"
    started_at = committed[1][3] if status == "STARTED" else None
    if status == "STARTED":
        require(type(fact["created"]) is dict and exact(fact["created"].get("startedAt"), started_at), "start-time")
    require(fact["runStatus"] == "RUNNING" and fact["invocationStatus"] == ("RUNNING" if claimed else "RUNNABLE")
            and fact["disposition"] == ("ACTIVITY_RUNNING" if claimed else "ACTIVITY_RUNNABLE"),
            "activity-disposition")
    invocation = ids["next-invocation"]
    attempt = ids["next-attempt"] if claimed else None
    row = dict(kind="RECOVERY" if claimed else "ACTIVITY", targetId=attempt or invocation,
               head=head + len(committed), continuationId=ids["next-continuation"], runId=ids["run"],
               revisionId=ids["revision"], dueAtUnixMs=None)
    require(canonical(fact["work"]) == canonical([row]), "activity-locator")
    hold = dict(runId=ids["run"], attemptId=attempt, group="pages") if claimed else None
    require(exact(fact.get("holds"), [hold] if claimed else []), "activity-holds")
    activation = dict(request=request(selected), invocationId=invocation, generation=1 if claimed else 0,
                      attempt=status if claimed else None, attemptId=attempt, hold=hold,
                      fence="next-epoch-2-gen-1" if claimed else None, startedAt=started_at)
    require(canonical(fact["created"]) == canonical(activation), "activation")


def verify_successor(plan, mode, fact, retained, event, ids=None, committed=()):
    # event is the independently retained commit, NOT the candidate's
    # projection or a wall time supplied when retrying the operation.
    source = plan[1]["kind"]
    expected = {"activity": "RECONCILED" if mode == "reconciled" else "COMPLETED",
                "timer": "TIMER_FIRED", "signal": "SIGNAL_ACCEPTED"}[source]
    observed = event["observedAtUnixMs"]
    require(event["type"] == expected and type(observed) is int and 0 <= observed <= SAFE
            and exact(fact["observedAtUnixMs"], observed), "event-time")
    require(type(retained) is bytes and sha256(retained).hexdigest() == event["outputSha256"], "output-link")
    value = decode(retained)["value"]
    require(retained == canonical(dict(schemaVersion=1, kind="workflowOutput", value=value)), "output")
    require(canonical(fact["prefix"]) == canonical([0, value]), "prefix")
    target = plan[2]
    if source == "activity":
        result_value(value)
        require(fact["retained"] == "COMPLETED" and fact["detail"] ==
                ("ABANDONED" if mode == "reconciled" else "COMPLETED"), "attempt")
    elif source == "timer":
        require((fact["retained"], fact["detail"]) == ("FIRED", "-"), "fire")
        scheduled = event["enteredAtUnixMs"]
        due = instant(scheduled, plan[1]["delayMs"])
        require(due <= observed and canonical(value) == canonical(dict(
            scheduledAt=scheduled, dueAt=due, firedAt=observed)), "fire-time")
    else:
        require((fact["retained"], fact["detail"]) == ("CONSUMED", "ACCEPTED"), "delivery")
        signal(canonical(value))

    head = event["sequence"]
    # Count releases of next only. Every measured cut is before release,
    # including a failed continuation, where next must never exist.
    require(type(fact.get("releases")) is int and fact["releases"] == 0, "pre-release")
    if fact["status"] == "FAILED":
        require(fact["step"] == "p" and fact["work"] == [] and fact["created"] is None
                and exact(fact["head"], head) and not committed and fact["suffix"] == [], "no-successor")
        require(exact(fact.get("holds"), []), "settled-holds")
        require(fact.get("runStatus") == "FAILED" and "invocationStatus" in fact
                and fact["invocationStatus"] == ("COMPLETED" if source == "activity" else None),
                "failure-projection")
    if target["kind"] == "timer":
        delay = target["delayMs"]
        if observed <= SAFE - delay:
            require(fact["status"] != "FAILED", "no-overflow")
            require(exact(fact.get("holds"), []), "settled-holds")
            require(exact(fact["head"], head) and not committed and fact["suffix"] == [] and fact["terminal"] is None
                    and fact["step"] == target["id"] and fact["status"] == "WAITING"
                    and fact["disposition"] == "TIMER_WAITING" and fact["runStatus"] == "RUNNING"
                    and fact["invocationStatus"] is None and exact(fact["created"], dict(
                        timerId=ids["next-timer"], scheduledAt=observed, dueAt=observed + delay)), "next-wait")
            row = dict(kind="TIMER", runId=ids["run"], revisionId=ids["revision"], head=head,
                       continuationId=ids["next-continuation"], targetId=ids["next-timer"],
                       dueAtUnixMs=observed + delay)
            require(canonical(fact["work"]) == canonical([row]), "timer-locator")
            return
    else:
        selector = target["input"]
        if selector["kind"] == "step-output":
            require(selector["step"] == "p", "selector-binding")
            selected = value
        else:
            selected = selector["value"]
        try:
            request_body(request(selected))
        except Refusal as exc:
            require(str(exc) == "selected-request", "cause")
        else:
            require(fact["status"] != "FAILED", "no-overflow")
            require(fact["step"] == target["id"] and fact["terminal"] is None, "next-activity")
            verify_activity_cut(source, fact, selected, event, ids, committed)
            return

    require(fact["status"] == "FAILED", "overflow")
    require(fact["disposition"] == source.upper() + "_SUCCESSOR_FAILED", "cursor")
    require(exact(fact["terminal"], dict(type="failed", error=dict(
        name="WorkflowError", code=f"workflow-{source}-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="next")))), "failure")


def check_claim_recovery(cut, ids):
    # Synthetic fire+claim at 6. Recovery consumes the generation, drops
    # the hold, and restores the original invocation, not another attempt.
    require(cut["status"] == "CLAIMED" and cut["head"] == 6, "combined-claim")
    head = cut["head"] + 1
    claimed = cut["created"]
    row = dict(cut["work"][0], head=head, kind="ACTIVITY", targetId=claimed["invocationId"])
    restored = dict(head=head, status="READY", invocationStatus="RUNNABLE", disposition="ACTIVITY_RUNNABLE",
                    generation=claimed["generation"], attemptId=claimed["attemptId"], attempt="ABANDONED",
                    started=False, hold=None, releases=0, work=[row])

    def verify(fact):
        expected = dict(kind="ACTIVITY", runId=ids["run"], revisionId=ids["revision"], head=7,
                        continuationId=ids["next-continuation"], targetId=ids["next-invocation"], dueAtUnixMs=None)
        require(canonical(fact["work"]) == canonical([expected]), "restored-locator")
        require(canonical(fact) == canonical(dict(
            head=7, status="READY", invocationStatus="RUNNABLE", disposition="ACTIVITY_RUNNABLE",
            generation=1, attemptId=ids["next-attempt"], attempt="ABANDONED", started=False,
            hold=None, releases=0, work=[expected])), "unstarted")

    verify(restored)
    reject_locators("restored-locator", lambda work: verify(dict(restored, work=work)), row,
                    ids["next-attempt"], ids["p-continuation"])
    rejects("restored-locator", verify, dict(restored, work=cut["work"]))
    for patch in (dict(generation=0), dict(generation=2), dict(attemptId=None), dict(started=True),
                  dict(hold=claimed["hold"]), dict(releases=1)):
        rejects("unstarted", verify, dict(restored, **patch))


def successor_ids(plan):
    doc = decode((LOCAL / "descriptor.raw").read_bytes())
    doc["contract"]["workflows"]["publish"]["steps"] = plan
    ids = {}
    for row, preimage in chain(doc, "publish", "print"):
        # p and next can both be timers. Do not alias them by kind.
        key = decode(preimage)["stepId"] + "-timer" if row["name"] == "timer" else row["name"]
        ids[key] = row["id"]
    return ids


def passing_neighbors(plan, mode, failure, raw, event, selected):
    head = event["sequence"]
    advanced = dict(failure, step="next", terminal=None)
    ids = successor_ids(plan)

    def verify(candidate):
        verify_successor(plan, mode, candidate, raw, event, ids)

    if plan[2]["kind"] == "timer":
        at = event["observedAtUnixMs"]
        due = instant(at, plan[2]["delayMs"])
        position = dict(planId=ids["plan"], runId=ids["run"], stepId="next", stepIndex=2)
        timer_id = answer("timer", "next", position)[0]["id"]
        timer = dict(timerId=timer_id, scheduledAt=at, dueAt=due)
        row = dict(runId=ids["run"], revisionId=ids["revision"], head=head, kind="TIMER",
                   continuationId=ids["next-continuation"], targetId=timer_id, dueAtUnixMs=due)
        wait = dict(advanced, status="WAITING", runStatus="RUNNING", invocationStatus=None, releases=0,
                    disposition="TIMER_WAITING", work=[row], created=timer)
        verify(wait)
        rejects("pre-release", verify, dict(wait, releases=1))
        reject_locators("timer-locator", lambda work: verify(dict(wait, work=work)), row,
                        ids.get("p-timer", ids["first-invocation"]), ids["p-continuation"])
        rejects("next-wait", verify, dict(wait, created=dict(timer, scheduledAt=at - 1, dueAt=due - 1),
                                         work=[dict(row, dueAtUnixMs=due - 1)]))
        return

    row = dict(runId=ids["run"], revisionId=ids["revision"], head=head, kind="ACTIVITY",
               continuationId=ids["next-continuation"], targetId=ids["next-invocation"], dueAtUnixMs=None)
    activation = dict(request=request(selected), invocationId=ids["next-invocation"], generation=0,
                      attempt=None, attemptId=None, hold=None, fence=None, startedAt=None)
    ready = dict(advanced, status="READY", runStatus="RUNNING", invocationStatus="RUNNABLE",
                 disposition="ACTIVITY_RUNNABLE", releases=0,
                 work=[row], created=activation)
    verify(ready)
    rejects("pre-release", verify, dict(ready, releases=1))
    rejects("activation", verify, dict(ready, created=dict(activation, generation=False)))
    reject_locators("activity-locator", lambda work: verify(dict(ready, work=work)), row,
                    ids["first-invocation"], ids["p-continuation"])
    if plan[1]["kind"] == "timer":
        tx = event["transaction"]
        fire = event["observedAtUnixMs"]
        attempt = ids["next-attempt"]
        hold = dict(runId=ids["run"], attemptId=attempt, group="pages")
        claimed = (head + 1, tx, "CLAIMED", fire)
        for started_at in (None, fire, fire + 1):
            committed = (claimed,) if started_at is None else (claimed, (head + 2, tx, "STARTED", started_at))
            n = len(committed)
            status = committed[-1][2]
            recovery = dict(row, kind="RECOVERY", targetId=attempt, head=head + n)
            claim = dict(activation, generation=1, attempt=status, attemptId=attempt, hold=hold,
                         fence="next-epoch-2-gen-1", startedAt=started_at)
            suffix = list(committed)
            cut = dict(ready, head=head + n, suffix=suffix, status=status, invocationStatus="RUNNING",
                       disposition="ACTIVITY_RUNNING", work=[recovery], created=claim, holds=[hold])

            def verify_cut(candidate):
                verify_successor(plan, mode, candidate, raw, event, ids, committed)

            verify_cut(cut)
            rejects("fire-prefix", verify_cut, ready)
            rejects("pre-release", verify_cut, dict(cut, releases=1))
            rejects("activity-disposition", verify_cut, dict(cut, disposition="ACTIVITY_RUNNABLE"))
            rejects("activity-disposition", verify_cut, dict(cut, invocationStatus="RUNNABLE"))
            other = [claimed, (head + 2, tx, "STARTED", fire)] if n == 1 else [claimed]
            for patch in (dict(suffix=suffix[1:]), dict(head=head), dict(suffix=other),
                          dict(suffix=suffix[:-1] + [(head + n, tx + 1, status, suffix[-1][3])])):
                rejects("fire-prefix", verify_cut, dict(cut, **patch))
            reject_locators("activity-locator", lambda work: verify_cut(dict(cut, work=work)), recovery,
                            ids["next-invocation"], ids["p-continuation"])
            rejects("activity-locator", verify_cut, dict(cut, work=[dict(recovery, head=head)]))
            for bad in ([], [hold, hold], [dict(hold, group="other")], [dict(hold, attemptId=ids["first-attempt"])]):
                rejects("activity-holds", verify_cut, dict(cut, holds=bad))
            for patch in (dict(hold=None), dict(hold=dict(hold, attemptId=ids["first-attempt"])),
                          dict(fence=None), dict(generation=0), dict(generation=2), dict(generation=True),
                          dict(attemptId=ids["first-attempt"]), dict(attempt=None)):
                rejects("activation", verify_cut, dict(cut, created=dict(claim, **patch)))
            if status == "CLAIMED":
                rejects("activation", verify_cut, dict(cut, created=dict(claim, startedAt=fire)))
                check_claim_recovery(cut, ids)
            else:
                # Both clocks are legal separately. Swap only the projection,
                # only the exported suffix, then both under the same witness.
                other_time = fire + 1 if started_at == fire else fire
                shifted = [claimed, (head + 2, tx, "STARTED", other_time)]
                wrong = dict(claim, startedAt=other_time)
                rejects("start-time", verify_cut, dict(cut, created=wrong))
                rejects("fire-prefix", verify_cut, dict(cut, suffix=shifted))
                rejects("fire-prefix", verify_cut, dict(cut, suffix=shifted, created=wrong))
                rejects("start-time", verify_cut, dict(cut, created=dict(claim, startedAt=fire - 1)))
                early = (claimed, (head + 2, tx, "STARTED", fire - 1))
                rejects("start-time", verify_successor, plan, mode,
                        dict(cut, suffix=list(early), created=dict(claim, startedAt=fire - 1)),
                        raw, event, ids, early)


def check_successors():
    def activity(key, selector):
        return dict(id=key, kind="activity", activity="save", input=selector)

    def literal(value):
        return dict(kind="literal", value=value)

    def plan_for(source, target):
        doc = decode((LOCAL / "descriptor.raw").read_bytes())
        previous = dict(activity=activity("p", literal(1)), signal=dict(id="p", kind="signal"),
                        timer=dict(id="p", kind="timer", delayMs=5))
        doc["contract"]["workflows"]["publish"]["steps"] = [
            activity("first", literal(0)), previous[source], target]
        return descriptor(canonical(doc))["workflows"]["publish"]["steps"]

    observed = SAFE - 5
    seen = []
    for line in (LOCAL / "successors.raw").read_text().splitlines():
        source, mode, retained, detail, cursor, code, run, invocation, releases, holds = line.split(" ")
        seen.append((source, mode))
        for delta in (-1, 0, 1):
            large = "x" * (983040 + delta - len(b'{"caller":{"metadata":{}},"input":""}'))
            value = dict(activity=large, signal=signal(b'"go"'),
                         timer=dict(scheduledAt=SAFE - 10, dueAt=observed, firedAt=observed))[source]
            raw = canonical(dict(schemaVersion=1, kind="workflowOutput", value=value))
            kind, head = {"activity": ("COMPLETED", 7), "signal": ("SIGNAL_ACCEPTED", 5),
                          "timer": ("TIMER_FIRED", 5)}[source]
            if mode == "reconciled":
                kind, head = "RECONCILED", 8
            event = dict(type=kind, sequence=head, transaction=head, observedAtUnixMs=observed,
                         outputSha256=sha256(raw).hexdigest())
            if source == "timer":
                event["enteredAtUnixMs"] = SAFE - 10
            error = dict(name="WorkflowError", code=code, message="Cannot materialize successor.",
                         details=dict(stepId="next"))
            fact = dict(retained=retained, detail=detail, step="p", status="FAILED",
                        runStatus=run, invocationStatus=None if invocation == "-" else invocation,
                        releases=decode(releases.encode()), holds=decode(holds.encode()),
                        prefix=[0, value], work=[], created=None, disposition=cursor,
                        head=head, suffix=[], observedAtUnixMs=observed,
                        terminal=dict(type="failed", error=error))
            selector = dict(kind="step-output", step="p") if source == "activity" else literal(large)
            for target in (activity("next", selector), dict(id="next", kind="timer", delayMs=5 + delta)):
                plan = plan_for(source, target)
                if delta <= 0:
                    rejects("no-overflow", verify_successor, plan, mode, fact, raw, event)
                    passing_neighbors(plan, mode, fact, raw, event, large)
                    continue
                verify_successor(plan, mode, fact, raw, event)
                # Keep all other facts valid, including zero releases and
                # no work. Leak the actual settled save's holder on its own.
                ids = successor_ids(plan)
                settled = ids["p-attempt" if source == "activity" else "first-attempt"]
                holder = dict(runId=ids["run"], group="pages", attemptId=settled)
                for key, reason in (("runStatus", "failure-projection"), ("invocationStatus", "failure-projection"),
                                    ("releases", "pre-release"), ("holds", "settled-holds")):
                    missing = {k: v for k, v in fact.items() if k != key}
                    rejects(reason, verify_successor, plan, mode, missing, raw, event)
                for reason, mutation in [
                    ("event-time", dict(observedAtUnixMs=observed - 1)),
                    ("prefix", dict(prefix=[False, value])),
                    ("prefix", dict(prefix=[0])), ("no-successor", dict(step="next")),
                    ("no-successor", dict(created=True)), ("no-successor", dict(work=["next"])),
                    ("no-successor", dict(head=head + 1)),
                    ("no-successor", dict(suffix=[(head + 1, head, "CLAIMED")])),
                    ("failure-projection", dict(runStatus="RUNNING")),
                    ("failure-projection", dict(invocationStatus="FAILED")),
                    ("failure-projection", dict(invocationStatus=None if source == "activity" else "COMPLETED")),
                    ("pre-release", dict(releases=1)), ("pre-release", dict(releases=False)),
                    ("settled-holds", dict(holds=None)), ("settled-holds", dict(holds=[holder])),
                    ("cursor", dict(disposition="FAILED")),
                    ("failure", dict(terminal=dict(type="failed", error=dict(error, details={"stepId": "p"})))),
                    ({"activity": "attempt", "signal": "delivery", "timer": "fire"}[source],
                     dict(detail="LOST")),
                ]:
                    rejects(reason, verify_successor, plan, mode, dict(fact, **mutation), raw, event)
                for invalid in (None, bytearray(raw), raw + b" "):
                    rejects("output-link", verify_successor, plan, mode, fact, invalid, event)
                if source == "timer":
                    late = dict(value, scheduledAt=SAFE - 11, dueAt=observed - 1)
                    late_raw = canonical(dict(schemaVersion=1, kind="workflowOutput", value=late))
                    verify_successor(plan, mode, dict(fact, prefix=[0, late]), late_raw,
                                     dict(event, enteredAtUnixMs=SAFE - 11,
                                          outputSha256=sha256(late_raw).hexdigest()))
                    # Even a re-hashed, internally consistent projection cannot
                    # replace the original schedule or the actual fire time.
                    for field in ("scheduledAt", "dueAt", "firedAt"):
                        wrong = dict(value)
                        wrong[field] += 1
                        forged = canonical(dict(schemaVersion=1, kind="workflowOutput", value=wrong))
                        rejects("fire-time", verify_successor, plan, mode, dict(fact, prefix=[0, wrong]),
                                forged, dict(event, outputSha256=sha256(forged).hexdigest()))
                elif target["kind"] == "timer":
                    # An earlier completion (or resolution) fits. Later replay
                    # time cannot turn it into an overflow.
                    earlier = dict(event, observedAtUnixMs=observed - 1)
                    rejects("no-overflow", verify_successor, plan, mode,
                            dict(fact, observedAtUnixMs=observed - 1), raw, earlier)
            if source == "activity" and delta == 1:
                unselected = plan_for(source, activity("next", literal(None)))
                rejects("no-overflow", verify_successor, unselected, mode, fact, raw, event)
                passing_neighbors(unselected, mode, fact, raw, event, None)
    require(seen == [("activity", "direct"), ("activity", "reconciled"),
                     ("timer", "direct"), ("signal", "direct")], "successor-inventory")
    print("PASS: STARTED at fire and fire+1 bound to separate commits; projection and suffix swaps rejected")
    print("PASS: both overflow causes on four paths; failed run, invocation, zero releases and empty holds")
