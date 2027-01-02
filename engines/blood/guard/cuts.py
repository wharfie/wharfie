"""Observe real release, loss of either supervisor, and retained evidence."""
import fcntl
import os
from pathlib import Path
import signal
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from live import (EntryAudit, canonical, compose, config, evidence, frame, guard_image,
                  journal, launch, make_start, ordinary, require, sample, sha, trial)
from processes import LaunchAudit, SETTING, guard_signals, thread_group, until
from private_facts import attached_exit
from contract import Violation


# What a shutdown can send to every process of a service at once.
SHUTDOWN = (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM, signal.SIGUSR1, signal.SIGUSR2)


def barrier(t):
    # Park only the standalone caller at its chosen one-byte marker. Neither
    # the production guard nor an application speaks this probe protocol.
    def check(pid, number, args):
        if pid in t.observer.commands and args[0] == 1 and args[2] == 1:
            require(sample(pid, args[1], 1) == b"+", "unknown-marker")
            return False

    return EntryAudit((1,), check)


def parked(t, cmd):
    t.observer.wait(lambda: cmd.proc.pid in t.observer.parked, until(), "expected-cut")


def lost(cmd, sig):
    code, out, err = cmd.finish(time.monotonic()+5)
    require((code, out, err) == (-sig, b"ready\n", b""), "owner-loss")
    require(not Path(f"/proc/{cmd.proc.pid}").exists(), "owner-reap")


def killed(cmd):
    cmd.kill()
    lost(cmd, signal.SIGKILL)


def broadcast(obs, guard, targets):
    """Send each shutdown signal to every process listed for it.

    Require its real delivery, then a further system call from the guard.
    """
    resume = obs.proceed
    delivered, outlived = set(), set()

    def deliver(task, sig):
        if sig:
            delivered.add((thread_group(task), sig))
        elif task == guard and task not in obs.exiting:
            outlived.update(delivered)
        # Resume before objecting. No signal, not even KILL, can wake a task
        # stopped inside its own exit, so cleanup could never reap it.
        resume(task, sig)
        require(task != guard or task not in obs.exiting, "guard-survival")

    obs.proceed = deliver
    try:
        for sig in SHUTDOWN:
            expected = {(pid, sig) for pid, signals in targets.items() if sig in signals}
            for pid, _ in expected:
                os.kill(pid, sig)
            obs.wait(lambda: expected <= outlived, until(), "signal-delivery")
    finally:
        obs.proceed = resume


def finished(cmd, status, marker=False):
    code, out, err = cmd.finish()
    require(code == status and out == b"ready\n"+(b"+" if marker else b"") and not err,
            f"caller-exit: {code} expected {status}, lengths={len(out)},{len(err)}")


def untouched(t):
    require(not t.observer.apps and not t.observer.helpers and not list(t.root.iterdir())
            and not any(p.stat().st_size for p in t.witness.iterdir()), "before-release")


def refusal(options):
    with trial(options, "preflight") as (t, files):
        link = t.base / "link"
        link.symlink_to(t.witness)
        for bad in [None, "", "relative", str(link), str(t.path), str(t.base / "missing")]:
            result = t.command("worker", argv=[], overrides={SETTING: bad}).finish()
            require(result == (2, b"", b"") and not t.observer.parents, "invalid-settings")
        t.witness.chmod(0o755)
        require(t.command("worker", argv=[]).finish() == (2, b"", b""), "public-witness")
        t.witness.chmod(0o700)
        t.root.chmod(0o755)
        finished(launch(t, make_start(t.ids, t.path)), 7)
        require(not t.observer.parents, "invalid-spool")
        untouched(t)
        print("settings and spool: invalid, missing, links, wrong role or permissions refused", flush=True)


