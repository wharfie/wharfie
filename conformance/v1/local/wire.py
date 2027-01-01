"""Ordinary protocol v1: measure real framed byte streams, not declared sizes."""

from hashlib import sha256

from codec import authored, canonical, decode, rejects, require
from values import keys, logical, positive, triplet


def frame(raw):
    return len(raw).to_bytes(4, "big") + raw


def bodies(stream):
    offset = 0
    while offset < len(stream):
        header = stream[offset:offset + 4]
        require(len(header) == 4, "short-header")
        n = int.from_bytes(header, "big")
        require(1 <= n <= 1048576, "frame-size")
        offset += 4
        require(offset + n <= len(stream), "short-body")
        yield stream[offset:offset + n]
        offset += n


def only(stream):
    packets = list(bodies(stream))
    require(len(packets) == 1, "one-frame")
    return decode(packets[0])


def request_body(value):
    keys(value, "input caller")
    keys(value["caller"], "metadata")
    require(type(value["caller"]["metadata"]) is dict, "metadata")
    authored(value["input"])
    authored(value["caller"]["metadata"])
    require(len(canonical(value)) <= 983040, "selected-request")


def mapper(stream):
    body = only(stream)
    keys(body, "processVersion input caller")
    require(body.pop("processVersion") == 2, "mapper-version")
    # The selected-request limit applies when scheduling an activity.
    keys(body["caller"], "metadata")
    authored(body["input"])
    require(type(authored(body["caller"]["metadata"])) is dict, "metadata")
    return body


def result_value(value):
    require(len(canonical(authored(value))) <= 1048576, "result-value")
    return value


def size512(value):
    require(type(value) is str and 1 <= len(value.encode()) <= 512, "opaque")


def error(value):
    keys(value, "name code message details")
    logical(value["code"])
    size512(value["name"])
    require(type(value["message"]) is str and type(authored(value["details"])) is dict, "error")


def component(body, attempt):
    kind = body.get("type")
    require(body.get("protocol") == "wharfie.activity" and type(body.get("protocolVersion")) is int
            and body["protocolVersion"] == 1, "version")
    require(body.get("attemptId") == attempt, "attempt")
    common = "protocol protocolVersion type attemptId sequence "
    if kind == "log":
        keys(body, common + "level message fields")
        require(body["level"] in ("trace", "debug", "info", "warn", "error")
                and type(body["message"]) is str and type(authored(body["fields"])) is dict,
                "log")
    elif kind == "completed":
        keys(body, common + "result")
        result_value(body["result"])
    else:
        require(kind in ("failed", "cancelled", "deadline-exceeded", "protocol-failed"), "type")
        keys(body, common + "error")
        error(body["error"])
    positive(body["sequence"])
    require(body["sequence"] <= 257, "sequence")


def log_budget(logs):
    require(len(logs) <= 256, "log-count")
    require(sum(len(canonical(log)) for log in logs) <= 8388608, "log-bytes")


def stdout(stream, attempt, *, logs_out=None):
    packets = list(bodies(stream))
    require(len(packets) <= 257, "stdout-count")
    require(sum(map(len, packets)) <= 9437184, "stdout-bytes")
    logs = []
    terminal = None
    for i, raw in enumerate(packets, 1):
        require(terminal is None, "after-terminal")
        body = decode(raw)
        component(body, attempt)
        require(body["sequence"] == i, "sequence")
        if body["type"] == "log":
            logs.append(body)
        else:
            terminal = body
    log_budget(logs)
    require(terminal is not None, "missing-terminal")
    if logs_out is not None:
        logs_out.extend(logs)
    return terminal


