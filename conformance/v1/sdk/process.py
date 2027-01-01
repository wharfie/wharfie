"""One trusted Linux runner at a time. Keep the group leader pinned until cleanup."""

import array
from contextlib import ExitStack, contextmanager
import ctypes
import fcntl
import hashlib
import os
from pathlib import Path
import resource
import select
import signal
import stat
import struct
import subprocess
import tempfile
import termios
import time

from wire import FRAME, STDOUT, Violation, decode, require


MODE = "WHARFIE_NATIVE_MODE"
SETTING = "WHARFIE_SETTING_WITNESS"
MAX_CAPTURE = STDOUT + 257 * 4
MAX_PROGRAM = 256 << 20
MAX_JOURNAL = 64 << 10


def supervise():
    # Also reap same-group helpers orphaned by an exiting leader.
    require(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, "subreaper")
    require(not children(), "runner-not-isolated")


def children():
    return {int(pid) for pid in Path("/proc/thread-self/children").read_text().split()}


def _bounded_files():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_CAPTURE + 1,) * 2)


def _native(fd, size):
    # A shebang can select an interpreter even with no PATH. Check the
    # kernel's loader too. Runtime closure still needs the packaging proof.
    header = os.pread(fd, 64, 0)
    require(len(header) == 64 and header[:7] == b"\x7fELF\x02\x01\x01"
            and struct.unpack_from("<H", header, 16)[0] in (2, 3)
            and struct.unpack_from("<H", header, 18)[0] == 62, "native-program")
    offset, = struct.unpack_from("<Q", header, 32)
    stride, count = struct.unpack_from("<HH", header, 54)
    require(stride == 56 and 0 < count <= 1024 and offset + count * stride <= size,
            "native-program")
    interpreter = False
    for i in range(count):
        kind, start, length = struct.unpack("<I4xQ16xQ", os.pread(fd, 40, offset + i * stride))
        if kind == 3:  # PT_INTERP
            require(not interpreter and start + length <= size and 2 <= length <= 128,
                    "program-loader")
            require(os.pread(fd, length, start) in (
                b"/lib64/ld-linux-x86-64.so.2\0", b"/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2\0"
            ), "program-loader")
            interpreter = True


@contextmanager
def stage(source, digest, *, self_test=False):
    """Destroy the compiler stage before opening the handler."""
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        target = Path(directory) / "program"
        _copy(source, target, digest)
        if not self_test:
            with target.open("rb") as file:
                _native(file.fileno(), target.stat().st_size)
        yield Program(target, digest, Witness(stack))


def _copy(source, target, digest):
    require(source.is_absolute() and source.resolve(strict=True) == source, "program-path")
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as reader, target.open("xb") as writer:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and info.st_uid == os.getuid() and not info.st_mode & 0o022
                and info.st_mode & stat.S_IXUSR
                and 0 < info.st_size <= MAX_PROGRAM, "program-file")
        hashed = hashlib.sha256()
        total = 0
        while block := reader.read(FRAME):
            total += len(block)
            require(total <= MAX_PROGRAM, "program-size")
            hashed.update(block)
            writer.write(block)
        require(total == info.st_size and hashed.hexdigest() == digest, "program-lock")
    target.chmod(0o500)


class Witness:
    """Pin the original files. Each call can only extend the checked prefix."""

    def __init__(self, stack):
        self.path = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        self.directory = os.open(self.path, flags | os.O_DIRECTORY)
        stack.callback(os.close, self.directory)
        self.files = {}
        for name in ("init", "entries", "destination", "helper"):
            fd = os.open(name, flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=self.directory)
            stack.callback(os.close, fd)
            self.files[name] = fd
        self.prefix = self.snapshot()

    def snapshot(self):
        require(os.path.samestat(os.fstat(self.directory), self.path.lstat()), "marker-directory")
        result = {}
        for name, fd in self.files.items():
            info = os.fstat(fd)
            linked = os.stat(name, dir_fd=self.directory, follow_symlinks=False)
            require(stat.S_ISREG(linked.st_mode) and info.st_nlink == 1
                    and os.path.samestat(info, linked), "marker-identity")
            raw = os.pread(fd, MAX_JOURNAL + 1, 0)
            require(len(raw) == info.st_size <= MAX_JOURNAL, "marker-bytes")
            result[name] = raw, info.st_ctime_ns
        return result

    def appended(self, current):
        added = {}
        for name, (data, changed) in current.items():
            prefix, original = self.prefix[name]
            require(data.startswith(prefix) and (data != prefix or changed == original),
                    "marker-prefix")
            suffix = data[len(prefix):]
            require(len(suffix) <= 4096 and (not suffix or suffix.endswith(b"\n")),
                    "marker-bytes")
            added[name] = [decode(line) for line in suffix.split(b"\n")[:-1]]
        return added


