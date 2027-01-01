#!/usr/bin/python3 -ISB
"""Standalone example. No imports from the judge, fixtures, SDKs or engines."""

from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import sys
import time


# Self-test replaces this constant in a private, independently hashed copy.
FAULT = ""
MODE = os.environ.get("WHARFIE_NATIVE_MODE")
WITNESS = Path(os.environ.get("WHARFIE_SETTING_WITNESS", "."))
LIMIT = 1048576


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
if (MODE == "activity" and FAULT != "no-init") or FAULT == "early-init":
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
    check(len(argv) == 1 and argv[0].startswith("/") and len(argv[0].encode()) <= 4096)
    if FAULT == "stat":
        check(Path(argv[0]).exists())
    if FAULT == "mapper-write":
        Path("trace").touch()
    reply = encode({"processVersion": 1, "input": {"path": argv[0]}})
    send(reply)
    if FAULT == "double-map":
        send(reply)


def number(text):
    real = float(text)
    check(math.isfinite(real))
    check(real != 0 or not text.startswith("-"))
    check(FAULT == "round" or Decimal(str(real)) == Decimal(text))
    if real.is_integer():
        check(abs(real) < 2 ** 53)
        return int(real)
    return real


def unique(pairs):
    obj = {}
    for key, value in pairs:
        check(FAULT == "duplicates" or key not in obj)
        obj[key] = value
    return obj


def nesting(value):
    if isinstance(value, dict):
        value = list(value.values())
    if not isinstance(value, list):
        return 0
    return 1 + max(map(nesting, value), default=0)


def parse(data):
    text = data.decode("utf-8", "replace" if FAULT == "utf8" else "strict")
    value = json.loads(text, parse_float=number, parse_int=number,
                       object_pairs_hook=unique, parse_constant=number)
    check(isinstance(value, dict) and nesting(value) <= 128)
    encode(value)  # disallow unpaired escaped surrogates, including in keys
    return value


def compiler(profile):
    overlay = parse(sys.stdin.buffer.read(LIMIT + 1))
    if FAULT == "drop-workloads":
        overlay.pop("workloads", None)
    check(not overlay or overlay == {"appId": "renamed"})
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
    if FAULT == "capability":
        app["capabilities"].pop()
    if FAULT == "plan":
        wait["delayMs"] += 1
    projection["contract"] = common | app | overlay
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
    return encode(value).decode()


def read_frame():
    header = sys.stdin.buffer.read(4)
    check(len(header) == 4)
    n = int.from_bytes(header, "big")
    check(0 < n <= LIMIT)
    body = sys.stdin.buffer.read(n)
    check(len(body) == n)
    message = parse(body)
    check(message.get("protocol") == "wharfie.activity"
          and type(message.get("protocolVersion")) is int and message["protocolVersion"] == 1)
    return message


def receive():
    request = read_frame()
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
    check(request["activityId"] in "capture verify burst canonical echo fail note pause write".split())
    due = request.get("deadlineUnixMs", 1)
    check(type(due) is int and 1 <= due < 2 ** 53)
    return request


def pause(request, emit):
    if request["input"] == "expire":
        if FAULT != "early-deadline":
            while time.time_ns() // 1_000_000 < request["deadlineUnixMs"]:
                time.sleep(0.001)
        emit("deadline-exceeded", error=dict(name="Deadline", code="expired",
                                             message="expired", details={}))
        return
    padding = "x" * 65536 if request["input"] == "pressure" else ""
    emit("log", message="ready" + padding, level="info", fields={})
    cancel = read_frame()
    if FAULT == "rewrite":
        os.pwrite(1, b"!", 0)
    check(set(cancel) == set("protocol protocolVersion type attemptId reason".split()))
    check(cancel["type"] == "cancel" and request["attemptId"] == cancel["attemptId"])
    error = cancel["reason"]
    check(isinstance(error, dict) and set(error) == {"code", "name", "message", "details"})
    check(isinstance(error["code"], str) and len(error["code"]) <= 63
          and re.fullmatch(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*", error["code"])
          and isinstance(error["name"], str) and 0 < len(error["name"].encode()) <= 512
          and isinstance(error["message"], str) and isinstance(error["details"], dict))
    emit("log", message="cleanup", level="info", fields={})
    if FAULT == "crossed":
        emit("completed", result=None)
    else:
        emit("cancelled", error=error)


def post(request, emit):
    Path("private").touch()
    Path("link").symlink_to(WITNESS)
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
    entry = dict(activityId=key, attemptId=request["attemptId"])
    append("entries", entry)
    if FAULT == "double-entry":
        append("entries", entry)
    common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=request["attemptId"])
    sequence = 0

    def emit(kind, **fields):
        nonlocal sequence
        sequence += 1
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
        elif FAULT == "output-over":
            message["result"] += "x"
        elif FAULT == "log-over" and sequence == 9:
            message["message"] += "x"
        data = encode(message)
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
    return 9 if FAULT == "nonzero" else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Refusal, ValueError, InvalidOperation, RecursionError):
        sys.exit(2)
