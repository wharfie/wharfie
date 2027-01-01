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
from processes import EntryAudit, SETTING, guard_signals, thread_group


class OneWrite(EntryAudit):
    """Observe the single output syscall, not every syscall up to forced death."""

    def __init__(self, obs, expected):
        self.obs = obs
        self.expected = expected
        self.at = None
        super().__init__((1, 20), self.record)

    def record(self, pid, number, args):
        if args[0] != 1 or not self.obs.apps or thread_group(pid) != self.obs.apps[0].pid:
            return
        # The driver's launch audit already armed the corresponding syscall
        # exit. Its all-thread channel records only the kernel-accepted bytes.
        require(number == 1 and args[2] == len(self.expected) and self.at is None
                and pid in self.obs.io_stops, "single-write")
        self.at = time.monotonic()

    def confirm(self, app, code):
        self.obs.stopped(app, code)
        require(self.at is not None and app.pid not in self.obs.writers, "missing-write")
        self.obs.ordinary_output(app, self.expected)
        return self.at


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
        output = OneWrite(obs, reply)
        effects = NoRequests(t, guard_only=True) if request else None
        cmd = launch(t, start, audit=compose(files, effects, output, guard_signals(obs)))
        finished(cmd, 10)
        app, = obs.apps
        first = output.confirm(app, -9)
        obs.check_no_reply(app, host)
        require(not obs.helpers and t.path.read_bytes() == b"alpha\n" and not t.other.exists(), "effects")
        raw = host+reply
        if effects:
            effects.check_guard(raw)
        facts = evidence(files.match(app, raw), raw, len(host))
        cmd.release.confirm(app, facts)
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
        output = None
        if reading:
            (t.witness / "pause-0").touch()
            output = OneWrite(obs, b"\0")
        else:
            (t.witness / "observe-header").touch()
            obs.watch_input = True
            start["input"]["payload"] = "x"*850000
        cmd = launch(t, start, audit=compose(files, output))
        finished(cmd, 10)
        app, = obs.apps
        host = frame(canonical(start))
        if reading:
            first = output.confirm(app, -15)
            obs.check_no_reply(app, host)
            require((t.witness / "fragments").read_bytes() == b"\x01", "stalled-fragment")
            raw = host + b"\0"
            sent = len(host)
            fd = files.match(app, raw)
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


def exhausted(options):
    # As in large_logs, the complete output exceeds the driver's one-body
    # comparator. Pin the original inode before allowing log nine to start.
    with trial(options, "raw") as (t, files):
        start = make_start(t.ids, t.path)
        host = frame(canonical(start))
        base = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=start["attemptId"],
                    type="log", fields={}, level="info", message="")
        raw = host+b"".join(frame(canonical(dict(base, sequence=i)).ljust(MIB)) for i in range(1, 10))
        wire = t.witness / "wire"
        with subprocess.Popen([t.stage / "engine"], env={**t.env, SETTING: str(t.witness)},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
            try:
                p.stdin.write(canonical(start))
                p.stdin.close()
                end = time.monotonic()+10
                while wire.stat().st_size < len(host)+8*(MIB+4):
                    require(p.poll() is None and time.monotonic() < end, "raw-eight")
                    time.sleep(.002)
                path, = t.root.glob("*/frames")
                with path.open("rb") as source:
                    before = time.monotonic_ns()
                    (t.witness / "last").touch()
                    require(p.wait(timeout=5) == 10 and p.stdout.read() == b"ready\n" and
                            not p.stderr.read() and wire.read_bytes() == raw, "raw-held")
                    facts = evidence(source.fileno(), raw, len(host))
            finally:
                if p.poll() is None:
                    p.kill()
        require(before <= int(facts["rejected"]) <= int(facts["detected"]) <= int(facts["term"])
                < before+2_000_000_000 and facts["termResult"] == facts["killResult"] == 0
                and facts["status"] == 9 and facts["group"] and facts["ended"] and facts["forced"]
                and facts["cleaned"] and not facts["eligible"] and not list(t.root.iterdir()),
                "raw-exhaustion")
        print("nine 1 MiB nonterminal log bodies: held open, all bytes retained, "
              "TERM and KILL without another header", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    held_open(config(root, handler="request"), "request")
    held_open(config(root, handler="terminal"), "terminal")
    large_logs(config(root, "probe", "logs"))
    exhausted(config(root, handler="raw"))
    stalled(config(root), False)
    with tempfile.TemporaryDirectory() as directory:
        stalled(variant(config(root), Path(directory), "split"), True)
