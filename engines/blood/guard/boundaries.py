"""Release, scratch, shutdown and evidence at Linux process boundaries."""
from contextlib import contextmanager
import ctypes
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cuts import SHUTDOWN, barrier, broadcast, finished, hold, killed, parked
from limits import OneWrite
from live import (CATCHABLE, EntryAudit, FAULTS, NoRequests, Release, WITHHELD, canonical, compose,
                  config, decoded, evidence, frame, guard_image, journal, launch, make_start, ordinary,
                  require, sample, signal_state, signals_withheld, trial, wire_bytes)
from processes import Command, SETTING, guard_signals, lookup, until
from reaping import blocked, child, wait_past


def park_return(obs, pid):
    # The entry audit has delivered the real syscall result. Defer only
    # the continuation of this stop, before the next nonblocking attempt.
    # Tracing nanosleep instead also stops unrelated Go threads at exit.
    resume = obs.proceed

    def park(task, sig):
        obs.proceed = resume
        require(task == pid and sig == 0 and pid not in obs.io_stops, "syscall-return-stop")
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
                        park_return(obs, pid)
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


# Scratch fills after the fork, and then the child never enters its image.
PRE_EXEC = {"refill": "the child check", "exec": "a failed exec", "kill": "SIGKILL"}


def refused(t, start, delay, signals):
    # These supplemental failures must never reach exec. The worker judge
    # requires an app for every grant. Trace the negative command directly,
    # binding both ends of the real pipe and requiring zero application execs.
    obs = t.observer
    release = Release(t, True)
    reads, deadlines, empty, writes = [], [], [], []
    host = frame(canonical(start))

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
        if number == 81 and delay in ("refill", "kill") and release.guard and obs.parents.get(pid) == release.guard:
            require(args[0] == 11, "child-scratch-fd")
            return False  # fchdir(SCRATCH), after fork and before the child's fresh()
        if number == 322 and delay == "exec" and obs.parents.get(pid) == release.guard:
            return False  # execveat, after fresh() and the last check
        if pid != release.guard:
            return
        if delay in PRE_EXEC and number == 1 and args[0] not in (9, 10):
            require(args[2] == len(host) and sample(pid, args[1], len(host)) == host
                    and os.readlink(f"/proc/{pid}/fd/{args[0]}").startswith("pipe:"), "pre-exec-write")
            return lambda rc: writes.append(rc)
        if number == 0 and args[0] == 8:
            def received(n):
                if delay == "late" and n == -11:
                    empty.append(n)
                    if len(empty) == 1:
                        park_return(obs, pid)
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
                  data=canonical(start), audit=compose(barrier(t), release, EntryAudit((0, 1, 62, 81, 322), audit)))
    cmd.on_receipt = lambda c: require(c.out.startswith(b"ready\n"), "refusal-ack")
    cmd.release, cmd.reads, cmd.writes = release, reads, writes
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
        start = make_start(t.ids, t.path)
        cmd = refused(t, start, action, signals)
        guard = cmd.release.guard
        path, = t.root.glob("*/scratch")
        source = path.with_name("frames")
        original = disturb(path, action)
        with source.open("rb") as f:
            obs.unpark(cmd.proc.pid)
            if action == "late":
                obs.wait(lambda: cmd.release.accepted, until(), "late-grant")
                obs.unpark(guard)
            if action in PRE_EXEC:
                host = frame(canonical(start))
                obs.wait(lambda: cmd.writes and any(obs.parents.get(p) == guard for p in obs.parked),
                         until(), "child-scratch-stop")
                leader, = [p for p, parent in obs.parents.items() if parent == guard]
                require(leader in obs.parked and os.getpgid(leader) == leader and cmd.writes == [len(host)]
                        and path.samefile(f"/proc/{leader}/{'cwd' if action == 'exec' else 'fd/11'}")
                        and not any(path.iterdir()),
                        "postfork-scratch")
                original = disturb(path, "dirty")
                if action == "kill":
                    os.kill(leader, signal.SIGKILL)
                else:
                    obs.unpark(leader)
            code, out, err = cmd.finish()
            read_at, = cmd.reads
            require(cmd.release.accepted and code == 10 and out.startswith(b"ready\n+")
                    and not err and obs.execs == [cmd.proc.pid, guard] and not obs.apps and not obs.adopted
                    and not any(p.stat().st_size for p in t.witness.iterdir()), "no-initializer")
            if action in PRE_EXEC:
                facts = evidence(f.fileno(), host, len(host))
                code, status = (-9, 9) if action == "kill" else (121, 121 << 8)
                require(obs.exits[guard] == 0 and obs.exits[leader] == code and not Path(f"/proc/{leader}").exists()
                        and facts["pid"] == leader and facts["status"] == status and facts["empty"]
                        and facts["groupExited"] and facts["stdoutEnded"] and not facts["eligible"]
                        and not facts["cleaned"] and os.path.samefile(f.fileno(), source)
                        and original == disturb(path, None), "child-refusal-retention")
                print(f"scratch filled before {PRE_EXEC[action]}: child exit {code}, no exec, "
                      "foreign file and frames intact", flush=True)
            elif action.startswith("setup"):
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


