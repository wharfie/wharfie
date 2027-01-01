"""Case inventory. Large examples are recipes, never checked-in transcripts."""

from functools import partial

from examples import (
    HERE, VECTORS, CALLER, DESCRIPTOR, attempt, cancellation, cli, complete,
    deadline, echo, failure, linear, log, mapping, result, start, steady_file,
    write_cut,
)
from wire import (
    FRAME, LOGS, REQUEST, SAFE, Violation, canonical, decode, depth, frame, require,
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
    require(canonical(decode((VECTORS / "order.raw").read_bytes())) == order_answer(),
            "judge-order")
    numbers, expected = (HERE / "numbers.raw").read_bytes().splitlines()
    require(canonical(decode(numbers)) == expected, "judge-numbers")


def order_answer():
    return (VECTORS / "canonical.raw").read_bytes().splitlines()[-1]


def values(handler, raw, expected):
    request = start("canonical", None)
    encoded = canonical(request).replace(b'"input":null', b'"input":' + raw)
    complete(handler, request, [result(request, expected.decode())],
             encoded=encoded, assertion="canonical-value")


def malformed(handler, raw):
    reject(decode, raw)
    request = start("echo", None)
    body = canonical(request).replace(b'"input":null', b'"input":' + raw)
    bad_start(handler, frame(body))


def bad_start(handler, data, eof=False):
    with attempt(handler, start("echo", None), entered=False) as (job, _):
        job.write(data, eof=eof)
        status, output, _ = job.finish()
    require(status == 2 and not output, "invalid-start")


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
    yield "null", partial(echo, handler, None)
    yield "order", partial(values, handler, (VECTORS / "order.raw").read_bytes(), order_answer())
    yield "numbers", partial(values, handler, *(HERE / "numbers.raw").read_bytes().splitlines())
    for regular in (False, True):
        suffix = "file" if regular else "pipe"
        yield "split-" + suffix, partial(echo, handler, "Aé𐀀", split=True, regular=regular)
        yield "large-" + suffix, partial(echo, handler, "é" * 65536, regular=regular,
                                        pressure=not regular)
    for variant in ("split", "file", "pressure", "coalesced", "foreign", "extra", "second-start"):
        yield "cancel-" + variant, partial(cancellation, handler, variant)
    yield "deadline", partial(deadline, handler)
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
        "activity": {"activityId": "absent"}, "deadline": {"deadlineUnixMs": SAFE + 1},
        "fence": {"fencingToken": ""}, "fence-bytes": {"fencingToken": "é" * 256 + "x"},
    }.items():
        yield "bad-" + label, partial(bad_start, handler, frame(canonical(start("echo", 0) | fields)))
    body = canonical(start("echo", "𐀀"))
    for label, data, eof in (
        ("zero", bytes(4), False),
        ("oversized", (FRAME + 1).to_bytes(4, "big"), False),
        ("unsigned", b"\xff" * 4, False),
        ("short-header", frame(body)[:2], True),
        ("short-body", frame(body)[:-1], True),
        ("bom", frame(b"\xef\xbb\xbf" + body), False),
        ("cancel-first", frame(canonical({"type": "cancel"})), False),
        ("missing", frame(canonical({k: v for k, v in start("echo", 0).items()
                                     if k != "invocationId"})), False),
    ):
        yield label, partial(bad_start, handler, data, eof)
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
