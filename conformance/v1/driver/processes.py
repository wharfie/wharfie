"""Linux process evidence, independent of engine replies and wall-clock control.

Observe only our own test children. Stop at exec before userspace starts, so
even a fast mapper or an unsuccessful rehearsal is observable. On wire
trials compare only the measured test witness's successful stdout writes
to a precomputed stream. One wait loop also drains pipes
and the private socket: never wait on a child while its guard is stopped.
"""
from contextlib import suppress
import ctypes
from dataclasses import dataclass
import errno
import fcntl
import hashlib
import os
from pathlib import Path
import signal
import socket
import stat
import struct
import subprocess
import termios
import time

from contract import (MIB, VERIFICATION, WATCHDOG, Violation, canonical, decoded, integer,
                      packed, require, same, sha)

libc = ctypes.CDLL(None, use_errno=True)
TRACEME, CONT, SETOPTIONS, GETEVENTMSG, GETSIGINFO = 0, 7, 0x4200, 0x4201, 0x4202
TRACE_FORK_VFORK_CLONE_EXEC = 2 | 4 | 8 | 16
TRACEEXIT, EVENT_EXIT = 64, 6
TRACESECCOMP, EVENT_SECCOMP = 0x80, 7
SYSCALL, GET_SYSCALL_INFO, TRACESYSGOOD = 24, 0x420e, 1
EXITKILL = 1 << 20
# read, pread64, readv, recvfrom, recvmsg, preadv, recvmmsg, preadv2. These
# only return bytes to their caller. Linux x86-64, like every number here.
RECEIVE = frozenset((0, 17, 19, 45, 47, 295, 299, 327))
CONTROL = "WHARFIE_TEST_CONTROL_FD"
MODE = "WHARFIE_NATIVE_MODE"
SETTING = "WHARFIE_SETTING_WITNESS"


def wall():
    return time.time_ns() // 1_000_000


def int32(value):
    """An int argument, from the 64-bit register that carries it.

    A caller may leave anything in the upper half. The kernel ignores it, so
    an audit must too. Pointers, sizes and offsets use the whole register.
    """
    return ctypes.c_int(value).value


def until():
    return time.monotonic() + WATCHDOG


def traced_child():
    if libc.ptrace(TRACEME, 0, 0, 0) != 0:
        os._exit(125)


class ClosedDescriptor(FileNotFoundError):
    """A stopped call names a descriptor that its task has not opened."""


def opened(path, look=os.readlink):
    """Look through a stopped task's descriptor link in /proc."""
    try:
        return look(path)
    except FileNotFoundError:
        raise ClosedDescriptor(errno.ENOENT, "descriptor is not open") from None


def left_stop(pid):
    """Has a task left a stop that we never resumed? Only dying does that.

    It may be on its way out or already wait at its exit event. The observer
    still needs the kernel's own reports of the death.
    """
    info = (ctypes.c_int * 32)()  # siginfo_t: signal, errno, code, ...
    if libc.ptrace(GETSIGINFO, pid, 0, ctypes.byref(info)) != 0:
        return ctypes.get_errno() == errno.ESRCH
    return info[2] == EVENT_EXIT << 8 | signal.SIGTRAP


def refused(result):
    # A sibling could still open that number before the call runs. Only the
    # kernel's refusal shows that the call had nothing to act on.
    require(result < 0, "closed-descriptor")


class Filter(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("instructions", ctypes.c_void_p)]


class EntryAudit:
    """Request kernel entry events for every relevant syscall in this tree.

    The filter is inherited at fork, including Go runtime threads. It has
    only TRACE and ALLOW actions. In particular, no substitution of results.
    Avoid stopping unrelated threads twice on every syscall during group
    shutdown. The measured stdout writer still has separate entry/exit stops.
    """

    def __init__(self, numbers, check):
        def checked(pid, number, args):
            try:
                return check(pid, number, args)
            except ClosedDescriptor:
                if left_stop(pid):
                    raise  # a dying task's empty table says nothing about its call
                return refused

        self.check = checked
        self.numbers = frozenset(numbers)
        # Linux x86_64 seccomp_data.nr, classic BPF sock_filter instructions.
        ops = [(0x20, 0, 0, 0)]  # LD W ABS
        for n in sorted(self.numbers):
            ops.extend([(0x15, 0, 1, n), (0x06, 0, 0, 0x7ff00000 | n)])  # JEQ; RET TRACE
        ops.append((0x06, 0, 0, 0x7fff0000))  # RET ALLOW
        self.code = ctypes.create_string_buffer(b"".join(struct.pack("=HBBI", *op) for op in ops))
        self.program = Filter(len(ops), ctypes.addressof(self.code))

    def child(self):
        traced_child()
        # Install before the command's first instruction. No elevated
        # privileges, inherited controller or process-wide driver filter.
        if (libc.prctl(38, 1, 0, 0, 0) != 0 or
                libc.prctl(22, 2, ctypes.byref(self.program), 0, 0) != 0):
            os._exit(126)


def combine(results):
    # A socketpair or a file write may matter to multiple audits. Preserve
    # each return observer at the single syscall-exit stop.
    callbacks = [result for result in results if callable(result)]
    if any(result is False for result in results):
        require(not callbacks, "parked-io")
        return False
    if len(callbacks) == 1:
        return callbacks[0]  # retain the identity of a sole pending receive
    if callbacks:
        def accepted(size):
            for callback in callbacks:
                callback(size)

        return accepted


def compose(*audits):
    active = [a for a in audits if a is not None]
    if len(active) <= 1:
        return active[0] if active else None

    def check(pid, number, args):
        # Never short circuit an independent observer, even at a held cut.
        results = [a.check(pid, number, args) for a in active if number in a.numbers]
        return combine(results)

    return EntryAudit(set().union(*(a.numbers for a in active)), check)


class LostStop(Violation):
    """The kernel reported this stop but the task had left it."""


def syscall_stop(pid, audit):
    # Linux ptrace_syscall_info: u8 op, u32 arch, union at offset 24.
    info = (ctypes.c_uint64 * 12)()
    role = "audit-stop-" if audit else "writer-stop-"
    length = libc.ptrace(GET_SYSCALL_INFO, pid, ctypes.sizeof(info), ctypes.byref(info))
    if length < 0:
        error = ctypes.get_errno()
        if error == errno.ESRCH:
            raise LostStop(role + "lost")
        raise Violation(role + ("interrupted" if error == errno.EINTR else "unavailable"))
    require(length >= 24, "syscall-header-short")
    require(info[0] >> 32 == 0xc000003e, "syscall-architecture")
    op = info[0] & 255
    if op == 0 and left_stop(pid):
        raise LostStop(role + "lost")  # no call at an exit event
    if audit:
        require(op == 3 and length >= 84, "audit-entry-incomplete")
        require(info[3] == info[10] & 0xffffffff, "audit-tag")
    else:
        require(op in (1, 2), "writer-stop-kind")
        require(length >= (80 if op == 1 else 33), "writer-stop-incomplete")
    return op, info


def sample(pid, address, size):
    """Read a bounded syscall argument at a stop of our own test child."""
    with open(f"/proc/{pid}/mem", "rb", buffering=0) as memory:
        data = os.pread(memory.fileno(), size, address)
    if size and not data:
        # An unmapped address is an I/O error. Only a task whose memory is
        # already gone reads as empty.
        raise ProcessLookupError(errno.ESRCH, "task memory is gone")
    return data


def thread_group(pid):
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("Tgid:"):
            return int(line.split()[1])
    raise Violation("missing-tgid")


def open_flags(pid, number, args):
    """Flags of open, openat or openat2. The last has a 64-bit field in memory."""
    if number == 437:
        return struct.unpack("Q", sample(pid, args[2], 8))[0]
    return int32(args[1 if number == 2 else 2])


def buffers(pid, number, args):
    if number in (0, 1, 17, 18, 44, 45):  # read, write, pread, pwrite, sendto, recvfrom
        return [args[1:3]]
    if number in (46, 47):  # sendmsg, recvmsg
        header = sample(pid, args[1], 56)
        require(len(header) == 56, "channel-message")
        address, count = struct.unpack_from("QQ", header, 16)
    else:
        require(number in (19, 20, 295, 296, 327, 328), "channel-write")
        address, count = args[1:3]
    require(count <= 1024, "channel-vector")
    rows = sample(pid, address, count*16)
    require(len(rows) == count*16, "channel-vector")
    return list(struct.iter_unpack("QQ", rows))


def accepted_bytes(pid, vectors, size, maximum):
    require(0 < size <= maximum, "extra-channel-bytes")
    requested = size
    data = bytearray()
    for address, length in vectors:
        take = min(size, length)
        if take:
            data.extend(sample(pid, address, take))
            size -= take
    require(size == 0 and len(data) == requested, "channel-write")
    return data


@dataclass
class Release:
    guard: int
    begin: float  # first authorization write, excluding any staged start
    at: float = None  # entry of the send that made launch irreversible
    accepted: float = None
    received: float = None
    attempt: str = None
    digest: str = None
    app: int = None
    ready_ns: int = None
    grant_ns: int = None
    spawn_ack: float = None
    delivery: float = None
    gate: int = None
    cut: dict = None  # bytes in each possible input at the first delivery hit write

    @property
    def upper(self):
        # The guard may have consumed the token before we observe the
        # sender's return. Either stop bounds acceptance from above.
        return min(self.accepted, self.received)


def channel_buffers(pid, number, args):
    flags = int32(args[3] if number == 45 else args[2] if number == 47 else 0)
    require(not flags & socket.MSG_PEEK, "guard-peek")
    return buffers(pid, number, args)


class GuardChannel:
    """One irreversible write, matched against the prepared guard's reads."""

    def __init__(self, worker, guard, source):
        self.worker, self.guard, self.source = worker, guard, source
        self.frame = self.start_digest = self.ready_ns = None
        self.sent = None
        self.read = bytearray()
        self.release = None
        self.verified = False
        self.fed = {}

    def feed(self, name, pid, number, args):
        """Record what the guard puts in each pipe until its child's exec.

        The guard can fill the input before we see that exec, so the pipe
        cannot be recognized yet. Keep every candidate by kernel name. Then
        `Observer.adopt` takes over the input's record and `channel_write`
        extends it, so a write still in flight at the exec counts once.
        `buffers` refuses a kernel copy, whose bytes we could not record.
        """
        if self.release and self.release.app is not None:
            return
        vectors = buffers(pid, number, args)
        data = self.fed.setdefault(name, bytearray())

        def accepted(size):
            if size > 0:
                data.extend(accepted_bytes(pid, vectors, size, MIB+4-len(data)))

        return accepted

    def delivered(self):
        """Accepted length of each candidate input, by pipe name or file inode."""
        found = {name: len(data) for name, data in self.fed.items()}
        files = self.worker.observer.file_inputs.files
        found.update({key: history.length for key, history in files.items() if history is not None})
        return found

    def prepare(self, size):
        require(size == 1, "guard-release")

    def standalone(self):
        return self.worker.probe_digest is not None and not hasattr(self.worker, "epoch")

    def check_start(self, observer):
        if self.frame is not None and not self.standalone():
            attempt, self.start_digest = observer.check_start(self.worker, with_digest=True)
            return attempt
        return observer.check_start(self.worker)

    def token(self, payload, entered):
        require(payload == b"R", "guard-release")

    def clock(self, payload, entered):
        # The process cannot have sampled the clock until we resume it
        # after readiness. Bound the sample again at the grant syscall.
        stamp = int.from_bytes(payload[:8])
        require(self.ready_ns <= stamp <= entered, "grant-clock")
        self.release.ready_ns, self.release.grant_ns = self.ready_ns, stamp

    def transfer(self, audit, pid, number, args, sending):
        vectors = channel_buffers(pid, number, args)
        if not any(length for _, length in vectors):
            return
        if self.verified:
            return self.deliver(pid, vectors, sending)
        return self.grant(audit, pid, vectors, sending)

    def deliver(self, pid, vectors, sending):
        pass  # the simple pipe peer carries the actual host frame here

    def grant(self, audit, pid, vectors, sending):
        if sending:
            require(self.release is None, "duplicate-release")
            self.size = sum(length for _, length in vectors)
            self.prepare(self.size)
            self.release = audit.begin(self.worker, self.guard)
            entered = time.monotonic_ns()
            payload = accepted_bytes(pid, vectors, self.size, self.size)
            self.token(payload, entered)

        def returned(size):
            now = time.monotonic()
            if not sending and size <= 0:
                return  # no authorization, e.g. owner death before release
            require(self.release is not None, "dispatch-unobserved")
            if sending:
                require(size == self.size, "partial-release")
                self.sent = accepted_bytes(pid, vectors, size, self.size)
                require(self.sent == payload, "guard-transfer")
                self.release.accepted = now
            else:
                self.read.extend(accepted_bytes(pid, vectors, size, self.size-len(self.read)))
                if len(self.read) == self.size:
                    self.release.received = now

        return returned

    def verify(self):
        if self.verified:
            return  # e.g. clone after a kernel refused clone3
        release = self.release
        require(release and release.received and release.at and self.sent == self.read,
                "dispatch-unobserved")
        if self.frame is not None:
            start = decoded(self.frame[4:])
            require(type(start) is dict and start.get("type") == "start" and
                    start.get("attemptId") == release.attempt, "guard-start")
            if not self.standalone():
                # Even a zero-byte delivery must stage the entire committed
                # start. Never overwrite an extra field while masking the token.
                token = start.pop("fencingToken", None)
                require("fenceDigest" not in start and type(token) is str
                        and 1 <= len(token.encode()) <= 512, "guard-start")
                start["fenceDigest"] = sha(token.encode())
                require(sha(canonical(start)) == self.start_digest, "guard-start")
            release.digest = sha(self.frame)
            self.frame = None
        self.verified = True