def restrictive_setup(options, failure):
    # Provision the fixture first. Only the new process tree should inherit
    # a mask that would strip even the owner's read/write/search bits.
    with trial(options, "restrictive-umask") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        masks, errors, final, inherited = [], [], [], []

        def owner_mask(pid):
            status = Path(f"/proc/{pid}/status").read_text().splitlines()
            value, = [line.split()[1] for line in status if line.startswith("Umask:")]
            return int(value, 8)

        def modes():
            directory, = t.root.iterdir()
            require(directory.lstat().st_mode == stat.S_IFDIR | 0o700
                    and (directory/"frames").lstat().st_mode == stat.S_IFREG | 0o600
                    and (directory/"scratch").lstat().st_mode == stat.S_IFDIR | 0o700, "setup-modes")

        def audit(pid, number, args):
            if pid not in obs.commands:
                return
            if number == 1 and not inherited:  # "ready", before preparation
                inherited.append(signal_state(pid))
            if number == 95:  # umask
                return lambda prior: masks.append((prior, args[0]))
            if number == 257 and ctypes.c_int(args[0]).value == -1:
                modes()  # open-scratch fails after publishing both original inodes
                return lambda rc: errors.append(rc)
            if number in (60, 231):  # exit / exit_group, after prepare's error unwinds
                final.append(owner_mask(pid))

        watch = compose(barrier(t), EntryAudit((1, 60, 95, 231, 257), audit))
        prior = os.umask(0o777)
        try:
            with signals_withheld():
                cmd = launch(t, start, argv=["prepared"], audit=watch)
        finally:
            os.umask(prior)
        if failure:
            finished(cmd, 7)
            require(errors == [-9] and not obs.parents and not cmd.release.entered, "restrictive-rollback")
        else:
            parked(t, cmd)
            modes()
            require(owner_mask(cmd.proc.pid) == 0o777 and not errors and not cmd.release.entered,
                    "prepared-umask")
            # With SIGCHLD ignored the kernel discards the guard's status.
            # launch() checks the handler's own signal state at its exec.
            (held, ignored), = inherited
            require(held >= WITHHELD and ignored >= CATCHABLE-FAULTS, "inherited-signals")
            for pid in (cmd.proc.pid, cmd.release.guard):
                held, ignored = signal_state(pid)
                require(held >= WITHHELD and CATCHABLE-FAULTS-ignored == {signal.SIGCHLD}, "prepared-signals")
            obs.unpark(cmd.proc.pid)
            code, out, err = cmd.finish()
            require(code == 0 and out.startswith(b"ready\n+0 ") and not err, "restrictive-completion")
            app, = obs.apps
            obs.stopped(app, 0)
            reply = ordinary(t, start)
            obs.ordinary_output(app, reply)
            journal(t, start, app, reply)
        require(masks == [(0o777, 0o077), (0o077, 0o777)] and final == [0o777]
                and not list(t.root.iterdir()), "restore-umask")
        print(f"owner umask 0777: exact private modes, restored after "
              f"{'open-scratch EBADF' if failure else 'prepare'}, no residue", flush=True)


