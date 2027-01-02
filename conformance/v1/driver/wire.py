"""Standalone role probes and independently bound, single-fault executables."""
from contextlib import closing
from copy import copy
import fcntl
import os
from pathlib import Path
import secrets
import subprocess as sp
import tempfile
import time

from contract import (CALLER, HERE, MANIFEST, MIB, SCHEDULES, TRIALS, actions, canonical, fingerprint, frames,
                      measured, packed, require, same, sha)
from oracle import History, wire_bytes
from private_facts import pin_store
from processes import MODE, SETTING, MapperTimeout, NoRequests, traced_child, until, wall
from schedules import CaptureClock, completion, correlate, due_bounds, provably_early, waiting
from trial import HISTORY, NEGATIVE, build, contents, fresh

WIRE = SCHEDULES["probes"]["wire-01"]


def variant(config, directory, name):
    # Use a link-time constant. Changing a knob in the worker's environment
    # would test a different launch protocol and wouldn't bind the fault.
    target = directory / name
    options = copy(config)
    options.handler = target
    options.handler_variant = name
    sp.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags", "-X main.variant="+name,
            "-o", target, HERE / "witness.go"], check=True, timeout=60,
           env={**os.environ, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"})
    options = build(options)
    require(options.locks["handler"] != config.locks["handler"], "wire-variant")
    source = options.descriptor["inputs"]
    source["source"] = sha(canonical(dict(witness=measured(HERE / "witness.go"), variant=name)))
    options.descriptor_hash = sha(canonical(options.descriptor))
    return options


def arm_fragments(t):
    t.observer.expect_stdout("activity", wire_bytes(t.trial, t.path, t.ids.attempt(0)))
    for n in range(3):
        (t.witness / f"pause-{n}").touch(0o600)


def fragments(t):
    for n, size in enumerate([1, 4, 5]):
        parts = t.witness / "fragments"
        end = time.monotonic()+5
        t.observer.wait(lambda: parts.stat().st_size == n+1, end, "partial-write")
        app, = t.observer.apps
        require(t.observer.writes == [(1, 1), (3, 3), (1, 1)][:n+1]
                and app.pid in t.observer.live, "fragment-order")
        if app.transport == "file":
            fd = t.observer.outputs[app.pid]
            require(os.fstat(fd).st_size == size and len(os.pread(fd, size+1, 0)) == size,
                    "temporary-eof")
        if not t.observer.direct:
            t.check(t.authority, HISTORY[:3], [t.admission, t.epoch, t.epoch], [0], held=True)
            t.inspect(held=True)
        t.note("fragment", bytes=size, transport=app.transport)
        require(time.monotonic() < end, "stalled-write")
        (t.witness / f"pause-{n}").unlink()


def pressure(observer):
    return any(actual == -11 or 0 < actual < requested for requested, actual in observer.writes)


def written(t, raw):
    t.observer.check_stdout(t.observer.apps[0])
    require(t.observer.expected_stdout == raw, "physical-stdout")
    total = 4 + int.from_bytes(raw[:4])
    require(total == len(raw) == sum(max(0, n) for _, n in t.observer.writes), "write-count")
    transport = t.observer.apps[0].transport
    if t.trial == "backpressure":
        require(total == WIRE["pressureBodyBytes"]+4 and raw[4:6] == b"{ ", "pressure-body")
        if transport == "pipe":
            require(pressure(t.observer), "missing-pressure")
    return dict(transport=transport, bytes=total, writes=len(t.observer.writes),
                pressure=pressure(t.observer))


def direct(t):
    """Exercise the handler with open stdin; do not rely on an engine pipe."""
    t.write("A")
    env = {MODE: "activity", SETTING: str(t.witness)}
    path = str(t.path)
    attempt = t.ids.attempt(0)
    request = packed(dict(type="start", protocol="wharfie.activity", protocolVersion=1,
                          attemptId=attempt, revisionId=t.ids.revision, invocationId=t.ids.inv[0],
                          runId=t.ids.run, activityId="capture", fencingToken=secrets.token_hex(32),
                          input=dict(path=path), caller=CALLER))
    scratch = t.base / "scratch"
    scratch.mkdir(0o700)
    regular = t.trial == "regular-file"
    obs = t.observer
    obs.direct = True
    arm_fragments(t)
    with (t.base / "stdout").open("x+b") as output, sp.Popen(
            [t.stage / "handler"], env=env, cwd=scratch, start_new_session=True,
            preexec_fn=traced_child,
            stdin=sp.PIPE, stderr=sp.DEVNULL, stdout=output if regular else sp.PIPE, bufsize=0) as p:
        obs.initial.add(p.pid)
        obs.live.add(p.pid)
        try:
            end = until()
            if t.trial == "backpressure":
                require(fcntl.fcntl(p.stdout, fcntl.F_SETPIPE_SZ, 4096) == 4096, "pipe-size")
            for byte in request:
                require(p.stdin.write(bytes([byte])) == 1, "split-write")
            fragments(t)
            if t.trial == "backpressure":
                obs.wait(lambda: pressure(obs), end, "blocked-writer")
            raw = bytearray()
            if p.stdout:
                os.set_blocking(p.stdout.fileno(), False)

            def done():
                if p.stdout:
                    chunk = p.stdout.read(65536)
                    if chunk:
                        raw.extend(chunk)
                        require(len(raw) <= MIB+4, "wire-size")
                    if chunk != b"":
                        return False
                return not obs.live

            obs.wait(done, end, "direct-watchdog")
            p.returncode = obs.exits[p.pid]
            if regular:
                raw = (t.base / "stdout").read_bytes()
        finally:
            if p.returncode is None:
                obs.close()
                p.returncode = obs.exits.get(p.pid)
    same(list(frames(raw)), [dict(protocol="wharfie.activity", protocolVersion=1, sequence=1,
                                  attemptId=attempt, type="completed", result=fingerprint(path, "A"))],
         "direct-reply")
    require((t.witness / "wire").read_bytes() == request + raw
            and (t.witness / "entries").read_bytes() == canonical(
                dict(activityId="capture", attemptId=attempt)) + b"\n"
            and (t.witness / "synced").read_bytes() == b"\x01"
            and (t.witness / "init").read_bytes() == canonical(dict(pid=p.pid)) + b"\n",
            "direct-journal")
    require(obs.apps[0].transport == ("file" if regular else "pipe"), "direct-transport")
    return written(t, raw)


def good_wire(t):
    t.actions.insert(0, "direct-handler")
    t.admit()
    arm_fragments(t)
    with closing(CaptureClock(t, None)) as bracket:
        worker = t.acquire()
        fragments(t)
        result = t.progress("WAITING", until())
        waiting(t, t.epoch)
        same(result, t.history.inspect(t.authority), "wire-wait")
        # As on replay, S is the observed completion and never the claim.
        # A consistent but earlier D could otherwise pass everything below.
        bracket.check(worker, t.poll_ms)
    wire = (t.witness / "wire").read_bytes()
    transport = written(t, wire[4+int.from_bytes(wire[:4]):])
    t.mark("wait-committed", **transport)
    t.write("B")
    offset = correlate()
    due = t.history.timer["dueAtUnixMs"]
    require(wall() < due, "wire-replacement")
    result = t.progress("COMPLETED", until()+t.ids.delay/1000)
    completion(t, t.epoch)
    same(result, t.history.inspect(t.authority), "wire-complete")
    bounds = due_bounds(due, offset, correlate(), t.ids.delay)
    verify = t.observer.apps[1]
    # As for a real takeover, an exec that one permitted clock offset places
    # before D proves nothing, and a grant fails only when all of them do.
    require(verify.unix_ms >= due and verify.at*1000 >= bounds[1]
            and not provably_early(t.observer.releases[verify.pid], bounds), "early-wire-release")
    t.mark("inspect-completed")
    t.output()
    t.drain(worker)
    t.inspect()
    t.mark("inspect-idle")
    same(t.actions, WIRE["actions"], "wire-order")


def shutdown(t, app):
    # The writer is stopped before its first stdout byte can be seen.
    # Bound even the reporter's exit by that conservative starting point.
    obs = t.observer
    first = obs.first_write[app.pid]
    last = max(obs.exit_times[p.pid] for p in [app, *obs.helpers])
    bound = WIRE["malformed"]["shutdown"]["wholeGroupMs"] / 1000
    reaped = max(last, obs.exit_times[app.parent])
    require(first <= last and reaped <= first+bound, "wire-shutdown")
    t.note("whole-group-exit", elapsedUs=int((reaped-first)*1e6)+1)


def hostile(t):
    name = t.trial
    expected = wire_bytes(name, t.path, t.ids.attempt(0))
    if name.startswith("mapper-"):
        before = t.check(), contents(t.root), contents(t.witness)
        t.observer.expect_stdout("mapper", expected)
        cmd = t.command("start")
        t.finish(cmd, expected=2, error="MAPPER")
        m, = t.observer.mappers
        code = WIRE["mapperFaults"]["trials"][name]["exit"]
        t.observer.check_stdout(m, code)
        shutdown(t, m)
        require(not m.scratch.exists() and m.argv[1:] == [str(t.path)], "invalid-mapper")
        t.mapper_count = 1
        t.mark("start", exit=2, mapperExit=code, bytes=len(expected))
        require((t.check(), contents(t.root), contents(t.witness)) == before
                and not t.observer.cli and not t.observer.live, "mapper-mutation")
        t.mark("check-unchanged")
        same(t.actions, actions(WIRE["mapperFaults"]["actions"]), "mapper-wire-order")
        return
    t.admit()
    t.observer.expect_stdout("activity", expected)
    t.observer.watch_input = name in ("effect-request", "effect-request-failed")

    failed = name in ("failed", "protocol-failed")
    t.history.live_failure = not failed
    t.history.variant = name
    if t.observer.watch_input:
        pin_store(t)
    effects = NoRequests(t) if t.observer.watch_input else None
    worker = t.acquire(audit=effects)
    target = "FAILED" if failed else "UNCERTAIN"
    result = t.progress(target, until())
    t.interruption = "wire"
    app, = t.observer.apps
    recipe = WIRE["failures" if failed else "malformed"]
    code = recipe["exit"] if failed else recipe["trials"][name]["exit"]
    t.observer.check_stdout(app, code)
    if not failed:
        shutdown(t, app)
    if name == "helper":
        helper, = t.observer.helpers
        require(helper.parent == app.pid and t.observer.exits.get(helper.pid) == -9 and
                app.at < helper.at < t.observer.exit_times[app.pid]
                <= t.observer.exit_times[helper.pid] <= t.observer.exit_times[app.pid]+5,
                "surviving-helper")
    snapshot = t.check(t.authority, HISTORY[:3]+["FAILED"] if failed else NEGATIVE,
                       [t.admission]+[t.epoch]*3, [0])
    if effects:
        effects.check_snapshot(snapshot)
        require(recipe["trials"][name]["writes"] == 1 and len(expected) <= 4096 and
                t.observer.writes == [(len(expected), len(expected))], "effect-writes")
        require(t.path.read_bytes() == MANIFEST["files"]["A"]["utf8"].encode()
                and not t.other.exists() and not t.observer.helpers and not t.observer.cli,
                "effect-side-effect")
        t.note("ordinary-component", hostReplyBytes=0, externalRequests=0, effectRecords=0, stdoutEnded=True,
               writes=1, acceptedBytes=len(expected), exit=code)
    same(result, t.history.inspect(t.authority), "bad-wire-outcome")
    t.mark("inspect-failed" if failed else "inspect-blocked", bytes=len(expected), exit=code)
    t.output()
    t.drain(worker)
    idle = t.inspect()
    if effects:
        effects.check_snapshot(idle)
    t.mark("inspect-idle")
    same(t.actions, actions(recipe["actions"]), "fault-wire-order")


def wire_checks(config):
    with tempfile.TemporaryDirectory() as directory:
        for name in TRIALS["cases"]["wire-01"]["both"]:
            valid = name in ("split", "regular-file", "backpressure")
            selected = variant(config, Path(directory), name)
            if valid:
                with fresh(selected, "wire-01", name, name="direct") as t:
                    observed = direct(t)
            with fresh(selected, "wire-01", name) as t:
                if valid:
                    good_wire(t)
                else:
                    hostile(t)
                row = t.trace()
                if valid:
                    row["direct"] = observed
                yield row


def mapper_checks(config):
    spec = SCHEDULES["probes"]["mapper-01"]
    with tempfile.TemporaryDirectory() as directory:
        for name, values in spec["suffix"].items():
            selected = variant(config, Path(directory), "mapper-timeout") if name == "timeout" else config
            with fresh(selected, "mapper-01", name) as t:
                before = t.check(), contents(t.root), contents(t.witness)
                tokens = dict(N=t.ids.name, P=str(t.path), Q=str(t.other))
                suffix = []
                for item in values:
                    if item.startswith("path:"):
                        suffix.append("/"+"x"*(int(item[5:])-3)+"é")
                    elif item.startswith("hex:"):
                        suffix.append(os.fsdecode(bytes.fromhex(item[4:])))
                    else:
                        suffix.append(tokens.get(item, item))
                argv = [tokens.get(a, a) for a in MANIFEST["commands"]["start"][:-1]] + suffix
                accepted = name in spec["accept"]
                response = packed(dict(processVersion=1, input=dict(path=suffix[0]))) if accepted else b""
                t.observer.expect_stdout("mapper", response)
                timeout = MapperTimeout(t.observer) if name == "timeout" else None
                cmd = t.command("start", argv=argv, audit=timeout)
                t.mapper_count = 1
                t.mark("invoke")
                if accepted:
                    t.path = suffix[0]
                    t.history = History(t.ids, t.path, config.engine, config.schema)
                    t.admitted(t.finish(cmd))
                    t.inspect()
                    t.mark("inspect-ready")
                else:
                    t.finish(cmd, expected=2, error="MAPPER")
                    require((t.check(), contents(t.root), contents(t.witness)) == before
                            and not t.observer.cli, "mapper-mutation")
                    t.mark("check-unchanged")
                same(t.actions, spec["acceptActions" if accepted else "refuseActions"], "mapper-order")
                mapper, = t.observer.mappers
                require(mapper.argv[1:] == suffix, "mapper-argv")
                if timeout:
                    timeout.verify(t, cmd, mapper, spec["timeoutMs"] / 1000)
                elapsed = t.observer.exit_times[mapper.pid] - mapper.at
                code = t.observer.exits[mapper.pid]
                if not timeout:
                    require(code == (0 if t.history.prefix else 2) and elapsed < spec["timeoutMs"]/1000,
                            "mapper-exit")
                t.observer.check_stdout(mapper, code)
                require(not mapper.scratch.exists() and not t.observer.live, "mapper-cleanup")
                t.note(name, exit=code, elapsedMs=int(elapsed*1000))
                yield t.trace()
