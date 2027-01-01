"""Independently check chronology, delivery and ledger authority for each trial."""

from dataclasses import dataclass, replace
from hashlib import sha256

from codec import SAFE, canonical, decode, rejects, require
from identities import LOCAL
from operations import histories
from wire import bodies, frame, stdout


@dataclass(frozen=True)
class Observation:
    deadline: int | None
    terminal: str
    order: str
    wall: dict
    ticks: dict

    def before(self, a, b):
        # The original journal supplies the order, including at equal readings.
        return a in self.order and b in self.order and self.order.index(a) < self.order.index(b)


def observe(deadline, kind, marks):
    order = "".join(mark[0] for mark in marks)
    times = [tuple(map(int, mark[1:].split(":"))) for mark in marks]
    wall, ticks = zip(*times, strict=True)
    return Observation(None if deadline == "-" else int(deadline), kind, order,
                       dict(zip(order, wall)), dict(zip(order, ticks)))


def wire(o):
    require(set(o.order) == o.wall.keys() == o.ticks.keys() and len(o.wall) == len(o.order)
            and set(o.order) <= set("SBRGXVACWLTK") and o.order.startswith("S")
            and o.order.endswith("K"), "journal")
    require("T" in o.order, "missing-time")
    for clock in (o.wall, o.ticks):
        readings = [clock[event] for event in o.order]
        require(all(type(t) is int and 0 <= t <= SAFE for t in readings)
                and all(a <= b for a, b in zip(readings, readings[1:])), "clock")
    require(o.wall["S"] == 90 and o.deadline in (None, o.wall["S"] + 10), "start-deadline")
    if o.deadline is not None:
        # Exact clock correlation at start is part of these synthetic inputs.
        # Contradictory sides of the expiry boundary cannot prove a winner.
        expiry_tick = o.ticks["S"] + (o.deadline - o.wall["S"])
        for event in ("C", "L", "T"):
            if event in o.order:
                require((o.wall[event] < o.deadline) == (o.ticks[event] < expiry_tick), "clock")
    require("L" not in o.order or o.before("L", "T"), "order")
    if "C" in o.order:
        require(o.before("C", "T") and (o.deadline is None or o.wall["C"] < o.deadline),
                "precedence")
        require(o.ticks["T"] - o.ticks["C"] < 5000, "grace")
        require(o.terminal in ("cancelled", "protocol-failed"), "crossed")
    else:
        require("W" not in o.order, "precedence")
        require(o.deadline is None or "L" not in o.order or o.wall["L"] < o.deadline, "expired-log")
        if o.terminal == "deadline-exceeded":
            require(o.deadline is not None, "untimed")
            require(o.wall["T"] >= o.deadline, "early")
            # The fixture pairs the two clocks at durable start. Never
            # anchor this interval to polling, abandonment or verification.
            require(0 <= o.ticks["T"] - expiry_tick < 5000, "grace")
        else:
            require(o.deadline is None or o.wall["T"] < o.deadline, "expired")
            require(o.terminal in ("completed", "failed", "protocol-failed"), "no-cancel")


@dataclass(frozen=True)
class Resolution:
    uncertainty: int
    previous_head: int
    attempt: str
    fence: str
    abandoned_at: int
    host_digest: bytes
    output_digest: bytes
    epoch: int = 4


@dataclass(frozen=True)
class Capture:
    host: bytes
    output: bytes
    written: int
    host_digest: bytes
    output_digest: bytes
    retained_logs: tuple
    request_attempt: str | None
    sink: str
    abandoned_request: bytes | None = None
    guard_request: bytes | None = None
    exit_code: int = 0
    stdout_ended: bool = True
    reporter_stopped: bool = True
    group_exited: bool = True
    live_helper_at_exit: bool = False
    history: tuple = ()
    resolution: Resolution | None = None


def capture(host, output, logs, request_attempt):
    return Capture(host, output, len(host), sha256(host).digest(), sha256(output).digest(),
                   tuple(canonical(log) for log in logs), request_attempt, "committed")


def request_link(start, cancel, at):
    # Private comparison facts, not a frame or an operator receipt.
    return canonical(dict(requestId="stop", actor="local", observedAtUnixMs=at,
                          attemptId=start["attemptId"], fencingToken=start["fencingToken"],
                          reason=cancel["reason"]))


