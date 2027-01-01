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
import hashlib
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import time

from contract import (VERIFICATION, WATCHDOG, Violation, decoded, integer,
                      packed, require, same, sha)

libc = ctypes.CDLL(None, use_errno=True)
TRACEME, CONT, SETOPTIONS, GETEVENTMSG = 0, 7, 0x4200, 0x4201
TRACE_FORK_VFORK_CLONE_EXEC = 2 | 4 | 8 | 16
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


class Observer:
    def __init__(self, handler, witness, digest):
        require(libc.prctl(36, 1, 0, 0, 0) == 0, "subreaper")
        self.handler = handler
        self.handler_paths = {str(handler)}
        self.witness = witness
        self.digest = digest
        self.live = set()
        self.commands = {}
        self.initial = set()
        self.exits = {}
        self.execs = []
        self.apps = []
        self.mappers = []
        self.helpers = []
        self.cli = []
        self.exit_times = {}
        self.direct = False
        self.wire_role = self.expected_stdout = None
        self.written = 0
        self.writers = set()
        self.writing = {}
        self.writes = []
        self.output_file = None

    def expect_stdout(self, role, raw):
        require(role in ("activity", "mapper") and len(raw) <= 1048580
                and self.wire_role is None, "stdout-recipe")
        self.wire_role, self.expected_stdout = role, raw

    def check_stdout(self, app):
        require(self.writers == {app.pid} and app.pid in self.exits
                and not self.writing and self.written == len(self.expected_stdout), "stdout-eof")

    def launch(self, pid):
        now, ms = time.monotonic(), wall()
        proc = Path("/proc") / str(pid)
        self.execs.append(pid)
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
            self.apps.append(app)
        else:
            require(os.readlink(proc / "fd/0") == "/dev/null", "mapper-stdin")
            self.mappers.append(app)
        require(settings == expected and len(env) == len(expected), "handler-env")
        require(sorted(p.name for p in (proc / "fd").iterdir()) == ["0", "1", "2"]
                and os.readlink(proc / "fd/2") == "/dev/null", "handler-fds")
        require(int(status["Umask"], 8) == 0o077 and not any(scratch.iterdir())
                and stat.S_IMODE(scratch.stat().st_mode) == 0o700, "scratch")
        require(app.group == pid and app.group != os.getpgrp(), "app-group")
        if mode == self.wire_role and not self.writers:
            self.writers.add(pid)
            if transport == "file":
                # The guard can unlink its scratch before the next inspection.
                self.output_file = (proc / "fd/1").open("rb", buffering=0)
                require(os.fstat(self.output_file.fileno()).st_size == 0, "initial-output")

    def event(self, pid, status):
        if not os.WIFSTOPPED(status):
            self.live.discard(pid)
            code = os.waitstatus_to_exitcode(status)
            self.exits[pid] = code
            self.exit_times[pid] = time.monotonic()
            if pid in self.commands:
                self.commands[pid].proc.returncode = code
            return
        self.live.add(pid)
        sig, event = os.WSTOPSIG(status), status >> 16
        if pid in self.initial:
            require(sig == signal.SIGTRAP, "trace-start")
            self.initial.remove(pid)
            require(libc.ptrace(SETOPTIONS, pid, 0,
                                TRACE_FORK_VFORK_CLONE_EXEC | EXITKILL | TRACESYSGOOD) == 0,
                    "trace-options")
            self.launch(pid)
            sig = 0
        elif event in (1, 2, 3):
            child = ctypes.c_ulong()
            require(libc.ptrace(GETEVENTMSG, pid, 0, ctypes.byref(child)) == 0, "trace-fork")
            if child.value not in self.exits:
                self.live.add(child.value)
            sig = 0
        elif event == 4:
            self.launch(pid)
            sig = 0
        elif sig == (signal.SIGTRAP | 0x80):
            # Linux ptrace_syscall_info: u8 op, union at offset 24. Only
            # inspect the pinned native fixture's write(1) on its locked thread.
            info = (ctypes.c_uint64 * 12)()
            require(libc.ptrace(GET_SYSCALL_INFO, pid, ctypes.sizeof(info),
                                ctypes.byref(info)) >= 32, "syscall-info")
            op = info[0] & 255
            require(pid in self.writers, "unexpected-writer")
            if op == 1 and info[3] == 1 and info[4] == 1:
                self.writing[pid] = info[5], info[6]
            elif op == 2 and pid in self.writing:
                address, requested = self.writing.pop(pid)
                size = ctypes.c_int64(info[3]).value
                self.writes.append((requested, size))
                if size > 0:
                    # At syscall exit the writer is still stopped with its
                    # immutable slice live. Compare just the accepted prefix;
                    # never drain, hold or substitute the engine's endpoint.
                    end = self.written + size
                    require(size <= requested and end <= len(self.expected_stdout), "extra-stdout")
                    with Path(f"/proc/{pid}/mem").open("rb", buffering=0) as memory:
                        require(os.pread(memory.fileno(), size, address)
                                == self.expected_stdout[self.written:end], "stdout-bytes")
                    self.written = end
            sig = 0
        elif sig == signal.SIGSTOP:
            sig = 0  # kernel attach stop for a new descendant
        if libc.ptrace(SYSCALL if pid in self.writers else CONT, pid, 0, sig) != 0:
            # A sibling can already have taken a fatal group signal.
            require(ctypes.get_errno() == 3, "trace-continue")

    def pump(self):
        for _ in range(256):
            try:
                pid, status = os.waitpid(-1, os.WNOHANG | 0x40000000)  # __WALL
            except ChildProcessError:
                break
            if not pid:
                break
            self.event(pid, status)
        for command in list(self.commands.values()):
            command.pump()

    def wait(self, predicate, end, rule="watchdog"):
        while True:
            self.pump()
            require(time.monotonic() <= end, rule)
            if predicate():
                return
            time.sleep(.0001 if self.writers & self.live else .001)

    def stopped(self, app, code):
        require(self.exits.get(app.pid) == code and (self.direct or app.parent in self.exits),
                "app-and-reporter-exit")
        require(not Path(f"/proc/{app.pid}").exists(), "app-reap")
        try:
            os.killpg(app.group, 0)
        except ProcessLookupError:
            return
        raise Violation("group-exit")

    def close(self):
        # Cleanup after a failed assertion never counts as an observed exit.
        if self.output_file is not None:
            self.output_file.close()
        for cmd in list(self.commands.values()):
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

    def __init__(self, observer, argv, env, *, cuts=(), clock=None, data=b"", limit=65537):
        self.observer = observer
        self.argv = argv
        self.limit = limit
        self.cuts = list(cuts)
        self.capture_key = None
        self.pass_count = 0
        self.samples = []
        self.control = None
        self.pending = bytearray()
        self.out, self.err = bytearray(), bytearray()
        self.out_end = self.err_end = False
        self.input = memoryview(data)
        child = None
        if cuts or clock is not None:
            self.control, child = socket.socketpair()
            env = {**env, CONTROL: str(child.fileno())}
            self.control.settimeout(WATCHDOG)
            self.control.sendall(packed(dict(version=1, clockUnixMs=clock, cuts=list(cuts))))
            self.control.setblocking(False)
        self.control_end = self.control is None
        self.begin, self.unix_ms = time.monotonic(), wall()
        try:
            self.proc = subprocess.Popen(
                argv, env=env, start_new_session=True, preexec_fn=traced_child,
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
        if not self.err_end:
            self.err_end = receive(self.proc.stderr.fileno(), self.err, 65536)
        if not self.control_end:
            self.control_end = receive(self.control.fileno(), self.pending,
                                       65540 + VERIFICATION["maxTranscriptBytes"])
            require(not self.pending or self.cuts, "unexpected-hit")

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
        if key["case"] == "admission-01" and key["epoch"] is None:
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
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr, self.control):
            if pipe:
                pipe.close()
