"""Check a fixed response-loss history, including the immutable/current split."""

from codec import canonical, decode, rejects, require
from identities import LOCAL
from values import triplet


def match(actual, expected):
    # Comparing exact typed JSON also rejects bool/int aliases and private extras.
    require(canonical(actual) == canonical(expected), "receipt-shape")


def check_receipts(ids):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["run"])
    waiting = dict(stepId="wait", stepIndex=0, status="WAITING", runStatus="RUNNING",
                   invocationStatus=None, disposition="TIMER_WAITING")
    blocked = dict(stepId="write", stepIndex=2, status="UNCERTAIN", runStatus="BLOCKED",
                   invocationStatus="UNCERTAIN", disposition="ACTIVITY_UNCERTAIN")
    creation = dict(schemaVersion=2, kind="wharfie.portable.start", scope=scope,
                    name="print", workflowId="publish")
    expected = {
        "admit": dict(creation, current=waiting, replayed=False),
        "replay": dict(creation, current=blocked, replayed=True),
        "delivery": dict(schemaVersion=2, kind="wharfie.portable.signal", scope=scope,
                         name="print", signalId="go", deliveryId="early", outcome="REJECTED",
                         reason="early-signal", replayed=True, current=blocked),
        "output": dict(schemaVersion=2, kind="wharfie.portable.output", scope=scope,
                       authority="none", authoritative=False, integrity=dict(verified=True),
                       disclosure="application-sensitive-unredacted",
                       snapshot=dict(runKind="workflow", status="BLOCKED", lastSequence=7),
                       outputs=[dict(stepId="wait", stepIndex=0, value=dict(
                           scheduledAt=80, dueAt=85, firedAt=85)),
                                dict(stepId="go", stepIndex=1, value=1)], terminal=None),
    }
    for line in (LOCAL / "receipts.raw").read_bytes().splitlines():
        name, raw = line.split(b" ", 1)
        target = expected.pop(name.decode())
        actual = decode(raw)
        match(actual, target)
        rejects("receipt-shape", match, dict(actual, fence="secret"), target)
        if name == b"replay":
            for patch in [dict(replayed=1), dict(replayed=False), dict(attempt=None),
                          dict(current=waiting), dict(current=dict(blocked, runStatus="UNCERTAIN")),
                          dict(scope=dict(scope, runId=ids["direct-run"]))]:
                rejects("receipt-shape", match, dict(actual, **patch), target)
        if name == b"delivery":
            rejects("receipt-shape", match, dict(actual, reason="late-signal"), target)
        if name == b"output":
            rejects("receipt-shape", match, dict(actual, outputs=actual["outputs"][:1]), target)
            rejects("receipt-shape", match, dict(actual, authoritative=True), target)
    require(not expected, "receipt-inventory")

    def page_size(token):
        require(token.isascii() and token.isdecimal() and 1 <= int(token) <= 100
                and not token.startswith("0"), "page-size")

    triplet(100, "page-size", lambda n: page_size(str(n)))
    for token in ("0", "01", "+1"):
        rejects("page-size", page_size, token)
