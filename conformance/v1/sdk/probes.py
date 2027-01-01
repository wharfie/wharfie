"""Case inventory. Large examples are recipes, never checked-in transcripts."""

from functools import partial

from scenarios import (
    HERE, VECTORS, CALLER, CANCEL, DESCRIPTOR, REFUSAL, absent, attempt, cancellation,
    cli, complete, deadline, echo, exited, failure, future, linear, log, mapping, result,
    start, steady_file, write_cut,
)
from wire import (
    FRAME, LOGS, PROTOCOL, REQUEST, SAFE, Violation, canonical, decode, depth, frame, require,
)


def reject(call, *args, name=None):
    try:
        call(*args)
    except Violation as error:
        if name and str(error) != name:
            raise
        return
    raise Violation("decoder-accepted")


def bounds():
    # Exercise the outer decoder even when a tighter authored-value limit
    # would otherwise mask it. No SDK sees an impossible selected request.
    for delta in (-1, 0, 1):
        document = canonical(DESCRIPTOR).ljust(FRAME + delta)
        nesting = 128 + delta
        nested = b"[" * nesting + b"0" + b"]" * nesting
        if delta <= 0:
            decode(document)
            decode(nested)
        else:
            reject(decode, document)
            reject(decode, nested)
    for name, raw, answer in codec():
        require(canonical(decode(raw)) == answer, "judge-" + name)
    numbers, expected = (HERE / "numbers.raw").read_bytes().splitlines()
    require(canonical(decode(numbers)) == expected, "judge-numbers")


def codec():
    rows = (VECTORS / "canonical.raw").read_bytes().split(b"\n")
    for line, name in ((12, "order"), (12, "order-equivalent"), (13, "escapes")):
        yield name, (VECTORS / (name + ".raw")).read_bytes(), rows[line - 1]
    yield "safe-spellings", b"[1.0,1e2,1.50]", b"[1,100,1.5]"


def values(handler, raw, expected):
    request = start("canonical", None)
    encoded = canonical(request).replace(b'"input":null', b'"input":' + raw)
    complete(handler, request, [result(request, expected.decode())],
             encoded=encoded, assertion="canonical-value")


def malformed(handler, raw):
    reject(decode, raw)
    request = start("echo", None)
    body = canonical(request).replace(b'"input":null', b'"input":' + raw)
    bad_start(handler, frame(body), request=request)


def bad_start(handler, data, eof=False, request=None):
    with attempt(handler, request or start("echo", None), entered=False) as job:
        job.write(data, eof=eof)
        status, output, _ = job.finish()
    exited(status, REFUSAL, "invalid-start")
    require(not output, "invalid-start-output")


def padded_start(handler, size):
    request = start("echo", "a")
    body = canonical(request).ljust(size)
    complete(handler, request, [result(request, "a")], encoded=body)


def selected(handler, size):
    overhead = len(canonical({"caller": CALLER, "input": ""}))
    value = "x" * (size - overhead)
    require(len(canonical({"caller": CALLER, "input": value})) == size, "request-recipe")
    echo(handler, value)


def burst(handler, sizes, tail=0):
    request = start("burst", {"logs": sizes, "tail": tail})
    expected = [log(request, seq, "x" * n) for seq, n in enumerate(sizes, 1)]
    expected.append(result(request, "x" * tail, len(sizes) + 1))
    complete(handler, request, expected, assertion="burst")


def output_bytes(handler, size):
    overhead = len(canonical(result(start("burst", None), "")))
    burst(handler, [], size - overhead)


def log_bytes(handler, size):
    empty = start("burst", None)
    totals = [1_000_000] * 8 + [size - 8_000_000]
    sizes = [total - len(canonical(log(empty, seq, ""))) for seq, total in enumerate(totals, 1)]
    burst(handler, sizes)


