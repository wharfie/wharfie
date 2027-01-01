"""Self-test evidence only. A matching assertion name alone proves nothing."""

from copy import deepcopy
import json
import signal
import stat

from scenarios import M1, REFUSAL, log, record, result
from wire import FRAME, STDOUT, bodies, canonical, decode, frame, require, same


# Real process per cell: paired case, required rejection, observed wait status.
KILLED = -signal.SIGKILL
MUTANTS = {
    "capability": ("local", "capabilities", 0),
    "plan": ("m1", "declaration", 0),
    "ignore-plan": ("plan-varied", "declaration", 0),
    "forward": ("plan-forward", "compiler-refusal", 0),
    "timeout": ("local-timeout", "compiler-refusal", 0),
    "drop-workloads": ("workload-activity", "compiler-refusal", 0),
    "panic-compiler": ("reject-unknown", "compiler-refusal", 2),
    "early-init": ("mapper", "early-init", 0),
    "no-init": ("echo", "initializer", 0),
    "argv": ("cli", "cli-stdio", 7),
    "cli-exit": ("cli", "cli-exit", 0),
    "mapper-write": ("mapper", "preflight-write", 0),
    "mapper-chmod": ("mapper", "mapper-metadata", 0),
    "mapper-utf8": ("mapper", "mapper-refusal", 0),
    "stat": ("mapper", "mapper-exit", 2),
    "double-map": ("mapper", "mapper-count", 0),
    "double-entry": ("echo", "entry-count", 0),
    "empty-log": ("linear", "signal-log", 0),
    "lossy": ("failure", "failure", 0),
    "foreign": ("echo", "attempt", 0),
    "gap": ("echo", "sequence", 0),
    "effect": ("echo", "frame-type", 0),
    "extra": ("echo", "result-shape", 0),
    "leak": ("echo", "fence-leak", 0),
    "missing": ("split-file", "missing-terminal", 0),
    "rewrite": ("cancel-file", "file-rewritten", 0),
    "noise": ("split-pipe", "frame-length", 0),
    "short-body": ("large-pipe", "short-body", 0),
    "two-terminals": ("echo", "after-terminal", 0),
    "trailing": ("echo", "short-header", 0),
    "nonzero": ("echo", "activity-exit", 9),
    "wrong-exit": ("echo", "activity-exit", 1),
    "crash": ("echo", "process-death", KILLED),
    "orphan": ("echo", "group-exit", 0),
    "precision": ("echo", "number-precision", 0),
    "duplicate-key": ("echo", "duplicate-key", 0),
    "duplicates": ("invalid-duplicate", "entry-on-invalid", 0),
    "utf8": ("invalid-utf8", "entry-on-invalid", 0),
    "round": ("invalid-rounded", "entry-on-invalid", 0),
    "envelope": ("duplicate-envelope", "entry-on-invalid", 0),
    "trailing-value": ("two-values", "entry-on-invalid", 0),
    "cancel-first": ("cancel-first", "invalid-start", 0),
    "panic-exit": ("invalid-underflow", "invalid-start", 2),
    "order": ("order", "canonical-value", 0),
    "escape": ("escapes", "canonical-value", 0),
    "output-over": ("output-1048576", "frame-length", 0),
    "log-over": ("logs-8388608", "log-bytes", 0),
    "too-many-logs": ("count-256", "log-count", 0),
    "too-many-frames": ("count-256", "stdout-count", 0),
    "pad-over": ("padding", "stdout-bytes", 0),
    "early-deadline": ("deadline-long", "early-deadline", 0),
    "relative": ("deadline-long", "early-deadline", 0),
    "early-entry": ("cancel-coalesced", "entry-on-invalid", 0),
    "expiry-wins": ("cancel-prior", "cancel-outcome", 0),
    "crossed": ("cancel-split", "cancel-outcome", 0),
    "pressure-crossed": ("cancel-pressure", "cancel-outcome", 0),
    "bad-error": ("cancel-file", "error-shape", 0),
    "wrong-control": ("cancel-second-start", "bad-interruption", 0),
    "control-refusal": ("cancel-extra", "activity-exit", REFUSAL),
    "absent-refusal": ("absent", "activity-exit", REFUSAL),
    "repeat-write": ("write-normal", "write-count", 0),
    "double-cut": ("write-after", "entry-count", KILLED),
    "truncate": ("write-before", "marker-prefix", KILLED),
    "fifo": ("echo", "marker-identity", 0),
    "escape-cut": ("write-after", "escaped-helper", KILLED),
}


