"""Time blocked and incomplete I/O; separately require rejection without EOF."""
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cuts import finished
from live import (MIB, NoRequests, canonical, compose, config, evidence, frame, launch,
                  make_start, require, sha, trial, variant, wire_bytes)
from processes import SETTING, guard_signals


def held_open(options, name):
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        host = frame(canonical(start))
        attempt = start["attemptId"]
        request = name == "request"
        if request:
            reply = wire_bytes("effect-request", t.path, attempt)[:271]
            require(reply[:4] == b"\0\0\x01\x0b", "request-prefix")
        else:
            reply = frame(canonical(dict(protocol="wharfie.activity", protocolVersion=1,
                                         type="completed", result=None, attemptId=attempt, sequence=1)))
        obs.expect_stdout("activity", reply)
        effects = NoRequests(obs, t.root) if request else None
        cmd = launch(t, start, audit=compose(files, effects, guard_signals(obs)))
        finished(cmd, 10)
        app, = obs.apps
        obs.check_stdout(app, -9)
        obs.check_no_reply(app, host)
        require(obs.writes == [(len(reply), len(reply))] and not obs.helpers
                and t.path.read_bytes() == b"alpha\n" and not t.other.exists(), "single-write")
        if effects:
            effects.finish()
        raw = host+reply
        facts = evidence(files.match(app, raw), raw, len(host))
        cmd.release.confirm(app, facts)
        first = obs.first_write[app.pid]
        term, kill = (obs.signals[app.pid][sig] for sig in (15, 9))
        require(first+(0 if request else 5) <= int(facts["rejected"])/1e9 <= term < kill
                <= obs.exit_times[app.pid] <= obs.exit_times[app.parent] <= first+(5 if request else 10)
                and term-first < (2 if request else 7) and not facts["eligible"] and facts["forced"]
                and facts["group"] and facts["ended"] and facts["cleaned"], "held-open-shutdown")
        print(f"{name} held open after {len(reply)} bytes: TERM {term-first:.3f}s, "
              f"KILL {kill-first:.3f}s, reporter exit {obs.exit_times[app.parent]-first:.3f}s, "
              "no second frame or host reply", flush=True)


def stalled(options, reading):
    name = "partial-header" if reading else "partial-start"
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        if reading:
            (t.witness / "pause-0").touch()
            obs.expect_stdout("activity", b"\0")
        else:
            (t.witness / "observe-header").touch()
            obs.watch_input = True
            start["input"]["payload"] = "x"*850000
        cmd = launch(t, start, audit=files)
        finished(cmd, 10)
        app, = obs.apps
        host = frame(canonical(start))
        if reading:
            obs.check_stdout(app, -15)
            obs.check_no_reply(app, host)
            raw = host + b"\0"
            sent = len(host)
            fd = files.match(app, raw)
            first = obs.first_write[app.pid]
        else:
            obs.stopped(app, -15)
            obs.ordinary_output(app, b"")
            (fd, raw), = files.candidates(app, 1, len(host)-1)
            require(host.startswith(raw) and (t.witness / "header").read_bytes() == b"\x01"
                    and not (t.witness / "entries").stat().st_size, "partial-prefix")
            obs.delivery(raw, final=True)
            sent = len(raw)
            first = cmd.release.since/1e9
        facts = evidence(fd, raw, sent)
        cmd.release.confirm(app, facts)
        require(first+5 <= int(facts["rejected"])/1e9 <= int(facts["term"])/1e9
                <= obs.exit_times[app.pid] <= obs.exit_times[app.parent] <= first+10
                and not facts["eligible"] and facts["group"] and facts["cleaned"], "stall-bound")
        print(f"{name}: stalled 5s, accepted {sent} input and {len(raw)-sent} output bytes, no resend", flush=True)


def large_logs(options):
    # The driver's syscall comparator has a one-body ceiling. For this extra
    # multi-frame leg check the whole receipt, synced journal and array digest.
    with trial(options, "logs") as (t, files):
        start = make_start(t.ids, t.path)
        base = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=start["attemptId"])
        rows = []
        for i in range(1, 6):
            row = dict(base, type="log", sequence=i, fields={}, level="info", message="")
            row["message"] = "x"*(MIB-len(canonical(row)))
            rows.append(row)
        rows.append(dict(base, sequence=6, type="completed", result=None))
        raw = frame(canonical(start))+b"".join(frame(canonical(row)) for row in rows)
        result = subprocess.run([t.stage / "engine", "logs"], input=canonical(start),
                                capture_output=True, timeout=30, env={**t.env, SETTING: str(t.witness)})
        require(result.returncode == 0 and not result.stderr and not list(t.root.iterdir()) and
                result.stdout.endswith(f"{len(raw)} {sha(raw)} {sha(canonical(rows))}\n".encode())
                and (t.witness / "wire").read_bytes() == raw, "live-log-digest")
        print("five 1 MiB logs and completed: live collection, raw and canonical array digests match", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    held_open(config(root, handler="request"), "request")
    held_open(config(root, handler="terminal"), "terminal")
    large_logs(config(root, "probe", "logs"))
    stalled(config(root), False)
    with tempfile.TemporaryDirectory() as directory:
        stalled(variant(config(root), Path(directory), "split"), True)
