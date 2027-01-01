"""Self-test evidence only. A matching assertion name alone proves nothing."""

from copy import deepcopy
import json
import os
import signal
import stat

from process import MAX_JOURNAL, SETTING
from scenarios import M1, REFUSAL, log, record, result
from wire import FRAME, STDOUT, bodies, canonical, decode, frame, require, same


# Real process per cell: paired case, required rejection, observed wait status.
KILLED = -signal.SIGKILL
MUTANTS = {
    "capability": ("local", "capabilities", 0),
    "plan": ("m1", "declaration", 0),
    "ignore-plan": ("plan-varied", "declaration", 0),
    "roles-order": ("same-roles", "compiler-exit", REFUSAL),
    "activities-type": ("same-activities", "compiler-exit", REFUSAL),
    "roles-change": ("reject-roles", "compiler-refusal", 0),
    "activities-order": ("reject-activities", "compiler-refusal", 0),
    "profile-signal": ("plan-signal", "compiler-refusal", 0),
    "profile-timeout": ("plan-timeout", "compiler-refusal", 0),
    "literal-over": ("literal-depth-65", "compiler-refusal", 0),
    "forward": ("plan-forward", "compiler-refusal", 0),
    "timeout": ("local-timeout", "compiler-refusal", 0),
    "workflow-cap": ("workflow-64", "compiler-exit", REFUSAL),
    "activity-sibling": ("plan-unknown-activity", "compiler-refusal", 0),
    "declaration-round": ("delayMs-rounded", "compiler-refusal", 0),
    "delay-fraction": ("delayMs-fraction", "compiler-refusal", 0),
    "drop-workloads": ("workload-activity", "compiler-refusal", 0),
    "panic-compiler": ("reject-unknown", "compiler-refusal", 2),
    "early-init": ("mapper", "early-init", 0),
    "no-init": ("echo", "initializer", 0),
    "argv": ("cli", "cli-stdio", 7),
    "cli-exit": ("cli", "cli-exit", 0),
    "mapper-write": ("mapper", "preflight-write", 0),
    "mapper-chmod": ("mapper", "mapper-mode", 0),
    "mapper-read": ("mapper", "mapper-read", 0),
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
    "start-truncated": ("short-valid-start", "entry-on-invalid", 0),
    "zero-deadline": ("bad-deadline-zero", "entry-on-invalid", 0),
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
    "relative": ("deadline-short", "late-deadline", 0),
    "late-entry": ("deadline-short", "late-entry", 0),
    "expired-success": ("deadline-return", "deadline-outcome", 0),
    "future-expired": ("deadline-future", "future-outcome", 0),
    "untimed-success": ("cancel-untimed", "cancel-outcome", 0),
    "eof-cancel": ("echo-eof", "reply", 0),
    "eof-protocol": ("echo-eof", "entry-count", 0),
    "early-entry": ("cancel-coalesced", "entry-on-invalid", 0),
    "early-foreign": ("cancel-early-foreign", "bad-interruption", 0),
    "partial-cancel": ("cancel-split", "premature-cancel", 0),
    "delayed-init": ("cancel-file", "ready-init", KILLED),
    "delayed-entry": ("cancel-split", "ready-entry", KILLED),
    "delayed-pressure": ("cancel-pressure", "ready-entry", KILLED),
    "ready-write": ("cancel-file", "ready-effects", KILLED),
    "expiry-wins": ("cancel-prior", "cancel-outcome", 0),
    "crossed": ("cancel-split", "cancel-outcome", 0),
    "pressure-crossed": ("cancel-pressure", "cancel-outcome", 0),
    "bad-error": ("cancel-file", "error-shape", 0),
    "path-leak": ("cancel-file", "witness-leak", 0),
    "setting-leak": ("cancel-extra", "witness-leak", 0),
    "second-leak": ("cancel-second-start", "fence-leak", 0),
    "unread-cancel": ("cancel-across", "cancel-unread", 0),
    "wrong-control": ("cancel-second-start", "bad-interruption", 0),
    "late-control": ("cancel-second-start", "late-control", 0),
    "control-duplicate": ("cancel-duplicate-key", "bad-interruption", 0),
    "control-utf8": ("cancel-utf8", "bad-interruption", 0),
    "control-trailing": ("cancel-two-values", "bad-interruption", 0),
    "control-rounded": ("cancel-rounded", "bad-interruption", 0),
    "control-truncated": ("cancel-truncated", "bad-interruption", 0),
    "control-array": ("cancel-details-array", "bad-interruption", 0),
    "control-sibling": ("cancel-sibling", "bad-interruption", 0),
    "control-protocol": ("cancel-protocol", "bad-interruption", 0),
    "control-version": ("cancel-version", "bad-interruption", 0),
    "control-json-exit": ("cancel-utf8", "activity-exit", REFUSAL),
    "control-panic": ("cancel-truncated", "activity-exit", 2),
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
    helpers = {"orphan": 1, "escape-cut": 2, "double-cut": 1}
    require(len(job.reaped) == helpers.get(fault, 0), "control-children")
    raw = bytes(job.data)
    if fault in ("argv", "cli-exit"):
        out, err = job.expected
        if fault == "argv":
            out = b'["ctl","--"]\nping\n'
        require((raw, job.stderr) == (out, err), "control-cli")
    elif fault == "stat":
        require(not raw and job.mapping == (b"alpha", b"bravo", None), "control-deleted")
        print("evidence", fault, "verified-mappings", len(job.mapping) - 1, "deleted")
    elif fault in ("panic-compiler", "roles-order", "activities-type", "workflow-cap"):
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
        elif fault == "activity-sibling":
            del contract["workflows"]["check"]["steps"][0]["retry"]
        elif fault in ("drop-workloads", "ignore-plan"):
            expected = M1
        same(decode(raw), expected, "control-declaration")
    else:
        if fault == "early-init":
            require(job.early_init == canonical({"pid": job.pid}) + b"\n", "control-init")
        if fault == "mapper-read":
            require(job.mapping == (b"alpha",) and job.accessed, "control-read")
        if fault == "mapper-chmod":
            require(job.mapping == (b"alpha",) and job.mode_change == (0o600, 0o400),
                    "control-mode")
            print("evidence", fault, "mode", *(f"{mode:04o}" for mode in job.mode_change))
        same(bodies(raw), [job.expected] * (2 if fault == "double-map" else 1), "control-map")


BAD_INPUT = {"duplicates": {"2": 2}, "round": 0.1, "utf8": "�(",
             "start-truncated": "𐀀", "zero-deadline": 0,
             "envelope": "𐀀", "trailing-value": "𐀀"}
BAD_ENVELOPE = {"control-sibling", "control-protocol", "control-version"}
BAD_CONTROL = {"control-duplicate", "control-utf8", "control-trailing", "control-rounded",
               "control-truncated", "control-array"} | BAD_ENVELOPE
BEFORE_CONTROL = {"delayed-init", "delayed-entry", "delayed-pressure", "ready-write"}


def damaged_markers(witness, job, fault, entry):
    # The normal read intentionally failed. Re-observe *all four* pinned
    # descriptors and permit only the exact expected damage to entries.
    current = {}
    require(os.path.samestat(os.fstat(witness.directory), witness.path.lstat()), "control-dir")
    for name, fd in witness.files.items():
        info = os.fstat(fd)
        linked = os.stat(name, dir_fd=witness.directory, follow_symlinks=False)
        if name == "entries" and fault == "fifo":
            require(stat.S_ISFIFO(linked.st_mode) and info.st_nlink == 0, "control-fifo")
        else:
            require(os.path.samestat(info, linked) and info.st_nlink == 1, "control-identity")
        raw = os.pread(fd, MAX_JOURNAL + 1, 0)
        require(stat.S_ISREG(info.st_mode) and len(raw) == info.st_size <= MAX_JOURNAL,
                "control-size")
        current[name] = raw, info.st_ctime_ns
    if fault == "truncate":
        require(job.barrier == current, "control-cut")
        prefix = witness.prefix["entries"][0]
        data, changed = current["entries"]
        require(prefix and not data.startswith(prefix) and data.endswith(b"\n"), "control-prefix")
        same(decode(data), entry, "control-prefix")
        # Restore only the missing prefix in the comparison copy.
        current["entries"] = prefix + data, changed
    return witness.appended(current)


def markers(candidate, job, fault):
    entry = {key: job.request[key] for key in ("activityId", "attemptId")}
    observed = job.markers
    if fault in ("fifo", "truncate"):
        observed = damaged_markers(candidate.witness, job, fault, entry)
    elif fault in BEFORE_CONTROL:
        require(job.control_sent is None and job.ready == candidate.witness.snapshot(),
                "control-unreleased")
        observed = candidate.witness.appended(job.ready)
    entered = job.entered or fault in BAD_INPUT or fault == "early-entry"
    entries = [entry] if entered else []
    if fault in ("delayed-entry", "delayed-pressure", "eof-protocol"):
        entries = []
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
    if fault == "ready-write":
        receipts = [{"value": "early"}]
    elif entry["activityId"] == "write" and fault != "truncate":
        receipts = [{"attemptId": entry["attemptId"], "value": "post"}]
        if fault == "repeat-write":
            receipts *= 2
    same(observed, {"init": [] if fault in ("no-init", "delayed-init") else [{"pid": job.pid}],
                    "entries": entries, "destination": receipts, "helper": helpers},
         "control-markers")
    if fault in BEFORE_CONTROL or fault in ("fifo", "truncate"):
        counts = [f"{name}={len(rows)}" for name, rows in observed.items()]
        print("evidence", fault, "before-control" if fault in BEFORE_CONTROL else "pinned", *counts)


def timing(job, fault):
    due = job.request.get("deadlineUnixMs")
    if fault == "relative":
        # The peer substituted a fixed 1,500 ms wait for the 600 ms instant.
        require(0 < due - job.started_ms <= 600 and job.first_ms > due + 750
                and 1500 <= job.first_ms - job.started_ms
                and job.last_ms - job.started_ms <= 2250, "control-relative")
    elif fault == "early-deadline":
        require(job.last_ms < due and 0 <= job.last_ms - job.started_ms <= 750, "control-early")
    elif fault == "late-control":
        require(job.control_sent <= job.first_ms < due and job.first_size == 4
                and job.last_ms >= due + 25, "control-delayed-body")
    elif fault == "expired-success":
        require(job.started_ms < due and due + 25 <= job.first_ms <= job.last_ms <= due + 750,
                "control-expired-return")
    elif fault == "expiry-wins":
        require(due < job.control_sent <= job.first_ms and job.unread == 0, "control-prior")
        print("evidence", fault, "consumed", job.control_size, "pending-bytes", job.unread)
    elif fault == "late-entry":
        require(job.empty_at_expiry and due + 250 <= job.first_ms <= job.last_ms <= due + 750,
                "control-late-entry")
        print("evidence", fault, "absent-at-expiry", "first-minus-due-ms", job.first_ms - due)
    elif fault == "unread-cancel":
        require(job.control_sent < due <= job.first_ms <= job.last_ms
                and job.unread == job.control_size > 0, "control-unread")
        print("evidence", fault, "pending-bytes", job.unread, "control-bytes", job.control_size)
    elif fault == "untimed-success":
        require("deadlineUnixMs" not in job.request, "control-untimed")
    elif fault in ("eof-cancel", "eof-protocol"):
        require(job.proc.stdin is None, "control-eof")
    elif fault == "zero-deadline":
        # This malformed start has no valid time window. Prove the mutant
        # entered and completed despite the invalid field.
        require(type(due) is int and due == 0 and job.last_ms is not None, "control-zero-deadline")
    elif due is not None and job.last_ms is not None:
        require(job.last_ms < due, "control-unexpected-expiry")
    if fault in ("early-deadline", "relative", "late-control", "expired-success", "future-expired"):
        print("timing", fault, "first-minus-due-ms", job.first_ms - due,
              "last-minus-due-ms", job.last_ms - due)


def blocked_ready(job, raw):
    # No output credit before the kill. Check even this partial write,
    # including the declared length and the Python control's field order.
    ready = log(job.request, 1, "ready" + "x" * 65536)
    fields = ("protocol", "protocolVersion", "attemptId", "type", "sequence",
              "message", "level", "fields")
    data = json.dumps({k: ready[k] for k in fields}, separators=(",", ":")).encode()
    require(job.capacity // 2 < len(raw) <= job.capacity < len(data)
            and frame(data).startswith(raw), "control-blocked-ready")
    print("evidence", "delayed-pressure", "ready-prefix-bytes", len(raw), "capacity", job.capacity)


def activity(job, fault, raw):
    # Independently predict exactly the faulty observations. In particular
    # exit 9 must follow an intact echo, never an empty or partial response.
    request = job.request
    expected = deepcopy(job.expected or [])
    timing(job, fault)
    stopped = {"code": "cancelled", "name": "Cancel", "message": "shutdown", "details": {}}
    protocol = {"code": "invalid-frame", "name": "Protocol", "message": "invalid", "details": {}}
    if fault == "delayed-pressure":
        return blocked_ready(job, raw)
    if fault in BEFORE_CONTROL:
        expected = [log(request, 1, "ready")]
    elif fault in BAD_INPUT:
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
    elif fault in ("early-deadline", "late-entry", "relative", "expiry-wins", "future-expired"):
        expected = [record(request, 1, "deadline-exceeded", error={
            "code": "elapsed", "name": "Timeout", "message": "too late", "details": {},
        })]
    elif fault == "expired-success":
        expected = [result(request, "finished")]
    elif fault in ("eof-cancel", "eof-protocol"):
        expected = [record(request, 1, "cancelled", error=stopped) if fault == "eof-cancel"
                    else record(request, 1, "protocol-failed", error=protocol)]
    elif fault in BAD_CONTROL:
        if fault in BAD_ENVELOPE:
            require(job.unread == 0 and job.last_ms < request["deadlineUnixMs"], "control-envelope")
        expected.extend([log(request, 2, "cleanup"), record(request, 3, "cancelled", error=stopped)])
    elif fault in ("partial-cancel", "early-foreign"):
        require(job.unread == 0, "control-consumed")
        if fault == "partial-cancel":
            suffix = len(raw) - 4 - int.from_bytes(raw[:4], "big")
            require(job.before_final_byte == suffix > 0, "control-premature")
            print("evidence", fault, "premature-bytes", suffix, "pending-bytes", job.unread)
        expected.append(record(request, len(expected) + 1, "cancelled", error=stopped))
    elif fault in ("early-entry", "rewrite", "cancel-first", "bad-error", "path-leak", "unread-cancel"):
        if fault == "early-entry":
            expected = [log(request, 1, "ready"), log(request, 2, "cleanup")]
        if fault == "path-leak":
            stopped["details"] = {"files": [job.witness_path + "/init"]}
            require(b"\\u002f" in raw and job.witness_path.encode() not in raw, "control-escaped-path")
        expected.append(record(request, len(expected) + 1, "cancelled",
                               error={} if fault == "bad-error" else stopped))
    elif fault in ("crossed", "pressure-crossed", "untimed-success"):
        expected.append(result(request, None, 3))
    elif fault in ("wrong-control", "late-control", "setting-leak", "second-leak"):
        if fault == "setting-leak":
            protocol["details"] = {SETTING: True}
            require(b"\\u0057HARFIE_" in raw and SETTING.encode() not in raw, "control-escaped-key")
        if fault == "second-leak":
            token, = job.other_fences
            protocol["details"] = {"rejected": token}
            escaped = "".join(f"\\u{ord(char):04x}" for char in token).encode()
            require(token.startswith("7") and token != request["fencingToken"]
                    and token.encode() not in raw and escaped in raw, "control-escaped-fence")
        kind = "failed" if fault == "wrong-control" else "protocol-failed"
        expected.append(record(request, 2, kind, error=protocol))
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
