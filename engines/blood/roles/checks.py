"""Independent Linux role checks. Only this external consumer imports the judge."""
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import signal
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
DRIVER = HERE.parents[2] / "conformance/v1/driver"
sys.path.insert(0, str(DRIVER))
from contract import (MANIFEST, SCHEDULES, TRIALS, canonical, inventory, measured,
                      packed, read, require, sha)
from oracle import wire_bytes
from processes import EntryAudit, MapperTimeout, compose, group_gone, sample
from trial import contents, fresh

PROBE, WITNESS, FIXTURE = map(Path, sys.argv[1:])
SPEC = SCHEDULES["probes"]["mapper-01"]
FAULTS = SCHEDULES["probes"]["wire-01"]["mapperFaults"]["trials"]
PREFIX = ["check" if a == "N" else a for a in MANIFEST["commands"]["start"][:-1]]
CONTROLS = {"WHARFIE_SETTING_OTHER": "secret", "WHARFIE_NATIVE_UNUSED": "secret",
            "WHARFIE_TEST_PRIVATE": "secret", "WHARFIE_DATA_ROOT_EXTRA": "ordinary"}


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
    if handler == FIXTURE:
        source = measured(HERE/"fixture.c")["sha256"]
        deps = sha(canonical({"compiler": "clang-18", "libc": "glibc"}))
    else:
        version = sp.check_output(["go", "version", "-m", handler], text=True).splitlines()[0].split()[-1]
        require(version == GO and GO.startswith("go"), "witness-toolchain")
        deps = sha(canonical(dict(stdlib=version, cgo=False, modules=[])))
        witness = measured(DRIVER/"witness.go")
        source = sha(canonical(dict(witness=witness, variant=variant))) if variant else witness["sha256"]
    d["inputs"].update(source=source, dependencies=deps, **LOCKS)
    d["payloads"] = dict(engine=measured(PROBE), handler=measured(handler))
    print("handler", variant or handler.name, d["payloads"]["handler"]["sha256"])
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


def no_lookup(t):
    # Observe the caller at path-taking syscalls. A read-only open or stat
    # would otherwise be invisible in a before/after directory comparison.
    zero = (2, 4, 6, 21, 80, 89)
    one = (257, 262, 267, 269, 332, 437, 439)

    def check(pid, number, args):
        address = args[0 if number in zero else 1]
        if address:
            data = sample(pid, address, 256).split(b"\0", 1)[0]
            for path in (t.root, t.path):
                require(not data.startswith(os.fsencode(path)), "unexpected-root-or-input-lookup")

    return EntryAudit((*zero, *one), check)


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


def mapper(build, label, items, *, good=False, status=0, extra=False):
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
        removed = []
        held = []
        pending = []

        def check(pid, number, args):
            if number == 61:  # park the submitter on its first wait4
                if timeout and pid in obs.commands and not held:
                    held.append(pid)
                    return False
                return
            if number == 322:  # execveat entry, deliberately widen fork → exec
                if timeout:
                    pending.append(pid)
                    return False
                return
            if not obs.mappers or pid not in obs.commands:
                return
            app, = obs.mappers
            if number == 263 and args[2] == 512:  # unlinkat(AT_REMOVEDIR)
                owned = [child for child, parent in obs.parents.items() if parent == pid]
                require(len(owned) == 2 and app.pid in owned and group_gone(app.group) and
                        all(child in obs.exits and not Path(f"/proc/{child}").exists() for child in owned),
                        "scratch-before-reap")
                removed.append(time.monotonic())
            if number == 1 and args[0] in (1, 2):
                require(removed and not app.scratch.exists(), "reply-before-cleanup")

        audit = compose(EntryAudit((1, 61, 263, 322), check), timeout, no_lookup(t))
        # Exercise the mapper's own umask and closure of a real inherited
        # control fd. The driver normally starts with umask 077 already.
        previous = os.umask(0o027)
        try:
            offer = [{"version": 1}] if label == "deleted" else []
            cmd = t.command("start", argv=PREFIX + suffix, overrides=CONTROLS, offer=offer, audit=audit)
        finally:
            os.umask(previous)
        if timeout:
            obs.wait(lambda: held and pending and time.monotonic() >= obs.fork_times[pending[0]] + .4,
                     cmd.begin + 2, "exec-pause")
            require(held == [cmd.proc.pid] and not obs.mappers, "unexpected-wait")
            obs.unpark(pending[0])
            obs.wait(lambda: obs.mappers and time.monotonic() >= obs.mappers[0].at + 1.2,
                     cmd.begin + 4, "submitter-pause")
            print("submitter held through exec +", int((time.monotonic()-obs.mappers[0].at)*1000), "ms")
            obs.unpark(cmd.proc.pid)
        result = cmd.finish()
        app, = obs.mappers
        require(obs.execs == [cmd.proc.pid, app.pid] and app.parent == cmd.proc.pid, "one-mapper")
        require(app.argv == [str(t.stage/"handler"), *suffix], "raw-argv")
        require(removed and not app.scratch.exists() and not obs.live, "group-cleanup")
        if timeout:
            timeout.verify(t, cmd, app, SPEC["timeoutMs"]/1000)
            require(app.at - obs.fork_times[app.pid] >= .4, "exec-delay")
            print(t.log[-1])
            status = obs.exits[app.pid]
        obs.check_stdout(app, status)
        if good:
            require(result == (0, canonical(dict(path=suffix[0])), b""), "mapped-input")
        else:
            require(result == (2, b"", b"MAPPER\n"), "mapper-refusal")
        elapsed = obs.exit_times[app.pid] - app.at
        if label in ("stall", "closed-hang"):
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
                        "-o", target, DRIVER/"witness.go"], check=True, timeout=60,
                       env={**os.environ, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"})
                selected = config(target, variant)
                digest = selected.locks["handler"]["sha256"]
                require(digest not in hashes, "distinct-variants")
                hashes.add(digest)
            if name in FAULTS:
                mapper(selected, name, ["P"], status=FAULTS[name]["exit"])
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


def adversaries():
    build = config(FIXTURE)
    cli(build, "signal", ["signal"], (-signal.SIGTERM, b"", b""))
    with fresh(build, "private", "raw-environment") as t:
        raw = os.fsdecode(b"\xfe")
        cmd = sp.run([t.stage/"engine", b"\xff", ""], env={**t.env, "RAW": raw, "WHARFIE_SETTING_RAW": raw,
                     "WHARFIE_NATIVE_MODE": "activity"}, capture_output=True, timeout=10)
        require((cmd.returncode, cmd.stdout, cmd.stderr) == (17, b"", b""), "raw-environment")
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
    info = inventory()
    require(info["commit"] == os.environ["CANDIDATE_SHA"], "candidate")
    print(info)
    GO = sp.check_output(["go", "version", "-m", WITNESS], text=True).splitlines()[0].split()[-1]
    LOCKS = locks()
    locked()
    changes()
    adversaries()
