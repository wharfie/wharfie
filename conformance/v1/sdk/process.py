"""One trusted Linux runner at a time. Keep the group leader pinned until cleanup."""

import array
from contextlib import contextmanager
import ctypes
import fcntl
import hashlib
import os
from pathlib import Path
import resource
import select
import signal
import stat
import subprocess
import tempfile
import termios
import time

from wire import FRAME, STDOUT, Violation, require


MODE = "WHARFIE_NATIVE_MODE"
SETTING = "WHARFIE_SETTING_WITNESS"
MAX_CAPTURE = STDOUT + 257 * 4
MAX_PROGRAM = 256 << 20


def supervise():
    # Also reap same-group helpers orphaned by an exiting leader.
    require(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, "subreaper")
    require(not children(), "runner-not-isolated")


def children():
    return {int(pid) for pid in Path("/proc/thread-self/children").read_text().split()}


def _bounded_files():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_CAPTURE + 1,) * 2)


def stage(source, target, digest):
    """Copy a checked regular file into a fresh, private, single-program stage."""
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
    return Program(target, digest)


class Program:
    def __init__(self, path, digest):
        self.path = path
        self.digest = digest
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
    def run(self, mode, args=(), *, witness=None, regular=False, caller=None):
        env = {} if mode == "compiler" else {MODE: mode}
        if mode == "activity":
            env[SETTING] = str(witness)
        if mode == "cli":
            env["SDK_CLI_LABEL"] = "visible"
        with tempfile.TemporaryDirectory(dir=self.path.parent) as temp:
            cwd = Path(temp) if caller is None else caller
            if caller is None:
                require(stat.S_IMODE(cwd.stat().st_mode) == 0o700
                        and not any(cwd.iterdir()), "private-scratch")
            require(self._identity() == self.identity, "stage-changed")
            with tempfile.TemporaryFile(dir=temp) as output, tempfile.TemporaryFile(dir=temp) as err:
                proc = subprocess.Popen(
                    [str(self.path), *args], cwd=cwd, env=env,
                    stdin=subprocess.DEVNULL if mode == "mapper" else subprocess.PIPE,
                    stdout=output if regular else subprocess.PIPE,
                    stderr=err if mode == "cli" else subprocess.DEVNULL,
                    start_new_session=True, close_fds=True, umask=0o077,
                    bufsize=0, preexec_fn=_bounded_files,
                )
                try:
                    job = Job(proc, output if regular else None, err, mode)
                    yield job
                    require(proc.returncode is not None, "exit-unobserved")
                    require(not (cwd / "init").exists(), "early-init")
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
    while children():
        require(time.monotonic() < until, "reap-timeout")
        for pid in children():
            # Only our own unreaped children (including escaped helpers).
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            waited, status = os.waitpid(pid, os.WNOHANG)
            if waited:
                reaped[waited] = os.waitstatus_to_exitcode(status)
        time.sleep(0.001)
    return reaped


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

    def write(self, data, *, split=False, eof=False):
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
            pending = pending[n:]
            if split:
                while _pending(stream):
                    self._tick()
                    require(self.alive() or not _pending(stream), "fragment-lost")
                    time.sleep(0.0001)
        if eof:
            stream.close()

    def restrict_pipe(self):
        self.capacity = fcntl.fcntl(self.proc.stdout, fcntl.F_SETPIPE_SZ, 4096)

    def hold_pipe(self):
        # Deliver no read credit until actual output is queued. The checked
        # reply must also be larger than the measured capacity.
        while not _pending(self.proc.stdout):
            self._tick()
            require(self.alive(), "pressure-exit")
            time.sleep(0.001)
        time.sleep(0.05)
        require(self.alive(), "pressure-exit")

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
        if self.first_ms is None and len(self.data) >= 4 + int.from_bytes(self.data[:4], "big"):
            self.first_ms = time.time_ns() // 1_000_000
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
            if not self._read():
                time.sleep(0.001)
        if not kill:
            require(children() == {self.pid}, "group-exit")
        reaped = _reap(self.proc)
        if helper is not None:
            require(reaped.get(helper) == -signal.SIGKILL, "helper-exit")
        # A transient EOF on a regular file is meaningless before group exit.
        while self._read():
            pass
        if self.output is not None:
            fd = self.output.fileno()
            require(os.fstat(fd).st_size == len(self.data)
                    and os.pread(fd, self.maximum + 1, 0) == self.data, "file-rewritten")
        else:
            require(self.eof, "stdout-end")
        if hasattr(self, "capacity"):
            require(len(self.data) > self.capacity, "pressure-size")
        return self.proc.returncode, bytes(self.data), os.pread(self.err.fileno(), 65537, 0)
