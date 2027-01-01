"""Focused public/committed observation pairs, not an engine or a scheduler."""

from hashlib import sha256

from bounds import instant, signal
from codec import SAFE, canonical, decode, rejects, require
from identities import LOCAL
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
            require("+" not in commit or commit in ("TIMER_FIRED+CLAIMED", "TIMER_FIRED+CLAIMED+STARTED"),
                    "atomic")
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
    require(len(traces) == 21, "event-inventory")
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
    require(traces["fire-claim"] == traces["fire-start"][:-1], "combined-claim")
    require(traces["claim-takeover"] == [
        (1, 1, "ADMITTED"), (2, 2, "CLAIMED"), (3, 3, "STARTED"), (4, 4, "COMPLETED"),
        (5, 5, "TIMER_FIRED"), (6, 5, "CLAIMED"), (7, 6, "ABANDONED:unstarted"),
        (8, 7, "CLAIMED"), (9, 8, "STARTED"), (10, 9, "COMPLETED")], "claim-takeover")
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
    for name, old in (("fire-wins", 1), ("signal-wins", 2), ("fire-claim", 1), ("fire-start", 1)):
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


def check_observations(manifest, schedules):
    def authority(state, epoch, session):
        digest = sha256(session).hexdigest() if session else None
        return dict(state=state, epoch=epoch, sessionDigest=digest)

    # Offline admission commits and releases in one transaction. It never
    # borrows its provenance from the worker that subsequently claims.
    admitting = authority("ACTIVE", 1, b"admitting")
    offline = authority("IDLE", 1, None)
    first = authority("ACTIVE", 2, b"first")
    replacement = authority("ACTIVE", 3, b"next")
    idle = authority("IDLE", 3, None)

    def check(refusal, takeover, drain, released):
        require(refusal == first and takeover["epoch"] == first["epoch"] + 1
                and takeover["sessionDigest"] not in (None, admitting["sessionDigest"], first["sessionDigest"])
                and drain == dict(takeover, state="DRAINING") and released == idle, "authority-session")

    drain = dict(replacement, state="DRAINING")
    check(first, replacement, drain, idle)
    rejects("authority-session", check, authority("ACTIVE", 2, b"other"), replacement, drain, idle)
    rejects("authority-session", check, first, dict(first, epoch=3), dict(first, epoch=3, state="DRAINING"), idle)
    rejects("authority-session", check, first, replacement, authority("DRAINING", 3, b"new"), idle)
    rejects("authority-session", check, first, replacement, drain, dict(drain, state="IDLE"))

    def receipt(owner):
        return dict(admissionEpoch=owner["epoch"], admissionSessionDigest=owner["sessionDigest"])

    def provenance(original, current, stored):
        require(original["sessionDigest"] and stored == receipt(original), "projection")
        if current["state"] != "IDLE":
            require((current["epoch"] == original["epoch"]) ==
                    (current["sessionDigest"] == stored["admissionSessionDigest"]), "projection")

    for owner, initial in ((admitting, offline), (first, first)):
        for current in (initial, first, replacement, drain, idle):
            provenance(owner, current, receipt(owner))
            rejects("projection", provenance, owner, current, receipt(idle))
            rejects("projection", provenance, owner, current,
                    dict(receipt(owner), admissionSessionDigest=replacement["sessionDigest"]))
    rejects("projection", provenance, admitting, offline, receipt(offline))
    rejects("projection", provenance, admitting, first, receipt(first))

    # One judge cell, three separate snapshots. Keep the attempt, verified
    # terminal and initial receipt independent of the field being mutated.
    projection = manifest["projection"]
    drift = projection["controls"]["projection-drift"]
    def compare(stored, owner, status, terminal=None):
        provenance(admitting, owner, stored["receipt"])
        require(stored["invocations"][0]["generation"] == stored["attempts"][0]["generation"],
                "projection")
        disposition = projection["disposition"][status]
        require(stored["cursor"]["disposition"] == (disposition[terminal] if terminal else disposition),
                "projection")

    snapshots = {
        "timer-replay-01/before/wait-committed": (first, "WAITING", None, "TIMER_WAITING"),
        "wire-01/protocol-failed/inspect-failed": (first, "FAILED", "protocol-failed", "PROTOCOL_FAILED"),
        "timer-replay-01/before/await-terminal": (replacement, "COMPLETED", None, "COMPLETED"),
    }
    require(drift["assertion"] == "projection", "drift-assertion")
    for probe in drift["subprobes"]:
        owner, status, terminal, disposition = snapshots.pop(probe["at"])
        stored = dict(receipt=receipt(admitting), invocations=[dict(generation=1)],
                      attempts=[dict(generation=1)], cursor=dict(disposition=disposition))
        compare(stored, owner, status, terminal)
        record, key = probe["field"].split(".")
        target = stored["invocations"][0] if record == "invocations[0]" else stored[record]
        bindings = {"original-admission": admitting["sessionDigest"], "authority.sessionDigest": owner["sessionDigest"]}
        require(target[key] == bindings.get(probe["from"], probe["from"]), "drift-source")
        target[key] = bindings.get(probe["to"], probe["to"])
        rejects("projection", compare, stored, owner, status, terminal)
    require(not snapshots, "drift-inventory")

    probe = schedules["probes"]["drain-01"]["interrupted"]
    order = schedules["cuts"]["drain-01"]["interrupted"]
    require(order[:10] == ["@ready", "takeover-idle", "inspect-ready", "hold-entry", "worker",
                           "await-entry", "takeover-older", "inspect-held", "drain-older", "inspect-held"],
            "drain-order")
    require(probe["expect"] == dict(exit=4, stderr="STALE_EPOCH\n", stdout="",
                                    unchanged=["inspect", "snapshot", "journals", "activity-group"]),
            "drain-refusal")
    for name, owner, head in (("takeover-idle", offline, 1), ("takeover-older", first, 3),
                              ("drain-older", first, 3)):
        command = name.split("-")[0]
        require(probe["refusals"][name] == dict(command=command, epoch=1, state=owner["state"],
                                                currentEpoch=owner["epoch"], head=head), "drain-cut")
        argv = ["1" if arg == "E" else arg for arg in manifest["commands"][command]]
        require(argv == (["wharfie", "drain", "--epoch", "1", "--json"] if command == "drain" else
                         ["wharfie", "worker", "--slots", "1", "--takeover", "1", "--json"]), "drain-argv")
        provenance(admitting, owner, receipt(admitting))

    check_dispatch(manifest)


def check_dispatch(manifest):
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
