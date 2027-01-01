"""Ordinary protocol v1: measure real framed byte streams, not declared sizes."""

from hashlib import sha256

from codec import authored, canonical, decode, exact, rejects, require
from identities import sample_links
from values import keys, logical, positive, triplet


def frame(raw):
    return len(raw).to_bytes(4, "big") + raw


def bodies(stream):
    require(type(stream) is bytes, "stream-bytes")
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
    require(exact(body.pop("processVersion"), 2), "mapper-version")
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
    require(type(body) is dict, "fields")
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


def stdout_bodies(stream):
    # Count transport bytes before decoding, independently of retention.
    total = 0
    for i, raw in enumerate(bodies(stream), 1):
        total += len(raw)
        require(i <= 257, "stdout-count")
        require(total <= 9437184, "stdout-bytes")
        yield i, raw


def stdout(stream, attempt, *, logs_out=None):
    log_bytes = 0
    logs = []
    terminal = None
    # Reject at the offending frame. A later short read must not mask it.
    for i, raw in stdout_bodies(stream):
        require(terminal is None, "after-terminal")
        body = decode(raw)
        component(body, attempt)
        require(body["sequence"] == i, "sequence")
        if body["type"] == "log":
            require(len(logs) < 256, "log-count")
            log_bytes += len(canonical(body))
            require(log_bytes <= 8388608, "log-bytes")
            logs.append(body)
        else:
            terminal = body
    require(terminal is not None, "missing-terminal")
    if logs_out is not None:
        logs_out.extend(logs)
    return terminal