def verify(candidate, fault, code):
    job = candidate.last
    require(job is not None and job.proc.returncode == code, "control-status")
    require(bool(job.survivors) == (fault == "orphan")
            and bool(job.escaped) == (fault == "escape-cut")
            and job.rewritten == (fault == "rewrite"), "control-supervision")
    raw = bytes(job.data)
    if fault in ("argv", "cli-exit"):
        out, err = job.expected
        if fault == "argv":
            out = b'["ctl","--"]\nping\n'
        require((raw, job.stderr) == (out, err), "control-cli")
    elif fault in ("stat", "panic-compiler"):
        require(not raw, "control-refusal")
    elif fault == "mapper-utf8":
        same(bodies(raw), [{"processVersion": 1, "input": {"path": "/invalid-�("}}],
             "control-argv")
    elif job.request is not None:
        markers(candidate, job, fault)
        activity(job, fault, raw)
    elif "contract" in job.expected:
        expected = deepcopy(job.expected)
        contract = expected["contract"]
        if fault == "capability":
            contract["capabilities"].pop()
        elif fault == "plan":
            contract["workflows"]["check"]["steps"][1]["delayMs"] = 2001
        elif fault in ("drop-workloads", "ignore-plan"):
            expected = M1
        same(decode(raw), expected, "control-declaration")
    else:
        same(bodies(raw), [job.expected] * (2 if fault == "double-map" else 1), "control-map")


BAD_INPUT = {"duplicates": {"2": 2}, "round": 0.1, "utf8": "�(",
             "envelope": "𐀀", "trailing-value": "𐀀"}


def markers(candidate, job, fault):
    entry = {key: job.request[key] for key in ("activityId", "attemptId")}
    if fault == "fifo":
        require(stat.S_ISFIFO((candidate.witness.path / "entries").lstat().st_mode), "control-fifo")
        return
    if fault == "truncate":
        data = job.barrier["entries"][0]
        require(candidate.witness.prefix["entries"][0] and data.endswith(b"\n"), "control-prefix")
        same(decode(data), entry, "control-prefix")
        return
    entered = job.entered or fault in BAD_INPUT or fault == "early-entry"
    entries = [entry] if entered else []
    if fault in ("double-entry", "double-cut"):
        entries *= 2
    helpers = []
    if fault in ("double-cut", "escape-cut"):
        helpers = job.markers["helper"]
        require(len(helpers) == 1 and job.reaped[helpers[0]["pid"]] == KILLED, "control-helper")
    if fault in ("orphan", "escape-cut"):
        rescued = job.escaped or job.survivors
        require(len(rescued) == 1 and job.reaped[next(iter(rescued))] == KILLED, "control-rescue")
    receipts = []
    if entry["activityId"] == "write":
        receipts = [{"attemptId": entry["attemptId"], "value": "post"}]
        if fault == "repeat-write":
            receipts *= 2
    same(job.markers, {"init": [] if fault == "no-init" else [{"pid": job.pid}],
                       "entries": entries, "destination": receipts, "helper": helpers},
         "control-markers")


