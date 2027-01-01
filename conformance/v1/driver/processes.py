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

from contract import (VERIFICATION, WATCHDOG, Violation, decoded, integer,
                      packed, require, same, sha)

libc = ctypes.CDLL(None, use_errno=True)
TRACEME, CONT, SETOPTIONS, GETEVENTMSG = 0, 7, 0x4200, 0x4201
TRACE_FORK_VFORK_CLONE_EXEC = 2 | 4 | 8 | 16
TRACESECCOMP, EVENT_SECCOMP = 0x80, 7
SYSCALL, GET_SYSCALL_INFO, TRACESYSGOOD = 24, 0x420e, 1
EXITKILL = 1 << 20
CONTROL = "WHARFIE_TEST_CONTROL_FD"
MODE = "WHARFIE_NATIVE_MODE"
SETTING = "WHARFIE_SETTING_WITNESS"


def wall():
    return time.time_ns() // 1_000_000


def until():
    return time.monotonic() + WATCHDOG


def traced_child():
    if libc.ptrace(TRACEME, 0, 0, 0) != 0:
        os._exit(125)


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
        self.check = check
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


def syscall_stop(pid, audit):
    # Linux ptrace_syscall_info: u8 op, u32 arch, union at offset 24.
    info = (ctypes.c_uint64 * 12)()
    length = libc.ptrace(GET_SYSCALL_INFO, pid, ctypes.sizeof(info), ctypes.byref(info))
    if length < 0:
        error = ctypes.get_errno()
        reason = {errno.ESRCH: "lost", errno.EINTR: "interrupted"}.get(error, "unavailable")
        raise Violation(("audit-stop-" if audit else "writer-stop-") + reason)
    require(length >= 24, "syscall-header-short")
    require(info[0] >> 32 == 0xc000003e, "syscall-architecture")
    op = info[0] & 255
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
        return os.pread(memory.fileno(), size, address)


def unused_arm(receiver):
    # Linux x86_64 syscall numbers. Compare kernel objects, not fd numbers:
    # dup, fork and fd reuse are ordinary. A peek leaves the whole arm queued.
    target = os.readlink(f"/proc/self/fd/{receiver.fileno()}")

    def check(pid, number, args):
        def unrelated(fd):
            try:
                return os.readlink(f"/proc/{pid}/fd/{fd}") != target
            except FileNotFoundError:
                return True

        if number in (0, 17, 19, 45, 47, 295, 299, 327):  # read*, recv*
            require(unrelated(args[0]), "release-arm-read")
        elif number in (1, 18, 20, 44, 46, 48, 296, 307, 328):  # writes, sends, shutdown
            require(unrelated(args[0]), "release-control")
        elif number in (7, 271):  # poll, ppoll
            count = args[1]
            require(count <= 65536, "poll-bound")
            if count:
                rows = sample(pid, args[0], count*8)
                require(len(rows) == count*8, "poll-observation")
                for fd, in struct.iter_unpack("<i4x", rows):
                    require(fd < 0 or unrelated(fd), "release-arm-wait")
        elif number in (23, 270):  # select, pselect6
            count = args[0]
            require(count <= 65536, "select-bound")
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
        elif number == 16 and args[1] == 0x541b:  # FIONREAD
            require(unrelated(args[0]), "release-arm-read")
        elif number in (425, 426, 427):
            # The synchronous fd checks cannot witness asynchronous submission.
            raise Violation("unobserved-control-io")

    return EntryAudit((0, 17, 19, 45, 47, 295, 299, 327, 1, 18, 20, 44, 46, 48, 296, 307, 328,
                       7, 271, 23, 270, 214, 233, 275, 276, 16, 425, 426, 427), check)


def unresolved(*forbidden, rule):
    # A failed lookup also counts, even when the root stays byte-identical.
    paths = tuple(map(os.fsencode, forbidden))
    size = max(map(len, paths))+1

    def check(pid, number, args):
        if number in (2, 4, 6, 21, 89):  # open, stat, lstat, access, readlink
            address = args[0]
        elif number in (257, 262, 267, 269, 332, 437, 439):  # *at, statx, openat2
            address = args[1]
        else:
            return
        if address:
            raw = sample(pid, address, size)
            require(len(raw) == size or b"\0" in raw, "resolver-observation")
            name = raw.split(b"\0", 1)[0]
            require(not any(name == p or name.startswith(p+b"/") for p in paths), rule)

    return EntryAudit((2, 4, 6, 21, 89, 257, 262, 267, 269, 332, 437, 439), check)