def check_m1_wire(probe, manifest, ids):
    # M1 has a different mapper envelope. Use its own framed bytes, not
    # the local version-2 mapper or a parsed/re-encoded malformed value.
    path = "/trial/input"
    fingerprint = dict(path=path, bytes=6, sha256=sha256(b"alpha\n").hexdigest())
    base = probe["framing"]["completed"]
    mapped = dict(probe["framing"]["mapper"], input=dict(path=path))
    failures = probe["failures"]
    malformed = probe["malformed"]["trials"]
    faults = probe["mapperFaults"]["trials"]
    require(exact(failures["error"], dict(code="probe", name="Probe", message="failed", details={}))
            and exact(probe["malformed"]["shutdown"], dict(reject="immediate", wholeGroupMs=5000,
                                                           allowNaturalExit=True)), "wire-policy")

    # Use a separately locked sample per trial. Only the wrong-attempt
    # substitution is a fixed vector; row 6 cannot stand in for a delivery.
    captures = {}
    for trial in (*probe["directStdout"], *failures["trials"], *malformed):
        attempt = sample_links(manifest, "test", trial)["capture-attempt"]
        complete = dict(base, attemptId=attempt, result=dict(
            base["result"], path=path, sha256=manifest["files"]["A"]["sha256"]))
        require(exact(complete, dict(attemptId=attempt, protocol="wharfie.activity", protocolVersion=1,
                                     sequence=1, type="completed", result=fingerprint)), "capture-template")
        captures[trial] = complete
    attempts = {body["attemptId"] for body in captures.values()}
    require(len(attempts) == len(captures) == 21 and attempts.isdisjoint(ids.values()), "variant-attempt")

    def failure(body, kind):
        failed = dict(body, type=kind, error=failures["error"])
        del failed["result"]
        return failed

    def packet(body, recipe):
        if "hex" in recipe:
            return bytes.fromhex(recipe["hex"])
        stream = b""
        if "prependBody" in recipe:
            first = recipe["prependBody"]
            require(first["attemptId"] == "capture.attemptId", "prepend-attempt")
            stream = frame(canonical(dict(first, attemptId=body["attemptId"])))
        if "base" in recipe:
            require(recipe["base"] == "failed", "fault-base")
            body = failure(body, recipe["base"])
        stream += b"".join(frame(canonical(dict(body, **change))) for change in recipe["frames"])
        return stream + bytes.fromhex(recipe.get("suffixHex", ""))

    def check(body, recipe):
        stream = packet(body, recipe)
        if body is mapped:
            require(exact(only(stream), dict(processVersion=1, input=dict(path=path))), "mapper")
        else:
            require(exact(stdout(stream, body["attemptId"]), body), "capture")
        require(exact(recipe["exit"], 0), "exit")
        require(recipe.get("liveHelperAtExit", False) is False, "stopped-group")

    for body in (captures["split"], mapped):
        check(body, dict(frames=[{}], exit=0))
        rejects("exit", check, body, dict(frames=[{}], exit=False))
        rejects("stopped-group", check, body, dict(frames=[{}], exit=0, liveHelperAtExit=0))
    rejects("mapper", check, mapped, dict(frames=[dict(processVersion=True)], exit=0))
    require(failures["expect"] == dict(history=["ADMITTED", "CLAIMED", "STARTED", "FAILED"],
                                       status="FAILED", runStatus="FAILED", settlement="verified",
                                       outputs=[], terminal=dict(type="trial", error="failures.error"), work=[])
            and failures["trials"] == {"failed": "FAILED", "protocol-failed": "PROTOCOL_FAILED"},
            "failure-settlement")
    for kind, disposition in failures["trials"].items():
        body = failure(captures[kind], kind)
        terminal = stdout(frame(canonical(body)), body["attemptId"])
        require(exact(terminal, body) and exact(failures["exit"], 0)
                and manifest["projection"]["disposition"]["FAILED"][kind] == disposition,
                "verified-failure")

    require(exact(malformed["helper"], dict(frames=[{}], exit=0, liveHelperAtExit=True))
            and malformed["wrong-attempt"]["frames"] == [dict(attemptId=ids["verify-attempt"])]
            and packet(captures["bad-value"], malformed["bad-value"]) == packet(mapped, faults["mapper-malformed"])
            == b"\x00\x00\x00\x01{", "fault-bytes")
    unknown = captures["effect"]
    require(exact(only(packet(unknown, malformed["effect"])), dict(unknown, type="effect")), "effect-type")
    require("base" not in malformed["effect-request"]
            and exact(malformed["effect-request-failed"], dict(malformed["effect-request"], base="failed")),
            "request-pair")
    for name in ("effect-request", "effect-request-failed"):
        recipe = malformed[name]
        check_effect_exchange(packet(captures[name], recipe), captures[name], recipe, probe["malformed"]["expect"],
                              failed=name == "effect-request-failed")
    reasons = {
        "zero-length": "frame-size", "oversize": "frame-size", "short-header": "short-header",
        "short-body": "short-body", "bad-value": "syntax", "extra-key": "fields",
        "wrong-version": "version", "wrong-attempt": "attempt", "effect": "type", "effect-request": "type",
        "effect-request-failed": "type", "sequence-gap": "sequence",
        "two-terminals": "after-terminal", "trailing-byte": "short-header",
        "bad-exit": "exit", "helper": "stopped-group", "mapper-malformed": "syntax",
        "mapper-trailing": "short-header", "mapper-exit": "exit",
    }
    for trials in (malformed, faults):
        for name, recipe in trials.items():
            body = mapped if trials is faults else captures[name]
            rejects(reasons.pop(name), check, body, recipe)
            check_shutdown(recipe, 1 if name in ("bad-exit", "mapper-exit") else 0)
    require(not reasons, "wire-inventory")