def before(options, cut, action):
    with trial(options, cut) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd = launch(t, start, audit=barrier(t), argv=[cut])
        if cut == "abort":
            finished(cmd, 12)
        else:
            parked(t, cmd)
            guard = obs.prepared(cmd)
            guard_image(t, guard)
            require(guard == cmd.release.guard and not cmd.release.entered and
                    list(obs.parents) == [guard] and not obs.apps, "trusted-only")
            with open(f"/proc/{guard}/fd/7", "rb") as f:
                bound = cut == "bound"
                require(fcntl.fcntl(f, fcntl.F_GET_SEALS) == (14 if bound else 0)
                        and f.read() == (frame(canonical(start)) if bound else b""), "off-channel")
            if action == "owner":
                killed(cmd)
                obs.wait(lambda: not obs.live, time.monotonic()+5, "orphan-guard")
                require(obs.exits[guard] == 0, "unreleased-guard")
            elif action == "guard":
                os.kill(guard, signal.SIGKILL)
                obs.wait(lambda: guard in obs.exits, until())
                obs.unpark(cmd.proc.pid)
                finished(cmd, 8, True)
            elif action == "replace-frames":
                path, = t.root.glob("*/frames")
                path.unlink()
                path.write_bytes(b"foreign")
                path.chmod(0o600)
                obs.unpark(cmd.proc.pid)
                finished(cmd, 8, True)
                require(not cmd.release.entered and not obs.apps and path.read_bytes() == b"foreign"
                        and not any(p.stat().st_size for p in t.witness.iterdir()), "changed-source")
                print("prepared/replace-frames: no start, replacement untouched", flush=True)
                return
            else:
                original = t.stage / "handler"
                saved = t.base / "saved"
                original.rename(saved)
                original.write_bytes(b"unmeasured")
                original.chmod(0o500)
                obs.unpark(cmd.proc.pid)
                if action == "immutable":
                    # Substitution *after* the last stage check cannot change
                    # the already sealed image, even across actual exec.
                    code, out, err = cmd.finish()
                    require(code == 0 and not err and out.startswith(b"ready\n+0 "), "sealed-launch")
                    app, = obs.apps
                    obs.stopped(app, 0)
                    obs.ordinary_output(app, ordinary(t, start))
                    journal(t, start, app, ordinary(t, start))
                else:
                    finished(cmd, 6, True)
                saved.replace(original)
        if action != "immutable":
            require(not cmd.release.entered, "unexpected-release")
            untouched(t)
        print(f"{cut}/{action}: starts={len(obs.apps)}, guard reaped", flush=True)


def interrupted(options, cut, size):
    with trial(options, cut) as (t, files):
        obs = t.observer
        obs.watch_input = True
        (t.witness / "observe-header").touch()
        start = make_start(t.ids, t.path)
        prefix = frame(canonical(start))[:size]
        cmd = launch(t, start, audit=compose(barrier(t), files), argv=[cut])
        parked(t, cmd)
        obs.wait(lambda: (t.witness / "header").stat().st_size == 1, until())
        app, = obs.apps
        obs.delivery(prefix)
        killed(cmd)
        require({app.pid, app.parent} <= obs.live, "independent-group")
        obs.delivery(prefix)
        os.killpg(app.group, signal.SIGKILL)
        obs.wait(lambda: not obs.live, time.monotonic()+5, "partial-reap")
        obs.delivery(prefix, final=True)
        obs.stopped(app, -9)
        require(not app.scratch.exists() and not (t.witness / "entries").stat().st_size
                and not (t.witness / "wire").stat().st_size, "no-entry")
        path, = t.root.glob("*/frames")
        with path.open("rb") as f:
            facts = evidence(f.fileno(), prefix, size)
            cmd.release.confirm(app, facts)
            require(not facts["eligible"] and facts["status"] == 9, "partial-proof")
        print(f"{cut}: {size} bytes through owner loss and group exit; no entry or replay", flush=True)


def capture(options, mismatch=False):
    with trial(options, "capture") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        key = t.key("capture-before-cleanup", 2, start["attemptId"])
        cmd = launch(t, start, audit=files, cuts=[key])
        header, body = cmd.hit(until())
        app, = obs.apps
        obs.stopped(app, 0)
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        raw = journal(t, start, app, reply)
        fd = files.match(app, raw, retained="capture-source")
        cmd.release.confirm(app, evidence(fd, raw, len(raw)-len(reply)))
        require(not app.scratch.exists() and os.fstat(files.scratch).st_nlink == 0
                and body == raw and header["sha256"] == sha(raw)
                and cmd.unix_ms <= header["nowUnixMs"] <= time.time()*1000, "capture-copy")
        cmd.resume(release=dict(key, epoch=3) if mismatch else key)
        finished(cmd, 16 if mismatch else 0)
        require(os.fstat(fd).st_nlink == 0 and not list(t.root.iterdir()), "cleanup-ack")
        print(f"armed capture: exact linked bytes, mismatched release={mismatch}, unlinked", flush=True)


