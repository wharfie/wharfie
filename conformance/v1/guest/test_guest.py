import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import Mock

from client import Violation, check, encode
from peer import Guest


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


class Case(unittest.TestCase):
    def reset(self, **facts):
        self.events = []
        self.peer = Guest(SCOPE, RELEASES, self.events.append, **facts)
        self.reads = 0

    def read(self, **selector):
        self.reads += 1
        return dict(v=1, op="inspect", requestId=f"read-{self.reads}", scope=SCOPE, **selector)

    def inspect(self, expected):
        check(self.peer, self.read(selected=expected["selected"]), current=expected)

    def through(self, count):
        self.reset()
        self.inspect(LIVE)
        for command, after, receipt in STEPS[:count]:
            check(self.peer, command, mode="committed", receipt=receipt, current=after)
            self.inspect(after)

    def refuse(self, request, reason):
        before = list(self.events)
        check(self.peer, request, error=reason)
        self.assertEqual(self.events, before)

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
        command = dict(TAKE, inspection=seen)
        check(other, command, mode="committed", current=dict(RELEASED, scope=scope, selected=release),
              receipt=dict(TAKEN, request=command))
        self.refuse(self.read(lookup=command), "wrong-scope")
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
        check(self.peer, TAKE, mode="replay", current=fresh, receipt=TAKEN)
        self.inspect(fresh)
        self.assertEqual(self.events, ["taken", "released"])

    def test_drain_update_rollback_and_historical_readback(self):
        self.through(4)
        for command, _, receipt in STEPS:
            check(self.peer, self.read(lookup=command), mode="readback", current=BACK, receipt=receipt)
            check(self.peer, command, mode="replay", current=BACK, receipt=receipt)
        self.inspect(BACK)
        self.assertEqual(self.events, ["paused", "staged", "selected", "updated",
                                       "paused", "staged", "selected", "rolled-back"])

    def test_busy_pause_is_not_quiescence(self):
        self.reset(unfinished=True)
        busy = dict(LIVE, unfinished=True)
        self.inspect(busy)
        pause = dict(PAUSE_A, inspection=busy)
        paused = dict(busy, admission=2, closedBy="pause-a")
        receipt = decision(pause, "paused", 7, 1)
        check(self.peer, pause, mode="committed", current=paused, receipt=receipt)
        self.refuse(dict(UPDATE, inspection=paused), "unfinished")
        self.inspect(paused)
        self.peer.finish_work()
        check(self.peer, self.read(lookup=pause), mode="readback", current=CLOSED_A, receipt=receipt)
        check(self.peer, UPDATE, mode="committed", current=LIVE_B, receipt=STEPS[1][2])


