"""Independent Linux role checks. Only this external consumer imports the judge."""
from contextlib import contextmanager
import errno
import fcntl
import os
from pathlib import Path
import signal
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
from processes import (PATH_AT, PATH_FD, EntryAudit, MapperTimeout, compose, group_gone,
                       sample, unresolved)
from trial import SENTINEL, contents, fresh

PROBE, WITNESS, FIXTURE = map(Path, sys.argv[1:4])
SPEC = SCHEDULES["probes"]["mapper-01"]
FAULTS = SCHEDULES["probes"]["wire-01"]["mapperFaults"]["trials"]
PREFIX = ["check" if a == "N" else a for a in MANIFEST["commands"]["start"][:-1]]
CONTROLS = {"WHARFIE_SETTING_OTHER": "secret", "WHARFIE_NATIVE_UNUSED": "secret",
            "WHARFIE_TEST_PRIVATE": "secret", "WHARFIE_DATA_ROOT_EXTRA": "ordinary"}
PRIVATE_OPERAND = "private-operand-sentinel"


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
    print(case, label)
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
           "short-body": "000000027b", "oversize-live": "ffffffff",
           "invalid-live": "000000017b", "stall": "000000207b"}
    if label in raw:
        return bytes.fromhex(raw[label])
    version = {"version": True, "wrong": 2}.get(label, 1)
    value = dict(path="/different" if label == "changed" else path)
    if label == "nested":
        value["x"] = 0
    body = canonical(dict(input=value, processVersion=version))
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


class ExecPause(EntryAudit):
    """Hold execveat, then let exactly one observer run across exec."""

    def __init__(self, obs, target):
        super().__init__((0, 1, 61, 322), self.stop)
        self.obs, self.target = obs, target
        self.clock = self.held = self.pending = None

    def stop(self, pid, number, args):
        if number == 322:  # execveat, still in the engine image
            require(self.pending is None, "repeat-exec")
            self.pending = pid
            return False
        if (number == 1 and args[0] == 2 and args[2] == 1 and
                pid not in self.obs.commands and sample(pid, args[1], 1) == b"G"):
            def released(size):
                require(size == 1 and self.clock is None, "gate-write")
                self.clock = pid
            return released
        if self.held is not None:
            return
        if self.target == "submitter":
            if number != 61 or pid not in self.obs.commands:  # first wait4, before local read
                return
        elif number != 0 or pid != self.clock or args[0] != 0:  # first read after G
            return
        self.held = pid
        return False

    def release(self, cmd):
        obs = self.obs
        obs.wait(lambda: self.held and self.clock and self.pending and
                 time.monotonic() >= obs.fork_times[self.pending] + .4, cmd.begin + 2, "exec-pause")
        expected = cmd.proc.pid if self.target == "submitter" else self.clock
        require(self.held == expected and self.clock != self.pending and not obs.mappers and
                obs.parents[self.clock] == obs.parents[self.pending] == cmd.proc.pid and
                obs.parked == {self.held, self.pending}, "exec-cut")
        obs.unpark(self.pending)
        if self.target == "stuck":
            return  # the submitter must retire and reap the parked sibling itself
        obs.wait(lambda: obs.mappers and time.monotonic() >= obs.mappers[0].at + 1.2,
                 cmd.begin + 4, "observer-pause")
        require(obs.parked == {self.held}, "observer-cut")
        print(self.target, "held through exec +", int((time.monotonic()-obs.mappers[0].at)*1000), "ms")
        obs.unpark(self.held)

    def verify(self, app):
        obs = self.obs
        require(self.pending == app.pid and app.at - obs.fork_times[app.pid] >= .4, "exec-delay")
        expected = -signal.SIGKILL if self.target == "stuck" else 0
        require(obs.exits[self.clock] == expected and self.clock not in obs.adopted, "clock-reap")
        print("observer", self.target, "clock exit", expected, "both reaped before removal")