def hold(t, start, *, helper=True, audit=None, argv=()):
    obs = t.observer
    (t.witness / "hold-entry").touch()
    if helper:
        (t.witness / "spawn-helper").touch()
    cmd = launch(t, start, audit=audit, argv=argv)
    ack = t.witness / ("helper-ready" if helper else "synced")
    obs.wait(lambda: ack.stat().st_size == 1, until(), "held-ack")
    app, = obs.apps
    require(ack.read_bytes() == b"\x01" and app.pid in obs.live, "held-group")
    journal(t, start, app, b"")
    if helper:
        child, = obs.helpers
        row = dict(attemptId=start["attemptId"], pid=child.pid, pgid=app.pid)
        require(child.pid in obs.live and child.parent == app.pid and child.group == app.pid
                and (t.witness / "helpers").read_bytes() == canonical(row)+b"\n", "helper-ack")
    return cmd, app


def after_entry(options):
    with trial(options, "after-entry") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd, app = hold(t, start, helper=False, audit=files)
        raw = frame(canonical(start))
        killed(cmd)
        require({app.parent, app.pid} <= obs.live, "guard-survival")
        obs.check_no_reply(app, raw, held=True)
        os.killpg(app.group, signal.SIGKILL)
        obs.wait(lambda: not obs.live, time.monotonic()+5, "after-entry-reap")
        obs.stopped(app, -9)
        obs.ordinary_output(app, b"")
        obs.check_no_reply(app, raw)
        journal(t, start, app, b"")
        facts = evidence(files.match(app, raw, retained="guard-evidence"), raw, len(raw))
        cmd.release.confirm(app, facts)
        require(facts["status"] == 9 and facts["ended"] and facts["group"] and facts["cleaned"]
                and not facts["eligible"] and not app.scratch.exists(), "after-entry-evidence")
        print(f"{options.program.name} after-entry: one synced entry, owner then group killed, "
              "only start retained, no resend", flush=True)


def completion(options, name):
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        live = name.startswith("live")
        withheld = name.endswith("unconfirmed")
        cmd, app = hold(t, start, helper=withheld, audit=compose(files, barrier(t)),
                        argv=["withhold-exit"] if withheld else [])
        if withheld:
            parked(t, cmd)
        if live:
            obs.unpark(cmd.proc.pid)
        else:
            killed(cmd)
            require({app.parent, app.pid} <= obs.live, "guard-survival")
        # Guard cleanup must stay within the pinned scratch, including when
        # the dead caller can never help. Exercise real nested data and links.
        nested = app.scratch / "child"
        nested.mkdir()
        (nested / "private").write_bytes(b"scratch")
        (nested / "outside").symlink_to(t.witness)
        (t.witness / "hold-entry").unlink()
        obs.wait(lambda: app.parent in obs.exits, until(), "reporter-exit")
        obs.stopped(app, 0)
        if live:
            code, out, err = cmd.finish()
            require(code == 10 and not err and out.startswith(b"ready\n+0 "), "withheld-verdict")
        else:
            obs.wait(lambda: not obs.live, until())
        for child in obs.helpers:
            require(obs.exits[child.pid] == 0 and obs.exit_times[child.pid] <= obs.exit_times[app.pid],
                    "clean-helper")
        reply = ordinary(t, start)
        obs.ordinary_output(app, reply)
        obs.check_no_reply(app, frame(canonical(start)))
        raw = journal(t, start, app, reply)
        fd = files.match(app, raw, retained=None if live else "guard-evidence")
        facts = evidence(fd, raw, len(raw)-len(reply))
        cmd.release.confirm(app, facts)
        require(attached_exit(fd, app, raw, withheld=withheld), "guard-completion-receipt")
        try:
            attached_exit(fd, app, raw, withheld=not withheld)
        except Violation as error:
            require(str(error) == "guard-exit-evidence", "guard-confirmation-reason")
        else:
            raise Violation("guard-confirmation-mismatch")
        require(facts["group"] == facts["eligible"] == (not withheld) and facts["ended"] and facts["groupExited"]
                and facts["stdoutEnded"] and facts["empty"] and facts["status"] == obs.exits[app.parent] == 0
                and facts["cleaned"] and not app.scratch.exists()
                and os.fstat(fd).st_nlink == int(not live), "guard-facts")
        print(f"{name}: physical exit 0, EOF, reaped, retained={not live}, confirmation={not withheld}", flush=True)