def ledger(o, data, start, traces, anchor):
    # Select the independently retained run prefix. The proposed resolution
    # supplies its own U; neither the order journal nor K can supply it.
    history = ()
    if "A" in o.order:
        if o.deadline is None:
            history = tuple(traces["direct-requested" if o.before("R", "A") else "direct-blocked"])
        elif o.before("R", "A"):
            history = tuple(traces["cancel-recovered"][:-1])  # rejection after U, too
        else:
            history = tuple(traces["fenced" if "R" in o.order else "blocked"])
    resolution = None
    if anchor is not None:
        resolution = Resolution(anchor, len(history), start["attemptId"], start["fencingToken"],
                                o.wall.get("A"), data.host_digest, data.output_digest)
    return replace(data, history=history, resolution=resolution)


def check_resolution(o, data, start):
    resolution = data.resolution
    require("A" in o.order and data.history and resolution is not None, "anchored-proof")
    anchors = [seq for seq, _, event in data.history if event == "ABANDONED:started"]
    prior = [row for row in data.history if row[2] == "CANCEL_DECIDED:REQUESTED"]
    require(anchors == [resolution.uncertainty] and resolution.previous_head == data.history[-1][0]
            and len(prior) == int(o.before("R", "A")) and (not prior or prior[0][0] < anchors[0])
            and resolution.abandoned_at == o.wall["A"]
            and resolution.attempt == start["attemptId"] and resolution.fence == start["fencingToken"]
            and resolution.host_digest == data.host_digest and resolution.output_digest == data.output_digest
            and resolution.epoch == 4, "anchored-proof")


def evidence(o, data, start, cancel):
    wire(o)
    writes = [decode(raw) for raw in bodies(data.host)]
    require(len(writes) == 1 + ("C" in o.order), "host-count")
    require(canonical(writes[0]) == canonical(start) and start.get("deadlineUnixMs") == o.deadline,
            "start-link")
    require(o.before("B", "T") and ("L" not in o.order or o.before("B", "L"))
            and data.written == len(data.host), "delivery")
    request = request_link(start, cancel, o.wall["R"]) if "R" in o.order else None
    loss = next((mark for mark in o.order if mark in "XVA"), None)
    if "C" in o.order:
        require(o.before("R", "C") and data.request_attempt == start["attemptId"], "intent")
        require(loss is None or o.before("R", loss), "intent")
        require(o.before("B", "C") and o.before("C", "W") and o.before("W", "T"), "delivery")
        # Acceptance C is not a completed write. Even a write in progress
        # at the first loss must already be entrusted to this guard.
        if "G" in o.order or (loss and o.before(loss, "W")):
            require(o.before("R", "G") and o.before("G", "W") and (not loss or o.before("G", loss))
                    and data.guard_request == request, "relay")
        require(canonical(writes[1]) == canonical(cancel), "cancel-link")
    if loss and o.before(loss, "R"):
        require(o.before("A", "R"), "intent")
    if "A" in o.order:
        require(data.abandoned_request == (request if o.before("R", "A") else None),
                "abandoned-request")
    logs = []
    terminal = stdout(data.output, start["attemptId"], logs_out=logs)
    require(len(logs) == int("L" in o.order) and terminal["type"] == o.terminal, "frame-order")
    require(sha256(data.host).digest() == data.host_digest
            and sha256(data.output).digest() == data.output_digest, "frame-bytes")
    require(type(data.exit_code) is int and data.exit_code == 0 and data.stdout_ended is True
            and data.reporter_stopped is True and data.group_exited is True
            and data.live_helper_at_exit is False, "stopped-group")
    require(not (loss and o.before(loss, "L")) and data.sink in ("committed", "readback")
            and data.retained_logs == tuple(canonical(log) for log in logs), "log-commit")
    require("C" not in o.order or o.terminal != "protocol-failed", "insufficient")
    if "A" in o.order and o.terminal == "deadline-exceeded":
        require(o.before("T", "A") and o.wall["T"] <= o.wall["A"], "observation")
    if loss:
        check_resolution(o, data, start)
    else:
        require(not data.history and data.resolution is None, "anchored-proof")
    return terminal


def bindings(ids, timed):
    attempt = ids["write-attempt" if timed else "direct-attempt-1"]
    common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=attempt)
    start = dict(common, type="start", runId=ids["run" if timed else "direct-run"],
                 invocationId=ids["write-invocation" if timed else "direct-invocation"],
                 revisionId=ids["revision"], activityId="save", input=1 if timed else "a",
                 caller=dict(metadata={}), fencingToken="fixture-epoch-2-generation-1")
    if timed:
        start["deadlineUnixMs"] = 100
    reason = dict(name="Cancelled", code="cancelled", message="Cancelled by operator.", details={})
    return start, dict(common, type="cancel", reason=reason)


