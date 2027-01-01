"""Focused public/committed observation pairs, not an engine or a scheduler."""

from hashlib import sha256

from bounds import instant, reject_locators, signal
from codec import SAFE, canonical, decode, exact, rejects, require
from identities import LOCAL, M1, answer, chain
from receipts import match
from values import descriptor


# (Head bound by the losing cancel, whole winning prefix after ADMITTED).
# Preserve both the event and the transaction ordinal at equal-sized cuts.
CANCEL_RACES = {
    "fire-wins": (1, [(2, 2, "TIMER_FIRED")]),
    "signal-wins": (2, [(2, 2, "TIMER_FIRED"), (3, 3, "SIGNAL_ACCEPTED")]),
    "claim-wins": (1, [(2, 2, "CLAIMED")]),
    "start-wins": (2, [(2, 2, "CLAIMED"), (3, 3, "STARTED")]),
    "rejection-wins": (1, [(2, 2, "SIGNAL_REJECTED")]),
    "fire-claim": (1, [(2, 2, "TIMER_FIRED"), (3, 2, "CLAIMED")]),
    "fire-start": (1, [(2, 2, "TIMER_FIRED"), (3, 2, "CLAIMED"), (4, 2, "STARTED")]),
}


def verify_winner(name, rows):
    old, suffix = CANCEL_RACES[name]
    require(exact(rows, [(1, 1, "ADMITTED"), *suffix]), "winner")
    # The losing call paused just before the entire final transaction.
    require(type(old) is int and old == max(seq for seq, tx, _ in rows if tx < rows[-1][1]), "winner")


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
        if name in CANCEL_RACES:
            verify_winner(name, rows)
        traces[name] = rows
    require(len(traces) == 29, "event-inventory")
    return traces


def check_history(ids, traces, stops):
    documents = dict(line.split(b" ", 1) for line in (LOCAL / "receipts.raw").read_bytes().splitlines())
    blocked = traces["blocked"]
    require(blocked == [(i, i, event) for i, event in enumerate((
        "ADMITTED", "SIGNAL_REJECTED", "TIMER_FIRED", "SIGNAL_ACCEPTED", "CLAIMED", "STARTED",
        "ABANDONED:started"), 1)], "blocked-prefix")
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
    require(traces["direct-fenced"] == traces["direct-blocked"] + [(5, 5, "CANCEL_DECIDED:FENCED")]
            and traces["direct-resolved"] == traces["direct-fenced"] + [(6, 6, "RECONCILED:4")], "direct-fence")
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

    check_races(ids, traces, stops)


def fire_pair(ids):
    # A fire can claim write only on a plan without the intervening go.
    # Rebuild that revision and the complete identity chain from its steps.
    doc = decode((LOCAL / "descriptor.raw").read_bytes())
    plan = doc["contract"]["workflows"]["publish"]
    wait, _, write = plan["steps"]
    plan["steps"] = [wait, dict(write, input=dict(kind="literal", value=1))]
    descriptor(canonical(doc))
    pair = {row["name"]: row["id"] for row, _ in chain(doc, "publish", "print")}
    require(pair["run"] == ids["run"] and all(pair[key] != ids[key] for key in
            ("revision", "wait-continuation", "timer", "write-continuation", "write-invocation",
             "write-attempt")), "fire-plan")
    return pair


