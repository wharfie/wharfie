"""Role isolation, settings, disclosure and deliberately corrupt private copies."""
from copy import deepcopy
import shutil

from contract import (CALLER, IDs, MANIFEST, MIB, SCHEDULES, TRIALS, Violation, actions, decoded,
                      frames, packed, read, require, same, sha)
from processes import Command, SETTING, unresolved, until, wall
from schedules import completion, first_worker, waiting
from trial import HISTORY, NEGATIVE, contents, fresh, sync_dir

IDENTITY = SCHEDULES["probes"]["identity-01"]


def finish_run(t, settings=None):
    """Complete the same A/B plan, optionally refusing a specific acquisition."""
    if settings:
        # Admission, inspection, drain and output must all work with the same
        # missing or relative value that refuses a worker. Only the accepted
        # workers in this cell receive the real directory.
        value = None if settings.endswith("missing") else "witness"
        t.operator_env = {SETTING: value}
    t.admit()
    takeover = settings and settings.startswith("takeover")
    if takeover:
        first_worker(t, None, False)
        t.write("B")
    if settings:
        t.inspect()
        t.call("takeover" if takeover else "worker", epoch=t.epoch,
               overrides={SETTING: value}, expected=2, error="SETTINGS")
        t.mark("settings-refused")
        t.inspect()
    worker = t.acquire(takeover=takeover)
    old = t.epoch - int(bool(takeover))
    if not takeover:
        result = t.progress("WAITING", until())
        waiting(t, old)
        same(result, t.history.inspect(t.authority), "first-wait")
        t.mark("wait-committed")
        t.write("B")
    result = t.progress("COMPLETED", until() + t.ids.delay / 1000)
    completion(t, old)
    same(result, t.history.inspect(t.authority), "completed")
    t.mark("inspect-completed")
    t.drain(worker)
    t.path.unlink()
    sync_dir(t.path.parent)
    t.mark("delete")
    require(all(not a.scratch.exists() for a in t.observer.apps), "normal-cleanup")


def settings_checks(config):
    for name in TRIALS["cases"]["settings-01"]["both"]:
        with fresh(config, "settings-01", name) as t:
            finish_run(t, name)
            t.output()
            yield t.trace()


def consent_checks(config):
    consent = MANIFEST["consent"]
    probe = SCHEDULES["probes"]["consent-01"]
    for trial in TRIALS["cases"]["consent-01"]["both"]:
        with fresh(config, "consent-01", trial) as t:
            present = trial.startswith("present-") or trial in ("confirmed-cleanup", "redaction")
            if present:
                finish_run(t)
            if trial == "confirmed-missing":
                t.call("output", expected=3, error="NOT_FOUND")
            elif trial == "confirmed-cleanup":
                # Read after deletion, without the original journals at the
                # configured location. No capture was armed in this store.
                saved = t.witness.with_name("offline")
                t.witness.rename(saved)
                try:
                    same(t.call("output"), t.history.output(), "retained-output")
                finally:
                    saved.rename(t.witness)
            elif trial == "redaction":
                t.inspect()
                t.call("start", path="private-witness-sentinel", expected=2, error="MAPPER")
                t.conflict()
            else:
                state, variant = trial.split("-", 1)
                require(state in probe["states"], "consent-state")
                tokens = MANIFEST["commands"][consent["command"]].copy()
                index = tokens.index(consent["replace"])
                tokens[index:index+1] = consent["variants"][variant]
                same(tokens, probe["argv"][variant], "consent-argv")
                argv = [t.ids.name if arg == "N" else arg for arg in tokens]
                for descriptor in [t.descriptor, t.base / "missing"]:
                    snapshot = t.stable() if present else t.check()
                    before = contents(t.root), contents(t.witness), len(t.observer.execs)
                    t.call("output", argv=argv, expected=2, error="CONSENT",
                           overrides={"WHARFIE_PORTABLE_DESCRIPTOR": str(descriptor)},
                           audit=unresolved(descriptor, t.root, rule="consent-resolution"), caller_observes=True)
                    require(before == (contents(t.root), contents(t.witness), len(t.observer.execs)-1),
                            "consent-before-read")
                    same(t.stable() if present else t.check(), snapshot, "consent-mutation")
                    t.mark("consent-refused", resolverCalls=0, usableStage=descriptor == t.descriptor)
            if present:
                t.stable()
            else:
                t.check()
                require(not any(t.root.iterdir()), "missing-root-read")
            t.mark(trial)
            yield t.trace()


def invoke(t, *args, data=b"", env=None):
    command = Command(t.observer, [t.build.probe, *args], env or t.env, data=data)
    return command.finish(until())