def activity(job, fault, raw):
    # Independently predict exactly the faulty observations. In particular
    # exit 9 must follow an intact echo, never an empty or partial response.
    request = job.request
    expected = deepcopy(job.expected or [])
    if fault in BAD_INPUT:
        expected = [result(request, BAD_INPUT[fault])]
    elif fault == "missing":
        expected = []
    elif fault == "empty-log":
        expected[0]["fields"] = {}
    elif fault == "lossy":
        expected[0]["error"]["details"] = {}
    elif fault == "foreign":
        expected[0]["attemptId"] = "wla_" + "A" * 43
    elif fault == "gap":
        expected[0]["sequence"] = 2
    elif fault == "effect":
        expected[0]["type"] = "effect-request"
    elif fault == "extra":
        expected[0]["other"] = 1
    elif fault == "leak":
        expected[0]["result"] = request["fencingToken"]
    elif fault == "two-terminals":
        expected *= 2
    elif fault == "order":
        obj = decode(expected[0]["result"].encode())
        pairs = [canonical(key) + b":" + canonical(obj[key]) for key in sorted(obj)]
        expected[0]["result"] = (b"{" + b",".join(pairs) + b"}").decode()
    elif fault == "escape":
        expected[0]["result"] = json.dumps(json.loads(expected[0]["result"]))
    elif fault == "output-over":
        expected[0]["result"] += "x"
    elif fault == "log-over":
        expected[8]["message"] += "x"
    elif fault in ("too-many-frames", "too-many-logs"):
        expected[-1] = log(request, 257, "")
        if fault == "too-many-frames":
            expected.append(result(request, "", 258))
    elif fault in ("early-deadline", "relative", "expiry-wins"):
        expected.append(record(request, 1, "deadline-exceeded", error={
            "code": "elapsed", "name": "Timeout", "message": "too late", "details": {},
        }))
    elif fault in ("early-entry", "rewrite", "cancel-first", "bad-error"):
        if fault == "early-entry":
            expected = [log(request, 1, "ready"), log(request, 2, "cleanup")]
        stopped = {"code": "cancelled", "name": "Cancel", "message": "shutdown", "details": {}}
        expected.append(record(request, len(expected) + 1, "cancelled",
                               error={} if fault == "bad-error" else stopped))
    elif fault in ("crossed", "pressure-crossed"):
        expected.append(result(request, None, 3))
    elif fault == "wrong-control":
        expected.append(record(request, 2, "failed", error={
            "code": "invalid-frame", "name": "Protocol", "message": "invalid", "details": {},
        }))
    verify_bytes(raw, expected, fault)


def verify_bytes(raw, expected, fault):
    # Reverse the single physical defect, then compare every record (even
    # after a bad one). Do not use the judge's aggregate limits on this pass.
    if fault == "noise":
        require(raw.startswith(b"oops"), "control-noise")
        raw = raw[4:]
    elif fault == "trailing":
        require(raw.endswith(b"!"), "control-trailer")
        raw = raw[:-1]
    elif fault == "short-body":
        raw += b"}"
    elif fault in ("precision", "duplicate-key"):
        bad, good = ((b"0.10000000000000001", b"0.1") if fault == "precision"
                     else (b'{"sequence":1,', b"{"))
        require(raw.count(bad) == 1 and int.from_bytes(raw[:4], "big") == len(raw) - 4,
                "control-spelling")
        raw = frame(raw[4:].replace(bad, good))
    if fault.startswith("pad-"):
        delta = {"pad-minus": -1, "pad-exact": 0, "pad-over": 1}[fault]
        require(len(raw) - 4 * len(expected) == STDOUT + delta, "control-padding")
    offset = 0
    for message in expected:
        size = int.from_bytes(raw[offset:offset + 4], "big")
        offset += 4
        body = raw[offset:offset + size]
        require(len(body) == size and (size == FRAME + 1 if fault == "output-over"
                                       else size <= FRAME), "control-size")
        same(decode(body, FRAME + 1), message, "control-record")
        offset += size
    require(offset == len(raw), "control-end")
