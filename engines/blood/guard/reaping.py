"""Delay real observation points without changing wait results or time."""
import ctypes
import fcntl
import os
from pathlib import Path
import signal
import sys
import tempfile
import termios
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cuts import hold, killed
from live import (EntryAudit, canonical, compose, config, evidence, frame, journal,
                  launch, make_start, ordinary, require, sample, trial, variant)
from processes import group_gone, until


def wait_past(obs, when):
    obs.wait(lambda: time.monotonic() >= when, when+2, "missed-delay")


def child(pid, parent, *, zombie=False):
    state = dict(row.split(":", 1) for row in Path(f"/proc/{pid}/status").read_text().splitlines())
    require(int(state["PPid"]) == parent, "child-parent")
    require((state["State"].split()[0] == "Z") == zombie, "child-liveness")


def blocked(cmd):
    code, out, err = cmd.finish()
    require(code == 10 and not err and out.startswith(b"ready\n"), f"blocked-report: exit={code}")
    fields = out[6:].lstrip(b"!").decode("ascii").split()
    require(len(fields) == 9 and set(fields[4:]) <= {"true", "false"}, "report-fields")
    return [*map(int, fields[:4]), *(s == "true" for s in fields[4:])]


def adopted(options, name):
    # Kill the reporter while its acknowledged helper and leader are live,
    # or let the owner's short primary wait do so in the wait-only build.
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        extra = name == "fallback-extra"
        timeout = name != "guard-death"
        signals = []

        def stop(pid, number, args):
            if pid not in obs.commands:
                return
            if number == 62 and args[1] == 9:
                target = ctypes.c_int(args[0]).value
                child(target, pid)
                signals.append(target)
            if number == 1 and args[0] == 1 and args[2] == 1 and sample(pid, args[1], 1) == b"!":
                return False

        cmd, app = hold(t, start, audit=EntryAudit((1, 62), stop), argv=["ordinary"])
        helper, = obs.helpers
        owner = cmd.proc.pid
        if not timeout:
            os.kill(app.parent, signal.SIGKILL)
        else:
            for delay in (True, extra):
                obs.wait(lambda: owner in obs.parked and app.parent in obs.exits, until(), "wait-park")
                child(app.parent, owner, zombie=True)
                if delay:
                    wait_past(obs, time.monotonic()+2.08)
                child(app.parent, owner, zombie=True)
                child(app.pid, owner)
                child(helper.pid, app.pid)
                obs.unpark(owner)
        status, count, killed_count, sent, complete, timely, secondary, fallback, swept = blocked(cmd)
        require(status == 9 and count == killed_count == 2 and complete and
                secondary == fallback == timeout and swept == extra and (not timeout or not timely)
                and sent == len(signals) == len(set(signals)) and set(signals) == {app.pid, helper.pid} |
                ({app.parent} if timeout else set()), "adoption")
        members = [app.parent, app.pid, helper.pid]
        require(all(obs.exits[p] == -9 and not Path(f"/proc/{p}").exists() for p in members)
                and group_gone(app.group) and not obs.adopted and app.scratch.is_dir()
                and (not timeout or signals.count(app.parent) == 1), "owner-reaping")
        print(f"{name}: reporter status={status}, adopted={count}, KILL reaps={killed_count}, "
              f"fallback={fallback}, extra sweep={swept}, no survivors, no proof", flush=True)


def pending(options, dead):
    with trial(options, "pending-helper") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        expected = ordinary(t, start)
        obs.expect_stdout("activity", expected)
        parked = False

        def stop(pid, number, args):
            nonlocal parked
            if not parked and obs.helpers and pid == obs.apps[0].parent and args[1] == obs.helpers[0].pid:
                parked = True
                return False  # waitid(P_PID, adopted helper, ..., WNOWAIT)

        cmd = launch(t, start, audit=compose(files, EntryAudit((247,), stop)), argv=["ordinary"])
        obs.wait(lambda: obs.apps and obs.apps[0].parent in obs.parked, until(), "pending-helper")
        app, = obs.apps
        helper, = obs.helpers
        child(helper.pid, app.parent)
        require(obs.exits[app.pid] == 0 and not Path(f"/proc/{app.pid}").exists(), "leader-reap")
        if dead:
            killed(cmd)
            child(helper.pid, app.parent)
        obs.unpark(app.parent)
        if not dead:
            require(blocked(cmd)[:5] == [0, 0, 0, 0, True], "unexpected-adoption")
        obs.wait(lambda: not obs.live, until())
        obs.check_stdout(app, 0)
        raw = journal(t, start, app, expected)
        facts = evidence(files.match(app, raw, retained="unconfirmed"), raw, len(raw)-len(expected))
        require(facts["killResult"] == -22 and facts["sweep"] and facts["empty"]
                and facts["groupExited"] and facts["stdoutEnded"]
                and facts["signalled"] == facts["adopted"] == facts["killed"] == 1
                and not any(facts[k] for k in ("eligible", "group", "ended", "cleaned"))
                and obs.exits[helper.pid] == -9 and app.scratch.is_dir()
                and obs.exit_times[app.parent] <= obs.first_write[app.pid]+5, "pending-sweep")
        print(f"pending-helper: owner-dead={dead}, EINVAL, guard directly killed and reaped helper, "
              "scratch retained, unconfirmed", flush=True)


