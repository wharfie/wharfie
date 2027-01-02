"""Rejections, real admission deaths and whole-decision order controls."""
from copy import deepcopy
import fcntl
import os

from contract import MIB, SCHEDULES, SUITE, TRIALS, WATCHDOG, canonical, measured, require, same, sha
from oracle import current, document
from processes import Command, EntryAudit, int32, opened, thread_group, unresolved
from publication import Publication
from trial import HISTORY, auth, contents, create, fresh, layout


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


def codec_inputs(template):
    spec = SCHEDULES["probes"]["codec-01"]
    lines = (SUITE / spec["canonical"]["answers"]).read_bytes().split(b"\n")
    doc = deepcopy(template)
    doc["contract"]["workflows"]["check"]["steps"][0]["input"] = dict(kind="literal", value=None)
    before, after = canonical(doc).split(b"null")
    for trial in TRIALS["cases"]["codec-01"]["both"]:
        line = spec["canonical"]["lines"].get(trial)
        if trial.startswith("authored-"):
            n = int(trial[-2:])
            value = b"[" * n + b"0" + b"]" * n
            yield trial, [(before+value+after, n <= 64, None, None)]
            continue
        if line:
            value = (SUITE / "vectors" / (trial + ".raw")).read_bytes()
            answer = lines[line-1]
        else:
            value = (SUITE / spec["canonical"]["reject"] / (trial + ".raw")).read_bytes()
            answer = None
        inputs = [(before+value+after, bool(line), value, answer)]
        if trial == "order-equivalent":
            extra = spec[trial]["extraLiteral"]
            literal = extra["inputUtf8"].encode()
            inputs.append((before+literal+after, True, literal, extra["canonicalUtf8"].encode()))
        elif trial == "bom":
            inputs.append((b"\xef\xbb\xbf"+canonical(template), False, None, None))
        elif trial == "trailing":
            trailing = canonical(template) + bytes.fromhex(spec[trial]["extraDocument"]["suffixHex"])
            inputs.append((trailing, False, trailing, None))
        yield trial, inputs


def private_codec(t, raw, answer):
    def frame(body):
        require(1 <= len(body) <= MIB, "canonical-length")
        return len(body).to_bytes(4) + body

    expected = (2, b"", b"") if answer is None else (0, frame(answer), b"")
    before = contents(t.root), contents(t.witness), len(t.observer.execs)
    cmd = Command(t.observer, [t.build.probe, "canonical"], t.env, data=frame(raw), limit=MIB+4)
    require(cmd.finish(cmd.begin+WATCHDOG) == expected and not cmd.input, "canonical-transport")
    require(before == (contents(t.root), contents(t.witness), len(t.observer.execs)-1),
            "canonical-effects")
    t.binding.setdefault("canonical", []).append(dict(
        inputSha256=sha(raw), inputBytes=len(raw), exit=expected[0],
        stdoutBytes=len(expected[1]), stdoutSha256=sha(expected[1])))
    t.mark("canonical", bytes=len(raw), exit=expected[0])


def replace(path, data):
    staging = path.with_name("substitute")
    create(staging, data)
    # Change only the bytes under test. In particular, an executable
    # descriptor would fail stage validation before reaching the decoder.
    modes = {"descriptor.json": 0o400, "handler": 0o500}
    staging.chmod(modes[path.name])
    os.replace(staging, path)


def stage_checks(config):
    for change, raw, code, reason in declarations(config.descriptor):
        with fresh(config, "descriptor-01", change) as t:
            inspect_stage(t, raw, code, reason)
            yield t.trace()
    for trial, inputs in codec_inputs(config.descriptor):
        with fresh(config, "codec-01", trial) as t:
            for descriptor, good, raw, answer in inputs:
                inspect_stage(t, descriptor, 3 if good else 2, "NOT_FOUND" if good else "DESCRIPTOR")
                if not config.release and raw is not None:
                    private_codec(t, raw, answer)
            yield t.trace()
    with fresh(config, "cli-01", "passthrough") as t:
        cmd = t.command("cli", argv=["ctl", "", "--"], data=b"ping\n")
        result = cmd.finish()
        t.archive.append((cmd.argv, *result))
        require(result == (7, b'["ctl","","--"]\nping\n', b"cli\n"), "cli")
        require([app.argv[1:] for app in t.observer.cli] == [["ctl", "", "--"]]
                and not any(t.root.iterdir()), "cli-launch")
        t.check()
        t.mark("ordinary-argv", exit=7)
        yield t.trace()


