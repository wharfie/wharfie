"""Golden declarations and one-shot process observations, never a scheduler."""

from base64 import urlsafe_b64encode
from contextlib import contextmanager
from functools import partial
from hashlib import sha256
import os
from pathlib import Path
import secrets
import select
import signal
import stat
import tempfile
import time

from wire import (
    PROTOCOL, REQUEST, bodies, canonical, decode, frame, require,
    same, transcript,
)


HERE = Path(__file__).resolve().parent
VECTORS = HERE.parent / "vectors"
IDS = {row["name"]: row["id"]
       for row in decode((VECTORS / "ids.json").read_bytes())["vectors"]}
DESCRIPTOR = decode((HERE.parent / "descriptor.json").read_bytes())
M1 = {k: DESCRIPTOR[k] for k in ("kind", "descriptorVersion", "revisionScheme", "contract")}
LOCAL = decode((HERE / "application.json").read_bytes())
CALLER = {"metadata": {}}
CANCEL = {"code": "stop", "name": "Stop", "message": "stop 𐀀", "details": {"by": "demo"}}
ERROR = {"code": "bad-input", "name": "InputError", "message": "bad input", "details": {"at": 2}}
REFUSAL = 64  # Test adapter only. Avoid mistaking e.g. Go's panic exit 2 for validation.


def exited(status, expected, name):
    require(status >= 0 or status == expected, "process-death")
    require(status == expected, name)


def declaration(compiler, profile, change, accept):
    expected = M1 if profile == "m1" else LOCAL
    contract = expected["contract"] | change
    with compiler.run("compiler", [profile]) as job:
        job.expected = expected | {"contract": contract}
        job.write(canonical(change), eof=True)
        status, raw, _ = job.finish()
        if not accept:
            exited(status, REFUSAL, "compiler-refusal")
            require(not raw, "compiler-refusal-output")
            return
        exited(status, 0, "compiler-exit")
        actual = decode(raw)
        require(isinstance(actual, dict) and isinstance(actual.get("contract"), dict),
                "declaration-shape")
        same(actual["contract"].get("capabilities"), contract["capabilities"], "capabilities")
        same(actual, job.expected, "declaration")


def declarations(compiler):
    # No golden answer, engine choice, lock or path is sent to the compiler.
    for name in ("m1", "local"):
        yield name, partial(declaration, compiler, name, {}, True)
    yield "renamed", partial(declaration, compiler, "m1", {"appId": "renamed"}, True)
    for source, name in (("workflow", "check"), ("activity", "capture")):
        change = {"workloads": {"fresh": {source: name, "maxAgeMs": 60000}}}
        yield "workload-" + source, partial(declaration, compiler, "m1", change, False)
    for key, value in {
        "unknown": True, "protocolVersion": 2, "processVersion": True,
        "capabilities": ["linear", "signal", "unsafe-activity"],
        "roles": M1["contract"]["roles"] | {"mapper": "engine"},
        "interpreterPrefix": ["python3"],
        "activities": ["verify", "capture"],
        "workflows": {"check": {"steps": [{"kind": "dynamic", "id": "x"}]}},
    }.items():
        yield "reject-" + key, partial(declaration, compiler, "m1", {key: value}, False)
    capture, wait, verify = M1["contract"]["workflows"]["check"]["steps"]
    literal = {"kind": "literal", "value": {"path": "/new", "v": [False, 0.1]}}
    varied = [capture | {"input": literal}, wait | {"delayMs": 60000},
              verify | {"input": {"kind": "step-output", "step": "wait"}}]
    for label, steps, accept in (
        ("varied", varied, True),
        ("duplicate", [capture, wait, verify | {"id": "capture"}], False),
        ("zero", [capture, wait | {"delayMs": 0}, verify], False),
        ("forward", [capture | {"input": {"kind": "step-output", "step": "verify"}},
                     wait, verify], False),
        ("self", [capture, wait, verify | {"input": {"kind": "step-output", "step": "verify"}}],
         False),
        ("missing", [capture, wait, verify | {"activity": "missing"}], False),
        ("selector", [capture | {"input": literal | {"step": "wait"}}, wait, verify], False),
        *((str(n), [wait | {"id": f"s{i}", "delayMs": 1} for i in range(n)], n <= 64)
          for n in (63, 64, 65)),
    ):
        overlay = {"workflows": {"check": {"steps": steps}}}
        yield "plan-" + label, partial(declaration, compiler, "m1", overlay, accept)
    local = LOCAL["contract"]
    flows = local["workflows"]
    pause = flows["interrupt"]["steps"][0]
    for label, change, accept in (
        ("varied", {"workflows": flows | {"interrupt": {"steps": [
            wait | {"delayMs": 17}, pause | {"timeoutMs": 2100, "input": literal},
        ]}}}, True),
        ("timeout", {"workflows": flows | {"interrupt": {"steps": [
            pause | {"timeoutMs": 0},
        ]}}}, False),
        ("signal", {"workflows": flows | {"flow": {"steps": [
            {"id": "approved", "kind": "signal", "unknown": 1},
        ]}}}, False),
        ("capability", {"capabilities": local["capabilities"] + ["effects"]}, False),
        ("workloads", {"workloads": {"fresh": {"workflow": "flow", "maxAgeMs": 10}}}, False),
    ):
        yield "local-" + label, partial(declaration, compiler, "local", change, accept)


