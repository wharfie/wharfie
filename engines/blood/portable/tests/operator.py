"""Private Linux operator regressions. No changes to the v1 cases or judge."""
import argparse
from contextlib import ExitStack, closing
from copy import deepcopy
import fcntl
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import sys

DRIVER = Path(__file__).resolve().parents[4] / "conformance/v1/driver"
sys.path.insert(0, str(DRIVER))
from contract import (IDs, MANIFEST, SAFE, SCHEDULES, Violation, canonical, inventory, require,
                      same, sha, validate_inputs)
from oracle import current, document
from private_facts import attached_exit
from processes import EntryAudit, SETTING, unresolved, until
from probes import corruption_checks, identity_checks, invoke, link_source, probe_reply
from recovery import finish_app, held, observe_blocked, remove_gate
from schedules import completion, waiting
from trial import HISTORY, auth, build, contents, fresh


def syntax(cfg):
    with fresh(cfg, "cli-01", "nonleading-reservation") as t:
        argv = [os.fsdecode(b"\xff"), "wharfie", "output", "--"]
        cmd = t.command("cli", argv=argv, audit=unresolved(t.root, rule="cli-root"),
                        offer=[t.key("root-published", None)])
        require(cmd.finish() == (7, b'["\\ufffd","wharfie","output","--"]\n', b"cli\n"), "cli")
        cli, = t.observer.cli
        require(cli.argv[1:] == argv and cli.pid == cmd.proc.pid, "cli-exec")

    with fresh(cfg, "private", "precedence") as t:
        before = contents(t.root), contents(t.witness)
        values = dict(N=t.ids.name, P=str(t.path))

        def reject(tokens, reason="USAGE"):
            argv = [values.get(a, a) for a in tokens]
            count = len(t.observer.execs)
            cmd = t.command("usage", argv=argv, offer=[t.key("root-published", None)],
                            overrides={"WHARFIE_CONFIRM_SENSITIVE_OUTPUT": "true"},
                            audit=unresolved(t.descriptor, t.root, rule="premature-lookup"))
            t.finish(cmd, expected=2, error=reason)
            require(t.observer.execs[count:] == [cmd.proc.pid], "premature-exec")

        for tokens in SCHEDULES["probes"]["usage-01"]["argv"].values():
            reject(tokens)
        for tokens in SCHEDULES["probes"]["consent-01"]["argv"].values():
            reject(tokens, "CONSENT")
        reject(["wharfie"])
        reject(["wharfie", "ctl"])
        confirm = MANIFEST["consent"]["replace"]
        reject(["wharfie", "output", "-n", "?", "--json"], "CONSENT")
        reject(["wharfie", "output", "--", "N", confirm, "--json"], "CONSENT")
        reject(["wharfie", "output", "--name", "N", confirm, "--json", confirm], "CONSENT")
        reject(["wharfie", "output", "--name", "N", confirm, "--pretty"])
        for name in ("", "A", "1a", "a-", "a--b", "a"*64, os.fsdecode(b"\xff")):
            reject(["wharfie", "start", "check", "--name", name, "--json", "--", "P"])
            reject(["wharfie", "output", "--name", name, confirm, "--json"])
        for epoch in ("", "0", "01", "+1", "-1", "1 ", "1e2", str(SAFE+1), "9"*80):
            for op in ("takeover", "drain"):
                reject([epoch if a == "E" else a for a in MANIFEST["commands"][op]])
        require((contents(t.root), contents(t.witness)) == before, "syntax-mutation")


def declarations(cfg):
    for change in ("unsupported", "malformed-and-unsupported", "two-timers"):
        staged = deepcopy(cfg)
        contract = staged.descriptor["contract"]
        if change == "two-timers":
            contract["workflows"]["check"]["steps"].append(dict(kind="timer", id="later", delayMs=1))
        else:
            contract["capabilities"].append("signals")
        malformed = change == "malformed-and-unsupported"
        if malformed:
            contract["workloads"] = []
        staged.descriptor_hash = sha(canonical(staged.descriptor))
        with fresh(staged, "private", change) as t:
            if change == "two-timers":
                t.call("inspect", expected=3, error="NOT_FOUND")
            cmd = t.command("start", audit=unresolved(t.root, rule="support-before-root"))
            t.finish(cmd, expected=2 if malformed else 5, error="DESCRIPTOR" if malformed else "UNSUPPORTED")
            require(not t.observer.mappers and not contents(t.root), "unsupported-start")


