"""Physical leg of the M1 process proof. No store, operator or synthetic history."""
from contextlib import contextmanager
import ctypes
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from verify import frame, make_start
from contract import MIB, SCHEDULES, canonical, decoded, fingerprint, require, sha
from oracle import wire_bytes
from processes import EntryAudit, NoRequests, compose, libc, sample
from schedules import Transcripts
from trial import Trial, build
from wire import pressure, variant
from private_facts import attached_exit


WIRE = SCHEDULES["probes"]["wire-01"]


def config(root, consumer="plain", handler="handler"):
    go = subprocess.check_output(["go", "version"], text=True).strip()
    program = root / consumer
    return build(SimpleNamespace(engine="blood", go=go, release=True, program=program,
                                 instrumented=consumer != "plain",
                                 reader=program, handler=root / handler, schema="guard-probe",
                                 runtime_lock=HERE / "lib/package.blood",
                                 loader_lock=HERE / "workspace.blood"))


@contextmanager
def trial(options, name):
    with tempfile.TemporaryDirectory(prefix="guard-") as base:
        t = Trial(options, Path(base), "timer-replay-01", name, "check", None)
        t.write("A")
        obs = t.observer
        files = Transcripts(t)
        try:
            yield t, files
            require(not obs.live and not obs.commands and not obs.io_stops, "unreaped")
            require(not obs.mappers and not obs.cli, "role")
            t.verify_stage()
        finally:
            files.close()
            obs.close()


# Everything but KILL and STOP, with the two signals glibc keeps for itself.
CATCHABLE = set(range(1, 65)) - {signal.SIGKILL, signal.SIGSTOP}
# ptrace reports an exec with SIGTRAP, so the observer needs it unblocked.
WITHHELD = CATCHABLE - {signal.SIGTRAP}
# Blood 0.0.30 installs its own crash handlers for these at startup, so the
# worker and the guard no longer ignore them. An exec clears the handlers.
FAULTS = {signal.SIGILL, signal.SIGTRAP, signal.SIGABRT, signal.SIGBUS, signal.SIGFPE, signal.SIGSEGV}


@contextmanager
def signals_withheld():
    """Start the next command with every signal it could inherit withheld."""
    child = EntryAudit.child
    ignore = (ctypes.c_ulong * 4)(int(signal.SIG_IGN))  # handler, flags, restorer, mask
    mask = ctypes.c_ulong(sum(1 << sig-1 for sig in WITHHELD))

    def start(audit):
        # In the new process only, and after Popen has reset SIGPIPE. Raw
        # rt_sigaction and rt_sigprocmask: libraries refuse 32 and 33.
        if (any(libc.syscall(13, int(sig), ignore, None, 8) for sig in CATCHABLE)
                or libc.syscall(14, int(signal.SIG_SETMASK), ctypes.byref(mask), None, 8)):
            os._exit(124)
        child(audit)

    EntryAudit.child = start
    try:
        yield
    finally:
        EntryAudit.child = child


def signal_state(pid):
    """All blocked and all ignored signals."""
    state = dict(row.split(":", 1) for row in Path(f"/proc/{pid}/status").read_text().splitlines())
    return tuple({n for n in range(1, 65) if int(state[key], 16) >> n-1 & 1} for key in ("SigBlk", "SigIgn"))


def guard_image(t, pid):
    proc = Path(f"/proc/{pid}")
    require((proc / "exe").samefile(t.stage / "engine") and
            (proc / "environ").read_bytes() == b"", "clean-exec")
    for num in range(3):
        require(os.readlink(proc / f"fd/{num}") == "/dev/null", "operator-stream")
    require(os.getsid(pid) == pid, "guard-session")
    fd = os.open(proc / "fd/6", os.O_RDONLY)
    try:
        require(fcntl.fcntl(fd, fcntl.F_GET_SEALS) == 15 and
                sha(os.read(fd, 256*MIB+1)) == t.build.locks["handler"]["sha256"],
                "sealed-image")
    finally:
        os.close(fd)