def check_m1_wire(probe, manifest, ids):
    # M1 has a different mapper envelope. Use its own framed bytes, not
    # the local version-2 mapper or a parsed/re-encoded malformed value.
    path = "/trial/input"
    attempt = ids["capture-attempt"]
    fingerprint = dict(path=path, bytes=6, sha256=sha256(b"alpha\n").hexdigest())
    base = probe["framing"]["completed"]
    complete = dict(base, attemptId=attempt, result=dict(
        base["result"], path=path, sha256=manifest["files"]["A"]["sha256"]))
    require(complete == dict(attemptId=attempt, protocol="wharfie.activity", protocolVersion=1,
                             sequence=1, type="completed", result=fingerprint), "capture-template")
    mapped = dict(probe["framing"]["mapper"], input=dict(path=path))

    def packet(body, recipe):
        if "hex" in recipe:
            return bytes.fromhex(recipe["hex"])
        stream = b""
        if "prependBody" in recipe:
            first = recipe["prependBody"]
            require(first["attemptId"] == "capture.attemptId", "prepend-attempt")
            stream = frame(canonical(dict(first, attemptId=attempt)))
        stream += b"".join(frame(canonical(dict(body, **change))) for change in recipe["frames"])
        return stream + bytes.fromhex(recipe.get("suffixHex", ""))

    def check(body, recipe):
        stream = packet(body, recipe)
        if body is mapped:
            require(only(stream) == dict(processVersion=1, input=dict(path=path)), "mapper")
        else:
            require(stdout(stream, attempt) == complete, "capture")
        require(recipe["exit"] == 0, "exit")
        require(not recipe.get("liveHelperAtExit", False), "stopped-group")

    for body in (complete, mapped):
        check(body, dict(frames=[{}], exit=0))
    failures = probe["failures"]
    require(failures["expect"] == dict(history=["ADMITTED", "CLAIMED", "STARTED", "FAILED"],
                                       status="FAILED", runStatus="FAILED", settlement="verified",
                                       outputs=[], terminal=dict(type="trial", error="failures.error"), work=[])
            and failures["trials"] == {"failed": "FAILED", "protocol-failed": "PROTOCOL_FAILED"},
            "failure-settlement")
    for kind, disposition in failures["trials"].items():
        body = dict(complete, type=kind, error=failures["error"])
        del body["result"]
        terminal = stdout(frame(canonical(body)), attempt)
        require(terminal == body and failures["exit"] == 0
                and manifest["projection"]["disposition"]["FAILED"][kind] == disposition,
                "verified-failure")

    malformed = probe["malformed"]["trials"]
    faults = probe["mapperFaults"]["trials"]
    require(attempt != ids["verify-attempt"]
            and malformed["wrong-attempt"]["frames"] == [dict(attemptId=ids["verify-attempt"])]
            and packet(complete, malformed["bad-value"]) == packet(mapped, faults["mapper-malformed"])
            == b"\x00\x00\x00\x01{", "fault-bytes")
    # Unknown type with a result and a well-formed but forbidden request are
    # different probes. The latter must reach the mode check with two frames.
    require(only(packet(complete, malformed["effect"])) == dict(complete, type="effect"), "effect-type")
    recipe = malformed["effect-request"]
    stream = packet(complete, recipe)
    check_effect_exchange(stream, complete, recipe, probe["malformed"]["expect"])
    reasons = {
        "zero-length": "frame-size", "oversize": "frame-size", "short-header": "short-header",
        "short-body": "short-body", "bad-value": "syntax", "extra-key": "fields",
        "wrong-version": "version", "wrong-attempt": "attempt", "effect": "type", "effect-request": "type",
        "sequence-gap": "sequence", "two-terminals": "after-terminal", "trailing-byte": "short-header",
        "bad-exit": "exit", "helper": "stopped-group", "mapper-malformed": "syntax",
        "mapper-trailing": "short-header", "mapper-exit": "exit",
    }
    for body, trials in ((complete, malformed), (mapped, faults)):
        for name, recipe in trials.items():
            rejects(reasons.pop(name), check, body, recipe)
    require(not reasons, "wire-inventory")