def check_shutdown(recipe, prescribed):
    # Private physical observations, independent of the protocol verdict.
    # Ordering establishes immediate rejection, not equal clock readings.
    def verify(first_action, detected, reaped, finish):
        require(first_action == "reject-and-close" and type(detected) is int and type(reaped) is int
                and 0 <= reaped - detected <= 5000, "shutdown-bound")
        require(exact(finish, dict(exit=prescribed, signal=None, stdoutEnded=True,
                                   groupExited=True, reporterStopped=True)), "exit-evidence")

    finish = dict(exit=recipe["exit"], signal=None, stdoutEnded=True, groupExited=True, reporterStopped=True)
    verify("reject-and-close", 100, 5100, finish)
    rejects("shutdown-bound", verify, "await-suffix", 100, 5100, finish)
    rejects("shutdown-bound", verify, "reject-and-close", 100, 5101, finish)
    rejects("shutdown-bound", verify, "reject-and-close", False, 5000, finish)
    for patch in (dict(exit=None), dict(signal="SIGKILL"), dict(stdoutEnded=False), dict(groupExited=False),
                  dict(reporterStopped=False), dict(exit=bool(prescribed)), dict(stdoutEnded=1)):
        rejects("exit-evidence", verify, "reject-and-close", 100, 5100, dict(finish, **patch))