@contextmanager
def input_pipe(mode, sealed):
    if sealed is None:
        yield subprocess.DEVNULL if mode == "mapper" else subprocess.PIPE
        return
    # Make EOF deterministic: when the peer starts, the complete start
    # is already queued and there are no open writers.
    require(mode == "activity" and len(sealed) <= select.PIPE_BUF, "sealed-input")
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as pipe:
        with os.fdopen(writer, "wb", buffering=0) as out:
            require(out.write(sealed) == len(sealed), "sealed-input")
        yield pipe


class Program:
    def __init__(self, path, digest, witness):
        self.path = path
        self.digest = digest
        self.witness = witness
        self.last = None
        self.identity = self._identity()
        with path.open("rb") as file:
            require(hashlib.file_digest(file, "sha256").hexdigest() == digest, "stage-lock")

    def _identity(self):
        info = self.path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o500
                and info.st_uid == os.getuid(), "stage-permissions")
        return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns

    @contextmanager
    def run(self, mode, args=(), *, witness=None, regular=False, caller=None, sealed=None):
        env = {} if mode == "compiler" else {MODE: mode}
        if mode == "activity":
            env[SETTING] = str(witness)
        if mode == "cli":
            env["SDK_CLI_LABEL"] = "visible"
        with tempfile.TemporaryDirectory() as temp:
            cwd = Path(temp) if caller is None else caller
            if caller is None:
                require(stat.S_IMODE(cwd.stat().st_mode) == 0o700
                        and not any(cwd.iterdir()), "private-scratch")
            require(self._identity() == self.identity, "stage-changed")
            with (tempfile.TemporaryFile(dir=temp) as output, tempfile.TemporaryFile(dir=temp) as err,
                  input_pipe(mode, sealed) as source):
                proc = subprocess.Popen(
                    [str(self.path), *args], cwd=cwd, env=env,
                    stdin=source,
                    stdout=output if regular else subprocess.PIPE,
                    stderr=err if mode == "cli" else subprocess.DEVNULL,
                    start_new_session=True, close_fds=True, umask=0o077,
                    bufsize=0, preexec_fn=_bounded_files if regular else None,
                )
                try:
                    self.last = job = Job(proc, output if regular else None, err, mode)
                    yield job
                    require(proc.returncode is not None, "exit-unobserved")
                    require(not job.escaped, "escaped-helper")
                    require(not job.survivors, "group-exit")
                    require(not job.rewritten, "file-rewritten")
                    if SETTING not in env and os.path.lexists(cwd / "init"):
                        marker = cwd / "init"
                        info = marker.lstat()
                        require(stat.S_ISREG(info.st_mode) and info.st_size <= 128, "invalid-init")
                        job.early_init = marker.read_bytes()
                        raise Violation("early-init")
                    if mode in ("mapper", "compiler"):
                        require(not any(cwd.iterdir()), "preflight-write")
                    require(self._identity() == self.identity, "stage-changed")
                finally:
                    _reap(proc)
                    for stream in (proc.stdin, proc.stdout):
                        if stream is not None:
                            stream.close()
        require(not os.path.lexists(temp), "scratch-retained")


def _reap(proc):
    # waitid(WNOWAIT) leaves the group ID protected from reuse. Do not
    # signal the group after reaping its leader, even on an error path.
    until = time.monotonic() + 5
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait(timeout=5)
    reaped = {}
    escaped = set()
    while children():
        require(time.monotonic() < until, "reap-timeout")
        for pid in children():
            # Only our own unreaped children (including escaped helpers).
            try:
                if os.getpgid(pid) != proc.pid:
                    escaped.add(pid)
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            waited, status = os.waitpid(pid, os.WNOHANG)
            if waited:
                reaped[waited] = os.waitstatus_to_exitcode(status)
        time.sleep(0.001)
    return reaped, escaped


def _pending(stream):
    count = array.array("i", [0])
    fcntl.ioctl(stream.fileno(), termios.FIONREAD, count)
    return count[0]


