"""Independent verifier controls. Keep all raw records in anonymous pipes."""
import os
from pathlib import Path
import secrets
import subprocess
import sys
import traceback

sys.path.insert(0, str(Path("conformance/v1/driver").resolve()))
from contract import (CALLER, IDs, MIB, SCHEDULES, Violation, canonical, inventory,
                      read, require, sha)


def annotate(kind, error, tb):
    # Only assertion IDs and source locations in public check annotations.
    where = " > ".join(f"{Path(f.filename).name}:{f.lineno}" for f in traceback.extract_tb(tb))
    label = str(error) if kind is Violation else kind.__name__
    print(f"::error title=Guard control::{where} {label}", flush=True)
    sys.__excepthook__(kind, error, tb)


if os.environ.get("GITHUB_ACTIONS"):
    sys.excepthook = annotate


def frame(body):
    return len(body).to_bytes(4) + body


def make_start(ids, path, index=0, generation=1):
    return dict(protocol="wharfie.activity", protocolVersion=1, type="start",
                invocationId=ids.inv[index], runId=ids.run,
                attemptId=ids.attempt(index, generation), revisionId=ids.revision,
                activityId="capture" if index == 0 else "verify", caller=CALLER,
                fencingToken=secrets.token_hex(32), input=dict(path=str(path)))


def digests(start, bodies):
    copy = start.copy()
    copy["fenceDigest"] = sha(copy.pop("fencingToken").encode())
    return (sha(canonical(copy)), sha(canonical(bodies)), sha(canonical(bodies[-1])))


def controls(program):
    print("::notice title=Guard oracle::", inventory(), flush=True)
    d = read("descriptor.json")
    d["engine"] = "blood"
    ids = IDs(d, "check")
    start = make_start(ids, "/x")
    wire = dict(protocol=start["protocol"], protocolVersion=1,
                attemptId=start["attemptId"], sequence=1)
    term = dict(wire, type="completed", result=None)
    log = dict(wire, type="log", level="info", message="", fields={})
    calls = 0

    def check(label, bodies, code=2, *, anchor=start, source=start, mask=0,
              tail=b"", stream=None, start_bytes=None):
        nonlocal calls
        raw = frame(canonical(source) if start_bytes is None else start_bytes)
        if stream is None:
            stream = b"".join(frame(canonical(body)) for body in bodies)
        p = subprocess.run([program, "replay"], capture_output=True, timeout=40,
                           input=frame(canonical(anchor))+bytes([mask])+raw+stream+tail)
        out = b""
        if not code:
            out = (" ".join(digests(source, bodies))+"\n").encode() + canonical(bodies[-1])
        require(p.returncode == code and p.stdout == out and not p.stderr,
                f"{label}: exit={p.returncode}, lengths={len(p.stdout)},{len(p.stderr)}")
        calls += 1

    check("complete", [term], 0)
    check("nested-result", [log, dict(term, sequence=2, result={"x": [True, 7, "✓"]})], 0)
    check("noncanonical-start", [term], start_bytes=canonical(start)+b" ")
    check("absent", [])
    check("truncated", [], tail=b"\0\0")
    check("trailing", [term], tail=b"\0")
    check("duplicate", [term, dict(term, sequence=2)])
    check("gap", [dict(term, sequence=2)])
    check("duplicate-key", [], stream=frame(canonical(term)[:-1]+b',"result":null}'))
    check("extra", [dict(term, extra=False)])
    check("missing", [wire])
    check("unsolicited", [dict(term, type="cancelled")])
    check("wrong-log", [dict(log, fields=[]), dict(term, sequence=2)])
    for key, value in (("caller", {}), ("deadlineUnixMs", 1), ("protocolVersion", True),
                       ("fencingToken", ""), ("fencingToken", "é"*257),
                       ("input", "x"*983040), ("runId", "wfr_"+"."*43)):
        bad = dict(start, **{key: value})
        check("start-"+key, [term], source=bad, anchor=bad)
        check("invalid-anchor-"+key, [term], anchor=bad)
    other = make_start(ids, "/x", generation=2)
    check("reply-matches-anchor-only", [dict(term, attemptId=other["attemptId"])], anchor=other)
    for mask in range(1, 5):
        check("missing-exit", [term], mask=mask)
        check("missing-exit-before-foreign", [term], anchor=other, mask=mask)
    for anchor in [dict(start, fencingToken=secrets.token_hex(32)),
                   other, dict(start, input=False)]:
        check("foreign", [term], 3, anchor=anchor)
        check("invalid-before-foreign", [term], anchor=anchor, tail=b"\0")
    error = SCHEDULES["probes"]["wire-01"]["failures"]["error"]
    for kind in ["failed", "protocol-failed"]:
        failure = dict(wire, type=kind, error=error)
        check(kind, [failure], 0)
        check("error-512", [dict(failure, error=dict(error, name="é"*256))], 0)
        check("error-513", [dict(failure, error=dict(error, name="é"*256+"x"))])
        check("error-shape", [dict(failure, error=dict(error, unknown=False))])
    logs = [dict(log, sequence=i+1) for i in range(257)]
    check("count-limit", logs[:256]+[dict(term, sequence=257)], 0)
    check("count-overflow", logs+[dict(term, sequence=258)])
    large = [dict(row, message="x"*(MIB-len(canonical(row)))) for row in logs[:8]]
    check("over-4MiB", large[:5]+[dict(term, sequence=6)], 0)
    tail = dict(term, sequence=9)
    check("8MiB", large+[tail], 0)
    check("log-overflow", large+[logs[8], dict(term, sequence=10)])
    padded = b"".join(frame(canonical(row).ljust(MIB)) for row in logs[:8]+[tail])
    check("9MiB", logs[:8]+[tail], 0, stream=padded)
    exhausted = padded[:8*(MIB+4)] + frame(canonical(logs[8]).ljust(MIB))
    check("raw-no-terminal-space", [], stream=exhausted)
    check("raw-overflow", [], stream=exhausted+frame(canonical(dict(term, sequence=10))))
    for sequence in (10, 100, 257):
        rows = logs[:sequence-1]
        smallest = dict(term, sequence=sequence, result=0)
        prefix = padded[:8*(MIB+4)] + b"".join(frame(canonical(row)) for row in rows[8:-1])
        available = 9*MIB - (len(prefix)-4*(sequence-2)) - len(canonical(smallest))
        body = canonical(rows[-1]).ljust(available)
        check(f"minimum-{sequence}", rows+[smallest], 0,
              stream=prefix+frame(body)+frame(canonical(smallest)))
        check(f"one-short-{sequence}", [], stream=prefix+frame(body+b" ")+frame(canonical(smallest)))
    print(f"private readback: {calls} checks; full 8 MiB canonical log and 9 MiB raw boundaries", flush=True)


if __name__ == "__main__":
    controls(Path(sys.argv[1]))