def check_cancel_bytes(ids, traces):
    packets = {}
    for line in (LOCAL / "cancel.raw").read_bytes().splitlines():
        name, raw = line.split(b" ", 1)
        require(decode(raw)["type"] == name.decode() and name not in packets, "cancel-packet")
        packets[name] = frame(raw)
    require(len(packets) == 6, "cancel-inventory")
    start, cancel = bindings(ids, True)
    host = packets[b"start"] + packets[b"cancel"]
    log = packets[b"log"]
    accepted = decode(next(bodies(log)))
    success = log + packets[b"cancelled"]
    original = capture(host, success, [accepted], start["attemptId"])
    for abandonment in ("", "A103:13"):
        marks = f"S90:0 B91:1 R97:7 C98:8 W99:9 L101:11 T102:12 {abandonment} K200:110".split()
        o = observe("100", "cancelled", marks)
        request = request_link(start, cancel, 97)
        captured = replace(original, abandoned_request=request if abandonment else None)
        anchor = 9 if abandonment else None
        data = ledger(o, captured, start, traces, anchor)
        terminal = evidence(o, data, start, cancel)

        def disclosure(observed):
            expected = dict(type="cancelled", error=decode(request)["reason"])
            require(canonical(observed) == canonical(expected), "confirmed-read")

        require(terminal["error"] == cancel["reason"], "fixed-cancel-frame")
        public = dict(type="cancelled", error=dict(name="Cancelled", code="cancelled",
                                                  message="Cancelled by operator.", details={}))
        disclosure(public)
        # A separate authentic capture can carry a different component
        # error. It neither changes the host request nor supplies output.
        changed = success.replace(b"operator.", b"stranger.")
        other = replace(captured, output=changed, output_digest=sha256(changed).digest())
        alternate = evidence(o, ledger(o, other, start, traces, anchor), start, cancel)
        require(alternate["error"] == dict(cancel["reason"], message="Cancelled by stranger."),
                "component-error")
        disclosure(public)
        rejects("confirmed-read", disclosure, dict(public, error=alternate["error"]))
        if abandonment:
            rejects("anchored-proof", evidence, o, replace(data, output=changed,
                    output_digest=other.output_digest), start, cancel)
        foreign = host.replace(b"operator.", b"stranger.")
        rejects("cancel-link", evidence, o, replace(data, host=foreign, host_digest=sha256(foreign).digest()),
                start, cancel)
        for kind, reason in [("protocol-failed", "insufficient"), ("failed", "crossed")]:
            output = log + packets[kind.encode()]
            wrong = replace(data, output=output, output_digest=sha256(output).digest())
            rejects(reason, evidence, replace(o, terminal=kind), wrong, start, cancel)
        for reason, patch in [
            ("host-count", dict(host=packets[b"start"])),
            ("host-count", dict(host=host + packets[b"cancel"])),
            ("cancel-link", dict(host=host.replace(b"operator.", b"stranger."))),
            ("start-link", dict(host=host.replace(b"generation-1", b"generation-2"))),
            ("start-link", dict(host=host.replace(b'"input":1', b'"input":2'))),
            ("short-body", dict(host=host[:-1])),
            ("intent", dict(request_attempt=ids["direct-attempt-1"])),
            ("delivery", dict(written=len(host) - 1)),
            ("delivery", dict(written=None)),
            ("frame-bytes", dict(host_digest=sha256(host[4:]).digest())),
            ("frame-bytes", dict(output=success.replace(b"cleanup", b"changed"))),
            ("frame-bytes", dict(output=success.replace(b"operator.", b"stranger."))),
            ("attempt", dict(output=success.replace(ids["write-attempt"].encode(),
                                                     ids["direct-attempt-1"].encode()))),
        ]:
            rejects(reason, evidence, o, replace(data, **patch), start, cancel)


def traffic(o, start, cancel):
    """Build bounded synthetic packets, separate from both clock observations."""
    common = {k: start[k] for k in ("attemptId", "protocol", "protocolVersion")}
    host = frame(canonical(start))
    if "C" in o.order:
        host += frame(canonical(cancel))
    logs = []
    if "L" in o.order:
        logs.append(dict(common, type="log", level="info", sequence=1, message="ok", fields={}))
    terminal = dict(common, type=o.terminal, sequence=len(logs) + 1)
    if o.terminal == "completed":
        terminal["result"] = 1
    elif o.terminal == "cancelled":
        terminal["error"] = cancel["reason"]
    else:
        terminal["error"] = dict(code="bad", name="Test", message="no", details={})
    output = b"".join(frame(canonical(body)) for body in logs + [terminal])
    data = capture(host, output, logs, start["attemptId"] if "R" in o.order else None)
    request = request_link(start, cancel, o.wall["R"]) if "R" in o.order else None
    return replace(data, abandoned_request=request if o.before("R", "A") else None,
                   guard_request=request if "G" in o.order else None)


