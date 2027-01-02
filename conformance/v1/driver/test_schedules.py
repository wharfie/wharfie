"""Linux bounds and calibration regressions, outside the qualification inventory."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from contract import Violation, canonical
from oracle import public
from private_facts import Confirmation
from probes import finish_run
from processes import until
from recovery import fire_cut
from run import calibrate, peer
from schedules import (Transcripts, clock_step, dispatch, due_bounds, invocation, provably_early, sleep_until,
                       success, watch_wait)
from trial import HISTORY, Trial, correlate, create, fresh
from wire import good_wire, variant


def altered(change):
    """Edit each private export in place, exactly as the judge will see it."""
    original = Trial.snapshot

    def snapshot(t, env=None):
        observed = original(t, env)
        for run in observed["runs"]:
            change(t, run)
        return observed

    return patch.object(Trial, "snapshot", snapshot)


class Schedules(unittest.TestCase):
    def test_wire_wait_cannot_be_scheduled_at_claim(self):
        with peer(options, "presampled-capture") as cfg, tempfile.TemporaryDirectory() as directory:
            selected = variant(cfg, Path(directory), "split")
            with self.assertRaisesRegex(Violation, "^schedule-bracket$") as caught, \
                    fresh(selected, "wire-01", "split") as t:
                good_wire(t)
        replay = caught.exception.replay
        stamp, = [e for e in replay["order"] if e["action"] == "schedule-bracket"]
        self.assertEqual(stamp["scheduled"], t.history.prefix[1]["observedAtUnixMs"])
        self.assertLess(stamp["scheduled"], stamp["captureReapedMs"])
        # Every other fact agrees with the early schedule, including D.
        self.assertEqual(t.history.timer["dueAtUnixMs"], stamp["scheduled"] + t.ids.delay)
        self.assertEqual(replay["actions"][-1], "worker")

    def test_wire_exec_inside_the_clock_interval_is_inconclusive(self):
        # Every wall time is right and the grant is not provably early. Only
        # the worst-case end of the interval can refuse this exec.
        with peer(options) as cfg, tempfile.TemporaryDirectory() as directory:
            selected = variant(cfg, Path(directory), "split")
            with patch("wire.due_bounds", return_value=(0, float("inf"))), \
                    self.assertRaisesRegex(Violation, "^early-wire-release$"), \
                    fresh(selected, "wire-01", "split") as t:
                good_wire(t)
        self.assertEqual(t.history.current["status"], "COMPLETED")

    def test_wire_exec_is_compared_in_the_unit_of_its_bound(self):
        # The latest possible D is exactly at the exec, then 1 us after it.
        with peer(options) as cfg, tempfile.TemporaryDirectory() as directory:
            selected = variant(cfg, Path(directory), "split")
            for late in (0, .001):
                def bounds(*_):
                    return 0, t.observer.apps[1].at*1000 + late

                with self.subTest(late=late), patch("wire.due_bounds", bounds):
                    if late:
                        with self.assertRaisesRegex(Violation, "^early-wire-release$"), \
                                fresh(selected, "wire-01", "split") as t:
                            good_wire(t)
                    else:
                        with fresh(selected, "wire-01", "split") as t:
                            good_wire(t)

    def test_correlation_keeps_the_tightest_sample(self):
        def sampled(offsets):
            # A 2 ms pause falls before or after every clock reading but one.
            readings = []
            for n, offset in enumerate(offsets):
                before, after = (100, 200) if n == 5 else (2_000_000, 0) if n % 2 else (0, 2_000_000)
                start = n*10_000_000
                readings += [start, start+before+offset, start+before+after]
            clock = iter(readings)
            fake = SimpleNamespace(monotonic_ns=lambda: next(clock), time_ns=lambda: next(clock))
            with patch("trial.time", fake):
                return correlate()

        offset = 7_000_000_000
        self.assertEqual(sampled([offset]*8), (offset-200, offset+100))
        for step in (-50_000_000, 50_000_000):
            with self.subTest(step=step), self.assertRaisesRegex(Violation, "^clock-step$"):
                sampled([offset]*3 + [offset+step]*5)

    def test_real_takeover_waits_for_its_own_target(self):
        chosen = 123_456, 7  # no calculation in success() itself gives these
        with peer(options) as cfg, patch("schedules.invocation", return_value=chosen) as calculated, \
                patch("schedules.sleep_until", side_effect=Violation("waited")) as waited, \
                self.assertRaisesRegex(Violation, "^waited$"), \
                fresh(cfg, "timer-replay-01", "after") as t:
            success(t)
        calculated.assert_called_once_with("after", t.history.timer["dueAtUnixMs"], t.ids.delay)
        waited.assert_called_once_with(chosen[0], t.ids.delay + 2*chosen[1])

    def test_a_clock_step_can_use_up_the_takeover_margin(self):
        # Invoked at D - L/2 by the stepped clock is still lawful. One
        # millisecond before it is not.
        acquire = Trial.acquire

        def stepped(early):
            def acquired(t, **given):
                worker = acquire(t, **given)
                if given.get("takeover"):
                    worker.unix_ms = t.history.timer["dueAtUnixMs"] - t.ids.delay//2 - early
                return worker

            return patch.object(Trial, "acquire", acquired)

        with peer(options) as cfg:
            with stepped(0), fresh(cfg, "timer-replay-01", "before") as t:
                success(t)
            with stepped(1), self.assertRaisesRegex(Violation, "^takeover-before$"), \
                    fresh(cfg, "timer-replay-01", "before") as t:
                success(t)

    def test_takeover_target_survives_the_largest_accepted_clock_step(self):
        due = 1_000_000
        for delay in (2000, 60_000):
            # The offset can have been this much lower before the invocation.
            bounds = due_bounds(due, (-clock_step(delay), 0), (0, 0), delay)
            for trial in ("before", "after"):
                invoked, _ = invocation(trial, due, delay)
                with self.subTest(delay=delay, trial=trial):
                    dispatch(trial, delay, *bounds, invoked, invoked+1, max(invoked+2, bounds[1]))
        now, sleeps = 1000, []

        def sleep(seconds):
            nonlocal now
            sleeps.append(seconds)
            now += max(1, int(seconds*900))  # the wall clock runs slower

        with patch("schedules.wall", lambda: now), patch("schedules.time.sleep", sleep):
            sleep_until(2000, 1000)
            self.assertEqual(now, 2000)
            self.assertGreater(len(sleeps), 1)
            with self.assertRaisesRegex(Violation, "^wall-jump$"):
                sleep_until(3001, 1000)

    def test_future_start_is_refused_at_the_grant(self):
        with peer(options, "future-start") as cfg:
            with self.assertRaisesRegex(Violation, "^future-start$"), \
                    fresh(cfg, "timer-replay-01", "before") as t:
                t.admit()
                t.acquire()
                t.progress("COMPLETED", until() + t.ids.delay/1000)
        last = t.history.prefix[-1]
        self.assertEqual((last["type"], last["stepIndex"]), ("STARTED", 2))
        self.assertEqual(len(t.observer.apps), 1)  # verify never reached exec
        trial = SimpleNamespace(ids=SimpleNamespace(delay=2000))
        worker = SimpleNamespace(clock=None, offset=(0, 400_000), releases=[SimpleNamespace(at=1.5)])
        with patch("trial.correlate", return_value=(0, 400_000)):
            Trial.check_grant(trial, worker, dict(observedAtUnixMs=1500))
            with self.assertRaisesRegex(Violation, "^future-start$"):
                Trial.check_grant(trial, worker, dict(observedAtUnixMs=1501))
        # After the grant the clock steps forward past the future stamp.
        with patch("trial.correlate", return_value=(50_000_000, 50_400_000)):
            with self.assertRaisesRegex(Violation, "^clock-step$"):
                Trial.check_grant(trial, worker, dict(observedAtUnixMs=1540))
            worker.clock = 9000  # a workflow clock is not host time
            Trial.check_grant(trial, worker, dict(observedAtUnixMs=9000))

    def test_due_interval_has_no_rounding_allowance(self):
        exact = due_bounds(2000, (0, 0), (0, 0), 2000)
        self.assertEqual(exact, (2000, 2000))
        for launch, early in [(1.9999, True), (2.0, False), (2.0005, False), (2.001, False)]:
            with self.subTest(launch=launch):
                self.assertEqual(provably_early(launch, exact), early)
        # Use the outer bounds of both correlations. A grant between them
        # can be lawful. An exec between them remains inconclusive.
        wide = due_bounds(2000, (0, 200_000), (-100_000, 100_000), 2000)
        self.assertEqual(wide, (1999.8, 2000.1))
        self.assertTrue(provably_early(1.9997, wide))
        self.assertFalse(provably_early(1.9999, wide))
        dispatch("before", 2000, *wide, 1001, 1499, 2000.1)
        with self.assertRaisesRegex(Violation, "^original-dispatch$"):
            dispatch("before", 2000, *wide, 1001, 1499, 2000)
        due_bounds(2000, (0, 0), (0, 3_000_000), 2000)
        with self.assertRaisesRegex(Violation, "^clock-step$"):
            due_bounds(2000, (0, 0), (0, 3_000_001), 2000)

    def test_wait_polls_are_paced_and_finish_before_due(self):
        now, polls, waits = 1000, [], []

        def poll(end):
            nonlocal now
            polls.append(now)
            now += 80
            t.poll_ms = now
            return dict(current=dict(status="WAITING"))

        def wait(ready, end, rule):
            nonlocal now
            waits.append(now)
            while not ready():
                now += 1

        notes = []
        t = SimpleNamespace(history=SimpleNamespace(timer=dict(firedAtUnixMs=None)), poll=poll,
                            ids=SimpleNamespace(delay=2000), observer=SimpleNamespace(wait=wait),
                            note=lambda action, **facts: notes.append(facts))
        with patch("schedules.wall", lambda: now):
            watch_wait(t, 2000, until())
        self.assertEqual(polls, [1000, 1130, 1260, 1390, 1520, 1650, 1780])
        self.assertEqual(len(waits), len(polls))
        self.assertLess(polls[-1] + 80, 2000)
        self.assertEqual(now, 2000)
        self.assertEqual(notes, [dict(waiting=len(polls))])

    def test_redaction_matches_a_whole_fence(self):
        def line(**fields):
            return canonical(fields) + b"\n"

        long = "0123456789abcdef"*2
        known = {"name", "check", "status", "READY"}
        for fields, fence in [(dict(name="check", status="READY"), "e"),
                              (dict(name="check"), "check"), (dict(status="READY"), "READY"),
                              (dict(status="see"), "e"),  # left to the exact document comparison
                              (dict(status=long[:-1]), long)]:
            with self.subTest(accepted=fields):
                public(line(**fields), fences={fence}, known=known)
        for fields, fence in [(dict(status="e"), "e"), (dict(e=1), "e"), (dict(status=[dict(name=long)]), long),
                              (dict(status="attempt:"+long+"."), long), ({"x"+long: 1}, long),
                              (dict(status="<" + "é"*8 + ">"), "é"*8)]:
            with self.subTest(refused=fields), self.assertRaisesRegex(Violation, "^redaction$"):
                public(line(**fields), fences={fence}, known=known)

    def test_short_fences_can_occur_in_ordinary_words(self):
        with peer(options, "short-fence") as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            success(t)
            self.assertEqual(t.history.fences, {"check", "e"})

    def test_calibration_needs_the_named_change_at_its_own_observation(self):
        # Each first failure has the expected assertion string.
        with peer(options, "projection-drift") as cfg:
            with self.assertRaisesRegex(Violation, "^mutant-site$"):
                calibrate(cfg, "admission-drift", "before", "projection")

            def collateral(t, run):
                if run["head"] == 4:
                    run["cursor"]["disposition"] = "ACTIVITY_RUNNING"

            with altered(collateral), self.assertRaisesRegex(Violation, "^mutant-delta$"):
                calibrate(cfg, "projection-drift", "before", "projection")

    def test_mixed_admission_is_one_retained_decision(self):
        arguments = "mixed-admission", "conflict-race", "admission-winner"
        with peer(options, "mixed-admission") as cfg:
            with self.assertRaisesRegex(Violation, "^admission-winner$") as caught:
                calibrate(cfg, *arguments)
        self.assertEqual(caught.exception.replay["actions"][-1], "race-P-Q")

        # An export of Q over P's stored bytes has the same first failure.
        def exported(t, run):
            other = dict(path=str(t.other))
            for record in (run["events"][0]["body"], run["receipt"], run["invocations"][0]):
                record["input"] = other

        with peer(options) as cfg, altered(exported), self.assertRaisesRegex(Violation, "^mutant-delta$"):
            calibrate(cfg, *arguments)

    def test_only_executing_work_needs_the_activity_setting(self):
        for op, trial, last in [("start", "worker-missing", "write-A"), ("inspect", "worker-relative", "start"),
                                ("drain", "worker-relative", "inspect-completed"),
                                ("output", "worker-missing", "delete")]:
            with self.subTest(op=op), peer(options, "eager-"+op) as cfg:
                with self.assertRaisesRegex(Violation, "^exit-code$") as caught, \
                        fresh(cfg, "settings-01", trial) as t:
                    finish_run(t, trial)
                    t.output()
                self.assertEqual(caught.exception.replay["actions"][-1], last)

    def test_withheld_receipt_needs_its_descriptor_and_confirmation(self):
        physical = dict(leaderExitCode=0, stdoutEnded=True, groupExited=True)
        ordinary, denied = canonical(physical), canonical(dict(physical, group=False, eligible=False))
        raw = b"complete guard transcript"
        seal = hashlib.sha256(raw + ordinary).digest()
        kept, lost = Confirmation(seal, b"", True), Confirmation(b"", b"", False)
        app = SimpleNamespace(pid=3, parent=4)
        alive, dead = {4: 1.0}, {4: 1.0, 5: .5}
        for data, linked, times, withheld, confirmation, valid in [
                (ordinary, False, alive, True, kept, True), (ordinary, True, alive, True, kept, True),
                (ordinary, False, {4: 1.0, 5: 2.0}, True, kept, True),  # it drained afterwards
                (denied, False, alive, True, None, True), (ordinary, False, alive, True, None, False),
                (ordinary, False, alive, True, lost, False), (ordinary, True, dead, True, lost, True),
                (ordinary, False, dead, True, lost, False), (ordinary, True, dead, True, kept, False),
                (denied, True, dead, True, None, True), (ordinary, True, dead, False, None, True),
                (denied, True, dead, False, None, False)]:
            with self.subTest(denied=data == denied, linked=linked, times=times, withheld=withheld,
                              confirmation=confirmation), tempfile.TemporaryDirectory() as directory:
                base = Path(directory).resolve()
                fds = []
                try:
                    for name, body in (("frames", raw), ("receipt", data)):
                        create(base / name, body)
                        fds.append(os.open(base / name, os.O_PATH | os.O_CLOEXEC))
                    if not linked:
                        (base / "receipt").unlink()
                    files = Transcripts.__new__(Transcripts)
                    files.root = base
                    files.observer = SimpleNamespace(exit_times=times, caller=lambda pid: 5)
                    with patch.object(files, "candidates", return_value=list(zip(fds, (raw, data)))):
                        if valid:
                            files.exit_facts(app, fds[0], raw, withheld=withheld, confirmation=confirmation)
                        else:
                            with self.assertRaisesRegex(Violation, "^guard-exit-evidence$"):
                                files.exit_facts(app, fds[0], raw, withheld=withheld,
                                                 confirmation=confirmation)
                finally:
                    for fd in fds:
                        os.close(fd)

    def test_fire_and_claim_can_precede_started(self):
        with peer(options, "fire-claim", combined=True) as cfg:
            for case, live, trial in [("stale-owner-01", True, "fire-first"),
                                      ("timer-consumed-01", False, "after-fire")]:
                with self.subTest(trial=trial), fresh(cfg, case, trial) as t:
                    fire_cut(t, after=True, live=live)
                    t.trace()
                    events = t.history.prefix
                    self.assertEqual([e["type"] for e in events], HISTORY[:6] + ["ABANDONED"] + HISTORY[5:])
                    self.assertEqual(events[4]["transaction"], events[5]["transaction"])
                    self.assertIs(events[6]["body"]["started"], False)
                    self.assertEqual([a["generation"] for a in t.history.attempts], [1, 1, 2])
            with fresh(cfg, "timer-replay-01", "due") as t:
                success(t)
                fired, claimed, started = (e["transaction"] for e in t.history.prefix[4:7])
                self.assertEqual((claimed, started), (fired, fired+1))


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
