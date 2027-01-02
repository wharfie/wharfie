"""Independent Linux role checks. Only this external consumer imports the judge."""
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager
from ctypes import c_int
import errno
import fcntl
from multiprocessing import get_context
import os
from pathlib import Path
import signal
import stat
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace


def redacted_failure(kind, failure, trace):
    # Never format the exception, its context, source lines or replay data.
    # TimeoutExpired embeds argv; OSError may contain a private filename.
    if issubclass(kind, sp.TimeoutExpired):
        reason = "subprocess timeout"
    elif issubclass(kind, OSError):
        reason = "system error"
    else:
        lines = []
        while trace:
            if trace.tb_frame.f_code.co_filename == __file__:
                lines.append(str(trace.tb_lineno))
            trace = trace.tb_next
        reason = "check failed at " + ":".join(lines)
    print("Blood roles:", reason, file=sys.stderr)


if __name__ == "__main__":
    sys.excepthook = redacted_failure


HERE = Path(__file__).resolve().parent
DRIVER = HERE.parents[2] / "conformance/v1/driver"
sys.path.insert(0, str(DRIVER))
from contract import (MANIFEST, SCHEDULES, TRIALS, Violation, canonical, inventory, measured,
                      packed, read, require, sha)
from oracle import wire_bytes
from processes import (PATH_AT, PATH_FD, SIGNAL_CALLS, EntryAudit, MapperTimeout, accepted_bytes,
                       buffers, compose, group_gone, sample, signal_target, unresolved)
from trial import SENTINEL, contents, fresh

PROBE, WITNESS, FIXTURE = map(Path, sys.argv[1:4])
SPEC = SCHEDULES["probes"]["mapper-01"]
FAULTS = SCHEDULES["probes"]["wire-01"]["mapperFaults"]["trials"]
PREFIX = ["check" if a == "N" else a for a in MANIFEST["commands"]["start"][:-1]]
CONTROLS = {"WHARFIE_SETTING_OTHER": "secret", "WHARFIE_NATIVE_UNUSED": "secret",
            "WHARFIE_TEST_PRIVATE": "secret", "WHARFIE_DATA_ROOT_EXTRA": "ordinary"}
PRIVATE_OPERAND = "private-operand-sentinel"
STAMP_BYTES = 16  # two big-endian monotonic nanosecond samples in one pipe write


def go_version(handler):
    output = sp.check_output(["go", "version", "-m", handler], stderr=sp.PIPE, text=True)
    return output.splitlines()[0].split()[-1]


def locks():
    # Compare source inputs with the isolated compiler workspace. No judge,
    # test driver, SDK, fixture or build tools linked into the engine.
    dest = PROBE.parent / "roles"
    files = {}
    for directory, src in (("codec", HERE.parent/"codec/lib"), ("stage", HERE.parent/"stage/lib"),
                           ("lib", HERE/"lib"), ("probe", HERE/"probe"), ("", HERE)):
        for p in src.iterdir() if directory else [src/"workspace.blood"]:
            key = Path(directory) / p.name
            require(p.is_file() and p.read_bytes() == (dest/key).read_bytes(), "archived-input")
            files[str(key)] = measured(p)
    runtime = sha(canonical(dict(files=files, blood="c28f09053cb2fdabfd3bd6ee6aa8222ad3614309")))
    loader = sha(canonical({k: v for k, v in files.items() if k.startswith(("lib/", "stage/"))}))
    print("Blood", measured(PROBE)["sha256"], "runtime", runtime, "loader", loader)
    return dict(runtime=runtime, loader=loader)


def config(handler, variant=None):
    # Same source and payload locks as trial.build / wire.variant. This
    # process-only proof has no reader, verifier, store or worker executable.
    d = read(MANIFEST["descriptor"])
    d["engine"] = "blood"
    if variant == "invalid-image":
        source = measured(handler)["sha256"]
        deps = sha(canonical([]))
    elif handler == FIXTURE:
        source = measured(HERE/"fixture.c")["sha256"]
        deps = sha(canonical({"compiler": "clang-18", "libc": "glibc"}))
    else:
        version = go_version(handler)
        require(version == GO and GO.startswith("go"), "witness-toolchain")
        deps = sha(canonical(dict(stdlib=version, cgo=False, modules=[])))
        witness = measured(DRIVER/"witness.go")
        source = sha(canonical(dict(witness=witness, variant=variant))) if variant else witness["sha256"]
    d["inputs"].update(source=source, dependencies=deps, **LOCKS)
    d["payloads"] = dict(engine=measured(PROBE), handler=measured(handler))
    print("handler", variant or ("fixture" if handler == FIXTURE else "ordinary"),
          d["payloads"]["handler"]["sha256"])
    return SimpleNamespace(program=PROBE, handler=handler, engine="blood", schema="roles-probe",
                           descriptor=d, locks=d["payloads"], descriptor_hash=sha(canonical(d)))


@contextmanager
def trial(build, case, label):
    print(f"{case} {label}")
    with fresh(build, case, label) as t:
        before = contents(t.root), contents(t.witness)
        obs = t.observer
        original = obs.launch

        def launch(pid):
            original(pid)  # The real driver's digest, cwd, umask, env, fd and group checks.
            if len(obs.execs) == 1:
                return
            proc = Path(f"/proc/{pid}")
            with (proc/"exe").open("rb") as image:
                require(fcntl.fcntl(image, fcntl.F_GET_SEALS) & 15 == 15, "unsealed-image")
                require(stat.S_IMODE(os.fstat(image.fileno()).st_mode) == 0o500, "image-mode")
            require(sorted(p.name for p in (proc/"fd").iterdir()) == ["0", "1", "2"], "extra-fd")
            if obs.cli:
                env = (proc/"environ").read_bytes().split(b"\0")[:-1]
                require(sorted(env) == sorted([b"WHARFIE_NATIVE_MODE=cli", b"WHARFIE_DATA_ROOT_EXTRA=ordinary",
                                              b"OPERATOR_SENTINEL=private-witness-sentinel"]), "cli-controls")

        obs.launch = launch
        yield t
        require(before == (contents(t.root), contents(t.witness)), "private-mutation")
        require(not obs.apps and not obs.helpers, "activity-launch")


