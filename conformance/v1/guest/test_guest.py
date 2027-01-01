import io
import json
import logging
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

from client import Violation, check, encode
from peer import Guest, Refusal


# Synthetic public references, not portable ID vectors or real engine answers.
SCOPE = dict(appId="demo", engine="rust", target="linux-glibc-x64",
             deploymentInstanceId="demo-1", incarnationId="host-2", storeId="store-3")
A = dict(revisionId="ra", artifactId="a1")
OTHER_A = dict(revisionId="ra", artifactId="a2")
B = dict(revisionId="rb", artifactId="b1")
RELEASES = [(A, b"first"), (OTHER_A, b"resigned"), (B, b"second")]
PRIVATE = "not-for-receipts"


def authority(owner, epoch, version, status="active"):
    return dict(coordinatorId=owner, authorityRef=f"session-{epoch}", epoch=epoch,
                version=version, status=status)


def mutation(op, key, seen, **fields):
    return dict(v=1, op=op, requestId=key, inspection=seen, **fields)


def decision(request, outcome, epoch, selection):
    return dict(request=request, outcome=outcome, epoch=epoch, selection=selection)


LIVE = dict(scope=SCOPE, selected=A, retained=None, rollbackEnabled=False,
            selection=1, admission=1, closedBy=None, pending=None, unfinished=False,
            worker="live", authority=authority("resident-7", 7, 11))
DEAD = dict(LIVE, worker="stopped")
TAKE = mutation("takeover", "replace", DEAD, coordinatorId="recovery-1", confirm=True)
RELEASED = dict(DEAD, authority=authority("recovery-1", 8, 13, "released"))
TAKEN = decision(TAKE, "released", 8, 1)

# Fixed A -> B -> A transcript. The final A has a different owner and generations.
PAUSE_A = mutation("drain", "pause-a", LIVE, direction="update", target=B)
CLOSED_A = dict(DEAD, admission=2, closedBy="pause-a",
                authority=authority("resident-7", 7, 12, "released"))
UPDATE = mutation("update", "upgrade", CLOSED_A, target=B)
LIVE_B = dict(LIVE, selected=B, retained=A, rollbackEnabled=True, selection=2,
              admission=3, authority=authority("resident-8", 8, 13))
PAUSE_B = mutation("drain", "pause-b", LIVE_B, direction="rollback", target=A)
CLOSED_B = dict(LIVE_B, admission=4, closedBy="pause-b", worker="stopped",
                authority=authority("resident-8", 8, 14, "released"))
ROLLBACK = mutation("rollback", "return", CLOSED_B, target=A)
BACK = dict(LIVE, retained=B, selection=3, admission=5, authority=authority("resident-9", 9, 15))
STEPS = [
    (PAUSE_A, CLOSED_A, decision(PAUSE_A, "paused", 7, 1)),
    (UPDATE, LIVE_B, decision(UPDATE, "updated", 8, 2)),
    (PAUSE_B, CLOSED_B, decision(PAUSE_B, "paused", 8, 2)),
    (ROLLBACK, BACK, decision(ROLLBACK, "rolled-back", 9, 3)),
]
TRACE = ["paused", "staged", "selected", "updated", "paused", "staged", "selected", "rolled-back"]
STEP_END = (0, 1, 4, 5, 8)
BUSY = dict(LIVE, unfinished=True)
PAUSE_BUSY = dict(PAUSE_A, inspection=BUSY)
PAUSED = dict(BUSY, admission=2, closedBy="pause-a")
BUSY_RECEIPT = decision(PAUSE_BUSY, "paused", 7, 1)


