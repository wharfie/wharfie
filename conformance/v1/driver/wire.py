"""Standalone role probes and independently bound, single-fault executables."""
import array
from copy import copy
import fcntl
import os
from pathlib import Path
import secrets
import select
import subprocess as sp
import tempfile
import termios
import time

from contract import (CALLER, HERE, TRIALS, canonical, fingerprint, frames,
                      measured, packed, require, same, sha)
from oracle import History
from processes import MODE, SETTING, until
from schedules import completion, waiting
from trial import HISTORY, NEGATIVE, build, fresh


def variant(config, directory, name):
    # Use a link-time constant. Changing a knob in the worker's environment
    # would test a different launch protocol and wouldn't bind the fault.
    target = directory / name
    options = copy(config)
    options.handler = target
    sp.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags", "-X main.variant="+name,
            "-o", target, HERE / "witness.go"], check=True, timeout=60,
           env={**os.environ, "CGO_ENABLED": "0", "GOTOOLCHAIN": "local"})
    options = build(options)
    require(options.locks["handler"] != config.locks["handler"], "wire-variant")
    source = options.descriptor["inputs"]
    source["source"] = sha(canonical(dict(witness=measured(HERE / "witness.go"), variant=name)))
    options.descriptor_hash = sha(canonical(options.descriptor))
    return options


def direct(t):
    """Exercise the handler with open stdin; do not rely on an engine pipe."""
    t.write("A")
    env = {MODE: "activity", SETTING: str(t.witness)}
    path = str(t.path)
    # A valid 4095-byte path to the same file makes the result larger than
    # one Linux page. Keep the reader closed to progress until one page fills.
    if t.trial == "backpressure":
        path = "/" * (4095-len(path)) + path
    attempt = t.ids.attempt(0)
    request = packed(dict(type="start", protocol="wharfie.activity", protocolVersion=1,
                          attemptId=attempt, revisionId=t.ids.revision, invocationId=t.ids.inv[0],
                          runId=t.ids.run, activityId="capture", fencingToken=secrets.token_hex(32),
                          input=dict(path=path), caller=CALLER))
    scratch = t.base / "scratch"
    scratch.mkdir(0o700)
    regular = t.trial == "regular-file"
    with (t.base / "stdout").open("x+b") as output, sp.Popen(
            [t.stage / "handler"], env=env, cwd=scratch, start_new_session=True,
            stdin=sp.PIPE, stderr=sp.DEVNULL, stdout=output if regular else sp.PIPE, bufsize=0) as p:
        try:
            end = until()
            if t.trial == "backpressure":
                require(fcntl.fcntl(p.stdout, fcntl.F_SETPIPE_SZ, 4096) == 4096, "pipe-size")
            for byte in request:
                require(select.select([], [p.stdin], [], max(0, end-time.monotonic()))[1]
                        and p.stdin.write(bytes([byte])) == 1, "split-write")
            if t.trial == "backpressure":
                size = array.array("i", [0])
                while size[0] < 4096:
                    require(time.monotonic() < end and p.poll() is None, "backpressure")
                    fcntl.ioctl(p.stdout, termios.FIONREAD, size)
                    time.sleep(.001)
                require(p.poll() is None, "blocked-writer")
            if not regular:
                raw = bytearray()
                while True:
                    require(select.select([p.stdout], [], [], max(0, end-time.monotonic()))[0],
                            "wire-read")
                    chunk = p.stdout.read(8192)
                    if not chunk:
                        break
                    raw.extend(chunk)
                    require(len(raw) <= 65540, "wire-size")
            require(p.wait(timeout=max(0, end-time.monotonic())) == 0, "open-input-exit")
            if regular:
                raw = (t.base / "stdout").read_bytes()
        finally:
            if p.poll() is None:
                p.kill()
                p.wait(timeout=5)
    same(list(frames(raw)), [dict(protocol="wharfie.activity", protocolVersion=1, sequence=1,
                                  attemptId=attempt, type="completed", result=fingerprint(path, "A"))],
         "direct-reply")
    require((t.witness / "wire").read_bytes() == request + raw
            and (t.witness / "entries").read_bytes() == canonical(
                dict(activityId="capture", attemptId=attempt)) + b"\n"
            and (t.witness / "synced").read_bytes() == b"\x01"
            and (t.witness / "init").read_bytes() == canonical(dict(pid=p.pid)) + b"\n",
            "direct-journal")
    t.mark(t.trial, bytes=len(raw))
    return dict(kind=t.trial, bytes=len(raw), entry=True)


