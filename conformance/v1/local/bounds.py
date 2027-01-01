"""Check independently sized inputs, full disclosures and compound failure examples."""

import json
from hashlib import sha256

from codec import SAFE, Refusal, authored, canonical, decode, rejects, require
from identities import LOCAL
from values import descriptor, positive, triplet
from wire import frame, mapper, request_body


def request(value, **metadata):
    return dict(input=value, caller=dict(metadata=metadata))


def signal(raw):
    require(0 < len(raw) <= 1048576, "signal-file")
    value = authored(decode(raw))
    wrapped = dict(schemaVersion=1, kind="workflowOutput", value=value)
    require(len(canonical(wrapped)) <= 983040, "signal-output")
    return value


def result(raw):
    require(len(canonical(authored(decode(raw)))) <= 1048576, "result-value")


def instant(start, delta):
    positive(delta)
    require(0 <= start <= SAFE - delta, "sum")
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
    triplet(1048576, "result-value", lambda n: result(b'"' + b"x" * (n - 2) + b'"'))
    signal(b'"' + b"x" * 65535 + b'"')
    for first in (9007199254740986, 90):
        def observed(n):
            require(instant(first, n - first) == n, "instant")

        triplet(9007199254740991, "sum", observed)
    rejects("positive", instant, 1, 0)
    rejects("positive", instant, 1, -1)
    big = "x" * 1047552
    result(canonical(big))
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


def verify_failure(plan, mode, fact, retained, digest, observed):
    # Check the submitted facts against the pinned next step and the bytes
    # that were actually retained. Never take a claimed overflow as input.
    require(retained is not None and sha256(retained).digest() == digest, "output-link")
    value = decode(retained)["value"]
    require(canonical(fact["prefix"]) == canonical([0, value]), "prefix")
    source = plan[1]["kind"]
    target = plan[2]
    require(fact["step"] == "p" and fact["work"] == [] and not fact["created"]
            and fact["status"] == "FAILED", "no-successor")
    if source == "activity":
        require(fact["retained"] == "COMPLETED" and fact["detail"] ==
                ("ABANDONED" if mode == "reconciled" else "COMPLETED"), "attempt")
    elif source == "timer":
        require((fact["retained"], fact["detail"]) == ("FIRED", "-"), "fire")
    else:
        require((fact["retained"], fact["detail"]) == ("CONSUMED", "ACCEPTED"), "delivery")
    require(fact["disposition"] == source.upper() + "_SUCCESSOR_FAILED", "cursor")
    require(fact["terminal"] == dict(type="failed", error=dict(
        name="WorkflowError", code=f"workflow-{source}-successor-failed",
        message="Cannot materialize successor.", details=dict(stepId="next"))), "failure")
    if target["kind"] == "activity":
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
            return
    elif target["kind"] == "timer":
        if observed + target["delayMs"] > SAFE:
            return
    raise Refusal("no-overflow")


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
            digest = sha256(raw).digest()
            error = dict(name="WorkflowError", code=code, message="Cannot materialize successor.",
                         details=dict(stepId="next"))
            fact = dict(retained=retained, detail=detail, step="p", status="FAILED",
                        prefix=[0, value], work=[], created=False, disposition=cursor,
                        terminal=dict(type="failed", error=error))
            selector = dict(kind="step-output", step="p") if source == "activity" else literal(large)
            for target in (activity("next", selector), dict(id="next", kind="timer", delayMs=5 + delta)):
                plan = plan_for(source, target)
                if delta <= 0:
                    rejects("no-overflow", verify_failure, plan, mode, fact, raw, digest, observed)
                    continue
                verify_failure(plan, mode, fact, raw, digest, observed)
                for reason, mutation in [
                    ("prefix", dict(prefix=[0])), ("no-successor", dict(step="next")),
                    ("no-successor", dict(created=True)), ("no-successor", dict(work=["next"])),
                    ("cursor", dict(disposition="FAILED")),
                    ("failure", dict(terminal=dict(type="failed", error=dict(error, details={"stepId": "p"})))),
                    ({"activity": "attempt", "signal": "delivery", "timer": "fire"}[source],
                     dict(detail="LOST")),
                ]:
                    rejects(reason, verify_failure, plan, mode, dict(fact, **mutation), raw, digest, observed)
                for invalid in (None, raw + b" "):
                    rejects("output-link", verify_failure, plan, mode, fact, invalid, digest, observed)
            if source == "activity" and delta == 1:
                unselected = plan_for(source, activity("next", literal(None)))
                rejects("no-overflow", verify_failure, unselected, mode, fact, raw, digest, observed)
    require(seen == [("activity", "direct"), ("activity", "reconciled"),
                     ("timer", "direct"), ("signal", "direct")], "successor-inventory")
