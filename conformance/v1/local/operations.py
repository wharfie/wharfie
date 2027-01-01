"""Focused public/committed observation pairs, not an engine or a scheduler."""

from hashlib import sha256

from bounds import instant, signal
from codec import SAFE, canonical, decode, rejects, require
from identities import LOCAL, M1
from receipts import match


def histories():
    # Independently count decisions rather than commits, observations or
    # physical frames. The anchor survives later mutations of the head.
    traces = {}
    for line in (LOCAL / "events.raw").read_text().splitlines():
        name, last, uncertainty, *commits = line.split()
        require(name not in traces and commits[0] == "ADMITTED", "admission")
        rows = []
        anchor = None
        transition = None
        for tx, commit in enumerate(commits, 1):
            require("+" not in commit or commit == "TIMER_FIRED+CLAIMED+STARTED", "atomic")
            for event in commit.split("+"):
                seq = len(rows) + 1
                if event == "ABANDONED:started":
                    require(anchor is None and transition == "STARTED", "abandon")
                    anchor = seq
                elif event.startswith("RECONCILED:"):
                    require(anchor is not None and event == f"RECONCILED:{anchor}", "anchor")
                    anchor = None
                elif anchor is not None:
                    require(event in ("SIGNAL_REJECTED", "CANCEL_DECIDED:FENCED"), "blocked")
                elif event == "CANCEL_DECIDED:REQUESTED":
                    require(transition == "STARTED", "intent")
                elif event == "ABANDONED:unstarted":
                    require(transition == "CLAIMED", "unstarted")
                # These decisions advance the head without replacing the
                # activation, its attempt, or an outstanding uncertainty.
                if event not in ("SIGNAL_REJECTED", "CANCEL_DECIDED:REQUESTED", "CANCEL_DECIDED:FENCED"):
                    transition = event
                rows.append((seq, tx, event))
        require(last == str(len(rows)) and uncertainty == ("-" if anchor is None else str(anchor)),
                "public-sequence")
        traces[name] = rows
    require(len(traces) == 19, "event-inventory")
    return traces


def check_history(traces, stops):
    documents = dict(line.split(b" ", 1) for line in (LOCAL / "receipts.raw").read_bytes().splitlines())
    blocked = traces["blocked"]
    require(decode(documents[b"output"])["snapshot"]["lastSequence"] == len(blocked), "output-head")
    require(traces["fenced"][:7] == blocked and traces["resolved"][:-1] == traces["fenced"]
            and traces["resolved"][-1] == (10, 10, "RECONCILED:7"), "anchor")
    requested = traces["requested"]
    require(requested[:6] == blocked[:6] and requested[6:] == [
        (7, 7, "CANCEL_DECIDED:REQUESTED"), (8, 8, "SIGNAL_REJECTED"), (9, 9, "ABANDONED:started")],
        "prior-request")
    require(traces["cancel-recovered"] == requested + [
        (10, 10, "SIGNAL_REJECTED"), (11, 11, "RECONCILED:9")], "anchor")
    require(traces["fire-start"][1:] == [(2, 2, "TIMER_FIRED"), (3, 2, "CLAIMED"),
                                          (4, 2, "STARTED")], "combined-start")
    for name, events in {
        "ready-cancel": ["CANCEL_DECIDED:CANCELLED"],
        "claimed-cancel": ["CLAIMED", "CANCEL_DECIDED:CANCELLED"],
        "wait-cancel": ["CANCEL_DECIDED:CANCELLED", "SIGNAL_REJECTED"],
        "cancelled": ["CLAIMED", "STARTED", "CANCEL_DECIDED:REQUESTED", "CANCELLED"],
        "failure": ["CLAIMED", "STARTED", "FAILED"],
        "retry-unstarted": ["CLAIMED", "ABANDONED:unstarted", "CLAIMED", "STARTED", "COMPLETED"],
    }.items():
        require([row[2] for row in traces[name]] == ["ADMITTED", *events], "event-order")

    # A stale conditional cancel cannot bind the next activation or
    # consume an ID. No second event, even on a combined new start.
    for name, old in (("fire-wins", 1), ("signal-wins", 2), ("fire-start", 1)):
        winner = traces[name]
        require(winner[old][2] in ("TIMER_FIRED", "SIGNAL_ACCEPTED"), "winner")
        expected = dict(exit=4, stderr="CONFLICT\n", stdout="", head=len(winner),
                        requestStored=False, deliveries=0, epochDelta=0)
        actual = stops.pop(name)
        match(actual, expected)
        for patch in (dict(exit=0), dict(head=old), dict(requestStored=True), dict(deliveries=1),
                      dict(stdout="{}\n"), dict(epochDelta=1), dict(stderr="NOT_FOUND\n")):
            rejects("receipt-shape", match, dict(actual, **patch), expected)


