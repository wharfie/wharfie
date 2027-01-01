"""Standalone judge. stdout is an allowlisted, replayable JSONL report."""
import argparse
from contextlib import contextmanager
from copy import copy, deepcopy
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import traceback

from contract import (HERE, MANIFEST, PROFILE, TRIALS, VERIFICATION, Violation, canonical,
                      inventory, matrix, measured, require, same, validate_inputs)
from boundaries import admission_checks, race, stage_checks, usage_checks
from probes import consent_checks, corruption_checks, identity_checks, settings_checks
from roots import root_checks
from schedules import blocked, decisions, dispatch, lose, success, verify
from recovery import fire_cut, recovery_checks
from trial import build, fresh
from wire import hostile, mapper_checks, variant, wire_checks

MUTANTS = {
    "duplicate-entry": "entry-bijection",
    "reset-timer": "original-due",
    "reset-dispatch": "original-dispatch",
    "session-drift": "authority-session",
    "forged-replay": "creation-replay",
    "same-wrong-answer": "fingerprint-b",
    "leaked-fence": "redaction",
    "swapped-history": "history-order",
    "projection-drift": "projection",
    "accept-all": "evidence-foreign",
    "reject-all": "evidence-match",
    "attempt-id-only": "evidence-fence",
    "mixed-admission": "admission-winner",
    "wrong-cut": "cut-key",
    "short-capture": "short-frame",
}


def emit(**row):
    print(canonical(row).decode(), flush=True)


def exercise(row):
    emit(result="exercise", **row)


class Inventory:
    """One build, one seed. Never interpret a subset as qualification."""

    def __init__(self, expected):
        items = list(expected)
        self.pending = set(items)
        require(items and len(items) == len(self.pending), "invalid-inventory")
        self.count = 0

    def accept(self, row):
        key = (row["case"], row["trial"])
        require(key in self.pending and type(row["seed"]) is int and row["seed"] == 1, "extra-cell")
        schedule = ["trial:"+row["trial"], *row.get("actions", [])]
        require(len(schedule) <= 32 and
                all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", token) for token in schedule),
                "schedule-bound")
        self.pending.remove(key)
        self.count += 1
        emit(result="pass", schedule=schedule, **row)

    def finish(self):
        if self.pending:
            emit(result="incomplete", missing=sorted(self.pending))
            raise Violation("missing-cells")
        return self.count


class EngineInventory(Inventory):
    """Bind each required cell to its prescribed primary stage before emission."""

    def __init__(self, config):
        super().__init__(matrix(config.release, config.promotion))
        self.handlers = {"ordinary": config.locks["handler"]["sha256"]}
        self.partitions = set()
        self.promotion = config.promotion

    def accept(self, row):
        case, trial = row["case"], row["trial"]
        variants = TRIALS["qualification"]["stagedVariant"]
        variant = variants.get(case+"/"+trial, variants.get(case, variants["default"]))
        if variant == "trial":
            variant = trial
        delay = MANIFEST["promotionDelayMs" if case == "timer-replay-60" else "delayMs"]
        same([row["stagedVariant"], row["delayMs"]], [variant, delay], "staged-variant")
        digest = row["witnessSha256"]
        if variant not in self.handlers:
            require(digest not in self.handlers.values(), "shared-handler")
            self.handlers[variant] = digest
        require(self.handlers[variant] == digest, "changed-handler")
        self.partitions.add((variant, digest, delay))
        super().accept(row)

    def finish(self):
        count = super().finish()
        require(len(self.partitions) == 26 + int(self.promotion), "partition-count")
        return count


@contextmanager
def peer(args, fault="none", combined=False):
    """Stage a closed peer variant. No runtime switch or driver imports."""
    with tempfile.TemporaryDirectory() as d:
        src = (HERE / "peer.py").read_text()
        script = src.replace('FAULT = "none"', f'FAULT = "{fault}"').replace(
            "COMBINE = False", f"COMBINE = {combined}")
        for name in ("engine", "reader", "verifier", "probe"):
            path = Path(d) / name
            path.write_text(script)
            path.chmod(0o500)
        options = argparse.Namespace(**vars(args))
        options.engine = "rust" if not combined else "blood"  # synthetic descriptor variants
        options.schema = "peer-1"
        options.program = Path(d) / "engine"
        options.reader, options.verifier = Path(d) / "reader", Path(d) / "verifier"
        options.runtime_lock, options.loader_lock = options.program, HERE / "peer.py"
        options.release = False
        options.probe, options.root_inputs = Path(d) / "probe", None
        yield build(options)


