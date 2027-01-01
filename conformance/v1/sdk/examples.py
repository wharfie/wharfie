"""Golden authoring inputs and one-shot process observations, never a scheduler."""

from base64 import urlsafe_b64encode
from contextlib import contextmanager
from functools import partial
from hashlib import sha256
import os
from pathlib import Path
import secrets
import signal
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
EXPIRY = {"code": "expired", "name": "Deadline", "message": "expired", "details": {}}
ERROR = {"code": "bad-input", "name": "InputError", "message": "bad input", "details": {"at": 2}}


def declaration(compiler, profile, change, accept):
    with compiler.run("compiler", [profile]) as job:
        job.write(canonical(change), eof=True)
        status, raw, _ = job.finish()
        if not accept:
            require(status == 2 and not raw, "unsupported-declaration")
            return
        require(status == 0, "compiler-exit")
        expected = M1 if profile == "m1" else LOCAL
        contract = expected["contract"] | change
        actual = decode(raw)
        require(isinstance(actual, dict) and isinstance(actual.get("contract"), dict),
                "declaration-shape")
        same(actual["contract"].get("capabilities"), contract["capabilities"], "capabilities")
        same(actual, expected | {"contract": contract}, "declaration")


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
        "workflows": {"check": {"steps": [{"kind": "dynamic", "id": "x"}]}},
    }.items():
        yield "reject-" + key, partial(declaration, compiler, "m1", {key: value}, False)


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
            (["--cwd"], b"", b"local:visible\n", b"", 0),
            (["--terminate"], b"", b"", b"", -signal.SIGTERM),
        ):
            with handler.run("cli", argv, caller=cwd) as job:
                job.write(data, eof=True)
                exit_code, stdout, stderr = job.finish()
                require(exit_code == status, "cli-exit")
                require(stdout == out and stderr == err, "cli-stdio")


def mapper(handler, argv, valid):
    with handler.run("mapper", argv) as job:
        code, data, _ = job.finish()
        if not valid:
            require(code == 2 and not data, "mapper-refusal")
            return
        require(code == 0, "mapper-exit")
        frames = bodies(data)
        require(len(frames) == 1, "mapper-count")
        same(frames[0], {"processVersion": 1, "input": {"path": argv[0]}}, "mapper")
        return frames[0]["input"]


def mapping(handler):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "private 𐀀"
        for content in (b"alpha", b"bravo", None):
            if content is None:
                path.unlink()
            else:
                path.write_bytes(content)
            mapper(handler, [str(path)], True)
            require((path.read_bytes() == content if content else not path.exists())
                    and len(list(path.parent.iterdir())) == int(content is not None),
                    "mapper-mutated")
        mapper(handler, [directory + "/./absent/../x"], True)
    for size in (4095, 4096, 4097):
        mapper(handler, ["/𐀀" + "x" * (size - 5)], size <= 4096)
    for argv in ([], [""], ["relative"], ["/one", "/two"]):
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


def journal(path):
    with path.open("rb") as file:
        data = file.read(4097)
    require(len(data) <= 4096 and (not data or data.endswith(b"\n")), "marker-bytes")
    return [decode(line) for line in data.split(b"\n")[:-1]]


@contextmanager
def attempt(handler, request, *, entered=True, regular=False, gate=None):
    with tempfile.TemporaryDirectory() as directory:
        witness = Path(directory)
        for file in ("init", "entries", "destination", "helper"):
            (witness / file).touch(mode=0o600)
        if gate:
            (witness / gate).touch(mode=0o600)
        # Test-side release point: no activity program has run in preflight.
        with handler.run("activity", witness=witness, regular=regular) as job:
            yield job, witness
            same(journal(witness / "init"), [{"pid": job.pid}], "initializer")
            entry = {k: request[k] for k in ("activityId", "attemptId")}
            same(journal(witness / "entries"), [entry] if entered else [],
                 "entry-count" if entered else "entry-on-invalid")
            if request["activityId"] != "write":
                require(not journal(witness / "destination"), "unexpected-write")
        # A link left in scratch must not take the witness with it.
        require((witness / "init").is_file(), "scratch-followed-link")