def no_lookup(t, suffix=()):
    # Keep the driver's cwd/dirfd audit. Check the raw operands first: an
    # exact 4096-byte argument needs 4097 bytes including its terminator,
    # even when Linux itself rejects the lookup as too long.
    guard = unresolved(t.root, t.path, t.other, rule="unexpected-root-or-input-lookup")
    paths = {os.fsencode(p) for p in suffix if os.path.isabs(p)}
    if not paths:
        return guard
    bound = max(map(len, paths)) + 1

    def check(pid, number, args):
        if number not in PATH_FD:
            if number in (82, 86):  # rename, link
                names = (0, 1)
            elif number in (264, 265, 316):  # renameat*, linkat
                names = (1, 3)
            elif number == 266:  # symlinkat destination
                names = (2,)
            else:
                names = (int(number in PATH_AT or number in (88, 254)),)
            for index in names:
                if args[index]:
                    raw = sample(pid, args[index], bound).split(b"\0", 1)[0]
                    require(raw not in paths, "operand-lookup")
        return guard.check(pid, number, args)

    return EntryAudit(guard.numbers, check)


def lookup_control(audit, hits):
    # Only the two deliberately offending fixture runs may continue after
    # this specific rejection. Require the actual mapper PID after cleanup.
    def check(pid, number, args):
        try:
            return audit.check(pid, number, args)
        except Violation as error:
            if error.args != ("operand-lookup",):
                raise
            hits.append((pid, number))

    return EntryAudit(audit.numbers, check)


def cli(build, label, argv, expected):
    with trial(build, "cli-01", label) as t:
        cmd = t.command("cli", argv=argv, data=b"ping\n" if label == "passthrough" else b"",
                        overrides=CONTROLS, offer=[{"version": 1}], audit=no_lookup(t))
        require(cmd.finish() == expected, "cli-streams-status")
        obs = t.observer
        require(obs.execs == [cmd.proc.pid, cmd.proc.pid] and not obs.mappers, "cli-in-place")
        app, = obs.cli
        require(app.argv == [str(t.stage/"handler"), *argv], "cli-argv")


def expanded(t, items):
    for token in items:
        if token.startswith("path:"):
            yield "/" + "x" * (int(token[5:])-3) + "é"
        elif token.startswith("hex:"):
            yield os.fsdecode(bytes.fromhex(token[4:]))
        else:
            yield {"P": str(t.path), "Q": str(t.other)}.get(token, token)


def fixture_bytes(label, path):
    # Independently check the accepted bytes even when the test executable
    # exits abnormally or is killed while holding a partial frame open.
    raw = {"zero": "00000000", "oversize": "00100001", "short-header": "0000",
           "short-body": "000000027b", "oversize-live": "00100001",
           "invalid-live": "000000017b", "stall": "000000207b"}
    if label in raw:
        return bytes.fromhex(raw[label])
    version = {"version": True, "wrong": 2}.get(label, 1)
    value = dict(path="/different" if label == "changed" else path)
    if label == "nested":
        value["x"] = 0
    document = dict(input=value, processVersion=version)
    if label == "unversioned":
        del document["processVersion"]
    body = canonical(document)
    if label == "duplicate":
        body = body.replace(b'"}', b'","p\\u0061th":"/duplicate"}')
    if label == "extra":
        body = body.replace(b'},', b'},"x":0,')
    if label in ("invalid", "nul"):
        body = body.replace(b'"}', (b"\xff" if label == "invalid" else b"\\u0000") + b'"}')
    if label == "split-max":
        body = b"{" + b" " * (1048576 - len(body)) + body[1:]
    frame = len(body).to_bytes(4, "big") + body
    return frame + {"late": b"\0", "trailing-live": b"!", "second": frame}.get(label, b"")


def hold_stop(obs, task):
    """Extend this real syscall-return or exec stop until obs.unpark.

    EntryAudit can park on entry directly. At a return we defer just the
    driver's next continuation, after it has captured the kernel result.
    """
    proceed = obs.proceed

    def hold(pid, sig):
        obs.proceed = proceed
        require(pid == task and sig == 0 and pid not in obs.parked, "return-cut")
        obs.parked.add(pid)

    obs.proceed = hold


def read_source(pid, register):
    # ptrace reports a full argument register. Linux read(2) uses only
    # the low 32 bits for the descriptor, including on the final EOF read.
    return os.readlink(f"/proc/{pid}/fd/{c_int(register).value}")


def exec_bounds(record):
    require(len(record) == STAMP_BYTES, "stamp-size")
    upper = int.from_bytes(record[:8], "big")
    lower = int.from_bytes(record[8:], "big")
    require(0 < lower <= upper <= time.monotonic_ns(), "stamp-order")
    return lower / 1e9, upper / 1e9


