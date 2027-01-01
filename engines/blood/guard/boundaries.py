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


def park_read_return(obs, pid):
    # The entry audit has delivered the real syscall result. Defer only
    # the continuation of this stop, before the next nonblocking attempt.
    # Tracing nanosleep instead also stops unrelated Go threads at exit.
    resume = obs.proceed

    def park(task, sig):
        obs.proceed = resume
        require(task == pid and sig == 0 and pid not in obs.io_stops, "empty-read-stop")
        obs.parked.add(pid)

    obs.proceed = park


def cutoff(options, queued):
    # The disposable build has a three-second preparation budget on both
    # sides. Stop at the first EAGAIN *between* nonblocking read attempts.
    with trial(options, "cutoff") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        deadlines, empty, published, observed = [], [], [], []

        def stop(pid, number, args):
            if number == 8:
                if (pid == cmd.proc.pid and cmd.release.accepted and args[2] == os.SEEK_SET
                        and args[1] >= cmd.release.since):
                    require(os.path.samefile(f"/proc/{pid}/fd/{args[0]}", f"/proc/{guard}/fd/5"),
                            "bound-source")
                    return lambda result: published.append((args[1], result))
                if pid == cmd.release.guard and args[0] == 5 and args[2] == os.SEEK_CUR:
                    return lambda result: observed.append(result)
                return
            if obs.parents.get(pid) != cmd.proc.pid or pid not in obs.execs:
                return
            if args[0] == 5 and not deadlines:
                deadlines.append(int(decoded(Path(f"/proc/{pid}/fd/5").read_bytes())["until"]))
            if args[0] == 8:
                def received(n):
                    empty.append(n)
                    if empty == [-11]:
                        park_read_return(obs, pid)
                return received

        audit = compose(barrier(t), files, EntryAudit((0, 8), stop))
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
        stamp, = observed
        require(published == [(stamp, stamp)] and cmd.release.accepted <= stamp < end < int(facts["grantUpper"])
                and facts["eligible"]
                and not list(t.root.iterdir()), "cutoff-release")
        print(f"grant queued by {(end-stamp)/1e6:.1f} ms before cutoff, "
              f"consumed {(int(facts['grantUpper'])-end)/1e6:.1f} ms after: one verified entry", flush=True)