def check_effect_exchange(stream, complete, recipe, blocked):
    attempt = complete["attemptId"]
    request = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt, sequence=1,
                   type="effect-request", effectId="effect-1", capability="store", operation="write",
                   input={}, requestedReplayProperties=["idempotent"])
    terminal = dict(complete, sequence=2)
    expected = b"\x00\x00\x01\x0b" + canonical(request) + frame(canonical(terminal))
    clean = dict(exit=0, stdoutEnded=True, groupExited=True, reporterStopped=True, waitedForReply=False)

    def witness(raw, finish, effects, decision):
        require(raw == expected and canonical(finish) == canonical(clean), "effect-bytes")
        first, second = map(decode, bodies(raw))
        require(first == request and second == terminal, "effect-bytes")
        component(second, attempt)  # The terminal itself is a valid completed body.
        rejects("type", stdout, raw, attempt)
        require(canonical(effects) == canonical(dict(hostFrames=["start"], effectDispatches=0,
                                                     effectRecords=0, externalRequests=0, sideEffects=0)),
                "effect-leak")
        require(canonical(decision) == canonical(dict(
            history=["ADMITTED", "CLAIMED", "STARTED", "ABANDONED"], started=True, status="UNCERTAIN",
            runStatus="BLOCKED", disposition="ACTIVITY_UNCERTAIN", settlement=None, outputs=[],
            terminal=None, work=[])), "invalid-settlement")

    # The side-effect count and exit observations are independent physical
    # facts, not extra fields on the wire or in the manifest.
    expect = dict(recipe["expect"], sideEffects=0)
    witness(stream, dict(clean, exit=recipe["exit"]), expect, blocked)
    for wrong in (frame(canonical(request)), frame(canonical(dict(complete, type="effect"))),
                  frame(canonical(request)) + frame(canonical(complete)),
                  frame(canonical(dict(request, result={}))) + frame(canonical(terminal))):
        rejects("effect-bytes", witness, wrong, clean, expect, blocked)
    for patch in (dict(exit=1), dict(stdoutEnded=False), dict(groupExited=False),
                  dict(reporterStopped=False), dict(waitedForReply=True)):
        rejects("effect-bytes", witness, stream, dict(clean, **patch), expect, blocked)
    for field in expect:
        leaked = ["start", "effect-result"] if field == "hostFrames" else 1
        rejects("effect-leak", witness, stream, clean, {**expect, field: leaked}, blocked)
    for kind in ("completed", "protocol-failed"):
        rejects("invalid-settlement", witness, stream, clean, expect,
                dict(blocked, settlement="verified", terminal=dict(type=kind)))