class Case(unittest.TestCase):
    def reset(self, **facts):
        self.events = []
        self.peer = Guest(SCOPE, RELEASES, self.events.append, **facts)
        self.reads = 0

    def read(self, **selector):
        self.reads += 1
        return dict(v=1, op="inspect", requestId=f"read-{self.reads}", scope=SCOPE, **selector)

    def unchanged(self, request, **expected):
        before = self.events.copy()
        raw = check(self.peer, request, **expected)
        self.assertEqual(self.events, before)
        return raw

    def inspect(self, expected):
        self.unchanged(self.read(selected=expected["selected"]), current=expected)

    def history(self, command, current, receipt):
        self.unchanged(self.read(lookup=command), mode="readback", current=current, receipt=receipt)
        self.unchanged(command, mode="replay", current=current, receipt=receipt)

    def step_history(self, count, current):
        for command, _, receipt in STEPS[:count]:
            self.history(command, current, receipt)

    def through(self, count):
        self.reset()
        self.inspect(LIVE)
        for step, (command, after, receipt) in enumerate(STEPS[:count], 1):
            check(self.peer, command, mode="committed", receipt=receipt, current=after)
            self.assertEqual(self.events, TRACE[:STEP_END[step]])
            self.inspect(after)

    def pause_busy(self):
        self.reset(unfinished=True)
        self.inspect(BUSY)
        check(self.peer, PAUSE_BUSY, mode="committed", current=PAUSED, receipt=BUSY_RECEIPT)
        self.assertEqual(self.events, ["paused"])

    def refuse(self, request, reason):
        return self.unchanged(request, error=reason)

    def blocked_event(self, event, reason, current):
        before = self.events.copy()
        with self.assertRaisesRegex(Refusal, "^" + reason + "$"):
            event()
        self.assertEqual(self.events, before)
        self.inspect(current)

    def violation(self, send, command, reason, **expect):
        once = Mock(side_effect=send)
        with self.assertRaisesRegex(Violation, "^" + reason + "$"):
            check(once, command, **expect)
        self.assertEqual(once.call_count, 1)


class Positive(Case):
    def test_request_ids_belong_to_one_installation(self):
        self.reset(worker="stopped")
        scope = dict(SCOPE, engine="blood", storeId="store-4")
        release = dict(revisionId="ba", artifactId="ba1")
        other = Guest(scope, [(release, b"other")], self.events.append, worker="stopped")
        seen = dict(DEAD, scope=scope, selected=release)
        check(other, dict(self.read(selected=release), scope=scope), current=seen)
        self.assertEqual(self.events, [])
        command = dict(TAKE, inspection=seen)
        check(other, command, mode="committed", current=dict(RELEASED, scope=scope, selected=release),
              receipt=dict(TAKEN, request=command))
        self.assertEqual(self.events, ["taken", "released"])
        self.refuse(self.read(lookup=command), "wrong-scope")
        self.inspect(DEAD)
        self.refuse(self.read(lookup=TAKE), "unresolved")
        self.inspect(DEAD)

    def test_inspected_takeover_releases_once_and_replay_preserves_new_owner(self):
        self.reset(worker="stopped")
        self.inspect(DEAD)
        check(self.peer, TAKE, mode="committed", current=RELEASED, receipt=TAKEN)
        self.inspect(RELEASED)
        self.refuse(dict(TAKE, coordinatorId="recovery-2"), "request-conflict")
        self.refuse(dict(TAKE, requestId="reuse", inspection=RELEASED), "reused-session")
        self.refuse(dict(TAKE, requestId="next", coordinatorId="recovery-2",
                         inspection=RELEASED), "not-active")
        self.peer.start_resident()
        fresh = dict(LIVE, authority=authority("resident-9", 9, 14))
        self.history(TAKE, fresh, TAKEN)
        self.inspect(fresh)
        self.assertEqual(self.events, ["taken", "released"])

    def test_drain_update_rollback_and_historical_readback(self):
        self.through(4)
        self.step_history(4, BACK)
        self.inspect(BACK)
        self.assertEqual(self.events, TRACE)

    def test_reordered_json_replays_and_reads_the_same_receipt(self):
        self.through(2)
        for request, mode in ((UPDATE, "replay"), (self.read(lookup=UPDATE), "readback")):
            # Keep fixture insertion order, including inside lookup, instead of sorting keys.
            raw = json.dumps(request, separators=(",", ":")).encode()
            self.assertNotEqual(raw, encode(request))
            self.unchanged(raw, mode=mode, current=LIVE_B, receipt=STEPS[1][2])
        self.inspect(LIVE_B)

    def test_busy_pause_is_not_quiescence(self):
        self.pause_busy()
        self.refuse(dict(UPDATE, inspection=PAUSED), "unfinished")
        self.inspect(PAUSED)
        self.peer.finish_work(PAUSE_BUSY)
        self.assertEqual(self.events, ["paused", "finished"])
        self.history(PAUSE_BUSY, CLOSED_A, BUSY_RECEIPT)
        check(self.peer, UPDATE, mode="committed", current=LIVE_B, receipt=STEPS[1][2])