def cli(handler):
    with tempfile.TemporaryDirectory() as directory:
        cwd = Path(directory)
        (cwd / "message").write_bytes(b"local")
        for argv, data, out, err, status in (
            (["ctl", "", "--"], b"ping\n", b'["ctl","","--"]\nping\n', b"cli\n", 7),
            (["infra", "wharfie", "á b", "--json"], b"\0\xff",
             '["infra","wharfie","á b","--json"]\n'.encode() + b"\0\xff", b"cli\n", 7),
            (["func"], b"", b'["func"]\n', b"cli\n", 7),
            ([], b"", b"[]\n", b"cli\n", 7),
            (["--raw", b"\xff\xc3("], b"", b"\xff\xc3(", b"", 0),
            (["--cwd"], b"", b"local:visible\n", b"", 0),
            (["--terminate"], b"", b"", b"", -signal.SIGTERM),
        ):
            with handler.run("cli", argv, caller=cwd) as job:
                job.expected = out, err
                job.write(data, eof=True)
                exit_code, stdout, stderr = job.finish()
                require(stdout == out and stderr == err, "cli-stdio")
                exited(exit_code, status, "cli-exit")


def mapper(handler, argv, valid):
    with handler.run("mapper", argv) as job:
        if valid:
            job.expected = {"processVersion": 1, "input": {"path": argv[0]}}
        code, data, _ = job.finish()
        if not valid:
            exited(code, 2, "mapper-refusal")
            require(not data, "mapper-refusal-output")
            return
        exited(code, 0, "mapper-exit")
        frames = bodies(data)
        require(len(frames) == 1, "mapper-count")
        same(frames[0], job.expected, "mapper")
        return frames[0]["input"]


def metadata(path):
    info = path.lstat()
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_uid, info.st_gid,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def mapping(handler):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "private 𐀀"
        for content in (b"alpha", b"bravo", None):
            if content is None:
                path.unlink()
            else:
                path.write_bytes(content)
                # Stale atime makes an ordinary read visible even on relatime.
                os.utime(path, ns=(1, path.stat().st_mtime_ns))
                before = metadata(path)
            parent = metadata(path.parent)
            mapper(handler, [str(path)], True)
            require(metadata(path.parent) == parent and
                    set(path.parent.iterdir()) == ({path} if content else set()), "mapper-mutated")
            if content:
                require(metadata(path) == before and stat.S_ISREG(path.lstat().st_mode)
                        and path.stat().st_atime_ns == 1, "mapper-metadata")
                with path.open("rb") as source:
                    require(source.read(len(content) + 1) == content, "mapper-mutated")
        mapper(handler, [directory + "/./absent/../x"], True)
    for size in (4095, 4096, 4097):
        mapper(handler, ["/𐀀" + "x" * (size - 5)], size <= 4096)
    for argv in ([], [""], ["relative"], ["/one", "/two"], [b"/invalid-\xc3("]):
        mapper(handler, argv, False)


def start(activity, value, **overrides):
    # IDs here are opaque wire fixtures, not assertions of durable membership.
    source = "verify" if activity == "verify" else "capture"
    attempt_id = IDS[source + "-attempt"]
    if activity not in ("capture", "verify"):
        attempt_id = "wla_" + urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    return PROTOCOL | {
        "type": "start", "activityId": activity, "revisionId": IDS["revision"],
        "runId": IDS["run"], "invocationId": IDS[source + "-invocation"],
        "attemptId": attempt_id, "fencingToken": secrets.token_hex(24),
        "input": value, "caller": CALLER,
    } | overrides


def record(request, sequence, kind, **fields):
    return PROTOCOL | {"type": kind, "attemptId": request["attemptId"],
                       "sequence": sequence} | fields


