"""Focused public/committed observation pairs, not an engine or a scheduler."""

from hashlib import sha256

from bounds import instant, signal
from codec import SAFE, canonical, decode, rejects, require
from identities import LOCAL, M1, chain
from receipts import match
from values import descriptor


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
        decision = None
        for tx, commit in enumerate(commits, 1):
            require("+" not in commit or commit in ("TIMER_FIRED+CLAIMED", "TIMER_FIRED+CLAIMED+STARTED"),
                    "atomic")
            for event in commit.split("+"):
                seq = len(rows) + 1
                if event.startswith("CANCEL_DECIDED:"):
                    require(decision is None and (event == "CANCEL_DECIDED:FENCED") == (anchor is not None),
                            "intent-order")
                    decision = event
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
    require(len(traces) == 24, "event-inventory")
    return traces


def check_history(traces, stops):
    documents = dict(line.split(b" ", 1) for line in (LOCAL / "receipts.raw").read_bytes().splitlines())
    blocked = traces["blocked"]
    require(decode(documents[b"output"])["snapshot"]["lastSequence"] == len(blocked), "output-head")
    require(traces["fenced"] == blocked + [(8, 8, "SIGNAL_REJECTED"), (9, 9, "CANCEL_DECIDED:FENCED")]
            and traces["resolved"][:-1] == traces["fenced"]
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
        "direct-blocked": ["CLAIMED", "STARTED", "ABANDONED:started"],
        "direct-requested": ["CLAIMED", "STARTED", "CANCEL_DECIDED:REQUESTED", "ABANDONED:started"],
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

        # A changed numeric spelling cannot turn replay into a conflict
        # or cause a second lookup, even for a retained rejection.
        for delivery, first, replay in (
            ("order", (M1 / "vectors/order.raw").read_bytes(), (M1 / "vectors/order-equivalent.raw").read_bytes()),
            ("literal", b"[1,100,1.5]", b"[1.0,1e2,1.50]"),
        ):
            saved["paper", "signal", delivery] = (canonical(dict(original, value=signal(first))), decision)
            require(lookup(delivery, "print", replay) == decision, "decision")
            rejects("CONFLICT", lookup, delivery, "print", b"[1,100,1.51]")
            require(lookups == ["missing", "single"], "key-before-target")


def check_signal_order():
    # Independent plan variant: a and b are adjacent waits, then an unsafe
    # activity, then c. Classify against the original head, never replay time.
    steps = [("signal", "a"), ("signal", "b"), ("activity", "write"), ("signal", "c")]
    declared = {key: i for i, (kind, key) in enumerate(steps) if kind == "signal"}

    def verify(index, run, disposition, signal_id, observed):
        waiting = disposition == "SIGNAL_WAITING"
        if run == "RUNNING" and waiting and steps[index] == ("signal", signal_id):
            expected = "ACCEPTED"
        elif signal_id not in declared or waiting:
            expected = "unexpected-signal"
        elif run != "RUNNING" or declared[signal_id] <= index:
            expected = "late-signal"
        else:
            expected = "early-signal"
        require(observed == expected, "delivery-once")

    answers = ("ACCEPTED", "unexpected-signal", "early-signal", "late-signal")
    for index, run, disposition, sent, expected in [
        (1, "RUNNING", "SIGNAL_WAITING", "b", "ACCEPTED"),
        (1, "RUNNING", "SIGNAL_WAITING", "a", "unexpected-signal"),
        (1, "RUNNING", "SIGNAL_WAITING", "c", "unexpected-signal"),
        (2, "RUNNING", "ACTIVITY_RUNNING", "a", "late-signal"),
        (2, "RUNNING", "ACTIVITY_RUNNING", "c", "early-signal"),
        (2, "BLOCKED", "ACTIVITY_UNCERTAIN", "c", "late-signal"),
        (2, "BLOCKED", "ACTIVITY_UNCERTAIN", "other", "unexpected-signal"),
        (2, "CANCELLED", "CANCELLED", "c", "late-signal"),
        (3, "COMPLETED", "COMPLETED", "c", "late-signal"),
        (3, "COMPLETED", "COMPLETED", "write", "unexpected-signal"),
    ]:
        verify(index, run, disposition, sent, expected)
        for bad in answers:
            if bad != expected:
                rejects("delivery-once", verify, index, run, disposition, sent, bad)


def check_cancel_keys(ids, traces, stops):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["run"])
    blocked = dict(stepId="write", stepIndex=2, status="UNCERTAIN", runStatus="BLOCKED",
                   invocationStatus="UNCERTAIN", disposition="ACTIVITY_UNCERTAIN")
    for name, seq, outcome in (("fenced", 9, "FENCED"), ("requested", 7, "REQUESTED")):
        rows = traces[name]
        decisions = [(i, event.split(":")[1]) for i, _, event in rows if event.startswith("CANCEL_DECIDED:")]
        require(decisions == [(seq, outcome)], "intent-order")
        saved = {"stop": ("print", "local", decisions[0])}

        def lookup(key, target="print", actor="local"):
            if key in saved:
                run, principal, (_, decision) = saved[key]
                require((target, actor) == (run, principal), "CONFLICT")
                return dict(schemaVersion=2, kind="wharfie.portable.cancel", scope=scope, requestId=key,
                            outcome=decision, replayed=True, current=blocked)
            # A previous decision takes precedence over eligibility to
            # create a *first* continuation fence on blocked work.
            require(not decisions, "CONFLICT")

        replay = lookup("stop")
        expected = dict(exit=0, stderr="", document=replay, head=len(rows), deliveries=0, epochDelta=0)
        actual = stops.pop(name + "-replay")
        match(actual, expected)
        for patch in (dict(replayed=False), dict(outcome="CANCELLED"), dict(current=None)):
            rejects("receipt-shape", match, dict(actual, document=dict(replay, **patch)), expected)
        rejects("CONFLICT", lookup, "stop", "missing")
        rejects("CONFLICT", lookup, "stop", "print", "other")
        rejects("CONFLICT", lookup, "second")
        conflict = dict(exit=4, stderr="CONFLICT\n", stdout="", requestStored=False,
                        head=len(rows), deliveries=0, epochDelta=0)
        actual = stops.pop(name + "-new")
        match(actual, conflict)
        for patch in (dict(exit=0), dict(stdout="{}\n"), dict(requestStored=True),
                      dict(head=len(rows) + 1), dict(deliveries=1), dict(epochDelta=1)):
            rejects("receipt-shape", match, dict(actual, **patch), conflict)


