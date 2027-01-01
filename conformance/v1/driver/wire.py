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
from processes import MODE, SETTING, until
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
            selected = config if valid else variant(config, Path(directory), name)
            with fresh(selected, "wire-01", name) as t:
                if valid:
                    direct(t)
                else:
                    hostile(t)
                yield dict(t.trace(), witnessSha256=selected.locks["handler"]["sha256"])
