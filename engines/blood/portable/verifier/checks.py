"""Private Linux controls for the two offline executables. Keep all bytes local."""
import argparse
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "conformance/v1/driver"))
from contract import IDs, Violation, WATCHDOG, canonical, frames, packed, require, same, sha
from processes import Command
from schedules import first_worker, verdict
from trial import build, contents, fresh


def frame(raw):
    return len(raw).to_bytes(4, "big") + raw


def check(t, transcript):
    ids = t.ids
    target = dict(scope=ids.scope, invocationId=ids.inv[0], attemptId=ids.attempt(0), generation=1)
    facts = dict(leaderExitCode=0, stdoutEnded=True, reporterStopped=True, groupExited=True)
    header = dict(verificationVersion=1, operation="verify-only", target=target, exit=facts)
    files = contents(t.root), contents(t.witness)
    before = t.stable()

    def request(data, **changes):
        h = dict(header, transcriptBytes=len(data), transcriptSha256=sha(data))
        h.update(changes)
        return packed(h) + data

    def accept(data, rule):
        cmd = Command(t.observer, [t.build.verifier], t.env, data=request(data), limit=65540)
        verdict(*cmd.finish(), t.build.locks["verifier"]["sha256"], sha(data), t.history.original, rule)

    def reject(rule, raw, *args, env=t.env):
        p = subprocess.run([t.build.verifier, *args], env=env, input=raw,
                           capture_output=True, timeout=WATCHDOG)
        require((p.returncode, p.stdout, p.stderr) == (2, b"", b""), rule)

    def refused_read(env, *args):
        p = subprocess.run([t.build.reader, *args], env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=WATCHDOG)
        require((p.returncode, p.stdout, p.stderr) == (6, b"", b"INTEGRITY\n"), "reader-refusal")

    accept(transcript, "evidence-match")
    raw = request(transcript)
    reject("extra-argument", raw, "")
    refused_read(t.env, "")
    bad_pin = dict(t.env, WHARFIE_PORTABLE_DESCRIPTOR_SHA256="0"*64)
    reject("bad-pin", raw, env=bad_pin)
    refused_read(bad_pin)
    body = raw[4:-len(transcript)]
    # A legal padded header at the limit, with argv[0] naming another file.
    p = subprocess.run([t.build.reader], executable=t.build.verifier, env=t.env,
                       input=frame(body.ljust(65536)) + transcript, capture_output=True, timeout=WATCHDOG)
    verdict(p.returncode, p.stdout, p.stderr, t.build.locks["verifier"]["sha256"],
            sha(transcript), t.history.original, "evidence-match")
    reject("duplicate", frame(b'{"operat\\u0069on":"verify-only",' + body[1:]) + transcript)
    reject("header-limit", frame(body.ljust(65537)) + transcript)
    reject("trailing", raw + b"\0")
    reject("short", raw[:-1])
    for key, value in (("verificationVersion", True), ("operation", "settle"), ("unknown", 1),
                       ("transcriptBytes", len(transcript)-1), ("transcriptSha256", "0"*64)):
        reject(key, request(transcript, **{key: value}))
    other_revision = IDs(dict(t.build.descriptor, engine="rust"), ids.name).revision
    for key, value in (("appId", "other"), ("revisionId", other_revision),
                       ("runId", IDs(t.build.descriptor, "other").run), ("extra", None)):
        reject(key, request(transcript, target=dict(target, scope=dict(ids.scope, **{key: value}))))
    for key, value in (("invocationId", ids.inv[2]), ("attemptId", ids.attempt(2)),
                       ("generation", 2), ("generation", 1.5), ("generation", True), ("extra", None)):
        reject(key, request(transcript, target=dict(target, **{key: value})))

    # Hold the foreign start fixed. Recompute each envelope so the guard
    # must distinguish a genuine mismatch from damage later in the pair.
    start, last = frames(transcript)
    oversized = frame(canonical(dict(last, result="x"*65536)))
    reject("reply-limit", request(packed(start) + oversized))
    token = start["fencingToken"]
    changed = ("a" if token[0] != "a" else "b") + token[1:]
    first = packed(dict(start, fencingToken=changed))
    foreign = first + transcript[4+int.from_bytes(transcript[:4], "big"):]
    accept(foreign, "evidence-fence")
    for key, value in (("leaderExitCode", 1), ("leaderExitCode", False), ("stdoutEnded", False),
                       ("groupExited", False), ("reporterStopped", False), ("extra", None)):
        reject(key, request(foreign, exit=dict(facts, **{key: value})))
    common = {k: last[k] for k in ("protocol", "protocolVersion", "attemptId", "sequence")}
    log = dict(common, type="log", level="info", message="", fields={})
    failure = dict(common, type="failed", error=dict(name="Failure", code="error", message="", details={}))
    for rule, data in (("truncated", foreign[:-1]), ("trailing-frame", foreign + packed(last)),
                       ("bad-start", packed(dict(start, fencingToken="")) + packed(last)),
                       ("sequence", first + packed(dict(last, sequence=2))),
                       ("attempt", first + packed(dict(last, attemptId=ids.attempt(2)))),
                       ("failed", first + packed(failure)),
                       ("protocol-failed", first + packed(dict(failure, type="protocol-failed"))),
                       ("log", first + packed(log) + packed(dict(last, sequence=2)))):
        reject(rule, request(data))

    damaged = shutil.copytree(t.root, t.base / "damaged")
    with closing(sqlite3.connect(damaged / "blood.sqlite3")) as db:
        require(db.execute("UPDATE attempts SET start=NULL").rowcount == 1, "damage-fixture")
        db.commit()
    clone = dict(t.env, WHARFIE_DATA_ROOT=str(damaged))
    prior = contents(damaged)
    refused_read(clone)
    reject("missing-start", request(foreign), env=clone)
    require(contents(damaged) == prior, "repaired-copy")
    same(t.stable(), before, "verification-only")
    require((contents(t.root), contents(t.witness)) == files, "evidence-side-effect")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    for name in ("program", "handler", "reader", "verifier", "runtime-lock", "loader-lock"):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    require(all(p.is_absolute() for p in vars(args).values()), "absolute-inputs")
    args.engine, args.schema, args.release = "blood", "blood.m1.3", False
    version = subprocess.check_output(["go", "version", "-m", args.handler], text=True, timeout=WATCHDOG)
    args.go = version.splitlines()[0].split()[-1]
    with fresh(build(args), "timer-replay-01", "before") as t:
        absent = t.base / "absent"
        same(t.snapshot(dict(t.env, WHARFIE_DATA_ROOT=str(absent))), t.check(), "absent-root")
        require(not absent.exists() and not contents(t.root), "reader-created-root")
        t.admit()
        transcript, _ = first_worker(t, None, collect=True)
        check(t, transcript)
    print("Blood private evidence checks complete")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("evidence check failed:", str(exc) if isinstance(exc, Violation) else type(exc).__name__,
              file=sys.stderr)
        sys.exit(1)
