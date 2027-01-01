"""Rejections, real admission deaths and whole-decision order controls."""
from copy import deepcopy
import os

from contract import MANIFEST, canonical, measured, require, same, sha
from oracle import current, document
from trial import HISTORY, auth, create, fresh


def rejected_stages(template):
    for change in ("descriptorVersion", "operatorVersion", "processVersion", "protocolVersion",
                   "workloads", "capability", "profile", "mapper", "prefix", "digest",
                   "duplicate-step", "zero-delay", "self-selection", "activity", "65-steps"):
        doc = deepcopy(template)
        contract = doc["contract"]
        steps = contract["workflows"]["check"]["steps"]
        if change == "descriptorVersion":
            doc[change] = 2
        elif change.endswith("Version"):
            contract[change] = 2
        elif change == "workloads":
            contract["workloads"] = []
        elif change == "capability":
            contract["capabilities"][1] = "signals"
        elif change == "profile":
            contract["profile"] = "local.v1"
        elif change == "mapper":
            contract["roles"]["mapper"] = "engine"
        elif change == "prefix":
            contract["interpreterPrefix"] = ["interpreter"]
        elif change == "digest":
            del doc["payloads"]["handler"]["sha256"]
        elif change == "duplicate-step":
            steps[1]["id"] = steps[0]["id"]
        elif change == "zero-delay":
            steps[1]["delayMs"] = 0
        elif change == "self-selection":
            steps[2]["input"]["step"] = "verify"
        elif change == "activity":
            steps[0]["activity"] = "missing"
        else:
            steps[:] = [dict(kind="timer", id=f"s{i}", delayMs=1) for i in range(65)]
        code, reason = (5, "UNSUPPORTED") if change in ("profile", "capability") else (2, "DESCRIPTOR")
        yield change, canonical(doc), code, reason
    yield "malformed-json", canonical(template)[:-1], 2, "DESCRIPTOR"
    yield "simultaneous-substitution", None, 6, "INTEGRITY"


def replace(path, data):
    staging = path.with_name("substitute")
    create(staging, data)
    staging.chmod(0o500)
    os.replace(staging, path)


def stage_checks(config):
    for change, raw, code, reason in rejected_stages(config.descriptor):
        with fresh(config, "descriptor-01", change) as t:
            handler = t.stage / "handler"
            if raw is None:
                # The replacement runs on Linux too. An exec must fail this check
                # even if it doesn't get far enough to journal an initializer.
                replace(handler, handler.read_bytes() + b"\0")
                changed = deepcopy(config.descriptor)
                changed["payloads"]["handler"] = measured(handler)
                raw = canonical(changed)
                require(sha(raw) != config.descriptor_hash, "tamper-setup")
            else:
                t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = sha(raw)
            replace(t.descriptor, raw)
            cmd = t.command("start")
            t.finish(cmd, expected=code, error=reason)
            require(t.observer.execs == [cmd.proc.pid] and not any(t.root.iterdir()),
                    "rejected-stage-mutation")
            t.history.physical(t.observer, [])
            replace(t.descriptor, canonical(config.descriptor))
            if code == 6:
                replace(handler, config.handler.read_bytes())
            t.note(change, exit=code)
            yield t.trace()
    with fresh(config, "cli-01", "ordinary") as t:
        cmd = t.command("cli", argv=["ctl", "", "--"], data=b"ping\n")
        require(cmd.finish() == (7, b'["ctl","","--"]\nping\n', b"cli\n"), "cli")
        t.check()
        t.note("ordinary-argv", exit=7)
        yield t.trace()


def consent(t):
    flag = "--confirm-sensitive-output"
    for variant in ([], [flag, flag], [flag+"=true"], ["--confirm-sensitive"], ["--", flag]):
        argv = ["wharfie", "output", "--name", t.ids.name, *variant, "--json"]
        t.call("output", argv=argv, expected=2, error="CONSENT")
        if t.history.prefix:
            t.stable()
        else:
            t.check()
    if not t.history.prefix:
        t.call("output", expected=3, error="NOT_FOUND")
        t.check()
    t.note("consent-refusals", count=5)


def race(t, conflict):
    t.write("A")
    paths = [t.path, t.other if conflict else t.path]
    # Both binaries are stopped at exec before the observer allows either to run.
    commands = [t.command("start", path=p) for p in paths]
    replies = [cmd.finish(cmd.begin+10) for cmd in commands]
    creates = []
    for i, (code, raw, err) in enumerate(replies):
        if code:
            require(conflict and (code, raw, err) == (4, b"", b"CONFLICT\n"), "race-refusal")
            continue
        reply = t.read_public(commands[i], raw)
        if reply["replayed"] is False:
            creates.append(i)
        else:
            require(not conflict and reply["replayed"] is True, "race-replay")
        same(reply, document("start", scope=t.ids.scope, current=current("READY", 0),
                             name=t.ids.name, workflowId="check", replayed=reply["replayed"]),
             "race-creation")
    require(len(creates) == 1, "one-creation")
    require(sorted(m.argv[1:] for m in t.observer.mappers) == sorted([str(p)] for p in paths),
            "race-map-once")
    t.mapper_count = 2
    if conflict and creates[0]:
        t.path, t.other = t.other, t.path
        t.history.path = t.path
    winner = creates[0]
    t.admitted(t.read_public(commands[winner], replies[winner][1]))
    t.note("race", winner=winner)
    t.replay()
    t.conflict()


def admission(t, after, other):
    t.write("A")
    cut = "admission-committed" if after else "admission-before-commit"
    cmd = t.command("start", cuts=[t.cut(cut, None)])
    header, _ = t.hit(cmd)
    epoch = header["hit"]["epoch"]
    require(epoch == 1, "first-admission-epoch")
    require(not cmd.out and not cmd.err, "premature-reply")
    cmd.kill()
    t.finish(cmd, expected=-9)
    t.mapper_count = 1
    t.note("kill-reap")
    if after:
        t.admission = t.epoch = epoch
        t.authority = auth(epoch, "IDLE")
        t.check(t.authority, HISTORY[:1], [epoch])
    else:
        snapshot = t.snapshot()
        require(snapshot["store"] in (None, t.history.store), "admission-store")
        same(snapshot, dict(store=snapshot["store"], observationVersion=1, authority=None,
                            runs=[], work=[], holds=[]), "admission-rollback")
        t.call("inspect", expected=3, error="NOT_FOUND")
        same(t.snapshot(), snapshot, "admission-read")
        t.history.physical(t.observer, [])
        if other:
            t.path, t.other = t.other, t.path
            t.history.path = t.path
        t.admitted(t.call("start"))
    t.replay()
    t.conflict()


def admission_checks(config):
    for different in [False, True]:
        with fresh(config, "admission-01", "race-pq" if different else "race-pp") as t:
            race(t, different)
            yield t.trace()
    if not config.release:
        for trial, after, other in [("before-p", False, False), ("before-q", False, True),
                                    ("after", True, False)]:
            with fresh(config, "admission-01", trial) as t:
                admission(t, after, other)
                yield t.trace()