def interrupted(options):
    # The held-open sender ignores TERM. Hold just the injected interruption
    # past escalation, then demand a successful group KILL before waitpid.
    with trial(options, "interrupted-peek") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        host = frame(canonical(start))
        reply = wire_bytes("effect-request", t.path, start["attemptId"])[:271]
        output = OneWrite(obs, reply)
        effects = NoRequests(t, guard_only=True)
        markers, groups, waits = [], [], []

        def observe(pid, number, args):
            if pid != cmd.release.guard:
                return
            if number == 1 and args[0] == 2:
                require(args[2] == 1 and sample(pid, args[1], 1) == b"!", "interrupt-marker")
                markers.append(time.monotonic())
                return False
            if number == 62 and args[1] in (signal.SIGTERM, signal.SIGKILL):
                target = ctypes.c_int(args[0]).value
                at = time.monotonic()
                return lambda rc: groups.append((target, args[1], rc, at))
            if number == 61:
                at = time.monotonic()
                return lambda rc: waits.append((rc, at))

        cmd = launch(t, start, audit=compose(files, effects, output, guard_signals(obs),
                                             EntryAudit((1, 61, 62), observe)))
        obs.wait(lambda: markers and cmd.release.guard in obs.parked, until(), "interrupt-cut")
        app, = obs.apps
        marker, = markers
        wait_past(obs, marker+.45)
        child(app.pid, app.parent)
        require(not waits and len(groups) == 1, "early-consuming-wait")
        obs.unpark(app.parent)
        finished(cmd, 10)
        first = output.confirm(app, -9)
        obs.check_no_reply(app, host)
        raw = host+reply
        effects.check_guard(raw)
        facts = evidence(files.match(app, raw), raw, len(host))
        term, kill = groups
        require(term[:3] == (-app.group, 15, 0) and kill[:3] == (-app.group, 9, 0)
                and first <= term[3] <= marker < marker+.4 <= kill[3] <= waits[0][1]
                and [rc for rc, _ in waits if rc] == [app.pid, -10]
                and obs.exit_times[app.parent] <= first+5 and facts["status"] == 9
                and facts["group"] and facts["ended"] and facts["cleaned"]
                and not facts["eligible"] and not facts["sweep"] and not list(t.root.iterdir()),
                "interrupted-escalation")
        print("interrupted peek after TERM: group KILL before wait, ECHILD, EOF and cleanup", flush=True)


def interruption_held(options):
    # Every peek after TERM is interrupted until the first consuming wait.
    # Without a leader observation there is no group KILL. The retry must
    # still yield the last second for a direct KILL, reap and ECHILD.
    with trial(options, "interrupted-hold") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        host = frame(canonical(start))
        reply = wire_bytes("effect-request", t.path, start["attemptId"])[:271]
        output = OneWrite(obs, reply)
        signals, waits = [], []

        def observe(pid, number, args):
            if pid != cmd.release.guard:
                return
            at = time.monotonic_ns()
            if number == 61:
                return lambda rc: waits.append((rc, at))
            if args[1]:
                target = ctypes.c_int(args[0]).value
                return lambda rc: signals.append((target, args[1], rc, at))

        cmd = launch(t, start, argv=["ordinary"],
                     audit=compose(files, output, guard_signals(obs), EntryAudit((61, 62), observe)))
        require(blocked(cmd)[:5] == [0, 0, 0, 0, True], "interrupted-owner")
        app, = obs.apps
        first = output.confirm(app, -9)
        obs.check_no_reply(app, host)
        raw = host+reply
        facts = evidence(files.match(app, raw, retained="interrupted-hold"), raw, len(host))
        stop = int(facts["shutdownBy"])
        term, kill = signals
        require(term[:3] == (-app.group, 15, 0) and kill[:3] == (app.pid, 9, 0)
                and stop == int(facts["rejected"])+5_000_000_000
                and term[3] < stop-1_000_000_000 <= waits[0][1] <= kill[3] < stop
                and [rc for rc, _ in waits if rc] == [app.pid, -10]
                and obs.exit_times[app.parent] <= first+5, "reserved-sweep")
        require(int(facts["kill"]) == 0 and facts["status"] == 9 and facts["forced"]
                and facts["sweep"] and facts["signalled"] == 1 and facts["empty"]
                and facts["groupExited"] and facts["stdoutEnded"] and app.scratch.is_dir()
                and not any(facts[k] for k in ("eligible", "group", "ended", "cleaned")),
                "interrupted-sweep")
        print("interrupted peeks held: no blind group KILL, direct KILL and ECHILD in the reserved second, "
              "evidence retained", flush=True)