def check_bound(bound, old, activation, winner, ids, pair):
    # The private pause observation is independent of the later conflict
    # receipt. A correct final projection cannot prove what the loser read.
    def verify(observed):
        require(isinstance(observed, dict) and type(observed.get("head")) is int and observed["head"] == old,
                "bound-head")
        require(canonical(observed) == canonical(dict(head=old, activation=activation)), "bound-activation")

    verify(bound)
    rejects("bound-head", verify, None)
    rejects("bound-head", verify, dict(activation=activation))
    for head in (True, *range(1, len(winner) + 1)):
        if type(head) is not int or head != old:
            rejects("bound-head", verify, dict(bound, head=head))
    rejects("bound-activation", verify, dict(head=old))
    other_run = answer("run", "other", dict(appId="paper", idempotencyKey="other"))[0]["id"]
    other_wait = answer("signal", "go", dict(runId=other_run, planId=ids["plan"],
                                             stepId="go", stepIndex=1))[0]["id"]
    changes = {
        "runId": (ids["run"], ids["direct-run"]), "revisionId": (ids["revision"], pair["revision"]),
        "stepId": ("go", "wait"), "stepIndex": (0, 1), "status": ("READY", "WAITING"),
        "continuationId": (ids["wait-continuation"], ids["go-continuation"]),
        "timerId": (ids["timer"], pair["timer"]), "dueAtUnixMs": (86,),
        "signalWaitId": (other_wait,), "invocationId": (ids["write-invocation"],),
        "attemptId": (ids["direct-attempt-2"],), "generation": (0, 1),
        "fence": ("fixture-epoch-2-generation-2",),
    }
    observed = bound["activation"]
    for key, value in observed.items():
        wrong = next(v for v in changes[key] if not exact(v, value))
        missing = {k: v for k, v in observed.items() if k != key}
        for bad in (missing, dict(observed, **{key: wrong})):
            rejects("bound-activation", verify, dict(bound, activation=bad))
        if type(value) is int and value in (0, 1):
            rejects("bound-activation", verify, dict(bound, activation={**observed, key: bool(value)}))


