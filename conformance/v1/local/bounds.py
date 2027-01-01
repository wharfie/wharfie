"""Check independently sized inputs, full disclosures and compound failure examples."""

import json
from hashlib import sha256

from codec import SAFE, Refusal, authored, canonical, decode, rejects, require
from identities import LOCAL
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


def verify_successor(plan, mode, fact, retained, event):
    # event is the independently retained commit, NOT the candidate's
    # projection or a wall time supplied when retrying the operation.
    source = plan[1]["kind"]
    expected = {"activity": "RECONCILED" if mode == "reconciled" else "COMPLETED",
                "timer": "TIMER_FIRED", "signal": "SIGNAL_ACCEPTED"}[source]
    observed = event["observedAtUnixMs"]
    require(event["type"] == expected and type(observed) is int and 0 <= observed <= SAFE
            and fact["observedAtUnixMs"] == observed, "event-time")
    require(retained is not None and sha256(retained).hexdigest() == event["outputSha256"], "output-link")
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
    if fact["status"] == "FAILED":
        require(fact["step"] == "p" and fact["work"] == [] and fact["created"] is None
                and fact["head"] == head and fact["suffix"] == [], "no-successor")
    if target["kind"] == "timer":
        delay = target["delayMs"]
        if observed <= SAFE - delay:
            require(fact["status"] != "FAILED", "no-overflow")
            require(fact["head"] == head and fact["suffix"] == [] and fact["terminal"] is None
                    and fact["step"] == target["id"] and fact["status"] == "WAITING"
                    and fact["disposition"] == "TIMER_WAITING" and fact["work"] == ["TIMER"]
                    and fact["created"] == dict(scheduledAt=observed, dueAt=observed + delay), "next-wait")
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
            started = fact["status"] == "STARTED"
            start_time = fact["created"]["startedAt"] if started else None
            if started:
                require(source == "timer" and fact["head"] == head + 2
                        and fact["suffix"] == [
                            (head + 1, event["transaction"], "CLAIMED"),
                            (head + 2, event["transaction"], "STARTED")]
                        and fact["work"] == ["RECOVERY"] and fact["disposition"] == "ACTIVITY_RUNNING",
                        "combined-start")
                require(type(start_time) is int and observed <= start_time <= SAFE, "start-time")
            else:
                require(fact["head"] == head and fact["suffix"] == [] and fact["status"] == "READY"
                        and fact["work"] == ["ACTIVITY"] and fact["disposition"] == "ACTIVITY_RUNNABLE",
                        "next-ready")
            activation = dict(request=request(selected), generation=1 if started else 0,
                              attempt="STARTED" if started else None, hold="pages" if started else None,
                              startedAt=start_time)
            require(canonical(fact["created"]) == canonical(activation), "activation")
            return

    require(fact["status"] == "FAILED", "overflow")
    require(fact["disposition"] == source.upper() + "_SUCCESSOR_FAILED", "cursor")
    require(fact["terminal"] == dict(type="failed", error=dict(
        name="WorkflowError", code=f"workflow-{source}-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="next"))), "failure")


def passing_neighbors(plan, mode, failure, raw, event, selected):
    head = event["sequence"]
    advanced = dict(failure, step="next", terminal=None)
    if plan[2]["kind"] == "timer":
        at = event["observedAtUnixMs"]
        timer = dict(scheduledAt=at, dueAt=at + plan[2]["delayMs"])
        wait = dict(advanced, status="WAITING", disposition="TIMER_WAITING", work=["TIMER"], created=timer)
        verify_successor(plan, mode, wait, raw, event)
        rejects("next-wait", verify_successor, plan, mode, dict(wait, work=[]), raw, event)
        return
    activation = dict(request=request(selected), generation=0, attempt=None, hold=None, startedAt=None)
    ready = dict(advanced, status="READY", disposition="ACTIVITY_RUNNABLE",
                 work=["ACTIVITY"], created=activation)
    verify_successor(plan, mode, ready, raw, event)
    rejects("next-ready", verify_successor, plan, mode, dict(ready, work=["RECOVERY"]), raw, event)
    if plan[1]["kind"] == "timer":
        tx = event["transaction"]
        fire = event["observedAtUnixMs"]
        suffix = [(head + 1, tx, "CLAIMED"), (head + 2, tx, "STARTED")]
        claim = dict(activation, generation=1, attempt="STARTED", hold="pages", startedAt=fire)
        started = dict(advanced, head=head + 2, suffix=suffix, status="STARTED",
                       disposition="ACTIVITY_RUNNING", work=["RECOVERY"],
                       created=claim)
        verify_successor(plan, mode, started, raw, event)
        verify_successor(plan, mode, dict(started, created=dict(claim, startedAt=fire + 1)), raw, event)
        rejects("start-time", verify_successor, plan, mode,
                dict(started, created=dict(claim, startedAt=fire - 1)), raw, event)
        for patch in (dict(suffix=suffix[1:]), dict(head=head), dict(work=["ACTIVITY"]),
                      dict(suffix=[suffix[0], (head + 2, tx + 1, "STARTED")])):
            rejects("combined-start", verify_successor, plan, mode, dict(started, **patch), raw, event)
        rejects("activation", verify_successor, plan, mode, dict(started, created=dict(claim, hold=None)),
                raw, event)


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
        source, mode, retained, detail, cursor, code = line.split(" ")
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
                for reason, mutation in [
                    ("event-time", dict(observedAtUnixMs=observed - 1)),
                    ("prefix", dict(prefix=[0])), ("no-successor", dict(step="next")),
                    ("no-successor", dict(created=True)), ("no-successor", dict(work=["next"])),
                    ("cursor", dict(disposition="FAILED")),
                    ("failure", dict(terminal=dict(type="failed", error=dict(error, details={"stepId": "p"})))),
                    ({"activity": "attempt", "signal": "delivery", "timer": "fire"}[source],
                     dict(detail="LOST")),
                ]:
                    rejects(reason, verify_successor, plan, mode, dict(fact, **mutation), raw, event)
                for invalid in (None, raw + b" "):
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