def log(request, seq, text, fields=None):
    return record(request, seq, "log", message=text, fields=fields or {}, level="info")


def result(request, value, sequence=1):
    return record(request, sequence, "completed", result=value)


@contextmanager
def attempt(handler, request, *, entered=True, regular=False, gate=None):
    witness = handler.witness
    if gate:
        (witness.path / gate).touch(mode=0o600, exist_ok=False)
    try:
        # Test-side release point: no activity program has run in preflight.
        with handler.run("activity", witness=witness.path, regular=regular) as job:
            job.request = request
            job.entered = entered
            job.barrier = None
            yield job
            final = witness.snapshot()
            if job.barrier is not None:
                require(job.barrier == final, "marker-after-cut")
            job.markers = witness.appended(final)
            same(job.markers["init"], [{"pid": job.pid}], "initializer")
            entry = {k: request[k] for k in ("activityId", "attemptId")}
            same(job.markers["entries"], [entry] if entered else [],
                 "entry-count" if entered else "entry-on-invalid")
            if request["activityId"] != "write":
                require(not job.markers["destination"], "unexpected-write")
            if gate != "hold-after":
                require(not job.markers["helper"], "unexpected-helper")
            witness.prefix = final
        # A link left in scratch must not take the witness with it.
        require(witness.snapshot() == final, "scratch-followed-link")
    finally:
        if gate:
            (witness.path / gate).unlink()


def complete(handler, request, expected, *, split=False, regular=False,
             pressure=False, encoded=None, assertion="reply"):
    selected = {key: request[key] for key in ("input", "caller")}
    require(len(canonical(selected)) <= REQUEST, "selected-request")
    with attempt(handler, request, regular=regular) as job:
        job.expected = expected
        if pressure:
            job.restrict_pipe()
        job.write(frame(encoded or canonical(request)), split=split, pressure=pressure)
        if pressure:
            job.hold_pipe()
        status, raw, _ = job.finish()  # stdin stays open through group exit
    exited(status, 0, "activity-exit")
    actual = transcript(raw, request)
    same(actual, expected, assertion)
    return actual[-1].get("result")


def echo(handler, value, **flags):
    request = start("echo", value)
    return complete(handler, request, [result(request, value)], **flags)


def steady_file(handler):
    # Two independent SDK calls. No worker, M1 witness, replay or takeover.
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "input"
        path.write_bytes(b"alpha\n")
        mapped = mapper(handler, [str(path)], True)
        capture = start("capture", mapped)
        a = mapped | {"bytes": 6, "sha256": sha256(b"alpha\n").hexdigest()}
        first = complete(handler, capture, [result(capture, a)])
        path.write_bytes(b"bravo\n")
        verify = start("verify", first)
        b = mapped | {"bytes": 6, "sha256": sha256(b"bravo\n").hexdigest()}
        expected = {"original": a, "current": b, "stable": False}
        complete(handler, verify, [result(verify, expected)])


def linear(handler):
    mapped = mapper(handler, ["/absent/𐀀"], True)
    first = echo(handler, mapped)
    echo(handler, first)
    # Inject already-decided outputs. A wait never invokes a handler.
    echo(handler, {"scheduledAt": 100, "dueAt": 2100, "firedAt": 2107})
    signal_value = {"accepted": True, "reviewer": "Å"}
    request = start("note", signal_value)
    complete(handler, request, [log(request, 1, "approved", signal_value),
                                result(request, signal_value, 2)], assertion="signal-log")
    echo(handler, ["ready", None])


def failure(handler):
    request = start("fail", None)
    complete(handler, request, [record(request, 1, "failed", error=ERROR)], assertion="failure")


def now():
    return time.time_ns() // 1_000_000


def interruption(job, logs, kind, assertion):
    # The SDK owns the structured error, including its text. transcript()
    # checks every field, ID, sequence, length and terminal position first.
    exited(job.proc.returncode, 0, "activity-exit")
    actual = transcript(job.data, job.request)
    same(actual[:-1], logs, assertion)
    require(actual[-1]["type"] == kind, assertion)


def absent(handler):
    request = start("absent", None)
    with attempt(handler, request, entered=False) as job:
        job.write(frame(canonical(request)))
        job.finish()
    interruption(job, [], "protocol-failed", "absent-outcome")


