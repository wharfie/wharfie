"""SDK checks that the locked kit leaves out: checks.py DIRECTORY, as build.sh filled it."""

import fcntl
import json
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import tempfile
import termios
from threading import Timer
import time


PROGRAMS = Path(sys.argv[1]).resolve()
CONTRACT = Path(__file__).resolve().parents[3] / "conformance/v1"
LIMIT = 1 << 20
PAGE = 4096
PROTOCOL = {"protocol": "wharfie.activity", "protocolVersion": 1}
PREFIXES = {"revisionId": "wrv1_", "runId": "wfr_", "invocationId": "wfi_", "attemptId": "wla_"}
IDS = {key: prefix + "a" * 43 for key, prefix in PREFIXES.items()}
# glibc's clock, except that the date is always the last second of 1969.
OLD_CLOCK = """
#define _GNU_SOURCE
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
int clock_gettime(clockid_t clock, struct timespec *now) {
    long status = syscall(SYS_clock_gettime, clock, now);
    if (clock == CLOCK_REALTIME) now->tv_sec = -1;
    return status;
}
"""
failed = False


def expect(name, actual, wanted):
    global failed
    if actual == wanted:
        print("pass", name)
    else:
        failed = True
        print("FAIL", name, f"{actual!r:.400}")


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def frame(body):
    return struct.pack(">I", len(body)) + body


def start(activity, value, **fields):
    return encode(PROTOCOL | IDS | {
        "type": "start", "activityId": activity, "fencingToken": "fence", "input": value,
        "caller": {"metadata": {}},
    } | fields)


def record(sequence, kind, **fields):
    return PROTOCOL | {
        "type": kind, "attemptId": IDS["attemptId"], "sequence": sequence,
    } | fields


CANCEL = encode(PROTOCOL | {
    "type": "cancel", "attemptId": IDS["attemptId"],
    "reason": {"code": "stop", "name": "Stop", "message": "stop", "details": {}},
})


def records(output):
    found = []
    while output:
        size = int.from_bytes(output[:4], "big")
        body, output = output[4:4 + size], output[4 + size:]
        try:
            found.append(json.loads(body))
        except ValueError:
            return [*found, {"type": "garbage"}]
    return found


def asleep_behind_a_page(job):
    """Whether the program sleeps while stdout holds one unread page, which is all it has room for.
    None of these programs sleeps then for any other reason."""
    unread = int.from_bytes(fcntl.ioctl(job.stdout, termios.FIONREAD, bytes(4)), sys.byteorder)
    state = Path(f"/proc/{job.pid}/stat").read_text().rpartition(") ")[2][0]
    return unread == PAGE and state == "S"


def attempt(program, sent, later=b"", at=0, args=(), blocked=False, **settings):
    """Return the exit status and every record. Stdin stays open through the exit. `later` goes out
    in one write once the first record arrives, but not before the time `at`. With `blocked`, stdout
    has room for one page, the program must fill it, and nothing is read until `later` is out."""
    with tempfile.TemporaryDirectory() as witness:
        env = {"WHARFIE_NATIVE_MODE": "activity", "WHARFIE_SETTING_WITNESS": witness} | settings
        with subprocess.Popen([PROGRAMS / program, *args], env=env, bufsize=0, cwd=witness,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              start_new_session=True) as job:
            watchdog = Timer(10, os.killpg, (job.pid, signal.SIGKILL))
            watchdog.start()
            # Room for any `later`, so the program finds all of it at once.
            fcntl.fcntl(job.stdin, fcntl.F_SETPIPE_SZ, LIMIT)
            output = b""
            if blocked:
                fcntl.fcntl(job.stdout, fcntl.F_SETPIPE_SZ, PAGE)
            try:
                job.stdin.write(sent)
                if blocked:
                    while job.poll() is None and not asleep_behind_a_page(job):
                        time.sleep(0.01)
                elif later:
                    output = job.stdout.read(4)
                if blocked or later:
                    time.sleep(max(0, at - time.time()))
                    job.stdin.write(later)
            except BrokenPipeError:
                pass  # It refused without reading.
            output += job.stdout.read()
            status = job.wait()
            watchdog.cancel()
    return status, records(output)


def said(answer):
    """Shorten each record to its log message or its type."""
    status, found = answer
    return status, [one.get("message", one["type"]) for one in found]


def milliseconds(seconds):
    return int(seconds * 1000)