class ExecPause(EntryAudit):
    """Hold execveat, then let exactly one observer run across exec."""

    def __init__(self, obs, target):
        super().__init__((0, 1, 61, 322), self.stop)
        self.obs, self.target = obs, target
        self.clock = self.held = self.pending = None
        self.published = self.consumed = None

    def stop(self, pid, number, args):
        if number == 322:  # execveat, still in the engine image
            require(self.pending is None, "repeat-exec")
            self.pending = pid
            return False
        if (number == 1 and c_int(args[0]).value == 2 and args[2] == 1 and
                pid not in self.obs.commands and sample(pid, args[1], 1) == b"G"):
            def released(size):
                require(size == 1 and self.clock is None, "gate-write")
                self.clock = pid
            return released
        if self.target == "published":
            if number == 1 and pid == self.clock and c_int(args[0]).value == 1:
                def written(size):
                    require(size == args[2] == STAMP_BYTES, "stamp-write")
                    self.record = sample(pid, args[1], size)
                    self.pipe = os.readlink(f"/proc/{pid}/fd/1")
                    self.published = time.monotonic()
                    hold_stop(self.obs, pid)
                return written
            if (number == 0 and pid in self.obs.commands and self.published and args[2] == STAMP_BYTES
                    and read_source(pid, args[0]) == self.pipe):
                def read_back(size):
                    require(size == STAMP_BYTES and sample(pid, args[1], size) == self.record and
                            self.clock in self.obs.parked, "live-stamp")
                    self.consumed = time.monotonic()
                return read_back
        if self.held is not None:
            return
        if self.target in ("submitter", "published"):
            if number != 61 or pid not in self.obs.commands:  # first wait4, before local read
                return
        elif number != 0 or pid != self.clock or c_int(args[0]).value != 0:  # first read after G
            return
        self.held = pid
        return False

    def release(self, cmd):
        obs = self.obs
        obs.wait(lambda: self.held and self.clock and self.pending and
                 time.monotonic() >= obs.fork_times[self.pending] + .4, cmd.begin + 2, "exec-pause")
        expected = cmd.proc.pid if self.target in ("submitter", "published") else self.clock
        require(self.held == expected and self.clock != self.pending and not obs.mappers and
                obs.parents[self.clock] == obs.parents[self.pending] == cmd.proc.pid and
                obs.parked == {self.held, self.pending}, "exec-cut")
        obs.unpark(self.pending)
        if self.target == "stuck":
            return  # the submitter must retire and reap the parked sibling itself
        obs.wait(lambda: obs.mappers and time.monotonic() >= obs.mappers[0].at + 1.2,
                 cmd.begin + 4, "observer-pause")
        parked = {self.held}
        if self.target == "published":
            parked.add(self.clock)
            require(self.published and self.published < obs.mappers[0].at + .25, "prompt-publication")
            lower, upper = exec_bounds(self.record)
            require(lower <= obs.mappers[0].at and upper <= self.published, "published-bounds")
        require(obs.parked == parked, "observer-cut")
        print(self.target, "held through exec +", int((time.monotonic()-obs.mappers[0].at)*1000), "ms")
        obs.unpark(self.held)
        if self.target == "published":
            at = obs.mappers[0].at
            obs.wait(lambda: self.consumed, at + 1.7, "prompt-stamp-read")
            print("stamp written/read while sibling unreaped, us from exec",
                  int((self.published-at)*1e6), int((self.consumed-at)*1e6))

    def verify(self, app):
        obs = self.obs
        require(self.pending == app.pid and app.at - obs.fork_times[app.pid] >= .4, "exec-delay")
        expected = -signal.SIGKILL if self.target in ("stuck", "published") else 0
        require(obs.exits[self.clock] == expected and self.clock not in obs.adopted, "clock-reap")
        print("observer", self.target, "clock exit", expected, "both reaped before removal")


def reaped_children(obs, parent, leader):
    owned = [child for child, owner in obs.parents.items() if owner == parent]
    require(len(owned) == 2 and leader in owned and group_gone(leader) and
            all(child in obs.exits and child not in obs.adopted and
                not Path(f"/proc/{child}").exists() for child in owned), "scratch-before-reap")


class MapperReply(EntryAudit):
    """Verify both reaps, scratch removal and the actual operator writes, in order."""

    def __init__(self, obs):
        super().__init__((1, 20, 263, 322), self.check_reply)
        self.obs = obs
        self.leader = self.scratch = self.first_write = self.first_removal = None
        self.removed = []
        self.out, self.err = bytearray(), bytearray()

    def check_reply(self, pid, number, args):
        if number == 322:
            # Even a blocked or failed exec has a real scratch directory.
            require(self.leader is None and pid not in self.obs.commands, "mapper-exec-count")
            self.leader = pid
            self.scratch = Path(f"/proc/{pid}/cwd").resolve(strict=True)
            return
        cmd = self.obs.commands.get(pid)
        if cmd is None:
            return
        if number == 263:
            if args[2] & 512:  # unlinkat(AT_REMOVEDIR), including nested cleanup
                reaped_children(self.obs, pid, self.leader)
                if not self.removed:
                    self.first_removal = time.monotonic()
                self.removed.append(pid)
            return
        # Linux uses the low int, even with nonzero high register bits.
        # Match the real output pipes, including any descriptor aliases.
        target = os.stat(f"/proc/{pid}/fd/{c_int(args[0]).value}")
        if os.path.samestat(target, os.fstat(cmd.proc.stdout.fileno())):
            stream = self.out
        elif os.path.samestat(target, os.fstat(cmd.proc.stderr.fileno())):
            stream = self.err
        else:
            return
        require(self.removed and not os.path.lexists(self.scratch), "reply-before-cleanup")
        if self.obs.mappers:
            app, = self.obs.mappers
            require(app.pid == self.leader and app.scratch == self.scratch, "reply-scratch")
            self.obs.scratch.verify(app)
        at = time.monotonic()
        vectors = buffers(pid, number, args)

        def accepted(size):
            if size > 0:
                if self.first_write is None:
                    self.first_write = at
                stream.extend(accepted_bytes(pid, vectors, size, cmd.limit - len(stream)))

        return accepted

    def finish(self, cmd, end=None):
        result = cmd.finish(end)
        require(self.first_write is not None and (self.out, self.err) == result[1:], "reply-writes")
        return result


