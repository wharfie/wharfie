"""External fixture, run by the guard with only the attempt's three streams."""

import os

# Deliberately observable module initialization, even without a byte of input.
fd = os.open("../init", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.write(fd, f"{os.getpid()}\n".encode())
os.fsync(fd)
os.close(fd)

import fcntl
import json
from pathlib import Path
import select
import signal
import stat
import struct
import sys
import termios
import time


def mark(name, data=b"1"):
    with (root / name).open("xb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def barrier(name):
    end = time.monotonic() + 20
    while not (root / name).exists():
        if time.monotonic() >= end:
            raise TimeoutError(name)
        time.sleep(.005)


def read(size):
    data = bytearray()
    while len(data) < size:
        piece = os.read(0, min(3071, size - len(data)))
        if not piece:
            break
        data.extend(piece)
    return data


def send(kind, seq, **fields):
    obj = dict(protocol="wharfie.activity", protocolVersion=1, type=kind,
               attemptId="attempt-1", sequence=seq, **fields)
    data = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode()
    header = len(data).to_bytes(4, "big")
    for part in [header[:1], header[1:3], header[3:], data[:5], data[5:]]:
        view = memoryview(part)
        while view:
            view = view[os.write(1, view):]
        time.sleep(.003)
    if queued_reply or case in ("late-file", "sample-gap", "cancel-epipe", "late-guard", "late-owner-empty", "owner-zombie"):
        mark(f"sent-{seq}", header + data)


def still_open():
    # Both EOF and an extra host byte make the read end readable.
    assert not select.select([0], [], [], .02)[0]


def unread():
    queued, = struct.unpack("i", fcntl.ioctl(0, termios.FIONREAD, bytes(4)))
    return queued


def queued_bytes():
    queued = unread()
    assert queued == fcntl.fcntl(0, fcntl.F_GETPIPE_SZ) == 4096
    return str(queued).encode()


def start_helper():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if not os.fork():
        mark("helper", f"{os.getpid()} {os.getpgrp()}".encode())
        time.sleep(60)
        mark("escaped")
        os._exit(1)
    barrier("helper")


root = Path("..")
case = (root / "case").read_text()
queued_reply = (root / "hold-log").exists()
assert sys.flags.isolated and sys.flags.no_site
assert Path.cwd().name == "scratch" and stat.S_IMODE(Path.cwd().stat().st_mode) == 0o700
assert os.umask(0o077) == 0o077
assert "OPERATOR_CANARY" not in os.environ
assert Path("/proc/self/environ").read_bytes() == b"WHARFIE_NATIVE_MODE=activity\0"
assert {p.name for p in Path("/proc/self/fd").iterdir() if p.exists()} == {"0", "1", "2"}
assert os.readlink("/proc/self/fd/2") == "/dev/null"
assert stat.S_ISFIFO(os.fstat(0).st_mode)
assert (stat.S_ISREG if (root / "file").exists() else stat.S_ISFIFO)(os.fstat(1).st_mode)
assert os.getpgrp() == os.getpid() and os.getsid(0) == os.getppid()
assert signal.getsignal(signal.SIGCHLD) == signal.SIG_DFL
assert (root / "synced").exists()
mark("isolated")

if case in ("released", "expired-write"):
    barrier("proceed")
    assert not read(1)
    mark("received", b"")
    sys.exit(0)

prefix = read(1) + read(3) + read(12)
length = int.from_bytes(prefix[:4], "big")
assert len(prefix) == 16 and 131072 < length <= 1048576
mark("prefix")
if case == "start-epipe":
    # Leave part of the first page unread. Closing the last reader must
    # fail a real continuation write while the group remains alive.
    barrier("pressure")
    mark("received", prefix)
    mark("discarded", str(unread()).encode())
    os.close(0)
    start_helper()
    time.sleep(60)
    sys.exit(1)
if case in ("partial", "partial-live"):
    barrier("read-rest")
if case in ("full-cancel", "no-drain"):
    # Leave the last whole page queued. S acknowledges write, not consumption.
    stream = prefix + read(length - 12 - 4096)
    barrier("ack")
    mark("full", queued_bytes())
    if case == "no-drain":
        mark("received", stream)
        barrier("check-full")
        mark("still-full", queued_bytes())
    barrier("drain")
    stream += read(4096)
else:
    stream = prefix + read(length - 12)
if case in ("partial", "partial-live", "unacknowledged"):
    # The guard must close the writer, never repair or re-send an ambiguous frame.
    stream += read(1048577 - len(stream))
mark("received", stream)
if case in ("partial", "partial-live"):
    assert len(stream) < length + 4
    sys.exit(0)
assert len(stream) == length + 4
start = json.loads(stream[4:])
assert start["input"] == "a" * 131072 and start["type"] == "start"
assert start["attemptId"] == "attempt-1"
due = start["deadlineUnixMs"]
assert due == int((root / "synced").read_text())
if case not in ("unacknowledged", "full-cancel"):
    still_open()
mark("entry", str(due).encode())

if case in ("stuck", "watchdog", "leftover", "unknown", "unknown-group", "ignore", "cap", "reap-cap",
            "guard-death", "owner-cap", "owner-cap-gap", "owner-cap-sweep", "adopt-gap",
            "pending-helper", "pending-owner", "ignored-chld", "cancel-epipe"):
    if case == "cancel-epipe":
        os.close(0)
    start_helper()
    if case not in ("leftover", "unknown", "unknown-group", "ignored-chld", "cancel-epipe", "reap-cap",
                    "pending-helper", "pending-owner"):
        time.sleep(60)
        sys.exit(1)

# A regular-file handler can finish before the guard reads any notification.
if case not in ("queued-s", "queued-eof", "guard-first", "late-file"):
    barrier("proceed")
if case == "oversize":
    os.write(1, (1048577).to_bytes(4, "big"))
    time.sleep(60)
    sys.exit(1)
if case == "truncated":
    os.write(1, b"\0\0\0\x08{")
    sys.exit(0)

if case in ("late-log", "cleanup-log"):
    barrier("reply")
    now = time.time_ns() // 1_000_000
    assert now >= due
    mark("log-at", str(now).encode())
send("log", 1, level="info", message="x" * 65536 + "✓", fields={})
if case == "cancel-epipe":
    # A matching terminal with no physical host cancellation frame must
    # not establish cancellation, even with a persisted request.
    barrier("authorized")
    send("cancelled", 2, error=dict(code="stop", name="Cancel", message="stop", details={}))
    time.sleep(60)
    sys.exit(1)
if case in ("finish", "between", "late-log", "altered"):
    barrier("finish")
if case == "publication":
    # The guard has polled a staged, unauthorized request. Observe the
    # physical pipe before allowing the driver to retry publication.
    barrier("check-stdin")
    still_open()
    mark("quiet", str(time.monotonic_ns() // 1_000_000).encode())
if case in ("cancel", "crossed", "full-cancel", "after-cancel", "publication", "eintr", "cleanup-log", "late-grace",
            "cancel-gap"):
    header = read(4)
    size = int.from_bytes(header, "big")
    assert 0 < size <= 4096
    cancel = read(size)
    mark("delivered", header + cancel)
    assert json.loads(cancel) == {
        "protocol": "wharfie.activity", "protocolVersion": 1, "type": "cancel",
        "attemptId": "attempt-1",
        "reason": {"code": "stop", "name": "Cancel", "message": "stop", "details": {}},
    }
    mark("delivered-at", str(time.time_ns() // 1_000_000).encode())
    if case == "cancel-gap":
        assert not select.select([0], [], [], 60)[0]
        sys.exit(1)
    if case == "publication":
        assert (root / "authorized").exists()
        barrier("replayed")
    if case != "crossed":
        # A cancellation accepted before expiry still owns grace across it.
        while case == "cancel" and time.time_ns() // 1_000_000 <= due:
            time.sleep(.005)
        if case == "after-cancel":
            barrier("finish")
        still_open()
        send("cancelled", 2, error=json.loads(cancel)["reason"])
    else:
        still_open()
        send("completed", 2, result=2)
elif case in ("deadline", "sample-gap"):
    barrier("reply")
    still_open()
    assert time.time_ns() // 1_000_000 >= due
    send("deadline-exceeded", 2, error=dict(code="expired", name="Deadline",
                                          message="expired", details={}))
else:
    if queued_reply or case == "late":
        barrier("reply")
    if case == "late":
        assert time.time_ns() // 1_000_000 >= due
    if case != "unacknowledged":
        still_open()
    send("completed", 2, result=2)
    if case == "late-pipe":
        assert os.write(1, b"\0\xfftail") == 6
if case in ("unknown-group", "full-cancel", "eintr", "publication"):
    barrier("terminal")
    still_open()
if case in ("late-zero", "late-grace"):
    barrier("exit-zero")
if case in ("late-zero", "late-grace", "sample-gap"):
    mark("exiting", str(time.monotonic_ns() // 1_000_000).encode())
    sys.exit(0)
if case == "after-cancel":
    # Remain alive to measure the original grace, checking for duplicates.
    assert not select.select([0], [], [], 60)[0]
if case == "trailing":
    os.write(1, b"!")
if case in ("crossed", "late", "trailing", "terminal-hang", "terminal-gap"):
    time.sleep(60)
if case == "nonzero":
    sys.exit(17)