def reaped_children(obs, parent, leader):
    owned = [child for child, owner in obs.parents.items() if owner == parent]
    require(len(owned) == 2 and leader in owned and group_gone(leader) and
            all(child in obs.exits and child not in obs.adopted and
                not Path(f"/proc/{child}").exists() for child in owned), "scratch-before-reap")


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
        removed = []
        lookups = []
        paths = no_lookup(t, suffix)
        if extra and label in SPEC["accept"]:
            paths = lookup_control(paths, lookups)

        def check(pid, number, args):
            if not obs.mappers or pid not in obs.commands:
                return
            app, = obs.mappers
            if number == 263 and args[2] == 512:  # unlinkat(AT_REMOVEDIR)
                reaped_children(obs, pid, app.pid)
                removed.append(time.monotonic())
            if number == 1 and args[0] in (1, 2):
                require(removed and not app.scratch.exists(), "reply-before-cleanup")

        audit = compose(EntryAudit((1, 263), check), cut, timeout, paths)
        # Exercise the mapper's own umask and closure of a real inherited
        # control fd. The driver normally starts with umask 077 already.
        previous = os.umask(0o027)
        try:
            offer = [{"version": 1}] if label == "deleted" else []
            cmd = t.command("start", argv=PREFIX + suffix, overrides=CONTROLS, offer=offer, audit=audit)
        finally:
            os.umask(previous)
        if cut:
            cut.release(cmd)
        result = cmd.finish()
        app, = obs.mappers
        require(obs.execs == [cmd.proc.pid, app.pid] and app.parent == cmd.proc.pid, "one-mapper")
        require(app.argv == [str(t.stage/"handler"), *suffix], "raw-argv")
        require(removed and not app.scratch.exists() and not obs.live, "group-cleanup")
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
                    and not obs.adopted and removed[0] - app.at < 2, "helper-reap")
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
                for target in ("submitter", "sibling", "stuck"):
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

                audit = compose(no_lookup(t), EntryAudit((437, 322), exchange))
                argv = ["ctl"] if role == "cli" else PREFIX + [str(t.path)]
                try:
                    cmd = t.command(role, argv=argv, overrides=overrides, audit=audit)
                    result = cmd.finish()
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
            attempted, reported, removed = [], [], []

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
                if number == 263 and args[2] == 512 and pid in obs.commands:
                    leader, = attempted
                    reaped_children(obs, pid, leader)
                    removed.append(pid)

            cmd = t.command("start", argv=PREFIX + [str(t.path)], overrides=CONTROLS,
                            audit=compose(no_lookup(t), EntryAudit((1, 263, 322), check)))
            require(cmd.finish() == (6, b"", b"IO\n"), "failed-exec")
            require(obs.execs == removed == [cmd.proc.pid] and attempted == reported
                    and obs.exits[attempted[0]] == 127, "failed-exec-cleanup")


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
    mapper(build, "before-limit", ["/before-limit"], good=True, extra=True, pause="sibling")
    for target in ("submitter", "sibling"):
        mapper(build, "after-limit", ["/after-limit"], extra=True, pause=target)
    mapper(build, "parked-clock", ["/parked-clock"], good=True, extra=True, pause="stuck")
    for name in ("zero", "oversize", "short-header", "short-body", "duplicate", "extra", "nested",
                 "version", "wrong", "invalid", "nul", "changed", "second", "late", "helper",
                 "cleanup", "split-max", "stall", "closed-hang", "oversize-live", "trailing-live",
                 "invalid-live", "signalled"):
        killed = name in ("stall", "closed-hang", "oversize-live", "trailing-live", "invalid-live")
        code = -signal.SIGKILL if killed else -signal.SIGTERM if name == "signalled" else 0
        mapper(build, name, ["/"+name], good=name in ("split-max", "cleanup"), status=code, extra=True)
    for i, p in enumerate(["", "relative", "path:4097"]):
        mapper(build, f"forged-path-{i}", [p], extra=True)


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
    adversaries()