def check_effect_exchange(stream, complete, recipe, blocked, *, failed):
    attempt = complete["attemptId"]
    request = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt, sequence=1,
                   type="effect-request", effectId="effect-1", capability="store", operation="write",
                   input={}, requestedReplayProperties=["idempotent"])
    terminal = dict(complete, sequence=2)
    if failed:
        terminal = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt, sequence=2,
                        type="failed", error=dict(name="Probe", code="probe", message="failed", details={}))
    first_frame = b"\x00\x00\x01\x0b" + canonical(request)
    expected = first_frame + frame(canonical(terminal))
    require(len(attempt.encode()) == 47 and len(first_frame) == 271
            and (not failed or (len(expected) == 489 and expected[271:275] == b"\x00\x00\x00\xd6")),
            "effect-prefix")
    clean = dict(exit=0, stdoutEnded=True, groupExited=True, reporterStopped=True, waitedForReply=False,
                 waitedForEof=False, writes=1, acceptedBytes=len(expected), afterEntry=True)
    # Reject the request itself even without waiting for the next header.
    # Separately require the writer to have delivered the full prescribed pair.
    rejects("type", stdout, first_frame, attempt)
    rejects("type", stdout, first_frame + b"\x00", attempt)

    def witness(raw, finish, effects, decision, host_tail=b""):
        require(exact(raw, expected) and exact(finish, clean), "effect-bytes")
        first, second = map(decode, bodies(raw))
        require(exact(first, request) and exact(second, terminal), "effect-bytes")
        component(second, attempt)  # Each terminal is well formed in isolation.
        rejects("type", stdout, raw, attempt)
        require(exact(host_tail, b"") and exact(effects, dict(
            hostFrames=["start"], effectDispatches=0, effectRecords=0, externalRequests=0, sideEffects=0)),
                "effect-leak")
        require(exact(decision, dict(
            history=["ADMITTED", "CLAIMED", "STARTED", "ABANDONED"], started=True, status="UNCERTAIN",
            runStatus="BLOCKED", disposition="ACTIVITY_UNCERTAIN", settlement=None, outputs=[],
            terminal=None, work=[])), "invalid-settlement")

    expect = recipe["expect"]
    witness(stream, dict(clean, exit=recipe["exit"], writes=recipe["writes"], acceptedBytes=len(stream)),
            expect, blocked)
    for wrong in (bytearray(stream), frame(canonical(request)), frame(canonical(dict(complete, type="effect"))),
                  frame(canonical(request)) + frame(canonical(complete)),
                  first_frame + frame(canonical(dict(terminal, result={}))),
                  first_frame + frame(canonical(dict(terminal, attemptId="other"))),
                  frame(canonical(dict(request, result={}))) + frame(canonical(terminal))):
        rejects("effect-bytes", witness, wrong, clean, expect, blocked)
    for patch in (dict(exit=1), dict(stdoutEnded=False), dict(groupExited=False),
                  dict(reporterStopped=False), dict(waitedForReply=True), dict(waitedForEof=True),
                  dict(writes=2), dict(acceptedBytes=len(stream) - 1), dict(afterEntry=False),
                  dict(exit=False), dict(writes=True), dict(waitedForReply=0), dict(afterEntry=1)):
        rejects("effect-bytes", witness, stream, dict(clean, **patch), expect, blocked)
    rejects("effect-leak", witness, stream, clean, expect, blocked, b"\x00")
    rejects("effect-leak", witness, stream, clean, dict(expect, sideEffects=False), blocked)
    rejects("invalid-settlement", witness, stream, clean, expect, dict(blocked, started=1))
    for field in expect:
        leaked = ["start", "effect-result"] if field == "hostFrames" else 1
        rejects("effect-leak", witness, stream, clean, {**expect, field: leaked}, blocked)
    for kind in ("completed", "failed", "protocol-failed"):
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
    require(exact(stdout(encoded, attempt), result), "terminal-bytes")
    rejects("stream-bytes", stdout, bytearray(encoded), attempt)
    for body in (start, cancel, dict(log, sequence=1), result):
        def sized(n):
            require(exact(only(frame(canonical(body).ljust(n))), body), "raw-padding")

        triplet(1048576, "frame-size", sized)

    mapped = canonical(dict(processVersion=2, input="é", caller=dict(metadata={})))
    triplet(1048576, "frame-size", lambda n: mapper(frame(mapped.ljust(n))))
    rejects("one-frame", mapper, frame(mapped) * 2)
    rejects("fields", mapper, frame(mapped[:-1] + b',"unknown":0}'))
    rejects("mapper-version", mapper, frame(mapped.replace(b":2", b":1")))
    rejects("mapper-version", mapper, frame(mapped.replace(b":2", b":true")))

    def width(n):
        return "é" * (n // 2) + "x" * (n % 2)

    triplet(512, "opaque", lambda n: error(dict(reason, name=width(n))))
    triplet(512, "opaque", lambda n: size512(only(frame(
        canonical(dict(start, fencingToken=width(n)))))["fencingToken"]))
    rejects("opaque", size512, "")

    def logs(count):
        return [dict(log, sequence=i) for i in range(1, count + 1)]

    def series(count):
        # Neither host frame consumes an output slot.
        host = frame(canonical(start)) + frame(canonical(cancel))
        require(exact([decode(x) for x in bodies(host)], [start, cancel]), "host-frames")
        terminal = dict(base, type="cancelled", error=reason, sequence=count)
        data = b"".join(frame(canonical(p)) for p in logs(count - 1) + [terminal])
        return data, terminal

    def retained(count):
        data, terminal = series(count + 1)
        require(exact(stdout(data, attempt), terminal), "stdout-terminal")

    def transported(count):
        data, _ = series(count)
        require(len(list(stdout_bodies(data))) == count, "transport-count")

    triplet(256, "log-count", retained)
    triplet(257, "stdout-count", transported)
    full, _ = series(257)
    rejects("stdout-count", stdout, full + encoded, attempt)
    excess = b"".join(frame(canonical(p)) for p in logs(257))
    for suffix in (b"", b"\0", encoded):
        rejects("log-count", stdout, excess + suffix, attempt)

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
        return b"".join(packets), terminal

    def complete(n, raw):
        stream, terminal = fill(n, raw)
        if not raw:
            stream += frame(canonical(terminal))
        require(exact(stdout(stream, attempt), terminal), "complete")

    triplet(8388608, "log-bytes", lambda n: complete(n, False))
    triplet(9437184, "stdout-bytes", lambda n: complete(n, True))
    excess, _ = fill(8388609, False)
    overflow_tail = b"".join(frame(canonical(p)) for p in logs(257)[9:]) + frame(canonical(dict(result, sequence=258)))
    for suffix in (b"", b"\0", frame(b""), overflow_tail):
        rejects("log-bytes", stdout, excess + suffix, attempt)
    empty = canonical(dict(result, result=""))

    def completed(n):
        raw = canonical(dict(result, result=width(n - len(empty))))
        require(exact(stdout(frame(raw), attempt)["result"], decode(raw)["result"]), "result-value")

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
        ("fields", frame(b"true")),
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