class Release(EntryAudit):
    """Observe the actual one-shot pipe, independently of application fork."""

    def __init__(self, t, instrumented):
        self.obs = t.observer
        self.size = 9 if instrumented else 8
        self.guard = self.pipe = self.entered = self.accepted = None
        super().__init__((1,), self.write)

    def write(self, pid, number, args):
        obs = self.obs
        owner = obs.commands.get(obs.caller(pid))
        if not owner:
            return
        fd, addr, n = args[:3]
        if obs.parents.get(pid) == owner.proc.pid and fd == 9 and n == 1 and sample(pid, addr, 1) == b"R":
            require(self.guard is None and owner.ack is not None and not obs.apps, "single-ready")
            self.guard = pid
            self.pipe = os.readlink(f"/proc/{pid}/fd/8")
            require(self.pipe.startswith("pipe:"), "release-pipe")
        if pid != owner.proc.pid or not self.pipe or os.readlink(f"/proc/{pid}/fd/{fd}") != self.pipe:
            return
        self.entered = time.monotonic_ns()
        require(n == self.size and self.accepted is None and not obs.apps,
                "single-release")
        self.since = int.from_bytes(sample(pid, addr, 8))
        require(owner.ack*1e9 <= self.since <= self.entered, "release-time")

        def accepted(count):
            require(count == self.size, "release-count")
            self.accepted = time.monotonic_ns()

        # compose/combine gives this check and LaunchAudit the same return.
        return accepted

    def confirm(self, app, facts):
        grant = self.obs.release_info[app.pid]
        upper = int(facts["grantUpper"])
        require(self.accepted and self.guard == app.parent and self.entered <= self.obs.releases[app.pid]*1e9
                and int(facts["released"]) == grant.grant_ns == self.since
                and grant.upper <= grant.received <= upper/1e9 <= self.obs.creations[app.pid]
                and self.since <= upper < self.since+500_000_000, "release-origin")


def launch(t, start, *, audit=None, offer=False, cuts=(), argv=()):
    obs = t.observer
    release = Release(t, t.build.instrumented)

    def fork(owner):
        guard_image(t, obs.guards[owner.proc.pid])
        require(not (t.witness / "init").stat().st_size and not obs.apps, "early-entry")

    def dispatch(app, owner):
        grant, = owner.releases
        require(app.parent in obs.exec_times and app.at > obs.exec_times[app.parent]
                and obs.parents[app.parent] == owner.proc.pid and obs.release_info[app.pid] is grant
                and grant.attempt == start["attemptId"] and grant.digest == sha(frame(body)),
                "prepared-parent")
        # Still at the exec stop. The guard ignores several signals and can
        # inherit more, blocked or ignored. None of that may reach the handler.
        require(signal_state(app.pid) == (set(), set()), "handler-signals")

    obs.check_start = fork
    obs.dispatch = dispatch
    keys = [t.key("capture-before-cleanup", 2, start["attemptId"])] if offer else []
    body = canonical(start)
    cmd = t.command("worker", argv=list(argv), data=body, audit=compose(audit, release), offer=keys, cuts=cuts)
    require(cmd.probe_digest == sha(body) and not hasattr(cmd, "epoch"), "standalone-probe")
    cmd.release = release
    cmd.on_receipt = lambda c: require(c.out.startswith(b"ready\n"), "probe-start")
    return cmd


def evidence(fd, raw, sent):
    with open(f"/proc/self/fd/{fd}", "rb", buffering=0) as f:
        require(f.read(len(raw)+1) == raw, "original-transcript")
        facts = decoded(os.getxattr(f.fileno(), "user.wharfie.guard"))
        require(facts["sent"] == sent and facts["received"] == len(raw)-sent and
                facts["sha256"] == sha(raw) and not facts["truncated"], "actual-counts")
        return facts


def journal(t, start, app, reply):
    raw = frame(canonical(start)) + reply
    entry = dict(activityId=start["activityId"], attemptId=start["attemptId"])
    require((t.witness / "wire").read_bytes() == raw and
            (t.witness / "synced").read_bytes() == b"\x01" and
            (t.witness / "entries").read_bytes() == canonical(entry)+b"\n" and
            (t.witness / "init").read_bytes() == canonical(dict(pid=app.pid))+b"\n",
            "physical-entry")
    return raw


def ordinary(t, start, index=0):
    result = fingerprint(t.path, "A")
    if index:
        result = dict(original=result, current=fingerprint(t.path, "B"), stable=False)
    return frame(canonical(dict(attemptId=start["attemptId"], protocol=start["protocol"],
                                protocolVersion=1, sequence=1, type="completed", result=result)))