def check_stops(ids, traces, stops):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["direct-run"])
    current = dict(stepId="save", stepIndex=0, status="READY", runStatus="RUNNING",
                   invocationStatus="RUNNABLE", disposition="ACTIVITY_RUNNABLE")
    held = dict(schemaVersion=2, kind="wharfie.portable.run", scope=scope, current=current,
                name="single", activityId="save", attempt=None, replayed=False)
    resumed = dict(schemaVersion=2, kind="wharfie.portable.resume", scope=scope,
                   current=current, attempt=None)
    idle = dict(state="IDLE", epoch=4, sessionDigest=None)
    rejects("sum", instant, SAFE - 4, 5)
    initial = dict(exit=2, stderr="LIMIT\n", document=None, authority=dict(idle, epoch=3),
                   head=0, work=[], generation=0, hold=None, releases=0)
    match(stops.pop("initial-limit"), initial)

    # A fresh root with publish reduced to a single timed literal step
    # rotates the revision, but the workflow name key still yields ids["run"].
    doc = decode((LOCAL / "descriptor.raw").read_bytes())
    plan = doc["contract"]["workflows"]["publish"]
    plan["steps"] = [dict(plan["steps"][2], input=dict(kind="literal", value=1))]
    descriptor(canonical(doc))
    variant = {row["name"]: row["id"] for row, _ in chain(doc, "publish", "print")}
    require(variant["revision"] != ids["revision"] and variant["run"] == ids["run"], "timed-revision")
    abandoned = dict(generation=1, status="ABANDONED")
    timed = dict(schemaVersion=2, kind="wharfie.portable.run", name="print", workflowId="publish",
                 scope=dict(scope, revisionId=variant["revision"], runId=ids["run"]), replayed=False,
                 current=dict(current, stepId="write"), attempt=abandoned)
    retry = dict(resumed, scope=dict(scope, runId=ids["run"]),
                 current=dict(current, stepId="write", stepIndex=2), attempt=abandoned)
    for name, document in (("held", held), ("resume-held", resumed), ("overflow", timed),
                           ("resume-overflow", retry)):
        events = [row[2] for row in traces["held" if name == "resume-held" else name]]
        if document["attempt"] is None:
            require(events == ["ADMITTED"], "unclaimed")
            generation, holder = 0, ids["write-attempt"]
        else:
            rejects("sum", instant, SAFE - 9, 10)
            before = ["ADMITTED"] if name == "overflow" else ["ADMITTED", "TIMER_FIRED", "SIGNAL_ACCEPTED"]
            require(events == before + ["CLAIMED", "ABANDONED:unstarted"], "unstarted")
            generation, holder = 1, None
        expected = dict(exit=1, stderr="IN_PROGRESS\n", document=document, generation=generation,
                        hold=holder, authority=idle, work=["ACTIVITY"], head=len(events), releases=0)
        actual = stops.pop(name)
        if name == "overflow":
            binding = actual["document"]["scope"]
            require(binding["revisionId"] == "@timed", "timed-revision")
            binding["revisionId"] = variant["revision"]
        match(actual, expected)
        for patch in (dict(work=[]), dict(work=["RECOVERY"]), dict(authority=dict(idle, state="ACTIVE")),
                      dict(hold="new"), dict(generation=2), dict(releases=1), dict(head=len(events) + 1),
                      dict(document=None), dict(exit=0), dict(stderr="LIMIT\n"),
                      dict(document=None, exit=2, stderr="LIMIT\n")):
            rejects("receipt-shape", match, dict(actual, **patch), expected)
        if generation:
            for bad in (None, dict(abandoned, generation=2), dict(abandoned, status="STARTED")):
                rejects("receipt-shape", match, dict(actual, document=dict(document, attempt=bad)), expected)

    # Local-v1 proposed cancelled prefix, not a legacy reader expectation.
    for name, suffix in {
        "nonfinal": ["CANCEL_DECIDED:REQUESTED", "COMPLETED"],
        "nonfinal-recovered": ["ABANDONED:started", "CANCEL_DECIDED:FENCED", "RECONCILED:4"],
        "nonfinal-prior": ["CANCEL_DECIDED:REQUESTED", "SIGNAL_REJECTED", "ABANDONED:started",
                           "RECONCILED:6"],
    }.items():
        rows = traces[name]
        events = ["ADMITTED", "CLAIMED", "STARTED", *suffix]

        def check_prefix(history, output):
            require(history == [(i, i, event) for i, event in enumerate(events, 1)], "intent-order")
            match(output, expected)

        prefix = [dict(stepIndex=0, stepId="p", value=1)]
        snapshot = dict(status="CANCELLED", runKind="workflow", lastSequence=len(events))
        expected = dict(snapshot=snapshot, outputs=prefix, terminal=dict(type="cancelled", error=dict(
            code="cancelled", name="Cancelled", message="Cancelled by operator.", details={})))
        actual = stops.pop(name)
        check_prefix(rows, actual)
        missing = [(i, tx, "SIGNAL_REJECTED" if event.startswith("CANCEL_DECIDED:") else event)
                   for i, tx, event in rows]
        rejects("intent-order", check_prefix, missing, actual)
        rejects("receipt-shape", check_prefix, rows, dict(actual, outputs=[]))
        rejects("receipt-shape", check_prefix, rows, dict(actual, terminal=dict(type="completed", result=1)))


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
    check_signal_order()
    check_cancel_keys(ids, traces, stops)
    check_stops(ids, traces, stops)
    require(not stops, "stop-inventory")
    print(f"{len(traces)} run histories; signal precedence, cancel replays and foreground receipts")