def check_wire(ids):
    attempt = ids["write-attempt"]
    base = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt)
    start = dict(base, type="start", runId=ids["run"], revisionId=ids["revision"],
                 invocationId=ids["write-invocation"], activityId="save", deadlineUnixMs=100,
                 input="é", caller=dict(metadata={}), fencingToken="test")
    reason = dict(name="Cancelled", code="cancelled", message="Cancelled by operator.", details={})
    cancel = dict(base, type="cancel", reason=reason)
    result = dict(base, type="completed", sequence=1, result="é")
    log = dict(base, type="log", level="info", fields={}, message="")
    encoded = frame(canonical(result))
    require(stdout(encoded, attempt) == result, "terminal-bytes")
    for body in (start, cancel, dict(log, sequence=1), result):
        def sized(n):
            require(only(frame(canonical(body).ljust(n))) == body, "raw-padding")

        triplet(1048576, "frame-size", sized)

    mapped = canonical(dict(processVersion=2, input="é", caller=dict(metadata={})))
    triplet(1048576, "frame-size", lambda n: mapper(frame(mapped.ljust(n))))
    rejects("one-frame", mapper, frame(mapped) * 2)
    rejects("fields", mapper, frame(mapped[:-1] + b',"unknown":0}'))
    rejects("mapper-version", mapper, frame(mapped.replace(b":2", b":1")))

    def width(n):
        return "é" * (n // 2) + "x" * (n % 2)

    triplet(512, "opaque", lambda n: error(dict(reason, name=width(n))))
    triplet(512, "opaque", lambda n: size512(only(frame(
        canonical(dict(start, fencingToken=width(n)))))["fencingToken"]))
    rejects("opaque", size512, "")

    def logs(count):
        return [dict(log, sequence=i) for i in range(1, count + 1)]

    def series(count):
        # 255 or 256 logs precede a terminal. Neither host frame consumes
        # an output slot. Verify the host bytes separately.
        host = frame(canonical(start)) + frame(canonical(cancel))
        require([decode(x) for x in bodies(host)] == [start, cancel], "host-frames")
        terminal = dict(base, type="cancelled", error=reason, sequence=count)
        data = b"".join(frame(canonical(p)) for p in logs(count - 1) + [terminal])
        require(stdout(data, attempt) == terminal, "stdout-terminal")

    triplet(256, "log-count", lambda n: log_budget(logs(n)))
    triplet(257, "stdout-count", series)
    rejects("log-count", stdout, b"".join(frame(canonical(p)) for p in logs(257)), attempt)

    def fill(n, raw):
        rows = logs(9)
        terminal = dict(result, sequence=10)
        packets = []
        if raw:
            rows.append(terminal)
        q, r = divmod(n, len(rows))
        for i, row in enumerate(rows):
            target = q + (i < r)
            data = canonical(row)
            if raw:
                data = data.ljust(target)
            else:
                data = canonical(dict(row, message=width(target - len(data))))
            packets.append(frame(data))
        require(sum(map(len, packets)) == n + 4 * len(rows), "recipe-size")
        if not raw:
            packets.append(frame(canonical(terminal)))
        require(stdout(b"".join(packets), attempt) == terminal, "complete")

    triplet(8388608, "log-bytes", lambda n: fill(n, False))
    triplet(9437184, "stdout-bytes", lambda n: fill(n, True))
    empty = canonical(dict(result, result=""))

    def completed(n):
        raw = canonical(dict(result, result=width(n - len(empty))))
        require(stdout(frame(raw), attempt)["result"] == decode(raw)["result"], "result-value")

    triplet(1048576, "frame-size", completed)

    # A compact numeric spelling can fit on the wire even though the
    # canonical *result* expands past the storage ceiling. All four raw
    # frames are legal sizes, including the three exact canonical neighbors.
    left, right = canonical(dict(result, result=None)).split(b"null")

    def expanded(value, size):
        packet = frame(left + value + right)
        require(len(packet) - 4 < 1048576, "expansion-frame")
        require(len(canonical(only(packet)["result"])) == size, "expansion-size")
        stdout(packet, attempt)

    def numeric(n):
        # Each canonical "0.000001," is nine bytes; add ["" ] without space.
        expanded(b"[" + b"1e-6," * 116000 + b'"' + b"x" * (n - 1044004) + b'"]', n)

    triplet(1048576, "result-value", numeric)
    rejects("result-value", expanded, b"[" + b"1e-6," * 119999 + b"1e-6]", 1080001)
    for code, data in [
        ("frame-size", frame(b"")), ("frame-size", b"\xff" * 4),
        ("short-header", encoded[:3]), ("short-body", encoded[:-1]),
        ("short-header", encoded + b"\0"), ("after-terminal", encoded * 2),
        ("missing-terminal", frame(canonical(logs(1)[0]))),
        ("duplicate", frame(canonical(result)[:-1] + b',"result":null}')),
    ]:
        rejects(code, stdout, data, attempt)
    for code, change in [
        ("attempt", dict(attemptId=ids["direct-attempt-1"])),
        ("fields", dict(private=True)), ("type", dict(type="effect-request")),
        ("sequence", dict(sequence=2)), ("positive", dict(sequence=True)),
        ("version", dict(protocolVersion=True)), ("version", dict(protocolVersion=2)),
    ]:
        rejects(code, stdout, frame(canonical(dict(result, **change))), attempt)