class Refusals(Case):
    def test_wrong_scope_selection_and_bytes(self):
        self.reset(worker="stopped")
        for key in SCOPE:
            foreign = {**SCOPE, key: "blood" if key == "engine" else "other"}
            self.refuse(dict(self.read(selected=A), scope=foreign), "wrong-scope")
            self.refuse(dict(TAKE, inspection=dict(DEAD, scope=foreign)), "wrong-scope")
        for wrong in (OTHER_A, B, dict(A, artifactId="b1")):
            self.refuse(self.read(selected=wrong), "wrong-selection")
            self.refuse(dict(TAKE, inspection=dict(DEAD, selected=wrong)), "wrong-selection")
        self.peer.installed["a1"] = b"changed"
        self.refuse(self.read(selected=A), "changed-bytes")
        self.refuse(TAKE, "changed-bytes")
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
        for worker in ("live", "unknown"):
            self.peer.worker = worker
            self.refuse(TAKE, "stale-inspection")
            seen = dict(DEAD, worker=worker)
            self.inspect(seen)
            self.refuse(dict(TAKE, inspection=seen), "live-or-unknown-owner")
        self.assertEqual(self.events, [])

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
        self.refuse(dict(ROLLBACK, target=OTHER_A), "not-retained")
        self.refuse(dict(ROLLBACK, op="update"), "wrong-drain")
        self.peer.worker = "live"
        self.refuse(dict(ROLLBACK, inspection=dict(CLOSED_B, worker="live")), "live-or-unknown-owner")
        self.peer.worker = "stopped"
        self.peer.installed["a1"] = b"changed"
        self.refuse(ROLLBACK, "changed-bytes")
        self.inspect(CLOSED_B)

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
        for cut, reason in (("before", "unresolved"), ("taken", "interrupted-takeover"),
                            ("committed", None)):
            with self.subTest(cut=cut):
                self.reset(worker="stopped")
                self.inspect(DEAD)
                self.peer.cut = cut
                send = (lambda _: None) if cut == "before" else self.peer
                self.violation(send, TAKE, "lost-reply")
                self.violation(Mock(side_effect=ConnectionError(PRIVATE)),
                               self.read(lookup=TAKE), "lost-reply")
                if reason:
                    self.refuse(self.read(lookup=TAKE), reason)
                    partial = dict(DEAD, authority=authority("recovery-1", 8, 12),
                                   pending=dict(requestId="replace", phase="taken"))
                    self.inspect(DEAD if cut == "before" else partial)
                    if cut == "taken":
                        self.refuse(dict(TAKE, requestId="new", inspection=partial), "transition-pending")
                    self.assertEqual(self.events, [] if cut == "before" else ["taken"])
                else:
                    check(self.peer, self.read(lookup=TAKE), mode="readback",
                          current=RELEASED, receipt=TAKEN)
                    check(self.peer, TAKE, mode="replay", current=RELEASED, receipt=TAKEN)
                    self.assertEqual(self.events, ["taken", "released"])

    def test_interrupted_switch_blocks_both_directions_and_lost_commit_is_readable(self):
        for index in (1, 3):
            command, after, receipt = STEPS[index]
            before = command["inspection"]
            for cut in ("staged", "selected", "committed"):
                with self.subTest(op=command["op"], cut=cut):
                    self.through(index)
                    self.peer.cut = cut
                    self.violation(self.peer, command, "lost-reply")
                    if cut == "committed":
                        check(self.peer, self.read(lookup=command), mode="readback",
                              current=after, receipt=receipt)
                        self.inspect(after)
                        continue
                    pending = dict(before, pending=dict(requestId=command["requestId"], phase=cut))
                    if cut == "selected":
                        pending.update(selected=after["selected"], retained=after["retained"],
                                       rollbackEnabled=False, selection=after["selection"])
                    self.refuse(self.read(lookup=command), "interrupted-switch")
                    self.refuse(command, "interrupted-switch")
                    for op in ("update", "rollback"):
                        self.refuse(mutation(op, "another", pending, target=B), "transition-pending")
                    self.inspect(pending)

    def test_lost_drain_receipt_keeps_admission_closed(self):
        self.through(0)
        self.peer.cut = "committed"
        self.violation(self.peer, PAUSE_A, "lost-reply")
        check(self.peer, self.read(lookup=PAUSE_A), mode="readback",
              current=CLOSED_A, receipt=STEPS[0][2])
        self.inspect(CLOSED_A)
        self.assertEqual(self.events, ["paused"])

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
            check(self.peer, read.ljust(size), current=DEAD)
        self.inspect(DEAD)
        self.assertEqual(self.events, [])


class Mutants(Case):
    def test_live_owner_cannot_get_a_success_or_a_blanket_refusal(self):
        self.reset()
        command = dict(TAKE, inspection=LIVE)
        refusal = json.loads(self.peer(encode(command)))
        success = dict(v=1, replyTo=refusal["replyTo"], mode="committed",
                       current=RELEASED, receipt=dict(TAKEN, request=command))
        self.violation(lambda _: encode(success), command, "missing-refusal", error="live-or-unknown-owner")
        self.violation(lambda _: encode(dict(refusal, error="invalid-request")), command,
                       "wrong-error", error="live-or-unknown-owner")

    def test_redaction_malformed_ambiguous_and_unbound_replies(self):
        self.reset(worker="stopped")
        raw = self.peer(encode(TAKE))
        good = json.loads(raw)
        expect = dict(mode="committed", current=RELEASED, receipt=TAKEN)
        for size in (4095, 4096):
            check(lambda _: raw.ljust(size), TAKE, **expect)
        mutants = [
            (b"", "lost-reply"), (raw.ljust(4097), "unbounded-reply"),
            (raw[:-1], "malformed-reply"), (raw + raw, "malformed-reply"),
            (b"\xff", "malformed-reply"), (encode(dict(good, v=True)), "malformed-reply"),
            (raw.replace(b'"epoch":7', b'"epoch":6,"epoch":7'), "ambiguous-reply"),
            (encode(dict(good, error="refused")), "ambiguous-reply"),
            (encode(dict(good, replyTo="other")), "unbound-reply"),
            (encode(dict(good, mode="replay")), "wrong-mode"),
            (encode(dict(good, receipt=dict(TAKEN, request=dict(TAKE, requestId="foreign")))), "wrong-receipt"),
            (encode(dict(good, receipt=dict(TAKEN, epoch=9))), "wrong-receipt"),
            (encode(dict(good, current=DEAD)), "wrong-current"),
            (encode(dict(good, current=dict(RELEASED, fence=PRIVATE))), "wrong-current"),
            (encode(dict(good, stderr=PRIVATE)), "unexpected-fields"),
        ]
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            for data, reason in mutants:
                with self.subTest(reason=reason):
                    self.violation(lambda _: data, TAKE, reason, **expect)
        self.assertEqual(output.getvalue(), "")
        self.assertEqual(self.events, ["taken", "released"])


if __name__ == "__main__":
    unittest.main()