def good_wire(t):
    t.admit()
    fragment = t.trial in ("split", "regular-file")
    if fragment:
        for n in range(3):
            (t.witness / f"pause-{n}").touch(0o600)
    worker = t.acquire()
    if fragment:
        for n, size in enumerate([1, 4, 5]):
            parts = t.witness / "fragments"
            t.observer.wait(lambda: parts.stat().st_size == n+1, until(), "partial-write")
            require(parts.read_bytes() == b"\1\3\1"[:n+1], "fragment-order")
            app, = t.observer.apps
            if app.transport == "file":
                require(Path(f"/proc/{app.pid}/fd/1").stat().st_size == size, "temporary-eof")
            t.check(t.authority, HISTORY[:3], [t.admission, t.epoch, t.epoch], [0], held=True)
            t.inspect(held=True)
            t.mark("fragment", bytes=size, transport=app.transport)
            (t.witness / f"pause-{n}").unlink()
    result = t.progress("WAITING", until())
    waiting(t, t.epoch)
    same(result, t.history.inspect(t.authority), "wire-wait")
    t.write("B")
    result = t.progress("COMPLETED", until()+t.ids.delay/1000)
    completion(t, t.epoch)
    same(result, t.history.inspect(t.authority), "wire-complete")
    t.output()
    t.drain(worker)
    t.mark("transport", observed=[app.transport for app in t.observer.apps])


def hostile(t):
    name = t.trial
    if name.startswith("mapper-"):
        t.write("A")
        cmd = t.command("start")
        t.finish(cmd, expected=2, error="MAPPER")
        m, = t.observer.mappers
        require(t.observer.exits[m.pid] == int(name == "mapper-exit") and
                m.argv[1:] == [str(t.path)] and not any(t.root.iterdir()), "invalid-mapper")
        t.mapper_count = 1
        t.check()
        t.mark(name, exit=2)
        return
    t.admit()
    worker = t.acquire()
    failed = name in ("failed", "protocol-failed")
    target = "FAILED" if failed else "UNCERTAIN"
    result = t.progress(target, until())
    t.interruption = "wire"
    t.history.live_failure = not failed
    t.history.variant = name
    if name == "helper":
        app, = t.observer.apps
        helper, = t.observer.helpers
        require(helper.parent == app.pid and t.observer.exits.get(helper.pid) == -9 and
                t.observer.exit_times[helper.pid] <= t.observer.exit_times[app.pid]+5,
                "surviving-helper")
    t.check(t.authority, HISTORY[:3]+["FAILED"] if failed else NEGATIVE,
            [t.admission]+[t.epoch]*3, [0])
    same(result, t.history.inspect(t.authority), "bad-wire-outcome")
    t.output()
    t.drain(worker)
    t.inspect()


def wire_checks(config):
    with tempfile.TemporaryDirectory() as directory:
        for name in TRIALS["cases"]["wire-01"]["both"]:
            valid = name in ("split", "regular-file", "backpressure")
            selected = config if name == "backpressure" else variant(config, Path(directory), name)
            if valid:
                with fresh(selected, "wire-01", name) as t:
                    observed = direct(t)
            with fresh(selected, "wire-01", name) as t:
                if valid:
                    good_wire(t)
                else:
                    hostile(t)
                row = dict(t.trace(), witnessSha256=selected.locks["handler"]["sha256"])
                if valid:
                    row["direct"] = observed
                yield row


def mapper_checks(config):
    with tempfile.TemporaryDirectory() as directory:
        for name in ("zero", "multiple", "empty", "relative", "path-4095", "path-4096",
                     "path-4097", "invalid-utf8", "timeout"):
            selected = variant(config, Path(directory), "mapper-timeout") if name == "timeout" else config
            with fresh(selected, "mapper-01", name) as t:
                args = {"zero": [], "multiple": [str(t.path), str(t.other)], "empty": [""],
                        "relative": ["relative"], "timeout": [str(t.path)],
                        "invalid-utf8": [os.fsdecode(b"/\xff")]}
                suffix = ["/"+"x"*(int(name[-4:])-1)] if name.startswith("path-") else args[name]
                argv = ["wharfie", "start", "check", "--name", t.ids.name, "--json", "--", *suffix]
                cmd = t.command("start", argv=argv)
                t.mapper_count = 1
                if name in ("path-4095", "path-4096"):
                    t.path = suffix[0]
                    t.history = History(t.ids, t.path, config.engine, config.schema)
                    t.admitted(t.finish(cmd))
                    t.inspect()
                else:
                    t.finish(cmd, expected=2, error="MAPPER")
                    t.check()
                    require(not any(t.root.iterdir()), "mapper-mutation")
                mapper, = t.observer.mappers
                require(mapper.argv[1:] == suffix, "mapper-argv")
                elapsed = t.observer.exit_times[mapper.pid] - mapper.at
                code = t.observer.exits[mapper.pid]
                if name == "timeout":
                    require(code < 0 and 4.95 <= elapsed < 6, "mapper-timeout")
                else:
                    require(code == (0 if t.history.prefix else 2) and elapsed < 5, "mapper-exit")
                t.mark(name, exit=code, elapsedMs=int(elapsed*1000))
                yield dict(t.trace(), witnessSha256=selected.locks["handler"]["sha256"])