def scratch_reply(start):
    return frame(canonical(dict(protocol="wharfie.activity", protocolVersion=1, type="completed",
                                result=None, attemptId=start["attemptId"], sequence=1)))


def sender_facts(t, files, cmd, start, *, status=0, retained=None):
    """The receipt of a scratch sender that replied and then exited."""
    obs = t.observer
    host, reply = frame(canonical(start)), scratch_reply(start)
    app, = obs.apps
    obs.stopped(app, status)
    obs.ordinary_output(app, reply)
    obs.check_no_reply(app, host)
    facts = evidence(files.match(app, host+reply, retained=retained), host+reply, len(host))
    cmd.release.confirm(app, facts)
    require(facts["status"] == status << 8 and facts["group"] and facts["ended"], "sender-exit")
    return facts


def reserved_exit(options):
    # The handler leaves a file and exits 121, the status of a child that
    # refused before exec. Only that refusal may preserve the contents.
    with trial(options, "exit-121") as (t, files):
        start = make_start(t.ids, t.path)
        cmd = launch(t, start, audit=files)
        finished(cmd, 10)
        facts = sender_facts(t, files, cmd, start, status=121)
        require(facts["cleaned"] and not facts["eligible"] and not list(t.root.iterdir()), "executed-121")
        print("handler exit 121 after writing scratch: refused, contents and frames removed", flush=True)


def residue(options, swap=None):
    # Names that are not text, directories their owner cannot list or
    # change, and links out of the tree. A link can also take the place of a
    # directory: just before the removing pass pins it, or after the pin and
    # before the chmod.
    with trial(options, "residue") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        outside = t.witness / "outside"
        outside.mkdir(0o700)
        (outside / "kept").write_bytes(b"outside")
        outside.chmod(0o500)
        original = outside.stat()
        removing, swapped = [], []

        def replace(pid, number, args):
            if swapped or not obs.apps or pid != obs.apps[0].parent:
                return
            if number == 263:  # unlinkat, so the whole tree has been checked
                removing.append(pid)
                return
            if number == 437 and not removing:
                return
            path = Path(lookup(pid, number, args))
            require(path.is_relative_to(t.root.resolve()) and stat.S_ISDIR(path.lstat().st_mode), "swap-site")
            path.rename(path.with_name("moved"))
            path.symlink_to(outside)
            swapped.append(path.name)

        sites = {"pin": (263, 437), "chmod": (90,)}
        cmd = launch(t, start, audit=compose(files, EntryAudit(sites[swap], replace) if swap else None))
        cmd.finish()
        # Look outside first. A changed directory matters more than the exit.
        now = outside.stat()
        require((now.st_ino, now.st_mode, now.st_nlink) == (original.st_ino, original.st_mode, original.st_nlink),
                "outside-mode")
        outside.chmod(0o700)
        require([p.name for p in outside.iterdir()] == ["kept"]
                and (outside / "kept").read_bytes() == b"outside", "outside-contents")
        kept = swap == "pin"
        finished(cmd, 9 if kept else 0)
        facts = sender_facts(t, files, cmd, start, retained="residue-source" if kept else None)
        require(facts["cleaned"] == facts["eligible"] == (not kept)
                and len(swapped) == bool(swap), "residue-facts")
        if kept:
            name, = swapped
            scratch = obs.apps[0].scratch
            require((scratch / name).is_symlink() and (scratch / "moved").is_dir(), "residue-entries")
        else:
            require(not list(t.root.iterdir()), "residue-cleanup")
        print(f"handler residue: raw names, modes 0500 and 0000, links; swapped at {swap}, "
              f"cleaned={facts['cleaned']}, outside directory unchanged", flush=True)