def refused(t, start, delay, signals):
    # These supplemental failures must never reach exec. The worker judge
    # requires an app for every grant. Trace the negative command directly,
    # binding both ends of the real pipe and requiring zero application execs.
    obs = t.observer
    release = Release(t, True)
    reads, deadlines, empty = [], [], []

    def audit(pid, number, args):
        if delay == "late" and obs.parents.get(pid) == cmd.proc.pid and pid in obs.execs:
            if number == 0 and args[0] == 5 and not deadlines:
                deadlines.append(int(decoded(Path(f"/proc/{pid}/fd/5").read_bytes())["until"]))
        if number == 1 and pid in obs.commands and release.entered and not release.accepted:
            if delay == "wide":
                time.sleep(.55)
            if delay == "late":
                # Stop *at write entry*, after sampling, through cutoff.
                end, = deadlines
                require(release.entered < end and release.guard in obs.parked, "late-entry")
                time.sleep(max(0, (end-time.monotonic_ns())/1e9)+.025)
                release.resumed = time.monotonic_ns()
        if pid != release.guard:
            return
        if number == 0 and args[0] == 8:
            def received(n):
                if delay == "late" and n == -11:
                    empty.append(n)
                    if len(empty) == 1:
                        park_read_return(obs, pid)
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
    if delay == "late":
        obs.wait(lambda: release.guard in obs.parked, until(), "late-guard")
        cmd.end, = deadlines
        require(empty == [-11] and time.monotonic_ns()+300_000_000 < cmd.end, "late-setup")
        wait_past(obs, cmd.end/1e9-.2)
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
        cmd = refused(t, make_start(t.ids, t.path), action, signals)
        guard = cmd.release.guard
        path, = t.root.glob("*/scratch")
        source = path.with_name("frames")
        original = disturb(path, action)
        with source.open("rb") as f:
            obs.unpark(cmd.proc.pid)
            if action == "late":
                obs.wait(lambda: cmd.release.accepted, until(), "late-grant")
                obs.unpark(guard)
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
                if action == "late":
                    grant = cmd.release
                    require(grant.since <= grant.entered < cmd.end < grant.resumed <= grant.accepted <= read_at,
                            "grant-did-not-cross-cutoff")
                    print(f"sample {(cmd.end-grant.since)/1e6:.1f} ms before cutoff, "
                          f"write resumed {(grant.resumed-cmd.end)/1e6:.1f} ms after, "
                          f"receipt {(read_at-cmd.end)/1e6:.1f} ms after", flush=True)
                require((read_at-cmd.release.since >= 500_000_000) == wide
                        and obs.exits[guard] == (110 if wide or action == "late" else 112)
                        and list(obs.parents) == [guard]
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


def removal_race(options, action):
    # Stop inside the check/name gap, at the *actual* renameat2 or rmdir.
    # An empty replacement would make a mistaken rmdir silently succeed.
    with trial(options, action) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        hidden, replacements = [], []
        abort = action == "abort-swap"

        def disturb_at_remove(pid, number, args):
            if abort:
                if pid not in obs.commands or not cmd.release.guard:
                    return
                directory, = t.root.iterdir()
                path = directory / "scratch"
            else:
                if not obs.apps or pid != obs.apps[0].parent:
                    return
                path = obs.apps[0].scratch
            if number == 316 and sample(pid, args[1], 8) == b"scratch\0":
                name = sample(pid, args[3], 33)
                require(not hidden and args[0] == args[2] and args[4] == 1 and name[-1] == 0
                        and all(c in b"0123456789abcdef" for c in name[:-1]), "private-detach")
                hidden.append(path.with_name(name[:-1].decode()))
                if action == "recreate":
                    return
                if action == "unlink":
                    path.rmdir()
                else:
                    path.rename(path.with_name("moved"))
            elif number == 263 and args[2] == 512:
                require(sample(pid, args[1], 8) != b"scratch\0", "published-rmdir")
                if action != "recreate":
                    return
                require(hidden and os.path.samefile(hidden[0], files.scratch) and not path.exists(), "late-detach")
            else:
                return
            path.mkdir(0o700)
            replacements.append(path.stat())

        race = EntryAudit((263, 316), disturb_at_remove)
        if abort:
            cmd = launch(t, start, argv=["abort"], audit=race)
            finished(cmd, 9)
            require(not cmd.release.entered and not obs.apps and obs.exits[cmd.release.guard] == 0,
                    "abort-race")
        else:
            cmd, app = hold(t, start, helper=False, audit=compose(files, race), argv=["ordinary"])
            if action == "swap":
                (app.scratch / "original").write_bytes(b"keep")
            (t.witness / "hold-entry").unlink()
            require(blocked(cmd)[:5] == [0, 0, 0, 0, True], "race-owner")
            obs.stopped(app, 0)
            reply = ordinary(t, start)
            obs.ordinary_output(app, reply)
            raw = journal(t, start, app, reply)
            facts = evidence(files.match(app, raw, retained="cleanup-race"), raw, len(raw)-len(reply))
            require(facts["group"] and facts["ended"] and not facts["cleaned"] and not facts["eligible"],
                    "race-ack")
            if action == "swap":
                moved = app.scratch.with_name("moved")
                require(os.path.samefile(moved, files.scratch) and (moved/"original").read_bytes() == b"keep",
                        "moved-contents")
            else:
                require(os.fstat(files.scratch).st_nlink == 0, "lost-original")
        path, = t.root.glob("*/scratch")
        replacement, = replacements
        require(os.path.samestat(path.lstat(), replacement) and not list(path.iterdir())
                and not hidden[0].exists() and path.with_name("frames").exists(), "lost-replacement")
        print(f"scratch cleanup {action}: empty replacement survived at public name, no ACK", flush=True)


def partial_setup(options, action, replace=False):
    with trial(options, action) as (t, files):
        obs = t.observer
        errors, entries = [], []

        def failed(pid, number, args):
            if pid not in obs.commands or ctypes.c_int(args[0]).value != -1:
                return
            directory, = t.root.iterdir()
            path = directory if action == "open-attempt" else directory / "scratch"
            require((directory/"frames").exists() == (action != "open-attempt")
                    and path.exists() == (action != "mkdir-scratch"), "partial-site")
            if replace:
                path.rename(path.with_name("moved"))
                path.mkdir(0o700)
                entries.extend((p, p.stat()) for p in (path, path.with_name("moved")))
            return lambda rc: errors.append((number, rc))

        call = 258 if action == "mkdir-scratch" else 257  # mkdirat / openat
        cmd = launch(t, make_start(t.ids, t.path), audit=EntryAudit((call,), failed))
        finished(cmd, 7)
        require(errors == [(call, -9)] and not obs.parents and not cmd.release.entered, "partial-failure")
        if replace:
            require(all(os.path.samestat(path.lstat(), info) for path, info in entries), "partial-substitute")
        else:
            require(not list(t.root.iterdir()), "partial-residue")
        print(f"{action} EBADF: substituted={replace}, owned cleanup or both inodes preserved", flush=True)


def incomplete_join(options):
    with trial(options, "unconfirmed-abort") as (t, files):
        obs = t.observer
        waits, changes = [], []

        def joined(pid, number, args):
            if number == 61 and pid in obs.commands:
                return lambda rc: waits.append(rc)
            if number in (263, 316) and cmd.release.guard:
                changes.append(number)

        cmd = launch(t, make_start(t.ids, t.path), argv=["abort"], audit=EntryAudit((61, 263, 316), joined))
        finished(cmd, 9)
        directory, = t.root.iterdir()
        require(waits[-3:] == [cmd.release.guard, -22, -22] and obs.exits[cmd.release.guard] == 0
                and not obs.apps and not cmd.release.entered and not changes
                and (directory/"scratch").is_dir() and (directory/"frames").read_bytes() == b"",
                "unconfirmed-join")
        print("abort: guard waited, ECHILD unconfirmed on both sweeps; no deletion or ACK", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    regular = config(root, "probe")
    for queued in [True, False]:
        cutoff(config(root, "cutoff"), queued)
    before_exec(config(root, "cutoff"), "late")
    for action in ["dirty", "mode", "replace"]:
        before_claim(regular, action)
        before_exec(regular, action)
    before_exec(regular, "wide")
    for action in ["setup", "setup-error"]:
        before_exec(config(root, action), action)
    for dead in [False, True]:
        replaced(regular, dead)
    for action in ["swap", "unlink", "recreate", "abort-swap"]:
        removal_race(regular, action)
    for action in ["open-attempt", "mkdir-scratch", "open-scratch"]:
        fault = config(root, action)
        partial_setup(fault, action)
        if action != "mkdir-scratch":
            partial_setup(fault, action, replace=True)
    incomplete_join(config(root, "join"))