def missing_eof(options):
    # One external reference holds stdout open beyond leader and group exit.
    # Release it only after checking that the guard completed without proof.
    with trial(options, "missing-eof") as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        cmd, app = hold(t, start, helper=False, audit=files, argv=["ordinary"])
        other = os.open(f"/proc/{app.pid}/fd/1", os.O_WRONLY | os.O_NONBLOCK)
        try:
            (t.witness / "hold-entry").unlink()
            require(blocked(cmd)[:5] == [0, 0, 0, 0, True], "lost-eof")
            obs.stopped(app, 0)
            reply = ordinary(t, start)
            raw = journal(t, start, app, reply)
            facts = evidence(files.match(app, raw, retained="missing-eof"), raw, len(raw)-len(reply))
            require(facts["groupExited"] and facts["empty"] and int(facts["eof"]) == 0
                    and not any(facts[k] for k in ("eligible", "stdoutEnded", "ended"))
                    and obs.exit_times[app.parent] <= obs.exit_times[app.pid]+5, "eof-proof")
        finally:
            os.close(other)
        obs.ordinary_output(app, reply)
        print("missing EOF: valid terminal, exit 0 and group gone; retained without proof", flush=True)


def delayed(options, name):
    # At a successful waitpid, ECHILD, group probe, or successful terminal
    # followed by waitid, delay the observer across just that clock.
    with trial(options, name) as (t, files):
        obs = t.observer
        start = make_start(t.ids, t.path)
        reply = ordinary(t, start)
        if name == "late-exit":
            reply = frame(canonical(dict(protocol="wharfie.activity", protocolVersion=1,
                                         type="completed", result=None, attemptId=start["attemptId"], sequence=1)))
            obs.expect_stdout("activity", reply)
        selected = []
        call = {"late-guard": 61, "late-empty": 61, "late-group": 62, "late-exit": 247,
                "changed-bytes": 61, "changed-facts": 61, "changed-inode": 61}[name]

        def stop(pid, number, args):
            if selected:
                return
            if number == 61:
                if pid not in obs.commands or (ctypes.c_int(args[0]).value > 0) != (name == "late-guard"):
                    return
            elif not obs.apps or pid != obs.apps[0].parent:
                return
            elif number == 62:
                if args[1] != 0:
                    return
            elif obs.written != len(reply) or fcntl.ioctl(
                    obs.inputs[obs.apps[0].pid], termios.FIONREAD, bytes(4)) != bytes(4):
                return
            if number == 247:
                # The terminal body must already have left the output pipe.
                fd = os.open(f"/proc/self/fd/{obs.outputs[obs.apps[0].pid]}", os.O_RDONLY | os.O_NONBLOCK)
                try:
                    if fcntl.ioctl(fd, termios.FIONREAD, bytes(4)) != bytes(4):
                        return
                finally:
                    os.close(fd)
            selected.append(pid)
            return False

        cmd = launch(t, start, audit=compose(files, EntryAudit((call,), stop)), argv=["ordinary"])
        obs.wait(lambda: selected and selected[0] in obs.parked and obs.apps, until(), "late-park")
        app, = obs.apps
        if name == "late-guard":
            obs.wait(lambda: app.parent in obs.exits, cmd.release.since/1e9+1.5, "prompt-guard")
            child(app.parent, cmd.proc.pid, zombie=True)
            wait_past(obs, cmd.release.since/1e9+1.6)
        elif name == "late-exit":
            obs.wait(lambda: app.pid in obs.exits, until(), "late-zero")
            child(app.pid, app.parent, zombie=True)
            require(obs.exit_times[app.pid] >= obs.first_write[app.pid]+5, "not-late")
        elif name.startswith("changed-"):
            path, = t.root.glob("*/frames")
            if name == "changed-bytes":
                with path.open("r+b") as f:
                    f.truncate(1)
            elif name == "changed-inode":
                original = path.with_name("other")
                path.rename(original)
                path.write_bytes(original.read_bytes())
                path.chmod(0o600)
                os.setxattr(path, "user.wharfie.guard", os.getxattr(original, "user.wharfie.guard"))
            else:
                os.setxattr(path, "user.wharfie.guard", b"{}")
        else:
            wait_past(obs, time.monotonic()+(4.1 if name == "late-group" else 2.1))
        obs.unpark(selected[0])
        status, count, kills, signals, complete, timely, secondary, fallback, extra = blocked(cmd)
        require(status == count == kills == signals == 0 and complete and
                not (secondary or fallback or extra), "late-owner")
        obs.stopped(app, 0)
        if name == "late-exit":
            obs.check_stdout(app, 0)
        else:
            obs.ordinary_output(app, reply)
        if name.startswith("changed-"):
            require(path.exists(), "changed-retention")
            if name == "changed-inode":
                require(original.read_bytes() == path.read_bytes() and not original.samefile(path),
                        "replacement-unlink")
        else:
            raw = frame(canonical(start))+reply
            facts = evidence(files.match(app, raw), raw, len(raw)-len(reply))
            if name in ("late-guard", "late-empty"):
                require(not timely and facts["eligible"] and facts["group"], "late-acceptance")
            elif name == "late-group":
                require(facts["groupExited"] and facts["stdoutEnded"] and not facts["eligible"]
                        and not facts["group"] and facts["sweep"]
                        and app.scratch.is_dir(), "late-group-acceptance")
            else:
                require(not facts["eligible"] and int(facts["rejected"]) > 0, "late-zero-acceptance")
        print(f"{name}: zero exit, no owner signals or adoptions, refused", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    regular = config(root, "probe")
    for name in ["late-empty", "changed-bytes", "changed-facts", "changed-inode", "late-group"]:
        delayed(regular, name)
    missing_eof(regular)
    delayed(config(root, "probe", "late"), "late-exit")
    adopted(regular, "guard-death")
    short = config(root, "wait")
    delayed(short, "late-guard")
    for name in ["fallback", "fallback-extra"]:
        adopted(short, name)
    with tempfile.TemporaryDirectory() as temp:
        options = variant(config(root, "signal"), Path(temp), "helper")
        for dead in [False, True]:
            pending(options, dead)