class Job:
    def __init__(self, proc, output, err, mode):
        self.proc = proc
        self.pid = proc.pid
        self.output = output
        self.err = err
        self.data = bytearray()
        self.eof = False
        self.first_ms = None
        self.first_size = None
        self.last_ms = None
        self.rewritten = False
        self.survivors = set()
        self.escaped = set()
        self.expected = None
        self.request = None
        self.markers = None
        self.stderr = b""
        self.maximum = MAX_CAPTURE if mode == "activity" else FRAME + (4 if mode == "mapper" else 0)
        self.until = time.monotonic() + 5
        for stream in (proc.stdin, proc.stdout):
            if stream is not None:
                os.set_blocking(stream.fileno(), False)

    def alive(self):
        flags = os.WNOHANG | os.WEXITED | os.WNOWAIT
        return os.waitid(os.P_PID, self.pid, flags) is None

    def _tick(self):
        require(time.monotonic() < self.until, "watchdog")

    def wait_until(self, unix_ms):
        self._tick()
        time.sleep(max(0, min(1, unix_ms / 1000 - time.time())))

    def write(self, data, *, split=False, eof=False, pressure=False):
        """For fragmentation wait for kernel consumption, not a sleep between writes."""
        stream = self.proc.stdin
        pending = memoryview(data)
        while pending:
            self._tick()
            try:
                n = os.write(stream.fileno(), pending[:1] if split else pending)
            except BlockingIOError:
                select.select([], [stream], [], 0.01)
                continue
            except BrokenPipeError:
                raise Violation("incomplete-delivery") from None
            if pressure:
                # One nonblocking write to an empty pipe, no stdout credit.
                # The first write must hit the measured capacity and leave
                # another whole pipeful to transfer before we start draining.
                require(n == self.input_capacity and len(pending) >= n * 2, "input-pressure")
                pressure = False
            pending = pending[n:]
            if split:
                while _pending(stream):
                    self._tick()
                    require(self.alive() or not _pending(stream), "fragment-lost")
                    time.sleep(0.0001)
        if eof:
            stream.close()

    def restrict_pipe(self):
        self.input_capacity = fcntl.fcntl(self.proc.stdin, fcntl.F_SETPIPE_SZ, 4096)
        self.capacity = fcntl.fcntl(self.proc.stdout, fcntl.F_SETPIPE_SZ, 8192)
        require(self.capacity == 2 * select.PIPE_BUF, "pipe-capacity")

    def hold_pipe(self):
        # Allow separate header/body writes: the final partial page may
        # leave fewer than PIPE_BUF bytes free. A header alone never counts.
        while _pending(self.proc.stdout) <= self.capacity - select.PIPE_BUF:
            self._tick()
            require(self.alive(), "pressure-exit")
            time.sleep(0.001)
        require(self.alive(), "pressure-exit")

    def duplex(self, data):
        # Require consumption of the *whole* large control with the large
        # ready log still backpressured. A serial writer cannot make progress.
        self.write(data, pressure=True)
        while _pending(self.proc.stdin):
            self._tick()
            require(self.alive(), "pressure-exit")
            time.sleep(0.001)
        self.hold_pipe()

    def pending_input(self):
        # Keep the writer open through exit: Linux reports the unread
        # bytes even after the last reader has closed its end.
        return _pending(self.proc.stdin)

    def pending_output(self):
        self._tick()
        # Give the reader a chance to act on the incomplete frame. No
        # stdout credit is needed for the small cleanup and terminal pair.
        select.select([self.proc.stdout], [], [], 0.025)
        return _pending(self.proc.stdout)

    def observe_entry(self, witness, due):
        fd = witness.files["entries"]
        prefix = len(witness.prefix["entries"][0])
        self.entry_ms = self.empty_at_expiry = None
        while True:
            self._tick()
            before = time.time_ns() // 1_000_000
            row = os.pread(fd, 4097, prefix)
            if row.endswith(b"\n"):
                self.barrier = witness.snapshot()
                self.entry_ms = time.time_ns() // 1_000_000
                return
            if before >= due:
                self.empty_at_expiry = not row
                return
            # Keep observing output during entry, including an early terminal.
            if not self._read():
                time.sleep(0.001)

    def _read(self):
        self._tick()
        limit = min(self.maximum + 1 - len(self.data), 65536)
        if self.output is not None:
            block = os.pread(self.output.fileno(), limit, len(self.data))
        else:
            try:
                block = os.read(self.proc.stdout.fileno(), limit)
            except BlockingIOError:
                return False
            self.eof = not block
        self.data.extend(block)
        require(len(self.data) <= self.maximum, "capture-bound")
        if block:
            self.last_ms = time.time_ns() // 1_000_000
            if self.first_ms is None:
                self.first_ms = self.last_ms
                self.first_size = len(block)
        return bool(block)

    def await_frame(self, offset=0):
        while True:
            if len(self.data) >= offset + 4:
                size = int.from_bytes(self.data[offset:offset + 4], "big")
                require(1 <= size <= FRAME, "frame-length")
                if len(self.data) >= offset + 4 + size:
                    return offset + 4 + size
            if not self._read():
                require(not self.eof, "missed-cut")
                if not self.alive():
                    require(self._read(), "missed-cut")
                time.sleep(0.001)

    def finish(self, *, kill=False, helper=None):
        if kill:
            require(self.alive(), "missed-cut")
            os.killpg(self.pid, signal.SIGKILL)
        while self.alive():
            self._tick()
            if kill or not self._read():
                time.sleep(0.001)
        if not kill:
            self.survivors = children() - {self.pid}
        reaped, self.escaped = _reap(self.proc)
        self.reaped = reaped
        if helper is not None:
            require(reaped.get(helper) == -signal.SIGKILL, "helper-exit")
        # A transient EOF on a regular file is meaningless before group exit.
        while self._read():
            pass
        if self.output is not None:
            fd = self.output.fileno()
            self.rewritten = (os.fstat(fd).st_size != len(self.data)
                              or os.pread(fd, self.maximum + 1, 0) != self.data)
        else:
            require(self.eof, "stdout-end")
        if hasattr(self, "capacity") and not kill:
            require(len(self.data) > self.capacity, "pressure-size")
        self.stderr = os.pread(self.err.fileno(), 65537, 0)
        return self.proc.returncode, bytes(self.data), self.stderr