class RustChannel(GuardChannel):
    """The canonical start is staged. Only the later clock grant releases."""

    TAIL = 1 + 32  # the full-delivery acknowledgement, then the seal

    def __init__(self, worker, guard, source, deadline):
        super().__init__(worker, guard, source)
        self.prefix = deadline + b"\x01"*3  # handshake, CLAIMED and STARTED challenges
        self.staging = {True: bytearray(deadline), False: bytearray()}
        self.complete = set()
        self.busy = set()
        self.replies = bytearray()
        self.ready_sent = self.spawn_sent = False
        self.permissions = 0
        self.header_sent = None
        self.header_ack = False
        # After the second permission of a withhold-exit trial: the guard's
        # writes, the worker's reads up to the hit, and its reads from there.
        self.answers = self.heard = None
        self.received = bytearray()
        self.withheld = False
        self.reading = set()  # tasks whose current read of the worker's end we record

    def grant(self, audit, pid, vectors, sending):
        if sending in self.complete:
            return super().grant(audit, pid, vectors, sending)
        require(sending not in self.busy, "concurrent-release")
        self.busy.add(sending)

        def staged(size):
            self.busy.remove(sending)
            if size <= 0:
                return
            data = self.staging[sending]
            n = len(self.prefix)
            data.extend(accepted_bytes(pid, vectors, size, n+4+MIB-len(data)))
            require(data[:n] == self.prefix[:len(data)], "guard-preparation")
            if len(data) < n+4:
                return
            end = n+4+integer(int.from_bytes(data[n:n+4]), "guard-frame", high=MIB)
            require(len(data) <= end, "guard-frame")
            if len(data) == end:
                self.complete.add(sending)

        return staged

    def replying(self, pid, number, args):
        if not self.release:
            if False in self.complete:
                self.ready_sent = True
            return
        if self.permissions == 2:
            return self.answer(pid, number, args)
        vectors = buffers(pid, number, args)
        ack = (sum(n for _, n in vectors) == 1 and accepted_bytes(pid, vectors, 1, 1) == b"\x01")
        if self.permissions == 0:
            # A clone entry can fail. The fork event binds this grant to
            # an actual child even if its exec stop is still pending.
            require(ack and not self.spawn_sent and self.verified and any(
                r is self.release for r in self.worker.observer.release_info.values()), "guard-spawn-ack")
            self.spawn_sent = True
        else:
            self.header_sent = self.header_sent is None and ack

    def answer(self, pid, number, args):
        """Follow the guard to the end of the channel, even past its owner's death."""
        if self.answers is None:
            return
        vectors = buffers(pid, number, args)

        def accepted(size):
            if size > 0:
                self.answers.extend(accepted_bytes(pid, vectors, size, self.TAIL-len(self.answers)))

        return accepted

    def hear(self, pid, number, args):
        if self.heard is None:
            return
        # Past the hit a peek tells the worker as much as a read does.
        vectors = (buffers if self.withheld else channel_buffers)(pid, number, args)
        return lambda size: self.overheard(pid, vectors, size)

    def overheard(self, pid, vectors, size):
        # Decide at the return. Another thread may have been waiting since
        # before the hit, or even since before the second permission.
        if size > 0 and self.heard is not None:
            data = self.received if self.withheld else self.heard
            data.extend(accepted_bytes(pid, vectors, size, self.TAIL))

    def confirmation(self, receipt):
        """What this worker could know of its guard's exit, from accepted syscalls.

        `receipt` is what it read from the guard's separate exit file.
        """
        from private_facts import Confirmation
        # The worker had read exactly this acknowledgement at the hit. Any
        # later byte on the ordered stream was still to come.
        require(self.withheld and self.answers[:1] == b"\x01", "guard-delivery")
        # The kernel can fill a buffer that another thread already sees
        # before we do. A dead task's read is no longer expected to return.
        require(self.reading.isdisjoint(self.worker.observer.io_stops), "unobserved-confirmation")
        times = self.worker.observer.exit_times
        return Confirmation(sent=bytes(self.answers[1:]), received=bytes(self.received) + receipt,
                            live=times.get(self.worker.proc.pid, float("inf")) > times[self.guard])

    def response(self, pid, number, args):
        # Read the guard's actual replies at the worker. The launch ACK
        # can be pending while the guard is parked at process creation.
        record = self.reply(pid, number, args)
        if record is None:
            return
        self.reading.add(pid)  # anything else is opaque to ReceiptReads

        def returned(size):
            self.reading.remove(pid)
            record(size)

        return returned

    def reply(self, pid, number, args):
        if self.permissions == 2:
            return self.hear(pid, number, args)
        vectors = channel_buffers(pid, number, args)
        if self.permissions == 1:
            def header(size):
                if self.permissions == 2:  # so another read had the header
                    self.overheard(pid, vectors, size)
                elif size > 0:
                    self.header_ack = (self.header_sent is True and size == 1
                                       and accepted_bytes(pid, vectors, size, 1) == b"\x01")

            return header

        def received(size):
            if size <= 0:
                return
            now = time.monotonic_ns()
            if self.release is None:
                self.replies.extend(accepted_bytes(pid, vectors, size, 6+512+3-len(self.replies)))
                if self.ready_sent:
                    self.ready_ns = now
            else:
                require(self.spawn_sent and self.permissions == 0 and self.release.spawn_ack is None
                        and accepted_bytes(pid, vectors, size, 1) == b"\x01", "guard-spawn-ack")
                self.release.spawn_ack = now/1e9

        return received

    def check_hit(self, boundary):
        require(self.release.spawn_ack is not None, "guard-spawn-ack")
        if boundary == "released":
            require(self.permissions == 0 and self.release.delivery is None, "guard-delivery")
        elif boundary == "mid-header":
            require(self.permissions == 1 and self.release.delivery is not None and self.header_ack,
                    "guard-delivery")
        elif boundary == "withhold-exit":
            # The application has its whole start, and the worker has read
            # the guard's word for that. Only the seal is still to come.
            require(self.permissions == 2 and self.release.delivery is not None and self.header_ack
                    and self.heard == b"\x01", "guard-delivery")
            self.withheld = True

    def prepare(self, size):
        # Initial hello, stage ACK, framed cleanup names, two challenge
        # ACKs and the final recheck. No private read under a writer lock.
        replies = self.replies
        paths = int.from_bytes(replies[2:6])
        require(self.ready_ns and replies[:2] == b"\x01\x01" and 1 <= paths <= 512
                and replies[6+paths:] == b"\x01"*3, "guard-ready")
        require(self.staging[True] == self.staging[False], "guard-transfer")
        require(size == 8, "partial-release")
        self.frame = self.staging[True][len(self.prefix):]
        self.staging.clear()

    def token(self, payload, entered):
        self.clock(payload, entered)

    def deliver(self, pid, vectors, sending):
        if not sending:
            return
        require(sum(length for _, length in vectors) == 1 and self.permissions < 2,
                "duplicate-release")
        require(self.release.spawn_ack and (not self.permissions or self.header_ack), "guard-spawn-ack")
        require(accepted_bytes(pid, vectors, 1, 1) == b"\x01", "guard-delivery")
        at = time.monotonic()
        self.permissions += 1
        cuts = self.worker.cuts
        if self.permissions == 2 and cuts and cuts[0]["boundary"] == "withhold-exit":
            self.answers, self.heard = bytearray(), bytearray()

        def delivered(size):
            require(size == 1 and accepted_bytes(pid, vectors, size, 1) == b"\x01", "guard-delivery")
            if self.release.delivery is None:
                self.release.delivery = at

        return delivered


class BloodChannel(GuardChannel):
    """An off-channel sealed start and an atomic decision on a different fd."""

    CUTS = {"released": 1, "mid-header": 2, "withhold-exit": 3}

    def __init__(self, worker, guard, observer):
        fds = Path(f"/proc/{guard}/fd")
        super().__init__(worker, guard, os.readlink(fds/"8"))
        self.proof = os.readlink(fds/"9")
        require(self.source.startswith("pipe:") and self.proof.startswith("pipe:")
                and self.source != self.proof and os.readlink(fds/"7").startswith("/memfd:"),
                "guard-channel")
        self.start = os.open(fds/"7", os.O_RDONLY | os.O_CLOEXEC)
        observer.retained.append(self.start)
        info = os.fstat(self.start)
        self.inode = info.st_dev, info.st_ino
        require(info.st_size == 0 and fcntl.fcntl(self.start, fcntl.F_GET_SEALS) == 0, "guard-seal")
        self.announced = self.ready = self.bound = self.reported = False
        self.consumed = 0
        self.probe_attempt = None

    def replying(self, pid, number, args):
        if self.release is None:
            require(not self.announced and int32(args[0]) == 9 and number == 1
                    and args[2] == 1 and sample(pid, args[1], 1) == b"R", "guard-ready")
            self.announced = True
        elif self.release.gate and not self.reported:
            require(self.verified and int32(args[0]) == 9 and number == 1
                    and args[2] == 1 and sample(pid, args[1], 1) == b"D", "guard-delivery")
            self.reported = True

    def response(self, pid, number, args):
        # The proof pipe carries readiness, optional cut confirmation and
        # eventually the receipt digest. None of those grants permission.
        if self.ready and (not self.release or not self.release.gate or self.release.delivery):
            return
        vectors = channel_buffers(pid, number, args)

        def received(size):
            if size <= 0:
                return  # the real control and proof pipes are nonblocking
            value = accepted_bytes(pid, vectors, size, 1)
            if not self.ready:
                require(self.announced and value == b"R", "guard-ready")
                self.ready = True
            else:
                require(self.reported and value == b"D", "guard-delivery")
                self.release.delivery = time.monotonic()

        return received

    def seal(self, flags):
        # bind() seals content first (14); release() consumes the send
        # right (1) immediately before sampling CLOCK_MONOTONIC.
        content = fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE
        require(self.ready, "guard-ready")
        require(flags == (fcntl.F_SEAL_SEAL if self.bound else content)
                and self.ready_ns is None, "guard-seal")

        def sealed(result):
            require(result == 0 and fcntl.fcntl(self.start, fcntl.F_GET_SEALS) == (content | flags),
                    "guard-seal")
            if self.bound:
                self.ready_ns = time.monotonic_ns()
            self.bound = True

        return sealed

    def prepare(self, size):
        require(self.ready_ns and os.path.samefile(self.start, f"/proc/{self.guard}/fd/7"), "guard-seal")
        require(size in (8, 9), "partial-release")
        length = os.fstat(self.start).st_size
        require(4 < length <= MIB+4, "guard-frame")
        self.frame = os.pread(self.start, length+1, 0)
        require(len(self.frame) == length == int.from_bytes(self.frame[:4])+4, "guard-frame")

    def token(self, payload, entered):
        self.clock(payload, entered)
        if len(payload) == 9:
            self.release.gate = integer(payload[8], "guard-gate", 0, 3)

    def grant(self, audit, pid, vectors, sending):
        returned = super().grant(audit, pid, vectors, sending)
        if sending:
            return returned

        def receive_token(size):
            if size > 0:
                require(self.release and size == self.size == sum(n for _, n in vectors),
                        "partial-release")
            returned(size)

        return receive_token

    def deliver(self, pid, vectors, sending):
        raise Violation("duplicate-release")  # no second message on fd 8

    def read_start(self, pid, number, args):
        require(self.release and self.release.received and
                os.path.samefile(self.start, f"/proc/{pid}/fd/7"), "guard-seal")
        vectors = channel_buffers(pid, number, args)

        def read(size):
            if size > 0:
                data = accepted_bytes(pid, vectors, size, len(self.frame)-self.consumed)
                require(data == self.frame[self.consumed:self.consumed+size], "guard-start")
                self.consumed += size

        return read

    def check_start(self, observer):
        attempt = super().check_start(observer)
        if attempt is not None:
            return attempt
        # The standalone Blood process probe has no ledger. It checks the
        # guard image at this stop and supplies the complete start on stdin.
        # Never substitute a staged value for an operator's STARTED read.
        require(self.worker.probe_digest and not hasattr(self.worker, "epoch"), "dispatch-start")
        if self.probe_attempt is None:
            require(sha(self.frame[4:]) == self.worker.probe_digest, "guard-start")
            start = decoded(self.frame[4:])
            require(type(start) is dict and type(start.get("attemptId")) is str, "guard-start")
            self.probe_attempt = start["attemptId"]
        return self.probe_attempt

    def verify(self):
        if self.verified:
            return
        require(self.consumed == len(self.frame), "guard-start")
        boundary = None
        if self.worker.cuts and self.worker.cuts[0]["attemptId"] == self.release.attempt:
            boundary = self.worker.cuts[0]["boundary"]
        elif self.probe_attempt and len(self.worker.argv) == 2:
            boundary = self.worker.argv[1]
        require((self.release.gate or 0) == self.CUTS.get(boundary, 0), "guard-gate")
        if self.worker.control:
            require((self.release.gate is None) == (self.worker.unread is not None), "guard-gate")
        super().verify()


