"""Release, scratch and pre-exec refusals at actual Linux process boundaries."""
import ctypes
import os
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cuts import barrier, finished, hold, killed, parked
from live import (EntryAudit, Release, canonical, compose, config, decoded, evidence, frame,
                  guard_image, journal, launch, make_start, ordinary, require, sample, trial)
from processes import Command, SETTING, until
from reaping import blocked, wait_past


def cutoff(options, queued):
    # The disposable build has a three-second preparation budget on both
    # sides. Stop inside the last pause *between* nonblocking read attempts.
    with trial(options, "cutoff") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        deadlines, empty = [], []

        def stop(pid, number, args):
            if obs.parents.get(pid) != cmd.proc.pid or pid not in obs.execs:
                return
            if number == 0:
                if args[0] == 5 and not deadlines:
                    deadlines.append(int(decoded(Path(f"/proc/{pid}/fd/5").read_bytes())["until"]))
                if args[0] == 8:
                    return lambda n: empty.append(n)
            elif empty == [-11]:
                return False

        audit = compose(barrier(t), files, EntryAudit((0, 35, 230), stop))
        cmd = launch(t, start, argv=["bound"], audit=audit)
        parked(t, cmd)
        guard = obs.prepared(cmd)
        obs.wait(lambda: guard in obs.parked, until(), "guard-not-paused")
        end, = deadlines
        require(empty == [-11] and time.monotonic_ns()+300_000_000 < end, "cutoff-setup")
        if queued:
            wait_past(obs, end/1e9-.2)
            obs.unpark(cmd.proc.pid)
            obs.wait(lambda: cmd.release.accepted, end/1e9, "no-queued-grant")
        wait_past(obs, end/1e9+.03)
        obs.unpark(guard)
        if not queued:
            obs.wait(lambda: guard in obs.exits, until(), "preparation-expiry")
            require(obs.exits[guard] == 110 and empty == [-11, -11] and not cmd.release.entered
                    and not obs.apps, "timeout-is-not-eof")
            obs.unpark(cmd.proc.pid)
            finished(cmd, 13, True)
            require(not list(t.root.iterdir()), "preparation-cleanup")
            print("preparation expired: final EAGAIN distinct from pre-grant EOF", flush=True)
            return
        code, out, err = cmd.finish()
        require(code == 0 and out.startswith(b"ready\n+0 ") and not err and empty == [-11, 9],
                "queued-grant")
        app, = obs.apps
        obs.stopped(app, 0)
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        obs.check_no_reply(app, frame(canonical(start)))
        raw = journal(t, start, app, reply)
        facts = evidence(files.match(app, raw), raw, len(raw)-len(reply))
        cmd.release.confirm(app, facts)
        require(cmd.release.accepted < end < int(facts["grantUpper"]) and facts["eligible"]
                and not list(t.root.iterdir()), "cutoff-release")
        print("grant queued before preparation cutoff, consumed afterwards: one verified entry", flush=True)


def refused(t, start, wide, signals):
    # These supplemental failures must never reach exec. The worker judge
    # requires an app for every grant. Trace the negative command directly,
    # binding both ends of the real pipe and requiring zero application execs.
    obs = t.observer
    release = Release(t, True)
    reads = []

    def audit(pid, number, args):
        if wide and number == 1 and pid in obs.commands and release.entered:
            if not release.accepted:
                time.sleep(.55)
        if pid != release.guard:
            return
        if number == 0 and args[0] == 8:
            def received(n):
                if n > 0:
                    require(n == 9 and sample(pid, args[1], n) == release.since.to_bytes(8)+b"\0",
                            "refused-grant")
                    reads.append(time.monotonic_ns())
            return received
        if number == 62 and args[1]:
            target = ctypes.c_int(args[0]).value
            when = time.monotonic_ns()
            return lambda rc: signals.append((target, args[1], when, rc))

    cmd = Command(obs, [t.stage/"engine", "bound"], {**t.env, SETTING: str(t.witness)},
                  data=canonical(start), audit=compose(barrier(t), release, EntryAudit((0, 1, 62), audit)))
    cmd.on_receipt = lambda c: require(c.out.startswith(b"ready\n"), "refusal-ack")
    cmd.release, cmd.reads = release, reads
    parked(t, cmd)
    guard_image(t, release.guard)
    return cmd