def offline(cfg):
    with fresh(cfg, "private", "offline", name="unit-" + "7"*58) as t:
        absent = t.check()
        no_setting = {SETTING: None}
        offer = [t.key("root-published", None)]
        for op in ("inspect", "output"):
            t.call(op, expected=3, error="NOT_FOUND", overrides=no_setting, offer=offer)
        wrong_pin = {"WHARFIE_PORTABLE_DESCRIPTOR_SHA256": "0"*64}
        cmd = t.command("start", overrides=wrong_pin, audit=unresolved(t.root, rule="pin-before-root"))
        t.finish(cmd, expected=6, error="INTEGRITY")
        extra = t.root / "foreign"
        extra.touch(0o600)
        foreign = contents(t.root)
        t.finish(t.command("start", path="relative"), expected=5, error="WRONG_STORE")
        require(contents(t.root) == foreign and not t.observer.mappers, "preflight")
        extra.unlink()

        prefix = [t.ids.name if a == "N" else a for a in MANIFEST["commands"]["start"][:-1]]
        for suffix in ([], ["--json", "--"], [os.fsdecode(b"/\xc3(")]):
            t.call("start", argv=prefix + suffix, expected=2, error="MAPPER", overrides=no_setting)
            same(t.check(), absent, "mapper-mutation")
            require(not contents(t.root), "mapper-initialized")

        # No input file or worker setting exists at this boundary.
        t.admitted(t.call("start", overrides=no_setting, offer=offer if cfg.release else (),
                          audit=unresolved(t.path, rule="input-lookup")))
        before = t.stable()
        t.replay()
        t.conflict()
        t.call("takeover", epoch=SAFE, overrides=no_setting, expected=2, error="SETTINGS")
        for op in ("takeover", "drain"):
            t.call(op, epoch=SAFE, expected=4, error="STALE_EPOCH")
        files = contents(t.root), contents(t.witness)
        for op, expected in (("inspect", t.history.inspect(t.authority)), ("output", t.history.output())):
            same(t.call(op, overrides=no_setting, offer=offer), expected, "offline-read")
            missing = ["other" if a == "N" else a for a in MANIFEST["commands"][op]]
            t.call(op, argv=missing, expected=3, error="NOT_FOUND")
        same(t.stable(), before, "offline-advance")
        require((contents(t.root), contents(t.witness)) == files, "read-mutation")