def probes(handler):
    yield "cli", partial(cli, handler)
    yield "mapper", partial(mapping, handler)
    yield "steady", partial(steady_file, handler)
    yield "linear", partial(linear, handler)
    yield "failure", partial(failure, handler)
    yield "echo", partial(echo, handler, {"num": 0.1, "pair": "𐀀"})
    yield "echo-eof", partial(echo, handler, "closed", eof=True)
    yield "null", partial(echo, handler, None)
    for name, raw, expected in codec():
        yield name, partial(values, handler, raw, expected)
    yield "numbers", partial(values, handler, *(HERE / "numbers.raw").read_bytes().splitlines())
    for regular in (False, True):
        suffix = "file" if regular else "pipe"
        yield "split-" + suffix, partial(echo, handler, "Aé𐀀", split=True, regular=regular)
        yield "large-" + suffix, partial(echo, handler, "é" * 65536, regular=regular,
                                        pressure=not regular)
    for variant in ("split", "file", "pressure", "coalesced", "absent", "prior", "across",
                    "foreign", "extra", "sibling", "protocol", "version", "boolean",
                    "duplicate-start", "second-start", "duplicate",
                    "zero", "effect", "untimed", "number", "duplicate-key", "utf8",
                    "two-values", "rounded", "truncated", "details-array", "early-foreign"):
        yield "cancel-" + variant, partial(cancellation, handler, variant)
    yield "absent", partial(absent, handler)
    yield "deadline-future", partial(future, handler)
    yield "deadline-return", partial(deadline, handler, 800, "return")
    for name, delay in (("expired", 0), ("short", 600), ("long", 2200)):
        yield "deadline-" + name, partial(deadline, handler, delay)
    for cut in ("", "before", "after"):
        yield "write-" + (cut or "normal"), partial(write_cut, handler, cut)
    for path in sorted((VECTORS / "reject").glob("*.raw")):
        yield "invalid-" + path.stem, partial(malformed, handler, path.read_bytes())
    for i, raw in enumerate((HERE / "reject.raw").read_bytes().splitlines()):
        yield f"invalid-extra-{i}", partial(malformed, handler, raw)
    for label, fields in {
        "unknown": {"unknown": 1}, "version": {"protocolVersion": 2},
        "boolean": {"protocolVersion": True}, "protocol": {"protocol": "other"},
        "effect": {"type": "effect-result"}, "caller": {"caller": {"metadata": {}, "x": 1}},
        "attempt": {"attemptId": "wrong"}, "revision": {"revisionId": ""},
        "activity": {"activityId": "not valid"}, "deadline": {"deadlineUnixMs": SAFE + 1},
        "fence": {"fencingToken": ""}, "fence-bytes": {"fencingToken": "é" * 256 + "x"},
    }.items():
        yield "bad-" + label, partial(bad_start, handler, frame(canonical(start("echo", 0) | fields)))
    for label, value in (("zero", 0), ("negative", -1), ("fraction", 1.5),
                         ("null", None), ("boolean", True), ("string", "1")):
        request = start("echo", 0, deadlineUnixMs=value)
        yield "bad-deadline-" + label, partial(bad_start, handler, frame(canonical(request)),
                                              request=request)
    request = start("echo", "𐀀")
    body = canonical(request)
    cancel = PROTOCOL | {"type": "cancel", "attemptId": request["attemptId"], "reason": CANCEL}
    for label, data, eof in (
        ("zero", bytes(4), False),
        ("oversized", (FRAME + 1).to_bytes(4, "big"), False),
        ("unsigned", b"\xff" * 4, False),
        ("short-header", frame(body)[:2], True),
        ("short-body", frame(body)[:-1], True),
        # Isolate framing from JSON validity: only trailing space is absent.
        ("short-valid-start", frame(body + b" ")[:-1], True),
        ("bom", frame(b"\xef\xbb\xbf" + body), False),
        ("cancel-first", frame(canonical(cancel)), False),
        ("duplicate-envelope", frame(b'{"ty\\u0070e":"start",' + body[1:]), False),
        ("two-values", frame(body + b" {}"), False),
        ("missing", frame(canonical({k: v for k, v in start("echo", 0).items()
                                     if k != "invocationId"})), False),
    ):
        yield label, partial(bad_start, handler, data, eof, request)
    for n in (511, 512):
        request = start("echo", n, fencingToken="é" * (n // 2) + "x" * (n % 2))
        yield f"fence-{n}", partial(complete, handler, request, [result(request, n)])
    for n in (63, 64, 65):
        value = decode(b"[" * n + b"0" + b"]" * n)
        if n == 65:
            reject(depth, value, 64)
            yield "depth-65", partial(bad_start, handler, frame(canonical(start("echo", value))))
        else:
            yield f"depth-{n}", partial(echo, handler, value)
    for delta in (-1, 0):
        yield f"selected-{REQUEST + delta}", partial(selected, handler, REQUEST + delta)
        yield f"start-{FRAME + delta}", partial(padded_start, handler, FRAME + delta)
        yield f"output-{FRAME + delta}", partial(output_bytes, handler, FRAME + delta)
        yield f"logs-{LOGS + delta}", partial(log_bytes, handler, LOGS + delta)
        yield f"count-{256 + delta}", partial(burst, handler, [0] * (256 + delta))
    yield "selected-over", partial(reject, selected, handler, REQUEST + 1, name="selected-request")
    yield "padding", partial(burst, handler, [0] * 9)
