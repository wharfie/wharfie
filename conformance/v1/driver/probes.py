"""Role isolation, settings, disclosure and deliberately corrupt private copies."""
from copy import deepcopy
import shutil

from contract import (IDs, MIB, TRIALS, VECTORS, Violation, decoded,
                      frames, identity, packed, read, require, same, sha)
from processes import Command, SETTING, until
from schedules import completion, first_worker, waiting
from trial import HISTORY, NEGATIVE, contents, fresh, sync_dir


def finish_run(t, settings=None):
    """Complete the same A/B plan, optionally refusing a specific acquisition."""
    t.admit()
    takeover = settings and settings.startswith("takeover")
    if takeover:
        first_worker(t, None, False)
        t.write("B")
    if settings:
        value = None if settings.endswith("missing") else "witness"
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
        t.write("B")
    result = t.progress("COMPLETED", until() + t.ids.delay / 1000)
    completion(t, old)
    same(result, t.history.inspect(t.authority), "completed")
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
    flag = "--confirm-sensitive-output"
    variants = {"omit": [], "double": [flag, flag], "value": [flag+"=true"],
                "abbreviate": ["--confirm-sensitive"], "after-separator": ["--", flag]}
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
                variant = variants[trial.split("-", 1)[1]]
                argv = ["wharfie", "output", "--name", t.ids.name, *variant, "--json"]
                before = contents(t.root)
                # A resolver that tries the stage before consent would fail.
                t.call("output", argv=argv, expected=2, error="CONSENT",
                       overrides={"WHARFIE_PORTABLE_DESCRIPTOR": str(t.base/"missing")})
                require(contents(t.root) == before, "consent-before-read")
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
    template = read("descriptor.json")
    for trial in TRIALS["cases"]["identity-01"]["instrumented"]:
        with fresh(config, "identity-01", trial) as t:
            doc = deepcopy(template)
            if trial in ("source", "loader", "dependencies", "runtime"):
                doc["inputs"][trial] = sha(b"changed\n")
            elif trial == "engine":
                doc["engine"] = "blood" if template["engine"] == "rust" else "rust"
            elif trial == "delay":
                doc["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = 60000
            elif trial == "signing":
                doc["payloads"]["engine"].update(sha256=sha(b"signed\n"), bytes=7)
            ids = IDs(doc, "check")
            t.binding["identity"] = dict(revision=ids.revision, engine=doc["engine"])
            result, raw, err = invoke(t, "identity", data=packed(doc))
            require(result == 0 and not err, "identity-transport")
            answer, = frames(raw, 65536)
            expected = [ids.revision, ids.plan, ids.run, ids.cont[0], ids.inv[0], ids.attempt(0),
                        ids.cont[1], ids.timer, ids.cont[2], ids.inv[2], ids.attempt(2),
                        VECTORS[11]["id"], VECTORS[12]["id"]]
            same(answer, expected, "identity-vector")
            changes = {"engine", "source", "loader", "dependencies", "runtime", "delay"}
            require((answer[0] != VECTORS[0]["id"]) == (trial in changes), "revision-inputs")
            activation = dict(planId=ids.plan, runId=ids.run, stepId="wait", stepIndex=1)
            if trial == "swapped-domain":
                swapped = ids.timer.partition("_")[0] + "_" + ids.cont[1].partition("_")[2]
                require(answer[7] != swapped, "timer-domain")
            elif trial == "sibling-step":
                require(answer[7] != identity("timer", dict(activation, stepId="verify")), "timer-step")
                sibling = dict(activation, stepIndex=2, stepId="capture")
                require(answer[8] != identity("verify-continuation", sibling), "continuation-step")
            elif trial == "stale-generation":
                require(answer[5] != ids.attempt(0, 2), "generation")
            if trial in ("swapped-domain", "sibling-step", "stale-generation"):
                finish_run(t)
                corrupt(t, trial, "completed-copy")
            t.mark(trial)
            yield t.trace()


def corrupt(t, trial, label):
    before = t.stable()
    original = contents(t.root)
    copy = t.base / label
    shutil.copytree(t.root, copy)
    env = {**t.env, "WHARFIE_DATA_ROOT": str(copy)}
    clean = contents(copy)
    require(invoke(t, "mutate", trial, env=env) == (0, b"", b""), "mutation-transport")
    damaged = contents(copy)
    require(damaged != clean, "missing-mutation")
    extra = trial in ("orphan-attempt", "duplicate-receipt", "extra-work")
    if t.case in ("identity-01", "observation-01"):
        reader = Command(t.observer, [t.build.reader], env, limit=16*MIB)
        code, raw, err = reader.finish(until())
        if code == 6:
            require(not raw and (err == b"INTEGRITY\n" or extra and err == (trial+"\n").encode()),
                    "reader-refusal")
        else:
            require(extra and code == 0 and not err, "corrupt-evidence-export")
            observed = decoded(raw)
            if trial == "orphan-attempt":
                require(len(observed["runs"][0]["attempts"]) > len(before["runs"][0]["attempts"]),
                        "orphan-not-exported")
            elif trial == "extra-work":
                require(len(observed["work"]) > len(before["work"]), "work-not-exported")
            else:
                require(len(observed["runs"]) > 1, "duplicate-not-exported")
            try:
                t.stable(snapshot=observed)
            except Violation as failure:
                require(str(failure) in ("projection", "run-membership"), "wrong-corruption")
            else:
                raise Violation("orphan-accepted")
    if not extra:
        t.call("output", overrides=env, expected=6, error="INTEGRITY")
    require(contents(copy) == damaged and contents(t.root) == original, "corrupt-read-mutation")
    same(t.stable(), before, "source-store-changed")
    t.mark(label, head=len(t.history.prefix))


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
                    row["unreleased"] = t.trace()["order"]
            yield row