class Refusals(Case):
    def refused_history(self, command, reason):
        self.refuse(self.read(lookup=command), reason)
        self.refuse(command, reason)

    def pending_history(self, command, pending, prior=0):
        if command["op"] == "takeover":
            reason = "interrupted-takeover"
            alternatives = (dict(command, coordinatorId="recovery-2"), UPDATE)
        else:
            reason = "interrupted-switch"
            reverse = "rollback" if command["op"] == "update" else "update"
            alternatives = (dict(command, target=OTHER_A), dict(command, op=reverse), TAKE)
        self.refused_history(command, reason)
        self.step_history(prior, pending)
        for other in (*alternatives, dict(command, inspection=pending)):
            self.refused_history(dict(other, requestId=command["requestId"]), "request-conflict")
            self.refused_history(command, reason)

    def test_inspection_requires_local_scope_and_exactly_one_selector(self):
        self.through(2)
        for key in SCOPE:
            foreign = {**SCOPE, key: "blood" if key == "engine" else "other"}
            self.refuse(dict(self.read(lookup=UPDATE), scope=foreign), "wrong-scope")
            self.inspect(LIVE_B)
        for invalid in (self.read(), self.read(selected=B, lookup=UPDATE)):
            self.refuse(invalid, "invalid-request")
            self.inspect(LIVE_B)
        self.history(UPDATE, LIVE_B, STEPS[1][2])

    def test_wrong_scope_selection_and_bytes(self):
        self.reset(worker="stopped")
        for key in SCOPE:
            foreign = {**SCOPE, key: "blood" if key == "engine" else "other"}
            self.refuse(dict(self.read(selected=A), scope=foreign), "wrong-scope")
            self.inspect(DEAD)
            self.refuse(dict(TAKE, inspection=dict(DEAD, scope=foreign)), "wrong-scope")
            self.inspect(DEAD)
        for wrong in (OTHER_A, B, dict(A, artifactId="b1")):
            self.refuse(self.read(selected=wrong), "wrong-selection")
            self.inspect(DEAD)
            self.refuse(dict(TAKE, inspection=dict(DEAD, selected=wrong)), "wrong-selection")
            self.inspect(DEAD)
        for request in (self.read(selected=A), TAKE):
            with patch.dict(self.peer.installed, a1=b"changed"):
                self.refuse(request, "changed-bytes")
            self.inspect(DEAD)
        self.assertEqual(self.events, [])

    def test_explicit_confirmation_exact_epoch_snapshot_and_stopped_owner(self):
        self.reset(worker="stopped")
        self.inspect(DEAD)
        for invalid in (False, 1, "true"):
            self.refuse(dict(TAKE, confirm=invalid), "unconfirmed")
        auth = DEAD["authority"]
        self.refuse(dict(TAKE, inspection=dict(DEAD, authority=dict(auth, epoch=6))), "stale-epoch")
        for change in (dict(version=10), dict(coordinatorId="other"),
                       dict(authorityRef="different"), dict(status="released")):
            self.refuse(dict(TAKE, inspection=dict(DEAD, authority=dict(auth, **change))),
                        "stale-inspection")
        for seen in (dict(DEAD, unfinished=True), dict(DEAD, retained=B),
                     dict(DEAD, rollbackEnabled=True), dict(DEAD, pending=dict(requestId="old", phase="taken")),
                     dict(DEAD, extra=True), {k: v for k, v in DEAD.items() if k != "pending"},
                     dict(DEAD, authority=dict(auth, extra=True)),
                     dict(DEAD, authority={k: v for k, v in auth.items() if k != "status"})):
            self.refuse(dict(TAKE, inspection=seen), "stale-inspection")
            self.inspect(DEAD)
        for worker in ("live", "unknown"):
            self.peer.worker = worker
            self.refuse(TAKE, "stale-inspection")
            seen = dict(DEAD, worker=worker)
            self.inspect(seen)
            self.refuse(dict(TAKE, inspection=seen), "live-or-unknown-owner")
            self.inspect(seen)
        self.assertEqual(self.events, [])

    def test_predecessor_successor_and_request_id_boundaries(self):
        self.reset(worker="stopped")
        auth = DEAD["authority"]
        for invalid in ("", "x" * 33, 7, True, None):
            for key in ("coordinatorId", "authorityRef"):
                seen = dict(DEAD, authority={**auth, key: invalid})
                self.refuse(dict(TAKE, inspection=seen), "stale-inspection")
            self.refuse(dict(TAKE, requestId=invalid), "invalid-request")
            self.refuse(dict(TAKE, coordinatorId=invalid), "invalid-request")
        for invalid in (auth["coordinatorId"], "recovery-", "recovery-A", "recovery-" + "a" * 24):
            self.refuse(dict(TAKE, coordinatorId=invalid), "invalid-request")
        self.inspect(DEAD)
        owner = "recovery-" + "a" * 23
        command = dict(TAKE, requestId="x" * 32, coordinatorId=owner)
        after = dict(RELEASED, authority=authority(owner, 8, 13, "released"))
        check(self.peer, command, mode="committed", current=after, receipt=dict(TAKEN, request=command))

    def test_released_takeover_restart_requires_intact_bytes_and_stopped_worker(self):
        self.reset(worker="stopped")
        check(self.peer, TAKE, mode="committed", current=RELEASED, receipt=TAKEN)
        self.assertEqual(self.events, ["taken", "released"])
        with patch.dict(self.peer.installed, a1=b"drift"):
            with self.assertRaisesRegex(Refusal, "^changed-bytes$"):
                self.peer.start_resident()
            self.assertEqual(self.events, ["taken", "released"])
            self.history(TAKE, RELEASED, TAKEN)
        self.inspect(RELEASED)
        for worker in ("live", "unknown"):
            with self.subTest(worker=worker), patch.object(self.peer, "worker", worker):
                self.blocked_event(self.peer.start_resident, "not-released", dict(RELEASED, worker=worker))
        self.peer.start_resident()
        self.inspect(dict(LIVE, authority=authority("resident-9", 9, 14)))
        self.assertEqual(self.events, ["taken", "released"])

    def test_finish_requires_the_busy_drain_and_its_exact_live_owner(self):
        self.pause_busy()
        stale = dict(BUSY, authority=authority("other", 7, 11))
        for wrong in (dict(PAUSE_BUSY, requestId="other"), dict(PAUSE_BUSY, inspection=stale)):
            self.blocked_event(lambda: self.peer.finish_work(wrong), "wrong-drain", PAUSED)
        changed = dict(PAUSED["authority"], authorityRef="another-session")
        with patch.dict(self.peer.state["authority"], changed):
            self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "not-draining",
                               dict(PAUSED, authority=changed))
        with patch.dict(self.peer.installed, a1=b"drift"):
            with self.assertRaisesRegex(Refusal, "^changed-bytes$"):
                self.peer.finish_work(PAUSE_BUSY)
            self.assertEqual(self.events, ["paused"])
        self.inspect(PAUSED)
        self.peer.finish_work(PAUSE_BUSY)
        self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "not-draining", CLOSED_A)

    def test_late_completion_cannot_release_a_pending_or_new_successor(self):
        stopped = dict(BUSY, worker="stopped")
        command = dict(TAKE, inspection=stopped)
        self.reset(worker="stopped", unfinished=True)
        self.inspect(stopped)
        self.peer.cut = "taken"
        self.violation(self.peer, command, "lost-reply")
        self.assertEqual(self.events, ["taken"])
        pending = dict(stopped, authority=authority("recovery-1", 8, 12),
                       pending=dict(requestId="replace", phase="taken"))
        self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "transition-pending", pending)
        self.blocked_event(self.peer.start_resident, "transition-pending", pending)
        self.refuse(command, "interrupted-takeover")
        self.inspect(pending)

        self.reset(worker="stopped", unfinished=True)
        check(self.peer, command, mode="committed", current=dict(RELEASED, unfinished=True),
              receipt=dict(TAKEN, request=command))
        self.peer.start_resident()
        fresh = dict(BUSY, authority=authority("resident-9", 9, 14))
        self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "wrong-drain", fresh)
        pause = dict(PAUSE_BUSY, inspection=fresh)
        paused = dict(fresh, admission=2, closedBy="pause-a")
        check(self.peer, pause, mode="committed", current=paused, receipt=decision(pause, "paused", 9, 1))
        self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "wrong-drain", paused)

    def test_stopped_drain_before_and_after_completion_still_holds_authority(self):
        for finished in (False, True):
            with self.subTest(finished=finished):
                self.pause_busy()
                if finished:
                    self.peer.cut = "finished"
                    with self.assertRaises(ConnectionError):
                        self.peer.finish_work(PAUSE_BUSY)
                    self.assertEqual(self.events, ["paused", "finished"])
                else:
                    self.peer.worker = "stopped"
                    self.assertEqual(self.events, ["paused"])
                stopped = dict(PAUSED, worker="stopped", unfinished=not finished)
                self.inspect(stopped)
                self.blocked_event(lambda: self.peer.finish_work(PAUSE_BUSY), "not-draining", stopped)
                self.blocked_event(self.peer.start_resident, "not-released", stopped)
                self.refuse(dict(TAKE, inspection=stopped), "admission-closed")
                self.refuse(dict(UPDATE, inspection=stopped), "authority-held" if finished else "unfinished")
                self.inspect(stopped)

    def test_switch_requires_exact_managed_drain_and_verified_slot(self):
        self.through(0)
        self.refuse(dict(UPDATE, inspection=LIVE), "wrong-drain")
        self.refuse(dict(PAUSE_A, target=A), "same-release")
        self.refuse(dict(PAUSE_A, direction="rollback"), "not-retained")
        self.refuse(dict(PAUSE_A, target=dict(A, artifactId="b1")), "wrong-artifact")
        self.through(1)
        self.refuse(dict(PAUSE_A, requestId="again", inspection=CLOSED_A), "not-serving")
        for change in (dict(admission=1), dict(selection=True), dict(closedBy="manual")):
            self.refuse(dict(UPDATE, inspection=dict(CLOSED_A, **change)), "stale-inspection")
        self.refuse(dict(UPDATE, target=OTHER_A), "wrong-drain")
        self.peer.installed["b1"] = b"changed"
        self.refuse(UPDATE, "changed-bytes")
        self.inspect(CLOSED_A)
        self.through(3)
        self.refuse(dict(ROLLBACK, inspection=dict(CLOSED_B, retained=OTHER_A)), "stale-inspection")
        self.refuse(dict(ROLLBACK, target=OTHER_A), "not-retained")
        self.refuse(dict(ROLLBACK, op="update"), "wrong-drain")
        self.peer.worker = "live"
        self.refuse(dict(ROLLBACK, inspection=dict(CLOSED_B, worker="live")), "live-or-unknown-owner")
        self.inspect(dict(CLOSED_B, worker="live"))
        self.peer.worker = "stopped"
        self.peer.installed["a1"] = b"changed"
        self.refuse(ROLLBACK, "changed-bytes")
        self.inspect(CLOSED_B)

    def test_update_drain_pins_artifact_even_within_one_revision(self):
        self.through(2)
        pause = dict(PAUSE_B, direction="update")
        check(self.peer, pause, mode="committed", current=CLOSED_B, receipt=decision(pause, "paused", 8, 2))
        command = mutation("update", "back", CLOSED_B, target=A)
        self.refuse(dict(command, target=OTHER_A), "wrong-drain")
        self.inspect(CLOSED_B)
        check(self.peer, command, mode="committed", current=dict(BACK, rollbackEnabled=True),
              receipt=decision(command, "updated", 9, 3))

    def test_changed_request_and_stale_owner_cannot_reverse_a_switch(self):
        self.through(4)
        for changed in (dict(UPDATE, target=OTHER_A), dict(ROLLBACK, op="update"),
                        dict(PAUSE_A, inspection=BACK)):
            self.refuse(changed, "request-conflict")
            self.refuse(self.read(lookup=changed), "request-conflict")
        self.refuse(dict(PAUSE_A, requestId="late"), "stale-epoch")
        self.refuse(mutation("drain", "reverse", BACK, direction="rollback", target=B), "not-retained")
        self.inspect(BACK)

    def test_silence_before_write_and_after_takeover_including_failed_readback(self):
        for cut, events in (("before", []), ("taken", ["taken"]), ("committed", ["taken", "released"])):
            with self.subTest(cut=cut):
                self.reset(worker="stopped")
                self.inspect(DEAD)
                self.peer.cut = cut
                send = (lambda _: None) if cut == "before" else self.peer
                self.violation(send, TAKE, "lost-reply")
                self.assertEqual(self.events, events)
                self.violation(Mock(side_effect=ConnectionError(PRIVATE)),
                               self.read(lookup=TAKE), "lost-reply")
                self.assertEqual(self.events, events)
                if cut == "before":
                    self.refuse(self.read(lookup=TAKE), "unresolved")
                    self.blocked_event(self.peer.start_resident, "not-released", DEAD)
                elif cut == "taken":
                    partial = dict(DEAD, authority=authority("recovery-1", 8, 12),
                                   pending=dict(requestId="replace", phase="taken"))
                    self.pending_history(TAKE, partial)
                    self.refuse(dict(TAKE, requestId="new", inspection=partial), "transition-pending")
                    self.blocked_event(self.peer.start_resident, "transition-pending", partial)
                    with patch.dict(self.peer.installed, a1=b"drift"):
                        self.refuse(self.read(selected=A), "changed-bytes")
                        self.pending_history(TAKE, partial)
                    self.inspect(partial)
                else:
                    with patch.dict(self.peer.installed, a1=b"drift"):
                        self.history(TAKE, RELEASED, TAKEN)
                        self.refuse(self.read(selected=A), "changed-bytes")
                        self.refuse(dict(TAKE, requestId="new", inspection=RELEASED), "changed-bytes")
                    self.history(TAKE, RELEASED, TAKEN)
                    self.inspect(RELEASED)

    def test_interrupted_switch_blocks_both_directions_and_lost_commit_is_readable(self):
        for index in (1, 3):
            command, after, receipt = STEPS[index]
            before = command["inspection"]
            for offset, cut in enumerate(("staged", "selected", "committed"), 1):
                with self.subTest(op=command["op"], cut=cut):
                    self.through(index)
                    self.peer.cut = cut
                    self.violation(self.peer, command, "lost-reply")
                    self.assertEqual(self.events, TRACE[:STEP_END[index] + offset])
                    if cut == "committed":
                        with patch.dict(self.peer.installed, {after["selected"]["artifactId"]: b"drift"}):
                            self.history(command, after, receipt)
                            self.step_history(index, after)
                            self.refuse(self.read(selected=after["selected"]), "changed-bytes")
                            self.refuse(mutation("drain", "fresh", after, direction="update",
                                                 target=before["selected"]), "changed-bytes")
                        self.history(command, after, receipt)
                        self.inspect(after)
                        continue
                    pending = dict(before, pending=dict(requestId=command["requestId"], phase=cut))
                    if cut == "selected":
                        pending.update(selected=after["selected"], retained=after["retained"],
                                       rollbackEnabled=False, selection=after["selection"])
                    self.pending_history(command, pending, index)
                    for op, target in (("update", B), ("rollback", A)):
                        self.refuse(mutation(op, "another-" + op, pending, target=target), "transition-pending")
                    self.blocked_event(self.peer.start_resident, "transition-pending", pending)
                    with patch.dict(self.peer.installed, {pending["selected"]["artifactId"]: b"drift"}):
                        self.refuse(self.read(selected=pending["selected"]), "changed-bytes")
                        self.pending_history(command, pending, index)
                    self.inspect(pending)

    def test_lost_drain_receipt_keeps_admission_closed(self):
        self.through(0)
        self.peer.cut = "committed"
        self.violation(self.peer, PAUSE_A, "lost-reply")
        self.assertEqual(self.events, ["paused"])
        self.history(PAUSE_A, CLOSED_A, STEPS[0][2])
        self.blocked_event(self.peer.start_resident, "not-released", CLOSED_A)

    def test_strict_bounded_requests_and_non_echoing_refusals(self):
        self.reset(worker="stopped")
        raw = encode(TAKE)
        for bad in (raw[:-1], raw + raw, raw + b"\xff", raw.replace(b'"v":1', b'"v":true'),
                    raw.replace(b'"epoch":7', b'"epoch":6,"epoch":7'),
                    dict(TAKE, v=2), dict(TAKE, op="resume"), dict(TAKE, token=PRIVATE),
                    dict(TAKE, requestId="x" * 33), raw.replace(b'"epoch":7', b'"epoch":NaN')):
            self.refuse(bad, "invalid-request")
        self.refuse(raw.ljust(4097), "oversize-request")
        read = encode(self.read(selected=A))
        for size in (4095, 4096):
            self.unchanged(read.ljust(size), current=DEAD)
        self.inspect(DEAD)
        self.assertEqual(self.events, [])