def mapper(build, label, items, *, good=False, status=0, extra=False, pause=None):
    case = "wire-01" if label in FAULTS else "mapper-01" if not extra and label in SPEC["suffix"] else "private"
    with trial(build, case, label) as t:
        obs = t.observer
        suffix = list(expanded(t, items))
        if extra:
            expected = fixture_bytes(label, suffix[0])
        elif label in FAULTS:
            expected = wire_bytes(label, t.path, None)
        else:
            expected = packed(dict(input=dict(path=suffix[0]), processVersion=1)) if good else b""
        obs.expect_stdout("mapper", expected)
        timeout = MapperTimeout(obs) if label == "timeout" else None
        cut = ExecPause(obs, pause) if pause else None
        reply = MapperReply(obs)
        lookups = []
        paths = no_lookup(t, suffix)
        if extra and label in SPEC["accept"]:
            paths = lookup_control(paths, lookups)

        audit = compose(reply, cut, timeout, paths)
        # Exercise the mapper's own umask and closure of a real inherited
        # control fd. The driver normally starts with umask 077 already.
        previous = os.umask(0o027)
        # An ignored SIGCHLD survives exec. Unless the engine restores the
        # default, Linux reaps the mapper before its status can be read.
        ignored = signal.SIG_IGN if label == "deleted" else signal.SIG_DFL
        children = signal.signal(signal.SIGCHLD, ignored)
        try:
            offer = [{"version": 1}] if label == "deleted" else []
            cmd = t.command("start", argv=PREFIX + suffix, overrides=CONTROLS, offer=offer, audit=audit)
        finally:
            signal.signal(signal.SIGCHLD, children)
            os.umask(previous)
        if cut:
            cut.release(cmd)
        result = reply.finish(cmd)
        app, = obs.mappers
        require(obs.execs == [cmd.proc.pid, app.pid] and app.parent == cmd.proc.pid, "one-mapper")
        require(app.argv == [str(t.stage/"handler"), *suffix], "raw-argv")
        require(reply.removed and not app.scratch.exists() and not obs.live, "group-cleanup")
        if cut:
            cut.verify(app)
        if timeout:
            timeout.verify(t, cmd, app, SPEC["timeoutMs"]/1000)
            print(t.log[-1])
            status = obs.exits[app.pid]
        obs.check_stdout(app, status)
        if good:
            require(result == (0, canonical(dict(path=suffix[0])), b""), "mapped-input")
        else:
            require(result == (2, b"", b"MAPPER\n"), "mapper-refusal")
        elapsed = obs.exit_times[app.pid] - app.at
        if label in SPEC["accept"]:
            length = len(os.fsencode(suffix[0]))
            require(label == f"path-{length}", "operand-length")
            if extra:
                calls = (4, 262, 332) if length == 4095 else (2, 257, 437)
                require(len(lookups) == 1 and lookups[0][0] == app.pid and lookups[0][1] in calls,
                        "lookup-control")
            print("operand bytes", length, "lookup traps", len(lookups))
        if label in ("before-limit", "after-limit"):
            sent = obs.first_write[app.pid] - app.at
            require(4.7 <= sent <= elapsed < 5 if good else 5 <= sent <= elapsed < 5.55,
                    "reply-window")
            print("valid frame at", int(sent*1e6), "us, exit", status, "accepted" if good else "refused")
        elif label in ("stall", "closed-hang"):
            require(5 <= elapsed < 5.55, "fixed-timeout")
        elif label in ("oversize-live", "trailing-live", "invalid-live"):
            require(elapsed < 2 and signal.SIGKILL == -status, "delayed-rejection")
        elif label == "helper":
            helper, = [pid for pid, parent in obs.parents.items() if parent == app.pid]
            require(obs.exits[helper] == -signal.SIGKILL and not Path(f"/proc/{helper}").exists()
                    and not obs.adopted and reply.first_removal - app.at < 2, "helper-reap")
        elif not timeout:
            require(elapsed < 5, "slow-exit")


