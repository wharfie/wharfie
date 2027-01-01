#!/usr/bin/python3 -ISB
"""Standalone example. No imports from the judge, fixtures, SDKs or engines."""

from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
import os
from pathlib import Path
import re
import select
import signal
import sys
import time


# Self-test replaces this constant in a private, independently hashed copy.
FAULT = ""
MODE = os.environ.get("WHARFIE_NATIVE_MODE")
WITNESS = Path(os.environ.get("WHARFIE_SETTING_WITNESS", "."))
LIMIT = 1048576
PROTOCOL_ERROR = dict(code="invalid-frame", name="Protocol", message="invalid", details={})
STOPPED = dict(code="cancelled", name="Cancel", message="shutdown", details={})
EXPIRED = dict(code="elapsed", name="Timeout", message="too late", details={})


def identifier(value):
    return isinstance(value, str) and len(value) <= 63 and re.fullmatch(
        r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*", value)


class Refusal(Exception):
    pass


def check(valid):
    if not valid:
        raise Refusal()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def append(name, row):
    with (WITNESS / name).open("ab", buffering=0) as journal:
        data = encode(row) + b"\n"
        check(journal.write(data) == len(data))
        os.fsync(journal.fileno())


# Real top-level initialization. A wrongly shared import also leaves a
# marker in the caller or mapper directory, without any activity settings.
if (MODE == "activity" and FAULT not in ("no-init", "delayed-init")) or FAULT == "early-init":
    append("init", {"pid": os.getpid()})


def bootstrap():
    expected = {
        None: set(), "cli": {"WHARFIE_NATIVE_MODE", "SDK_CLI_LABEL"},
        "mapper": {"WHARFIE_NATIVE_MODE"},
        "activity": {"WHARFIE_NATIVE_MODE", "WHARFIE_SETTING_WITNESS"},
    }
    # Inspect the original exec environment, before locale coercion.
    environ = Path("/proc/self/environ").read_bytes().split(b"\0")
    keys = {pair.partition(b"=")[0].decode() for pair in environ if pair}
    check(keys == expected[MODE])
    check(os.getpgrp() == os.getpid() and os.umask(0o077) == 0o077)
    for name in os.listdir("/proc/self/fd"):
        if int(name) > 2:
            check(not os.path.exists("/proc/self/fd/" + name))
    if MODE != "cli":
        check(Path.cwd().stat().st_mode & 0o777 == 0o700)
        check(not os.listdir() or FAULT == "early-init")
        check(os.readlink("/proc/self/fd/2") == "/dev/null")


def cli(argv):
    if len(argv) == 2 and argv[0] == "--raw":
        sys.stdout.buffer.write(os.fsencode(argv[1]))
        return 0
    if argv == ["--terminate"]:
        os.kill(os.getpid(), signal.SIGTERM)
    if argv == ["--cwd"]:
        sys.stdout.buffer.write(Path("message").read_bytes() + b":"
                                + os.environ["SDK_CLI_LABEL"].encode() + b"\n")
        return 0
    if FAULT == "argv":
        argv = list(filter(bool, argv))
    sys.stdout.buffer.write(encode(argv) + b"\n" + sys.stdin.buffer.read())
    sys.stderr.buffer.write(b"cli\n")
    return 0 if FAULT == "cli-exit" else 7


def send(data):
    sys.stdout.buffer.write(len(data).to_bytes(4, "big") + data)
    sys.stdout.buffer.flush()


def mapper(argv):
    check(not sys.stdin.buffer.read(1))
    if FAULT == "mapper-utf8":
        argv = [os.fsencode(x).decode("utf-8", "replace") for x in argv]
    check(len(argv) == 1 and argv[0].startswith("/") and len(argv[0].encode()) <= 4096)
    if FAULT == "stat":
        check(Path(argv[0]).exists())
    if FAULT == "mapper-write":
        Path("trace").touch()
    if FAULT == "mapper-chmod":
        Path(argv[0]).chmod(0o400)
    if FAULT == "mapper-read":
        check(Path(argv[0]).read_bytes() == b"alpha")
    reply = encode({"processVersion": 1, "input": {"path": argv[0]}})
    send(reply)
    if FAULT == "double-map":
        send(reply)


def number(text):
    real = float(text)
    check(math.isfinite(real))
    check(real != 0 or not text.startswith("-"))
    check(FAULT in ("round", "control-rounded", "declaration-round")
          or Decimal(str(real)) == Decimal(text))
    if real.is_integer():
        check(abs(real) < 2 ** 53)
        return int(real)
    return real


def unique(pairs):
    obj = {}
    for key, value in pairs:
        check(FAULT in ("duplicates", "envelope", "control-duplicate") or key not in obj)
        obj[key] = value
    return obj


def nesting(value):
    if isinstance(value, dict):
        value = list(value.values())
    if not isinstance(value, list):
        return 0
    return 1 + max(map(nesting, value), default=0)


def parse(data):
    text = data.decode("utf-8", "replace" if FAULT in ("utf8", "control-utf8") else "strict")
    if FAULT in ("trailing-value", "control-trailing"):
        text = text.removesuffix(" {}")
    value = json.loads(text, parse_float=number, parse_int=number,
                       object_pairs_hook=unique, parse_constant=number)
    check(isinstance(value, dict) and nesting(value) <= 128)
    encode(value)  # disallow unpaired escaped surrogates, including in keys
    return value


def positive(value):
    check(type(value) is int and value > 0)


def validate(workflows, activities, local):
    check(isinstance(workflows, dict) and 1 <= len(workflows) <= 64)
    check(FAULT != "workflow-cap" or len(workflows) < 64)
    for key, plan in workflows.items():
        check(identifier(key) and isinstance(plan, dict) and set(plan) == {"steps"})
        steps = plan["steps"]
        check(isinstance(steps, list) and 1 <= len(steps) <= 64)
        seen = set()
        for step in steps:
            check(isinstance(step, dict))
            name, kind = step.get("id"), step.get("kind")
            check(identifier(name) and name not in seen)
            if kind == "timer":
                check(set(step) == {"id", "kind", "delayMs"})
                if FAULT == "delay-fraction":
                    check(step["delayMs"] > 0)
                else:
                    positive(step["delayMs"])
            elif kind == "signal":
                check((local or FAULT == "profile-signal") and set(step) == {"id", "kind"})
            else:
                check(kind == "activity" and step.get("activity") in activities)
                fields = {"id", "kind", "activity", "input"}
                if FAULT == "activity-sibling":
                    step.pop("retry", None)
                if (local or FAULT == "profile-timeout") and "timeoutMs" in step:
                    fields.add("timeoutMs")
                    if FAULT != "timeout":
                        positive(step["timeoutMs"])
                check(set(step) == fields)
                choice = step["input"]
                check(isinstance(choice, dict))
                if choice.get("kind") == "step-output":
                    check(set(choice) == {"kind", "step"} and identifier(choice["step"]))
                    check(FAULT == "forward" or choice["step"] in seen)
                elif choice.get("kind") == "literal":
                    check(set(choice) == {"kind", "value"})
                    check(FAULT == "literal-over" or nesting(choice["value"]) <= 64)
                else:
                    check(choice == {"kind": "workflow-input"})
            seen.add(name)


def compiler(profile):
    overlay = parse(sys.stdin.buffer.read(LIMIT + 1))
    if FAULT == "drop-workloads":
        overlay.pop("workloads", None)
    roles = {role: "handler" for role in ("mapper", "activity", "cli")}
    common = dict(roles=roles, settings=["WHARFIE_SETTING_WITNESS"],
                  processVersion=1, protocolVersion=1)
    source = {"kind": "workflow-input"}

    def previous(step):
        return dict(kind="step-output", step=step)

    def literal(value):
        return dict(kind="literal", value=value)

    def call(key, activity, selector, **attrs):
        return dict(id=key, kind="activity", activity=activity, input=selector, **attrs)

    wait = dict(kind="timer", id="wait", delayMs=2000)
    if profile == "m1":
        app = dict(appId="steady-file", profile="m1.timer.v1", operatorVersion=1,
                   interpreterPrefix=[], activities=["capture", "verify"],
                   capabilities=["linear", "timer", "unsafe-activity"],
                   workflows={"check": {"steps": [
                       call("capture", "capture", source), wait,
                       call("verify", "verify", previous("capture")),
                   ]}})
        projection = dict(kind="wharfie.portable.descriptor", descriptorVersion=1,
                          revisionScheme="wharfie:portable-revision:v1")
    else:
        check(profile == "local")
        app = dict(appId="sdk-example",
                   capabilities="cancel deadline linear logs signal timer unsafe-activity".split(),
                   activities="burst canonical echo fail note pause write".split(),
                   workflows={
                       "flow": {"steps": [
                           call("first", "echo", source), call("copy", "echo", previous("first")),
                           wait, call("clock", "echo", previous("wait")),
                           dict(id="approved", kind="signal"),
                           call("review", "note", previous("approved")),
                           call("done", "echo", literal(["ready", None])),
                       ]},
                       "failure": {"steps": [call("stop", "fail", literal(None))]},
                       "interrupt": {"steps": [call("pause", "pause", source, timeoutMs=1500)]},
                       "publish": {"steps": [call("append", "write", literal("post"))]},
                   })
        projection = dict(kind="wharfie.sdk.example", exampleVersion=1)
    baseline = common | app
    check(overlay.keys() <= baseline.keys())
    for key, value in overlay.items():
        if key not in ("appId", "workflows"):
            if FAULT == "roles-order":
                check(encode(value) == encode(baseline[key]))
            if FAULT == "activities-type":
                check(not isinstance(value, list))
            if (key, FAULT) in (("roles", "roles-change"), ("activities", "activities-order")):
                continue
            check(canonical_text(value) == canonical_text(baseline[key]))
    contract = baseline | overlay
    check(identifier(contract["appId"]))
    validate(contract["workflows"], contract["activities"], profile == "local")
    if FAULT == "capability":
        app["capabilities"].pop()
    if FAULT == "plan":
        wait["delayMs"] += 1
    if FAULT == "ignore-plan":
        contract["workflows"] = app["workflows"]
    projection["contract"] = contract
    sys.stdout.buffer.write(encode(projection))


def canonical_text(value):
    def order(key):
        if key.isascii() and key.isdecimal() and len(key) <= 10:
            n = int(key)
            if n <= 0xfffffffe and key == str(n):
                return n, b""
        return 0xffffffff, key.encode("utf-16-be")

    if isinstance(value, dict):
        keys = sorted(value, key=None if FAULT == "order" else order)
        return "{" + ",".join(encode(k).decode() + ":" + canonical_text(value[k])
                              for k in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(canonical_text, value)) + "]"
    if isinstance(value, float):
        if abs(value) < 0.000001:
            return str(value).replace("e-0", "e-")
        return format(Decimal(str(value)), "f")
    return json.dumps(value) if FAULT == "escape" else encode(value).decode()


def read(count):
    # Do not hide a coalesced control in a userspace read-ahead buffer.
    data = bytearray()
    while len(data) < count:
        block = os.read(0, count - len(data))
        if not block and FAULT in ("control-truncated", "start-truncated"):
            break
        check(block)
        data.extend(block)
    return bytes(data)


def pending():
    # HUP alone is a clean end, not bytes of a control. A partial frame
    # still sets POLLIN and must be read to its declared size.
    if FAULT == "eof-protocol":
        return bool(select.select([0], [], [], 0)[0])
    events = select.poll()
    events.register(0, select.POLLIN)
    return any(flags & select.POLLIN for _, flags in events.poll(0))


def read_frame():
    header = read(4)
    n = int.from_bytes(header, "big")
    check(0 < n <= LIMIT)
    body = read(n)
    message = parse(body)
    control = message.get("type") == "cancel"
    check((control and FAULT == "control-protocol") or message.get("protocol") == "wharfie.activity")
    check((control and FAULT == "control-version")
          or (type(message.get("protocolVersion")) is int and message["protocolVersion"] == 1))
    return message


def receive():
    request = read_frame()
    if FAULT == "cancel-first" and request["type"] == "cancel":
        send(encode(dict(protocol="wharfie.activity", protocolVersion=1, type="cancelled",
                         attemptId=request["attemptId"], sequence=1, error=STOPPED)))
        sys.exit(0)
    required = set("protocol protocolVersion type attemptId revisionId runId invocationId "
                   "activityId fencingToken caller input".split())
    check(request.keys() - {"deadlineUnixMs"} == required and request["type"] == "start")
    for key, prefix in (("revisionId", "wrv1"), ("invocationId", "wfi"),
                        ("attemptId", "wla"), ("runId", "wfr")):
        check(isinstance(request[key], str)
              and re.fullmatch(prefix + r"_[A-Za-z0-9_-]{43}", request[key]))
    check(request["caller"] == {"metadata": {}} and nesting(request["input"]) <= 64)
    fence = request["fencingToken"]
    check(isinstance(fence, str) and 1 <= len(fence.encode()) <= 512)
    check(identifier(request["activityId"]))
    due = request.get("deadlineUnixMs", 1)
    check(type(due) is int and (0 if FAULT == "zero-deadline" else 1) <= due < 2 ** 53)
    return request


def control(request):
    cancel = read_frame()
    if FAULT == "second-leak":
        PROTOCOL_ERROR["details"] = {"rejected": cancel["fencingToken"]}
    if FAULT == "rewrite":
        os.pwrite(1, b"!", 0)
    if FAULT == "control-sibling":
        cancel.pop("extra", None)
    check(set(cancel) == set("protocol protocolVersion type attemptId reason".split()))
    check(cancel["type"] == "cancel" and request["attemptId"] == cancel["attemptId"])
    error = cancel["reason"]
    check(isinstance(error, dict) and set(error) == {"code", "name", "message", "details"})
    check(identifier(error["code"])
          and isinstance(error["name"], str) and 0 < len(error["name"].encode()) <= 512
          and isinstance(error["message"], str)
          and (isinstance(error["details"], dict) or FAULT == "control-array")
          and nesting(error["details"]) <= 64)
    check(not pending())
    if FAULT in ("delayed-entry", "delayed-pressure"):
        append("entries", {k: request[k] for k in ("activityId", "attemptId")})
    if FAULT == "delayed-init":
        append("init", {"pid": os.getpid()})


def shutdown(request, emit, *, early=False):
    if FAULT == "partial-cancel":
        # A handler that reacts to one byte, then drains all remaining input.
        first = read(1)
        emit("log", message="cleanup", level="info", fields={})
        emit("cancelled", error=STOPPED)
        size = int.from_bytes(first + read(3), "big")
        check(0 < size <= LIMIT and parse(read(size))["type"] == "cancel")
        return
    try:
        if FAULT != "unread-cancel":
            control(request)
    except (Refusal, ValueError, InvalidOperation, RecursionError):
        if early and FAULT == "early-foreign":
            return emit("cancelled", error=STOPPED)
        if FAULT in ("control-refusal", "control-json-exit"):
            raise Refusal()
        if FAULT == "control-panic":
            sys.exit(2)
        emit("failed" if FAULT == "wrong-control" else "protocol-failed", error=PROTOCOL_ERROR)
        return
    if early:
        return emit("cancelled", error=STOPPED)
    if request["input"] == "across":
        wait_for(request["deadlineUnixMs"])
    emit("log", message="cleanup", level="info", fields={})
    if FAULT == "crossed" or (FAULT == "untimed-success" and "deadlineUnixMs" not in request):
        emit("completed", result=None)
    else:
        emit("cancelled", error={} if FAULT == "bad-error" else STOPPED)


def wait_for(due):
    while (remaining := due - time.time_ns() // 1_000_000) > 0:
        time.sleep(remaining / 1000)


def pause(request, emit):
    if request["input"] == "return":
        # The handler returns a value even though its SDK must now report expiry.
        wait_for(request["deadlineUnixMs"] + 25)
        return emit("completed", result="finished")
    if request["input"] == "expire":
        if FAULT == "relative":
            wait_for(time.time_ns() // 1_000_000 + 1500)
        elif FAULT != "early-deadline":
            wait_for(request["deadlineUnixMs"])
        return emit("deadline-exceeded", error=EXPIRED)
    if request["input"] == "pressure":
        with ThreadPoolExecutor(max_workers=1) as pool:
            reader = pool.submit(control, request)
            emit("log", message="ready" + "x" * 65536, level="info", fields={})
            reader.result()
        emit("log", message="cleanup", level="info", fields={})
        if FAULT == "pressure-crossed":
            return emit("completed", result=None)
        return emit("cancelled", error=STOPPED)
    emit("log", message="ready", level="info", fields={})
    shutdown(request, emit)


def post(request, emit):
    Path("init").touch()  # The witness setting, not scratch, owns this name.
    Path("private").touch()
    Path("link").symlink_to(WITNESS)
    if FAULT == "escape-cut":
        # The extra child has definitely changed groups before the cut.
        r, w = os.pipe()
        if not os.fork():
            os.setsid()
            os.write(w, b"!")
            signal.pause()
            os._exit(1)
        os.close(w)
        check(os.read(r, 1) == b"!")
        os.close(r)
    emit("log", level="info", message="before", fields={})
    if (WITNESS / "hold-before").exists():
        signal.pause()
    receipt = {"value": request["input"], "attemptId": request["attemptId"]}
    append("destination", receipt)
    if FAULT == "repeat-write":
        append("destination", receipt)
    if (WITNESS / "hold-after").exists():
        pid = os.fork()
        if not pid:
            signal.pause()
            os._exit(1)
        append("helper", {"pid": pid})
    emit("log", level="info", message="after", fields={})
    if (WITNESS / "hold-after").exists():
        signal.pause()
    emit("completed", result="posted")


def activity():
    check(len(sys.argv) == 1)
    request = receive()
    key = request["activityId"]
    arg = request["input"]
    due = request.get("deadlineUnixMs")
    common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=request["attemptId"])
    sequence = 0

    def emit(kind, **fields):
        nonlocal sequence
        sequence += 1
        if (kind == "completed" and due and time.time_ns() // 1_000_000 >= due
                and FAULT != "expired-success"):
            kind, fields = "deadline-exceeded", {"error": EXPIRED}
        message = dict(common, type=kind, sequence=sequence, **fields)
        if FAULT == "foreign":
            message["attemptId"] = "wla_" + "A" * 43
        elif FAULT == "gap":
            message["sequence"] += 1
        elif FAULT == "effect":
            message["type"] = "effect-request"
        elif FAULT == "extra":
            message["other"] = 1
        elif FAULT == "leak":
            message["result"] = request["fencingToken"]
        elif FAULT == "path-leak" and kind == "cancelled":
            message["error"] = STOPPED | {"details": {"files": [str(WITNESS / "init")]}}
        elif FAULT == "setting-leak" and kind == "protocol-failed":
            message["error"] = PROTOCOL_ERROR | {"details": {"WHARFIE_SETTING_WITNESS": True}}
        elif FAULT == "output-over":
            message["result"] += "x"
        elif FAULT == "log-over" and sequence == 9:
            message["message"] += "x"
        data = encode(message)
        if FAULT == "late-control" and kind == "protocol-failed":
            sys.stdout.buffer.write(len(data).to_bytes(4, "big"))
            sys.stdout.buffer.flush()
            wait_for(due + 25)
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
            return
        if FAULT == "path-leak":
            data = data.replace(b"/", b"\\u002f")
        if FAULT == "setting-leak":
            data = data.replace(b"WHARFIE_", b"\\u0057HARFIE_")
        if FAULT == "second-leak" and kind == "protocol-failed":
            token = fields["error"]["details"]["rejected"].encode()
            # Escaping just a leading digit leaves it at the end of the
            # escape, immediately followed by the rest of the literal token.
            data = data.replace(token, b"".join(b"\\u%04x" % byte for byte in token))
        if FAULT.startswith("pad-") and kind == "log":
            terminal = encode(dict(common, type="completed", sequence=10, result=""))
            delta = {"pad-minus": -1, "pad-exact": 0, "pad-over": 1}[FAULT]
            data = data.ljust(LIMIT if sequence < 9 else LIMIT - len(terminal) + delta)
        if FAULT == "precision":
            data = data.replace(b"0.1", format(0.1, ".17g").encode())
        elif FAULT == "duplicate-key":
            data = b'{"sequence":1,' + data[1:]
        elif FAULT == "short-body":
            sys.stdout.buffer.write(len(data).to_bytes(4, "big") + data[:-1])
            return
        elif FAULT == "noise":
            sys.stdout.buffer.write(b"oops")
        elif FAULT == "missing":
            return
        send(data)
        if FAULT == "two-terminals":
            send(data)
        if FAULT == "trailing":
            sys.stdout.buffer.write(b"!")

    if pending() and FAULT != "early-entry":
        if FAULT == "expiry-wins":
            control(request)
            return emit("deadline-exceeded", error=EXPIRED)
        return shutdown(request, emit, early=True)
    if due and time.time_ns() // 1_000_000 >= due:
        return emit("deadline-exceeded", error=EXPIRED)
    if key not in "capture verify burst canonical echo fail note pause write".split():
        check(FAULT != "absent-refusal")
        return emit("protocol-failed", error=PROTOCOL_ERROR)
    entry = dict(activityId=key, attemptId=request["attemptId"])
    if FAULT == "late-entry":
        wait_for(due + 250)
    if FAULT == "truncate" and key == "write":
        (WITNESS / "entries").write_bytes(b"")
    if FAULT not in ("delayed-entry", "delayed-pressure"):
        append("entries", entry)
    if FAULT == "ready-write":
        append("destination", {"value": "early"})
    if FAULT == "eof-cancel" and select.select([0], [], [], 0)[0]:
        return emit("cancelled", error=STOPPED)
    if FAULT == "future-expired" and due:
        return emit("deadline-exceeded", error=EXPIRED)
    if FAULT in ("double-entry", "double-cut"):
        append("entries", entry)
    if FAULT == "fifo":
        (WITNESS / "entries").unlink()
        os.mkfifo(WITNESS / "entries")
    if key == "pause":
        return pause(request, emit)
    if key == "write":
        return post(request, emit)
    if key == "fail":
        details = {} if FAULT == "lossy" else {"at": 2}
        return emit("failed", error=dict(code="bad-input", name="InputError",
                                         message="bad input", details=details))
    if key in ("capture", "verify"):
        data = Path(arg["path"]).read_bytes()
        current = dict(path=arg["path"], bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        arg = current if key == "capture" else dict(original=arg, current=current, stable=arg == current)
    elif key == "canonical":
        arg = canonical_text(arg)
    elif key == "note":
        fields = {} if FAULT == "empty-log" else arg
        emit("log", message="approved", level="info", fields=fields)
    elif key == "burst":
        for size in arg["logs"]:
            emit("log", level="info", message="x" * size, fields={})
        if FAULT in ("too-many-logs", "too-many-frames"):
            emit("log", level="info", message="", fields={})
            if FAULT == "too-many-logs":
                return
        arg = "x" * arg["tail"]
    if FAULT == "orphan" and not os.fork():
        os.close(1)
        signal.pause()
        os._exit(1)
    emit("completed", result=arg)


def main():
    bootstrap()
    if MODE is None:
        compiler(sys.argv[1])
    elif MODE == "cli":
        return cli(sys.argv[1:])
    elif MODE == "mapper":
        mapper(sys.argv[1:])
    else:
        activity()
    if FAULT == "crash":
        os.kill(os.getpid(), signal.SIGKILL)
    if FAULT == "wrong-exit":
        return 1
    return 9 if FAULT == "nonzero" else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Refusal, ValueError, InvalidOperation, RecursionError):
        sys.exit(2 if MODE == "mapper" or FAULT in ("panic-exit", "panic-compiler") else 64)