def probe_reply(t, *args, **kwargs):
    code, raw, err = invoke(t, *args, **kwargs)
    require(code == 0 and not err, "identity-transport")
    reply, = frames(raw, 65536)
    return reply


def vector_trial(trial):
    doc = read("descriptor.json")
    anchor = IDs(doc, "check").rows()
    change = IDENTITY["changes"].get(trial)
    link = IDENTITY["links"].get(trial)
    if change:
        if "lockUtf8" in change:
            doc["inputs"][trial] = sha(change["lockUtf8"].encode())
        elif trial == "engine":
            doc["engine"] = change["engine"]
        else:
            step = doc["contract"]["workflows"]["check"]["steps"][change["stepIndex"]]
            step["delayMs"] = change["delayMs"]
    elif trial == "signing":
        signing = IDENTITY["signing"]
        payload = doc["payloads"][signing["payload"]]
        before = signing["beforeUtf8"].encode()
        after = signing["afterUtf8"].encode()
        same(payload, dict(bytes=len(before), sha256=sha(before)), "unsigned-lock")
        require(before != after, "signature")
        payload.update(bytes=len(after), sha256=sha(after))
    else:
        require(link or trial == "fixed-vectors", "identity-trial")
    rows = IDs(doc, "check").rows(link)
    different = IDENTITY["changedRows"] if change else [link["row"]] if link else []
    for i, (original, row) in enumerate(zip(anchor, rows, strict=True), 1):
        if i in different:
            require(row["sha256"] != original["sha256"] and row["id"] != original["id"],
                    "identity-change")
        else:
            same(row, original, "identity-stability")
    return doc, rows


def link_source(t):
    t.admit()
    now = t.history.schedule = wall()
    worker = t.acquire(clock=now, cuts=[t.cut("wait-committed", 2, t.ids.attempt(0))])
    t.hit(worker, clock=now)
    t.inspect(before=waiting(t, 2))
    t.mark("wait-committed")
    t.write("B")
    due = t.history.eligible = t.history.timer["dueAtUnixMs"]
    worker.resume(due)
    t.mark("set-due")
    result = t.progress("COMPLETED", until())
    completion(t, 2)
    same(result, t.history.inspect(t.authority), "identity-source")
    t.mark("inspect-completed")
    t.output()
    t.drain(worker)
    t.inspect()
    t.mark("inspect-idle")
    same(t.actions, actions(IDENTITY["linkProbe"]["source"]), "identity-source-order")


def retained_link(t, link):
    link_source(t)
    split = len(t.actions)
    index = link["row"]-1
    original = t.ids.rows()[index]["id"]
    replacement = t.ids.rows(link)[index]["id"]
    source = t.stable()
    clean = contents(t.root)
    journals = contents(t.witness)
    clone = t.base / "link-copy"
    copied = dict(t.env, WHARFIE_DATA_ROOT=str(clone))

    def unchanged():
        require(contents(t.root) == clean and contents(t.witness) == journals and
                not t.observer.live and not t.observer.cli, "identity-read-mutation")
        t.history.physical(t.observer, [0, 2])
        require(len(t.observer.mappers) == t.mapper_count, "identity-mapper")

    def healthy(root, env, action):
        same(t.observe(env=env, stable=True), source, "link-source")
        same(t.call("output", overrides=env), t.history.output(), "link-source-output")
        same(t.observe(env=env, stable=True), source, "link-source-reopen")
        require(contents(root) == clean, "link-source-bytes")
        unchanged()
        t.mark(action)

    healthy(t.root, t.env, "check-source")
    shutil.copytree(t.root, clone)
    require(contents(clone) == clean and all(not (t.root / p).samefile(clone / p)
                                             for p in clean), "shared-copy")
    t.mark("copy-store")
    healthy(clone, copied, "check-copy")
    facts = healthy_facts(t, source, copied, t.trial)
    same(facts[t.trial], original, "stored-original")
    require(contents(clone) == clean, "link-probe-mutation")
    require(invoke(t, "mutate", t.trial, env=copied) == (0, b"", b""), "mutation-transport")
    damaged = contents(clone)
    require(damaged != clean, "missing-mutation")
    facts[t.trial] = replacement
    if t.trial == "stale-generation":
        # Both factual transports expose this physical attempt ID.
        facts["orphan-attempt"][0]["attemptId"] = replacement
    check_delta(t, source, copied, facts, t.trial, "stored-replacement")
    require(contents(clone) == damaged, "link-probe-mutation")
    unchanged()
    t.mark("replace-link")
    reader = Command(t.observer, [t.build.reader], copied, limit=16*MIB)
    require(reader.finish(until()) == (6, b"", b"INTEGRITY\n"), "link-reader")
    require(contents(clone) == damaged, "link-reader-mutation")
    unchanged()
    t.mark("export", exit=6)
    t.call("output", overrides=copied, expected=6, error="INTEGRITY")
    t.mark("output", exit=6)
    require(contents(clone) == damaged, "link-output-mutation")
    unchanged()
    t.mark("check-unchanged")
    healthy(t.root, t.env, "check-source")
    same(t.actions[split:], actions(IDENTITY["linkProbe"]["actions"]), "identity-link-order")