class LaunchAudit(EntryAudit):
    CREATE = (56, 57, 58, 435)
    READ = (0, 19, 45, 47)
    WRITE = (1, 18, 20, 296, 328)
    SEND = (*WRITE, 44, 46, 307)
    # sendfile, splice, tee, vmsplice, copy_file_range: destination fd index
    COPY = {40: 0, 275: 2, 276: 1, 278: 0, 326: 2}
    MUTATE = (74, 75, 76, 77, 82, 85, 86, 87, 263, 264, 265, 285, 316)

    def __init__(self, observer):
        self.observer = observer
        self.pairs = {}
        self.queued = {}
        self.destinations = {}
        self.responses = {}
        self.responders = {}
        self.channels = {}
        self.starts = {}
        self.mutating = set()
        self.members = None
        super().__init__((*self.CREATE, *self.READ, *self.SEND, *self.COPY, *self.MUTATE,
                          2, 53, 72, 257, 437), self.observe)

    def pair(self, pid, args):
        if int32(args[0]) != socket.AF_UNIX or int32(args[1]) & 15 != socket.SOCK_STREAM:
            return

        def accepted(result):
            if result == 0:
                fds = struct.unpack("ii", sample(pid, args[3], 8))
                a, b = (os.readlink(f"/proc/{pid}/fd/{fd}") for fd in fds)
                self.pairs.update({a: b, b: a})

        return accepted

    def bind(self, worker, guard, argv):
        source = os.readlink(f"/proc/{guard}/fd/0")
        if argv[:1] == ["wharfie:activity-guard"]:
            require(source == "/dev/null" and os.getsid(guard) == guard and
                    os.path.samefile(f"/proc/{guard}/exe", f"/proc/{worker.proc.pid}/exe"),
                    "guard-image")
            gate = BloodChannel(worker, guard, self.observer)
            destination = gate.source
            require(destination not in self.queued and gate.proof not in self.queued, "guard-preloaded")
            require(gate.inode not in self.starts and gate.proof not in self.responses, "guard-channel")
            self.starts[gate.inode] = gate
            self.responses[gate.proof] = self.responders[gate.proof] = gate
        elif source.startswith("pipe:"):
            destination = source
            require(destination not in self.queued, "guard-preloaded")
            gate = GuardChannel(worker, guard, source)
        elif source in self.pairs:
            destination = self.pairs[source]
            deadline = self.queued.get(destination)
            require(deadline and len(deadline) == 8 and source not in self.queued, "guard-preparation")
            gate = RustChannel(worker, guard, source, deadline)
            self.responses[destination] = self.responders[source] = gate
        else:
            return  # cannot qualify as a prepared guard
        require(destination not in self.destinations and guard not in self.channels, "guard-channel")
        self.destinations[destination] = self.channels[guard] = gate

    def begin(self, worker, guard):
        obs = self.observer
        require(worker.ack is not None and worker.ack <= time.monotonic(), "dispatch-before-ack")
        require(guard in obs.live and obs.guards.setdefault(worker.proc.pid, guard) == guard,
                "prepared-guard")
        require(obs.proving is None, "overlapping-dispatch")
        require(not self.mutating, "dispatch-start")
        release = Release(guard, time.monotonic())
        worker.releases.append(release)
        obs.proving, obs.launch_guard = worker, guard
        obs.pending_release = release, worker
        return release

    def create(self, worker, pid, number, args, leader):
        flags = args[0] if number == 56 else 0
        if number == 435:
            flags, = struct.unpack("Q", sample(pid, args[0], 8))
        if flags & 0x10000:  # CLONE_THREAD
            return
        if leader == worker.proc.pid:
            self.observer.launchers[leader] = self
            return
        status = Path(f"/proc/{pid}/status").read_text().splitlines()
        if f"PPid:\t{worker.proc.pid}" not in status:
            return  # the measured app may itself launch a helper
        obs = self.observer
        gate = self.channels.get(leader)
        require(gate and gate.release and gate.release.received, "dispatch-unobserved")
        require(obs.proving is worker and obs.launch_guard == leader, "prepared-guard")
        require(obs.pending_launch is None, "overlapping-dispatch")
        obs.pending_launch = pid, worker, gate
        obs.launch_calls[pid] = time.monotonic()
        return False

    def target(self, pid, number, args):
        return f"/proc/{pid}/fd/{int32(args[self.COPY.get(number, 0)])}"

    def store(self, worker):
        # Any layout's committed files, whichever engine this is. The
        # synthetic peer publishes by renaming a whole image onto `peer`.
        if self.members is None:
            from publication import DATABASE, MARKER
            self.members = set()
            if worker.root:
                root = os.path.realpath(worker.root)
                self.members = {os.path.join(root, name + suffix) for name in DATABASE.values()
                                for suffix in ("", "-journal")} | {os.path.join(root, MARKER)}
        return self.members

    def publishes(self, worker, pid, number, args):
        """Would this call change the store? A guard may only write its own evidence."""
        members = self.store(worker)
        if number in (2, 76, 82, 85, 86, 87, 257, 263, 264, 265, 316, 437):
            names = [lookup(pid, number, args)]
            if number in (82, 86):  # rename, link: also the destination
                names.append(lookup(pid, 2, args[1:]))
            elif number in (264, 265, 316):  # renameat*, linkat
                names.append(lookup(pid, 257, args[2:]))
            # Exchanging a directory above a member replaces the member too.
            return any(member == name or member.startswith(name + "/")
                       for member in members for name in names)
        info = opened(self.target(pid, number, args), os.stat)
        for name in members:
            with suppress(FileNotFoundError, NotADirectoryError):
                if os.path.samestat(info, os.stat(name)):
                    return True
        return False

    def acquiring(self, worker, pid, number, args):
        """Hold the first byte of the acquisition line for a private read."""
        if self.observer.check_receipt is None or worker.acquired:
            return False
        if number not in self.COPY and not any(n for _, n in buffers(pid, number, args)):
            return False
        worker.acquired = True
        self.observer.pending_receipts.append((pid, worker))
        return True

    def observe(self, pid, number, args):
        obs = self.observer
        if number == 72 and (not self.starts or int32(args[1]) != fcntl.F_ADD_SEALS):
            return
        if number in self.WRITE or number in self.COPY:
            obs.channel_write(pid, number, args)
        if number in (2, 257, 437):
            if not open_flags(pid, number, args) & (os.O_CREAT | os.O_TRUNC):
                return
        owner = obs.caller(pid)
        worker = obs.commands.get(owner)
        if not worker:
            # The guard outlives a killed owner. Keep following its channel.
            if self.responders and (number in self.SEND or number in self.COPY):
                gate = self.responders.get(opened(self.target(pid, number, args)))
                if isinstance(gate, RustChannel):
                    return gate.answer(pid, number, args)
            return
        if number in self.READ:
            # The worker can start reading before we see the guard exec.
            # Bind that first pipe or socket reply at the read's exit stop.
            one_byte = number == 0 and args[2] == 1
            candidate = owner in obs.launchers and (one_byte or bool(self.pairs))
            if not self.channels and not candidate:
                return
            leader = thread_group(pid)
            fd = int32(args[0])
            if leader == owner and (self.responses or candidate):
                name = opened(f"/proc/{pid}/fd/{fd}")
                gate = self.responses.get(name)
                if gate:
                    return gate.response(pid, number, args)
                if candidate and (one_byte and name.startswith("pipe:") or self.queued.get(name) is not None):
                    def pending(size):
                        bound = self.responses.get(name)
                        if size > 0 and bound:
                            reply = bound.response(pid, number, args)
                            require(reply is not None, "guard-ready")
                            reply(size)

                    return pending
            gate = self.channels.get(leader)
            if gate and not gate.verified:
                if isinstance(gate, BloodChannel) and fd == 7:
                    return gate.read_start(pid, number, args)
                if opened(f"/proc/{pid}/fd/{fd}") == gate.source:
                    return gate.transfer(self, pid, number, args, False)
            return
        leader = thread_group(pid)
        if number == 72:
            info = opened(f"/proc/{pid}/fd/{int32(args[0])}", os.stat)
            gate = self.starts.get((info.st_dev, info.st_ino))
            if gate:
                require(leader == owner, "dispatch-owner")
                return gate.seal(int32(args[2]))
            return
        if number in self.CREATE:
            return self.create(worker, pid, number, args, leader)
        if number == 53:
            if leader == owner:
                return self.pair(pid, args)
            return
        if number in self.SEND or number in self.COPY:
            fd = self.target(pid, number, args)
            name = opened(fd)
            if name == worker.reply and self.acquiring(worker, pid, number, args):
                return False
            if worker.cuts and name == worker.control_name:
                # A proof still queued on the channel at the first hit write
                # cannot justify the worker's claim that delivery stopped.
                key = worker.cuts[0]
                code = BloodChannel.CUTS.get(key["boundary"])
                if code:
                    require(leader == owner and worker.releases, "guard-delivery")
                    release = worker.releases[-1]
                    require(release.attempt == key["attemptId"], "guard-delivery")
                    gate = self.channels[release.guard]
                    if isinstance(gate, BloodChannel):
                        require(release.gate == code and release.delivery is not None, "guard-delivery")
                    elif isinstance(gate, RustChannel):
                        gate.check_hit(key["boundary"])
                    if key["boundary"] != "withhold-exit" and release.cut is None:
                        release.cut = gate.delivered()
            if name in self.destinations:
                require(leader == owner, "dispatch-owner")
                return self.destinations[name].transfer(self, pid, number, args, True)
            if name in self.responders:
                gate = self.responders[name]
                require(leader == gate.guard, "guard-responder")
                return gate.replying(pid, number, args)
            if (leader == owner and name in self.pairs and name not in self.queued
                    and number in self.SEND):
                self.queued[name] = None
                vectors = buffers(pid, number, args)

                def queued(size):
                    if size == 8:
                        self.queued[name] = accepted_bytes(pid, vectors, size, 8)

                return queued
            if name.startswith(("pipe:", "socket:")):
                self.queued[name] = None
                gate = self.channels.get(leader)
                if gate and name.startswith("pipe:"):
                    return gate.feed(name, pid, number, args)
                return
            if not stat.S_ISREG(opened(fd, os.stat).st_mode):
                return
        # Let the sender and any outstanding private reader run. Neither
        # a concurrent commit nor an in-flight publication may turn an
        # early authorization into a later, apparently valid observation.
        if leader != owner:
            require(not self.publishes(worker, pid, number, args), "guard-publication")
            require(obs.proving is not worker or leader == obs.launch_guard, "dispatch-start")
            if leader not in self.channels:
                return
        else:
            require(obs.proving is not worker, "dispatch-start")
        # Count a guard's private writes too. One that spans the permission
        # has no order against it, whatever file it turns out to change.
        self.mutating.add(pid)
        return lambda result: self.mutating.remove(pid)


def launch_audit(observer):
    return compose(LaunchAudit(observer), observer.file_inputs)


class RequestInput(EntryAudit):
    """Prove delivery, consumption and a real EOF read, even for a refusal."""

    def __init__(self, observer, data):
        self.observer = observer
        self.unread = memoryview(data)
        self.eof = False
        super().__init__((0, 19), self.read)

    def read(self, pid, number, args):
        if opened(f"/proc/{pid}/fd/{int32(args[0])}") != self.pipe:
            return
        require(pid not in self.observer.io_stops, "input-read-stop")
        if number == 0:
            buffers = [args[1:3]]
        else:
            require(args[2] <= 1024, "input-vector")
            rows = sample(pid, args[1], args[2]*16)
            require(len(rows) == args[2]*16, "input-vector")
            buffers = list(struct.iter_unpack("QQ", rows))

        def accepted(size):
            if size == 0 and any(n for _, n in buffers):
                self.eof = True
            if size <= 0:
                return
            require(not self.eof and size <= len(self.unread), "input-bytes")
            for addr, length in buffers:
                take = min(size, length)
                if take:
                    require(sample(pid, addr, take) == self.unread[:take], "input-bytes")
                    self.unread = self.unread[take:]
                    size -= take
            require(size == 0, "input-bytes")

        self.observer.io_stops[pid] = accepted


