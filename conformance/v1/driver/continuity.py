"""Continuity between private reads of one admitted run, including between folds."""
from copy import deepcopy
import re

from contract import integer, require, same


def _record(row, fields, rule="projection"):
    require(type(row) is dict and row.keys() == set(fields.split()), rule)


def _rows(rows, fields):
    require(type(rows) is list, "projection")
    for row in rows:
        _record(row, fields)


def _digest(value):
    return type(value) is str and re.fullmatch("[0-9a-f]{64}", value)


def _authority(old, new, stable):
    rule = "authority-session"
    _record(new, "epoch state sessionDigest", rule)
    epoch = integer(new["epoch"], rule)
    state, digest = new["state"], new["sessionDigest"]
    require(state in ("ACTIVE", "DRAINING", "IDLE"), rule)
    require(digest is None if state == "IDLE" else _digest(digest), rule)
    if old is None:
        return
    if stable:
        same(new, old, rule)
    require(epoch >= old["epoch"], rule)
    if state == "IDLE":
        return  # A read may miss DRAINING.
    if epoch == old["epoch"]:
        require(digest == old["sessionDigest"], rule)
        require(old["state"] != "DRAINING" or state == "DRAINING", rule)
    else:
        require(digest != old["sessionDigest"], rule)


def _membership(snapshot):
    runs = snapshot["runs"]
    require(type(runs) is list and len(runs) == 1, "run-membership")
    run = runs[0]
    _record(run, "scope planId definition receipt head events cursor invocations attempts timer outputs")
    _record(snapshot["store"], "engine appId revisionId schema")
    _record(run["scope"], "appId runId revisionId")
    _record(run["receipt"], "name workflowId input caller admissionEpoch admissionSessionDigest")
    _record(run["cursor"], "continuationId current disposition")
    _record(run["cursor"]["current"], "stepId stepIndex status runStatus invocationStatus")
    require(type(run["definition"]) is dict and snapshot["holds"] == [], "projection")
    if run["timer"] is not None:
        _record(run["timer"], "timerId scheduledAtUnixMs dueAtUnixMs firedAtUnixMs")
    _rows(snapshot["work"], "runId revisionId head continuationId kind targetId dueAtUnixMs")
    _rows(run["outputs"], "stepId stepIndex value")
    _rows(run["invocations"], "invocationId activityId stepId input status generation")
    _rows(run["attempts"],
          "invocationId attemptId generation epoch fenceDigest status startDigest settlement")
    events = run["events"]
    _rows(events, "sequence transaction type observedAtUnixMs epoch stepId stepIndex body")
    require(integer(run["head"], "projection") == len(events), "projection")
    for n, event in enumerate(events, 1):
        require(integer(event["sequence"], "history-order") == n, "history-order")
        integer(event["transaction"], "transaction")
        require(type(event["type"]) is str and type(event["body"]) is dict, "projection")

    # Compare ordered memberships, not a map that could lose duplicate rows.
    kinds = [event["type"] for event in events]
    require(kinds[0] == "ADMITTED" and kinds.count("ADMITTED") == 1, "history-order")
    fires = kinds.count("TIMER_FIRED")
    require(fires <= 1 and len(run["invocations"]) == 1 + fires
            and len(run["outputs"]) == kinds.count("COMPLETED") + fires
            and len(snapshot["work"]) == int(run["cursor"]["current"]["runStatus"] == "RUNNING"),
            "projection")
    claims = [a["invocationId"] for a in run["attempts"]]
    for row in run["invocations"]:
        generation = integer(row["generation"], "projection", 0)
        require(generation == claims.count(row["invocationId"]), "projection")
    for row in run["attempts"]:
        integer(row["generation"], "projection")
        integer(row["epoch"], "projection")
        require(_digest(row["fenceDigest"]), "projection")
        require(row["startDigest"] is None or _digest(row["startDigest"]), "projection")
        if row["settlement"] is not None:
            _record(row["settlement"], "startDigest framesDigest terminalDigest leaderExitCode "
                    "stdoutEnded reporterStopped groupExited")
    for field, types in (("fenceDigest", ("CLAIMED",)), ("startDigest", ("STARTED",)),
                         ("settlement", ("COMPLETED", "FAILED"))):
        same([a["attemptId"] for a in run["attempts"] if a[field] is not None],
             [e["body"].get("attemptId") for e in events if e["type"] in types], "projection")
    return run


def _retained(old, run):
    for key in ("scope", "planId", "definition"):
        same(run[key], old[key], "projection")
    same(run["outputs"][:len(old["outputs"])], old["outputs"], "projection")

    # Only unfinished rows may evolve. Several commits, including abandonment
    # and a fresh claim of the same invocation, can fall between two reads.
    for key in ("invocations", "attempts"):
        require(len(run[key]) >= len(old[key]), "projection")
        for before, after in zip(old[key], run[key]):
            if key == "invocations" and before["status"] in ("RUNNABLE", "RUNNING"):
                before = dict(before, generation=after["generation"], status=after["status"])
            elif key == "attempts" and before["status"] in ("CLAIMED", "STARTED"):
                if before["status"] == "CLAIMED":
                    before = dict(before, startDigest=after["startDigest"])
                before = dict(before, status=after["status"], settlement=after["settlement"])
            same(after, before, "projection")


def check_observation(previous, snapshot, *, stable=False):
    """Return the next private anchor. History owns the fold and session history."""
    _record(snapshot, "observationVersion store authority runs work holds")
    same(snapshot["observationVersion"], 1, "projection")
    authority = snapshot["authority"]
    _authority(None if previous is None else previous["authority"], authority, stable)
    run = _membership(snapshot)
    receipt = run["receipt"]
    admitted = integer(receipt["admissionEpoch"], "projection")
    same(run["events"][0]["epoch"], admitted, "projection")
    session = receipt["admissionSessionDigest"]
    require(_digest(session), "projection")
    if previous is not None:
        old = previous["runs"][0]
        same(receipt, old["receipt"], "projection")
    if admitted == authority["epoch"]:
        if authority["state"] != "IDLE":
            same(session, authority["sessionDigest"], "projection")
    else:
        require(admitted < authority["epoch"] and session != authority["sessionDigest"],
                "authority-session")

    if previous is not None:
        events, timer = run["events"], run["timer"]
        head = old["head"]
        same(events[:head], old["events"], "immutable-prefix")
        if len(events) > head:
            # A visible transaction was already complete, even at fire or claim.
            require(events[head]["transaction"] > events[head-1]["transaction"], "transaction")
        if old["timer"] is not None:
            require(timer is not None, "projection")
            same(timer["dueAtUnixMs"], old["timer"]["dueAtUnixMs"], "original-due")
            expected = old["timer"]
            if expected["firedAtUnixMs"] is None:
                expected = dict(expected, firedAtUnixMs=timer["firedAtUnixMs"])
            same(timer, expected, "projection")
        if stable or len(events) == head:
            same(snapshot, dict(previous, authority=authority), "projection")
        else:
            same(snapshot["store"], previous["store"], "projection")
            _retained(old, run)
    return deepcopy(snapshot)