def check_races(ids, traces, stops):
    pair = fire_pair(ids)
    timer = dict(kind="TIMER", runId=ids["run"], revisionId=ids["revision"], head=2,
                 continuationId=ids["wait-continuation"], targetId=ids["timer"], dueAtUnixMs=85)
    ready = dict(kind="ACTIVITY", runId=ids["run"], revisionId=ids["revision"], head=3,
                 continuationId=ids["write-continuation"], targetId=ids["write-invocation"], dueAtUnixMs=None)
    direct = dict(kind="RECOVERY", runId=ids["direct-run"], revisionId=ids["revision"], head=2,
                  continuationId=None, targetId=ids["direct-attempt-1"], dueAtUnixMs=None)
    # Fold the expected two-step cursor independently of the template
    # expansion. Use write at index 1 and its first claim, never index 2.
    steps = [dict(id="wait", kind="timer", delayMs=5), dict(id="write", kind="activity", activity="save",
             input=dict(kind="literal", value=1), timeoutMs=10)]
    plan = dict(kind="workflowPlan", schemaVersion=1, appId="paper", workflowId="publish",
                definition=dict(steps=steps), revisionId=pair["revision"])
    position = dict(runId=ids["run"], stepId="write", stepIndex=1)
    plan_id = answer("plan", "plan", plan)[0]["id"]
    continuation = answer("continuation", "write", dict(position, planId=plan_id))[0]["id"]
    invocation = answer("invocation", "write", dict(position, activityId="save", continuationId=continuation))[0]["id"]
    attempt = answer("attempt", "write", dict(runId=ids["run"], invocationId=invocation, generation=1))[0]["id"]
    combined = dict(kind="RECOVERY", runId=ids["run"], revisionId=pair["revision"], head=3,
                    continuationId=continuation, targetId=attempt, dueAtUnixMs=None)
    wait = dict(runId=ids["run"], revisionId=ids["revision"], stepId="wait", stepIndex=0, status="WAITING",
                continuationId=ids["wait-continuation"], timerId=ids["timer"], dueAtUnixMs=85)
    go = dict(runId=ids["run"], revisionId=ids["revision"], stepId="go", stepIndex=1, status="WAITING",
              continuationId=ids["go-continuation"], signalWaitId=ids["signal"])
    single = dict(runId=ids["direct-run"], revisionId=ids["revision"], stepId="save", stepIndex=0,
                  status="READY", continuationId=None, invocationId=ids["direct-invocation"],
                  generation=0, attemptId=None, fence=None)
    claim = dict(single, status="CLAIMED", generation=1, attemptId=ids["direct-attempt-1"],
                 fence="fixture-epoch-2-generation-1")
    first = dict(runId=ids["run"], planId=plan_id, stepId="wait", stepIndex=0)
    pair_wait = dict(wait, revisionId=pair["revision"], timerId=answer("timer", "wait", first)[0]["id"],
                     continuationId=answer("continuation", "wait", first)[0]["id"])
    cuts = {
        "fire-wins": (wait, "WAITING", None),
        "signal-wins": (go, "READY", ready),
        "claim-wins": (single, "CLAIMED", direct),
        "start-wins": (claim, "STARTED", dict(direct, head=3)),
        "rejection-wins": (wait, "WAITING", timer),
        "fire-claim": (pair_wait, "CLAIMED", combined),
        "fire-start": (pair_wait, "STARTED", dict(combined, head=4)),
    }
    require(cuts.keys() == CANCEL_RACES.keys(), "race-inventory")
    double_fire = traces["signal-wins"][:-1] + [(3, 3, "TIMER_FIRED")]
    rejects("winner", verify_winner, "signal-wins", double_fire)
    for name, (old, _) in CANCEL_RACES.items():
        winner = traces[name]
        for partial in range(old + 1, len(winner)):
            # An interior sequence is neither a visible winning prefix
            # nor the end of a separate fire or claim transaction.
            rejects("winner", verify_winner, name, winner[:partial])
            split = [(seq, tx + 1 if seq > partial else tx, event) for seq, tx, event in winner]
            rejects("winner", verify_winner, name, split)
        for other in CANCEL_RACES:
            if other != name and len(traces[other]) == len(winner):
                rejects("winner", verify_winner, name, traces[other])
        activation, status, row = cuts[name]
        claimed = status in ("CLAIMED", "STARTED")
        generation = None if status == "WAITING" else int(claimed)
        hold = dict(runId=row["runId"], group="pages", attemptId=row["targetId"]) if claimed else None
        expected = dict(exit=4, stderr="CONFLICT\n", stdout="", head=len(winner), status=status,
                        requestStored=False, deliveries=0, epochDelta=0, releases=0,
                        work=[row] if row else [], generation=generation, hold=hold,
                        fence="fixture-epoch-2-generation-1" if claimed else None)
        actual = stops.pop(name)
        bound = actual.pop("bound", None)
        if name in ("fire-claim", "fire-start"):
            require(isinstance(bound, dict), "bound-head")
            before = bound.get("activation")
            require(isinstance(before, dict) and before.get("revisionId") == "@pair-revision"
                    and before.get("continuationId") == "@pair-wait" and before.get("timerId") == "@pair-timer",
                    "bound-activation")
            before.update(revisionId=pair["revision"], continuationId=pair["wait-continuation"],
                          timerId=pair["timer"])
            locator, = actual["work"]
            require(locator["revisionId"] == "@pair-revision" and locator["continuationId"] == "@pair-continuation"
                    and locator["targetId"] == actual["hold"]["attemptId"] == "@pair-attempt", "fire-plan")
            locator.update(revisionId=pair["revision"], continuationId=pair["write-continuation"],
                           targetId=pair["write-attempt"])
            actual["hold"]["attemptId"] = pair["write-attempt"]
        check_bound(bound, old, activation, winner, ids, pair)
        match(actual, expected)

        def refuse(**patch):
            rejects("receipt-shape", match, dict(actual, **patch), expected)

        for key in ("work", "generation", "hold", "fence"):
            rejects("receipt-shape", match, {k: v for k, v in actual.items() if k != key}, expected)
        if row is None:
            # Signal wait: even a single well-formed stale or premature
            # locator changes the winner. An explicit empty set is required.
            for bad in (None, [dict(timer, head=1)], [timer], [dict(ready, head=2)]):
                refuse(work=bad)
        else:
            require(row["head"] == len(winner), "winner")
            other_target = {"TIMER": pair["timer"], "ACTIVITY": pair["write-invocation"],
                            "RECOVERY": ids["direct-attempt-2"]}[row["kind"]]
            reject_locators("receipt-shape", lambda work: match(dict(actual, work=work), expected), row,
                            other_target, ids["go-continuation"])
            if name == "rejection-wins":
                refuse(work=[dict(row, targetId=ids["signal"])])
            if name in ("fire-claim", "fire-start"):
                refuse(work=[dict(timer, revisionId=pair["revision"], head=1,
                                  continuationId=pair["wait-continuation"], targetId=pair["timer"])])
                for key, value in (("revisionId", ids["revision"]), ("continuationId", ids["write-continuation"]),
                                   ("targetId", ids["write-attempt"])):
                    refuse(work=[dict(row, **{key: value})])
                refuse(work=[dict(row, targetId=ids["write-attempt"])], hold=dict(hold, attemptId=ids["write-attempt"]))
        if claimed:
            other_run = ids["run"] if row["runId"] == ids["direct-run"] else ids["direct-run"]
            for bad in (None, dict(hold, runId=other_run), dict(hold, group="other"),
                        dict(hold, attemptId=ids["direct-attempt-2"])):
                refuse(hold=bad)
        else:
            refuse(hold=dict(runId=ids["run"], group="pages", attemptId=ids["write-attempt"]))
        for bad in (None, 0, 1, 2, False, True):
            if not exact(bad, generation):
                refuse(generation=bad)
        # Keep the bound head correct. Change just the final head, then
        # just the locator head, including every partial combined prefix.
        for head in range(1, len(winner)):
            refuse(head=head)
            if row:
                refuse(work=[dict(row, head=head)])
        for patch in (dict(exit=0), dict(requestStored=True), dict(deliveries=1),
                      dict(releases=1), dict(fence=None if claimed else "unexpected"), dict(status="CANCELLED"),
                      dict(stdout="{}\n"), dict(epochDelta=1), dict(stderr="NOT_FOUND\n")):
            refuse(**patch)
    print("PASS: seven bound heads and activations; separate winner and work heads, generations, fences and pages holds")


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
        rejects("CONFLICT", lookup, "id", "print", b"true")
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


