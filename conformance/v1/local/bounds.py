"""Check independently sized inputs, full disclosures and compound failure examples."""

import json

from codec import SAFE, Refusal, authored, canonical, decode, rejects, require
from identities import LOCAL
from values import positive, triplet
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
    raw = compact(doc)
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


def verify_failure(source, mode, fact, cause, evidence):
    # Assertions about a submitted fact set, never instructions for changing
    # state. A missing source is not a size error.
    require(evidence is not None and fact["prefix"] == [0, evidence], "prefix")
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
    try:
        if "input" in cause:
            request_body(cause)
        else:
            instant(cause["observed"], cause["delay"])
    except Refusal as exc:
        require(str(exc) == ("selected-request" if "input" in cause else "sum"), "cause")
        return
    raise Refusal("no-overflow")


def check_successors():
    large = "x" * (983041 - len(b'{"caller":{"metadata":{}},"input":""}'))
    valid = request(large[:-1])
    request_body(valid)
    outputs = dict(activity=large, signal=signal(b'"go"'),
                   timer=dict(scheduledAt=SAFE - 10, dueAt=SAFE - 5, firedAt=SAFE - 5))
    seen = []
    for line in (LOCAL / "successors.raw").read_text().splitlines():
        source, mode, retained, detail, cursor, code = line.split(" ")
        seen.append((source, mode))
        value = outputs[source]
        fact = dict(retained=retained, detail=detail, step="p", status="FAILED",
                    prefix=[0, value], work=[], created=False, disposition=cursor,
                    terminal=dict(type="failed", error=dict(name="WorkflowError", code=code,
                                  message="Cannot materialize successor.", details=dict(stepId="next"))))
        for cause in (request(large), dict(observed=SAFE - 5, delay=6)):
            verify_failure(source, mode, fact, cause, value)
            for reason, mutation in [
                ("prefix", dict(prefix=[0])), ("no-successor", dict(step="next")),
                ("no-successor", dict(created=True)), ("no-successor", dict(work=["next"])),
                ("cursor", dict(disposition="FAILED")), ("failure", dict(terminal=None)),
            ]:
                rejects(reason, verify_failure, source, mode, dict(fact, **mutation), cause, value)
            rejects("prefix", verify_failure, source, mode, fact, cause, None)
        for fitting in (valid, dict(observed=SAFE - 5, delay=5)):
            rejects("no-overflow", verify_failure, source, mode, fact, fitting, value)
    require(seen == [("activity", "direct"), ("activity", "reconciled"),
                     ("timer", "direct"), ("signal", "direct")], "successor-inventory")
