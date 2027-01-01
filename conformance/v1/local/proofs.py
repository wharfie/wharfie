"""Independently check chronology, delivery and ledger authority for each trial."""

from dataclasses import dataclass, replace
from hashlib import sha256

from codec import SAFE, canonical, decode, exact, rejects, require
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

    def samples(self, marks):
        return [[m, self.wall[m], self.ticks[m]] for m in self.order if m in marks]

    def without(self, marks):
        order = "".join(m for m in self.order if m not in marks)
        return replace(self, order=order, wall={m: self.wall[m] for m in order},
                       ticks={m: self.ticks[m] for m in order})


def observe(deadline, kind, marks):
    order = "".join(mark[0] for mark in marks)
    times = [tuple(map(int, mark[1:].split(":"))) for mark in marks]
    wall, ticks = zip(*times, strict=True)
    return Observation(None if deadline == "-" else int(deadline), kind, order,
                       dict(zip(order, wall)), dict(zip(order, ticks)))


def wire(o):
    require(set(o.order) == o.wall.keys() == o.ticks.keys() and len(o.wall) == len(o.order)
            and set(o.order) <= set("SBRGXVHACWLTK") and o.order.startswith("S")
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
    capture_digest: bytes
    journal_digest: bytes
    epoch: int = 4


@dataclass(frozen=True)
class Capture:
    """Host/guard evidence. No ledger read or future settlement time."""

    host: bytes
    output: bytes
    written: int
    host_digest: bytes
    output_digest: bytes
    capture_digest: bytes
    retained_logs: tuple
    cancel_writers: tuple
    sink: str
    guard_request: bytes | None = None
    exit_code: int = 0
    stdout_ended: bool = True
    reporter_stopped: bool = True
    group_exited: bool = True
    live_helper_at_exit: bool = False


@dataclass(frozen=True)
class Proof:
    capture: Capture
    committed_request: bytes | None
    attempt_request: bytes | None
    abandoned_request: bytes | None
    history: tuple
    journal_digest: bytes
    resolution: Resolution | None


def capture_digest(o, host_digest, output_digest):
    # Only the start binding and physical observations through T. In
    # particular neither a later R/A nor the proposed K is a guard input.
    return sha256(canonical(dict(deadline=o.deadline, terminal=o.terminal, marks=o.samples("SBGCWLT"),
                                 host=host_digest.hex(), output=output_digest.hex()))).digest()


def journal_digest(o, captured, history):
    # The independent witness interleaves those observations and authority
    # facts as they happen. Never sort by time or infer T vs A from a hash.
    return sha256(canonical(dict(capture=captured.capture_digest.hex(), marks=o.samples(o.order.removesuffix("K")),
                                 history=[list(row) for row in history]))).digest()


def capture(o, host, output, logs, writers=(), guard=None):
    host_digest, output_digest = sha256(host).digest(), sha256(output).digest()
    return Capture(host, output, len(host), host_digest, output_digest,
                   capture_digest(o, host_digest, output_digest),
                   tuple(canonical(log) for log in logs), writers, "committed", guard)


def request_link(start, cancel, at, epoch=2):
    # Synthetic observed REQUESTED record and copies. Never the oracle.
    return canonical(dict(requestId="stop", actor="local", observedAtUnixMs=at,
                          committingEpoch=epoch, runId=start["runId"], invocationId=start["invocationId"],
                          attemptId=start["attemptId"], fencingToken=start["fencingToken"],
                          reason=cancel["reason"]))


def fixed_request(direct, at, epoch):
    # Independent single/print answers from vectors.raw and the command
    # recipe. Neither the host frames nor the observed copies supply fields.
    if direct:
        run = "wfr_wLDJNQYjdAVZeIvEYNY_VjkV7huv1RHZrinCqG0hidg"
        invocation = "wfi_hrb7vzA7wxz5r9-7QGbn23-QxoWAmOVOPRH-oIIA9pY"
        attempt = "wla_3z6beXnDBhbm0zJwMPDo_FxoxME757Rg5JdVZYDjblM"
    else:
        run = "wfr_5TTLyIfwwbAuTqWWKr8TTEFHPR5-Ol_0gvU6yBbWNsE"
        invocation = "wfi_zO8GSsT0fQU9O2lstx_wUmSEHASFW--XAWz7VI14uiI"
        attempt = "wla_k7ZpIu8tZFR1hVghy3kv5wDY3p42vcDeqIINfivorTo"
    return canonical({
        "actor": "local", "requestId": "stop", "observedAtUnixMs": at, "committingEpoch": epoch,
        "runId": run, "invocationId": invocation, "attemptId": attempt,
        "fencingToken": "fixture-epoch-2-generation-1",
        "reason": {"code": "cancelled", "name": "Cancelled", "message": "Cancelled by operator.", "details": {}},
    })


def ledger(o, captured, start, cancel, traces, anchor):
    # Select the independently retained run prefix. The proposed resolution
    # supplies its own U; neither the order journal nor K can supply it.
    request = None
    if "R" in o.order and not o.before("A", "R"):
        epoch = 3 if o.before("V", "R") or o.before("H", "R") else 2
        request = request_link(start, cancel, o.wall["R"], epoch)
    history = ()
    if "A" in o.order:
        if o.deadline is None:
            name = "direct-fenced" if o.before("A", "R") else "direct-blocked"
            history = tuple(traces["direct-requested" if o.before("R", "A") else name])
        elif o.before("R", "A"):
            history = tuple(traces["cancel-recovered"][:-1])  # rejection after U, too
        else:
            history = tuple(traces["fenced" if "R" in o.order else "blocked"])
    journal = journal_digest(o, captured, history)
    resolution = None
    if anchor is not None:
        resolution = Resolution(anchor, len(history), start["attemptId"], start["fencingToken"],
                                o.wall.get("A"), captured.host_digest, captured.output_digest,
                                captured.capture_digest, journal)
    return Proof(captured, request, request, request if o.before("R", "A") else None, history, journal, resolution)


def retained_prefix(o):
    # Six fixed open histories, independent of events.raw, the proposed U
    # and the witness hash. Every event here is a separate transaction.
    direct = o.deadline is None
    events = ["ADMITTED"]
    if not direct:
        events.extend(["SIGNAL_REJECTED", "TIMER_FIRED", "SIGNAL_ACCEPTED"])
    events.extend(["CLAIMED", "STARTED"])
    if o.before("R", "A"):
        events.append("CANCEL_DECIDED:REQUESTED")
        if not direct:
            events.append("SIGNAL_REJECTED")
    events.append("ABANDONED:started")
    uncertainty = len(events)
    if not direct and "R" in o.order:
        events.append("SIGNAL_REJECTED")
    if o.before("A", "R"):
        events.append("CANCEL_DECIDED:FENCED")
    return uncertainty, tuple((i, i, event) for i, event in enumerate(events, 1))


def check_resolution(o, data, start):
    resolution = data.resolution
    require("A" in o.order and data.history and resolution is not None, "anchored-proof")
    uncertainty, expected = retained_prefix(o)
    require(exact(data.history, expected), "anchored-proof")
    binding = Resolution(uncertainty, len(expected), start["attemptId"], start["fencingToken"], o.wall["A"],
                         data.capture.host_digest, data.capture.output_digest, data.capture.capture_digest,
                         data.journal_digest, epoch=4)
    require(exact(resolution, binding), "anchored-proof")


def evidence(o, proof, start, cancel):
    wire(o)
    data = proof.capture
    writes = [decode(raw) for raw in bodies(data.host)]
    require(len(writes) == 1 + ("C" in o.order), "host-count")
    require(canonical(writes[0]) == canonical(start) and start.get("deadlineUnixMs") == o.deadline,
            "start-link")
    require(o.before("B", "T") and ("L" not in o.order or o.before("B", "L"))
            and data.written == len(data.host), "delivery")
    # V fences a live predecessor. H is an explicit acquisition from
    # dead ACTIVE, not an inference from X and not a second replacement.
    require(not o.before("X", "V") and not o.before("A", "V")
            and ("H" not in o.order or (o.before("X", "H") and "V" not in o.order
                                        and not o.before("A", "H"))), "takeover")
    loss = next((mark for mark in o.order if mark in "XVA"), None)
    request = None
    if "R" in o.order and not o.before("A", "R"):
        # A live replacement can record intent on the still-STARTED
        # generation. It cannot take over the physical writer.
        replacement = o.before("V", "R") or o.before("H", "R")
        require(not o.before("X", "R") or replacement, "intent")
        request = fixed_request(o.deadline is None, o.wall["R"], 3 if replacement else 2)
    require(exact(proof.committed_request, request) and exact(proof.attempt_request, request), "intent")
    if "C" in o.order:
        require(request is not None and o.before("R", "C"), "intent")
        require(loss is None or o.before("R", loss), "intent")
        require(o.before("B", "C") and o.before("C", "W") and o.before("W", "T"), "delivery")
        require(canonical(writes[1]) == canonical(cancel)
                and canonical(writes[1]["reason"]) == canonical(decode(request)["reason"]), "cancel-link")
    # Check every handoff, even when the terminal wins without delivery.
    # C fixes the sole writer: G cannot restart a partial owner write.
    if "G" in o.order:
        require(request is not None and o.before("R", "G") and o.before("G", "T")
                and exact(data.guard_request, request) and (not loss or o.before("G", loss))
                and ("C" not in o.order or o.before("G", "C")), "relay")
    else:
        require(data.guard_request is None and not (loss and o.before(loss, "W")), "relay")
    writer = "guard" if "G" in o.order else "owner"
    require(data.cancel_writers == ((writer,) if "C" in o.order else ()), "relay")
    require(exact(proof.abandoned_request, request if o.before("R", "A") else None), "abandoned-request")
    logs = []
    terminal = stdout(data.output, start["attemptId"], logs_out=logs)
    require(len(logs) == int("L" in o.order) and terminal["type"] == o.terminal, "frame-order")
    require(exact(data.host_digest, sha256(data.host).digest())
            and exact(data.output_digest, sha256(data.output).digest()), "frame-bytes")
    require(type(data.exit_code) is int and data.exit_code == 0 and data.stdout_ended is True
            and data.reporter_stopped is True and data.group_exited is True
            and data.live_helper_at_exit is False, "stopped-group")
    require(not (loss and o.before(loss, "L")) and data.sink in ("committed", "readback")
            and exact(data.retained_logs, tuple(canonical(log) for log in logs)), "log-commit")
    require("C" not in o.order or o.terminal != "protocol-failed", "insufficient")
    if loss:
        check_resolution(o, proof, start)
    else:
        require(exact(proof.history, ()) and proof.resolution is None, "anchored-proof")
    require(exact(data.capture_digest, capture_digest(o, data.host_digest, data.output_digest))
            and exact(proof.journal_digest, journal_digest(o, data, proof.history)), "capture-link")
    if "A" in o.order and o.terminal == "deadline-exceeded":
        require(o.before("T", "A") and o.wall["T"] <= o.wall["A"], "observation")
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


def alter_capture(proof, **changes):
    return replace(proof, capture=replace(proof.capture, **changes))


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
    for abandonment in ("", "A103:13"):
        marks = f"S90:0 B91:1 R97:7 C98:8 W99:9 L101:11 T102:12 {abandonment} K200:110".split()
        o = observe("100", "cancelled", marks)
        request = fixed_request(False, 97, 2)
        anchor = 9 if abandonment else None

        def retained(order, output):
            captured = capture(order, host, output, [accepted], ("owner",))
            return ledger(order, captured, start, cancel, traces, anchor)

        data = retained(o, success)
        terminal = evidence(o, data, start, cancel)

        def disclosure(observed):
            expected = dict(type="cancelled", error=decode(request)["reason"])
            require(canonical(observed) == canonical(expected), "confirmed-read")

        require(exact(terminal["error"], cancel["reason"]), "fixed-cancel-frame")
        public = dict(type="cancelled", error=dict(name="Cancelled", code="cancelled",
                                                  message="Cancelled by operator.", details={}))
        disclosure(public)
        # A separate authentic capture can carry a different component
        # error. It neither changes the host request nor supplies output.
        changed = success.replace(b"operator.", b"stranger.")
        other = retained(o, changed)
        alternate = evidence(o, other, start, cancel)
        require(exact(alternate["error"], dict(cancel["reason"], message="Cancelled by stranger.")),
                "component-error")
        disclosure(public)
        rejects("confirmed-read", disclosure, dict(public, error=alternate["error"]))
        stale = replace(other.capture, capture_digest=data.capture.capture_digest)
        rejects("capture-link", evidence, o, ledger(o, stale, start, cancel, traces, anchor), start, cancel)
        if abandonment:
            rejects("anchored-proof", evidence, o, replace(other, resolution=data.resolution), start, cancel)
        else:
            rejects("capture-link", evidence, o, replace(other, journal_digest=data.journal_digest), start, cancel)
        foreign = host.replace(b"operator.", b"stranger.")
        rejects("cancel-link", evidence, o, alter_capture(data, host=foreign, host_digest=sha256(foreign).digest()),
                start, cancel)
        for kind, reason in [("protocol-failed", "insufficient"), ("failed", "crossed")]:
            output = log + packets[kind.encode()]
            order = replace(o, terminal=kind)
            rejects(reason, evidence, order, retained(order, output), start, cancel)
        for reason, patch in [
            ("host-count", dict(host=packets[b"start"])),
            ("host-count", dict(host=host + packets[b"cancel"])),
            ("cancel-link", dict(host=host.replace(b"operator.", b"stranger."))),
            ("start-link", dict(host=host.replace(b"generation-1", b"generation-2"))),
            ("start-link", dict(host=host.replace(b'"input":1', b'"input":2'))),
            ("start-link", dict(host=frame(canonical(dict(start, input=True))) + packets[b"cancel"])),
            ("short-body", dict(host=host[:-1])),
            ("delivery", dict(written=len(host) - 1)),
            ("delivery", dict(written=None)),
            ("frame-bytes", dict(host_digest=sha256(host[4:]).digest())),
            ("frame-bytes", dict(output=success.replace(b"cleanup", b"changed"))),
            ("frame-bytes", dict(output=success.replace(b"operator.", b"stranger."))),
            ("attempt", dict(output=success.replace(ids["write-attempt"].encode(),
                                                     ids["direct-attempt-1"].encode()))),
        ]:
            rejects(reason, evidence, o, alter_capture(data, **patch), start, cancel)
        foreign = request.replace(start["attemptId"].encode(), ids["direct-attempt-1"].encode())
        rejects("intent", evidence, o, replace(data, attempt_request=foreign), start, cancel)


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
    # Even the late and out-of-order G mutants present a matching copy.
    guard = None
    if "G" in o.order and "R" in o.order:
        epoch = 3 if o.before("V", "R") or o.before("H", "R") else 2
        guard = request_link(start, cancel, o.wall["R"], epoch)
    writers = ("guard" if "G" in o.order else "owner",) if "C" in o.order else ()
    return capture(o, host, output, logs, writers, guard)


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
        for loss, anchor in (("", None), ("A103:13", 4)):
            order = observe("-", kind, f"S90:0 B91:1 T99:9 {loss} K200:110".split())
            valid = capture(order, host, frame(canonical(dict(terminal, sequence=1))), [])
            invalid = capture(order, host, request + frame(canonical(dict(terminal, sequence=2))), [])
            evidence(order, ledger(order, valid, start, cancel, traces, anchor), start, cancel)
            rejects("type", evidence, order, ledger(order, invalid, start, cancel, traces, anchor), start, cancel)


def delayed(o):
    return replace(o, wall=dict(o.wall, K=o.wall["K"] + 60000), ticks=dict(o.ticks, K=o.ticks["K"] + 60000))


def check_tied_orders(ids, traces, tied, accepted):
    start, cancel = bindings(ids, True)
    early, first = tied["recovered-equal"]
    late, second = tied["tie-uncertain"]
    require(early.order == "SBTAK" and late.order == "SBATK"
            and exact(early.wall, late.wall) and exact(early.ticks, late.ticks)
            and early.wall["T"] == early.wall["A"] == 101 and early.ticks["T"] == early.ticks["A"] == 11
            and exact(first.capture, second.capture)
            and exact(first.history, second.history) and first.journal_digest != second.journal_digest,
            "tie-control")
    evidence(delayed(early), first, start, cancel)
    rejects("observation", evidence, delayed(late), second, start, cancel)
    for order, own, foreign in ((early, first, second), (late, second, first)):
        # Swapping just the resolution, or presenting a new order against
        # an intact capture + resolution, must fail even in the valid direction.
        rejects("anchored-proof", evidence, order, replace(own, resolution=foreign.resolution), start, cancel)
        rejects("capture-link", evidence, order, foreign, start, cancel)

    # A later R or A is absent from the physical capture. Even a fresh
    # ledger binding cannot repair a swap *within* that capture at a tie.
    normal = accepted["before-expiry"][1].capture
    require(all(exact(normal, accepted[name][1].capture) for name in ("recovered-success", "intent-first")),
            "capture-scope")
    order, proof, _ = accepted["tie-cleanup"]
    require(order.order == "SBRCWLTK" and order.wall["W"] == order.wall["L"]
            and order.ticks["W"] == order.ticks["L"], "tie-control")
    swapped = replace(order, order="SBRCLWTK")
    fresh = ledger(swapped, proof.capture, start, cancel, traces, None)
    rejects("capture-link", evidence, swapped, fresh, start, cancel)


def check_replacements(ids, traces, accepted):
    start, cancel = bindings(ids, True)
    routes = {"replacement-intent": "SBVRTAK", "replacement-before-terminal": "SBVRATK",
              "replacement-after-death": "SBXHRTAK"}
    request = fixed_request(False, 97, 3)
    completion = dict(protocol="wharfie.activity", protocolVersion=1, type="completed",
                      attemptId=ids["write-attempt"], sequence=1, result=1)

    def verify(name, o, data, terminal):
        # The label chooses the required experiment, never the marks
        # presented by the peer. Both A/T orders are valid in isolation.
        require(o.order == routes[name] and o.deadline == 100 and o.wall["T"] == 99
                and o.wall["R"] == 97 and o.wall["A"] == (98 if name == "replacement-before-terminal" else 101)
                and (o.wall["V"] == 96 if "V" in routes[name] else (o.wall["X"], o.wall["H"]) == (95, 96)),
                "replacement-order")
        observed = stdout(data.capture.output, ids["write-attempt"])
        require(exact(data.history, retained_prefix(o)[1])
                and data.history[6] == (7, 7, "CANCEL_DECIDED:REQUESTED")
                and all(exact(copy, request) for copy in
                        (data.committed_request, data.attempt_request, data.abandoned_request))
                and data.resolution is not None and data.resolution.uncertainty == 9
                and data.resolution.previous_head == 10 and data.resolution.epoch == 4
                and exact(data.capture.cancel_writers, ()) and data.capture.guard_request is None
                and exact(data.capture.host, frame(canonical(start)))
                and canonical(observed) == canonical(terminal) == canonical(completion), "replacement-intent")

    require(routes.keys() <= accepted.keys(), "replacement-inventory")
    for name in routes:
        o, data, terminal = accepted[name]
        verify(name, o, data, terminal)
        # JSON true is a legal completed payload. Reframe it and refresh
        # both bindings so only this trial's required numeric result fails.
        output = frame(canonical(dict(terminal, result=True)))
        changed = ledger(o, capture(o, data.capture.host, output, []), start, cancel, traces, 9)
        boolean = evidence(o, changed, start, cancel)
        require(boolean["result"] is True, "boolean-control")
        rejects("replacement-intent", verify, name, o, changed, boolean)
        stale = request_link(start, cancel, 97, 2)
        wrong = replace(data, committed_request=stale, attempt_request=stale, abandoned_request=stale)
        rejects("intent", evidence, o, wrong, start, cancel)
        rejects("replacement-intent", verify, name, o, wrong, terminal)
        if "V" in routes[name]:
            # Delete V completely and rebuild a self-consistent epoch-2
            # proof. It is a valid ordinary request, never a replacement.
            missing = o.without("V")
            ordinary = ledger(missing, traffic(missing, start, cancel), start, cancel, traces, 9)
            result = evidence(missing, ordinary, start, cancel)
            rejects("replacement-order", verify, name, missing, ordinary, result)
        else:
            missing = o.without("H")
            unroutable = ledger(missing, data.capture, start, cancel, traces, 9)
            rejects("intent", evidence, missing, unroutable, start, cancel)
        for patch in (dict(uncertainty=7), dict(previous_head=9)):
            bad = replace(data, resolution=replace(data.resolution, **patch))
            rejects("replacement-intent", verify, name, o, bad, terminal)
        for other in routes:
            if other != name:
                rejects("replacement-order", verify, name, *accepted[other])

    o, data, _ = accepted["dead-active"]
    require(o.order == "SBXHTAK" and (o.wall["X"], o.wall["H"]) == (95, 96)
            and exact(data.history, tuple(traces["blocked"]))
            and data.committed_request is data.attempt_request is data.abandoned_request is None
            and data.resolution.uncertainty == 7
            and exact(data.capture, accepted["replacement-after-death"][1].capture), "dead-active")


def rebound_history(o, data, history):
    # The peer recomputes every affected binding, even for a shorter or
    # already resolved prefix. Keep the independent observation and U fixed.
    digest = journal_digest(o, data.capture, history)
    resolution = replace(data.resolution, previous_head=len(history), journal_digest=digest)
    return replace(data, history=history, resolution=resolution, journal_digest=digest)


def check_retained_histories(ids, accepted):
    for name in ("recovered-success", "recovered-fenced", "guard-relay",
                 "direct-before-fence", "direct-fenced", "direct-guard"):
        o, data, _ = accepted[name]
        start, cancel = bindings(ids, o.deadline is not None)
        history = data.history

        def refuse(rows):
            rejects("anchored-proof", evidence, o, rebound_history(o, data, rows), start, cancel)

        for i, (seq, tx, event) in enumerate(history):
            other = "TIMER_FIRED" if event == "SIGNAL_REJECTED" else "SIGNAL_REJECTED"
            for row in ((seq + 1, tx, event), (seq, tx + 1, event), (seq, tx, other)):
                refuse(history[:i] + (row,) + history[i + 1:])
        for row in ((True, 1, "ADMITTED"), (1, True, "ADMITTED")):
            refuse((row,) + history[1:])
        end = len(history) + 1
        refuse(history + ((end, end, f"RECONCILED:{data.resolution.uncertainty}"),))
        if name == "guard-relay":
            require(history[-1] == (10, 10, "SIGNAL_REJECTED") and data.resolution.uncertainty == 9,
                    "prior-resolution-control")
            refuse(history[:9] + ((10, 10, "RECONCILED:9"),))
            refuse(history[:9])
            # Valid ordinals and the same events, but a different order.
            refuse((history[0], (2, 2, "TIMER_FIRED"), (3, 3, "SIGNAL_REJECTED")) + history[3:])


def check_direct_fence(ids, traces, accepted):
    start, cancel = bindings(ids, False)
    first, blocked, _ = accepted["direct-before-fence"]
    later, fenced, _ = accepted["direct-fenced"]
    require(first.order == "SBTAK" and later.order == "SBTARK"
            and exact(blocked.history, tuple(traces["direct-blocked"])) and exact(blocked.capture, fenced.capture)
            and blocked.journal_digest != fenced.journal_digest, "capture-scope")
    for name, order in (("direct-fenced", "SBTARK"), ("direct-fenced-before-terminal", "SBARTK")):
        o, data, terminal = accepted[name]
        require(o.order == order and exact(data.history, blocked.history + ((5, 5, "CANCEL_DECIDED:FENCED"),))
                and exact(data.history, tuple(traces["direct-resolved"][:-1]))
                and data.resolution.uncertainty == 4 and data.resolution.previous_head == 5
                and data.committed_request is data.attempt_request is data.abandoned_request is None
                and exact(data.capture, blocked.capture) and terminal["type"] == "completed", "direct-fence")
        # Neither a new head nor a fresh digest can conceal a dropped or
        # relabelled fence. The decision is not an attempt request.
        for history in (blocked.history, blocked.history + ((5, 5, "SIGNAL_REJECTED"),),
                        blocked.history + ((5, 5, "CANCEL_DECIDED:REQUESTED"),),
                        tuple(traces["direct-requested"])):
            rejects("anchored-proof", evidence, o, rebound_history(o, data, history), start, cancel)
    # Retiming the post-capture decision, unlike K, changes the journal.
    shifted = replace(later, wall=dict(later.wall, R=later.wall["R"] + 1))
    rejects("capture-link", evidence, shifted, fenced, start, cancel)


def check_request_trials(ids, traces, accepted):
    # Fix R independently of the presented journal, including REQUESTED
    # without a write and the run-only FENCED decisions (no request copy).
    # Keys: direct, Unix ms, REQUESTED epoch or None.
    cases = {
        (False, 96, 2): "guard-relay guard-before-fence death-mid-entrusted takeover-mid-entrusted "
                        "death-after-write takeover-after-write takeover-before-cancel abandon-mid-entrusted "
                        "guard-unsent guard-unsent-recovered",
        (False, 97, 2): "intent-first failed protocol cancel-grace cancel-recovered tie-authorized tie-cleanup",
        (False, 98, 2): "tie-delivered tie-terminal",
        (False, 99, 2): "intent-later expiry-wins",
        (False, 101, 2): "later-request",
        (False, 97, 3): "replacement-intent replacement-before-terminal replacement-after-death",
        (True, 96, 2): "direct-guard",
        (True, 97, 2): "untimed-cancel",
        (False, 97, None): "recovered-fenced",
        (True, 97, None): "direct-fenced-before-terminal",
        (True, 102, None): "direct-fenced",
    }
    observed = {name for name, (o, _, _) in accepted.items() if "R" in o.order}
    for (direct, at, epoch), names in cases.items():
        request = None if epoch is None else fixed_request(direct, at, epoch)

        def verify(order, proof):
            require(order.deadline == (None if direct else 100) and exact(order.samples("R"), [["R", at, at - 90]])
                    and exact(proof.committed_request, request), "intent")

        for name in names.split():
            require(name in observed, "request-inventory")
            observed.remove(name)
            o, data, _ = accepted[name]
            verify(o, data)
            if name in ("guard-relay", "direct-guard", "guard-unsent-recovered", "replacement-intent",
                        "direct-fenced"):
                # A valid different R with all copies, witness and resolution
                # rebuilt passes generic proof checks but fails this schedule.
                start, cancel = bindings(ids, not direct)
                for key, clock in (("wall", o.wall), ("ticks", o.ticks)):
                    moved = replace(o, **{key: dict(clock, R=clock["R"] - 1)})
                    other = ledger(moved, traffic(moved, start, cancel), start, cancel, traces,
                                   data.resolution.uncertainty)
                    evidence(moved, other, start, cancel)
                    rejects("intent", verify, moved, other)
    require(not observed, "request-inventory")


def check_request_links(ids, o, data, start, cancel):
    direct = o.deadline is None
    covered = set()
    for field, reason in (("committed_request", "intent"), ("attempt_request", "intent"),
                          ("guard_request", "relay"), ("abandoned_request", "abandoned-request")):
        guard = field == "guard_request"
        original = getattr(data.capture if guard else data, field)
        if original is None:
            continue
        link = decode(original)
        changes = dict(requestId="next", actor="other", observedAtUnixMs=link["observedAtUnixMs"] + 1,
                       committingEpoch=3 if link["committingEpoch"] == 2 else 2,
                       runId=ids["run" if direct else "direct-run"],
                       invocationId=ids["write-invocation" if direct else "direct-invocation"],
                       attemptId=ids["direct-attempt-2"], fencingToken="fixture-epoch-2-generation-2",
                       reason=dict(link["reason"], message="Cancelled by stranger."))
        require(changes.keys() == link.keys() and all(link[k] != v for k, v in changes.items()), "link-fields")
        variants = [None, bytearray(original)]
        for key, value in changes.items():
            variants.append(canonical(dict(link, **{key: value})))
            variants.append(canonical({k: v for k, v in link.items() if k != key}))
        for patch in (dict(name="Other"), dict(code="other"), dict(details=dict(n=1))):
            variants.append(canonical(dict(link, reason=dict(link["reason"], **patch))))
        for bad in variants:
            altered = (alter_capture if guard else replace)(data, **{field: bad})
            rejects(reason, evidence, o, altered, start, cancel)
            if field == "committed_request":
                # One wrong fact shared by every copy. No disagreement
                # among the copies can stand in for checking the command.
                drift = replace(data, committed_request=bad, attempt_request=bad,
                                abandoned_request=bad if o.before("R", "A") else None)
                if "G" in o.order:
                    drift = alter_capture(drift, guard_request=bad)
                rejects("intent", evidence, o, drift, start, cancel)
        covered.add(field)
    return covered


def check_proofs(ids, probe):
    traces = histories()
    check_cancel_bytes(ids, traces)
    check_effect_proof(ids, traces, probe)
    cases = set()
    tied = {}
    accepted = {}
    coverage = {}
    for row in (LOCAL / "orders.raw").read_text().splitlines():
        name, deadline, kind, physical, proof, *marks = row.split()
        require(name not in cases, "duplicate-order")
        cases.add(name)
        anchor = int(marks.pop(0)[1:]) if marks[0].startswith("U") else None
        o = observe(deadline, kind, marks)
        start, cancel = bindings(ids, o.deadline is not None)
        data = ledger(o, traffic(o, start, cancel), start, cancel, traces, anchor)
        if name in ("recovered-equal", "tie-uncertain"):
            tied[name] = (o, data)
        if physical != "ok":
            require(proof == "-", "invalid-physical-proof")
            rejects(physical, wire, o)
            rejects(physical, evidence, o, data, start, cancel)
            continue
        wire(o)
        if proof not in ("COMPLETED", "FAILED", "CANCELLED"):
            rejects(proof, evidence, o, data, start, cancel)
            if proof == "log-commit":
                rejects(proof, evidence, o, alter_capture(data, sink="readback"), start, cancel)
            continue
        terminal = evidence(o, data, start, cancel)
        allowed = {"COMPLETED": ("completed",), "CANCELLED": ("cancelled",),
                   "FAILED": ("failed", "protocol-failed", "deadline-exceeded")}
        require(kind in allowed[proof], "invocation-terminal")
        accepted[name] = o, data, terminal
        # Same capture, same interleaving and pre-commit head, different
        # proposed K. No regeneration of any part of the proof.
        captured = data.capture
        require(captured.capture_digest == capture_digest(o.without("RXVHAK"), captured.host_digest,
                                                          captured.output_digest)
                and data.journal_digest == journal_digest(o.without("K"), captured, data.history), "capture-scope")
        require(exact(evidence(delayed(o), data, start, cancel), terminal), "delayed-resolution")
        rejects("clock", evidence, replace(o, ticks=dict(o.ticks, K=o.ticks["T"] - 1)), data, start, cancel)
        for patch in (dict(group_exited=False), dict(exit_code=1), dict(exit_code=False), dict(stdout_ended=1),
                      dict(group_exited=1), dict(reporter_stopped=1), dict(live_helper_at_exit=0),
                      dict(stdout_ended=False), dict(reporter_stopped=False), dict(live_helper_at_exit=True)):
            rejects("stopped-group", evidence, o, alter_capture(data, **patch), start, cancel)
        rejects("journal", evidence, replace(o, order=""), data, start, cancel)
        rejects("start-deadline", evidence, replace(o, deadline=101), data, start, cancel)
        for field, clock in (("wall", o.wall), ("ticks", o.ticks)):
            # Change just one valid reading, preserving order and verdict.
            shifted = replace(o, **{field: dict(clock, B=clock["S"])})
            rejects("capture-link", evidence, shifted, data, start, cancel)
        if captured.cancel_writers:
            other = "owner" if captured.cancel_writers == ("guard",) else "guard"
            for writers in ((), (other,), ("owner", "guard"), captured.cancel_writers * 2):
                rejects("relay", evidence, o, alter_capture(data, cancel_writers=writers), start, cancel)
        else:
            rejects("relay", evidence, o, alter_capture(data, cancel_writers=("guard",)), start, cancel)
        if captured.guard_request is None:
            rejects("relay", evidence, o, alter_capture(data, guard_request=request_link(start, cancel, 97)),
                    start, cancel)
        if data.resolution is not None:
            rejects("anchored-proof", evidence, o, replace(data, history=()), start, cancel)
            rejects("anchored-proof", evidence, o, replace(data, resolution=None), start, cancel)
            for patch in (dict(uncertainty=data.resolution.uncertainty + 1), dict(epoch=2),
                          dict(previous_head=data.resolution.previous_head - 1),
                          dict(abandoned_at=o.wall["A"] + 1), dict(attempt=ids["direct-attempt-2"]),
                          dict(fence="other"), dict(host_digest=b""), dict(output_digest=b""),
                          dict(capture_digest=b""), dict(journal_digest=b"")):
                bad = replace(data.resolution, **patch)
                rejects("anchored-proof", evidence, o, replace(data, resolution=bad), start, cancel)
        if o.before("A", "R"):
            backfill = request_link(start, cancel, o.wall["R"])
            rejects("intent", evidence, o, replace(data, committed_request=backfill), start, cancel)
            rejects("intent", evidence, o, replace(data, attempt_request=backfill), start, cancel)
            rejects("abandoned-request", evidence, o, replace(data, abandoned_request=backfill), start, cancel)
        coverage[name] = check_request_links(ids, o, data, start, cancel)
        if captured.retained_logs:
            evidence(o, alter_capture(data, sink="readback"), start, cancel)
            for patch in (dict(sink="rejected"), dict(sink="unknown"),
                          dict(sink="readback", retained_logs=())):
                rejects("log-commit", evidence, o, alter_capture(data, **patch), start, cancel)
    all_links = {"committed_request", "attempt_request", "guard_request", "abandoned_request"}
    for name in ("guard-relay", "direct-guard", "guard-unsent-recovered"):
        require(coverage.get(name) == all_links, "handoff-coverage")
    require(not accepted["guard-unsent-recovered"][1].capture.cancel_writers, "handoff-coverage")
    check_request_trials(ids, traces, accepted)
    print("PASS: fixed R clocks and nine fields on decision, attempt, guard and abandonment; shared drift and unsent G")
    check_replacements(ids, traces, accepted)
    print("PASS: both live V orders, V removal, duplicate A/T orders, X H replacement; JSON true rejected for 1")
    check_retained_histories(ids, accepted)
    print("PASS: six exact open prefixes; fresh witness and resolution hashes cannot hide RECONCILED:9 at 10")
    check_direct_fence(ids, traces, accepted)
    check_tied_orders(ids, traces, tied, accepted)
    print("PASS: direct U4 / FENCED 5, K-only delay, tied W/L and T/A substitutions")
    require(len(cases) == 128, "order-inventory")
    print(f"{len(cases)} ordered trials; six fixed frame bodies; nine request fields mutated independently")