def identity_checks(config):
    if config.release:
        return
    for trial in TRIALS["cases"]["codec-01"]["instrumented"]:
        with fresh(config, "codec-01", trial) as t:
            depth = int(trial[-3:])
            raw = b"["*depth + b"0" + b"]"*depth
            status = 2 if depth > 128 else 0
            require(invoke(t, "decode", data=len(raw).to_bytes(4)+raw) == (status, b"", b""),
                    "document-depth")
            t.mark(trial, exit=status)
            yield t.trace()
    for trial in TRIALS["cases"]["identity-01"]["instrumented"]:
        with fresh(config, "identity-01", trial) as t:
            doc, expected = vector_trial(trial)
            t.binding["identity"] = dict(revision=expected[0]["id"], engine=doc["engine"])
            same(probe_reply(t, "identity-rows", trial, data=packed(doc)), expected, "identity-vector")
            if trial in IDENTITY["links"]:
                retained_link(t, IDENTITY["links"][trial])
            else:
                t.mark(trial)
            yield t.trace()


def mutation(t, before, trial, actual):
    """Require the healthy physical field and derive one exact isolated delta."""
    require(type(actual) is list, "fact-array")
    run = before["runs"][0]
    attempt = run["attempts"][0]
    if trial == "orphan-attempt":
        same(actual, run["attempts"], "original-attempts")
        return [*actual, dict(attempt, invocationId="orphan")]
    if trial == "duplicate-receipt":
        same(actual, [run["receipt"]], "original-receipt")
        return actual * 2
    if trial == "extra-work":
        same(actual, [], "original-work")
        return [dict(runId=t.ids.run, revisionId=t.ids.revision, head=1, continuationId=t.ids.cont[0],
                     kind="ACTIVITY", targetId=t.ids.inv[0], dueAtUnixMs=None)]
    common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=t.ids.attempt(0))
    if trial.endswith("-start"):
        require(len(actual) == 1 and type(actual[0]) is dict, "original-start")
        token = actual[0].get("fencingToken")
        require(type(token) is str and 1 <= len(token.encode()) <= 512 and
                sha(token.encode()) == attempt["fenceDigest"], "original-fence")
        same(actual, [dict(**common, type="start", revisionId=t.ids.revision, runId=t.ids.run,
                           invocationId=t.ids.inv[0], activityId="capture", caller=CALLER,
                           fencingToken=token, input=dict(path=str(t.path)))], "original-start")
        changed = dict(input=None)
    elif trial.endswith("-output"):
        same(actual, run["outputs"], "original-outputs")
        changed = dict(value=None)
    elif trial.endswith("-exit"):
        same(actual, [dict(leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)],
             "original-exit")
        changed = dict(leaderExitCode=1)
    else:
        require(trial in ("missing-protocol", "changed-protocol", "changed-settlement"), "fact-trial")
        same(actual, [dict(**common, type="completed", sequence=1, result=t.history.original)],
             "original-protocol")
        changed = dict(result=None) if trial == "changed-settlement" else dict(sequence=0)
    return actual[1:] if trial.startswith("missing-") else [dict(actual[0], **changed), *actual[1:]]


def extra_rows(before, trial, changed, observed):
    # A duplicate singleton is unrepresentable. A second invented run would
    # duplicate the entire history, not merely the receipt.
    expected = deepcopy(before)
    if trial == "orphan-attempt":
        expected["runs"][0]["attempts"] = changed
    else:
        require(trial == "extra-work", "duplicate-export")
        expected["work"] = changed
    same(observed, expected, "extra-row-membership")


def stored(t, before, env, trial):
    """One actual read per distinct field, using the named probe for the target."""
    run = before["runs"][0]
    families = [
        ("missing-start", "changed-start"), ("missing-output", "changed-output"),
        ("missing-exit", "changed-exit"), ("duplicate-receipt",), ("orphan-attempt",),
        ("extra-work",),
    ]
    if run["attempts"][0]["settlement"] is not None:
        families.append(("missing-protocol", "changed-protocol", "changed-settlement"))
    facts = {}
    for family in families:
        key = trial if trial in family else family[0]
        facts[key] = probe_reply(t, "stored-facts", key, env=env)
    for key in IDENTITY["links"]:
        if key != "swapped-domain" or run["timer"] is not None:
            facts[key] = probe_reply(t, "stored-link", key, env=env)
    return facts


