"""Separate assertions on synthetic ordered observations and settlement claims."""

from dataclasses import dataclass, replace

from codec import canonical, decode, rejects, require
from identities import LOCAL
from wire import bodies, frame, stdout


@dataclass(frozen=True)
class Observation:
    request: int | None
    cancel: int | None
    log: int | None
    terminal: str
    observed: int | None
    abandoned: int | None
    commit: int
    deadline: int | None = 100
    timeout: int | None = 10
    group_exited: bool = True
    before_abandonment: bool = True


def wire(o):
    require(o.observed is not None, "missing-time")
    require(o.deadline == (None if o.timeout is None else 90 + o.timeout), "start-deadline")
    require(90 <= o.observed <= o.commit, "order")
    if o.log is not None:
        require(90 <= o.log <= o.observed, "order")
    if o.cancel is not None:
        require(90 <= o.cancel <= o.observed and (o.deadline is None or o.cancel < o.deadline),
                "precedence")
        require(o.observed - o.cancel < 5000, "grace")
        require(o.terminal in ("cancelled", "protocol-failed"), "crossed")
    else:
        require(o.deadline is None or o.log is None or o.log < o.deadline, "expired-log")
        if o.terminal == "deadline-exceeded":
            require(o.deadline is not None, "untimed")
            require(o.observed >= o.deadline, "early")
            require(o.observed - o.deadline < 5000, "grace")
        else:
            require(o.deadline is None or o.observed < o.deadline, "expired")
            require(o.terminal in ("completed", "failed", "protocol-failed"), "no-cancel")


def evidence(o):
    wire(o)
    require(o.group_exited, "stopped-group")
    if o.cancel is not None:
        require(o.request is not None and 90 <= o.request <= o.cancel, "intent")
        require(o.terminal != "protocol-failed", "insufficient")
    if o.abandoned is not None:
        require(o.abandoned <= o.commit, "order")
        if o.terminal == "deadline-exceeded":
            require(o.before_abandonment and o.observed <= o.abandoned, "observation")


def check_cancel_bytes(ids):
    # One synthetic branch from the same start as the lost write. Compare
    # the actual framed host traffic to independent retained facts.
    packets = {}
    for line in (LOCAL / "cancel.raw").read_bytes().splitlines():
        name, raw = line.split(b" ", 1)
        require(decode(raw)["type"] == name.decode() and name not in packets, "cancel-packet")
        packets[name] = frame(raw)
    require(len(packets) == 6, "cancel-inventory")
    common = dict(protocol="wharfie.activity", protocolVersion=1, attemptId=ids["write-attempt"])
    start = dict(common, type="start", runId=ids["run"], revisionId=ids["revision"],
                 invocationId=ids["write-invocation"], activityId="save", input=1,
                 caller=dict(metadata={}), fencingToken="fixture-epoch-2-generation-1", deadlineUnixMs=100)
    reason = dict(name="Cancelled", code="cancelled", message="Cancelled by operator.", details={})
    cancel = dict(common, type="cancel", reason=reason)

    def proof(host, output, abandoned):
        writes = [decode(raw) for raw in bodies(host)]
        require(len(writes) == 2, "host-count")
        require(canonical(writes[0]) == canonical(start), "start-link")
        require(canonical(writes[1]) == canonical(cancel), "cancel-link")
        terminal = stdout(output, start["attemptId"])
        require(terminal["sequence"] == 2, "cleanup-prefix")
        evidence(Observation(97, 98, 101, terminal["type"], 102, abandoned, 200))

    host = packets[b"start"] + packets[b"cancel"]
    log = packets[b"log"]
    success = log + packets[b"cancelled"]
    for abandoned in (None, 103):
        proof(host, success, abandoned)
        rejects("insufficient", proof, host, log + packets[b"protocol-failed"], abandoned)
        rejects("crossed", proof, host, log + packets[b"failed"], abandoned)
        rejects("host-count", proof, packets[b"start"], success, abandoned)
        rejects("host-count", proof, host + packets[b"cancel"], success, abandoned)
        rejects("cancel-link", proof, host.replace(b"operator.", b"stranger."), success, abandoned)
        rejects("start-link", proof, host.replace(b"generation-1", b"generation-2"), success, abandoned)
        rejects("start-link", proof, host.replace(b'"input":1', b'"input":2'), success, abandoned)
        rejects("short-body", proof, host[:-1], success, abandoned)
        rejects("attempt", proof, host, success.replace(ids["write-attempt"].encode(),
                                                        ids["direct-attempt-1"].encode()), abandoned)


def check_proofs(ids):
    check_cancel_bytes(ids)
    direct = Observation(97, 98, 101, "cancelled", 102, None, 200, deadline=None, timeout=None)
    evidence(direct)
    rejects("insufficient", evidence, replace(direct, terminal="protocol-failed"))
    rejects("untimed", evidence, replace(direct, terminal="deadline-exceeded", cancel=None))

    def time(text):
        return None if text == "-" else int(text)

    cases = set()
    for row in (LOCAL / "orders.raw").read_text().splitlines():
        name, request, cancel, log, kind, arrival, abandoned, commit, physical, proof = row.split()
        require(name not in cases, "duplicate-order")
        cases.add(name)
        o = Observation(time(request), time(cancel), time(log), kind,
                        time(arrival), time(abandoned), int(commit))
        if physical != "ok":
            require(proof == "-", "invalid-physical-proof")
            rejects(physical, wire, o)
            rejects(physical, evidence, o)
            continue
        wire(o)
        if proof not in ("COMPLETED", "FAILED", "CANCELLED"):
            rejects(proof, evidence, o)
            continue
        evidence(o)
        allowed = {"COMPLETED": ("completed",), "CANCELLED": ("cancelled",),
                   "FAILED": ("failed", "protocol-failed", "deadline-exceeded")}
        require(kind in allowed[proof], "invocation-terminal")
        rejects("stopped-group", evidence, replace(o, group_exited=False))
        rejects("start-deadline", evidence, replace(o, deadline=o.commit + 10))
        if kind == "deadline-exceeded" and o.abandoned is not None:
            rejects("observation", evidence, replace(o, before_abandonment=False))
    require(len(cases) == 35, "order-inventory")
