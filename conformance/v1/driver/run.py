"""Standalone judge. stdout is an allowlisted, replayable JSONL report."""
import argparse
from contextlib import contextmanager
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import traceback

from contract import (HERE, MANIFEST, PROFILE, VERIFICATION, Violation, canonical,
                      inventory, measured, require, same, validate_inputs)
from boundaries import admission_checks, stage_checks
from schedules import blocked, lose, success, verify
from recovery import recovery_checks
from trial import build, fresh

MUTANTS = {
    "duplicate-entry": "entry-bijection",
    "reset-timer": "original-due",
    "forged-replay": "creation-replay",
    "same-wrong-answer": "fingerprint-b",
    "leaked-fence": "redaction",
    "swapped-history": "history-order",
    "projection-drift": "projection",
    "accept-all": "evidence-foreign",
    "reject-all": "evidence-match",
    "attempt-id-only": "evidence-fence",
    "wrong-cut": "cut-key",
    "short-capture": "short-frame",
}


def emit(**row):
    print(canonical(row).decode(), flush=True)


@contextmanager
def peer(args, fault="none", combined=False):
    """Stage a closed peer variant. No runtime switch or driver imports."""
    with tempfile.TemporaryDirectory() as d:
        src = (HERE / "peer.py").read_text()
        script = src.replace('FAULT = "none"', f'FAULT = "{fault}"').replace(
            "COMBINE = False", f"COMBINE = {combined}")
        for name in ("engine", "reader", "verifier"):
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
        yield build(options)


def paired(config):
    with fresh(config, "timer-replay-01", "before") as good:
        evidence = success(good, collect=not config.release)
        emit(result="pass", **good.trace())
        path = None if config.release else good.path
        with fresh(config, "timer-replay-01", "after", path=path) as other:
            success(other)
            emit(result="pass", **other.trace())
            with fresh(config, "lost-start-01", "after-entry", name=MANIFEST["negative"]["name"]) as lost:
                lose(lost)
                blocked(lost)
                same(lost.actions, MANIFEST["negative"]["actions"], "negative-order")
                emit(result="pass", **lost.trace())
                if not config.release:
                    split = len(lost.actions)
                    verify(good, lost, other, evidence)
                    blocked(lost)
                    evidence = None
                    lost.mark("discard-capture")
                    same(lost.actions[split:], VERIFICATION["actions"], "proof-order")
                    emit(result="pass", case="evidence-pair-01",
                         controls=["evidence-match", "evidence-foreign", "evidence-fence"],
                         order=lost.actions[split:])


def one(config, trial):
    with fresh(config, "timer-replay-01", trial) as t:
        success(t, collect=trial == "before" and not config.release)
        emit(result="pass", **t.trace())


def identify(config, subject):
    emit(subject=subject, payloads=config.locks, descriptorSha256=config.descriptor_hash,
         buildMode="release" if config.release else "instrumented")


def probes(config):
    for checks in (stage_checks, admission_checks, recovery_checks):
        for row in checks(config):
            emit(result="pass", **row)


def controls(args):
    require(set(PROFILE["judgeControls"]) <= set(MUTANTS) | {"valid-orderings"}, "control-inventory")
    for combined in [False, True]:
        with peer(args, combined=combined) as valid:
            identify(valid, "combined-peer" if combined else "separate-peer")
            if not combined:
                probes(valid)
                paired(valid)
            else:
                one(valid, "before")
            for trial in MANIFEST["trials"][1 if combined else 2:]:
                one(valid, trial)
    emit(control="valid-orderings", result="pass")
    for fault, expected in MUTANTS.items():
        for combined in ([False, True] if fault == "same-wrong-answer" else [False]):
            with peer(args, fault, combined) as mutant:
                identify(mutant, fault)
                try:
                    if expected.startswith("evidence-"):
                        paired(mutant)
                    else:
                        one(mutant, "before")
                except Violation as failure:
                    if str(failure) != expected:
                        raise
                    emit(control=fault, assertion=expected, result="caught", combined=combined)
                else:
                    raise Violation("mutant-escaped")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    synthetic = sub.add_parser("controls")
    engine = sub.add_parser("engine")
    for command in (engine, synthetic):
        command.add_argument("--handler", required=True, type=Path)
        command.add_argument("--promotion", action="store_true")
    engine.add_argument("--engine", choices=("rust", "blood"), required=True)
    engine.add_argument("--schema", required=True)
    engine.add_argument("--release", action="store_true")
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
         delayMs=MANIFEST["promotionDelayMs" if args.promotion else "delayMs"],
         platform=os.confstr("CS_GNU_LIBC_VERSION"), python=platform.python_version(),
         go=args.go, witnessSha256=measured(args.handler)["sha256"])
    if args.command == "controls":
        controls(args)
    else:
        require(args.release == (args.verifier is None), "verifier-mode")
        require(args.schema and all(p is None or p.is_absolute() for p in
                (args.program, args.reader, args.verifier, args.runtime_lock, args.loader_lock)), "inputs")
        cfg = build(args)
        identify(cfg, args.engine)
        probes(cfg)
        paired(cfg)
        for trial in MANIFEST["trials"][2:]:
            if not cfg.release:
                one(cfg, trial)
    emit(result="complete", command=args.command, **info)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # No repr, argv, offending value, transcript, assertion operands or child streams.
        emit(result="failed", assertion=str(exc) if isinstance(exc, Violation) else "harness",
             error=type(exc).__name__, location=[f"{Path(f.filename).name}:{f.lineno}"
                     for f in traceback.extract_tb(exc.__traceback__) if Path(f.filename).parent == HERE])
        sys.exit(1)