def submitter_death(cfg, boundary):
    publication = boundary.startswith("root-")
    case = "root-01" if publication else "admission-01"
    with fresh(cfg, case, boundary) as t:
        cmd = t.command("start", cuts=[t.cut(boundary, None)])
        header, _ = t.hit(cmd)
        same(header["hit"]["epoch"], None if publication else 1, "cut-epoch")
        require(not cmd.out and not cmd.err, "premature-reply")
        if publication:
            members = [] if boundary == "root-before-publication" else ["blood.sqlite3"]
            require(sorted(contents(t.root)) == members, "publication-members")
        else:
            fd = os.open(t.root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(fd)
        cmd.kill()
        t.finish(cmd, expected=-9)
        t.observer.mapped_by(cmd, t.path)
        t.mapper_count = 1
        if boundary == "admission-committed":
            t.epoch = t.admission = 1
            t.authority = auth(1, "IDLE")
            t.check(t.authority, HISTORY[:1], [1])
        else:
            store = None if boundary == "root-before-publication" else t.history.store
            same(t.snapshot(), dict(observationVersion=1, store=store, authority=None,
                                    runs=[], work=[], holds=[]), "uncommitted")
            t.call("inspect", expected=3, error="NOT_FOUND")
            if not publication:
                t.select_other()
            t.admitted(t.call("start"))
        t.replay()
        t.conflict()
        t.inspect()


def active_admission(cfg):
    # Hold the scheduler outside a transaction. A new name must borrow the
    # live session without changing its epoch, first receipt or timer.
    with fresh(cfg, "timer-replay-01", "active-admission") as t:
        t.admit()
        epoch = t.epoch + 1
        worker = t.acquire(cuts=[t.cut("wait-committed", epoch, t.ids.attempt(0))])
        t.hit(worker)
        before = waiting(t, epoch)
        second = IDs(cfg.descriptor, "second")
        tokens = dict(N=second.name, P=str(t.other))
        argv = [tokens.get(a, a) for a in MANIFEST["commands"]["start"]]
        work = dict(runId=second.run, revisionId=second.revision, head=1, continuationId=second.cont[0],
                    kind="ACTIVITY", targetId=second.inv[0], dueAtUnixMs=None)
        created = None
        for replay in (False, True):
            reply = t.call("start", argv=argv, overrides={SETTING: None}, caller_observes=True)
            same(reply, document("start", scope=second.scope, name=second.name, workflowId="check",
                                 current=current("READY", 0), replayed=replay), "active-start")
            after = t.snapshot()
            first, added = after["runs"]
            same(first, before["runs"][0], "active-prefix")
            same(after["authority"], before["authority"], "active-authority")
            same(added["scope"], second.scope, "active-scope")
            same(added["receipt"], dict(name=second.name, workflowId="check", caller={"metadata": {}},
                                        input={"path": str(t.other)}, admissionEpoch=epoch,
                                        admissionSessionDigest=before["authority"]["sessionDigest"]),
                 "active-receipt")
            same(after["work"], [*before["work"], work], "active-work")
            require(added["head"] == 1 and not added["attempts"], "submitter-dispatch")
            if replay:
                same(after, created, "active-replay")
            else:
                created = after
        t.kill(worker)


def worker_umask(cfg):
    with fresh(cfg, "private", "worker-umask") as t, ExitStack() as pins:
        # Stage and admit normally. Only the worker inherits the restrictive mask.
        t.admit()
        spool = t.root.resolve(strict=True) / "guard"
        require(not os.path.lexists(spool), "umask-early-spool")
        previous = os.umask(0o777)
        try:
            worker = t.command("worker")
        finally:
            os.umask(previous)

        # The observer has not resumed the worker from its initial exec yet.
        status = Path(f"/proc/{worker.proc.pid}/status")
        require("Umask:\t0777" in status.read_text().splitlines(), "umask-inheritance")
        dispatch = t.observer.dispatch
        transcripts = []

        def at_exec(app, owner):
            # Keep the driver's STARTED proof. The activity is still stopped
            # at exec, so its actual cwd and the guard's source are both live.
            dispatch(app, owner)
            require("Umask:\t0777" in status.read_text().splitlines(), "umask-restore")
            attempt = app.scratch.parent
            require(app.scratch == spool / attempt.name / "scratch", "umask-scratch")
            for directory in (spool, attempt, app.scratch):
                info = directory.lstat()
                require(info.st_mode == stat.S_IFDIR | 0o700 and info.st_uid == os.geteuid(),
                        "umask-directory")
            fd = os.open(attempt / "frames", os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
            pins.callback(os.close, fd)
            info = os.fstat(fd)
            require(info.st_mode == stat.S_IFREG | 0o600 and info.st_uid == os.geteuid()
                    and info.st_nlink == 1, "umask-frames")
            transcripts.append(fd)

        t.observer.dispatch = at_exec
        t.receipt(worker, "worker")
        view = t.progress("WAITING", until())
        waiting(t, t.epoch)
        same(view, t.history.inspect(t.authority), "umask-wait")
        capture = t.history.physical(t.observer, [0])
        t.write("B")
        view = t.progress("COMPLETED", until() + t.ids.delay / 1000)
        completion(t, t.epoch)
        same(view, t.history.inspect(t.authority), "umask-completed")
        wire = t.history.physical(t.observer, [0, 2])
        t.drain(worker)
        require(not any(spool.iterdir()), "umask-spool-cleanup")
        require(wire.startswith(capture), "umask-capture")
        for app, fd, raw in zip(t.observer.apps, transcripts, (capture, wire[len(capture):]), strict=True):
            require(os.fstat(fd).st_nlink == 0, "umask-frames-cleanup")
            require(attached_exit(fd, app, raw), "umask-evidence")
        t.inspect()
        t.output()
    print("verified private worker umask 0777", "release" if cfg.release else "instrumented")


def damaged_copy(t):
    # Keep the output and summary intact. Remove just the retained exit facts.
    clone = t.base / "damaged"
    shutil.copytree(t.root, clone)
    with closing(sqlite3.connect(clone / "blood.sqlite3")) as db:
        require(db.execute("UPDATE settlements SET exit=NULL WHERE exit IS NOT NULL").rowcount == 1,
                "damage-fixture")
        db.commit()
    before = contents(clone)
    for op in ("output", "inspect"):
        t.call(op, overrides={"WHARFIE_DATA_ROOT": str(clone)}, expected=6, error="INTEGRITY")
        require(contents(clone) == before, "corruption-repaired")


def wait_draining(t):
    end = until()
    while True:
        view = t.call("inspect", caller_observes=True, end=end)
        if view["authority"]["state"] == "DRAINING":
            break
        same(view, t.history.inspect(t.authority), "drain-predecessor")
    t.authority = auth(t.epoch, "DRAINING")
    same(view, t.history.inspect(t.authority), "drain-projection")


def drain(cfg, replace):
    with fresh(cfg, "private", "drain-takeover" if replace else "drain-release") as t:
        worker, app = held(t)
        epoch = t.epoch
        replies = []

        def before_write(pid, number, args):
            if args[0] == 1 and not replies:
                # Read independently while the drainer is stopped at its first stdout write.
                replies.append(t.snapshot())
                same(replies[0]["authority"], dict(epoch=epoch, state="IDLE", sessionDigest=None),
                     "reply-before-release")

        cmd = t.command("drain", epoch=epoch, overrides={SETTING: None},
                        offer=[t.key("root-published", None)], audit=EntryAudit((1, 20), before_write))
        wait_draining(t)
        before = t.stable(stable=False, held=True)
        t.call("drain", epoch=epoch, expected=4, error="STALE_EPOCH")
        same(t.call("start"), t.history.start(True), "draining-replay")
        t.call("start", path=t.other, expected=4, error="CONFLICT")
        new = ["second" if a == "N" else str(t.other) if a == "P" else a
               for a in MANIFEST["commands"]["start"]]
        t.call("start", argv=new, expected=4, error="OWNER_ACTIVE")
        same(t.stable(held=True), before, "draining-mutation")
        require(not cmd.out and not cmd.err and cmd.proc.returncode is None, "early-drain")
        if replace:
            successor = t.acquire(takeover=True)
            t.finish(cmd, expected=4, error="STALE_EPOCH")
            observe_blocked(t, successor, held=True)
            finish_app(t, app)
            t.stop(worker, 4, "STALE_EPOCH")
            t.drain(successor)
        else:
            remove_gate(t)
            same(t.finish(cmd), document("drain", epoch=epoch), "drain-reply")
            t.stop(worker, 0)
            t.authority = auth(epoch, "IDLE")
            require(len(replies) == 1, "unobserved-reply")
            same(waiting(t, epoch), replies[0], "release-advance")
            damaged_copy(t)
        t.path.unlink()
        t.inspect()
        same(t.call("output", overrides={SETTING: None}), t.history.output(), "retained-output")
        t.replay()


def drain_ids(t, original):
    # Bind the private row to the reader's original ACTIVE observation.
    uri = (t.root / "blood.sqlite3").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        rows = db.execute("SELECT session, drain_id, release_id FROM acquisitions "
                          "WHERE epoch=? AND origin='WORKER'", (original["epoch"],)).fetchall()
    require(len(rows) == 1, "drain-acquisition")
    session, request, release = rows[0]
    require(sha(session.encode()) == original["sessionDigest"], "drain-session")
    require(request and request != session, "drain-id")
    return request, release


def drain_race(cfg, *, takeover):
    # Both orders leave the same WAITING head and an ACTIVE successor.
    with fresh(cfg, "private", "drain-direct-takeover" if takeover else "drain-reacquire") as t:
        target = None

        def at_sleep(pid, number, args):
            if pid == target:
                return False

        def pause(command):
            nonlocal target
            target = command.proc.pid
            t.observer.wait(lambda: target in t.observer.parked, until(), "drain-sleep")
            target = None

        # Linux x64 nanosleep / clock_nanosleep. Arm only the chosen process
        # after its public checkpoint, outside its ledger transaction.
        sleeps = EntryAudit((35, 230), at_sleep)
        t.admit()
        worker = t.acquire(audit=sleeps)
        epoch = t.epoch
        view = t.progress("WAITING", until())
        pause(worker)
        before = waiting(t, epoch)
        same(view, t.history.inspect(t.authority), "drain-waiting")

        cmd = t.command("drain", epoch=epoch, overrides={SETTING: None}, audit=sleeps)
        wait_draining(t)
        pause(cmd)
        waiting(t, epoch)
        request, release = drain_ids(t, before["authority"])
        require(release is None and not cmd.out and not cmd.err, "early-release")
        if not takeover:
            t.observer.unpark(worker.proc.pid)
            t.stop(worker, 0)
            t.authority = auth(epoch, "IDLE")
            waiting(t, epoch)

        successor = t.acquire(takeover=takeover)
        active = waiting(t, epoch)
        same(active, dict(before, authority=active["authority"]), "drain-race-history")
        saved, release = drain_ids(t, before["authority"])
        require(saved == request, "changed-drain-id")
        t.observer.unpark(cmd.proc.pid)
        if takeover:
            require(release is None, "takeover-release")
            t.finish(cmd, expected=4, error="STALE_EPOCH")
            t.observer.unpark(worker.proc.pid)
            t.stop(worker, 4, "STALE_EPOCH")
        else:
            require(release and release != request, "missing-release")
            same(t.finish(cmd), document("drain", epoch=epoch), "drain-after-reacquire")
        same(t.stable(), active, "drain-successor-mutation")
        require(drain_ids(t, before["authority"]) == (request, release), "drain-record-mutation")
        t.drain(successor)


def private_copies(cfg):
    # An independent SQLite reader must see physical multiplicity even
    # if the secondary indexes still represent the original singleton.
    with fresh(cfg, "identity-01", "stale-generation") as t:
        link_source(t)
        original = contents(t.root)
        require(invoke(t, "mutate", "duplicate-receipt") == (2, b"", b""), "live-copy")
        require(contents(t.root) == original, "probe-source")
        clone = t.base / "completed-copy"
        shutil.copytree(t.root, clone)
        env = dict(t.env, WHARFIE_DATA_ROOT=str(clone))
        key = "duplicate-receipt"
        one, = probe_reply(t, "stored-facts", key, env=env)
        require(invoke(t, "mutate", key, env=env) == (0, b"", b""), "duplicate-write")
        damaged = contents(clone)
        same(probe_reply(t, "stored-facts", key, env=env), [one, one], "duplicate-rows")
        with closing(sqlite3.connect(f"file:{clone}/blood.sqlite3?mode=ro&immutable=1", uri=True)) as db:
            first, second = db.execute("SELECT * FROM receipts NOT INDEXED ORDER BY rowid")
            require(first == second, "duplicate-cells")
            require(db.execute("PRAGMA integrity_check").fetchone() != ("ok",), "duplicate-index")
        t.call("output", overrides=env, expected=6, error="INTEGRITY")
        require(contents(clone) == damaged and contents(t.root) == original, "probe-read")
    for check in (identity_checks, corruption_checks):
        for row in check(cfg):
            print("verified private probe", row["case"], row["trial"])


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    for name in ("program", "handler", "reader", "runtime-lock", "loader-lock"):
        parser.add_argument("--" + name, required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--verifier", type=Path)
    mode.add_argument("--release", action="store_true")
    parser.add_argument("--probe", type=Path)
    args = parser.parse_args()
    require(args.release == (args.probe is None), "probe-mode")
    require(all(p.is_absolute() for p in vars(args).values() if isinstance(p, Path)), "absolute-inputs")
    info = inventory()
    require(info["commit"] == os.getenv("CANDIDATE_SHA", info["commit"]), "candidate")
    validate_inputs()
    version = subprocess.check_output(["go", "version", "-m", args.handler], text=True, timeout=10)
    args.go = version.splitlines()[0].split()[-1]
    require(re.fullmatch(r"go[0-9.]+", args.go), "witness-toolchain")
    args.engine, args.schema = "blood", "blood.m1.3"
    cfg = build(args)
    print(info, "release" if cfg.release else "instrumented", cfg.locks)
    syntax(cfg)
    declarations(cfg)
    offline(cfg)
    worker_umask(cfg)
    if not cfg.release:
        for boundary in ("root-before-publication", "root-published",
                         "admission-before-commit", "admission-committed"):
            submitter_death(cfg, boundary)
        active_admission(cfg)
        private_copies(cfg)
    drain(cfg, False)
    drain(cfg, True)
    # Keep the timer ineligible throughout the two real-clock races.
    long_timer = deepcopy(cfg)
    long_timer.long_delay = True
    build(long_timer)
    drain_race(long_timer, takeover=False)
    drain_race(long_timer, takeover=True)
    print("Blood private operator checks complete")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Never print raw argv, application data, credentials or captured streams.
        print("operator check failed:", str(exc) if isinstance(exc, Violation) else type(exc).__name__,
              file=sys.stderr)
        sys.exit(1)