def paired(config, record=exercise, timeline=None):
    with fresh(config, "timer-replay-01", "before") as good:
        evidence = success(good, collect=not config.release)
        record(good.trace())
        if timeline:
            timeline(good)
        path = None if config.release else good.path
        with fresh(config, "timer-replay-01", "after", path=path) as other:
            success(other)
            record(other.trace())
            if timeline:
                timeline(other)
            with fresh(config, "lost-start-01", "after-entry", name=MANIFEST["negative"]["name"]) as lost:
                lose(lost)
                blocked(lost)
                same(lost.actions, MANIFEST["negative"]["actions"], "negative-order")
                record(lost.trace())
                if not config.release:
                    split = len(lost.actions)
                    verify(good, lost, other, evidence)
                    blocked(lost)
                    evidence = None
                    lost.mark("discard-capture")
                    same(lost.actions[split:], VERIFICATION["actions"], "proof-order")
                    for trial in TRIALS["cases"]["evidence-pair-01"]["instrumented"]:
                        record(dict(case="evidence-pair-01", trial=trial, seed=1,
                                    assertion=VERIFICATION[trial]["assertion"],
                                    **good.subject(),
                                    verifierSha256=config.locks["verifier"]["sha256"],
                                    actions=lost.actions[split:],
                                    order=lost.actions[split:]))


def one(config, trial, record=exercise, case="timer-replay-01"):
    with fresh(config, case, trial) as t:
        success(t, collect=case == "timer-replay-01" and trial == "before" and not config.release)
        record(t.trace())


def identify(config, subject):
    emit(subject=subject, payloads=config.locks, descriptorSha256=config.descriptor_hash,
         sourceLocks=config.descriptor["inputs"], seed=1,
         buildMode="release" if config.release else "instrumented")


def run_engine(config):
    cells = EngineInventory(config)
    if config.release:
        program = config.program.read_bytes()
        for marker in (b"WHARFIE_TEST_CONTROL_FD", b"capture-before-cleanup", b"verify-only",
                       b"takeover-observed", b"takeover-acquired", b"reporter-ready", b"stale-rejected",
                       b"stale-epoch", b"stale-session"):
            require(marker not in program, "release-control")
    paired(config, cells.accept)
    if not config.release:
        for trial in MANIFEST["trials"][2:]:
            one(config, trial, cells.accept)
    for checks in (stage_checks, usage_checks, mapper_checks, admission_checks, root_checks, settings_checks,
                   consent_checks, wire_checks, recovery_checks, identity_checks, corruption_checks):
        if checks in (identity_checks, corruption_checks) and not config.probe:
            continue
        for row in checks(config):
            cells.accept(row)
    if config.promotion:
        long = copy(config)
        long.long_delay = True
        build(long)
        identify(long, config.engine)
        for trial in MANIFEST["trials"][:2 if config.release else None]:
            one(long, trial, cells.accept, "timer-replay-60")
    return cells.finish()