def cancellation(handler, variant):
    deadline = now() + (800 if variant in ("prior", "across") else 3500)
    pressure = variant == "pressure"
    early = variant in ("coalesced", "prior", "absent")
    activity = "absent" if variant == "absent" else "pause"
    request = start(activity, variant if variant in ("pressure", "across") else "stop",
                    deadlineUnixMs=deadline)
    cancel = PROTOCOL | {"type": "cancel", "attemptId": request["attemptId"], "reason": CANCEL}
    valid = early or variant in ("split", "file", "pressure", "across")
    if variant == "foreign":
        cancel["attemptId"] = IDS["verify-attempt"]
    elif variant == "extra":
        cancel["reason"] = CANCEL | {"extra": 0}
    elif variant == "effect":
        cancel["type"] = "effect-result"
    elif variant == "second-start":
        cancel = start("echo", "other")
    elif variant == "duplicate-start":
        cancel = request
    elif pressure:
        cancel["reason"] = CANCEL | {"details": {"data": "x" * 131072}}
    control = frame(canonical(cancel))
    if variant == "duplicate":
        control += control
    elif variant == "zero":
        control = bytes(4)
    ready = log(request, 1, "ready" + ("x" * 65536 if pressure else ""))
    logs = [] if early else [ready]
    if valid and not early:
        logs.append(log(request, 2, "cleanup"))
    with attempt(handler, request, entered=not early, regular=variant == "file") as job:
        job.expected = logs
        request_bytes = frame(canonical(request))
        if pressure:
            job.restrict_pipe()
            job.write(request_bytes)
            job.hold_pipe()
            request_bytes = b""
        elif not early:
            job.write(request_bytes)
            offset = job.await_frame()
            same(bodies(job.data[:offset]), [ready], "cancel-ready")
            require(len(job.data) == offset, "before-cancel")
            request_bytes = b""
        # Record exact intent privately before the one physical delivery.
        with tempfile.TemporaryFile() as intent:
            intent.write(control)
            intent.flush()
            os.fsync(intent.fileno())
            require(now() < deadline, "missed-cancel")
            intent.seek(0)
            if variant == "prior":
                # Acceptance preceded expiry; only physical delivery was delayed.
                while now() <= deadline:
                    job.wait_until(deadline + 1)
            if pressure:
                job.duplex(intent.read())
            else:
                payload = request_bytes + intent.read()
                require(len(payload) <= select.PIPE_BUF, "atomic-control")
                job.write(payload, split=variant == "split")
            if variant != "prior":
                require(now() < deadline, "missed-cancel")
            if variant == "across":
                job.first_ms = None
            job.finish()
    interruption(job, logs, "cancelled" if valid else "protocol-failed",
                 "cancel-outcome" if valid else "bad-interruption")
    if variant == "across":
        require(job.first_ms >= deadline, "early-cleanup")


def deadline(handler, delay):
    due = now() + delay if delay else 1
    request = start("pause", "expire", deadlineUnixMs=due)
    with attempt(handler, request, entered=bool(delay)) as job:
        job.write(frame(canonical(request)))
        sent = now()
        require(not delay or sent < due, "missed-deadline")
        job.finish()
    interruption(job, [], "deadline-exceeded", "deadline-outcome")
    require(job.first_ms >= due, "early-deadline")
    require(job.first_ms <= max(due, sent) + 750, "late-deadline")


def write_cut(handler, cut):
    request = start("write", "post")
    receipt = {"attemptId": request["attemptId"], "value": "post"}
    gate = "hold-" + cut if cut else None
    expected = [log(request, 1, "before")]
    helper = None
    with attempt(handler, request, gate=gate) as job:
        job.expected = expected
        job.write(frame(canonical(request)))
        offset = job.await_frame()
        if cut != "before":
            job.await_frame(offset)
            expected.append(log(request, 2, "after"))
        if cut:
            job.barrier = handler.witness.snapshot()
            same(transcript(job.data, request, interrupted=True), expected, "write-barrier")
        if cut == "after":
            markers = handler.witness.appended(job.barrier)
            same(markers["destination"], [receipt], "write-before-kill")
            rows = markers["helper"]
            require(len(rows) == 1 and isinstance(rows[0], dict), "helper")
            pid = rows[0].get("pid")
            require(type(pid) is int and pid > 0 and pid != job.pid
                    and os.getpgid(pid) == job.pid
                    and Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[1][:1] != b"Z",
                    "helper-group")
            helper = pid
            same(rows, [{"pid": helper}], "helper")
        status, data, _ = job.finish(kill=bool(cut), helper=helper)
    if cut:
        exited(status, -signal.SIGKILL, "missed-cut")
    else:
        exited(status, 0, "activity-exit")
        expected.append(result(request, "posted", 3))
    same(job.markers["destination"], [] if cut == "before" else [receipt], "write-count")
    same(transcript(data, request, interrupted=bool(cut)), expected, "write-outcome")