def bounded(options, kind, count):
    # Both limits hold for the whole tree. One entry or one level too many,
    # and nothing may go.
    allowed = count <= {"entries": 4096, "levels": 31}[kind]
    if kind == "entries":
        expected = {"nested", *(str(i) if i % 2 else f"nested/{i}" for i in range(1, count))}
    else:
        chain = ["/".join("d"*i) for i in range(1, count+1)]
        expected = {"f0", *chain, *(f"{name}/f{i}" for i, name in enumerate(chain[:-1], 1))}
    with trial(options, f"{kind}-{count}") as (t, files):
        start = make_start(t.ids, t.path)
        cmd = launch(t, start, audit=files)
        finished(cmd, 0 if allowed else 9)
        app, = t.observer.apps
        scratch = app.scratch
        if allowed:
            require(not list(t.root.iterdir()), "bounded-cleanup")
        else:
            require({str(p.relative_to(scratch)) for p in scratch.rglob("*")} == expected, "bounded-contents")
        facts = sender_facts(t, files, cmd, start, retained=None if allowed else "bounded-source")
        require(facts["cleaned"] == facts["eligible"] == allowed, "bounded-facts")
        # Under the observer, which stops the guard twice for every entry.
        spent = t.observer.exit_times[app.parent]-int(facts["exit"])/1e9
        print(f"scratch {kind} {count}: {len(expected)} entries "
              f"{'removed' if allowed else 'refused, every one intact'}, guard done {spent:.2f}s after the handler",
              flush=True)


@contextmanager
def mounted(source, target):
    """A real bind mount. Without the right to make one this control fails."""
    def sudo(*command):
        result = subprocess.run(["sudo", "-n", *command], stdin=subprocess.DEVNULL, capture_output=True)
        require(result.returncode == 0, f"bind-{command[0]}")

    sudo("mount", "--bind", str(source), str(target))
    try:
        yield
    finally:
        sudo("umount", "--lazy", str(target))


def crossed(options, kind):
    # Bind part of the same filesystem into a live scratch. st_dev and owner
    # match, so only the mount itself tells the two trees apart.
    with trial(options, f"mount-{kind}") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd, app = hold(t, start, helper=False, audit=files)
        outside, target = t.witness / "outside", app.scratch / "mounted"
        outside.mkdir(0o700)
        for i in range(8):
            (outside / str(i)).write_bytes(b"outside")
            (app.scratch / f"own-{i}").write_bytes(b"own")
        if kind == "directory":
            source = outside
            target.mkdir(0o700)
        else:
            source = outside / "0"
            target.touch(0o600)
        with mounted(source, target):
            require(target.samefile(source) and target.stat().st_dev == app.scratch.stat().st_dev, "bind-source")
            original = disturb(app.scratch, None)
            (t.witness / "hold-entry").unlink()
            finished(cmd, 9)
            require(original == disturb(app.scratch, None)
                    and sorted(p.name for p in outside.iterdir()) == [str(i) for i in range(8)], "mount-contents")
        obs.stopped(app, 0)
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        raw = journal(t, start, app, reply)
        facts = evidence(files.match(app, raw, retained="mount-source"), raw, len(raw)-len(reply))
        cmd.release.confirm(app, facts)
        require(facts["status"] == 0 and facts["group"] and facts["ended"]
                and not facts["cleaned"] and not facts["eligible"], "mount-facts")
        print(f"bind-mounted {kind} of the same filesystem: refused, scratch and source contents intact", flush=True)