def check_keys():
    # Canonicalize a valid file before comparing the application key.
    # Access the new target only when no decision exists.
    key = ("paper", "signal", "id")
    original = dict(name="print", signal="go", value=1, actor="local")
    for decision in ("ACCEPTED", "REJECTED"):
        saved = {key: (canonical(original), decision)}
        lookups = []

        def lookup(delivery, name, raw=b"1", actor="local", step="go"):
            value = signal(raw)
            requested = canonical(dict(name=name, signal=step, value=value, actor=actor))
            entry = saved.get(("paper", "signal", delivery))
            if entry:
                require(requested == entry[0], "CONFLICT")
                return entry[1]
            lookups.append(name)
            require(name != "missing", "NOT_FOUND")
            require(name != "single", "UNSUPPORTED")

        require(lookup("id", "print", b" 1.00\n") == decision, "decision")
        for target in ("missing", "single", "other"):
            rejects("CONFLICT", lookup, "id", target)
        rejects("CONFLICT", lookup, "id", "print", b"2")
        rejects("CONFLICT", lookup, "id", "print", b"1", "other")
        rejects("CONFLICT", lookup, "id", "print", b"1", "local", "other")
        rejects("duplicate", lookup, "id", "missing", b'{"x":1,"x":1}')
        require(lookups == [], "key-before-target")
        rejects("NOT_FOUND", lookup, "fresh", "missing")
        rejects("UNSUPPORTED", lookup, "fresh", "single")
        require(lookups == ["missing", "single"] and len(saved) == 1, "new-key")


def check_stops(ids, traces, stops):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["direct-run"])
    current = dict(stepId="save", stepIndex=0, status="READY", runStatus="RUNNING",
                   invocationStatus="RUNNABLE", disposition="ACTIVITY_RUNNABLE")
    held = dict(schemaVersion=2, kind="wharfie.portable.run", scope=scope, current=current,
                name="single", activityId="save", attempt=None, replayed=False)
    resumed = dict(schemaVersion=2, kind="wharfie.portable.resume", scope=scope,
                   current=current, attempt=None)
    idle = dict(state="IDLE", epoch=4, sessionDigest=None)
    for name, document in (("held", held), ("resume-held", resumed), ("overflow", None),
                           ("resume-overflow", None)):
        events = [row[2] for row in traces["held" if document else name]]
        if document:
            require(events == ["ADMITTED"], "unclaimed")
            stop = dict(exit=1, stderr="IN_PROGRESS\n", document=document, generation=0,
                        hold=ids["write-attempt"])
        else:
            rejects("sum", instant, SAFE - 9, 10)
            require(events[-2:] == ["CLAIMED", "ABANDONED:unstarted"] and "STARTED" not in events,
                    "unstarted")
            stop = dict(exit=2, stderr="LIMIT\n", document=None, generation=1, hold=None)
        expected = dict(stop, authority=idle, work=["ACTIVITY"], head=len(events), releases=0)
        actual = stops.pop(name)
        match(actual, expected)
        for patch in (dict(work=[]), dict(work=["RECOVERY"]), dict(authority=dict(idle, state="ACTIVE")),
                      dict(hold="new"), dict(generation=2), dict(releases=1), dict(head=len(events) + 1),
                      dict(document=None if document else held), dict(exit=0)):
            rejects("receipt-shape", match, dict(actual, **patch), expected)

    # Local-v1 proposed cancelled prefix, not a legacy reader expectation.
    for name in ("nonfinal", "nonfinal-recovered"):
        rows = traces[name]
        require(rows[-1][2] == ("COMPLETED" if name == "nonfinal" else "RECONCILED:4"), "settlement")
        prefix = [dict(stepIndex=0, stepId="p", value=1)]
        snapshot = dict(status="CANCELLED", runKind="workflow", lastSequence=len(rows))
        expected = dict(snapshot=snapshot, outputs=prefix, terminal=dict(type="cancelled", error=dict(
            code="cancelled", name="Cancelled", message="Cancelled by operator.", details={})))
        actual = stops.pop(name)
        match(actual, expected)
        rejects("receipt-shape", match, dict(actual, outputs=[]), expected)
        rejects("receipt-shape", match, dict(actual, terminal=dict(type="completed", result=1)), expected)


