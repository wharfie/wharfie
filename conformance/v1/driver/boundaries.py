"""Rejections, real admission deaths and whole-decision order controls."""
from copy import deepcopy
import os

from contract import SCHEDULES, SUITE, TRIALS, canonical, measured, require, same, sha
from oracle import current, document
from trial import HISTORY, auth, contents, create, fresh


def declarations(template):
    for change in TRIALS["cases"]["descriptor-01"]["both"]:
        doc = deepcopy(template)
        contract = doc["contract"]
        steps = contract["workflows"]["check"]["steps"]
        caps = contract["capabilities"]
        if change in ("stale-pin", "changed-handler"):
            yield change, None, 6, "INTEGRITY"
            continue
        if change == "matched-malformed":
            yield change, (SUITE / "vectors/reject/duplicate.raw").read_bytes(), 2, "DESCRIPTOR"
            continue
        if change == "descriptor-version":
            doc["descriptorVersion"] = 2
        elif change.endswith("-version"):
            contract[change.split("-")[0] + "Version"] = 2
        elif change == "workloads":
            contract["workloads"] = []
        elif change == "replace-capability":
            caps[1] = "signals"
        elif change == "extra-capability":
            caps.append("signals")
        elif change == "duplicate-capability":
            caps.append(caps[0])
        elif change in SCHEDULES["probes"]["descriptor-01"]["contract"]:
            contract.update(SCHEDULES["probes"]["descriptor-01"]["contract"][change])
        elif change == "invalid-profile":
            contract["profile"] = None
        elif change in ("profile", "profile-and-workloads"):
            contract["profile"] = "local.v1"
            if change != "profile":
                contract["workloads"] = []
        elif change == "mapper-role":
            contract["roles"]["mapper"] = "engine"
        elif change == "prefix":
            contract["interpreterPrefix"] = ["interpreter"]
        elif change == "missing-digest":
            del doc["payloads"]["handler"]["sha256"]
        elif change in ("duplicate-step", "capability-and-duplicate-step"):
            steps[1]["id"] = steps[0]["id"]
            if change != "duplicate-step":
                caps[1] = "signals"
        elif change == "zero-delay":
            steps[1]["delayMs"] = 0
        elif change in ("self-selector", "forward-selector"):
            index = 2 if change == "self-selector" else 0
            steps[index]["input"] = dict(kind="step-output", step="verify")
        elif change == "unknown-activity":
            steps[0]["activity"] = "missing"
        elif change.startswith("steps-"):
            steps[:] = [dict(kind="timer", id=f"s{i}", delayMs=1) for i in range(int(change[-2:]))]
        else:
            require(change == "valid", "unknown-declaration")
        code, reason = 2, "DESCRIPTOR"
        if change in ("profile", "replace-capability", "extra-capability"):
            code, reason = 5, "UNSUPPORTED"
        elif change in ("valid", "steps-63", "steps-64"):
            code, reason = 3, "NOT_FOUND"
        yield change, canonical(doc), code, reason


def literals(template):
    doc = deepcopy(template)
    doc["contract"]["workflows"]["check"]["steps"][0]["input"] = dict(kind="literal", value=None)
    before, after = canonical(doc).split(b"null")
    for trial in TRIALS["cases"]["codec-01"]["both"]:
        good = trial in ("order", "escapes", "authored-63", "authored-64")
        if trial.startswith("authored-"):
            n = int(trial[-2:])
            value = b"[" * n + b"0" + b"]" * n
        else:
            folder = "vectors" if good else "vectors/reject"
            value = (SUITE / folder / (trial + ".raw")).read_bytes()
        yield trial, before + value + after, 3 if good else 2, "NOT_FOUND" if good else "DESCRIPTOR"


def replace(path, data):
    staging = path.with_name("substitute")
    create(staging, data)
    staging.chmod(0o500)
    os.replace(staging, path)


def stage_checks(config):
    for case, generate in [("descriptor-01", declarations), ("codec-01", literals)]:
        for change, raw, code, reason in generate(config.descriptor):
            with fresh(config, case, change) as t:
                inspect_stage(t, raw, code, reason)
                if change == "bom":
                    inspect_stage(t, b"\xef\xbb\xbf" + canonical(config.descriptor), 2, "DESCRIPTOR")
                yield t.trace()
    with fresh(config, "cli-01", "passthrough") as t:
        cmd = t.command("cli", argv=["ctl", "", "--"], data=b"ping\n")
        result = cmd.finish()
        t.archive.append((cmd.argv, *result))
        require(result == (7, b'["ctl","","--"]\nping\n', b"cli\n"), "cli")
        require([app.argv[1:] for app in t.observer.cli] == [["ctl", "", "--"]]
                and not any(t.root.iterdir()), "cli-launch")
        t.check()
        t.note("ordinary-argv", exit=7)
        yield t.trace()