def signalled(options):
    # A drain can signal the worker, the guard and the handler alike. Work
    # that is finishing normally must still settle.
    with trial(options, "signalled") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        gate = t.witness / "hold-entry"
        gate.touch()
        cmd = launch(t, start, audit=files, argv=["signalled"])
        obs.wait(lambda: obs.apps and signal_state(obs.apps[0].pid)[1] >= set(SHUTDOWN), until(), "signalled-handler")
        app, = obs.apps
        broadcast(obs, app.parent, dict.fromkeys((cmd.proc.pid, app.parent, app.pid), SHUTDOWN))
        gate.unlink()
        require(blocked(cmd, 0) == [0, 0, 0, 0, True, True, False, False, False], "signalled-owner")
        facts = sender_facts(t, files, cmd, start)
        require(facts["cleaned"] and facts["eligible"] and not list(t.root.iterdir()), "signalled-evidence")
        print("HUP, INT, QUIT, TERM, USR1 and USR2 to worker, guard and handler: "
              "normal exit, eligible evidence, cleaned", flush=True)


def retained(options, stray):
    name = "stray" if stray else "retain"
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd, app = hold(t, start, helper=False, argv=[name], audit=files)
        if stray:
            extra, = [p for p, parent in obs.parents.items()
                      if parent == cmd.proc.pid and p != app.parent]
            obs.wait(lambda: extra in obs.exits, until(), "stray-exit")
            child(extra, cmd.proc.pid, zombie=True)
        (t.witness / "hold-entry").unlink()
        require(blocked(cmd)[:6] == [0, int(stray), 0, 0, True, True], "owner-join")
        if stray:
            require(obs.exits[extra] == 0 and not Path(f"/proc/{extra}").exists(), "stray-reap")
        obs.stopped(app, 0)
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        raw = journal(t, start, app, reply) + (b"" if stray else b"\0")
        fd = files.match(app, raw, retained="unverified-cleanup")
        facts = evidence(fd, raw, len(frame(canonical(start))))
        cmd.release.confirm(app, facts)
        require(facts["eligible"] and facts["cleaned"] and facts["status"] == 0
                and os.fstat(fd).st_nlink == 1 and not app.scratch.exists(), "retained-evidence")
        print(f"{name}: genuine zero exit, cleanup refused, guard evidence retained", flush=True)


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


def adopted_abort(options):
    # Complete ECHILD and an empty, correctly bound scratch do not excuse
    # an unexpected child, even when no grant was ever sent.
    with trial(options, "abort-stray") as (t, files):
        obs = t.observer
        changes = []

        def removal(pid, number, args):
            if cmd.release.guard:
                changes.append(number)

        cmd = launch(t, make_start(t.ids, t.path), argv=["abort-stray"], audit=EntryAudit((263, 316), removal))
        finished(cmd, 9)
        guard = cmd.release.guard
        extra, = [p for p, parent in obs.parents.items() if parent == cmd.proc.pid and p != guard]
        directory, = t.root.iterdir()
        require(obs.exits[guard] == 0 and obs.exits[extra] in (0, -9) and not obs.adopted
                and not obs.apps and not cmd.release.entered and not changes
                and (directory/"scratch").is_dir() and (directory/"frames").read_bytes() == b"",
                "adopted-abort")
        print("abort: unexpected child reaped by the owner; no deletion or ACK", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    regular = config(root, "probe")
    for queued in [True, False]:
        cutoff(config(root, "cutoff"), queued)
    before_exec(config(root, "cutoff"), "late")
    for action in ["dirty", "mode", "replace"]:
        before_claim(regular, action)
        before_exec(regular, action)
    for action in ["refill", "kill"]:
        before_exec(regular, action)
    before_exec(config(root, "exec"), "exec")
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
    restrictive_setup(regular, False)
    restrictive_setup(config(root, "open-scratch"), True)
    incomplete_join(config(root, "join"))
    adopted_abort(regular)
    interrupted(config(root, "interrupt", "request"))
    interruption_held(config(root, "interrupt-hold", "request"))
    reserved_exit(config(root, "probe", "exit-121"))
    for swap in [None, "pin", "chmod"]:
        residue(config(root, "probe", "residue"), swap)
    for kind, count in [("entries", 4096), ("entries", 4097), ("levels", 31), ("levels", 32)]:
        bounded(config(root, "probe", f"{kind}-{count}"), kind, count)
    for kind in ["directory", "file"]:
        crossed(regular, kind)
    signalled(config(root, "probe", "signalled"))
    retained(config(root, "suffix"), False)
    retained(regular, True)