def dispatch_controls(t, cells):
    """Re-time an accepted full peer run, preserving every causal link."""
    name = "dispatch-" + t.trial
    recipe = MANIFEST["dispatch"]["controls"]
    invoke, ack, fire, start, execute = recipe[name]
    delay = MANIFEST["delayMs"]
    original = t.stable()
    s = t.history.timer["scheduledAtUnixMs"]
    for reset in [False, True]:
        snapshot = deepcopy(original)
        run = snapshot["runs"][0]
        shift = ack+delay-fire if reset else 0
        at = s + fire + shift
        run["timer"]["firedAtUnixMs"] = at
        run["outputs"][1]["value"]["firedAt"] = at
        run["events"][4]["body"]["value"]["firedAt"] = at
        times = [at, at, s+start+shift, s+execute+shift+1]
        for event, observed in zip(run["events"][4:], times, strict=True):
            event["observedAtUnixMs"] = observed
        history = deepcopy(t.history)
        # Re-time a synthetic trace, not another read of the original
        # terminal store. Keep the binding through the unchanged WAITING.
        history.anchor = None
        history.prefix = history.prefix[:4]
        history.check(snapshot, t.authority, MANIFEST["history"], history.epochs)
        history.physical(t.observer, [0, 2])
        output = deepcopy(t.history.output())
        output["outputs"][1]["value"]["firedAt"] = at
        same(history.output(), output, "dispatch-output")
        require(run["timer"]["dueAtUnixMs"] == s+delay, "original-due")
        offsets = [invoke, ack, fire+shift, start+shift, execute+shift]
        samples = [[fire+shift, delay, None, 5]]
        if not reset and ack < delay:
            samples.insert(0, [ack, delay, delay, None])
        require(ack <= fire+shift <= start+shift <= execute+shift, "dispatch-order")
        try:
            dispatch(t.trial, delay, delay, delay, invoke, ack, execute+shift)
        except Violation as fault:
            if not reset or str(fault) != "original-dispatch":
                raise
            emit(result="exercise", timing=name, offsets=offsets, samples=samples,
                 assertion="original-dispatch")
        else:
            require(not reset, "reset-escaped")
            decisions(t.trial, samples, delay)
            cells.accept(dict(case="valid-orderings", trial=name, seed=1,
                              descriptorSha256=t.build.descriptor_hash, offsets=offsets, samples=samples))