def unused_arm(receiver):
    # Linux x86_64 syscall numbers. Compare kernel objects, not fd numbers:
    # dup, fork and fd reuse are ordinary. A peek leaves the whole arm queued.
    target = os.readlink(f"/proc/self/fd/{receiver.fileno()}")

    def check(pid, number, args):
        def unrelated(fd):
            # A register's upper half would otherwise name no open fd, and a
            # missing one counts as unrelated.
            try:
                return os.readlink(f"/proc/{pid}/fd/{int32(fd)}") != target
            except FileNotFoundError:
                return True

        if number in (0, 17, 19, 45, 47, 295, 299, 327):  # read*, recv*
            require(unrelated(args[0]), "release-arm-read")
        elif number in (1, 18, 20, 44, 46, 48, 296, 307, 328):  # writes, sends, shutdown
            require(unrelated(args[0]), "release-control")
        elif number in (7, 271):  # poll, ppoll
            count = int32(args[1])
            require(0 <= count <= 65536, "poll-bound")
            if count:
                rows = sample(pid, args[0], count*8)
                require(len(rows) == count*8, "poll-observation")
                for fd, in struct.iter_unpack("<i4x", rows):
                    require(fd < 0 or unrelated(fd), "release-arm-wait")
        elif number in (23, 270):  # select, pselect6
            count = int32(args[0])
            require(0 <= count <= 65536, "select-bound")
            for address in args[1:4]:
                if address and count:
                    size = (count+7)//8
                    bits = sample(pid, address, size)
                    require(len(bits) == size, "select-observation")
                    for fd in range(count):
                        if bits[fd//8] & (1 << (fd % 8)):
                            require(unrelated(fd), "release-arm-wait")
        elif number in (214, 233):  # epoll_ctl (old and current)
            require(unrelated(args[2]), "release-arm-wait")
        elif number in (275, 276):  # splice, tee
            require(unrelated(args[0]) and unrelated(args[2 if number == 275 else 1]),
                    "release-arm-read")
        elif number == 16 and int32(args[1]) == 0x541b:  # FIONREAD
            require(unrelated(args[0]), "release-arm-read")
        elif number in (425, 426, 427):
            # The synchronous fd checks cannot witness asynchronous submission.
            raise Violation("unobserved-control-io")

    return EntryAudit((0, 17, 19, 45, 47, 295, 299, 327, 1, 18, 20, 44, 46, 48, 296, 307, 328,
                       7, 271, 23, 270, 214, 233, 275, 276, 16, 425, 426, 427), check)


# Linux x86_64. Keep the pathname's base with the syscall: interpreting
# statfs(path, ...) as a *at lookup would read the output buffer as a name.
PATH_AT = (257, 258, 259, 260, 261, 262, 263, 264, 265, 267, 268, 269,
           280, 303, 316, 332, 437, 439, 452, 463, 464, 465, 466)
PATH_FD = (5, 77, 78, 81, 91, 93, 138, 190, 193, 196, 199, 217)  # fd metadata, getdents*, fchdir


def lookup(pid, number, args, *, resolve=True):
    """Resolve a stopped lookup in the child's actual cwd or directory fd."""
    if number in PATH_FD:
        return opened(f"/proc/{pid}/fd/{int32(args[0])}")
    at = number in PATH_AT
    address = args[int(at)]
    # Linux also permits a null pathname for some AT_EMPTY_PATH calls.
    require(address or at, "resolver-observation")
    raw = sample(pid, address, 4096) if address else b"\0"
    require(b"\0" in raw, "resolver-observation")
    name = os.fsdecode(raw.split(b"\0", 1)[0])
    if not os.path.isabs(name):
        fd = int32(args[0]) if at else -100  # AT_FDCWD
        source = "cwd" if fd == -100 else f"fd/{fd}"
        base = f"/proc/{pid}/{source}"
        target = os.readlink(base) if fd == -100 else opened(base)
        name = os.path.join(target if resolve else base, name)
    for prefix in ("/proc/self/", "/proc/thread-self/"):
        if name.startswith(prefix):
            name = f"/proc/{pid}/" + name[len(prefix):]
    return os.path.realpath(name) if resolve else name


def unresolved(*forbidden, rule):
    # A failed lookup also counts, even when the root stays byte-identical.
    paths = tuple(map(os.path.realpath, forbidden))

    def check(pid, number, args):
        def reject(name):
            require(not any(name == path or name.startswith(path+"/") for path in paths), rule)

        if number in (88, 254):  # symlink destination, inotify_add_watch
            reject(lookup(pid, 2, args[1:]))
        elif number == 266:  # symlinkat destination
            reject(lookup(pid, 257, args[1:]))
        else:
            reject(lookup(pid, number, args))
            if number in (82, 86):  # rename, link
                reject(lookup(pid, 2, args[1:]))
            elif number in (264, 265, 316):  # renameat*, linkat
                reject(lookup(pid, 257, args[2:]))

    return EntryAudit((2, 4, 6, 21, 76, 80, 82, 83, 84, 85, 86, 87, 88, 89, 90, 92, 94,
                       132, 133, 137, 161, 188, 189, 191, 192, 194, 195, 197, 198, 235,
                       254, 266, *PATH_AT, *PATH_FD), check)


class FileHistory:
    """Retain a count and digest, never a copy of unrelated store writes."""

    def __init__(self, fd):
        self.fd = fd
        self.length = 0
        self.digest = hashlib.sha256()
        self.pending = self.sealed = False

    def matches(self, data):
        return (not self.pending and self.length == len(data)
                and self.digest.digest() == hashlib.sha256(data).digest())


class FileInputs(EntryAudit):
    """An input may have been filled or repaired before its first exec."""

    OTHER = {**LaunchAudit.COPY, 285: 0}  # also fallocate
    ASYNC = (206, 209, 425, 426, 427)

    def __init__(self, observer):
        self.observer = observer
        self.files = {}
        self.bound = set()
        self.opaque = False
        super().__init__((*LaunchAudit.WRITE, *self.OTHER, *self.ASYNC,
                          2, 9, 16, 76, 77, 85, 257, 437), self.observe)

    def reject(self, key):
        require(key not in self.bound, "host-reply")
        self.files[key] = None

    def observe(self, pid, number, args):
        if number in self.ASYNC:
            self.opaque = True
            require(not self.bound, "unobserved-host-io")
            return
        if number in (2, 76, 85, 257, 437):
            if number not in (76, 85):
                if not open_flags(pid, number, args) & os.O_TRUNC:
                    return
            path = lookup(pid, number, args, resolve=False)
            try:
                info = os.stat(path)
            except FileNotFoundError:
                return  # opening a new file
            if not info.st_size and number != 76:
                return
        else:
            if number == 9 and (not args[3] & 1 or args[3] & 32):  # shared, file-backed
                return
            if number == 16 and int32(args[1]) not in (0x40049409, 0x4020940d):  # FICLONE, FICLONERANGE
                return
            index = 4 if number == 9 else self.OTHER.get(number, 0)
            path = f"/proc/{pid}/fd/{int32(args[index])}"
            info = opened(path, os.stat)
        if not stat.S_ISREG(info.st_mode):
            return
        key = info.st_dev, info.st_ino
        if key not in self.files:
            # Include descendants doing setup before exec. A pathname or
            # the PID of the eventual guard cannot identify the input yet.
            require(len(self.files) < 256, "host-file-count")
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            self.observer.retained.append(fd)
            require(os.path.samestat(info, os.fstat(fd)), "host-file-inode")
            self.files[key] = FileHistory(fd)
        history = self.files[key]
        if history is None:
            return
        if (number not in LaunchAudit.WRITE or history.pending or history.sealed
                or info.st_size != history.length):
            return self.reject(key)
        vectors = buffers(pid, number, args)
        history.pending = True

        def accepted(size):
            history.pending = False
            if size <= 0:
                return
            length = history.length + size
            if length > MIB+4 or os.fstat(history.fd).st_size != length:
                return self.reject(key)
            history.digest.update(accepted_bytes(pid, vectors, size, size))
            history.length = length

        return accepted

    def bind(self, fd):
        info = os.fstat(fd)
        key = info.st_dev, info.st_ino
        require(not self.opaque and key not in self.bound, "shared-host-channel")
        history = self.files.setdefault(key, FileHistory(fd))
        require(history and info.st_size <= MIB+4 and
                history.matches(os.pread(fd, info.st_size+1, 0)), "host-reply")
        self.bound.add(key)

    def verify(self, fd, expected, rule, final):
        info = os.fstat(fd)
        history = self.files[info.st_dev, info.st_ino]
        require(history.matches(expected) and info.st_size == len(expected)
                and os.pread(fd, len(expected)+1, 0) == expected, rule)
        if not final:
            return
        # A regular-file EOF can be temporary. Check all still-live
        # descriptor tables and keep observing this inode through shutdown.
        history.sealed = True
        for pid in self.observer.live:
            for alias in Path(f"/proc/{pid}/fd").iterdir():
                with suppress(FileNotFoundError):
                    if os.path.samestat(alias.stat(), info):
                        fields = Path(f"/proc/{pid}/fdinfo/{alias.name}").read_text().splitlines()
                        flags, = [int(s.split()[1], 8) for s in fields if s.startswith("flags:")]
                        require(not flags & os.O_ACCMODE, "host-channel-open")


class ReceiptReads(EntryAudit):
    """Record what a worker reads of its guard's files while exit is withheld.

    Recognize a file by the inode pinned at the guard's own write. By the time
    of a read its name can be new, reused or gone.
    """

    READS = (0, 17, 19, 295, 327)  # read, pread and their vectored forms
    # Socket receives, mmap and kernel copies, with the index of the source fd.
    OTHER = {45: 0, 47: 0, 299: 0, 9: 4, 40: 1, 275: 0, 276: 0, 326: 0}

    def __init__(self, files):
        self.files, self.observer = files, files.observer
        self.data = {}
        self.opaque = set()  # inodes read without showing us the bytes
        self.waiting = {}  # each task's file read that has not returned, and its process
        super().__init__((*self.READS, *self.OTHER), self.observe)

    def observe(self, pid, number, args):
        if number == 9 and args[3] & 32:  # MAP_ANONYMOUS
            return
        path = f"/proc/{pid}/fd/{int32(args[self.OTHER.get(number, 0)])}"
        info = opened(path, os.stat)
        obs = self.observer
        key = info.st_dev, info.st_ino
        if stat.S_ISSOCK(info.st_mode):
            # LaunchAudit sees each stop first. RustChannel records only the
            # worker's own ordinary reads, so a fork's read, or a preadv2 at
            # the current position, would take the seal without a trace.
            audit = obs.launchers.get(obs.caller(pid))
            gate = audit.responses.get(opened(path)) if audit else None
            if isinstance(gate, RustChannel) and pid not in gate.reading:
                self.opaque.add(key)
            return
        if not stat.S_ISREG(info.st_mode):
            return
        leader = thread_group(pid)
        if number not in self.READS:
            if self.evidence(key, leader):
                self.opaque.add(key)
            return
        vectors = buffers(pid, number, args)
        self.waiting[pid] = key, leader

        def accepted(size):
            # Decide at the return. The guard's first write to this file can
            # overtake a read that we have already resumed.
            del self.waiting[pid]
            if size > 0 and self.evidence(key, leader):
                self.data.setdefault(key, bytearray()).extend(accepted_bytes(pid, vectors, size, size))

        return accepted

    def evidence(self, key, leader):
        """Did a guard write this file, and is this a process other than that guard?"""
        source = self.files.sources.get(key)
        return source is not None and source[0] != leader

    def confirmation(self, app, transcript):
        """What the worker could learn of the exit, or None without Rust's seal.

        Any other guard must deny the confirmation in the receipt itself.
        Reading the transcript says nothing about the group, so leave it out.
        """
        obs = self.observer
        gate = obs.launchers[obs.caller(app.parent)].channels[app.parent]
        if not isinstance(gate, RustChannel):
            return None
        info = os.fstat(transcript)
        other = info.st_dev, info.st_ino
        # A reader that died can have passed on what we never saw it receive.
        unseen = {key for key, leader in self.waiting.values() if self.evidence(key, leader)}
        require(self.opaque | unseen <= {other}, "unobserved-confirmation")
        return gate.confirmation(b"".join(data for key, data in self.data.items() if key != other))


class NoRequests(EntryAudit):
    """Audit destinations, including channels opened before the request."""

    WRITES = (1, 18, 20, 44, 46, 77, 296, 307, 328)

    def __init__(self, trial, *, guard_only=False):
        from private_facts import store_targets
        self.trial = trial
        self.observer = trial.observer
        self.root = str(trial.root.resolve(strict=True)) + "/"
        self.witness = trial.observer.witness.resolve(strict=True)
        self.guard_only = guard_only
        self.store = set() if guard_only else {
            self.root + name for name in store_targets(trial.build.schema)}
        self.pairs = {}
        self.guards = {}
        self.transactions = {}
        self.created = set()
        super().__init__((*self.WRITES, 2, 9, 40, 41, 42, 53, 56, 57, 58, 76, 85, 206, 257,
                          275, 276, 278, 326, 425, 426, 427, 435, 437), self.observe)

    def pair(self, pid, address):
        # A connected fd is not evidence of a local socketpair. Bind both
        # returned kernel objects before the creating task can close either.
        def returned(result):
            if result == 0:
                fds = struct.unpack("ii", sample(pid, address, 8))
                a, b = (os.readlink(f"/proc/{pid}/fd/{n}") for n in fds)
                self.pairs.update({a: b, b: a})

        require(pid not in self.observer.io_stops, "effect-channel")
        self.observer.io_stops[pid] = returned

    def internal(self, pid, name, app):
        other = self.observer.caller(app.parent) if thread_group(pid) == app.parent else app.parent
        peer = self.pairs.get(name) if name.startswith("socket:") else name
        if not peer:
            return False
        # The worker can still be traced after the guard has been reaped.
        # An absent fd table cannot prove an internal endpoint.
        if other not in self.observer.live:
            return False
        with suppress(FileNotFoundError):
            for path in Path(f"/proc/{other}/fd").iterdir():
                with suppress(FileNotFoundError):
                    if os.readlink(path) == peer:
                        return True
        return False

    def observe(self, pid, number, args):
        obs = self.observer
        if number in (206, 425, 426, 427):
            raise Violation("unobserved-effect-io")
        if number == 53:
            self.pair(pid, args[3])
            return
        if number == 9:  # only shared writable file mappings can publish
            if not (args[2] & 2 and args[3] & 1) or args[3] & 32:
                return
        if not obs.apps:
            return

        app, = obs.apps
        if number in (56, 57, 58, 435):
            flags = args[0] if number == 56 else 0
            if number == 435:
                flags, = struct.unpack("Q", sample(pid, args[0], 8))
            require(flags & 0x10000, "effect-dispatch")  # threads only
            return
        if number == 41:
            require(int32(args[0]) == socket.AF_UNIX, "effect-request-socket")
            return
        if number == 42 or number == 44 and args[4]:
            raise Violation("effect-external-request")
        if number in (46, 307):
            count = 1 if number == 46 else int32(args[2])
            require(0 <= count <= 1024, "effect-message-count")
            for i in range(count):
                require(sample(pid, args[1]+64*i, 8) == bytes(8), "effect-external-request")
        if number in (2, 76, 85, 257, 437):  # open*, truncate, creat
            if number in (2, 257, 437):
                if not open_flags(pid, number, args) & (os.O_CREAT | os.O_TRUNC):
                    return
            name = lookup(pid, number, args)
            leader = thread_group(pid)
            if leader == obs.caller(pid) and name in self.store:
                return
            require(leader in (app.parent, obs.caller(pid)) and name.startswith(self.root),
                    "effect-private-file")

            def made(result):
                # An exclusive create can find the name taken. That call made
                # nothing, so there is no file to account for.
                if result >= 0:
                    self.created.add(name)

            return made
        require(number in self.WRITES or number == 9, "unobserved-effect-io")
        fd = int32(args[4 if number == 9 else 0])
        path = f"/proc/{pid}/fd/{fd}"
        name = opened(path)
        if name == "/dev/null":
            return
        leader = thread_group(pid)
        if leader == app.pid:
            require(fd == 1 or name in {str(self.witness / k) for k in
                    ("init", "entries", "wire", "synced")}, "effect-witness-write")
            return
        if name.startswith(("socket:", "pipe:")):
            if name == os.readlink(f"/proc/self/fd/{obs.inputs[app.pid]}"):
                return  # checked byte-for-byte through EOF
            require(self.internal(pid, name, app), "effect-external-request")
            return
        if leader == obs.caller(pid) and name in self.store:
            return
        require(leader in (app.parent, obs.caller(pid)) and name.startswith(self.root), "effect-private-file")
        # Keep a descriptor even if a sender renames or unlinks immediately.
        # Check bytes after supervision, independently of the exported rows.
        records = self.guards if leader == app.parent else self.transactions
        info = opened(path, os.stat)
        key = info.st_dev, info.st_ino
        require(stat.S_ISREG(info.st_mode), "effect-private-file")
        if key not in records:
            require(len(records) < 8, "effect-private-file")
            fd = records[key] = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            obs.retained.append(fd)
            require(os.path.samestat(info, os.fstat(fd)), "effect-private-file")
        self.created.discard(name)

    def check_guard(self, wire):
        from private_facts import exit_record
        require(not self.created, "effect-private-file")
        if self.guard_only:
            require(not self.transactions, "effect-private-file")
        transcript = receipt = 0
        for fd in self.guards.values():
            data = os.pread(fd, max(len(wire), 4096)+1, 0)
            if data == wire:
                transcript += 1
            else:
                require(exit_record(data), "effect-private-file")
                receipt += 1
        require(transcript == 1 and receipt <= 1, "effect-private-file")

    def check_snapshot(self, snapshot):
        from private_facts import check_store
        require(not self.guard_only, "effect-record")
        self.check_guard((self.observer.witness / "wire").read_bytes())
        check_store(self.trial, snapshot, guard_files=self.guards)
        # The peer writes a fresh atomic snapshot for abandonment and for
        # release. The inodes need not share the previous writer's pathname.
        for fd in self.transactions.values():
            require(self.trial.build.schema == "peer-1", "effect-private-file")
            same(decoded(os.pread(fd, 16*1024*1024+1, 0)), snapshot, "effect-record")
        self.transactions.clear()


SIGNAL_CALLS = (62, 129, 200, 234, 297, 424)
TERMINATION = (signal.SIGTERM, signal.SIGKILL)
# Evidence window for observing the first termination, independent of
# the subsequent cleanup bound. A longer scheduling gap is inconclusive.
SIGNAL_WINDOW = .5


def signal_target(pid, number, args):
    if number == 424:  # pidfd_send_signal
        fields = opened(f"/proc/{pid}/fdinfo/{int32(args[0])}",
                        lambda path: Path(path).read_text()).splitlines()
        target, = [int(line.split()[1]) for line in fields if line.startswith("Pid:")]
        # PIDFD_SIGNAL_PROCESS_GROUP
        return -target if int32(args[3]) & 4 else target, int32(args[1])
    # kill (including killpg), *sigqueueinfo, tkill, tgkill
    return int32(args[0]), int32(args[2 if number in (234, 297) else 1])


def guard_signals(observer):
    def check(pid, number, args):
        now = time.monotonic()
        if not observer.apps:
            return
        app = observer.apps[0]
        if os.getpgid(pid) == app.group:
            return
        target, sig = signal_target(pid, number, args)
        if not sig:
            return
        first = []
        for member in [app, *observer.helpers]:
            if target in (member.pid, -member.group):
                require(thread_group(pid) == app.parent, "guard-sender")
                signals = observer.signals.get(member.pid, {})
                if sig not in signals:
                    state = Path(f"/proc/{member.pid}/stat").read_bytes().rsplit(b") ", 1)[1][:1]
                    require(member.pid in observer.live and state in (b"R", b"S", b"D", b"t")
                            and os.getpgid(member.pid) == member.group,
                            "guard-not-live")
                    first.append(member.pid)
        if first:
            # Retain the conservative syscall-entry timestamp, but credit
            # the signal only after its sender reports kernel success.
            def accepted(result):
                require(result == 0, "guard-signal-failed")
                returned = time.monotonic()
                for target_pid in first:
                    attempts = observer.signals.setdefault(target_pid, {})
                    if sig not in attempts or attempts[sig] > now:
                        attempts[sig] = now
                        observer.signal_returns.setdefault(target_pid, {})[sig] = returned

            require(pid not in observer.io_stops, "guard-signal-stop")
            observer.io_stops[pid] = accepted

    return EntryAudit(SIGNAL_CALLS, check)


class MapperTimeout(EntryAudit):
    """Observe termination while the sender is stopped, before it can signal.

    A delayed waitpid alone cannot establish five seconds of live silence.
    Likewise, command exit after mapper death doesn't order the refusal.
    """

    def __init__(self, observer):
        self.observer = observer
        self.signals = {}
        self.returns = {}
        self.refusal = None
        self.reaped = False
        super().__init__((1, 20, *SIGNAL_CALLS), self.observe)

    def observe(self, pid, number, args):
        now = time.monotonic()
        obs = self.observer
        if number in (1, 20):  # write, writev; match the actual stderr pipe
            if self.refusal is not None or not args[2]:
                return
            command = obs.commands.get(obs.caller(pid))
            require(command is not None, "mapper-timeout-reap-order")
            output = opened(f"/proc/{pid}/fd/{int32(args[0])}", os.stat)
            if not os.path.samestat(output, os.fstat(command.proc.stderr.fileno())):
                return
            self.refusal = now
            if len(obs.mappers) == 1:
                mapper, = obs.mappers
                self.reaped = (mapper.pid in obs.exits and not Path(f"/proc/{mapper.pid}").exists()
                               and group_gone(mapper.group))
            return
        if len(obs.mappers) != 1:
            return
        mapper, = obs.mappers
        if mapper.pid in obs.exits or os.getpgid(pid) == mapper.group:
            return  # not an engine signal to the live mapper
        target, sig = signal_target(pid, number, args)
        if target not in (mapper.pid, -mapper.group) or not sig or sig in self.signals:
            return
        # Only the first successful termination begins shutdown. A later
        # group signal may race a waitable zombie or a completed reap.
        cleanup = any(s in self.signals for s in TERMINATION)
        if not cleanup:
            state = Path(f"/proc/{mapper.pid}/stat").read_bytes().rsplit(b") ", 1)[1][:1]
            require(mapper.pid in obs.live and mapper.pid not in obs.exiting
                    and state in (b"R", b"S", b"D", b"t")
                    and os.getpgid(mapper.pid) == mapper.group, "mapper-timeout-not-live")

        def accepted(result):
            if cleanup and result == -errno.ESRCH:
                return  # no delivery; cannot explain the observed death
            require(result == 0, "mapper-timeout-signal")
            if sig not in self.signals or self.signals[sig] > now:
                self.signals[sig] = now
                self.returns[sig] = time.monotonic()

        require(pid not in obs.io_stops, "mapper-signal-stop")
        obs.io_stops[pid] = accepted

    def verify(self, trial, command, mapper, limit):
        obs = self.observer
        code = obs.exits.get(mapper.pid)
        end = obs.exit_times.get(mapper.pid)
        # A probe (e.g. SIGCONT) cannot stand in for starting shutdown.
        first_sig = min((sig for sig in self.signals if sig in TERMINATION
                         or code == -sig), key=self.signals.get, default=None)
        first = self.signals.get(first_sig)
        accepted = self.returns.get(first_sig)

        def offset(at):
            return None if at is None else int((at - mapper.at)*1e6)

        # Log before judging so an inconclusive run still identifies the
        # actual bound, signal class and order without disclosing process IDs.
        trial.note("mapper-deadline", limitMs=int(limit*1000), exit=code,
                   forkToExecUs=-offset(obs.fork_times[mapper.pid]), signalUs=offset(first),
                   firstSignal=first_sig, signalAcceptedUs=offset(accepted),
                   signalBoundUs=int((limit+SIGNAL_WINDOW)*1e6),
                   exitUs=offset(end), refusalUs=offset(self.refusal), reapedBeforeRefusal=self.reaped,
                   engineReapConfirmed=mapper.pid in obs.mapper_reaped and mapper.pid not in obs.adopted,
                   reapedByUs=offset(self.refusal) if self.reaped else None,
                   operatorExitUs=offset(obs.exit_times[command.proc.pid]))
        obs.mapper_owned(mapper)
        require(code is not None, "mapper-timeout-reap-order")
        require(code < 0, "mapper-timeout-exit")
        require(-code in self.signals, "mapper-timeout-signal")
        require(mapper.at+limit <= min(self.signals.values()) <= first <= self.signals[-code] <= end,
                "mapper-timeout-early")
        # The wait loop can collect death before the sender's return stop.
        require(min(accepted, end) <= mapper.at+limit+SIGNAL_WINDOW, "mapper-timeout-late")
        require(end < mapper.at+limit+1, "mapper-timeout-late")
        require(self.refusal is not None, "mapper-timeout-refusal")
        require(self.reaped and end <= self.refusal <= obs.exit_times[command.proc.pid],
                "mapper-timeout-reap-order")


@dataclass
class Launch:
    pid: int
    parent: int
    group: int
    mode: str
    argv: list
    at: float
    unix_ms: int
    scratch: Path
    transport: str


def group_gone(group):
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return True
    return False


def scratch_entry(name, pid=None):
    """Inspect the name without following links in the cleanup path."""
    parts = Path(name).parts
    # lookup(resolve=False) gives relative names a kernel reference to
    # the stopped task's cwd or dirfd. Start the no-follow walk there.
    base = 1
    if pid and parts[:3] == ("/", "proc", str(pid)):
        if len(parts) > 4 and parts[3] == "cwd":
            base = 4
        elif len(parts) > 5 and parts[3] == "fd" and parts[4].isdigit():
            base = 5
    flags = os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC
    directory = os.open(os.path.join(*parts[:base]), flags)
    try:
        for part in parts[base:-1]:
            child = os.open(part, flags | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        return os.stat(parts[-1], dir_fd=directory, follow_symlinks=False)
    finally:
        os.close(directory)


class ScratchAudit(EntryAudit):
    """Bracket removal of the actual exec cwd, without tracing wait loops."""

    def __init__(self, observer):
        self.observer = observer
        self.pins = {}
        self.pending = set()
        self.cleaned = set()
        self.closed = False
        # rmdir, unlinkat(AT_REMOVEDIR), and replacement by rename[at[2]].
        super().__init__((84, 263, 82, 264, 316), self.removal)

    def pin(self, app, cwd):
        require(not self.closed, "scratch")
        fd = os.open(cwd, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        self.observer.retained.append(fd)
        info = os.fstat(fd)
        key = info.st_dev, info.st_ino
        require(key not in self.pins and info.st_nlink and os.path.samestat(info, scratch_entry(app.scratch))
                and stat.S_IMODE(info.st_mode) == 0o700
                and not os.listdir(f"/proc/self/fd/{fd}"), "scratch")
        self.pins[key] = app, fd

    def removal(self, pid, number, args):
        if self.closed or len(self.pins) == len(self.cleaned):
            return
        if number == 263 and not int32(args[2]) & 512:  # unlinkat without AT_REMOVEDIR
            return
        if number == 82:
            number, args = 2, args[1:]
        elif number in (264, 316):
            number, args = 257, args[2:]
        name = lookup(pid, number, args, resolve=False)
        try:
            target = scratch_entry(name, pid)
        except (FileNotFoundError, NotADirectoryError):
            return
        pin = self.pins.get((target.st_dev, target.st_ino))
        if pin is None:
            return
        app, fd = pin
        require(app.pid not in self.pending, "scratch-overlap")
        self.pending.add(app.pid)
        obs = self.observer
        # The owner can still have a waitable zombie after our final
        # ptrace notification. Check for a linked pin *after* disappearance
        # and before resuming the original call, never at its return alone.
        ordered = (obs.caller(pid) == obs.caller(app.pid) and obs.group_reaped(app)
                   and os.fstat(fd).st_nlink > 0)

        def returned(result):
            self.pending.remove(app.pid)
            if not self.closed and ordered and result == 0 and os.fstat(fd).st_nlink == 0:
                self.cleaned.add(app.pid)

        return returned

    def verify(self, app):
        require(app.pid in self.cleaned, "scratch-reap-order")
        try:
            scratch_entry(app.scratch)
        except FileNotFoundError:
            return
        except NotADirectoryError:
            pass  # an ancestor was replaced, possibly by a symlink
        raise Violation("scratch-cleanup")

    def complete(self):
        for app, _ in self.pins.values():
            self.verify(app)


def pipe_end(handle):
    """After shutdown, require EOF even if a live worker kept a writer alias."""
    fd = os.open(f"/proc/self/fd/{handle}", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        require(os.path.samestat(os.fstat(handle), os.fstat(fd)), "stdout-pipe")
        # Never drain protocol bytes on behalf of a supervisor.
        require(fcntl.ioctl(fd, termios.FIONREAD, bytes(4)) == bytes(4), "stdout-residual")
        require(os.read(fd, 1) == b"", "stdout-residual")
    except BlockingIOError:
        raise Violation("stdout-open") from None
    finally:
        os.close(fd)


class Observer:
    def __init__(self, handler, witness, digest):
        require(libc.prctl(36, 1, 0, 0, 0) == 0, "subreaper")
        self.handler = handler
        self.handler_paths = {str(handler)}
        self.witness = witness
        self.digest = digest
        self.live = set()
        self.audited = {}
        self.io_stops = {}
        self.receiving = set()  # io_stops whose call can only return bytes
        self.commands = {}
        self.parked = set()
        self.initial = set()
        self.attaching = set()
        self.early_stop = set()
        self.exiting = set()
        self.trace_stops = {}
        self.awaiting_exit = {}
        self.exits = {}
        self.execs = []
        self.exec_times = {}
        self.fork_times = {}
        self.dispatch = None
        self.check_start = None
        self.proving = self.launch_guard = self.pending_launch = None
        self.pending_release = None
        self.check_receipt = None
        self.pending_receipts = []
        self.judge_holds = {}
        self.launchers = {}
        self.launch_calls = {}
        self.pending_dispatch = None
        self.reading = False
        self.on_capture_read = None
        self.allow_cli = False
        self.apps = []
        self.mappers = []
        self.scratch = ScratchAudit(self)
        self.racers = {}
        self.mapped = {}
        self.outputs = {}
        self.stdout = {}
        self.parents = {}
        self.guards = {}
        self.guard_reaped = set()
        self.guard_reaped_at = {}
        self.mapper_reaped = set()
        self.adopted = set()
        self.signals = {}
        self.signal_returns = {}
        self.releases = {}
        self.release_info = {}
        self.creations = {}
        self.helpers = []
        self.cli = []
        self.exit_times = {}
        self.direct = False
        self.wire_role = self.expected_stdout = None
        self.written = 0
        self.writers = set()
        self.writing = {}
        self.writes = []
        self.first_write = {}
        self.watch_input = False
        self.inputs = {}
        self.host_pipes = {}
        self.file_inputs = FileInputs(self)
        self.prefilled = {}
        self.retained = []
        self.input_fd = None

    def expect_stdout(self, role, raw):
        require(role in ("activity", "mapper") and len(raw) <= 1048580
                and self.wire_role is None, "stdout-recipe")
        self.wire_role, self.expected_stdout = role, raw

    def check_stdout(self, app, code=0):
        self.stopped(app, code)
        require(self.writers == {app.pid} and app.pid in self.exits
                and not self.writing and self.written == len(self.expected_stdout), "stdout-eof")
        self.final_output(app, self.expected_stdout)

    def final_output(self, app, expected):
        fd = self.outputs[app.pid]
        if app.transport == "pipe":
            pipe_end(fd)
        else:
            require(os.fstat(fd).st_size == len(expected)
                    and os.pread(fd, len(expected)+1, 0) == expected, "final-file")

    def ordinary_output(self, app, expected):
        if app.pid in self.writers:
            return  # wire variants have their own syscall entry/exit proof
        require(self.stdout[app.pid] == expected, "activity-stdout")
        self.final_output(app, expected)

    def channel_write(self, pid, number, args):
        # Identify the actual pipe, including dup aliases and writes made
        # after the recipient exited. Merely checking FIONREAD would miss
        # extra bytes that the host itself consumed before the next cut.
        # A kernel copy hides its bytes from a register sample. Refuse one
        # into an activity channel rather than lose it from the history.
        fd = int32(args[LaunchAudit.COPY.get(number, 0)])
        output = None
        if self.host_pipes:
            name = opened(f"/proc/{pid}/fd/{fd}")
            output = self.host_pipes.get(name)
        if output is None and fd == 1 and self.stdout:
            # An ordinary Go activity may migrate from its exec thread.
            output = self.stdout.get(thread_group(pid))
        if output is None:
            return
        require(pid not in self.io_stops and pid not in self.writers and number in (1, 20),
                "channel-write")
        vectors = buffers(pid, number, args)

        def accepted(size):
            if size > 0:
                output.extend(accepted_bytes(pid, vectors, size, MIB+4-len(output)))

        self.io_stops[pid] = accepted

    def adopt(self, fd, fed):
        """Continue the guard's record of this input pipe from the exec stop."""
        name = os.readlink(f"/proc/self/fd/{fd}")
        require(name not in self.host_pipes, "shared-host-channel")
        # The queue can already hold a write whose return stop is still to
        # come. Count queued bytes only if the guard never wrote here.
        self.prefilled[name] = 0
        if name not in fed:
            self.prefilled[name], = struct.unpack("i", fcntl.ioctl(fd, termios.FIONREAD, bytes(4)))
        self.host_pipes[name] = fed.setdefault(name, bytearray())

    def host_bytes(self, fd, expected, rule):
        name = os.readlink(f"/proc/self/fd/{fd}")
        # The guard's own writes are all recorded, even before the exec. Any
        # other prefix queued at the exec stop is bound by the exact journal
        # (or the held unread queue).
        first = self.prefilled[name]
        require(first <= len(expected) and self.host_pipes[name] == expected[first:], rule)

    def mapped_by(self, command, path, code=0):
        children = [m for m in self.mappers if self.caller(m.pid) == command.proc.pid]
        require(len(children) == 1, "mapper-caller")
        mapper, = children
        require(mapper.argv[1:] == [str(path)] and not os.path.lexists(mapper.scratch), "mapper-argv")
        self.stopped(mapper, code)
        if mapper.pid in self.mapped:
            require(self.mapped[mapper.pid] == b"", "mapper-reply")
            self.final_output(mapper, packed(dict(processVersion=1, input=dict(path=str(path)))))

    def check_no_reply(self, app, start, *, held=False):
        # The locked witness consumes exactly one start, then syncs its entry.
        # Never drain bytes at a live cut. Keep this reader through owner loss.
        fd = self.inputs[app.pid]
        digest = self.release_info[app.pid].digest
        require(digest is None or digest == sha(start), "guard-start")
        if stat.S_ISREG(os.fstat(fd).st_mode):
            require(held or app.pid in self.exits and app.parent in self.exits, "host-channel")
            self.file_inputs.verify(fd, start, "host-reply", not held)
            return
        self.host_bytes(fd, start, "host-reply")
        require(fcntl.ioctl(fd, termios.FIONREAD, bytes(4)) == bytes(4), "host-reply")
        if not held:
            require(app.pid in self.exits and app.parent in self.exits, "host-channel")
            try:
                require(os.read(fd, 1) == b"", "host-reply")
            except BlockingIOError:
                raise Violation("host-channel-open") from None

    def delivery(self, expected, *, final=False):
        # The held witness has never touched stdin. Inspect the same pipe
        # before and after owner death, then consume it only after group exit.
        require(self.input_fd is not None, "delivery-channel")
        info = os.fstat(self.input_fd)
        # The guard keeps running after the hit. Only the count taken at the
        # hit write can show that the worker reported a finished delivery.
        app, = self.apps
        cut = self.release_info[app.pid].cut
        key = ((info.st_dev, info.st_ino) if stat.S_ISREG(info.st_mode)
               else os.readlink(f"/proc/self/fd/{self.input_fd}"))
        require(cut is not None and cut.get(key, 0) == len(expected), "delivery-cut")
        if stat.S_ISREG(info.st_mode):
            self.file_inputs.verify(self.input_fd, expected, "delivery-cut", final)
            return
        queued, = struct.unpack("i", fcntl.ioctl(self.input_fd, termios.FIONREAD, bytes(4)))
        require(queued == len(expected), "delivery-cut")
        if final:
            self.host_bytes(self.input_fd, expected, "delivery-cut")
            require(os.read(self.input_fd, len(expected)+1) == expected
                    and os.read(self.input_fd, 1) == b"", "delivery-cut")

    def caller(self, pid):
        while pid in self.parents:
            pid = self.parents[pid]
        return pid

    def prepared(self, worker):
        guards = []
        for pid in self.live:
            if pid == worker.proc.pid or self.caller(pid) != worker.proc.pid:
                continue
            status = dict(line.split(":", 1) for line in Path(f"/proc/{pid}/status").read_text().splitlines())
            if int(status["Tgid"]) == pid and int(status["PPid"]) == worker.proc.pid:
                require(status["State"].split()[0] not in ("Z", "X", "T"), "guard-stopped")
                guards.append(pid)
        require(len(guards) == 1 and not self.apps, "prepared-guard")
        audit = self.launchers.get(worker.proc.pid)
        require(audit and guards[0] in audit.channels and not worker.releases, "prepared-guard")
        gate = audit.channels[guards[0]]
        if isinstance(gate, BloodChannel):
            require(gate.ready, "guard-ready")
        require(self.guards.setdefault(worker.proc.pid, guards[0]) == guards[0], "prepared-guard")
        return guards[0]

    def watchdog(self, worker, app, child, note):
        """Charge exercise and cleanup to the same verified release clock."""
        release = self.release_info[app.pid]
        guard = self.fork_times[app.parent]
        create = self.creations[app.pid]
        require(worker.ack <= guard <= release.begin <= release.at <= release.upper <= release.received
                <= create <= self.fork_times[app.pid] <= app.at and release.at-guard < 60,
                "release-bracket")
        bracket = int((release.upper-release.at)*1e6)+1
        first, last = release.at, release.upper
        if release.grant_ns is not None:
            # Sampling cannot authorize the guard. A worker may pause
            # before the write. Keep the original outer deadline, but
            # prove liveness through 60 s from the accepted handoff.
            first = release.grant_ns/1e9
            require(guard <= release.ready_ns/1e9 <= first <= release.at, "grant-clock")
        deadline = first+60
        cleanup = deadline+5
        members = (app, child)

        def offset(at):
            return None if at is None else int((at-first)*1e6)

        def from_guard(at):
            return None if at is None else int((at-guard)*1e6)

        def timing(member):
            observed = self.signals.get(member.pid, {})
            returned = self.signal_returns.get(member.pid, {})
            sig = min((s for s in TERMINATION if s in observed), key=observed.get, default=None)
            start = observed.get(sig)
            kill = observed.get(signal.SIGKILL)
            exit_time = self.exit_times.get(member.pid)
            return dict(firstSignal=sig, signalUs=offset(start), signalFromGuardUs=from_guard(start),
                        signalAcceptedUs=offset(returned.get(sig)),
                        killUs=offset(kill), killFromGuardUs=from_guard(kill),
                        killAcceptedUs=offset(returned.get(signal.SIGKILL)), exit=self.exits.get(member.pid),
                        exitUs=offset(exit_time), exitFromGuardUs=from_guard(exit_time))

        def hold():
            # The guard had finished and was leaving when we stopped it for
            # our own read. That time is ours, not part of its cleanup.
            return self.judge_holds.get(app.parent, 0)

        def over():
            return app.parent in self.exits or time.monotonic()-hold() > cleanup

        try:
            self.wait(over, float("inf"))
        finally:
            end = self.exit_times.get(app.parent)
            reap = self.guard_reaped_at.get(app.pid)
            note("guard-deadline", releaseBracketUs=bracket,
                 clockSource="grant" if release.grant_ns is not None else "send",
                 releaseSendUs=offset(release.at), releaseUpperUs=offset(release.upper),
                 guardUs=offset(guard), releaseBeginUs=offset(release.begin),
                 releaseAcceptedUs=offset(release.accepted), releaseReceivedUs=offset(release.received),
                 exerciseUs=60_000_000, signalBoundUs=int((60+SIGNAL_WINDOW)*1e6),
                 cleanupBoundUs=65_000_000, reapedByUs=offset(reap),
                 createUs=offset(create), forkUs=offset(self.fork_times[app.pid]),
                 execUs=offset(app.at), reporterExitUs=offset(end), reporterFromGuardUs=from_guard(end),
                 judgeHoldUs=int(hold()*1e6),
                 members=[timing(p) for p in members])
        require(reap is not None and end is not None and reap <= end and end-hold() <= cleanup,
                "group-watchdog")
        for p in members:
            signals = self.signals.get(p.pid, {})
            require(signal.SIGKILL in signals, "guard-escalation")
            sig = min((s for s in TERMINATION if s in signals), key=signals.get)
            accepted = self.signal_returns[p.pid][sig]
            died = self.exit_times[p.pid]
            require(last+60 <= min(signals.values()) <= signals[sig]
                    <= signals[signal.SIGKILL] <= died <= reap,
                    "exercise-watchdog")
            # The return stop establishes kernel success; receipt by the
            # observer can trail the target's independently observed death.
            require(min(accepted, died) <= deadline+SIGNAL_WINDOW, "watchdog-signal-late")
            self.stopped(p, -signal.SIGKILL)
        return dict(elapsedMs=int((self.exit_times[app.pid]-last)*1000),
                    releaseBracketUs=bracket,
                    reapedByMs=int((reap-hold()-first)*1000)+1)

    def launch(self, pid):
        now, ms = time.monotonic(), wall()
        proc = Path("/proc") / str(pid)
        self.execs.append(pid)
        self.exec_times[pid] = now
        env = (proc / "environ").read_bytes().split(b"\0")[:-1]
        settings = dict(pair.decode().split("=", 1) for pair in env)
        argv = os.fsdecode((proc / "cmdline").read_bytes()).split("\0")[:-1]
        if MODE not in settings and argv[:1] != [str(self.handler)] and not (proc / "exe").samefile(self.handler):
            owner = self.caller(pid)
            if owner != pid and owner in self.launchers and owner in self.commands:
                if f"PPid:\t{owner}" in (proc / "status").read_text().splitlines():
                    self.launchers[owner].bind(self.commands[owner], pid, argv)
            return
        # The resident may execute a sealed memfd instead of the staged inode.
        with (proc / "exe").open("rb") as image:
            require(hashlib.file_digest(image, "sha256").hexdigest() == self.digest, "executed-bytes")
        status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
        mode = settings[MODE]
        scratch = (proc / "cwd").resolve(strict=True)
        output = (proc / "fd/1").stat().st_mode
        transport = "file" if stat.S_ISREG(output) else "pipe" if stat.S_ISFIFO(output) else "other"
        app = Launch(pid, int(status["PPid"]), os.getpgid(pid), mode,
                     argv, now, ms, scratch, transport)
        if mode == "helper":
            require(self.apps and app.group == self.apps[-1].group, "helper-group")
            self.helpers.append(app)
            return
        require(argv[0] in self.handler_paths, "handler-argv")
        if mode == "cli":
            require(self.allow_cli and not self.cli, "unexpected-cli")
            require(not {SETTING, CONTROL, "WHARFIE_DATA_ROOT", "WHARFIE_PORTABLE_DESCRIPTOR_SHA256",
                          "WHARFIE_PORTABLE_DESCRIPTOR"}.intersection(settings), "cli-env")
            require(scratch == Path.cwd() and settings.get("OPERATOR_SENTINEL") == "private-witness-sentinel",
                    "cli-context")
            self.cli.append(app)
            return
        require(mode in ("mapper", "activity"), "role")
        expected = {MODE: mode}
        if mode == "activity":
            expected[SETTING] = str(self.witness)
            require(transport in ("file", "pipe"), "activity-output")
            require(len(argv) == 1 and (self.direct or app.parent in self.live and
                    app.parent not in self.commands), "guard-parent")
            if not self.direct:
                worker = self.commands.get(self.caller(app.parent))
                require(worker and worker.ack is not None and worker.ack <= now, "dispatch-before-ack")
                require(pid in self.releases, "dispatch-unobserved")
                require(self.guards.pop(worker.proc.pid, None) == app.parent, "prepared-guard")
                release = self.release_info[pid]
                require(release.guard == app.parent and release.app is None, "duplicate-release")
                release.app = pid
                require(self.dispatch and worker.proc.returncode is None, "dispatch-owner")
                require(self.pending_dispatch is None, "overlapping-dispatch")
                self.pending_dispatch = app, worker
            self.apps.append(app)
        else:
            require(transport in ("pipe", "file"), "mapper-output")
            require(os.readlink(proc / "fd/0") == "/dev/null", "mapper-stdin")
            self.mappers.append(app)
            if self.racers or self.mapped:
                caller = self.caller(app.parent)
                require(caller in self.racers, "mapper-caller")
                path = self.racers.pop(caller)
                require(argv[1:] == [path], "mapper-argv")
                self.mapped[pid] = packed(dict(processVersion=1, input=dict(path=path)))
                self.writers.add(pid)
        require(settings == expected and len(env) == len(expected), "handler-env")
        require(sorted(p.name for p in (proc / "fd").iterdir()) == ["0", "1", "2"]
                and os.readlink(proc / "fd/2") == "/dev/null", "handler-fds")
        require(int(status["Umask"], 8) == 0o077, "scratch")
        if self.direct:
            require(not any(scratch.iterdir()) and stat.S_IMODE(scratch.stat().st_mode) == 0o700,
                    "scratch")
        else:
            self.scratch.pin(app, proc / "cwd")
        require(app.group == pid and app.group != os.getpgrp(), "app-group")
        if mode == "activity" and not self.direct:
            self.inputs[pid] = os.open(proc / "fd/0", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            kind = os.fstat(self.inputs[pid]).st_mode
            require(stat.S_ISFIFO(kind) or stat.S_ISREG(kind), "host-channel")
            if stat.S_ISFIFO(kind):
                self.adopt(self.inputs[pid], self.launchers[worker.proc.pid].channels[app.parent].fed)
            else:
                self.file_inputs.bind(self.inputs[pid])
            if self.watch_input:
                require(self.input_fd is None, "extra-host-channel")
                self.input_fd = self.inputs[pid]
        if mode == self.wire_role and not self.writers:
            self.writers.add(pid)
        if pid in self.writers or mode == "activity":
            if pid not in self.writers:
                self.stdout[pid] = bytearray()
            # Pin the pipe inode without holding either endpoint open while
            # the engine works. Retain regular files across scratch unlink.
            flags = os.O_PATH if transport == "pipe" else os.O_RDONLY
            self.outputs[pid] = os.open(proc / "fd/1", flags | os.O_CLOEXEC)
            if transport == "file":
                require(os.fstat(self.outputs[pid]).st_size == 0, "initial-output")

    def lost_task(self, pid, rule):
        # A sibling's exit_group or a SIGKILL can take a task away even
        # while it is ptrace-stopped. ESRCH is ambiguous. Only after a
        # reported, unresumed stop can we wait for proof of that death.
        require(pid in self.live and pid in self.trace_stops, rule)
        self.awaiting_exit[pid] = self.trace_stops.pop(pid) == EVENT_EXIT
        self.exiting.add(pid)

    def event(self, pid, status):
        if not os.WIFSTOPPED(status):
            if pid in self.awaiting_exit:
                # TRACEEXIT is enabled for all descendants. Some kernels
                # omit the pre-exit report on SIGKILL. Never synthesize a
                # return value, a successful signal or a missing I/O stop.
                require(self.awaiting_exit.pop(pid) or
                        os.waitstatus_to_exitcode(status) == -signal.SIGKILL, "trace-exit-missing")
            self.trace_stops.pop(pid, None)
            if pid in self.exits:
                self.adopted.add(pid)
            self.live.discard(pid)
            self.parked.discard(pid)
            self.attaching.discard(pid)
            self.early_stop.discard(pid)
            self.audited.pop(pid, None)
            code = os.waitstatus_to_exitcode(status)
            if pid in self.receiving:
                # SIGKILL, also from a sibling's exit_group, can bypass the
                # syscall-exit stop. The task never ran again, so it learned
                # nothing from this read. Credit no bytes: a proof that needs
                # them still fails. A write may have taken effect, so it stays.
                self.receiving.remove(pid)
                self.io_stops.pop(pid, None)
            self.exits[pid] = code
            self.exit_times[pid] = time.monotonic()
            if pid in self.commands:
                self.commands[pid].proc.returncode = code
            return
        self.live.add(pid)
        sig, event = os.WSTOPSIG(status), status >> 16
        if pid in self.awaiting_exit:
            require(event == EVENT_EXIT and not self.awaiting_exit[pid], "trace-after-loss")
            self.awaiting_exit[pid] = True
        self.trace_stops[pid] = event
        if pid in self.initial:
            require(sig == signal.SIGTRAP, "trace-start")
            self.initial.remove(pid)
            require(libc.ptrace(SETOPTIONS, pid, 0,
                                TRACE_FORK_VFORK_CLONE_EXEC | EXITKILL | TRACESYSGOOD |
                                TRACESECCOMP | TRACEEXIT) == 0,
                    "trace-options")
            self.launch(pid)
            sig = 0
        elif event in (1, 2, 3):
            child = ctypes.c_ulong()
            require(libc.ptrace(GETEVENTMSG, pid, 0, ctypes.byref(child)) == 0, "trace-fork")
            if child.value not in self.exits:
                self.live.add(child.value)
                self.parents[child.value] = pid
                self.fork_times[child.value] = time.monotonic()
                if pid in self.launch_calls:
                    self.creations[child.value] = self.launch_calls.pop(pid)
                    release = self.proving.releases[-1]
                    self.release_info[child.value] = release
                    self.releases[child.value] = release.at
                if pid in self.audited:
                    self.audited[child.value] = self.audited[pid]
                if child.value in self.early_stop:
                    self.early_stop.remove(child.value)
                    self.proceed(child.value, 0)
                else:
                    self.attaching.add(child.value)
            sig = 0
        elif event == 4:
            self.launch(pid)
            sig = 0
        elif event == EVENT_EXIT:
            self.exiting.add(pid)
            # Still before reparenting. The judge's own waitpid as subreaper
            # must never be the reason a reporter appears to have cleaned up.
            if not self.direct and any(p.pid == pid for p in (*self.apps, *self.helpers, *self.mappers)):
                status = Path(f"/proc/{pid}/status").read_text().splitlines()
                if any(s == f"PPid:\t{os.getpid()}" for s in status):
                    self.adopted.add(pid)
            for mapper in self.mappers:
                if mapper.parent == pid and self.group_reaped(mapper):
                    self.mapper_reaped.add(mapper.pid)
            for app in self.apps:
                if app.parent == pid and self.group_reaped(app):
                    self.guard_reaped.add(app.pid)
                    self.guard_reaped_at[app.pid] = time.monotonic()
            sig = 0
        elif event == EVENT_SECCOMP:
            audit = self.audited.get(pid)
            require(audit is not None, "audit-unbound")
            try:
                _, info = syscall_stop(pid, True)
            except LostStop:
                # This seccomp entry has never been resumed. Do not execute
                # it. The only acceptable next reports are death reports.
                self.lost_task(pid, "audit-stop-lost")
                return
            require(info[3] in audit.numbers, "audit-syscall")
            try:
                result = audit.check(pid, info[3], info[4:10])
            except OSError:
                # The task can also die while the audits read its /proc files.
                # Its call will never run, so expect no return from it.
                if not left_stop(pid):
                    raise
                self.io_stops.pop(pid, None)
                self.lost_task(pid, "audit-stop-lost")
                return
            if result is False:
                self.parked.add(pid)
                return
            if callable(result):
                self.io_stops[pid] = combine([self.io_stops.get(pid), result])
            if pid in self.io_stops and info[3] in RECEIVE:
                self.receiving.add(pid)
            if self.pending_release and self.pending_release[0].at is None:
                # Timestamp the entry stop after all independent audits have
                # sampled the arguments, just before allowing the real send.
                self.pending_release[0].at = time.monotonic()
            sig = 0
        elif sig == (signal.SIGTRAP | 0x80):
            # A regular-file stdout can also be a candidate file before
            # the next exec. Its exit must reach both independent checks.
            accept = self.io_stops.pop(pid, None)
            require(accept or pid in self.writers, "unexpected-writer")
            optional = pid in self.receiving and pid not in self.writers
            self.receiving.discard(pid)
            try:
                op, info = syscall_stop(pid, False)
                if accept:
                    require(op == 2, "io-exit-stop")
                    accept(ctypes.c_int64(info[3]).value)
            except (LostStop, OSError):
                # As at its death, a read needs no result. A write does.
                if not optional or not left_stop(pid):
                    raise
                self.lost_task(pid, "writer-stop-lost")
                return
            if op == 1 and info[3] == 1 and int32(info[4]) == 1:
                require(pid not in self.writing, "writer-stop-incomplete")
                self.first_write.setdefault(pid, time.monotonic())
                self.writing[pid] = info[5], info[6]
            elif op == 2 and pid in self.writing:
                address, requested = self.writing.pop(pid)
                size = ctypes.c_int64(info[3]).value
                self.writes.append((requested, size))
                if size > 0:
                    # At syscall exit the writer is still stopped with its
                    # immutable slice live. Compare just the accepted prefix;
                    # never drain, hold or substitute the engine's endpoint.
                    expected = (self.mapped[pid] if pid in self.mapped
                                else memoryview(self.expected_stdout)[self.written:])
                    require(size <= requested and size <= len(expected), "extra-stdout")
                    require(sample(pid, address, size) == expected[:size], "stdout-bytes")
                    if pid in self.mapped:
                        self.mapped[pid] = expected[size:]
                    else:
                        self.written += size
            sig = 0
        elif sig == signal.SIGSTOP:
            # waitpid can return the child's automatic stop first. Only
            # consume one such stop for an independently observed fork.
            if pid not in self.parents and pid not in self.exec_times:
                self.early_stop.add(pid)
                return
            require(pid in self.attaching, "unexpected-stop")
            self.attaching.remove(pid)
            sig = 0
        if self.pending_dispatch is None or self.pending_dispatch[0].pid != pid:
            self.proceed(pid, sig)

    def proceed(self, pid, sig):
        observe = pid in self.writers or pid in self.io_stops
        stop = self.trace_stops.get(pid)
        # A dying task can already wait at its exit event. Resuming it there
        # by mistake would hide that event and skip the checks it needs.
        lost = stop != EVENT_EXIT and left_stop(pid)
        if not lost and libc.ptrace(SYSCALL if observe else CONT, pid, 0, sig) != 0:
            if ctypes.get_errno() != errno.ESRCH:
                raise Violation("trace-continue")
            lost = True
        if lost:
            if stop == EVENT_SECCOMP:
                # Its call will never run, so expect no return from it.
                self.io_stops.pop(pid, None)
                self.receiving.discard(pid)
            self.lost_task(pid, "trace-continuation-lost")
            return
        self.trace_stops.pop(pid, None)

    def unpark(self, pid):
        require(pid in self.parked, "unmatched-park")
        self.parked.remove(pid)
        self.proceed(pid, 0)

    def release_dispatch(self):
        while self.pending_receipts and not self.reading:
            # Still unwritten. A commit after this point would come too late
            # for the epoch that the line announces.
            pid, worker = self.pending_receipts.pop(0)
            self.check_receipt(worker)
            self.unpark(pid)
        if self.pending_release and not self.reading:
            release, worker = self.pending_release
            # Starting the reader blocks waitpid for both endpoints. First
            # record a stop that bounds acceptance. The mutation check has
            # been active since send entry; creation still needs both stops.
            if release.accepted is None and release.received is None:
                return
            self.pending_release = None
            gate = self.launchers[worker.proc.pid].channels[release.guard]
            release.attempt = gate.check_start(self)
            require(release.attempt is not None, "dispatch-start")
        if self.pending_launch and not self.reading:
            pid, worker, gate = self.pending_launch
            release = gate.release
            if release.attempt is None or release.accepted is None:
                return  # guard reached creation before the sender's return stop
            self.pending_launch = None
            gate.verify()
            require(release.begin <= release.at <= release.upper <= self.launch_calls[pid],
                    "release-bracket")
            require(gate.check_start(self) == release.attempt, "dispatch-start")
            self.unpark(pid)
        # Never overlap two private reads. If the exec stop arrived during
        # an earlier read, let that observation finish first. The new image
        # cannot execute its initializer until the STARTED read succeeds.
        if self.pending_dispatch and not self.reading:
            app, worker = self.pending_dispatch
            self.pending_dispatch = None
            self.dispatch(app, worker)
            self.proving = self.launch_guard = None
            self.proceed(app.pid, 0)

    def pump(self):
        self.release_dispatch()
        for _ in range(256):
            # Timestamp a flushed line before processing the next event, not
            # after an arbitrary batch of child forks, execs and exits.
            for command in tuple(self.commands.values()):
                if command.on_receipt is not None and command.ack is None:
                    command.pump()
            try:
                pid, status = os.waitpid(-1, os.WNOHANG | 0x40000000)  # __WALL
            except ChildProcessError:
                break
            if not pid:
                break
            self.event(pid, status)
            self.release_dispatch()
        for command in list(self.commands.values()):
            command.pump()

    def wait(self, predicate, end, rule="watchdog"):
        while True:
            self.pump()
            require(time.monotonic() <= end, rule)
            if predicate():
                return
            time.sleep(0 if self.audited else .0001 if self.writers & self.live else .001)

    def running(self, command):
        pid = command.proc.pid
        if self.commands.get(pid) is not command:
            return False
        # A trace stop in /proc can be a pending PTRACE_EVENT_EXIT, possibly
        # behind an ordinary stop. Consume this task's reports until none is
        # queued, without advancing a new drainer.
        for _ in range(256):
            if pid not in self.live or pid in self.exiting:
                return False
            found, status = os.waitpid(pid, os.WNOHANG | 0x40000000)  # __WALL
            if not found:
                break
            self.event(found, status)
        return pid in self.live and pid not in self.exiting and command.proc.returncode is None

    def group_reaped(self, app):
        members = [app, *(h for h in self.helpers if h.group == app.group)]
        return (all(p.pid in self.exits and p.pid not in self.adopted
                    and not Path(f"/proc/{p.pid}").exists() for p in members)
                and group_gone(app.group))

    def mapper_owned(self, mapper):
        require(mapper.pid in self.mapper_reaped and mapper.pid not in self.adopted, "mapper-reap")

    def stopped(self, app, code):
        if app.mode == "mapper":
            self.mapper_owned(app)
        require(self.exits.get(app.pid) == code and (self.direct or app.parent in self.exits),
                "app-and-reporter-exit")
        require(not Path(f"/proc/{app.pid}").exists(), "app-reap")
        require(group_gone(app.group), "group-exit")
        if app.mode == "activity" and not self.direct:
            require(app.pid in self.guard_reaped and app.pid not in self.adopted and
                    not any(h.pid in self.adopted for h in self.helpers if h.group == app.group),
                    "guard-reap")
        if app.mode == "mapper":
            self.scratch.verify(app)

    def close(self):
        # Cleanup after a failed assertion never counts as an observed exit.
        self.scratch.closed = True
        self.pending_dispatch = self.pending_release = None
        self.pending_launch = self.proving = self.launch_guard = None
        self.pending_receipts.clear()
        for fd in self.outputs.values():
            os.close(fd)
        self.outputs.clear()
        for fd in self.inputs.values():
            os.close(fd)
        self.inputs.clear()
        for fd in self.retained:
            os.close(fd)
        self.retained.clear()
        self.input_fd = None
        commands = list(self.commands.values())
        for cmd in commands:
            cmd.close()
        end = time.monotonic() + 5
        while self.live and time.monotonic() < end:
            for pid in self.live:
                with suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)
            with suppress(Exception):
                self.pump()
            time.sleep(.002)
        require(not self.live, "observer-cleanup")
        for cmd in commands:
            cmd.proc.returncode = self.exits.get(cmd.proc.pid)


def receive(fd, data, maximum):
    try:
        chunk = os.read(fd, min(65536, maximum + 1 - len(data)))
    except BlockingIOError:
        return False
    data.extend(chunk)
    require(len(data) <= maximum, "stream-bound")
    return not chunk


class Command:
    """One invocation. A successful live worker line is not a process exit."""

    def __init__(self, observer, argv, env, *, cuts=(), clock=None, offer=(), audit=None,
                 data=b"", limit=65537):
        self.observer = observer
        self.argv = argv
        self.limit = limit
        self.cuts = list(cuts)
        self.clock = clock
        self.on_receipt = self.on_clock = self.ack = None
        self.stdout_ms = self.control_ms = None
        self.capture_key = None
        self.pass_count = 0
        self.samples = []
        self.control = None
        self.releases = []
        self.root = env.get("WHARFIE_DATA_ROOT")
        self.acquired = False
        self.unread = None
        self.pending = bytearray()
        self.out, self.err = bytearray(), bytearray()
        self.out_end = self.err_end = False
        self.input = memoryview(data)
        self.request = None
        self.probe_digest = None
        if data and argv[0] != observer.handler.with_name("engine"):
            self.request = RequestInput(observer, data)
            audit = compose(audit, self.request)
        elif data and len(argv) <= 2:
            self.probe_digest = sha(data)  # standalone process probe; no operator argv
        child = None
        if cuts or offer or clock is not None:
            self.control, child = socket.socketpair()
            self.control_name = os.readlink(f"/proc/self/fd/{child.fileno()}")
            env = {**env, CONTROL: str(child.fileno())}
            self.control.settimeout(WATCHDOG)
            arm = packed(dict(version=1, clockUnixMs=clock, cuts=list(offer or cuts)))
            if offer:
                require(not cuts and clock is None and child.fileno() > 2, "release-arm")
                # Keep a copy of the receiving endpoint. After the process
                # exits, a silent consumer is distinguishable from no reader.
                self.unread = child.dup()
                self.offer = arm
                audit = compose(audit, unused_arm(self.unread))
            self.control.sendall(arm)
            self.control.setblocking(False)
        self.control_end = self.control is None
        self.begin, self.unix_ms = time.monotonic(), wall()
        try:
            self.proc = subprocess.Popen(
                argv, env=env, start_new_session=True, preexec_fn=audit.child if audit else traced_child,
                pass_fds=(child.fileno(),) if child else (),
                stdin=subprocess.PIPE if data else subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        finally:
            if child:
                child.close()
        pid = self.proc.pid
        observer.commands[pid] = self
        observer.initial.add(pid)
        observer.live.add(pid)
        if audit:
            observer.audited[pid] = audit
        self.audit = audit
        if self.request:
            self.request.pipe = os.readlink(f"/proc/self/fd/{self.proc.stdin.fileno()}")
        self.reply = os.readlink(f"/proc/self/fd/{self.proc.stdout.fileno()}")
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if pipe:
                os.set_blocking(pipe.fileno(), False)

    def pump(self):
        if self.input and not self.proc.stdin.closed:
            try:
                sent = os.write(self.proc.stdin.fileno(), self.input)
                self.input = self.input[sent:]
            except BlockingIOError:
                pass
            except BrokenPipeError:
                self.proc.stdin.close()  # finish() reports the unread rest
            if not self.input:
                self.proc.stdin.close()
        if not self.out_end:
            self.out_end = receive(self.proc.stdout.fileno(), self.out, self.limit)
            if self.out and self.stdout_ms is None:
                self.stdout_ms = wall()
            if self.on_receipt is not None and self.ack is None and b"\n" in self.out:
                self.ack, self.receipt_ms = time.monotonic(), wall()
                self.on_receipt(self)
        if not self.err_end:
            self.err_end = receive(self.proc.stderr.fileno(), self.err, 65536)
        if not self.control_end:
            self.control_end = receive(self.control.fileno(), self.pending,
                                      65540 + VERIFICATION["maxTranscriptBytes"])
            if self.pending and self.control_ms is None:
                self.control_ms = wall()
            require(not self.unread or not (self.control_end or self.pending), "release-control")
            require(not self.pending or self.cuts, "unexpected-hit")
            if (self.unread and self.proc.returncode is not None
                    and self.audit not in self.observer.audited.values()):
                remaining = None
                with suppress(BlockingIOError):
                    remaining = self.unread.recv(len(self.offer)+1, socket.MSG_DONTWAIT)
                require(remaining == self.offer, "release-arm-consumed")
                self.unread.close()
                self.unread = None

    def hit(self, end, expected_clock=None):
        require(self.cuts, "unarmed-cut")

        def available(n):
            def ready():
                require(not self.control_end and self.proc.returncode is None, "missed-cut")
                return len(self.pending) >= n
            self.observer.wait(ready, end, "cut-watchdog")

        available(4)
        size = integer(int.from_bytes(self.pending[:4]), "hit-size", high=65536)
        available(4 + size)
        header = decoded(self.pending[4:4+size])
        key = self.cuts[0]
        if key["boundary"] in ("admission-before-commit", "admission-committed"):
            key = {**key, "epoch": integer(header["hit"]["epoch"], "admission-epoch")}
        now = integer(header["nowUnixMs"], "cut-time", 0)
        if expected_clock is not None:
            require(now == expected_clock, "clock-sample")
        if self.clock is None:
            require(self.control_ms is not None and self.unix_ms <= now <= self.control_ms, "cut-time")
        else:
            require(now == self.clock, "clock-sample")
        n = 0
        boundary = key["boundary"]
        if boundary == VERIFICATION["boundary"]:
            n = integer(header["bytes"], "capture-length", high=VERIFICATION["maxTranscriptBytes"])
        available(4 + size + n)
        require(len(self.pending) == 4 + size + n, "extra-hit")
        body = bytes(self.pending[4+size:])
        expected = dict(hit=key, nowUnixMs=now, bytes=n)
        if n:
            expected["sha256"] = sha(body)
            self.capture_key = key
        if boundary == "wait-committed" and self.capture_key:
            expected["cleaned"] = self.capture_key
        if key["case"].startswith("timer-replay-") and boundary in ("poll-empty", "fire-committed"):
            samples = header["decisions"]
            require(type(samples) is list and len(samples) > self.pass_count, "decision-count")
            same(samples[:self.pass_count], self.samples, "decision-prefix")
            self.samples = samples
            self.pass_count = len(samples)
            expected.update(timerId=header["timerId"], head=4, decisions=samples)
            expected["pass"] = len(samples)
        same(header, expected, "cut-key")
        self.pending.clear()
        self.control_ms = None
        self.cuts.pop(0)
        return header, body

    def resume(self, clock=None, **fields):
        if self.on_clock and clock is not None and self.clock != clock:
            self.on_clock(clock)
        self.clock = clock
        self.control.sendall(packed(dict(clockUnixMs=clock, **fields)))

    def kill(self):
        require(self.proc.returncode is None, "premature-exit")
        os.kill(self.proc.pid, signal.SIGKILL)

    def finish(self, end=None):
        def complete():
            return (self.proc.returncode is not None and self.out_end and self.err_end
                    and self.control_end)
        self.observer.wait(complete, end or until())
        if self.observer.reading and self.observer.on_capture_read:
            self.observer.on_capture_read(self.stdout_ms)
        require(all(r.app is not None for r in self.releases), "dispatch-unobserved")
        require(all(not r.gate or r.delivery is not None for r in self.releases), "guard-delivery")
        self.close()
        require(not self.cuts and not self.pending, "missed-cut")
        require(not self.input, "input-unconsumed")
        if self.request:
            require(not self.request.unread, "input-unconsumed")
            require(self.request.eof, "input-eof")
        return self.proc.returncode, bytes(self.out), bytes(self.err)

    def close(self):
        self.observer.commands.pop(self.proc.pid, None)
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr, self.control, self.unread):
            if pipe:
                pipe.close()