def complete(handler, request, expected, *, split=False, regular=False,
             pressure=False, encoded=None, assertion="reply"):
    selected = {key: request[key] for key in ("input", "caller")}
    require(len(canonical(selected)) <= REQUEST, "selected-request")
    with attempt(handler, request, regular=regular) as (job, _):
        if pressure:
            job.restrict_pipe()
        job.write(frame(encoded or canonical(request)), split=split)
        if pressure:
            job.hold_pipe()
        status, raw, _ = job.finish()  # stdin stays open through group exit
    require(status == 0, "activity-exit")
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


def cancellation(handler, variant):
    deadline = time.time_ns() // 1_000_000 + 1500
    pressure = variant == "pressure"
    request = start("pause", "pressure" if pressure else "stop", deadlineUnixMs=deadline)
    cancel = PROTOCOL | {"type": "cancel", "attemptId": request["attemptId"], "reason": CANCEL}
    valid = variant in ("split", "coalesced", "file", "pressure")
    if variant == "foreign":
        cancel["attemptId"] = IDS["verify-attempt"]
    elif variant == "extra":
        cancel["reason"] = CANCEL | {"extra": 0}
    elif variant == "second-start":
        cancel = request
    ready = log(request, 1, "ready" + ("x" * 65536 if pressure else ""))
    with attempt(handler, request, regular=variant == "file") as (job, _):
        request_bytes = frame(canonical(request))
        if pressure:
            job.restrict_pipe()
            job.write(request_bytes)
            job.hold_pipe()
            request_bytes = b""
        elif variant != "coalesced":
            job.write(request_bytes)
            offset = job.await_frame()
            same(bodies(job.data[:offset]), [ready], "cancel-ready")
            require(len(job.data) == offset, "before-cancel")
            request_bytes = b""
        # Record exact intent privately before the one physical delivery.
        with tempfile.TemporaryFile() as intent:
            intent.write(frame(canonical(cancel)))
            intent.flush()
            os.fsync(intent.fileno())
            intent.seek(0)
            job.write(request_bytes + intent.read(), split=variant == "split")
            require(time.time_ns() // 1_000_000 < deadline, "missed-cancel")
            status, data, _ = job.finish()
    actual = transcript(data, request, interrupted=not valid)
    if not valid:
        require(status == 2, "bad-interruption")
        same(actual, [ready], "bad-interruption")
    else:
        require(status == 0, "activity-exit")
        same(actual, [ready, log(request, 2, "cleanup"),
                      record(request, 3, "cancelled", error=CANCEL)], "cancel-outcome")


def deadline(handler):
    due = time.time_ns() // 1_000_000 + 1500
    request = start("pause", "expire", deadlineUnixMs=due)
    with attempt(handler, request) as (job, _):
        job.write(frame(canonical(request)))
        require(time.time_ns() // 1_000_000 < due, "missed-deadline")
        status, data, _ = job.finish()
    require(status == 0, "activity-exit")
    same(transcript(data, request), [record(request, 1, "deadline-exceeded", error=EXPIRY)],
         "deadline-outcome")
    require(job.first_ms is not None and job.first_ms >= due, "early-deadline")


def write_cut(handler, cut):
    request = start("write", "post")
    receipt = {"attemptId": request["attemptId"], "value": "post"}
    gate = "hold-" + cut if cut else None
    expected = [log(request, 1, "before")]
    helper = None
    with attempt(handler, request, gate=gate) as (job, witness):
        job.write(frame(canonical(request)))
        offset = job.await_frame()
        if cut != "before":
            job.await_frame(offset)
            expected.append(log(request, 2, "after"))
        if cut == "after":
            rows = journal(witness / "helper")
            require(len(rows) == 1 and isinstance(rows[0], dict), "helper")
            pid = rows[0].get("pid")
            require(type(pid) is int and pid > 0 and pid != job.pid
                    and os.getpgid(pid) == job.pid
                    and Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[1][:1] != b"Z",
                    "helper-group")
            helper = pid
        if cut:
            same(transcript(job.data, request, interrupted=True), expected, "write-barrier")
            same(journal(witness / "destination"), [] if cut == "before" else [receipt],
                 "write-before-kill")
        status, data, _ = job.finish(kill=bool(cut), helper=helper)
        same(journal(witness / "destination"), [] if cut == "before" else [receipt],
             "write-count")
        if cut:
            require(status == -signal.SIGKILL, "missed-cut")
        else:
            require(status == 0, "activity-exit")
            expected.append(result(request, "posted", 3))
        same(transcript(data, request, interrupted=bool(cut)), expected, "write-outcome")