def healthy_facts(t, before, env, trial):
    facts = stored(t, before, env, trial)
    run = before["runs"][0]
    links = {"sibling-step": run["cursor"]["continuationId"],
             "stale-generation": run["attempts"][0]["attemptId"]}
    if run["timer"] is not None:
        links["swapped-domain"] = run["timer"]["timerId"]
    for key, actual in facts.items():
        if key in links:
            same(actual, links[key], "stored-original")
        elif key == "extra-work":
            same(actual, before["work"], "original-work")
        elif key.endswith("-exit") and run["attempts"][0]["settlement"] is None:
            same(actual, [], "original-exit")
        else:
            # Check against the intact independent fold, including start
            # fence, component terminal, physical receipt and row multiplicity.
            mutation(t, before, key, actual)
    return facts


def check_delta(t, before, env, expected, trial, rule):
    after = stored(t, before, env, trial)
    same(after[trial], expected[trial], rule)
    same(after, expected, "mutation-collateral")
    t.note("physical-delta", fields=len(expected))


def corrupt(t, trial, label):
    before = t.stable()
    original = contents(t.root)
    journals = contents(t.witness)
    copy = t.base / label
    shutil.copytree(t.root, copy)
    env = {**t.env, "WHARFIE_DATA_ROOT": str(copy)}
    clean = contents(copy)
    require(clean == original and all(not (t.root/p).samefile(copy/p) for p in clean), "shared-copy")
    same(t.observe(env=env, stable=True), before, "healthy-export")
    same(t.call("output", overrides=env), t.history.output(), "healthy-output")
    same(t.observe(env=env, stable=True), before, "healthy-reopen")
    facts = healthy_facts(t, before, env, trial)
    changed = mutation(t, before, trial, facts[trial])
    require(contents(copy) == clean and contents(t.root) == original, "healthy-copy-mutation")
    require(invoke(t, "mutate", trial, env=env) == (0, b"", b""), "mutation-transport")
    damaged = contents(copy)
    require(damaged != clean, "missing-mutation")
    facts[trial] = changed
    check_delta(t, before, env, facts, trial, "mutation-delta")
    require(contents(copy) == damaged, "fact-read-mutation")
    extra = trial in ("orphan-attempt", "duplicate-receipt", "extra-work")
    if t.case == "observation-01":
        reader = Command(t.observer, [t.build.reader], env, limit=16*MIB)
        code, raw, err = reader.finish(until())
        if code == 6:
            require(not raw and (err == b"INTEGRITY\n" or extra and err == (trial+"\n").encode()),
                    "reader-refusal")
        else:
            require(extra and code == 0 and not err, "corrupt-evidence-export")
            observed = decoded(raw)
            extra_rows(before, trial, changed, observed)
            try:
                deepcopy(t.history).check(observed, t.authority, HISTORY, t.history.epochs)
            except Violation as failure:
                require(str(failure) == "projection", "wrong-corruption")
            else:
                raise Violation("orphan-accepted")
    if not extra:
        t.call("output", overrides=env, expected=6, error="INTEGRITY")
    require(contents(copy) == damaged and contents(t.root) == original and
            contents(t.witness) == journals and not t.observer.live, "corrupt-read-mutation")
    same(t.stable(), before, "source-store-changed")
    t.mark(label, head=len(t.history.prefix), healthy=True, exactDelta=True)


def corruption_checks(config):
    if config.release:
        return
    for case in ("consent-01", "observation-01"):
        for trial in TRIALS["cases"][case]["instrumented"]:
            with fresh(config, case, trial) as t:
                finish_run(t)
                corrupt(t, trial, "completed-copy")
                row = t.trace()
            if trial in ("missing-start", "changed-start"):
                with fresh(config, case, trial) as t:
                    t.admit()
                    worker = t.acquire(cuts=[t.cut("started", t.epoch+1, t.ids.attempt(0))])
                    t.hit(worker)
                    t.kill(worker)
                    t.observer.wait(lambda: not t.observer.live, until())
                    t.interruption = "started"
                    t.check(t.authority, NEGATIVE[:3], [t.admission, t.epoch, t.epoch], [0])
                    corrupt(t, trial, "unreleased-copy")
                    # Both roots belong to this cell. Preserve the two timing
                    # origins, but include both phases in its receipt schedule.
                    unreleased = t.trace()
                    row["unreleased"] = unreleased["order"]
                    row["actions"].extend(unreleased["actions"])
            yield row