def wire(options, name):
    with trial(options, name) as (t, files):
        index = 2 if name == "verify" else 0
        start = make_start(t.ids, t.path, index)
        if index:
            start["input"] = fingerprint(t.path, "A")
            t.write("B")
        if name == "large-start":
            start["input"]["payload"] = "x"*850000
        obs = t.observer
        fragmented = name in WIRE["directStdout"]
        malformed = name in WIRE["malformed"]["trials"]
        expected = (wire_bytes(name, t.path, start["attemptId"])
                    if fragmented or malformed or name in WIRE["failures"]["trials"]
                    else ordinary(t, start, index))
        if fragmented:
            for part in range(3):
                (t.witness / f"pause-{part}").touch()
        effects = NoRequests(t, guard_only=True) if name.startswith("effect-request") else None
        # Only the linked variants lock Go's exec thread. Ordinary capture
        # and verify use the driver's all-thread channel observation.
        variant_run = getattr(options, "handler_variant", None)
        if variant_run:
            obs.expect_stdout("activity", expected)
        offer = name == "capture" and not options.instrumented
        cmd = launch(t, start, audit=compose(files, effects), offer=offer)
        if fragmented:
            for part in range(3):
                obs.wait(lambda: (t.witness / "fragments").stat().st_size == part+1,
                         time.monotonic()+5, "partial-frame")
                require(obs.writes == [(1, 1), (3, 3), (1, 1)][:part+1] and
                        obs.apps[0].pid in obs.live, "fragment-order")
                (t.witness / f"pause-{part}").unlink()
        code, out, err = cmd.finish()
        require(code == (10 if malformed else 0) and out == b"ready\n" and not err,
                f"{name}: owner={code}, children={sorted(obs.exits.values())}, stderr={len(err)}")
        if offer:
            require(cmd.unread is None and not cmd.pending, "release-arm")
            print("plain capture: offered the valid arm, no control operations, full arm still queued", flush=True)
        app, = obs.apps
        exit_code = WIRE["malformed"]["trials"][name]["exit"] if malformed else 0
        if variant_run:
            obs.check_stdout(app, exit_code)
        else:
            obs.stopped(app, exit_code)
            obs.ordinary_output(app, expected)
        obs.check_no_reply(app, frame(canonical(start)))
        require(not app.scratch.exists() and not list(t.root.iterdir()), "ordinary-cleanup")
        raw = journal(t, start, app, expected)
        fd = files.match(app, raw)
        facts = evidence(fd, raw, len(raw)-len(expected))
        cmd.release.confirm(app, facts)
        require(os.fstat(fd).st_nlink == 0 and facts["pid"] == app.pid and
                facts["status"] == exit_code << 8 and facts["group"] and facts["ended"]
                and facts["cleaned"] and facts["eligible"] == (not malformed), "exit-bindings")
        if effects:
            effects.check_guard(raw)
            require(attached_exit(fd, app, raw, rejected=True), "guard-request-receipt")
            require(obs.writes == [(len(expected), len(expected))] and
                    t.path.read_bytes() == b"alpha\n" and not t.other.exists(), "pair")
        if malformed:
            require(obs.exit_times[app.parent] <= obs.first_write[app.pid]+5, "group-shutdown")
        if name == "helper":
            child, = obs.helpers
            require(facts["adopted"] == facts["killed"] == 1 and
                    obs.exits[child.pid] == -9 and child.parent == app.pid and
                    app.at < child.at < obs.exit_times[app.pid] <= obs.exit_times[child.pid],
                    "surviving-helper")
        if name == "backpressure":
            require(pressure(obs), "short-write")
        print(f"{options.program.name} {name}: eligible={facts['eligible']} exit={exit_code} "
              f"sent={facts['sent']} accepted={facts['received']} "
              f"writes={len(obs.writes) if variant_run else 'all-threads'} EOF, reaped, cleaned", flush=True)


def wire_cases(root):
    cases = [*WIRE["directStdout"], *WIRE["failures"]["trials"], *WIRE["malformed"]["trials"]]
    require(len(cases) == len(set(cases)) == 21, "wire-inventory")
    locked = {}
    for consumer in ["plain", "probe"]:
        options = config(root, consumer)
        print("::notice title=Guard pins::", consumer, options.go, options.locks["handler"],
              options.descriptor_hash, flush=True)
        for name in ["capture", "verify", "large-start"]:
            wire(options, name)
        with tempfile.TemporaryDirectory() as binaries:
            for name in cases:
                item = variant(options, Path(binaries), name)
                digest = item.locks["handler"]["sha256"]
                if options.instrumented:
                    require(locked[name] == digest, "variant-drift")
                else:
                    locked[name] = digest
                    print("variant", name, digest, flush=True)
                wire(item, name)


if __name__ == "__main__":
    wire_cases(Path(sys.argv[1]))