def inspect_stage(t, raw, code, reason):
    config = t.build
    handler = t.stage / "handler"
    before = t.check(), contents(t.root), contents(t.witness)
    try:
        if raw is None:
            replace(handler, handler.read_bytes() + b"\0")
            changed = deepcopy(config.descriptor)
            if t.trial == "stale-pin":
                changed["payloads"]["handler"] = measured(handler)
            raw = canonical(changed)
            require((sha(raw) != config.descriptor_hash) == (t.trial == "stale-pin"), "tamper-setup")
            action = "retain-pin" if t.trial == "stale-pin" else "replace-handler"
        else:
            t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"] = sha(raw)
            action = "pin-original" if t.trial == "valid" else "pin-mutant"
            if t.case == "codec-01":
                action = "pin-literal"
        replace(t.descriptor, raw)
        t.mark(action)
        t.binding.setdefault("declarations", []).append(dict(
            bytes=len(raw), sha256=sha(raw), pin=t.env["WHARFIE_PORTABLE_DESCRIPTOR_SHA256"],
            handler=measured(handler)))
        count = len(t.observer.execs)
        # Only a valid stage can reach the lookup that returns NOT_FOUND.
        audit = None if code == 3 else unresolved(t.root, rule="descriptor-store")
        cmd = t.command("inspect", audit=audit)
        t.finish(cmd, expected=code, error=reason)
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
    t.mark("check-unchanged")
    if t.trial in SCHEDULES["probes"]["descriptor-01"]["contract"]:
        same(t.actions, SCHEDULES["probes"]["descriptor-01"]["actions"], "descriptor-order")


def usage_checks(config):
    probes = SCHEDULES["probes"]["usage-01"]
    for trial, args in probes["argv"].items():
        with fresh(config, "usage-01", trial) as t:
            before = t.check(), contents(t.root), contents(t.witness)
            tokens = dict(N=t.ids.name, P=str(t.path))
            t.call("usage", argv=[tokens.get(a, a) for a in args], expected=2, error=probes["refusal"],
                   audit=unresolved(t.descriptor, t.root, rule="usage-resolution"))
            t.mark("invoke", exit=2)
            require((t.check(), contents(t.root), contents(t.witness)) == before
                    and not t.observer.cli, "usage-mutation")
            t.mark("check-unchanged")
            same(t.actions, probes["actions"], "usage-order")
            yield t.trace()


def race(t, conflict, *, peer_first=None):
    store = Publication(t)
    t.write("A", record=False)
    paths = [t.path, t.other if conflict else t.path]
    # Both binaries are stopped at exec before the observer allows either to run.
    cuts = []
    if peer_first is not None:
        require(conflict and peer_first in (0, 1) and t.build.schema == "peer-1", "peer-race")
        cuts.append(t.cut("peer-mapped", None))
    commands = [t.command("start", path=p, cuts=cuts) for p in paths]
    t.observer.racers = {cmd.proc.pid: str(path) for cmd, path in zip(commands, paths)}
    if cuts:
        # Only judge controls constrain the winner. Both mappers have exited
        # before either peer may initialize, acquire or admit.
        for cmd in commands:
            t.hit(cmd)
            require(not cmd.out and not cmd.err, "premature-reply")
        require(not any(t.root.iterdir()), "premature-admission")
        replies = [None, None]
        for i in (peer_first, 1-peer_first):
            commands[i].resume()
            replies[i] = commands[i].finish(commands[i].begin+WATCHDOG)
    else:
        replies = [cmd.finish(cmd.begin+WATCHDOG) for cmd in commands]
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
    require(len(t.observer.mappers) == 2 and not t.observer.racers, "race-map-once")
    for command, path in zip(commands, paths, strict=True):
        t.observer.mapped_by(command, path)
    t.mapper_count = 2
    winner = creates[0]
    if peer_first is not None:
        require(winner == peer_first, "peer-admission-order")
    if conflict and winner:
        t.select_other()
    t.mark("race-P-Q" if conflict else "race-P-P", winner=winner, mapped=2)
    # Pin bytes before the reader, but check the winning caller before any
    # generic projection comparison, including the physical peer image.
    files = store.members(ready=True)
    snapshot = t.snapshot()
    run, = snapshot["runs"]
    admitted, = run["events"]
    invocation, = run["invocations"]
    same([admitted["body"]["input"], run["receipt"]["input"], invocation["input"]],
         [dict(path=str(paths[winner]))]*3, "admission-winner")
    store.measure(ready=True, snapshot=snapshot)
    require(store.admitted == files, "publication-changed")
    t.admitted(t.read_public(commands[winner], replies[winner][1]), snapshot=snapshot)
    store.measure(ready=True, snapshot=t.inspect())
    t.mark("inspect-ready")


