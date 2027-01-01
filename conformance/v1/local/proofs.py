"""Separate assertions on synthetic ordered observations and settlement claims."""

from dataclasses import dataclass, replace

from codec import rejects, require
from identities import LOCAL


@dataclass(frozen=True)
class Observation:
    request: int | None
    cancel: int | None
    log: int | None
    terminal: str
    observed: int | None
    abandoned: int | None
    commit: int
    deadline: int = 100
    exact_reason: bool = True
    group_exited: bool = True
    before_abandonment: bool = True


def wire(o):
    require(o.observed is not None, "missing-time")
    require(o.deadline == 90 + 10, "start-deadline")
    require(90 <= o.observed <= o.commit, "order")
    if o.log is not None:
        require(90 <= o.log <= o.observed, "order")
    if o.cancel is not None:
        require(90 <= o.cancel <= o.observed and o.cancel < o.deadline, "precedence")
        require(o.observed - o.cancel < 5000, "grace")
        require(o.terminal in ("cancelled", "protocol-failed"), "crossed")
    else:
        require(o.log is None or o.log < o.deadline, "expired-log")
        if o.terminal == "deadline-exceeded":
            require(o.observed >= o.deadline, "early")
            require(o.observed - o.deadline < 5000, "grace")
        else:
            require(o.observed < o.deadline, "expired")
            require(o.terminal in ("completed", "failed", "protocol-failed"), "no-cancel")


def evidence(o):
    wire(o)
    require(o.group_exited, "stopped-group")
    if o.cancel is not None:
        require(o.request is not None and 90 <= o.request <= o.cancel, "intent")
        require(o.exact_reason, "reason")
        require(o.terminal != "protocol-failed", "insufficient")
    if o.abandoned is not None:
        require(o.abandoned <= o.commit, "order")
        if o.terminal == "deadline-exceeded":
            require(o.before_abandonment and o.observed <= o.abandoned, "observation")


def check_proofs():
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
        if kind == "cancelled":
            rejects("reason", evidence, replace(o, exact_reason=False))
        if kind == "deadline-exceeded" and o.abandoned is not None:
            rejects("observation", evidence, replace(o, before_abandonment=False))
    require(len(cases) == 35, "order-inventory")