def interruptions():
    def late(**control):
        due = time.time() + 1
        request = frame(start("late", None, deadlineUnixMs=milliseconds(due)))
        return said(attempt("misuse", request, at=due + 0.3, **control))

    expect("log-after-expiry", late(), (0, ["ready", "deadline-exceeded"]))
    # The host accepted this cancel in time, but it arrives after the SDK has seen the deadline.
    expect("cancel-after-expiry", late(later=frame(CANCEL)), (0, ["ready", "cleanup", "cancelled"]))
    # One write, so the SDK has the partial cancel before the activity returns.
    expect("partial-cancel-at-result",
           said(attempt("handler", frame(start("echo", 0)) + frame(CANCEL)[:-1])),
           (0, ["protocol-failed"]))
    # The cancel fills exactly one SDK read. Given any grace, `across` would wait for the deadline.
    due = time.time() + 2
    request = frame(start("pause", "across", deadlineUnixMs=milliseconds(due)))
    answer = said(attempt("handler", request, frame(CANCEL.ljust(65536 - 4)) + frame(CANCEL)))
    expect("cancel-then-extra", (*answer, time.time() < due),
           (0, ["ready", "protocol-failed"], True))


def blocked():
    def texts(*values, later=b"", **fields):
        at = fields["deadlineUnixMs"] / 1000 + 0.1 if fields else 0
        request = frame(start("texts", values, **fields))
        return attempt("misuse", request, later, at, blocked=True)

    def order(answer):
        status, found = answer
        return status, [(one["type"], one.get("sequence")) for one in found]

    def soon():
        return milliseconds(time.time() + 2)

    # This log's frame is exactly one page, so stdout takes no byte of the next frame.
    page = "x" * (PAGE - len(frame(encode(record(1, "log", level="info", message="", fields={})))))
    expect("blocked-result-cancel", order(texts(page, "result", later=frame(CANCEL))),
           (0, [("log", 1), ("cancelled", 2)]))
    expect("blocked-result-deadline", order(texts(page, "result", deadlineUnixMs=soon())),
           (0, [("log", 1), ("deadline-exceeded", 2)]))
    expect("blocked-log-deadline", order(texts(page, "late", "result", deadlineUnixMs=soon())),
           (0, [("log", 1), ("deadline-exceeded", 2)]))
    # A page of this result is out before the cancel, so the rest must follow.
    expect("started-result", texts("x" * 3 * PAGE, later=frame(CANCEL)),
           (0, [record(1, "completed", result="x" * 3 * PAGE)]))


def process():
    echo = frame(start("echo", 0))
    expect("arguments", attempt("handler", echo, args=["x"]), (64, []))
    # Were the date today's, this deadline would be long past.
    with tempfile.TemporaryDirectory() as directory:
        clock = directory + "/clock.so"
        subprocess.run(["cc", "-shared", "-fPIC", "-x", "c", "-", "-o", clock],
                       input=OLD_CLOCK.encode(), check=True)
        expect("clock-before-1970",
               said(attempt("handler", frame(start("echo", 0, deadlineUnixMs=1)),
                            LD_PRELOAD=clock)), (0, ["completed"]))
    # Neither a child nor a stray print can take the cancel or write into a frame.
    expect("stray", said(attempt("misuse", frame(start("stray", None)), frame(CANCEL))),
           (0, ["ready", "child 0", "cancelled"]))


def limits():
    def burst(logs, tail=0):
        status, found = attempt("handler", frame(start("burst", {"logs": logs, "tail": tail})))
        return status, [one["type"] for one in found]

    log = LIMIT - len(encode(record(1, "log", level="info", message="", fields={})))
    result = LIMIT - len(encode(record(1, "completed", result="")))
    expect("log-count", burst([0] * 257), (0, ["log"] * 256 + ["protocol-failed"]))
    expect("log-total", burst([log] * 8 + [0]), (0, ["log"] * 8 + ["protocol-failed"]))
    expect("log-over", burst([log + 1]), (0, ["protocol-failed"]))
    expect("result-over", burst([], result + 1), (0, ["protocol-failed"]))


def compile_probe(mode, changes):
    done = subprocess.run([PROGRAMS / "compiler", mode], input=changes, env={}, timeout=10,
                          stdout=subprocess.PIPE)
    return done.returncode, len(done.stdout)