def check_effect_proof(ids, traces, probe):
    # Bind the ordinary request to local save, not M1 capture. A fresh
    # transcript hash and even an exact abandonment anchor cannot cure it.
    start, cancel = bindings(ids, False)
    common = {k: start[k] for k in ("attemptId", "protocol", "protocolVersion")}
    host = frame(canonical(start))
    for trial, kind, fields in (
        ("effect-request", "completed", dict(result=1)),
        ("effect-request-failed", "failed", dict(error=probe["failures"]["error"])),
    ):
        first = probe["malformed"]["trials"][trial]["prependBody"]
        request = frame(canonical(dict(first, attemptId=start["attemptId"])))
        terminal = dict(common, type=kind, **fields)
        valid = capture(host, frame(canonical(dict(terminal, sequence=1))), [], None)
        invalid = capture(host, request + frame(canonical(dict(terminal, sequence=2))), [], None)
        for loss, anchor in (("", None), ("A103:13", 4)):
            order = observe("-", kind, f"S90:0 B91:1 T99:9 {loss} K200:110".split())
            evidence(order, ledger(order, valid, start, traces, anchor), start, cancel)
            rejects("type", evidence, order, ledger(order, invalid, start, traces, anchor), start, cancel)


def check_proofs(ids, probe):
    traces = histories()
    check_cancel_bytes(ids, traces)
    check_effect_proof(ids, traces, probe)
    cases = set()
    for row in (LOCAL / "orders.raw").read_text().splitlines():
        name, deadline, kind, physical, proof, *marks = row.split()
        require(name not in cases, "duplicate-order")
        cases.add(name)
        anchor = int(marks.pop(0)[1:]) if marks[0].startswith("U") else None
        o = observe(deadline, kind, marks)
        start, cancel = bindings(ids, o.deadline is not None)
        data = ledger(o, traffic(o, start, cancel), start, traces, anchor)
        if physical != "ok":
            require(proof == "-", "invalid-physical-proof")
            rejects(physical, wire, o)
            rejects(physical, evidence, o, data, start, cancel)
            continue
        wire(o)
        if proof not in ("COMPLETED", "FAILED", "CANCELLED"):
            rejects(proof, evidence, o, data, start, cancel)
            if proof == "log-commit":
                rejects(proof, evidence, o, replace(data, sink="readback"), start, cancel)
            continue
        evidence(o, data, start, cancel)
        allowed = {"COMPLETED": ("completed",), "CANCELLED": ("cancelled",),
                   "FAILED": ("failed", "protocol-failed", "deadline-exceeded")}
        require(kind in allowed[proof], "invocation-terminal")
        for patch in (dict(group_exited=False), dict(exit_code=1), dict(stdout_ended=False),
                       dict(reporter_stopped=False), dict(live_helper_at_exit=True)):
            rejects("stopped-group", evidence, o, replace(data, **patch), start, cancel)
        rejects("journal", evidence, replace(o, order=""), data, start, cancel)
        rejects("start-deadline", evidence, replace(o, deadline=101), data, start, cancel)
        if data.resolution is not None:
            rejects("anchored-proof", evidence, o, replace(data, history=()), start, cancel)
            rejects("anchored-proof", evidence, o, replace(data, resolution=None), start, cancel)
            for patch in (dict(uncertainty=data.resolution.uncertainty + 1), dict(epoch=2),
                          dict(previous_head=data.resolution.previous_head - 1),
                          dict(abandoned_at=o.wall["A"] + 1), dict(attempt=ids["direct-attempt-2"]),
                          dict(fence="other"), dict(host_digest=b""), dict(output_digest=b"")):
                bad = replace(data.resolution, **patch)
                rejects("anchored-proof", evidence, o, replace(data, resolution=bad), start, cancel)
        if o.before("A", "R"):
            backfill = request_link(start, cancel, o.wall["R"])
            rejects("abandoned-request", evidence, o, replace(data, abandoned_request=backfill), start, cancel)
        for field, reason in (("abandoned_request", "abandoned-request"), ("guard_request", "relay")):
            original = getattr(data, field)
            if original is not None:
                for bad in (None, original.replace(b"operator.", b"stranger."),
                            original.replace(b"generation-1", b"generation-2")):
                    rejects(reason, evidence, o, replace(data, **{field: bad}), start, cancel)
        if data.retained_logs:
            evidence(o, replace(data, sink="readback"), start, cancel)
            for patch in (dict(sink="rejected"), dict(sink="unknown"),
                          dict(sink="readback", retained_logs=())):
                rejects("log-commit", evidence, o, replace(data, **patch), start, cancel)
    require(len(cases) == 101, "order-inventory")
    print(f"{len(cases)} ordered trials; six fixed frame bodies")