def locked():
    ordinary = config(WITNESS)
    cli(ordinary, "passthrough", ["ctl", "", "--"], (7, b'["ctl","","--"]\nping\n', b"cli\n"))
    cli(ordinary, "zero-cli", [], (7, b"[]\n", b"cli\n"))
    cli(ordinary, "raw-cli", [os.fsdecode(b"\xff"), ""], (7, b'["\\ufffd",""]\n', b"cli\n"))
    mapper(ordinary, "deleted", ["P"], good=True)
    mapper(ordinary, "unmodified", ["/a//.././b"], good=True)
    mapper(ordinary, "flags", ["--json", "--"], status=2)
    require(set(SPEC["suffix"]) == set(TRIALS["cases"]["mapper-01"]["both"]), "mapper-recipe")
    with TemporaryDirectory() as work:
        hashes = {ordinary.locks["handler"]["sha256"]}
        for name in [*SPEC["suffix"], *FAULTS]:
            selected = ordinary
            if name in FAULTS or name == "timeout":
                variant = "mapper-timeout" if name == "timeout" else name
                target = Path(work)/variant
                sp.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags", "-X main.variant="+variant,
                        "-o", target, DRIVER/"witness.go"], check=True, timeout=60, capture_output=True,
                       env={**os.environ, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"})
                selected = config(target, variant)
                digest = selected.locks["handler"]["sha256"]
                require(digest not in hashes, "distinct-variants")
                hashes.add(digest)
            if name in FAULTS:
                mapper(selected, name, ["P"], status=FAULTS[name]["exit"])
            elif name == "timeout":
                for target in ("submitter", "sibling", "stuck", "published"):
                    mapper(selected, name, SPEC["suffix"][name], pause=target)
            else:
                accept = name in SPEC["accept"]
                mapper(selected, name, SPEC["suffix"][name], good=accept, status=0 if accept else 2)


def changes():
    build = config(WITNESS)
    for role in ("cli", "mapper"):
        for cut in ("no-control", "absent", "changed", "recheck", "sealed"):
            name = f"{role}-{cut}"
            case = "cli-01" if cut == "sealed" and role == "cli" else "descriptor-01"
            with trial(build, case, name) as t:
                leaf = t.stage/"handler"
                saved = t.base/"saved"
                lookups = []
                overrides = dict(CONTROLS)
                if cut == "no-control":
                    overrides["WHARFIE_PORTABLE_DESCRIPTOR"] = None
                if cut == "changed":
                    leaf.rename(saved)
                    leaf.write_bytes(saved.read_bytes() + b"!")
                    leaf.chmod(0o500)

                def exchange(pid, number, args):
                    if number == 437:  # openat2 of the bound stage directory
                        if sample(pid, args[1], 256).split(b"\0", 1)[0] != os.fsencode(t.stage):
                            return
                        lookups.append(pid)
                        # The judge identifies the initial engine exec by
                        # comparing inodes. Remove the handler immediately
                        # afterwards, before the first stage directory open.
                        if cut == "absent" and len(lookups) == 1:
                            leaf.rename(saved)
                        # load opens then revalidates the directory. Stop on
                        # recheck's first lookup, after admission validation.
                        if cut == "recheck" and len(lookups) == 3:
                            leaf.rename(saved)
                            leaf.write_bytes(saved.read_bytes())  # same digest, new inode
                            leaf.chmod(0o500)
                    if number == 322 and cut == "sealed":
                        # At execveat entry the pathname now names a different
                        # ELF. The observer still requires the original digest.
                        leaf.rename(saved)
                        leaf.write_bytes(FIXTURE.read_bytes())
                        leaf.chmod(0o500)

                reply = MapperReply(t.observer) if role == "mapper" and cut == "sealed" else None
                audit = compose(no_lookup(t), EntryAudit((437, 322), exchange), reply)
                argv = ["ctl"] if role == "cli" else PREFIX + [str(t.path)]
                try:
                    # The driver attaches its pinned ScratchAudit to start.
                    op = "start" if role == "mapper" else "cli"
                    cmd = t.command(op, argv=argv, overrides=overrides, audit=audit)
                    result = reply.finish(cmd) if reply else cmd.finish()
                    if cut in ("absent", "recheck", "sealed"):
                        require(saved.exists(), "missed-exchange")
                    if cut == "sealed":
                        require(len(t.observer.execs) == 2, "sealed-exec-count")
                        if role == "cli":
                            require(result == (7, b'["ctl"]\n', b"cli\n"), "sealed-cli")
                        else:
                            require(result == (0, canonical(dict(path=str(t.path))), b""), "sealed-mapper")
                            app, = t.observer.mappers
                            t.observer.stopped(app, 0)
                            require(not app.scratch.exists(), "sealed-cleanup")
                    else:
                        require(result == (6, b"", b"INTEGRITY\n"), "stage-refusal")
                        require(t.observer.execs == [cmd.proc.pid] and not t.observer.parents, "precheck-launch")
                finally:
                    if saved.exists():
                        saved.replace(leaf)


def failed_exec():
    # Authentic and sealed, but not an executable. Neither reader may
    # mistake the other one's consumption of the failure byte for success.
    with TemporaryDirectory() as folder:
        bad = Path(folder)/"invalid"
        bad.write_bytes(b"not an executable")
        with trial(config(bad, "invalid-image"), "private", "failed-exec") as t:
            obs = t.observer
            attempted, reported = [], []
            reply = MapperReply(obs)

            def check(pid, number, args):
                if number == 322:
                    def returned(rc):
                        require(rc == -errno.ENOEXEC, "exec-error")
                        attempted.append(pid)
                    return returned
                if number == 1 and pid in attempted:
                    require(args[2] == 2 and sample(pid, args[1], 2) == b"!!", "failure-bytes")
                    def written(size):
                        require(size == 2, "failure-write")
                        reported.append(pid)
                    return written

            cmd = t.command("start", argv=PREFIX + [str(t.path)], overrides=CONTROLS,
                            audit=compose(no_lookup(t), reply, EntryAudit((1, 322), check)))
            require(reply.finish(cmd) == (6, b"", b"IO\n"), "failed-exec")
            require(obs.execs == reply.removed == [cmd.proc.pid] and attempted == reported == [reply.leader]
                    and obs.exits[attempted[0]] == 127, "failed-exec-cleanup")
            print("returned ENOEXEC, two failure bytes, IO, both reaped")


def abrupt_death(build, after):
    # The external tracer can distinguish these stops. The engine sees
    # status EOF, empty stdout and SIGKILL in both cases.
    label = "death-at-exec-stop" if after else "death-at-exec-entry"
    with trial(build, "private", label) as t:
        obs = t.observer
        original = obs.launch
        attempts = []
        reply = MapperReply(obs)
        ack, eof = None, False
        obs.expect_stdout("mapper", b"")

        def launch(pid):
            original(pid)
            if obs.mappers:
                require(after and obs.mappers[0].pid == pid, "unexpected-handler")
                hold_stop(obs, pid)  # successful exec, still before the first instruction

        def check(pid, number, args):
            nonlocal ack
            if number == 322:
                attempts.append(pid)
                if not after:
                    return False
            if number == 1:
                require(pid not in attempts, "unexpected-child-write")
                if c_int(args[0]).value == 2 and args[2] == 1 and sample(pid, args[1], 1) == b"G":
                    ack = os.readlink(f"/proc/{pid}/fd/0")
            if (number == 0 and pid in obs.commands and ack and args[2] == 1 and
                    read_source(pid, args[0]) == ack):
                def status(size):
                    nonlocal eof
                    require(size <= 0, "unexpected-failure-byte")
                    eof = size == 0
                return status

        obs.launch = launch
        cmd = t.command("start", argv=PREFIX + [str(t.path)], overrides=CONTROLS,
                        audit=compose(no_lookup(t), reply, EntryAudit((0, 1, 322), check)))
        obs.wait(lambda: attempts and attempts[0] in obs.parked, cmd.begin + 3, "death-cut")
        leader, = attempts
        require(obs.execs == [cmd.proc.pid] + ([leader] if after else []), "death-side")
        scratch = Path(f"/proc/{leader}/cwd").resolve(strict=True)
        os.kill(leader, signal.SIGKILL)
        require(reply.finish(cmd) == (2, b"", b"MAPPER\n"), "signal-refusal")
        require(eof and obs.exits[leader] == -signal.SIGKILL and reply.removed == [cmd.proc.pid] and
                not scratch.exists() and len(obs.mappers) == int(after), "signal-cleanup")
        if after:
            obs.check_stdout(obs.mappers[0], -signal.SIGKILL)
        print(label, "handler execs", len(obs.mappers), "status EOF, SIGKILL, MAPPER, both reaped")


def setup_boundary(build, late):
    """Hold both readers at real EAGAIN returns across exec or setup expiry."""
    with trial(build, "private", "setup-" + late) as t:
        obs = t.observer
        reply = MapperReply(obs)
        gap = late == "gap"
        path = "/after-limit" if gap else "/setup"
        late_exec = late == "late-exec"
        if late != "expired":
            obs.expect_stdout("mapper", fixture_bytes("setup", path))
        leader = clock = ack = stamp = None
        opened, eof, signals = {}, {}, {}
        published, consumed = [], []
        record = None
        wide_fd = False

        def check(pid, number, args):
            nonlocal leader, clock, ack, stamp, record, wide_fd
            if number == 322:
                require(leader is None, "setup-exec-count")
                leader = pid
                return False
            if number == 1 and c_int(args[0]).value == 2 and args[2] == 1 and sample(pid, args[1], 1) == b"G":
                def gate(size):
                    nonlocal clock, ack, stamp
                    require(size == 1 and clock is None, "setup-gate")
                    clock = pid
                    ack = os.readlink(f"/proc/{pid}/fd/0")
                    stamp = os.readlink(f"/proc/{pid}/fd/1")
                return gate
            if (number == 0 and clock and args[2] in (1, STAMP_BYTES) and
                    (pid == clock or pid in obs.commands)):
                source = read_source(pid, args[0])
                wide_fd |= args[0] > 0xffffffff
                if source == ack:
                    def status(size):
                        if pid not in opened:
                            require(size == -errno.EAGAIN, "setup-ack")
                            hold_stop(obs, pid)
                        elif late == "expired" and pid == clock and parent in obs.parked:
                            # The submitter has reached kill(clock). Complete
                            # the read audit before letting SIGKILL through.
                            require(size == -errno.EAGAIN, "setup-still-open")
                            hold_stop(obs, pid)
                        elif size == 0:
                            eof[pid] = time.monotonic()
                        if size == -errno.EAGAIN:
                            opened[pid] = time.monotonic()
                    return status
                if source == stamp:
                    def received(size):
                        if size == STAMP_BYTES:
                            require(pid in obs.commands and sample(pid, args[1], size) == record,
                                    "setup-stamp-read")
                            consumed.append(time.monotonic())
                    return received
            if number == 1 and pid == clock and c_int(args[0]).value == 1:
                # The receiver's return stop can precede the sender's.
                require(read_source(pid, args[0]) == stamp and record is None and
                        args[2] == STAMP_BYTES, "setup-stamp-pipe")
                record = sample(pid, args[1], STAMP_BYTES)

                def sent(size):
                    require(size == STAMP_BYTES and sample(pid, args[1], size) == record, "setup-stamp")
                    published.append(time.monotonic())
                return sent
            if number == 1 and pid == leader and c_int(args[0]).value == 1 and not consumed and not gap:
                # In the late-exec case, let the valid reply finish after
                # publication while the submitter is still stopped. For a
                # timely exec, keep the mapper live through reconciliation.
                if not (late_exec and published):
                    return False
            if number in SIGNAL_CALLS and pid in obs.commands and leader:
                target, sig = signal_target(pid, number, args)
                sig = c_int(sig).value
                if (late == "expired" and target == clock and sig == signal.SIGKILL
                        and clock not in obs.exits):
                    require(time.monotonic() >= cmd.begin + 60, "early-clock-retirement")
                    return False
                if target in (leader, -leader) and sig:
                    if late == "expired":
                        require(leader in obs.parked and leader in obs.live, "setup-survivor")
                    at = time.monotonic()

                    def signalled(rc):
                        require(rc == 0 and sig not in signals, "setup-signal")
                        signals[sig] = at
                    return signalled

        audit = compose(no_lookup(t, [path]), reply, EntryAudit((0, 1, 322, *SIGNAL_CALLS), check))
        cmd = t.command("start", argv=PREFIX + [path], overrides=CONTROLS, audit=audit)
        parent = cmd.proc.pid
        obs.wait(lambda: leader and clock and set(opened) == {parent, clock}, cmd.begin + 3, "setup-cuts")
        require(obs.parked == {parent, clock, leader} and not obs.mappers, "setup-stops")
        scratch = Path(f"/proc/{leader}/cwd").resolve(strict=True)
        fork = obs.fork_times[leader]
        # All three tasks are stopped. Leave the real clock and production
        # limits intact. The setup origin lies between cmd.begin and fork.
        release_at = max(opened.values()) + .4 if gap else fork + (60.25 if late_exec else 58.75)
        time.sleep(max(0, release_at - time.monotonic()))
        if gap:
            # Both pre-exec reads remain stopped while the mapper runs.
            # A lower sample taken at either EAGAIN return or at the next
            # (EOF) read would incorrectly admit the fixture's valid reply.
            obs.unpark(leader)
            obs.wait(lambda: obs.mappers and time.monotonic() >= obs.mappers[0].at + 1.2,
                     release_at + 3, "gap-exec")
            app, = obs.mappers
            require(obs.execs == [parent, leader] and app.pid == leader and app.argv[1:] == [path]
                    and release_at <= app.at and obs.parked == {parent, clock} and leader in obs.live
                    and not (eof or published or consumed or signals), "gap-order")
            resumed = time.monotonic()
            obs.unpark(clock)
            obs.unpark(parent)
            obs.wait(lambda: consumed and clock in obs.exits and set(eof) == {parent, clock},
                     app.at + 1.7, "gap-reconcile")
            written, = published
            seen, = consumed
            lower, upper = exec_bounds(record)
            require(obs.exits[clock] == 0 and lower <= opened[clock] < release_at
                    and app.at + 1.2 <= resumed <= min(eof.values()) and eof[clock] <= upper <= written
                    and resumed <= seen and leader in obs.live, "gap-bounds")
            require(reply.finish(cmd, app.at + 6) == (2, b"", b"MAPPER\n"), "gap-refusal")
            obs.check_stdout(app, 0)
            sent = obs.first_write[leader]
            exited = obs.exit_times[leader]
            require(app.at + 5 <= sent <= exited < app.at + 5.55 and exited <= reply.first_write
                    and not signals and not any(t.root.iterdir()), "gap-reply-window")

            def from_exec(at):
                return round((at - app.at) * 1000, 3)

            evidence = dict(case=late, resumeMs=from_exec(resumed), firstEofMs=from_exec(min(eof.values())),
                            clockLowerMs=from_exec(lower), clockUpperMs=from_exec(upper),
                            stampReadMs=from_exec(seen), frameMs=from_exec(sent), handlerExit=obs.exits[leader],
                            refusalMs=from_exec(reply.first_write), refusal="MAPPER", accepted=False, signals=0)
        elif late == "expired":
            obs.unpark(clock)
            obs.unpark(parent)
            # At expiry the sibling can exit on its own or be retired by
            # the submitter. Avoid racing a ptrace continuation with the
            # engine kill. Keep the original absolute bounds on both signals.
            obs.wait(lambda: clock in obs.exits or {parent, clock} <= obs.parked,
                     fork + 60.5, "setup-clock-retirement")
            held_kill = parent in obs.parked
            if held_kill:
                obs.unpark(parent)
            require(reply.finish(cmd, fork + 63) == (6, b"", b"IO\n"), "setup-expiry")
            require(obs.execs == [parent] and not obs.mappers and not published and
                    obs.exits[leader] == -signal.SIGKILL and
                    list(signals) == [signal.SIGTERM, signal.SIGKILL] and
                    cmd.begin + 60.05 <= signals[signal.SIGTERM] < signals[signal.SIGKILL] < fork + 60.5
                    and cmd.begin + 60.2 <= signals[signal.SIGKILL],
                    "setup-bound")
            evidence = dict(case=late, firstSignal="TERM", firstSignalMs=int((signals[signal.SIGTERM]-fork)*1000),
                            killMs=int((signals[signal.SIGKILL]-fork)*1000), handlerExecs=0, refusal="IO",
                            heldClockKill=held_kill, clockExit=obs.exits[clock])
        elif late_exec:
            # Neither reader can have sampled EOF before the setup bound.
            # Establish successful exec while both still hold stale EAGAIN.
            require(time.monotonic() >= release_at, "early-exec-release")
            obs.unpark(leader)
            obs.wait(lambda: obs.mappers and leader in obs.parked, fork + 61, "late-exec")
            app, = obs.mappers
            require(obs.execs == [parent, leader] and app.pid == leader and app.argv[1:] == [path]
                    and release_at <= app.at and obs.parked == {parent, clock, leader}
                    and not (eof or published or consumed), "late-exec-order")
            obs.unpark(clock)
            obs.wait(lambda: published and clock in obs.exits, fork + 62, "late-publication")
            written, = published
            lower, stamped = exec_bounds(record)
            require(obs.exits[clock] == 0 and obs.parked == {parent, leader} and set(eof) == {clock}
                    and lower <= opened[clock] < app.at <= eof[clock] <= stamped <= written, "late-only-stamp")
            # A complete valid frame and zero exit would succeed if any
            # nonzero timestamp could satisfy preparation.
            obs.unpark(leader)
            obs.wait(lambda: leader in obs.exits, fork + 62, "late-mapper-exit")
            require(obs.exits[leader] == 0 and obs.parked == {parent} and not consumed, "late-ready")
            resumed = time.monotonic()
            obs.unpark(parent)
            require(reply.finish(cmd, fork + 63) == (6, b"", b"IO\n"), "late-exec-refusal")
            obs.check_stdout(app, 0)
            seen, = consumed
            require(written <= resumed <= seen <= reply.first_write and not signals
                    and not any(t.root.iterdir()), "late-exec-effects")

            def ms(at):
                return round((at - fork) * 1000, 3)

            evidence = dict(case=late, forkToExecMs=ms(app.at), firstEofMs=ms(eof[clock]),
                            stampMs=ms(stamped), stampWriteMs=ms(written), resumeMs=ms(resumed),
                            stampReadMs=ms(seen), refusalMs=ms(reply.first_write), handlerExit=obs.exits[leader],
                            refusal="IO", accepted=False, rootEmpty=True, reapedBeforeRemoval=True)
        else:
            first, second = (clock, parent) if late == "submitter" else (parent, clock)
            obs.unpark(first)
            # Establish a recent lower bound with the running observer.
            # Keep the other stopped at its original stale EAGAIN.
            obs.wait(lambda: opened[first] >= release_at, cmd.begin + 60, "setup-open")
            obs.unpark(leader)
            obs.wait(lambda: first in eof and leader in obs.parked and time.monotonic() >= fork + 60.25,
                     fork + 61, "setup-crossing")
            app, = obs.mappers
            require(fork + 58.75 <= app.at < cmd.begin + 60 and eof[first] < cmd.begin + 60
                    and obs.parked == {second, leader}, "setup-timely")
            obs.unpark(second)
            obs.wait(lambda: consumed and clock in obs.exits, fork + 62, "setup-reconcile")
            written, = published
            seen, = consumed
            lower, upper = exec_bounds(record)
            require(lower <= min(opened[clock], app.at) and eof[clock] <= upper <= written
                    and (lower >= release_at if first == clock else lower < release_at), "setup-bounds")
            require(obs.exits[clock] == 0 and seen >= fork + 60 and
                    (written < cmd.begin + 60 if first == clock else written >= fork + 60), "setup-order")
            obs.unpark(leader)
            require(reply.finish(cmd, fork + 63) == (0, canonical(dict(path=path)), b""), "setup-reply")
            obs.check_stdout(app, 0)
            require(app.pid == leader and app.argv[1:] == [path] and not signals, "setup-handler")
            evidence = dict(late=late, forkToExecMs=int((app.at-fork)*1000),
                            firstEofMs=int((eof[first]-fork)*1000), stampWriteMs=int((written-fork)*1000),
                            stampReadMs=int((seen-fork)*1000), readFdHighBits=wide_fd, accepted=True)
        require(reply.removed == [parent] and not scratch.exists(), "setup-cleanup")
        return evidence


def setup_check(build, late):
    # Keep the failing case and source lines across the process boundary.
    # Never serialize a worker exception (it can contain a private path).
    try:
        return setup_boundary(build, late)
    except Exception as error:
        trace = error.__traceback__
        lines = []
        while trace:
            name = trace.tb_frame.f_code.co_filename
            if name in (__file__, str(DRIVER/"processes.py"), str(DRIVER/"trial.py")):
                lines.append(f"{Path(name).stem}:{trace.tb_lineno}")
            trace = trace.tb_next
        reason = errno.errorcode.get(error.errno, "system") if isinstance(error, OSError) else "check"
        return dict(case=late, failure=reason, lines=lines)


def preparation():
    # Isolate each tracer and its waitpid(-1) in its own Linux process.
    build = config(FIXTURE)
    orders = ("submitter", "sibling", "expired", "late-exec", "gap")
    with ProcessPoolExecutor(len(orders), mp_context=get_context("fork")) as pool:
        results = list(pool.map(setup_check, [build] * len(orders), orders))
    for result in results:
        print("setup watchdog", result)
    require(all("failure" not in result for result in results), "setup-watchdog")


def raw_cli(engine, env, operand="", timeout=10):
    raw = os.fsdecode(b"\xfe")
    return sp.run([engine, b"\xff", operand], env={**env, "RAW": raw, "WHARFIE_SETTING_RAW": raw,
                  "WHARFIE_NATIVE_MODE": "activity"}, capture_output=True, timeout=timeout)


def diagnostics(t):
    # Run the real entry point, with an actual TimeoutExpired (including
    # captured private stdout/stderr) and a failing private executable path.
    for leaf, reason in (("engine", b"subprocess timeout"), ("missing", b"system error")):
        run = sp.run([sys.executable, "-IBu", __file__, PROBE, WITNESS, FIXTURE, "--diagnostic", leaf],
                     env=t.env, capture_output=True, timeout=10)
        forbidden = (SENTINEL, str(t.stage), PRIVATE_OPERAND, "\\xff", "Traceback")
        require(all(os.fsencode(value) not in run.stdout + run.stderr for value in forbidden),
                "private-diagnostic")
        require((run.returncode, run.stdout, run.stderr) == (1, b"", b"Blood roles: " + reason + b"\n"),
                "failure-diagnostic")
    print("timeout and missing-executable diagnostics: exact public text, no private sentinels")


def adversaries():
    build = config(FIXTURE)
    cli(build, "signal", ["signal"], (-signal.SIGTERM, b"", b""))
    with fresh(build, "private", "raw-environment") as t:
        cmd = raw_cli(t.stage/"engine", t.env)
        require((cmd.returncode, cmd.stdout, cmd.stderr) == (17, b"", b""), "raw-environment")
        diagnostics(t)
    for label in SPEC["accept"]:
        mapper(build, label, SPEC["suffix"][label], good=True, extra=True)
    for target in ("submitter", "sibling"):
        mapper(build, "before-limit", ["/before-limit"], good=True, extra=True, pause=target)
        mapper(build, "after-limit", ["/after-limit"], extra=True, pause=target)
    mapper(build, "parked-clock", ["/parked-clock"], good=True, extra=True, pause="stuck")
    for name in ("zero", "oversize", "short-header", "short-body", "duplicate", "extra", "nested",
                 "version", "wrong", "unversioned", "invalid", "nul", "changed", "second", "late", "helper",
                 "cleanup", "split-max", "stall", "closed-hang", "oversize-live", "trailing-live",
                 "invalid-live", "signalled"):
        killed = name in ("stall", "closed-hang", "oversize-live", "trailing-live", "invalid-live")
        code = -signal.SIGKILL if killed else -signal.SIGTERM if name == "signalled" else 0
        mapper(build, name, ["/"+name], good=name in ("split-max", "cleanup"), status=code, extra=True)
    # Echo the exact invalid bytes in a well-formed, successful frame.
    # A rejection by stage.request would give REQUEST, failing these trials.
    # The locked witness refuses two arguments itself. Echo the first here
    # so that only the engine's own count can reject the suffix.
    for name in ("empty", "relative", "path-4097", "multiple"):
        mapper(build, "forged-" + name, SPEC["suffix"][name], extra=True)


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[4:]:
        require(sys.argv[4:] in (["--diagnostic", "engine"], ["--diagnostic", "missing"]), "arguments")
        stage = Path(os.environ["WHARFIE_PORTABLE_DESCRIPTOR"]).parent
        try:
            raw_cli(stage/sys.argv[5], os.environ, PRIVATE_OPERAND, timeout=1)
        except sp.TimeoutExpired as error:
            require(error.stdout == os.fsencode(PRIVATE_OPERAND + "\n") and
                    error.stderr == os.fsencode(stage/"handler") + b"\n", "timeout-streams")
            raise
        raise Violation("missing-diagnostic")
    info = inventory()
    require(info["commit"] == os.environ["CANDIDATE_SHA"], "candidate")
    print(info)
    GO = go_version(WITNESS)
    LOCKS = locks()
    locked()
    changes()
    failed_exec()
    for after in (False, True):
        abrupt_death(config(WITNESS), after)
    adversaries()
    preparation()