def no_requests(observer):
    # No external services in the ordinary component trial. Local guard
    # pipes/socketpairs are internal; an outbound connection is not.
    def check(pid, number, args):
        if number in (425, 426, 427):
            raise Violation("unobserved-effect-io")
        if not observer.apps:
            # The runtime may consult local services before activity exec.
            return
        if number == 41:  # socket
            require(args[0] == socket.AF_UNIX, "effect-request-socket")
        if number == 42 or number == 44 and args[4]:  # connect or addressed sendto
            raise Violation("effect-external-request")
        if number in (46, 307):  # sendmsg, sendmmsg: require null msg_name
            count = 1 if number == 46 else args[2]
            require(count <= 1024, "effect-message-count")
            for i in range(count):
                require(sample(pid, args[1]+64*i, 8) == bytes(8), "effect-external-request")

    return EntryAudit((41, 42, 44, 46, 307, 425, 426, 427), check)


class MapperTimeout(EntryAudit):
    """Observe termination while the sender is stopped, before it can signal.

    A delayed waitpid alone cannot establish five seconds of live silence.
    Likewise, command exit after mapper death doesn't order the refusal.
    """

    def __init__(self, observer):
        self.observer = observer
        self.signals = {}
        self.refusal = None
        self.reaped = False
        super().__init__((1, 20, 62, 200, 234, 424), self.observe)

    def observe(self, pid, number, args):
        now = time.monotonic()
        obs = self.observer
        if number in (1, 20):  # write, writev; match the actual stderr pipe
            if self.refusal is not None or not args[2]:
                return
            command = obs.commands.get(obs.caller(pid))
            require(command is not None, "mapper-timeout-reap-order")
            output = os.stat(f"/proc/{pid}/fd/{ctypes.c_int(args[0]).value}")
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
        if number == 424:  # pidfd_send_signal
            fields = Path(f"/proc/{pid}/fdinfo/{args[0]}").read_text().splitlines()
            if f"Pid:\t{mapper.pid}" not in fields:
                return
            sig = args[1]
        else:  # kill (including killpg), tkill, tgkill
            target = ctypes.c_int(args[0]).value
            if target != mapper.pid and not (number == 62 and target == -mapper.group):
                return
            sig = args[2 if number == 234 else 1]
        if sig and not self.signals:
            state = Path(f"/proc/{mapper.pid}/stat").read_bytes().rsplit(b") ", 1)[1][:1]
            require(state in (b"R", b"S", b"D"), "mapper-timeout-not-live")
        if sig:
            self.signals.setdefault(sig, now)

    def verify(self, trial, command, mapper, limit):
        obs = self.observer
        code = obs.exits.get(mapper.pid)
        end = obs.exit_times.get(mapper.pid)
        first = min(self.signals.values(), default=None)

        def offset(at):
            return None if at is None else int((at - mapper.at)*1e6)

        # Log before judging so an inconclusive run still identifies the
        # actual bound, signal class and order without disclosing process IDs.
        trial.note("mapper-deadline", limitMs=int(limit*1000), exit=code,
                   forkToExecUs=-offset(obs.fork_times[mapper.pid]), signalUs=offset(first),
                   exitUs=offset(end), refusalUs=offset(self.refusal), reapedBeforeRefusal=self.reaped,
                   operatorExitUs=offset(obs.exit_times[command.proc.pid]))
        require(code is not None, "mapper-timeout-reap-order")
        require(code < 0, "mapper-timeout-exit")
        require(-code in self.signals, "mapper-timeout-signal")
        require(mapper.at+limit <= first <= end, "mapper-timeout-early")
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
        self.commands = {}
        self.initial = set()
        self.attaching = set()
        self.early_stop = set()
        self.exiting = set()
        self.exits = {}
        self.execs = []
        self.exec_times = {}
        self.fork_times = {}
        self.dispatch = None
        self.pending_dispatch = None
        self.reading = False
        self.allow_cli = False
        self.apps = []
        self.mappers = []
        self.racers = {}
        self.mapped = {}
        self.outputs = {}
        self.parents = {}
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

    def mapped_by(self, command, path, code=0):
        children = [m for m in self.mappers if self.caller(m.pid) == command.proc.pid]
        require(len(children) == 1, "mapper-caller")
        mapper, = children
        require(mapper.argv[1:] == [str(path)] and not mapper.scratch.exists(), "mapper-argv")
        self.stopped(mapper, code)
        if mapper.pid in self.mapped:
            require(self.mapped[mapper.pid] == b"", "mapper-reply")
            self.final_output(mapper, packed(dict(processVersion=1, input=dict(path=str(path)))))

    def check_no_reply(self, app, start):
        # The witness consumes exactly one start. Inspect residual bytes only
        # after the writer and receiver have both exited; never race a read.
        require(app.pid in self.exits and app.parent in self.exits and self.input_fd is not None,
                "host-channel")
        if stat.S_ISREG(os.fstat(self.input_fd).st_mode):
            require(os.pread(self.input_fd, len(start)+1, 0) == start, "host-reply")
        else:
            try:
                require(os.read(self.input_fd, 1) == b"", "host-reply")
            except BlockingIOError:
                raise Violation("host-channel-open") from None

    def delivery(self, expected, *, final=False):
        # The held witness has never touched stdin. Inspect the same pipe
        # before and after owner death, then consume it only after group exit.
        require(self.input_fd is not None, "delivery-channel")
        info = os.fstat(self.input_fd)
        if stat.S_ISREG(info.st_mode):
            require(os.pread(self.input_fd, len(expected)+1, 0) == expected, "delivery-cut")
            return
        queued, = struct.unpack("i", fcntl.ioctl(self.input_fd, termios.FIONREAD, bytes(4)))
        require(queued == len(expected), "delivery-cut")
        if final:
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
        return guards[0]

    def launch(self, pid):
        now, ms = time.monotonic(), wall()
        proc = Path("/proc") / str(pid)
        self.execs.append(pid)
        self.exec_times[pid] = now
        env = (proc / "environ").read_bytes().split(b"\0")[:-1]
        settings = dict(pair.decode().split("=", 1) for pair in env)
        argv = os.fsdecode((proc / "cmdline").read_bytes()).split("\0")[:-1]
        if MODE not in settings and argv[:1] != [str(self.handler)] and not (proc / "exe").samefile(self.handler):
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
        require(int(status["Umask"], 8) == 0o077 and not any(scratch.iterdir())
                and stat.S_IMODE(scratch.stat().st_mode) == 0o700, "scratch")
        require(app.group == pid and app.group != os.getpgrp(), "app-group")
        if mode == "activity" and self.watch_input:
            require(self.input_fd is None, "extra-host-channel")
            self.input_fd = os.open(proc / "fd/0", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            kind = os.fstat(self.input_fd).st_mode
            require(stat.S_ISFIFO(kind) or stat.S_ISREG(kind), "host-channel")
        if mode == self.wire_role and not self.writers:
            self.writers.add(pid)
        if pid in self.writers:
            # Pin the pipe inode without holding either endpoint open while
            # the engine works. Retain regular files across scratch unlink.
            flags = os.O_PATH if transport == "pipe" else os.O_RDONLY
            self.outputs[pid] = os.open(proc / "fd/1", flags | os.O_CLOEXEC)
            if transport == "file":
                require(os.fstat(self.outputs[pid]).st_size == 0, "initial-output")

    def event(self, pid, status):
        if not os.WIFSTOPPED(status):
            self.live.discard(pid)
            self.exiting.discard(pid)
            self.attaching.discard(pid)
            self.early_stop.discard(pid)
            self.audited.pop(pid, None)
            code = os.waitstatus_to_exitcode(status)
            self.exits[pid] = code
            self.exit_times[pid] = time.monotonic()
            if pid in self.commands:
                self.commands[pid].proc.returncode = code
            return
        require(pid not in self.exiting, "trace-continuation-lost")
        self.live.add(pid)
        sig, event = os.WSTOPSIG(status), status >> 16
        if pid in self.initial:
            require(sig == signal.SIGTRAP, "trace-start")
            self.initial.remove(pid)
            require(libc.ptrace(SETOPTIONS, pid, 0,
                                TRACE_FORK_VFORK_CLONE_EXEC | EXITKILL | TRACESYSGOOD | TRACESECCOMP) == 0,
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
        elif event == EVENT_SECCOMP:
            audit = self.audited.get(pid)
            require(audit is not None, "audit-unbound")
            _, info = syscall_stop(pid, True)
            require(info[3] in audit.numbers, "audit-syscall")
            audit.check(pid, info[3], info[4:10])
            sig = 0
        elif sig == (signal.SIGTRAP | 0x80):
            require(pid in self.writers, "unexpected-writer")
            op, info = syscall_stop(pid, False)
            if op == 1 and info[3] == 1 and info[4] == 1:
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
        observe = pid in self.writers
        if libc.ptrace(SYSCALL if observe else CONT, pid, 0, sig) != 0:
            # A sibling can already have ended the group. Keep this task
            # live until waitpid proves its death; no further stop is valid.
            require(ctypes.get_errno() == errno.ESRCH, "trace-continue")
            self.exiting.add(pid)

    def release_dispatch(self):
        # Never overlap two private reads. If the exec stop arrived during
        # an earlier read, let that observation finish first. The new image
        # cannot execute its initializer until the STARTED read succeeds.
        if self.pending_dispatch and not self.reading:
            app, worker = self.pending_dispatch
            self.pending_dispatch = None
            self.dispatch(app, worker)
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

    def stopped(self, app, code):
        require(self.exits.get(app.pid) == code and (self.direct or app.parent in self.exits),
                "app-and-reporter-exit")
        require(not Path(f"/proc/{app.pid}").exists(), "app-reap")
        require(group_gone(app.group), "group-exit")

    def close(self):
        # Cleanup after a failed assertion never counts as an observed exit.
        self.pending_dispatch = None
        for fd in self.outputs.values():
            os.close(fd)
        self.outputs.clear()
        if self.input_fd is not None:
            os.close(self.input_fd)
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
        self.capture_key = None
        self.pass_count = 0
        self.samples = []
        self.control = None
        self.unread = None
        self.pending = bytearray()
        self.out, self.err = bytearray(), bytearray()
        self.out_end = self.err_end = False
        self.input = memoryview(data)
        child = None
        if cuts or offer or clock is not None:
            self.control, child = socket.socketpair()
            env = {**env, CONTROL: str(child.fileno())}
            self.control.settimeout(WATCHDOG)
            arm = packed(dict(version=1, clockUnixMs=clock, cuts=list(offer or cuts)))
            if offer:
                require(not cuts and clock is None and child.fileno() > 2 and not audit, "release-arm")
                # Keep a copy of the receiving endpoint. After the process
                # exits, a silent consumer is distinguishable from no reader.
                self.unread = child.dup()
                self.offer = arm
                audit = unused_arm(self.unread)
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
            require(not observer.audited, "overlapping-audits")
            observer.audited[pid] = audit
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if pipe:
                os.set_blocking(pipe.fileno(), False)

    def pump(self):
        if self.input:
            with suppress(BlockingIOError):
                sent = os.write(self.proc.stdin.fileno(), self.input)
                self.input = self.input[sent:]
                if not self.input:
                    self.proc.stdin.close()
        if not self.out_end:
            self.out_end = receive(self.proc.stdout.fileno(), self.out, self.limit)
            if self.on_receipt is not None and self.ack is None and b"\n" in self.out:
                self.ack, self.receipt_ms = time.monotonic(), wall()
                self.on_receipt(self)
        if not self.err_end:
            self.err_end = receive(self.proc.stderr.fileno(), self.err, 65536)
        if not self.control_end:
            self.control_end = receive(self.control.fileno(), self.pending,
                                      65540 + VERIFICATION["maxTranscriptBytes"])
            require(not self.unread or not (self.control_end or self.pending), "release-control")
            require(not self.pending or self.cuts, "unexpected-hit")
            if self.unread and self.proc.returncode is not None and not self.observer.audited:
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
        self.close()
        require(not self.cuts and not self.pending, "missed-cut")
        return self.proc.returncode, bytes(self.out), bytes(self.err)

    def close(self):
        self.observer.commands.pop(self.proc.pid, None)
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr, self.control, self.unread):
            if pipe:
                pipe.close()