def check_authority():
    def authority(state, epoch, session):
        digest = sha256(session).hexdigest() if session else None
        return dict(state=state, epoch=epoch, sessionDigest=digest)

    first = authority("ACTIVE", 2, b"first")
    replacement = authority("ACTIVE", 3, b"next")
    idle = authority("IDLE", 3, None)

    def check(refusal, takeover, drain, released):
        require(refusal == first and takeover["epoch"] == first["epoch"] + 1
                and takeover["sessionDigest"] not in (None, first["sessionDigest"])
                and drain == dict(takeover, state="DRAINING") and released == idle, "authority-session")

    drain = dict(replacement, state="DRAINING")
    check(first, replacement, drain, idle)
    rejects("authority-session", check, authority("ACTIVE", 2, b"other"), replacement, drain, idle)
    rejects("authority-session", check, first, dict(first, epoch=3), dict(first, epoch=3, state="DRAINING"), idle)
    rejects("authority-session", check, first, replacement, authority("DRAINING", 3, b"new"), idle)
    rejects("authority-session", check, first, replacement, drain, dict(drain, state="IDLE"))

    def projection(admission, disposition):
        require(admission == first["sessionDigest"] and disposition == "PROTOCOL_FAILED", "projection")

    projection(sha256(b"first").hexdigest(), "PROTOCOL_FAILED")
    rejects("projection", projection, replacement["sessionDigest"], "PROTOCOL_FAILED")
    rejects("projection", projection, first["sessionDigest"], "FAILED")


def check_dispatch():
    manifest = decode((M1 / "timer-replay-01.json").read_bytes())
    controls = manifest["dispatch"]["controls"]
    delay = manifest["delayMs"]
    for order in ("before", "after"):
        invoke, ack, fire, start, execute = controls["dispatch-" + order]
        require(delay // 2 <= invoke <= ack <= 3 * delay // 4 if order == "before"
                else delay < invoke <= ack, "takeover-window")

        def check(f, j, x):
            require(max(delay, ack) <= f <= j <= x <= max(delay, invoke) + manifest["watchdogMs"],
                    "dispatch-window")
            require(max(0, delay - invoke) <= x - invoke < delay, "original-dispatch")

        check(fire, start, execute)
        for delta in (ack + delay - fire, invoke + delay - execute):
            rejects("original-dispatch", check, fire + delta, start + delta, execute + delta)


def check_operations(ids):
    traces = histories()
    stops = {}
    for row in (LOCAL / "stops.raw").read_bytes().splitlines():
        name, raw = row.split(b" ", 1)
        require(name.decode() not in stops, "duplicate-stop")
        stops[name.decode()] = decode(raw)
    check_history(traces, stops)
    check_keys()
    check_stops(ids, traces, stops)
    require(not stops, "stop-inventory")
    check_authority()
    check_dispatch()