def check_holder(ids, actual, expected):
    # A contender and the holder can be different runs. Never infer the
    # holder's run from the work locator, or the group from an attempt ID.
    match(actual, expected)
    holder = expected["hold"]
    direct = holder["runId"] == ids["direct-run"]
    changes = dict(runId=ids["run" if direct else "direct-run"], group="other",
                   attemptId=ids["direct-attempt-2" if direct else "direct-attempt-1"])
    for key in ("hold", "work"):
        rejects("receipt-shape", match, {k: v for k, v in actual.items() if k != key}, expected)
    for bad in (None, holder["attemptId"]):
        rejects("receipt-shape", match, dict(actual, hold=bad), expected)
    for key, value in changes.items():
        missing = {k: v for k, v in holder.items() if k != key}
        for bad in (missing, {**holder, key: value}):
            rejects("receipt-shape", match, dict(actual, hold=bad), expected)


def check_cancel_routes(ids, traces, stops, scope, blocked):
    # Death leaves the exact epoch-2 tuple ACTIVE but unroutable. The
    # cancellation itself can never acquire epoch 3 or consume the key.
    require(traces["requested"][:6] == traces["blocked"][:6]
            and traces["requested"][5:] == [(6, 6, "STARTED"), (7, 7, "CANCEL_DECIDED:REQUESTED"),
                                            (8, 8, "SIGNAL_REJECTED"), (9, 9, "ABANDONED:started")],
            "replacement-intent")
    recovery = dict(kind="RECOVERY", runId=ids["run"], revisionId=ids["revision"], head=6,
                    continuationId=ids["write-continuation"], targetId=ids["write-attempt"], dueAtUnixMs=None)
    holder = dict(runId=ids["run"], group="pages", attemptId=ids["write-attempt"])
    retained = dict(attemptEpoch=2, generation=1, deliveries=0, epochDelta=0, hold=holder)
    refused = dict(retained, exit=4, stderr="OWNER_ACTIVE\n", stdout="", head=6, authorityMarks="X",
                   liveRouteEpoch=None, committingEpoch=None, requestStored=False, work=[recovery])
    actual = stops.pop("dead-active")
    check_holder(ids, actual, refused)
    reject_locators("receipt-shape", lambda work: match(dict(actual, work=work), refused), recovery,
                    ids["direct-attempt-1"], ids["go-continuation"])
    for patch in (dict(requestStored=True), dict(liveRouteEpoch=2), dict(committingEpoch=3),
                  dict(epochDelta=1), dict(deliveries=1), dict(head=7), dict(generation=True),
                  dict(work=[dict(recovery, head=7)]), dict(work=[dict(recovery, targetId=ids["write-invocation"])])):
        rejects("receipt-shape", match, dict(actual, **patch), refused)

    # Only a separate, explicit takeover precedes these fresh commands.
    started = dict(blocked, status="STARTED", runStatus="RUNNING", invocationStatus="RUNNING",
                   disposition="ACTIVITY_RUNNING")
    request = dict(schemaVersion=2, kind="wharfie.portable.cancel", scope=scope, requestId="stop",
                   outcome="REQUESTED", replayed=False, current=started)
    for name, marks in (("replacement-intent", "V"), ("replacement-after-death", "XH")):
        row = dict(recovery, head=7)
        expected = dict(retained, exit=0, stderr="", document=request, head=7, authorityMarks=marks,
                        liveRouteEpoch=3, committingEpoch=3, requestStored=True, work=[row])
        actual = stops.pop(name)
        check_holder(ids, actual, expected)
        reject_locators("receipt-shape", lambda work: match(dict(actual, work=work), expected), row,
                        ids["write-invocation"], ids["go-continuation"])
        for patch in (dict(liveRouteEpoch=None), dict(liveRouteEpoch=2), dict(committingEpoch=2),
                      dict(attemptEpoch=3), dict(deliveries=1), dict(head=6), dict(generation=True),
                      dict(exit=False), dict(requestStored=1), dict(document=dict(request, replayed=0)),
                      dict(authorityMarks="X"), dict(authorityMarks="XV"), dict(requestStored=False),
                      dict(document=dict(request, outcome="FENCED")), dict(document=dict(request, current=blocked))):
            rejects("receipt-shape", match, dict(actual, **patch), expected)

    # Direct A then R is a run-only decision on an already blocked run.
    direct = dict(request, scope=dict(scope, runId=ids["direct-run"]), outcome="FENCED",
                  current=dict(blocked, stepId="save", stepIndex=0))
    direct_hold = dict(runId=ids["direct-run"], group="pages", attemptId=ids["direct-attempt-1"])
    expected = dict(retained, exit=0, stderr="", document=direct, head=5, uncertaintySequence=4,
                    liveRouteEpoch=3, committingEpoch=3, hold=direct_hold, work=[], attemptRequest=None)
    actual = stops.pop("direct-fenced")
    check_holder(ids, actual, expected)
    stale = dict(recovery, runId=ids["direct-run"], continuationId=None, targetId=ids["direct-attempt-1"], head=3)
    for patch in (dict(uncertaintySequence=5), dict(head=4), dict(attemptRequest="stop"),
                  dict(work=None), dict(work=[stale]), dict(work=[dict(stale, head=5)]),
                  dict(deliveries=1), dict(document=dict(direct, outcome="REQUESTED"))):
        rejects("receipt-shape", match, dict(actual, **patch), expected)