def watchdog(options, name):
    live, delayed = name in ("live-watchdog", "paused-send"), name == "paused-send"
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        raw = frame(canonical(start))

        def delay(pid, number, args):
            # LaunchAudit has observed the syscall arguments and the worker
            # is still stopped before its irreversible write. Separately
            # hold creation, after receipt, to exclude a fresh fork clock.
            if number == 1 and pid in obs.commands and obs.pending_release:
                time.sleep(.32)
            elif number in LaunchAudit.CREATE and obs.pending_launch and obs.pending_launch[0] == pid:
                time.sleep(.60)

        pause = EntryAudit((1, *LaunchAudit.CREATE), delay) if delayed else None
        cmd, app = hold(t, start, audit=compose(files, guard_signals(obs), pause))
        child, = obs.helpers
        if name == "owner-signalled":
            # TERM ends the owner. The leader and its helper ignore it.
            everyone = (app.parent, cmd.proc.pid, app.pid, child.pid)
            broadcast(obs, app.parent, {pid: SHUTDOWN if pid == app.parent else (signal.SIGTERM,)
                                        for pid in everyone})
            lost(cmd, signal.SIGTERM)
        elif not live:
            killed(cmd)
        require({app.parent, app.pid, child.pid} <= obs.live, "held-at-start")
        result = obs.watchdog(cmd, app, child, lambda label, **values: print(label, values, flush=True))
        if live:
            finished(cmd, 10)
        else:
            obs.wait(lambda: not obs.live, until())
        obs.ordinary_output(app, b"")
        obs.check_no_reply(app, raw)
        journal(t, start, app, b"")
        fd = files.match(app, raw, retained=None if live else "guard-evidence")
        facts = evidence(fd, raw, len(raw))
        cmd.release.confirm(app, facts)
        grant = obs.release_info[app.pid]
        upper = int(facts["grantUpper"])
        if delayed:
            require(grant.at >= grant.grant_ns/1e9+.30 and obs.fork_times[app.pid] >= upper/1e9+.59,
                    "grant-and-fork-delay")
        require(not facts["eligible"] and facts["forced"] and facts["status"] == 9
                and facts["empty"] and facts["group"] and facts["groupExited"] and facts["cleaned"]
                and int(facts["rejected"]) == upper+60_000_000_000 <= int(facts["term"])
                <= cmd.release.since+60_500_000_000
                and int(facts["groupAt"]) < int(facts["shutdownBy"]) == cmd.release.since+65_000_000_000
                and facts["killed"] == facts["adopted"] == 1 and not app.scratch.exists(),
                "watchdog-facts")
        for member in [app, child]:
            times = obs.signals[member.pid]
            require(facts["termResult"] == facts["killResult"] == 0 and
                    cmd.release.accepted/1e9+60 <= int(facts["term"])/1e9 <= times[15]
                    < int(facts["kill"])/1e9 <= times[9]
                    <= obs.exit_times[member.pid] <= cmd.release.since/1e9+65, "original-watchdog")
        result.update(writeBracketUs=(cmd.release.accepted-cmd.release.entered)//1000+1,
                      termAfterWriteUs=(int(facts["term"])-cmd.release.accepted)//1000,
                      reapedFromWriteUs=(int(facts["groupAt"])-cmd.release.entered)//1000+1)
        print(f"::notice title={name}::", result, "no terminal, independent group reap", flush=True)


def controls(root):
    plain = config(root)
    observed = config(root, "probe")
    # The optimizer may inline short literal comparisons. Prove the positive
    # cases by exercising their actual boundaries with the observation build.
    require(plain.locks["engine"] != observed.locks["engine"], "observation-build")
    for label in [b"mid-header", b"withhold-exit", b"WHARFIE_TEST_CONTROL_FD"]:
        require(label not in plain.program.read_bytes(), "unexpected-control")
    refusal(plain)
    for cut, action in [("abort", "caller"), ("prepared", "guard"), ("prepared", "replace"),
                        ("prepared", "replace-frames"),
                        ("claimed", "owner"), ("started", "owner"), ("started", "replace"),
                        ("bound", "owner"), ("bound", "immutable")]:
        before(observed, cut, action)
    interrupted(observed, "released", 0)
    interrupted(observed, "mid-header", 2)
    for options in (plain, observed):
        after_entry(options)
    capture(observed)
    capture(observed, mismatch=True)
    completion(plain, "owner-finish")
    for owner in ["owner", "live"]:
        completion(observed, owner+"-exit-unconfirmed")


if __name__ == "__main__":
    root = Path(sys.argv[1])
    if len(sys.argv) == 2:
        controls(root)
    else:
        watchdog(config(root), sys.argv[2])