def inspect_stage(t, raw, code, reason):
    config = t.build
    handler = t.stage / "handler"
    before = t.check(), contents(t.root), contents(t.witness)
    ordered = t.trial in SCHEDULES["probes"]["descriptor-01"]["contract"]
    try:
        if raw is None:
            replace(handler, handler.read_bytes() + b"\0")
            changed = deepcopy(config.descriptor)
            if t.trial == "stale-pin":
                changed["payloads"]["handler"] = measured(handler)
            raw = canonical(changed)
            require((sha(raw) != config.descriptor_hash) == (t.trial == "stale-pin"), "tamper-setup")
        else:
            t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = sha(raw)
        replace(t.descriptor, raw)
        if ordered:
            t.mark("pin-mutant")
        t.binding.setdefault("declarations", []).append(dict(
            bytes=len(raw), sha256=sha(raw), pin=t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"],
            handler=measured(handler)))
        count = len(t.observer.execs)
        cmd = t.command("inspect")
        t.finish(cmd, expected=code, error=reason)
        if ordered:
            t.mark("inspect")
        require(t.observer.execs[count:] == [cmd.proc.pid] and not any(t.root.iterdir()),
                "rejected-stage-mutation")
        t.history.physical(t.observer, [])
        t.note(t.trial, exit=code)
    finally:
        replace(t.descriptor, canonical(config.descriptor))
        t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = config.descriptor_hash
        if code == 6:
            replace(handler, config.handler.read_bytes())
    require((t.check(), contents(t.root), contents(t.witness)) == before, "stage-effects")
    if ordered:
        t.mark("check-unchanged")
        same(t.actions, SCHEDULES["probes"]["descriptor-01"]["actions"], "descriptor-order")


def usage_checks(config):
    probes = SCHEDULES["probes"]["usage-01"]
    for trial, args in probes["argv"].items():
        with fresh(config, "usage-01", trial) as t:
            before = t.check(), contents(t.root), contents(t.witness)
            tokens = dict(N=t.ids.name, P=str(t.path))
            t.call("usage", argv=[tokens.get(a, a) for a in args], expected=2, error=probes["refusal"])
            t.mark("invoke", exit=2)
            require((t.check(), contents(t.root), contents(t.witness)) == before
                    and not t.observer.cli, "usage-mutation")
            t.mark("check-unchanged")
            same(t.actions, probes["actions"], "usage-order")
            yield t.trace()


def race(t, conflict):
    t.write("A", record=False)
    paths = [t.path, t.other if conflict else t.path]
    # Both binaries are stopped at exec before the observer allows either to run.
    commands = [t.command("start", path=p) for p in paths]
    replies = [cmd.finish(cmd.begin+10) for cmd in commands]
    creates = []
    for i, (code, raw, err) in enumerate(replies):
        t.archive.append((commands[i].argv, code, raw, err))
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
    t.mark("race-P-Q" if conflict else "race-P-P", winner=winner)
    t.inspect()
    t.mark("inspect-ready")


def admission(t, after, root):
    t.write("A", record=False)
    cut = ("root-before-publication", "root-published")[after] if root else (
        "admission-before-commit", "admission-committed")[after]
    cmd = t.command("start", cuts=[t.cut(cut, None)])
    header, _ = t.hit(cmd)
    epoch = header["hit"]["epoch"]
    same(epoch, None if root else 1, "first-admission-epoch")
    require(not cmd.out and not cmd.err, "premature-reply")
    t.mark("start-to-cut")
    cmd.kill()
    t.finish(cmd, expected=-9)
    t.mapper_count = 1
    t.mark("kill-submitter")
    if after and not root:
        t.admission = t.epoch = epoch
        t.authority = auth(epoch, "IDLE")
        t.check(t.authority, HISTORY[:1], [epoch])
        t.inspect()
        t.mark("inspect-ready")
        t.replay()
        t.conflict()
    else:
        snapshot = t.snapshot()
        require(snapshot["store"] in (None, t.history.store), "admission-store")
        if root and after:
            same(snapshot["store"], t.history.store, "root-published")
        same(snapshot, dict(store=snapshot["store"], observationVersion=1, authority=None,
                            runs=[], work=[], holds=[]), "admission-rollback")
        t.call("inspect", expected=3, error="NOT_FOUND")
        same(t.snapshot(), snapshot, "admission-read")
        t.history.physical(t.observer, [])
        t.mark("inspect-missing")
        if not root:
            t.path, t.other = t.other, t.path
            t.history.path = t.path
        t.admitted(t.call("start"))
        t.mark("start" if root else "start-Q")
        if not root:
            t.replay("replay-Q")
            t.conflict("conflict-P")
    t.inspect()
    t.mark("inspect-ready")


def admission_checks(config):
    for different in [False, True]:
        with fresh(config, "admission-01", "conflict-race" if different else "same-race") as t:
            race(t, different)
            yield t.trace()
    if not config.release:
        for root, case in [(False, "admission-01"), (True, "root-01")]:
            for after in (False, True):
                trial = ("after-" if after else "before-") + ("publication" if root else "commit")
                with fresh(config, case, trial) as t:
                    admission(t, after, root)
                    yield t.trace()