class Mutants(Case):
    def test_live_owner_cannot_get_a_success_or_a_blanket_refusal(self):
        self.reset()
        command = dict(TAKE, inspection=LIVE)
        refusal = json.loads(self.refuse(command, "live-or-unknown-owner"))
        self.inspect(LIVE)
        success = dict(v=1, replyTo=refusal["replyTo"], mode="committed", selectedBytes="verified",
                       current=RELEASED, receipt=dict(TAKEN, request=command))
        self.violation(lambda _: encode(success), command, "missing-refusal", error="live-or-unknown-owner")
        self.violation(lambda _: encode(dict(refusal, error="invalid-request")), command,
                       "wrong-error", error="live-or-unknown-owner")
        self.violation(lambda _: encode(dict(refusal, stderr=PRIVATE)), command,
                       "unexpected-fields", error="live-or-unknown-owner")

    def test_unexpected_errors_and_noisy_peers_are_redacted(self):
        self.reset()
        read = self.read(selected=A)

        def noisy(data, channel):
            print(PRIVATE, file=getattr(sys, channel))
            return self.peer(data)

        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            self.violation(Mock(side_effect=ValueError(PRIVATE)), read, "peer-error")
            for channel in ("stdout", "stderr"):
                self.violation(lambda data: noisy(data, channel), read, "noisy-peer", current=LIVE)
        self.assertFalse(output.tell(), "peer diagnostics escaped")
        self.inspect(LIVE)

    def test_bound_logger_descriptors_and_exit_are_silent_and_restored(self):
        child = subprocess.run([sys.executable, "-BES", __file__, "--diagnostic-probe"],
                               capture_output=True, timeout=10)
        self.assertEqual(len(child.stdout) + len(child.stderr), 0, "peer diagnostics escaped")
        self.assertEqual(child.returncode, 0)

    def diagnostic_probe(self):
        self.reset()
        read = self.read(selected=A)
        out, err = sys.stdout, sys.stderr
        channels = {fd: (os.fstat(fd), os.get_inheritable(fd)) for fd in (1, 2)}
        logger = logging.Logger("guest")
        logger.addHandler(logging.StreamHandler(err))

        def flood():
            os.write(1, PRIVATE.encode() * 65536)
            out.write(PRIVATE)  # Buffered tail must not escape when stdout is restored.

        for emit, reason in ((lambda: logger.error(PRIVATE), "noisy-peer"),
                             (lambda: os.write(1, PRIVATE.encode()), "noisy-peer"),
                             (lambda: os.write(2, PRIVATE.encode()), "noisy-peer"),
                             (flood, "noisy-peer"), (lambda: sys.exit(PRIVATE), "peer-error")):
            def send(data):
                emit()
                return self.peer(data)

            self.violation(send, read, reason, current=LIVE)
            self.assertIs(sys.stdout, out)
            self.assertIs(sys.stderr, err)
            for fd, (original, inheritable) in channels.items():
                self.assertTrue(os.path.samestat(original, os.fstat(fd)))
                self.assertEqual(os.get_inheritable(fd), inheritable)
        self.inspect(LIVE)

    def test_redaction_malformed_ambiguous_and_unbound_replies(self):
        self.reset(worker="stopped")
        expect = dict(mode="committed", current=RELEASED, receipt=TAKEN)
        good = json.loads(check(self.peer, TAKE, **expect))
        raw = encode(good)
        for size in (4095, 4096):
            check(lambda _: raw.ljust(size), TAKE, **expect)
        mutants = [
            (b"", "lost-reply"), (raw.ljust(4097), "unbounded-reply"),
            (raw[:-1], "malformed-reply"), (raw + raw, "malformed-reply"),
            (raw + b"\xff", "malformed-reply"), (encode(dict(good, v=True)), "malformed-reply"),
            (raw.replace(b'"epoch":7', b'"epoch":6,"epoch":7'), "ambiguous-reply"),
            (encode(dict(good, error="refused")), "ambiguous-reply"),
            (encode(dict(good, replyTo="other")), "unbound-reply"),
            (encode(dict(good, mode="replay")), "wrong-mode"),
            (encode(dict(good, selectedBytes="unchecked")), "wrong-selectedBytes"),
            (encode(dict(good, stderr=PRIVATE)), "unexpected-fields"),
        ]
        for receipt in (dict(TAKEN, request=dict(TAKE, requestId="foreign")),
                        dict(TAKEN, request=dict(TAKE, coordinatorId="recovery-2")),
                        dict(TAKEN, request=dict(TAKE, confirm=False)),
                        dict(TAKEN, request=dict(TAKE, inspection=dict(DEAD, selection=True))),
                        dict(TAKEN, epoch=9), dict(TAKEN, selection=True)):
            mutants.append((encode(dict(good, receipt=receipt)), "wrong-receipt"))
        auth = RELEASED["authority"]
        for current in (DEAD, dict(RELEASED, fence=PRIVATE),
                        dict(RELEASED, authority=dict(auth, coordinatorId="recovery-2")),
                        dict(RELEASED, authority=dict(auth, authorityRef="another-session")),
                        dict(RELEASED, selection=True), dict(RELEASED, admission=True)):
            mutants.append((encode(dict(good, current=current)), "wrong-current"))
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            for index, (data, reason) in enumerate(mutants):
                with self.subTest(index=index, reason=reason):
                    self.assertNotEqual(data, raw)
                    self.violation(lambda _: data, TAKE, reason, **expect)
        self.assertFalse(output.tell(), "peer diagnostics escaped")
        self.assertEqual(self.events, ["taken", "released"])


if __name__ == "__main__":
    if sys.argv[1:] == ["--diagnostic-probe"]:
        Mutants().diagnostic_probe()
    else:
        unittest.main()
