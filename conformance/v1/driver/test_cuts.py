"""Linux schedule regressions, outside the versioned qualification inventory."""
import argparse
from contextlib import closing
import ctypes
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from boundaries import admission
from contract import Violation
from processes import EntryAudit, ReceiptReads, RustChannel, until
from recovery import delayed_reporter, finish_app, fire_cut, guard, held, interrupted_drain, prepared_exit
from roots import race
from run import paired, peer
from schedules import (CaptureClock, Transcripts, check_samples, cleanup, dispatch, first_worker,
                       success, watch_wait)
from trial import create, fresh
from wire import hostile, variant


def park_mapper_removals(obs, commands):
    # These start commands have only the scratch audit. Hold the original
    # rmdir calls after it has armed their returns, before ptrace resumes.
    callers = {c.proc.pid for c in commands}
    proceed = obs.proceed

    def hold(pid, sig):
        if pid in callers and pid in obs.io_stops:
            obs.parked.add(pid)
        else:
            proceed(pid, sig)

    with patch.object(obs, "proceed", hold):
        obs.wait(lambda: obs.parked == callers, until())


class Cuts(unittest.TestCase):
    def test_drain_requires_a_live_owner_and_release_before_reply(self):
        for fault, rule in [("exit-before-drain", "drain-worker"), ("early-drain", "drain-release"),
                            ("early-drain-prefix", "drain-release")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"), \
                        fresh(cfg, "timer-replay-01", "due") as t:
                    t.admit()
                    worker = t.acquire(clock=1)
                    t.progress("WAITING", until())
                    if fault == "exit-before-drain":
                        t.observer.wait(lambda: worker.proc.returncode is not None, until())
                        self.assertEqual(worker.proc.returncode, 0)
                    t.drain(worker)
                self.assertNotIn("drain", t.actions)
                self.assertEqual(t.history.anchor["authority"]["state"], "ACTIVE")

    def test_drain_can_answer_while_released_worker_is_still_alive(self):
        with peer(options) as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            obs = t.observer

            def delay_exit(pid, number, args):
                if pid in obs.commands:
                    return False

            t.admit()
            worker = t.acquire(clock=1, audit=EntryAudit((231,), delay_exit))
            t.progress("WAITING", until())
            stop = t.stop

            def after_reply(command, code):
                obs.wait(lambda: worker.proc.pid in obs.parked, until())
                self.assertIsNone(worker.proc.returncode)
                self.assertEqual(t.history.anchor["authority"],
                                 dict(epoch=worker.epoch, state="IDLE", sessionDigest=None))
                obs.unpark(worker.proc.pid)
                stop(command, code)

            with patch.object(t, "stop", after_reply):
                t.drain(worker)
            self.assertEqual(worker.proc.returncode, 0)

    def test_scratch_needs_ordered_removal_of_the_actual_directory(self):
        # WNOWAIT leaves a zombie in the early removals. The link control
        # reaps first but reaches the directory through a symlink.
        for fault in ("mapper-before-reap", "activity-before-reap", "mapper-cleanup-link", "retained-scratch"):
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, "^scratch-reap-order$"), \
                        fresh(cfg, "timer-replay-01", "due") as t:
                    if fault == "retained-scratch":
                        worker, app = held(t)
                        t.kill(worker)
                        finish_app(t, app)
                        self.assertTrue((t.base / "moved").is_dir())
                        self.assertFalse(os.path.lexists(app.scratch))
                    else:
                        t.admit()
                        worker = t.acquire(clock=1)
                        t.progress("WAITING", until())
                        t.drain(worker)
                obs = t.observer
                if fault.startswith("mapper-"):
                    app, = obs.mappers
                    self.assertIn(app.pid, obs.mapper_reaped)
                else:
                    app, = obs.apps
                    self.assertIn(app.pid, obs.guard_reaped)
                self.assertEqual(obs.exits[app.pid], 0)
                # Even after TemporaryDirectory has removed a hidden inode,
                # replay must not award cleanup to the engine.
                self.assertFalse(os.path.lexists(app.scratch))
                with self.assertRaisesRegex(Violation, "^scratch-reap-order$"):
                    obs.scratch.verify(app)

    def test_scratch_waits_for_the_last_helper(self):
        for fault in ("none", "helper-before-reap"):
            with self.subTest(fault=fault), peer(options, fault) as cfg, \
                    tempfile.TemporaryDirectory() as directory:
                selected = variant(cfg, Path(directory), "helper")
                if fault == "none":
                    with fresh(selected, "wire-01", "helper") as t:
                        hostile(t)
                else:
                    with self.assertRaisesRegex(Violation, "^scratch-reap-order$"), \
                            fresh(selected, "wire-01", "helper") as t:
                        hostile(t)
                obs = t.observer
                app, = obs.apps
                helper, = obs.helpers
                self.assertIn(app.pid, obs.guard_reaped)
                self.assertEqual((obs.exits[app.pid], obs.exits[helper.pid]), (0, -9))
                self.assertEqual(app.pid in obs.scratch.cleaned, fault == "none")

    def test_killed_remover_cannot_get_credit_for_judge_cleanup(self):
        with peer(options) as cfg, self.assertRaisesRegex(Violation, "^io-exit-missing$"), \
                fresh(cfg, "admission-01", "same-race") as t:
            t.write("A")
            obs = t.observer
            cmd = t.command("start")
            park_mapper_removals(obs, [cmd])
            mapper, = obs.mappers
            self.assertTrue(obs.group_reaped(mapper))
            mapper.scratch.rmdir()
            cmd.kill()  # no resume, hence no observed return from the remover
            t.finish(cmd, expected=-9)
            self.assertIn(cmd.proc.pid, obs.io_stops)
            with self.assertRaisesRegex(Violation, "^scratch-reap-order$"):
                obs.stopped(mapper, 0)

    def test_concurrent_mapper_removals_and_dangling_replacement(self):
        with peer(options) as cfg, fresh(cfg, "admission-01", "same-race") as t:
            t.write("A")
            obs = t.observer
            commands = [t.command("start"), t.command("start")]
            park_mapper_removals(obs, commands)
            self.assertEqual(len(obs.scratch.pending), 2)
            for cmd in commands:
                obs.unpark(cmd.proc.pid)
            for cmd in commands:
                t.finish(cmd)
                obs.mapped_by(cmd, t.path)
            self.assertEqual(obs.scratch.cleaned, {m.pid for m in obs.mappers})
            mapper = obs.mappers[0]
            mapper.scratch.symlink_to(t.base / "absent")
            try:
                with self.assertRaisesRegex(Violation, "^scratch-cleanup$"):
                    obs.stopped(mapper, 0)
                self.assertTrue(mapper.scratch.is_symlink())
            finally:
                mapper.scratch.unlink()

    def test_prepared_exit_after_owner_reap(self):
        with peer(options) as cfg, fresh(cfg, "pre-start-01", "claimed") as t:
            t.admit()
            pid = None

            def hold_exit(task, number, args):
                if task == pid:
                    return False

            # Hold the real prepared guard at exit_group, past worker EOF.
            cut = t.cut("claimed", 2, t.ids.attempt(0))
            worker = t.acquire(cuts=[cut], audit=EntryAudit((231,), hold_exit))
            t.hit(worker)
            pid = t.observer.prepared(worker)
            end = until()
            t.kill(worker)
            t.observer.wait(lambda: pid in t.observer.parked, end)
            with self.assertRaisesRegex(Violation, "^prepared-guard-exit$"):
                prepared_exit(t, pid, time.monotonic()+.02)
            t.observer.unpark(pid)
            prepared_exit(t, pid, end)
            # An empty live set alone cannot account for the requested PID.
            with self.assertRaisesRegex(Violation, "^prepared-guard-exit$"):
                prepared_exit(t, os.getpid(), time.monotonic()+.02)

    def test_release_cleanup_is_allowed_to_follow_waiting(self):
        with peer(options, "slow-cleanup") as cfg:
            cfg.release = True
            with fresh(cfg, "timer-replay-01", "before") as t:
                t.admit()
                first_worker(t, None, False)
                order = [event["action"] for event in t.log]
                self.assertLess(order.index("capture-cleanup"), order.index("kill-reap"))
                self.assertIn("release-arm-ignored", order)
        # A thread idle in its own one-byte read never returns. It must not
        # hold up this cleanup, nor count as unfinished when its process is
        # killed or simply exits.
        with peer(options, "idle-reader") as cfg:
            with fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                worker = t.acquire(clock=1)
                t.progress("WAITING", until())
                self.assertTrue(t.observer.receiving - {worker.proc.pid})
                t.drain(worker)
            cfg.release = True
            with fresh(cfg, "timer-replay-01", "after") as t:
                t.admit()
                first_worker(t, None, False)
        # No offered control in 'after': this isolates a missing unlink.
        with peer(options, "uncleaned") as cfg:
            cfg.release = True
            with self.assertRaisesRegex(Violation, "^release-cleanup$") as caught:
                with fresh(cfg, "timer-replay-01", "after") as t:
                    t.admit()
                    first_worker(t, None, False)
            self.assertNotIn("kill-reap", caught.exception.replay["actions"])

    def test_only_the_guard_can_write_the_complete_source(self):
        with peer(options, "split-transcript") as cfg, fresh(cfg, "timer-replay-01", "before") as t:
            t.admit()
            proof, _ = first_worker(t, None, True)
            self.assertTrue(proof == (t.witness / "wire").read_bytes())
            self.assertIn("cleanup-ack", t.actions)
        for fault, release in [("repair-transcript", False), ("repair-transcript", True),
                               ("rewrite-transcript", False), ("overlap-transcript", False),
                               ("late-transcript", False)]:
            with self.subTest(fault=fault, release=release), peer(options, fault) as cfg:
                cfg.release = release
                with self.assertRaisesRegex(Violation, "^transcript-source$") as caught:
                    with fresh(cfg, "timer-replay-01", "after" if release else "before") as t:
                        t.admit()
                        first_worker(t, None, not release)
                # All frames agree at settlement. A mutation after the
                # capture ACK must still be observed through cleanup.
                self.assertEqual(t.history.current["status"], "WAITING")
                actions = caught.exception.replay["actions"]
                self.assertEqual("capture-ack" in actions, fault == "late-transcript")
                self.assertNotIn("kill-reap", actions)

    def test_retained_file_must_match_the_accepted_guard_bytes(self):
        with peer(options) as cfg, fresh(cfg, "guard-01", "owner-finish") as t, \
                closing(Transcripts(t)) as files:
            worker, app = held(t, audit=files)
            t.kill(worker)
            finish_app(t, app, files)
            # Change the pinned file outside the traced tree. Only the
            # accepted-byte digest distinguishes this same-size substitute.
            path = t.root / "positive.frames"
            substitute = bytes(path.stat().st_size)
            path.write_bytes(substitute)
            with self.assertRaisesRegex(Violation, "^guard-evidence$"):
                files.match(app, substitute, retained="guard-evidence")

    def test_cleanup_tracks_the_source_not_its_name_or_a_settlement_copy(self):
        with peer(options) as cfg, fresh(cfg, "guard-01", "owner-finish") as t, \
                closing(Transcripts(t)) as files:
            worker, app = held(t, audit=files)
            t.kill(worker)
            finish_app(t, app, files)
            raw = t.history.physical(t.observer, [0])
            fd = files.match(app, raw, retained="guard-evidence")
            # Keep the original transcript but remove only its exit receipt.
            (t.root / "positive.exit").unlink()
            with self.assertRaisesRegex(Violation, "^guard-exit-evidence$"):
                files.exit_facts(app, fd, raw, withheld=False)
            # Exercise the cleanup predicate on this isolated guard output.
            # A rename hides the original name, not the live inode.
            original = Path(os.readlink(f"/proc/self/fd/{fd}"))
            renamed = original.rename(t.root / "temporary")
            with self.assertRaisesRegex(Violation, "^transcript-cleanup$"):
                cleanup(t, fd, files.scratch, until())
            create(t.root / "settlement.frames", raw)
            renamed.unlink()
            # The link count alone cannot establish a complete observation.
            # Model an unlink whose return stop is still outstanding.
            t.build.release = True
            t.observer.io_stops[pid := os.getpid()] = lambda _: None
            with self.assertRaisesRegex(Violation, "^release-cleanup$"), \
                    patch.object(t.history, "timer", dict(dueAtUnixMs=9_000_000_000_000)):
                cleanup(t, fd, files.scratch, time.monotonic()+.02)
            del t.observer.io_stops[pid]
            t.build.release = False
            cleanup(t, fd, files.scratch, until())
            # A missing original path cannot vindicate a live directory.
            directory = os.open(t.root, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            try:
                with self.assertRaisesRegex(Violation, "^scratch-cleanup$"):
                    cleanup(t, fd, directory, until())
            finally:
                os.close(directory)
            with self.assertRaisesRegex(Violation, "^guard-evidence$"):
                files.match(app, raw, retained="guard-evidence")

    def test_guard_must_keep_private_evidence_after_success(self):
        for trial in ("owner-finish", "owner-exit-unconfirmed"):
            with self.subTest(trial=trial), peer(options, "drop-evidence") as cfg:
                with self.assertRaisesRegex(Violation, "^guard-evidence$") as caught:
                    with fresh(cfg, "guard-01", trial) as t:
                        guard(t)
                self.assertEqual(caught.exception.replay["actions"][-2:], ["kill-reap", "remove-gate"])

    def test_guard_facts_and_live_settlement(self):
        owner, live = "owner-exit-unconfirmed", "live-exit-unconfirmed"
        for fault, trial, rule in [
                ("none", owner, None), ("none", live, None),
                # Rust instead leaves a seal unread and keeps one receipt.
                ("socket-seal", owner, None), ("socket-seal", live, None),
                # The last thread can use either exit syscall, from any thread.
                ("plain-exit", live, None), ("thread-exit", live, None),
                ("drop-exit", "owner-finish", "guard-exit-evidence"),
                ("drop-exit", live, "guard-exit-evidence"),
                # The abandonment and the physical exit are both right. Only
                # the confirmation that reached the worker is wrong.
                ("ignore-withhold", owner, "guard-exit-evidence"),
                ("ignore-withhold", live, "guard-exit-evidence"),
                ("socket-seal-read", live, "guard-exit-evidence"),
                ("socket-seal-preadv2", live, "unobserved-confirmation"),
                ("socket-seal-fork", live, "unobserved-confirmation"),
                # Its seal still has a reader after the owner's death.
                ("socket-leaked-end", owner, "guard-exit-evidence"),
                ("socket-receipt-read", live, "guard-exit-evidence"),
                ("socket-early-withhold", live, "guard-delivery"),
                ("early-settle", live, "live-before-stop"),
                ("early-abandon", live, "guard-publication")]:
            with self.subTest(fault=fault, trial=trial), peer(options, fault) as cfg:
                if rule:
                    with self.assertRaisesRegex(Violation, f"^{rule}$"):
                        with fresh(cfg, "guard-01", trial) as t:
                            guard(t)
                else:
                    with fresh(cfg, "guard-01", trial) as t:
                        guard(t)

    def test_a_hidden_read_cannot_pass_for_an_unread_confirmation(self):
        pid = os.getpid()  # stands in for a worker at each syscall entry
        gate = RustChannel.__new__(RustChannel)
        gate.confirmation = bytes
        gate.reading = set()
        near, far = socket.socketpair()
        with near, far, tempfile.TemporaryFile() as receipt, tempfile.TemporaryFile() as frames:
            name = os.readlink(f"/proc/self/fd/{near.fileno()}")
            audit = SimpleNamespace(responses={name: gate}, channels={7: gate})
            observer = SimpleNamespace(caller=lambda _: pid, launchers={pid: audit})
            sources = {(info.st_dev, info.st_ino): (0, None)
                       for info in (os.fstat(f.fileno()) for f in (receipt, frames))}
            files = SimpleNamespace(observer=observer, sources=sources)
            app = SimpleNamespace(parent=7)
            # Each syscall with the index of the descriptor it reads.
            copies = [(9, 4), (40, 1), (275, 0), (276, 0), (326, 0)]
            # An ordinary receive is no better if RustChannel did not record
            # it, for example because another process of the worker made it.
            receives = [(0, 0), (19, 0), (45, 0), (47, 0), (275, 0), (276, 0), (299, 0), (327, 0)]
            for source, calls in [(near, receives), (receipt, copies), (frames, copies)]:
                for number, index in calls:
                    reads = ReceiptReads(files)
                    args = [0]*6
                    args[index] = source.fileno()
                    with self.subTest(number=number, transcript=source is frames):
                        self.assertIn(number, reads.numbers)  # else it never stops
                        self.assertIsNone(reads.observe(pid, number, args))
                        if source is frames:  # says nothing about the group
                            self.assertEqual(reads.confirmation(app, frames.fileno()), b"")
                            continue
                        with self.assertRaisesRegex(Violation, "^unobserved-confirmation$"):
                            reads.confirmation(app, frames.fileno())
            gate.reading.add(pid)  # as LaunchAudit's response leaves it at this stop
            reads = ReceiptReads(files)
            self.assertIsNone(reads.observe(pid, 45, [near.fileno()] + [0]*5))
            self.assertFalse(reads.opaque)
            # The guard can first write a file while a read of it is under way.
            info, memory = os.fstat(receipt.fileno()), ctypes.create_string_buffer(4)
            files.sources = {}
            returned = reads.observe(pid, 0, [receipt.fileno(), ctypes.addressof(memory), 4, 0, 0, 0])
            self.assertEqual(reads.confirmation(app, frames.fileno()), b"")
            files.sources[info.st_dev, info.st_ino] = 0, None
            with self.assertRaisesRegex(Violation, "^unobserved-confirmation$"):
                reads.confirmation(app, frames.fileno())
            ctypes.memmove(memory, b"exit", 4)
            returned(4)
            self.assertEqual(reads.confirmation(app, frames.fileno()), b"exit")

    def test_a_read_that_waited_across_a_permission_is_recorded(self):
        # Three worker threads wait on the socket after the first permission.
        # The first gets the header, and the others get what follows it.
        pid, seal = os.getpid(), bytes(range(32))
        buffer = ctypes.create_string_buffer(64)
        observer = SimpleNamespace(exit_times={7: 1.0}, io_stops={})
        gate = RustChannel(SimpleNamespace(observer=observer, proc=SimpleNamespace(pid=pid)),
                           7, "socket:[1]", bytes(8))
        gate.permissions, gate.header_sent = 1, True
        header, early, late = [gate.reply(pid, 0, [0, ctypes.addressof(buffer), 64, 0, 0, 0])
                               for _ in range(3)]

        def returns(read, data):
            ctypes.memmove(buffer, data, len(data))
            read(len(data))

        returns(header, b"\x01")
        self.assertTrue(gate.header_ack)
        # As the second permission and the guard's acknowledgement leave them.
        gate.permissions, gate.answers, gate.heard = 2, bytearray(b"\x01"), bytearray()
        returns(early, b"\x01")
        self.assertEqual((gate.heard, gate.received), (b"\x01", b""))
        gate.withheld = True  # as the hit leaves it
        gate.answers.extend(seal)
        # Nobody can tell what a read under way has already stored. Once its
        # task is dead the observer expects no return.
        gate.reading.add(pid)
        observer.io_stops[pid] = late
        with self.assertRaisesRegex(Violation, "^unobserved-confirmation$"):
            gate.confirmation(b"")
        observer.io_stops.clear()
        self.assertEqual(gate.confirmation(b"").received, b"")
        returns(late, seal)
        self.assertTrue(gate.header_ack)
        facts = gate.confirmation(b"")
        self.assertEqual((facts.sent, facts.received, facts.live), (seal, seal, True))

    def test_unchanged_replay_and_no_private_release_copy(self):
        for fault, rule in [("release-copy", "release-capture"), ("replay-file", "deleted-replay")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                cfg.release = fault == "release-copy"
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "timer-replay-01", "before" if cfg.release else "due") as t:
                        success(t)

    def test_losing_reporter_must_wait_and_stale_drainer_cannot_signal(self):
        with peer(options, "early-stale") as cfg, self.assertRaisesRegex(Violation, "^stale-supervision$"):
            with fresh(cfg, "stale-owner-01", "delayed-reporter") as t:
                delayed_reporter(t)
        with peer(options, "signal-on-refusal") as cfg, self.assertRaisesRegex(Violation, "^stale-signal$"):
            with fresh(cfg, "drain-01", "interrupted") as t:
                interrupted_drain(t)

    def test_ordinary_storage_is_checked_beyond_the_public_observation(self):
        # Both writers change a normal snapshot. Only one leaves an
        # unexported effect record. Both guards write separate exit facts.
        name = "effect-request"
        with peer(options, "unique-transactions") as cfg, tempfile.TemporaryDirectory() as directory:
            with fresh(variant(cfg, Path(directory), name), "wire-01", name) as t:
                hostile(t)
        with peer(options, "stored-effect") as cfg, tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(Violation, "^effect-record$"):
                with fresh(variant(cfg, Path(directory), name), "wire-01", name) as t:
                    hostile(t)

    def test_early_real_fire_hidden_behind_timely_hit(self):
        with peer(options, "early-fire") as cfg:
            with self.assertRaisesRegex(Violation, "^early-fire$") as caught:
                with fresh(cfg, "timer-replay-01", "before") as t:
                    success(t, collect=True)
            replay = caught.exception.replay
            self.assertEqual(replay["actions"][-1], "takeover")
            self.assertNotIn("fire-committed", [e["action"] for e in replay["order"]])

    def test_real_wait_cannot_be_scheduled_at_claim(self):
        for release, collect in [(False, True), (False, False), (True, False)]:
            with self.subTest(release=release, collect=collect), peer(options, "presampled-capture") as cfg:
                cfg.release = release
                with self.assertRaisesRegex(Violation, "^schedule-bracket$") as caught:
                    with fresh(cfg, "timer-replay-01", "before" if collect else "after") as t:
                        t.admit()
                        first_worker(t, None, collect)
                replay = caught.exception.replay
                stamp, = [e for e in replay["order"] if e["action"] == "schedule-bracket"]
                self.assertEqual(stamp["scheduled"], t.history.prefix[1]["observedAtUnixMs"])
                self.assertLess(stamp["scheduled"], stamp["captureReapedMs"])
                self.assertLessEqual(stamp["captureReapedMs"], stamp["firstWaitingMs"])
                self.assertEqual(stamp["hitMs"] is None, release)
                self.assertNotIn("capture-ack", replay["actions"])
                self.assertNotIn("kill-reap", replay["actions"])
        # An intentionally fixed workflow clock need not follow host time.
        with peer(options) as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            t.admit()
            first_worker(t, 1, False)
            self.assertEqual(t.history.timer["scheduledAtUnixMs"], 1)
            self.assertFalse(any(e["action"] == "schedule-bracket" for e in t.log))

    def test_schedule_uses_first_visible_wait_and_clock_uncertainty(self):
        observer = SimpleNamespace(apps=[SimpleNamespace(pid=3, at=.5)],
                                   exit_times={3: .9}, guard_reaped_at={3: 1.0})
        t = SimpleNamespace(observer=observer, ids=SimpleNamespace(delay=2000),
                            history=SimpleNamespace(timer=None), note=lambda *a, **k: None)
        worker = SimpleNamespace(unix_ms=100)
        with patch("schedules.correlate", return_value=(0, 0)) as offset, \
                closing(CaptureClock(t, None)) as clock:
            observer.on_capture_read(900)  # STARTED
            observer.on_capture_read(1010)  # first WAITING
            t.history.timer = dict(scheduledAtUnixMs=1010)
            observer.on_capture_read(1050)
            clock.check(worker, 1020)
            for scheduled, hit, public, high in [(1011, None, 1020, 0), (1010, None, 1009, 0),
                                                 (1010, 1009, None, 0), (1000, 1010, None, 1_000_000)]:
                t.history.timer["scheduledAtUnixMs"] = scheduled
                clock.hit_ms = hit
                offset.return_value = (0, high)
                with self.subTest(stamp=(scheduled, hit, public, high)), \
                        self.assertRaisesRegex(Violation, "^schedule-bracket$"):
                    clock.check(worker, public)
            offset.return_value = (0, 3_000_001)
            with self.assertRaisesRegex(Violation, "^clock-step$"):
                clock.check(worker, 1020)

    def test_visibility_uses_first_bytes_not_time_of_processing(self):
        # In both cases the post-read contains a valid fire at D. Only the
        # timestamp of the public reply distinguishes an early transition.
        timer = dict(firedAtUnixMs=None)

        def poll(end):
            timer["firedAtUnixMs"] = 2000
            return dict(current=dict(status="READY"))

        t = SimpleNamespace(history=SimpleNamespace(timer=timer), trial="before", poll=poll,
                            ids=SimpleNamespace(timer="T"), note=lambda *args, **kwargs: None)
        with patch("schedules.wall", return_value=1999):
            t.poll_ms = 2000
            watch_wait(t, 2000, until())
            timer["firedAtUnixMs"] = None
            t.poll_ms = 1999
            with self.assertRaisesRegex(Violation, "^early-fire$"):
                watch_wait(t, 2000, until())
        worker = SimpleNamespace(unix_ms=1001, samples=[[1100, 2000, 2000, None], [2001, 2000, None, 5]])
        hit = dict(timerId="T", nowUnixMs=2001)
        check_samples(t, worker, hit, 2000, received=2001)
        with self.assertRaisesRegex(Violation, "^poll-bracket$"):
            check_samples(t, worker, hit, 2000, received=2000)

    def test_dispatch_uses_both_ends_of_the_due_interval(self):
        dispatch("before", 2000, 1999, 2001, 1001, 1499, 2001)
        dispatch("after", 2000, 1999, 2001, 2002, 2100, 4001)
        for trial, o, r, x, rule in [
                ("before", 1000, 1499, 2001, "takeover-before"),
                ("before", 1001, 1500, 2001, "takeover-before"),
                ("before", 1001, 1499, 2000, "original-dispatch"),
                ("after", 2001, 2100, 4001, "takeover-after"),
                ("after", 2002, 2100, 4002, "original-dispatch")]:
            with self.subTest(order=(trial, o, r, x)), self.assertRaisesRegex(Violation, f"^{rule}$"):
                dispatch(trial, 2000, 1999, 2001, o, r, x)

    def test_same_verify_fence_in_two_successful_stores(self):
        # All physical starts and persisted facts match within each store.
        # Only verify reuses a token; the three capture fences are fresh.
        for release in (False, True):
            completed = []
            with self.subTest(release=release), peer(options, "release-reused-fence" if release
                                                     else "reuse-verify-fence") as cfg:
                cfg.release = release
                with self.assertRaisesRegex(Violation, "^proof-distinct-fences$"):
                    paired(cfg, lambda row: completed.append(row["trial"]))
            self.assertEqual(completed, ["before", "after", "after-entry"])

    def test_takeover_first_includes_the_pause_and_dispatch(self):
        for combined in (False, True):
            with self.subTest(combined=combined), peer(options, combined=combined) as cfg, \
                    fresh(cfg, "stale-owner-01", "takeover-first") as t:
                fire_cut(t, after=False, live=True)
                order = t.trace()["order"]
                self.assertEqual([e["head"] for e in order if e["action"] in
                                  ("check-wait", "takeover-dispatch")], [4, 7])
        with peer(options, "reset-dispatch") as cfg:
            with self.assertRaisesRegex(Violation, "^original-dispatch$") as caught:
                with fresh(cfg, "stale-owner-01", "takeover-first") as t:
                    fire_cut(t, after=False, live=True)
            self.assertEqual(caught.exception.replay["actions"][-1], "release-winner")

    def test_second_store_fails_at_publication(self):
        with peer(options, "second-store") as cfg:
            with self.assertRaisesRegex(Violation, "^publication-membership$") as caught:
                with fresh(cfg, "root-01", "after-publication") as t:
                    admission(t, True, True)
            self.assertEqual(caught.exception.replay["actions"][-1], "start-to-cut")

    def test_both_subjects_win_with_a_sleeping_contender(self):
        with peer(options) as left, peer(options, combined=True) as right:
            for subject, rival in ((left, right), (right, left)):
                with self.subTest(engine=subject.engine), fresh(subject, "root-01", "first-use-race") as t, \
                        fresh(rival, "root-01", "first-use-race") as other:
                    race(t, other)
                    queued, = [e for e in t.trace()["order"] if e["action"] == "queued-both"]
                    self.assertEqual((queued["holder"], queued["waiter"]), (subject.engine, rival.engine))
                    self.assertEqual(t.history.store["engine"], subject.engine)
                    self.assertEqual(t.history.epochs, [1])


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