def controls(args):
    require(set(PROFILE["judgeControls"]) == set(TRIALS["controls"]), "control-inventory")
    cells = Inventory((case, trial) for case, trials in TRIALS["controls"].items() for trial in trials)
    with peer(args) as valid:
        identify(valid, "role-peer")
        for index, name in enumerate(("admission-p", "admission-q")):
            with fresh(valid, "admission-01", "conflict-race") as t:
                race(t, True, peer_first=index)
                cells.accept(dict(t.trace(), case="valid-orderings", trial=name))
        for checks in (wire_checks, stage_checks, usage_checks, mapper_checks,
                       admission_checks, settings_checks, consent_checks):
            for row in checks(valid):
                exercise(row)
    for combined in [False, True]:
        with peer(args, combined=combined) as valid:
            identify(valid, "combined-peer" if combined else "separate-peer")

            def ordering(row):
                exercise(row)
                if row["case"] == "timer-replay-01" and row["trial"] in ("before", "after"):
                    transactions = row["transactions"]
                    require(len(set(transactions[4:7])) == (1 if combined else 3), "peer-ordering")
                    name = row["trial"] + ("-combined" if combined else "-separate")
                    cells.accept(dict(row, case="valid-orderings", trial=name))

            if not combined:
                paired(valid, ordering, lambda t: dispatch_controls(t, cells))
                cells.accept(dict(case="valid-orderings", trial="verifier", seed=1,
                                  descriptorSha256=valid.descriptor_hash, order=VERIFICATION["actions"]))
            else:
                for trial in ("before", "after"):
                    one(valid, trial, ordering)
            for trial in MANIFEST["trials"][2:]:
                one(valid, trial)
            if combined:
                for case, live, trial in [("stale-owner-01", True, "fire-first"),
                                          ("timer-consumed-01", False, "after-fire")]:
                    with fresh(valid, case, trial) as t:
                        fire_cut(t, after=True, live=live)
                        exercise(t.trace())
    for fault, expected in MUTANTS.items():
        variants = []
        variants_to_run = [(fault, False, "before")]
        if fault == "same-wrong-answer":
            variants_to_run.append((fault, True, "before"))
        if fault == "reset-dispatch":
            variants_to_run.append((fault, False, "after"))
        if fault == "mixed-admission":
            variants_to_run = [(fault, False, "conflict-race")]
        if fault == "projection-drift":
            variants_to_run.extend([("disposition-drift", False, "protocol-failed"),
                                    ("admission-drift", False, "before")])
        for change, combined, trial in variants_to_run:
            with peer(args, change, combined) as mutant, tempfile.TemporaryDirectory() as directory:
                if change == "disposition-drift":
                    mutant = variant(mutant, Path(directory), trial)
                identify(mutant, change)
                try:
                    if change == "disposition-drift":
                        with fresh(mutant, "wire-01", trial) as t:
                            hostile(t)
                    elif change == "mixed-admission":
                        with fresh(mutant, "admission-01", trial) as t:
                            race(t, True, peer_first=0)
                    elif expected.startswith("evidence-"):
                        paired(mutant)
                    else:
                        one(mutant, trial)
                except Violation as failure:
                    if str(failure) != expected:
                        raise
                    variants.append(dict(change=change, combined=combined, trial=trial,
                                         descriptorSha256=mutant.descriptor_hash))
                    emit(control=fault, assertion=expected, result="caught", combined=combined,
                         timing=trial, change=change, matrix=fault in TRIALS["controls"],
                         replay=failure.replay)
                else:
                    raise Violation("mutant-escaped")
        if fault in TRIALS["controls"]:
            cells.accept(dict(case=fault, trial=expected, seed=1, variants=variants, assertion=expected))
    # Additional driver exercises are not candidate engine results or extra
    # cells of the versioned controls matrix.
    with peer(args) as valid:
        for row in recovery_checks(valid):
            exercise(row)
    require(cells.count == TRIALS["counts"]["controls"], "control-count")
    return cells.finish()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    synthetic = sub.add_parser("controls")
    engine = sub.add_parser("engine")
    for command in (engine, synthetic):
        command.add_argument("--handler", required=True, type=Path)
    engine.add_argument("--promotion", action="store_true")
    engine.add_argument("--engine", choices=("rust", "blood"), required=True)
    engine.add_argument("--schema", required=True)
    engine.add_argument("--release", action="store_true")
    engine.add_argument("--probe", type=Path)
    engine.add_argument("--root-inputs", type=Path)
    for option in ("program", "reader", "verifier", "runtime-lock", "loader-lock"):
        engine.add_argument("--" + option, type=Path, required=option != "verifier")
    args = parser.parse_args()
    require(platform.system() == "Linux" and platform.machine() == "x86_64"
            and os.confstr("CS_GNU_LIBC_VERSION").startswith("glibc "), "target")
    require(args.handler.is_absolute(), "absolute-handler")
    version = subprocess.check_output(["go", "version", "-m", args.handler],
                                      timeout=10, text=True).splitlines()[0]
    args.go = version.split()[-1]
    require(re.fullmatch(r"go[0-9.]+", args.go), "witness-toolchain")
    info = inventory()
    require(info["commit"] == os.getenv("CANDIDATE_SHA", info["commit"]), "candidate")
    validate_inputs()
    emit(**info, target=PROFILE["target"], profile=MANIFEST["profile"], command=args.command,
         delayMs=MANIFEST["delayMs"], promotion=getattr(args, "promotion", False),
         platform=os.confstr("CS_GNU_LIBC_VERSION"), python=platform.python_version(),
         go=args.go, witnessSha256=measured(args.handler)["sha256"])
    if args.command == "controls":
        count = controls(args)
    else:
        require(args.release == (args.verifier is None), "verifier-mode")
        require(args.release == (args.probe is None), "release-probe" if args.release else "missing-probe")
        require(args.schema and all(p is None or p.is_absolute() for p in
                (args.program, args.reader, args.verifier, args.runtime_lock, args.loader_lock,
                 args.probe, args.root_inputs)), "inputs")
        cfg = build(args)
        identify(cfg, args.engine)
        count = run_engine(cfg)
    emit(result="complete", command=args.command, cells=count, **info)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # No repr, argv, offending value, transcript, assertion operands or child streams.
        emit(result="failed", assertion=str(exc) if isinstance(exc, Violation) else "harness",
             replay=getattr(exc, "replay", None), error=type(exc).__name__,
             location=[f"{Path(f.filename).name}:{f.lineno}"
                     for f in traceback.extract_tb(exc.__traceback__) if Path(f.filename).parent == HERE])
        sys.exit(1)