def documents():
    descriptor = json.loads((CONTRACT / "descriptor.json").read_bytes())
    for key in ("engine", "inputs", "payloads"):
        del descriptor[key]
    local = json.loads((CONTRACT / "sdk/application.json").read_bytes())
    for mode, document in (("m1", descriptor), ("local", local)):
        workflows = document["contract"]["workflows"]
        step = next(iter(workflows.values()))["steps"][0]
        for name, size, wanted in (("limit", LIMIT, (0, LIMIT)), ("over", LIMIT + 1, (64, 0))):
            literal = step["input"] = {"kind": "literal", "value": ""}
            literal["value"] = "x" * (size - len(encode(document)))
            expect(f"{mode}-{name}", compile_probe(mode, encode({"workflows": workflows})), wanted)
    expect("input-limit", compile_probe("m1", b"{}".ljust(LIMIT))[0], 0)
    expect("input-over", compile_probe("m1", b"{}".ljust(LIMIT) + b"x"), (64, 0))
    expect("input-far-over", compile_probe("m1", b"{}".ljust(LIMIT + 2)), (64, 0))


def mapper():
    def reply(*args):
        done = subprocess.run([PROGRAMS / "misuse", *args], env={"WHARFIE_NATIVE_MODE": "mapper"},
                              stdout=subprocess.PIPE, timeout=10)
        return done.returncode, records(done.stdout)

    def sent(value):
        return 0, [{"input": value, "processVersion": 1}]

    levels = None
    for _ in range(64):
        levels = [levels]
    size = LIMIT - len(encode(sent("")[1][0]))
    refused = (2, [])
    for name, args, wanted in (
        ("integer-limit", ("number", "9007199254740991"), sent(9007199254740991)),
        ("integer-over", ("number", "9007199254740992"), refused),
        ("levels-limit", ("levels", "64"), sent(levels)),
        ("levels-over", ("levels", "65"), refused),
        ("bytes-limit", ("bytes", str(size)), sent("x" * size)),
        ("bytes-over", ("bytes", str(size + 1)), refused),
        ("not-a-number", ("number", "one"), refused),
        ("space-before", ("number", " 1"), refused),
        ("space-after", ("number", "1 "), refused),
        ("integer-spelling", ("delay", "1.0"), sent(1)),
        ("fraction", ("delay", "1.5"), refused),
        ("none", ("none",), refused),
        # Neither a crash nor an unhandled failure may look like a refusal.
        ("trap", (), (101, [])),
        ("failure", ("fail",), (1, [])),
    ):
        expect(f"mapper-{name}", reply(*args), wanted)


def strictness():
    for key, good in IDS.items():
        for name, bad in (("prefix", "x" + good[1:]), ("short", good[:-1]), ("long", good + "a"),
                          ("alphabet", good[:-1] + "+")):
            expect(f"{key}-{name}", attempt("handler", frame(start("echo", 0, **{key: bad}))),
                   (64, []))

    def raw(text):
        return frame(start("echo", None).replace(b'"input":null', b'"input":' + text))

    # The SDK leaves the JSON grammar and UTF-8 to std.json. First show that this reaches it.
    expect("accept", attempt("handler", raw('[1.5e1,"é\\ud83d\\ude00",{"a":[]}]'.encode())),
           (0, [record(1, "completed", result=[15, "é😀", {"a": []}])]))
    for text in (b"01", b"1.", b".5", b"+1", b"1e", b"0x1", b"nul", b"[1,]", b'{"a":1,}', b"\f1",
                 b"'a'", b'"\x01"', b'"\n"', b'"\\x41"', b'"\\u12g4"', b'"\xc0\x80"',
                 b'"\xed\xa0\x80"', b'"\xf4\x90\x80\x80"'):
        expect(f"refuse-{text!r}", attempt("handler", raw(text)), (64, []))
    # ECMAScript escapes none of these.
    expect("unescaped", attempt("handler", frame(start("canonical", "\x7f/\u2029"))),
           (0, [record(1, "completed", result='"\x7f/\u2029"')]))


def guide():
    key = ["greeter", IDS["revisionId"], IDS["runId"], IDS["invocationId"]]
    expect("guide", attempt("greeter", frame(start("greet", {"name": "Ada"}))), (0, [
        record(1, "log", level="info", message="greeting", fields={}),
        record(2, "completed", result={"greeting": "Hello, Ada", "key": key}),
    ]))


if __name__ == "__main__":
    interruptions()
    blocked()
    process()
    limits()
    documents()
    mapper()
    strictness()
    guide()
    # A crash exits 1.
    sys.exit(2 if failed else 0)