def disturb(path, action):
    if action == "mode":
        path.chmod(0o755)
    if action == "dirty":
        (path / "foreign").write_bytes(b"untouched")
    if action == "replace":
        path.rename(path.with_name("moved"))
        path.mkdir(0o700)
    return {p: (p.stat().st_ino, p.stat().st_mode, p.read_bytes() if p.is_file() else None)
            for p in path.parent.rglob("*") if p.name != "frames"}


def before_claim(options, action):
    with trial(options, action) as (t, files):
        cmd = launch(t, make_start(t.ids, t.path), argv=["prepared"], audit=barrier(t))
        parked(t, cmd)
        path, = t.root.glob("*/scratch")
        original = disturb(path, action)
        t.observer.unpark(cmd.proc.pid)
        finished(cmd, 8, True)
        require(not cmd.release.entered and not t.observer.apps and original == disturb(path, None),
                "prepared-scratch")
        print(f"prepared scratch {action}: refused before claim; contents intact", flush=True)


def before_exec(options, action):
    with trial(options, action) as (t, files):
        obs = t.observer
        signals = []
        cmd = refused(t, make_start(t.ids, t.path), action == "wide", signals)
        guard = cmd.release.guard
        path, = t.root.glob("*/scratch")
        source = path.with_name("frames")
        original = disturb(path, action)
        with source.open("rb") as f:
            obs.unpark(cmd.proc.pid)
            code, out, err = cmd.finish()
            read_at, = cmd.reads
            require(cmd.release.accepted and code == 10 and out.startswith(b"ready\n+")
                    and not err and obs.execs == [cmd.proc.pid, guard] and not obs.apps and not obs.adopted
                    and not any(p.stat().st_size for p in t.witness.iterdir()), "no-initializer")
            if action.startswith("setup"):
                leader, = [p for p, parent in obs.parents.items() if parent == guard]
                direct, group = signals
                failed = action == "setup-error"
                facts = evidence(f.fileno(), b"", 0)
                require(obs.exits[guard] == 0 and obs.exits[leader] == (121 if failed else -9)
                        and not Path(f"/proc/{leader}").exists() and not facts["eligible"] and facts["forced"]
                        and facts["status"] == (121 << 8 if failed else 9) and facts["empty"]
                        and 0 < int(facts["direct"]) <= direct[2] < int(facts["kill"]) <= group[2]
                        and direct[:2] == (leader, 65 if failed else 9) and group[:2] == (-leader, 9)
                        and direct[3] == facts["directResult"] == (-22 if failed else 0)
                        and group[3] == facts["killResult"] == -3, "direct-stop")
                print(f"setpgid failed: direct result {direct[3]}, group result {group[3]}, "
                      f"wait status {facts['status']}, refused", flush=True)
            else:
                wide = action == "wide"
                require((read_at-cmd.release.since >= 500_000_000) == wide
                        and obs.exits[guard] == (110 if wide else 112) and list(obs.parents) == [guard]
                        and not signals and original == disturb(path, None)
                        and os.path.samefile(f.fileno(), source) and not f.read(), "no-launch")
                print(f"after binding: {action}, accepted token, no fork or cleanup credit", flush=True)


def replaced(options, dead):
    with trial(options, "moved-scratch") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd, app = hold(t, start, helper=False, audit=files, argv=["ordinary"])
        (app.scratch / "original").write_bytes(b"preserved")
        original = disturb(app.scratch, "replace")
        if dead:
            killed(cmd)
        (t.witness/"hold-entry").unlink()
        if not dead:
            require(blocked(cmd)[:5] == [0, 0, 0, 0, True], "replacement-report")
        obs.wait(lambda: not obs.live, until())
        obs.stopped(app, 0)
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        raw = journal(t, start, app, reply)
        facts = evidence(files.match(app, raw, retained="replaced"), raw, len(raw)-len(reply))
        require(facts["group"] and facts["ended"] and not facts["eligible"] and not facts["cleaned"]
                and original == disturb(app.scratch, None)
                and os.path.samefile(files.scratch, app.scratch.with_name("moved")), "scratch-substitution")
        print(f"renamed live scratch: owner-dead={dead}, both directories retained, no cleanup credit",
              flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    regular = config(root, "probe")
    for queued in [True, False]:
        cutoff(config(root, "cutoff"), queued)
    for action in ["dirty", "mode", "replace"]:
        before_claim(regular, action)
        before_exec(regular, action)
    before_exec(regular, "wide")
    for action in ["setup", "setup-error"]:
        before_exec(config(root, action), action)
    for dead in [False, True]:
        replaced(regular, dead)