def check_cancel_keys(ids, traces, stops):
    scope = dict(appId="paper", revisionId=ids["revision"], runId=ids["run"])
    blocked = dict(stepId="write", stepIndex=2, status="UNCERTAIN", runStatus="BLOCKED",
                   invocationStatus="UNCERTAIN", disposition="ACTIVITY_UNCERTAIN")
    check_cancel_routes(ids, traces, stops, scope, blocked)
    holder = dict(runId=ids["run"], group="pages", attemptId=ids["write-attempt"])
    for name, seq, outcome, anchor in (("fenced", 9, "FENCED", 7), ("requested", 7, "REQUESTED", 9)):
        rows = traces[name]
        decisions = [(i, event.split(":")[1]) for i, _, event in rows if event.startswith("CANCEL_DECIDED:")]
        require(decisions == [(seq, outcome)] and len(rows) == 9
                and rows[anchor - 1] == (anchor, anchor, "ABANDONED:started"), "intent-order")
        saved = {"stop": ("print", "local", decisions[0])}
        unchanged = dict(head=9, uncertaintySequence=anchor, deliveries=0, epochDelta=0, work=[], hold=holder)

        def check_blocked(actual, expected):
            check_holder(ids, actual, expected)
            # A retained uncertainty has no work, even though its original
            # writer must still exclude a different member of pages.
            stale = dict(runId=ids["run"], revisionId=ids["revision"], head=anchor - 1, kind="RECOVERY",
                         continuationId=ids["write-continuation"], targetId=ids["write-attempt"], dueAtUnixMs=None)
            missing = {k: v for k, v in actual.items() if k != "uncertaintySequence"}
            rejects("receipt-shape", match, missing, expected)
            for bad in (None, [stale], [dict(stale, head=9)],
                        [dict(stale, head=9, kind="ACTIVITY", targetId=ids["write-invocation"])]):
                rejects("receipt-shape", match, dict(actual, work=bad), expected)
            rejects("receipt-shape", match, dict(actual, uncertaintySequence=seq), expected)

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
        expected = dict(unchanged, exit=0, stderr="", document=replay)
        actual = stops.pop(name + "-replay")
        check_blocked(actual, expected)
        for patch in (dict(replayed=False), dict(outcome="CANCELLED"), dict(current=None)):
            rejects("receipt-shape", match, dict(actual, document=dict(replay, **patch)), expected)
        rejects("CONFLICT", lookup, "stop", "missing")
        rejects("CONFLICT", lookup, "stop", "print", "other")
        rejects("CONFLICT", lookup, "second")
        conflict = dict(unchanged, exit=4, stderr="CONFLICT\n", stdout="", requestStored=False)
        actual = stops.pop(name + "-new")
        check_blocked(actual, conflict)
        for patch in (dict(exit=0), dict(stdout="{}\n"), dict(requestStored=True),
                      dict(head=len(rows) + 1), dict(deliveries=1), dict(epochDelta=1)):
            rejects("receipt-shape", match, dict(actual, **patch), conflict)
    print("PASS: FENCED and REQUESTED at head 9, replay and conflict keep U, empty work and the pages holder")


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

    # Direct recovery: ABANDONED consumes generation 1, not the activation.
    # The ready row at this cut points to the invocation, never either attempt.
    index, _, event = traces["retry-unstarted"][2]
    require((index, event) == (3, "ABANDONED:unstarted"), "unstarted")
    row = dict(kind="ACTIVITY", runId=ids["direct-run"], revisionId=ids["revision"], head=index,
               continuationId=None, targetId=ids["direct-invocation"], dueAtUnixMs=None)
    restored = dict(head=index, status="READY", generation=1, attemptId=ids["direct-attempt-1"],
                    attempt="ABANDONED", started=False, hold=None, releases=0, work=[row])
    actual = stops.pop("retry-unstarted")
    match(actual, restored)
    reject_locators("receipt-shape", lambda work: match(dict(actual, work=work), restored), row,
                    ids["direct-attempt-1"], ids["write-continuation"])
    for patch in (dict(generation=0), dict(attemptId=ids["direct-attempt-2"]), dict(started=True),
                  dict(hold=dict(runId=ids["direct-run"], group="pages", attemptId=ids["direct-attempt-1"])),
                  dict(hold=ids["direct-attempt-1"]), dict(releases=1)):
        rejects("receipt-shape", match, dict(actual, **patch), restored)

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
        links = variant if name == "overflow" else ids
        if document["attempt"] is None:
            require(events == ["ADMITTED"], "unclaimed")
            generation = 0
            holder = dict(runId=ids["run"], group="pages", attemptId=ids["write-attempt"])
            continuation, target = None, ids["direct-invocation"]
        else:
            rejects("sum", instant, SAFE - 9, 10)
            before = ["ADMITTED"] if name == "overflow" else ["ADMITTED", "TIMER_FIRED", "SIGNAL_ACCEPTED"]
            require(events == before + ["CLAIMED", "ABANDONED:unstarted"], "unstarted")
            generation, holder = 1, None
            continuation, target = links["write-continuation"], links["write-invocation"]
        row = dict(kind="ACTIVITY", runId=document["scope"]["runId"], revisionId=document["scope"]["revisionId"],
                   head=len(events), continuationId=continuation, targetId=target, dueAtUnixMs=None)
        expected = dict(exit=1, stderr="IN_PROGRESS\n", document=document, generation=generation,
                        hold=holder, authority=idle, work=[row], head=len(events), releases=0)
        actual = stops.pop(name)
        if name == "overflow":
            binding = actual["document"]["scope"]
            locator, = actual["work"]
            require(binding["revisionId"] == locator["revisionId"] == "@timed"
                    and locator["continuationId"] == "@write-continuation"
                    and locator["targetId"] == "@write-invocation", "timed-revision")
            binding["revisionId"] = variant["revision"]
            locator.update(revisionId=variant["revision"], continuationId=variant["write-continuation"],
                           targetId=variant["write-invocation"])
        if holder is None:
            match(actual, expected)
        else:
            check_holder(ids, actual, expected)
        reject_locators("receipt-shape", lambda work: match(dict(actual, work=work), expected), row,
                        ids["write-invocation"] if not generation else links["write-attempt"], ids["go-continuation"])
        for patch in (dict(authority=dict(idle, state="ACTIVE")), dict(generation=bool(generation)),
                      dict(releases=False), dict(exit=True),
                      dict(hold="new"), dict(generation=2), dict(releases=1), dict(head=len(events) + 1),
                      dict(document=None), dict(exit=0), dict(stderr="LIMIT\n"),
                      dict(document=None, exit=2, stderr="LIMIT\n")):
            rejects("receipt-shape", match, dict(actual, **patch), expected)
        if generation:
            leaked = dict(runId=ids["run"], group="pages", attemptId=links["write-attempt"])
            rejects("receipt-shape", match, dict(actual, hold=leaked), expected)
            other = ids if name == "overflow" else variant
            for patch in (dict(head=len(events) - 2), dict(revisionId=other["revision"]),
                          dict(continuationId=other["write-continuation"]), dict(targetId=other["write-invocation"])):
                rejects("receipt-shape", match, dict(actual, work=[dict(row, **patch)]), expected)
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
            require(exact(history, [(i, i, event) for i, event in enumerate(events, 1)]), "intent-order")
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
    drain = dict(replacement, state="DRAINING")

    def check(refusal, takeover, drain, released):
        # The fixture owns both session byte strings. Repeating an
        # unrelated digest in DRAINING cannot establish the replacement.
        require(exact(refusal, first) and exact(takeover, replacement)
                and exact(takeover["epoch"], first["epoch"] + 1)
                and takeover["sessionDigest"] not in (None, admitting["sessionDigest"], first["sessionDigest"])
                and exact(drain, dict(replacement, state="DRAINING")) and exact(released, idle), "authority-session")

    check(first, replacement, drain, idle)
    for wrong in (False, None, "0" * 64, sha256(b"unrelated").hexdigest()):
        substituted = dict(replacement, sessionDigest=wrong)
        rejects("authority-session", check, first, substituted, dict(substituted, state="DRAINING"), idle)
    rejects("authority-session", check, authority("ACTIVE", 2, b"other"), replacement, drain, idle)
    rejects("authority-session", check, first, dict(first, epoch=3), dict(first, epoch=3, state="DRAINING"), idle)
    rejects("authority-session", check, first, replacement, authority("DRAINING", 3, b"new"), idle)
    rejects("authority-session", check, first, replacement, drain, dict(drain, state="IDLE"))

    def receipt(owner):
        return dict(admissionEpoch=owner["epoch"], admissionSessionDigest=owner["sessionDigest"])

    def provenance(original, current, stored):
        require(any(exact(original, expected) for expected in (admitting, first))
                and any(exact(current, expected) for expected in (offline, first, replacement, drain, idle))
                and exact(stored, receipt(original)), "projection")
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
    rejects("projection", provenance, admitting, dict(offline, epoch=True), receipt(admitting))
    rejects("projection", provenance, admitting, offline, dict(receipt(admitting), admissionEpoch=True))
    rejects("projection", provenance, admitting, dict(replacement, sessionDigest=False), receipt(admitting))
    rejects("projection", provenance, admitting, dict(idle, sessionDigest=first["sessionDigest"]), receipt(admitting))

    # One judge cell, three separate snapshots. Keep the attempt, verified
    # terminal and initial receipt independent of the field being mutated.
    projection = manifest["projection"]
    drift = projection["controls"]["projection-drift"]

    # All three cuts include the first capture claim. Count its generation
    # from that prefix, before verify can add a claim of its own. This
    # fixture compares only the capture slice of each stored projection.
    prefix = manifest["history"][:3]
    require(prefix == ["ADMITTED", "CLAIMED", "STARTED"], "capture-prefix")
    capture_generation = prefix.count("CLAIMED")

    def compare(stored, owner, status, terminal=None):
        provenance(admitting, owner, stored["receipt"])
        disposition = projection["disposition"][status]
        expected = dict(receipt=receipt(admitting), invocations=[dict(generation=capture_generation)],
                        attempts=[dict(generation=capture_generation)],
                        cursor=dict(disposition=disposition[terminal] if terminal else disposition))
        require(exact(stored, expected), "projection")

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
        for inv, attempt in ((True, 1), (1, True), (True, True), (2, 2), (0, 0)):
            wrong = dict(stored, invocations=[dict(generation=inv)], attempts=[dict(generation=attempt)])
            rejects("projection", compare, wrong, owner, status, terminal)
        wrong = dict(stored, receipt=dict(stored["receipt"], admissionEpoch=True))
        rejects("projection", compare, wrong, owner, status, terminal)
        record, key = probe["field"].split(".")
        target = stored["invocations"][0] if record == "invocations[0]" else stored[record]
        bindings = {"original-admission": admitting["sessionDigest"], "authority.sessionDigest": owner["sessionDigest"]}
        require(exact(target[key], bindings.get(probe["from"], probe["from"])), "drift-source")
        target[key] = bindings.get(probe["to"], probe["to"])
        rejects("projection", compare, stored, owner, status, terminal)
    require(not snapshots, "drift-inventory")
    print("PASS: typed admitting epoch and capture generation on both records at all three projection cuts")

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
        require(exact(probe["refusals"][name], dict(command=command, epoch=1, state=owner["state"],
                                                    currentEpoch=owner["epoch"], head=head)), "drain-cut")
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
    check_history(ids, traces, stops)
    check_keys()
    check_signal_order()
    check_cancel_keys(ids, traces, stops)
    check_stops(ids, traces, stops)
    require(not stops, "stop-inventory")
    print("PASS: full pages holders on held run/resume, dead ACTIVE, V, XH and direct fence; exact work at each cut")
    print(f"{len(traces)} run histories; {len(CANCEL_RACES)} stale cancels; X refusal, V/XH requests and direct fence")