def root_exclusive(info, pid, args):
    return (int32(args[1]) == fcntl.LOCK_EX and
            os.path.samestat(info, opened(f"/proc/{pid}/fd/{int32(args[0])}", os.stat)))


def publication_audit(store):
    """Sample the first published image while the releasing task is stopped."""
    owner = None
    prior = len(store.t.observer.mappers)
    close, flock = 3, 73  # Linux x86_64

    def check(pid, number, args):
        nonlocal owner
        if store.published is not None:
            return
        if owner is None:
            if number == flock and root_exclusive(store.info, pid, args):
                owner = thread_group(pid), int32(args[0])
        elif (int32(args[0]) == owner[1] and (number == close or int32(args[1]) == fcntl.LOCK_UN)
              and thread_group(pid) == owner[0]):
            info = opened(f"/proc/{pid}/fd/{owner[1]}", os.stat)
            require(os.path.samestat(store.info, info), "root-lock")
            owner = None
            # Blood takes a separate read-only preflight lock before mapping.
            if len(store.t.observer.mappers) == prior:
                require(not any(store.t.root.iterdir()), "premature-admission")
                return
            store.measure()

    return EntryAudit((close, flock), check)


def healthy_layout(t):
    """Independently validate both cuts of a separate, unarmed start."""
    with fresh(t.build, t.case, t.trial) as reference:
        store = Publication(reference)
        reference.check()
        reference.write("A")
        answer = reference.call("start", audit=publication_audit(store))
        require(store.published is not None, "empty-publication")
        store.measure(ready=True)
        reference.admitted(answer)
        admitted = store.measure(ready=True, snapshot=reference.inspect())
        return layout(store.published), admitted


def admission(t, after, root):
    store = Publication(t)
    if root:
        membership, admitted = healthy_layout(t)
    t.write("A", record=False)
    cut = ("root-before-publication", "root-published")[after] if root else (
        "admission-before-commit", "admission-committed")[after]
    cmd = t.command("start", cuts=[t.cut(cut, None)], audit=publication_audit(store))
    header, _ = t.hit(cmd)
    epoch = header["hit"]["epoch"]
    same(epoch, None if root else 1, "first-admission-epoch")
    require(not cmd.out and not cmd.err, "premature-reply")
    t.mark("start-to-cut")
    if not root:
        store.unlocked()
        require(store.published is not None, "empty-publication")
        if after:
            store.measure(ready=True)
    elif after:
        # A reader or the next matching start could hide a second store.
        # Compare the actual paused publication before either can run.
        require(store.measure() == membership, "publication-membership")
        t.note("publication-membership", members=len(store.published))
    else:
        store.same_root()
        require(not any(t.root.iterdir()), "root-published")
    cmd.kill()
    t.finish(cmd, expected=-9)
    t.observer.mapped_by(cmd, t.path)
    t.mapper_count = 1
    t.mark("kill-submitter")
    if after and not root:
        store.measure(ready=True)
        t.admission = t.epoch = epoch
        t.authority = auth(epoch, "IDLE")
        t.check(t.authority, HISTORY[:1], [epoch])
        store.measure(ready=True, snapshot=t.inspect())
        t.mark("inspect-ready")
        t.replay()
        t.conflict()
    else:
        files = contents(t.root)
        if root and after:
            store.measure()
        snapshot = t.snapshot()
        require(snapshot["store"] in (None, t.history.store), "admission-store")
        if root:
            same(snapshot["store"], t.history.store if after else None, "root-published")
        same(snapshot, dict(store=snapshot["store"], observationVersion=1, authority=None,
                            runs=[], work=[], holds=[]), "admission-rollback")
        t.call("inspect", expected=3, error="NOT_FOUND")
        same(t.snapshot(), snapshot, "admission-read")
        require(contents(t.root) == files, "admission-read-mutation")
        if root and after:
            store.measure()
        t.history.physical(t.observer, [])
        t.mark("inspect-missing")
        if not root:
            t.select_other()
        audit = publication_audit(store) if root and not after else None
        answer = t.call("start", audit=audit)
        require(store.published is not None, "empty-publication")
        final = store.measure(ready=True)
        if root:
            require(layout(store.published) == membership and final == admitted, "publication-membership")
        t.admitted(answer)
        t.mark("start" if root else "start-Q")
        if not root:
            t.replay("replay-Q")
            t.conflict("conflict-P")
    store.measure(ready=True, snapshot=t.inspect())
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
