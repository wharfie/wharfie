"""Judge regression checks. Use real accepted inputs before each isolated change."""
import argparse
from contextlib import redirect_stdout
from copy import deepcopy
import ctypes
import errno
import fcntl
import io
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from boundaries import (admission, codec_inputs, inspect_stage, private_codec, race as admit_race,
                        root_exclusive)
from contract import MANIFEST, TRIALS, Violation, canonical, identity, matrix, packed, sha
from probes import (IDENTITY, consent_checks, corrupt, extra_rows, link_source, mutation, retained_link,
                    vector_trial)
from processes import (ClosedDescriptor, Command, EntryAudit, EVENT_EXIT, EVENT_SECCOMP, GET_SYSCALL_INFO,
                       GuardChannel, LaunchAudit, MapperTimeout, Observer, SIGNAL_CALLS, compose, int32,
                       pipe_end, refused, signal_target, syscall_stop, unresolved, until)
from recovery import delayed_reporter, fire_cut, guard, held, lost_delivery, preparation, stale_binding
from roots import other_revision, race
from run import EngineInventory, Inventory, peer, run_engine
from schedules import blocked, first_worker, lose, success, verdict, waiting
from trial import fresh
from wire import hostile, mapper_checks, variant


class Judge(unittest.TestCase):
    def test_exact_cells(self):
        ordinary = matrix(False, False)
        release = matrix(True, False)
        self.assertEqual((len(ordinary), len(release)), (183, 129))
        self.assertEqual((len(matrix(False, True)), len(matrix(True, True))), (188, 131))
        self.assertIn(("stale-owner-01", "delayed-reporter"), release)
        for trial in ("stale-head", "stale-epoch", "stale-session"):
            self.assertIn(("stale-owner-01", trial), ordinary-release)
        self.assertIn(("wire-01", "effect-request"), release)
        self.assertIn(("wire-01", "effect-request-failed"), release)
        self.assertIn(("codec-01", "order-equivalent"), release)
        self.assertIn(("codec-01", "exponent-upper"), release)
        self.assertLess(release, ordinary)
        self.assertIn(("timer-replay-01", "after"), release)
        self.assertFalse(any(case == "evidence-pair-01" for case, _ in release))
        self.assertIn(("timer-replay-60", "due"), matrix(False, True) - ordinary)
        self.assertEqual({trial for case, trial in matrix(True, True) - release
                          if case == "timer-replay-60"}, {"before", "after"})
        expected = sorted((key, trial) for key, values in TRIALS["controls"].items()
                          for trial in values)
        with redirect_stdout(io.StringIO()):
            audit = Inventory(expected)
            for case, trial in expected[:-1]:
                audit.accept(dict(case=case, trial=trial, seed=1))
            with self.assertRaisesRegex(Violation, "^missing-cells$"):
                audit.finish()
            with self.assertRaisesRegex(Violation, "^extra-cell$"):
                audit.accept(dict(case=case, trial=trial, seed=1))
            case, trial = expected[-1]
            with self.assertRaisesRegex(Violation, "^extra-cell$"):
                audit.accept(dict(case=case, trial=trial, seed=True))
            audit.accept(dict(case=case, trial=trial, seed=1))
            self.assertEqual(audit.finish(), len(expected))

    def test_wire_handlers_cannot_share_a_partition(self):
        cfg = argparse.Namespace(release=False, promotion=False, locks={"handler": {"sha256": "1"*64}})
        inventory = EngineInventory(cfg)
        first = dict(seed=1, case="wire-01", trial="effect-request", stagedVariant="effect-request",
                     delayMs=2000, witnessSha256="2"*64)
        with redirect_stdout(io.StringIO()):
            inventory.accept(first)
        with self.assertRaisesRegex(Violation, "^staged-variant$"):
            inventory.accept(dict(first, trial="effect-request-failed"))
        with self.assertRaisesRegex(Violation, "^shared-handler$"):
            inventory.accept(dict(first, trial="effect-request-failed", stagedVariant="effect-request-failed"))

    def test_private_replies_do_not_launder_bad_controls(self):
        common = dict(verificationVersion=1, verifierSha256="1"*64, transcriptSha256="2"*64)
        reply = dict(**common, status="REJECTED", reason="foreign-attempt")

        def check(response, status=0):
            verdict(status, packed(response), b"", "1"*64, "2"*64, {}, "evidence-foreign")

        check(reply)
        for change in (dict(reason="UNSUPPORTED"), dict(verificationVersion=True),
                       dict(transcriptSha256="0"*64), dict(verifierSha256="0"*64), dict(extra=1)):
            with self.assertRaisesRegex(Violation, "^verifier-shape$"):
                check(dict(reply, **change))
        with self.assertRaisesRegex(Violation, "^verifier-transport$"):
            check(reply, 5)

    def test_public_only_takeovers(self):
        # Both programs contain the arm's name. Only the active reader fails.
        with peer(options) as cfg:
            cfg.release = True
            cfg.promotion = False
            # arm() sets a timeout: its poll precedes its first read. The
            # direct consume and peek peers below must fail at read instead.
            with self.assertRaisesRegex(Violation, "^release-arm-wait$"):
                run_engine(cfg)
        with peer(options, "ignore-arm") as cfg:
            cfg.release = True
            for timing in ("before", "after"):
                with self.subTest(timing=timing), fresh(cfg, "timer-replay-01", timing) as t:
                    self.assertIsNone(success(t))
                    self.assertFalse(any("occurrence" in entry for entry in t.log))
                    self.assertEqual(sum(e["action"] == "release-arm-ignored" for e in t.log),
                                     int(timing == "before"))
                    self.assertEqual(t.history.current["status"], "COMPLETED")

    def test_silent_release_reader(self):
        for fault, rule in [("consume-arm", "read"), ("peek-arm", "read"), ("poll-arm", "wait"),
                            ("wide-peek-arm", "read")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                cfg.release = True
                with self.assertRaisesRegex(Violation, f"^release-arm-{rule}$"):
                    with fresh(cfg, "timer-replay-01", "before") as t:
                        t.admit()
                        first_worker(t, None, False)

    def test_register_upper_halves_are_not_part_of_an_int(self):
        self.assertEqual({int32(n) for n in (-100, 2**32-100, 2**64-100, 7*2**32-100)}, {-100})
        calls = []

        def check(pid, number, args):
            self.assertGreater(min(args[:2]), 2**32)  # both registers arrive dirty
            calls.append((number, signal_target(pid, number, args)))

        # The kernel accepts this kill as an ordinary SIGCONT to itself.
        script = ("import ctypes, os, signal\n"
                  "high = 1 << 32\n"
                  "args = (62, high | os.getpid(), high | signal.SIGCONT)\n"
                  "raise SystemExit(ctypes.CDLL(None).syscall(*map(ctypes.c_long, args)))")
        with peer(options) as cfg, fresh(cfg, "usage-01", "flag-order") as t:
            cmd = Command(t.observer, [sys.executable, "-I", "-c", script], {},
                          audit=EntryAudit(SIGNAL_CALLS, check))
            self.assertEqual(cmd.finish(), (0, b"", b""))
            self.assertEqual(calls, [(62, (cmd.proc.pid, signal.SIGCONT))])
        # Audits that open the descriptor themselves would find no such file.
        folder, high = os.open("/", os.O_RDONLY | os.O_DIRECTORY), 1 << 32
        self.addCleanup(os.close, folder)
        self.assertTrue(root_exclusive(os.fstat(folder), os.getpid(), (high | folder, high | fcntl.LOCK_EX)))
        self.assertEqual(LaunchAudit(None).target(1, 1, (high | 5,)), "/proc/1/fd/5")

    def test_interrupted_observation_cannot_count_as_no_traffic(self):
        for audit, role in [(True, "audit"), (False, "writer")]:
            for number, reason in [(errno.ESRCH, "lost"), (errno.EINTR, "interrupted"),
                                   (errno.EIO, "unavailable")]:
                with self.subTest(role=role, error=number), patch("processes.libc.ptrace", return_value=-1):
                    previous = ctypes.set_errno(number)
                    try:
                        with self.assertRaisesRegex(Violation, f"^{role}-stop-{reason}$"):
                            syscall_stop(1, audit)
                    finally:
                        ctypes.set_errno(previous)
            with patch("processes.libc.ptrace", return_value=23):
                with self.assertRaisesRegex(Violation, "^syscall-header-short$"):
                    syscall_stop(1, audit)

    def test_lost_continuation_is_not_an_exit(self):
        with peer(options) as cfg, fresh(cfg, "wire-01", "effect-request") as t:
            with patch("processes.libc.ptrace", return_value=-1), \
                    patch("processes.ctypes.get_errno", return_value=errno.ESRCH):
                with self.assertRaisesRegex(Violation, "^trace-continuation-lost$"):
                    t.observer.proceed(1, 0)

    def test_exit_racing_a_reported_stop_requires_a_terminal_wait(self):
        pid = 12345  # replay wait statuses only; no process control
        exiting = (EVENT_EXIT << 16) | (signal.SIGTRAP << 8) | 0x7f
        entry = (EVENT_SECCOMP << 16) | (signal.SIGTRAP << 8) | 0x7f

        def lost(status):
            obs = Observer(Path("handler"), None, None)
            obs.audited[pid] = EntryAudit((1,), lambda *_: self.fail("unobserved call"))
            obs.io_stops[pid] = lambda _: self.fail("unconfirmed write")
            with patch("processes.libc.ptrace", return_value=-1), \
                    patch("processes.ctypes.get_errno", return_value=errno.ESRCH):
                obs.event(pid, status)
            self.assertIn(pid, obs.live)
            self.assertIn(pid, obs.exiting)
            self.assertNotIn(pid, obs.exits)
            self.assertNotIn(pid, obs.exit_times)
            self.assertIn(pid, obs.io_stops)
            return obs

        for status in (entry, exiting, (signal.SIGURG << 8) | 0x7f):
            with self.subTest(status=status):
                obs = lost(status)
                obs.event(pid, signal.SIGKILL)
                self.assertEqual(obs.exits[pid], -signal.SIGKILL)
                self.assertFalse(obs.live or obs.awaiting_exit)
                self.assertIn(pid, obs.io_stops)
                with self.assertRaisesRegex(Violation, "^trace-after-loss$"):
                    lost(status).event(pid, entry)
        with self.assertRaisesRegex(Violation, "^trace-exit-missing$"):
            lost(entry).event(pid, 0)
        obs = lost(entry)
        with patch("processes.libc.ptrace", return_value=0):
            obs.event(pid, exiting)
        self.assertIn(pid, obs.live)
        obs.event(pid, 0)
        self.assertEqual(obs.exits[pid], 0)
        self.assertIn(pid, obs.io_stops)
        with self.assertRaisesRegex(Violation, "^trace-after-loss$"):
            lost(exiting).event(pid, exiting)

    def test_a_task_can_die_while_its_stop_is_read(self):
        pid = 12345  # replay wait statuses only; no process control
        entry = (EVENT_SECCOMP << 16) | (signal.SIGTRAP << 8) | 0x7f
        returned = (signal.SIGTRAP | 0x80) << 8 | 0x7f
        info = [0]*12
        info[3] = 1

        def vanished(dead):
            obs = Observer(Path("handler"), None, None)

            def check(*_):
                obs.io_stops[pid] = lambda _: self.fail("this call never ran")
                raise FileNotFoundError

            obs.audited[pid] = EntryAudit((1,), check)
            with patch("processes.syscall_stop", return_value=(3, info)), \
                    patch("processes.left_stop", return_value=dead):
                obs.event(pid, entry)
            return obs

        with self.assertRaises(FileNotFoundError):
            vanished(False)  # the task is still there, so the judge is at fault
        obs = vanished(True)
        self.assertEqual((obs.live, obs.exiting, set(obs.io_stops)), ({pid}, {pid}, set()))
        self.assertNotIn(pid, obs.exits)
        obs.event(pid, signal.SIGKILL)
        self.assertEqual(obs.exits[pid], -signal.SIGKILL)
        with self.assertRaisesRegex(Violation, "^trace-after-loss$"):
            vanished(True).event(pid, entry)  # it was not dead after all

        # It can already wait at its exit event, where ptrace works again but
        # there is no call to describe.
        exiting = (EVENT_EXIT << 16) | (signal.SIGTRAP << 8) | 0x7f

        def stopped_at(event):
            def ptrace(request, _, size, target):
                if request == GET_SYSCALL_INFO:
                    target._obj[0] = 0xc000003e << 32
                    return 24
                target._obj[2] = event << 8 | signal.SIGTRAP  # siginfo_t si_code
                return 0

            obs = Observer(Path("handler"), None, None)
            obs.audited[pid] = EntryAudit((1,), lambda *_: self.fail("unobserved call"))
            with patch("processes.libc.ptrace", ptrace):
                obs.event(pid, entry)
            return obs

        obs = stopped_at(EVENT_EXIT)
        self.assertNotIn(pid, obs.exits)
        with patch("processes.libc.ptrace", return_value=0):
            obs.event(pid, exiting)
        obs.event(pid, 0)
        self.assertEqual(obs.exits[pid], 0)
        with self.assertRaisesRegex(Violation, "^audit-entry-incomplete$"):
            stopped_at(EVENT_SECCOMP)

        # At a return stop only a read can do without its result.
        for receiving in (True, False):
            obs = Observer(Path("handler"), None, None)
            obs.io_stops[pid] = lambda _: self.fail("unconfirmed result")
            if receiving:
                obs.receiving.add(pid)
            with self.subTest(receiving=receiving), patch("processes.libc.ptrace", return_value=-1), \
                    patch("processes.ctypes.get_errno", return_value=errno.ESRCH):
                if not receiving:
                    with self.assertRaisesRegex(Violation, "^writer-stop-lost$"):
                        obs.event(pid, returned)
                    continue
                obs.event(pid, returned)
                self.assertIn(pid, obs.live)
                obs.event(pid, signal.SIGKILL)
                self.assertFalse(obs.live or obs.io_stops or obs.receiving)

        def unreadable(_):
            raise OSError(errno.EIO, "task memory")

        def returning(dead, writer=False):
            obs = Observer(Path("handler"), None, None)
            obs.io_stops[pid] = unreadable
            obs.receiving.add(pid)
            if writer:
                obs.writers.add(pid)
            with patch("processes.syscall_stop", return_value=(2, info)), \
                    patch("processes.left_stop", return_value=dead):
                obs.event(pid, returned)
            return obs

        self.assertEqual(returning(True).exiting, {pid})
        for state in ((False,), (True, True)):  # still there, or owing us its own output
            with self.subTest(state=state), self.assertRaises(OSError):
                returning(*state)

    def test_a_task_can_die_before_its_audited_call_is_resumed(self):
        pid = 12345  # replay wait statuses only; no process control
        entry = (EVENT_SECCOMP << 16) | (signal.SIGTRAP << 8) | 0x7f
        exiting = (EVENT_EXIT << 16) | (signal.SIGTRAP << 8) | 0x7f
        info = [0]*12
        info[3] = 1
        # It waits at its exit event, or dies between that check and our
        # resume. Resuming it in the first case would lose the exit event.
        for waiting in (True, False):
            obs = Observer(Path("handler"), None, None)
            obs.audited[pid] = EntryAudit((1,), lambda *_: lambda _: self.fail("this call never ran"))
            with self.subTest(waiting=waiting), patch("processes.syscall_stop", return_value=(3, info)), \
                    patch("processes.left_stop", return_value=waiting), \
                    patch("processes.ctypes.get_errno", return_value=errno.ESRCH), \
                    patch("processes.libc.ptrace", return_value=-1) as ptrace:
                obs.event(pid, entry)
                self.assertEqual(ptrace.call_count, int(not waiting))
                self.assertEqual((obs.live, obs.exiting, obs.io_stops), ({pid}, {pid}, {}))
            with patch("processes.libc.ptrace", return_value=0) as ptrace:
                obs.event(pid, exiting)
                self.assertEqual(ptrace.call_count, 1)  # its exit event is ours to resume
            obs.event(pid, 0)
            self.assertEqual((obs.exits, obs.live), ({pid: 0}, set()))

    def test_only_the_kernel_can_dismiss_a_call_on_a_closed_descriptor(self):
        # Arguments after the descriptor of write, ftruncate, fsync, fstat,
        # sendfile, sendmsg and a relative openat.
        script = ("import ctypes\n"
                  "call = ctypes.CDLL(None, use_errno=True).syscall\n"
                  "wide = lambda n: ctypes.c_long(n) if type(n) is int else n\n"
                  "for number, *rest in [(1, b'x', 1), (77, 0), (74,), (5, None), (40, 0, None, 1),\n"
                  "                      (46, None, 0), (257, b'x', 0)]:\n"
                  "    result = call(wide(number), wide(900), *map(wide, rest))\n"
                  "    assert (result, ctypes.get_errno()) == (-1, 9), number\n")
        with peer(options) as cfg, fresh(cfg, "usage-01", "flag-order") as t:
            launch = LaunchAudit(t.observer)
            audit = compose(launch, t.observer.file_inputs, unresolved(t.root, rule="usage-resolution"))
            cmd = Command(t.observer, [sys.executable, "-I", "-c", script], {}, audit=audit)
            self.assertEqual(cmd.finish(), (0, b"", b""))
            self.assertFalse(launch.mutating)
            with self.assertRaises(ClosedDescriptor):  # a guard's fsync, which the script cannot make
                launch.publishes(cmd, os.getpid(), 74, (900, 0, 0, 0, 0, 0))
        refused(-errno.EBADF)
        for result in (0, 3):  # a sibling opened it in between
            with self.assertRaisesRegex(Violation, "^closed-descriptor$"):
                refused(result)

        def closed(*_):
            raise ClosedDescriptor

        audit = EntryAudit((1,), closed)
        with patch("processes.left_stop", return_value=False):
            self.assertIs(audit.check(1, 1, ()), refused)
        # A dying task's empty table says nothing. Its call never runs.
        with patch("processes.left_stop", return_value=True), self.assertRaises(ClosedDescriptor):
            audit.check(1, 1, ())

    def test_running_consumes_every_report_queued_before_an_exit(self):
        pid = 12345  # replay wait statuses only; no process control
        obs = Observer(Path("handler"), None, None)
        command = argparse.Namespace(proc=argparse.Namespace(pid=pid, returncode=None))
        obs.commands[pid] = command
        obs.live.add(pid)
        reports = [(pid, (signal.SIGURG << 8) | 0x7f),
                   (pid, (EVENT_EXIT << 16) | (signal.SIGTRAP << 8) | 0x7f), (0, 0)]
        with patch("processes.os.waitpid", side_effect=reports) as wait, \
                patch("processes.libc.ptrace", return_value=0):
            self.assertFalse(obs.running(command))
        self.assertEqual(wait.call_count, 2)
        self.assertTrue(all(call.args[1] & 0x40000000 for call in wait.call_args_list))  # __WALL

    def test_duplicate_start_on_live_and_completed_channels(self):
        for fault, live, rule in [("duplicate-start", False, "host-reply"),
                                  ("duplicate-start", True, "host-reply"),
                                  ("drained-duplicate", False, "host-reply"),
                                  ("drained-copy", False, "channel-write")]:
            with self.subTest(fault=fault, live=live), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "timer-replay-01", "due") as t:
                        held(t) if live else success(t)

    def test_regular_input_retains_all_accepted_writes_through_shutdown(self):
        def run(cfg):
            with fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                worker = t.acquire(cuts=[t.cut("wait-committed", 2, t.ids.attempt(0))])
                t.hit(worker)
                self.assertEqual(len(t.observer.file_inputs.bound), 1)
                waiting(t, worker.epoch)
                worker.resume()
                t.drain(worker)

        with peer(options, "file-input") as cfg:
            run(cfg)
        with peer(options, "file-prefix") as cfg, \
                fresh(cfg, "lost-start-01", "mid-header", name="lost-start") as t:
            lost_delivery(t, "mid-header")
        for fault in ("file-repair", "file-repair-before-exec", "file-repair-path",
                      "file-overwrite", "file-open-writer", "file-late-write"):
            rule = "host-channel-open" if fault == "file-open-writer" else "host-reply"
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    run(cfg)

    def test_pipe_input_written_before_the_exec_is_recorded_once(self):
        def run(cfg):
            with fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                worker = t.acquire(cuts=[t.cut("wait-committed", 2, t.ids.attempt(0))])
                t.hit(worker)
                (name, data), = t.observer.host_pipes.items()
                self.assertEqual(t.observer.prefilled[name], 0)
                self.assertEqual(len(data), 4+int.from_bytes(data[:4]))
                waiting(t, worker.epoch)
                worker.resume()
                t.drain(worker)

        with peer(options, "pipe-prefilled") as cfg:
            run(cfg)
        with peer(options, "pipe-precopied") as cfg, self.assertRaisesRegex(Violation, "^channel-write$"):
            run(cfg)

        # The exec stop can also come between a write's entry and its return.
        pid, start = os.getpid(), b"start"
        source = ctypes.create_string_buffer(start)
        for recorded in (True, False):
            obs, gate = Observer(Path("handler"), None, None), GuardChannel(None, pid, None)
            outlet, inlet = os.pipe()
            with self.subTest(recorded=recorded), os.fdopen(outlet, "rb"), os.fdopen(inlet, "wb"):
                if recorded:
                    returned = gate.feed(os.readlink(f"/proc/self/fd/{outlet}"), pid, 1,
                                         (inlet, ctypes.addressof(source), len(start)))
                os.write(inlet, start)
                obs.adopt(outlet, gate.fed)
                if recorded:
                    returned(len(start))
                obs.host_bytes(outlet, start, "host-reply")
                with self.assertRaisesRegex(Violation, "^host-reply$"):
                    obs.host_bytes(outlet, start+start, "host-reply")

    def test_judge_cannot_reap_for_the_guard(self):
        with peer(options, "orphan-helper") as cfg, tempfile.TemporaryDirectory() as directory:
            faulty = variant(cfg, Path(directory), "helper")
            with self.assertRaisesRegex(Violation, "^guard-reap$"):
                with fresh(faulty, "wire-01", "helper") as t:
                    hostile(t)

    def test_watchdog_requires_a_full_exercise_before_the_first_signal(self):
        with peer(options, "early-watchdog") as cfg:
            with self.assertRaisesRegex(Violation, "^exercise-watchdog$") as caught:
                with fresh(cfg, "guard-01", "owner-stuck") as t:
                    worker, app = held(t, helper=True)
                    t.kill(worker)
                    child, = t.observer.helpers
                    t.observer.watchdog(worker, app, child, t.note)
            timing = caught.exception.replay["order"][-1]
            self.assertEqual(timing["action"], "guard-deadline")
            for member in timing["members"]:
                self.assertLess(member["signalUs"], 60_000_000)
                self.assertLessEqual(member["signalUs"], member["signalAcceptedUs"])
                self.assertLess(member["signalUs"], member["killUs"])
                self.assertLessEqual(member["killUs"], member["killAcceptedUs"])
                self.assertLessEqual(member["killUs"], member["exitUs"])
                self.assertLessEqual(member["exitUs"], timing["reapedByUs"])

            # Replay the measured signal sequence, deaths and real reap.
            # Extend just the held interval; long preparation is independent.
            obs = t.observer
            obs.fork_times[app.parent] -= 8
            worker.ack -= 8
            for member in (app, child):
                for stamps in (obs.signals[member.pid], obs.signal_returns[member.pid]):
                    for sig in stamps:
                        stamps[sig] += 59
                obs.exit_times[member.pid] += 59
            obs.exit_times[app.parent] += 59
            obs.guard_reaped_at[app.pid] += 59
            obs.watchdog(worker, app, child, t.note)
            self.assertEqual(t.log[-1]["cleanupBoundUs"], 65_000_000)
            release = obs.release_info[app.pid]
            # Move only the accepted handoff two seconds earlier. A restart
            # at clone still kills and reaps well inside the cleanup bound.
            for key in ("begin", "at", "accepted", "received"):
                setattr(release, key, getattr(release, key)-2)
            # A successful non-terminating probe at +60 must not cover
            # for actual termination delayed until +62.
            for member in (app, child):
                obs.signals[member.pid][signal.SIGCONT] = release.upper+60
                obs.signal_returns[member.pid][signal.SIGCONT] = release.upper+60.001
            with self.assertRaisesRegex(Violation, "^watchdog-signal-late$"):
                obs.watchdog(worker, app, child, t.note)
            self.assertLess(t.log[-1]["reapedByUs"], 65_000_000)
            for member in (app, child):
                del obs.signals[member.pid][signal.SIGCONT]
                del obs.signal_returns[member.pid][signal.SIGCONT]
            for key in ("begin", "at", "accepted", "received"):
                setattr(release, key, getattr(release, key)+2)
            # A timely first attempt buys no additional reap time.
            obs.guard_reaped_at[app.pid] = release.at+65.01
            obs.exit_times[app.parent] = release.at+65.02
            with self.assertRaisesRegex(Violation, "^group-watchdog$"):
                obs.watchdog(worker, app, child, t.note)
            # Our own read at the guard's last syscall is not its cleanup.
            obs.judge_holds[app.parent] = .1
            obs.watchdog(worker, app, child, t.note)

    def test_guard_identity_survives_the_prepare_cut(self):
        with peer(options, "switch-guard") as cfg:
            with self.assertRaisesRegex(Violation, "^prepared-guard$"):
                with fresh(cfg, "pre-start-01", "claimed") as t:
                    t.admit()
                    worker = t.acquire(cuts=[t.cut("prepared", 2)])
                    t.hit(worker)
                    t.observer.prepared(worker)
                    worker.resume()
                    t.progress("WAITING", until())

    def test_socket_watchdog_observes_the_grant_before_starting_the_reader(self):
        for fault in ("socket-launch", "socket-paused-grant"):
            with self.subTest(fault=fault), peer(options, fault) as cfg, \
                    fresh(cfg, "guard-01", "owner-stuck") as t:
                obs = t.observer
                checks = []

                def check_start(worker, *, with_digest=False):
                    release, = worker.releases
                    self.assertIs(obs.proving, worker)
                    self.assertTrue(release.accepted is not None or release.received is not None)
                    self.assertFalse(obs.creations)
                    if not with_digest:
                        self.assertIn(release.guard, obs.parked)
                        self.assertIsNotNone(release.accepted)
                        self.assertIsNotNone(release.received)
                    result = t.check_start(worker, with_digest=with_digest)
                    checks.append(result)
                    return result

                obs.check_start = check_start
                # The first guard waits the full minute from receipt, as both
                # engines do. The second counts from the transmitted sample,
                # which its worker took a second before sending.
                paused = fault == "socket-paused-grant"
                if paused:
                    with self.assertRaisesRegex(Violation, "^exercise-watchdog$"):
                        guard(t)
                else:
                    guard(t)
                attempt = t.ids.attempt(0)
                self.assertEqual(checks[0], (attempt, t.history.attempts[0]["startDigest"]))
                self.assertEqual(set(checks[1:]), {attempt})  # creation can retry after a refused clone3
                app, = obs.apps
                child, = obs.helpers
                release = obs.release_info[app.pid]
                self.assertEqual(release.upper, min(release.accepted, release.received))
                self.assertTrue(release.received <= release.spawn_ack <= release.delivery)
                grant = release.grant_ns/1e9
                if paused:
                    self.assertGreaterEqual(release.at, grant+1)
                timing, = (row for row in t.log if row["action"] == "guard-deadline")
                self.assertEqual(timing["clockSource"], "grant")
                for member in (app, child):
                    term = obs.signals[member.pid][signal.SIGTERM]
                    accepted = obs.signal_returns[member.pid][signal.SIGTERM]
                    self.assertTrue(grant+60 <= term <= accepted <= grant+60.5)
                    self.assertEqual(term < release.upper+60, paused)
                    self.assertEqual(obs.exits[member.pid], -signal.SIGKILL)
                self.assertTrue(obs.guard_reaped_at[app.pid] <= obs.exit_times[app.parent] <= grant+65)

    def test_watchdog_bounds_both_the_grant_clock_and_accepted_send(self):
        with peer(options, "socket-early-watchdog") as cfg:
            with self.assertRaisesRegex(Violation, "^exercise-watchdog$"):
                with fresh(cfg, "guard-01", "owner-stuck") as t:
                    worker, app = held(t, helper=True)
                    t.kill(worker)
                    obs = t.observer
                    child, = obs.helpers
                    obs.watchdog(worker, app, child, t.note)

            # Move the sampled clock two seconds back, then replay the
            # observed one-second exercise at grant + 60. This used to pass
            # even though the signal arrived only 58 s after authorization.
            release, = worker.releases
            self.assertLessEqual(release.ready_ns, release.grant_ns)
            self.assertLessEqual(release.grant_ns/1e9, release.at)
            worker.ack -= 2
            obs.fork_times[app.parent] -= 2
            release.ready_ns -= 2_000_000_000
            release.grant_ns -= 2_000_000_000

            def replay_at(first):
                shift = first - min(min(obs.signals[p.pid].values()) for p in (app, child))
                for member in (app, child):
                    for stamps in (obs.signals[member.pid], obs.signal_returns[member.pid]):
                        for sig in stamps:
                            stamps[sig] += shift
                    obs.exit_times[member.pid] += shift
                obs.guard_reaped_at[app.pid] += shift
                obs.exit_times[app.parent] += shift
                obs.watchdog(worker, app, child, t.note)

            with self.assertRaisesRegex(Violation, "^exercise-watchdog$"):
                replay_at(release.grant_ns/1e9 + 60.05)
            self.assertEqual(t.log[-1]["clockSource"], "grant")
            self.assertGreaterEqual(t.log[-1]["releaseSendUs"], 2_000_000)
            # Waiting 60 s from receipt cannot reset the upper bound.
            with self.assertRaisesRegex(Violation, "^watchdog-signal-late$"):
                replay_at(release.upper + 60.05)
            # A small, measured send interval leaves room for both bounds.
            release.grant_ns += 1_900_000_000
            replay_at(release.upper + 60.05)
            obs.guard_reaped_at[app.pid] = release.at+64.95
            obs.exit_times[app.parent] = release.at+64.96
            with self.assertRaisesRegex(Violation, "^group-watchdog$"):
                obs.watchdog(worker, app, child, t.note)

    def test_private_inputs_must_be_read_through_eof(self):
        # The long document fills the pipe, so our own write finds it broken.
        for fault, raw, rule in [("skip-input", b"{}[]", "input-unconsumed"),
                                 ("skip-input", b"{}[]" + b" "*500_000, "input-unconsumed"),
                                 ("skip-eof", b"{}[]", "input-eof")]:
            with self.subTest(fault=fault, bytes=len(raw)), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "codec-01", "trailing") as t:
                        private_codec(t, raw, None)
        with peer(options, "skip-verifier-eof") as cfg:
            with fresh(cfg, "timer-replay-01", "before") as t:
                transcript = success(t, collect=True)
                target = dict(scope=t.ids.scope, invocationId=t.ids.inv[0],
                              attemptId=t.ids.attempt(0), generation=1)
                data = packed(dict(verificationVersion=1, operation="verify-only", target=target,
                                   transcriptBytes=len(transcript), transcriptSha256=sha(transcript),
                                   exit=dict(leaderExitCode=0, stdoutEnded=True, reporterStopped=True,
                                             groupExited=True))) + transcript
                cmd = Command(t.observer, [cfg.verifier], t.env, data=data)
                with self.assertRaisesRegex(Violation, "^input-eof$"):
                    cmd.finish()
                verdict(cmd.proc.returncode, bytes(cmd.out), bytes(cmd.err),
                        cfg.locks["verifier"]["sha256"], sha(transcript), t.history.original,
                        "evidence-match")

    def test_pipe_end_requires_the_last_writer_to_close(self):
        reader, writer = os.pipe()
        handle = os.open(f"/proc/self/fd/{writer}", os.O_PATH | os.O_CLOEXEC)
        self.addCleanup(os.close, handle)
        with os.fdopen(reader, "rb") as engine, os.fdopen(os.dup(writer), "wb"):
            with os.fdopen(writer, "wb") as leader:
                leader.write(b"reply")
            with self.assertRaisesRegex(Violation, "^stdout-residual$"):
                pipe_end(handle)
            self.assertEqual(engine.read(5), b"reply")
            with self.assertRaisesRegex(Violation, "^stdout-open$"):
                pipe_end(handle)
        pipe_end(handle)

    def test_live_mapper_deadline_and_refusal_order(self):
        for fault, rule in [("early-timeout", "early"), ("late-timeout", "late"),
                            ("late-signal", "late"),
                            ("refuse-before-reap", "reap-order")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^mapper-timeout-{rule}$") as caught:
                    list(mapper_checks(cfg))
                observation = caught.exception.replay["order"][-1]
                self.assertEqual(observation["action"], "mapper-deadline")
                self.assertEqual(observation["exit"], -9)
                self.assertEqual(observation["reapedBeforeRefusal"], rule != "reap-order")
                self.assertLessEqual(observation["signalUs"], observation["exitUs"])
                self.assertLessEqual(observation["signalUs"], observation["signalAcceptedUs"])
                if fault == "late-signal":
                    self.assertGreater(observation["signalUs"], observation["signalBoundUs"])
                    self.assertLess(observation["exitUs"], 6_000_000)

    def test_mapper_termination_then_group_cleanup(self):
        with peer(options, "mapper-term-cleanup") as cfg:
            row, = (row for row in mapper_checks(cfg) if row["trial"] == "timeout")
            fact, = (e for e in row["order"] if e["action"] == "mapper-deadline")
            self.assertEqual((fact["firstSignal"], fact["exit"]), (signal.SIGTERM, -signal.SIGTERM))
            self.assertTrue(fact["reapedBeforeRefusal"] and fact["engineReapConfirmed"])
            self.assertLessEqual(5_000_000, fact["signalUs"])
            self.assertLessEqual(fact["signalUs"], fact["signalBoundUs"])

    def test_traced_mapper_and_uncredited_cleanup(self):
        # Model a syscall stop at TERM. A disappearing group must never
        # receive credit for KILL, even when the exit notification is late.
        pid = os.getpid()
        mapper = argparse.Namespace(pid=pid, group=os.getpgrp())
        obs = argparse.Namespace(mappers=[mapper], exits={}, exiting=set(), live={pid}, io_stops={})
        timeout = MapperTimeout(obs)
        sender = os.getppid()
        with patch("processes.os.getpgid", side_effect=lambda p: mapper.group if p == pid else -1):
            with patch.object(Path, "read_bytes", return_value=b"1 (mapper) t"):
                timeout.observe(sender, 62, (pid, signal.SIGTERM))
                with self.assertRaisesRegex(Violation, "^mapper-timeout-signal$"):
                    obs.io_stops.pop(sender)(-errno.ESRCH)
                self.assertFalse(timeout.signals)
                timeout.observe(sender, 62, (pid, signal.SIGTERM))
                obs.io_stops.pop(sender)(0)
            obs.exiting.add(pid)
            with patch.object(Path, "read_bytes", side_effect=FileNotFoundError):
                timeout.observe(sender, 62, (-mapper.group, signal.SIGKILL))
                obs.io_stops.pop(sender)(-errno.ESRCH)
            self.assertEqual(set(timeout.signals), {signal.SIGTERM})

    def test_mapper_starts_at_exec_and_requires_an_engine_reap(self):
        with peer(options, "slow-mapper-setup") as cfg:
            row, = (row for row in mapper_checks(cfg) if row["trial"] == "timeout")
            fact, = (e for e in row["order"] if e["action"] == "mapper-deadline")
            self.assertGreaterEqual(fact["forkToExecUs"], 750_000)
            self.assertTrue(fact["engineReapConfirmed"])
            self.assertLessEqual(5_000_000, fact["signalUs"])
            self.assertLessEqual(fact["signalUs"], fact["signalBoundUs"])
            self.assertLessEqual(fact["exitUs"], fact["reapedByUs"])
        for fault in ("orphan-mapper", "orphan-timeout"):
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, "^mapper-reap$") as caught:
                    if fault == "orphan-timeout":
                        list(mapper_checks(cfg))
                    else:
                        with fresh(cfg, "timer-replay-01", "due") as t:
                            t.admit()
                if fault == "orphan-timeout":
                    fact = caught.exception.replay["order"][-1]
                    self.assertTrue(fact["reapedBeforeRefusal"])
                    self.assertFalse(fact["engineReapConfirmed"])

    def test_hit_clock_is_bound_at_first_byte(self):
        for clock, bad in [(None, "before"), (None, "after"), (1, None), (1, "after")]:
            with self.subTest(clock=clock, bad=bad), peer(options) as cfg, \
                    fresh(cfg, "pre-start-01", "claimed") as t:
                t.admit()
                worker = t.acquire(cuts=[t.cut("prepared", 2)], clock=clock)
                t.observer.wait(lambda: len(worker.pending) >= 4 and
                                len(worker.pending) == 4+int.from_bytes(worker.pending[:4]), until())
                if bad:
                    original = bytes(worker.pending)
                    stamp = worker.unix_ms-1 if bad == "before" else worker.control_ms+1
                    worker.pending[:] = packed(dict(hit=worker.cuts[0], nowUnixMs=stamp, bytes=0))
                    rule = "cut-time" if clock is None else "clock-sample"
                    with self.assertRaisesRegex(Violation, f"^{rule}$"):
                        t.hit(worker)
                    worker.pending[:] = original
                header, _ = t.hit(worker)
                if clock is not None:
                    self.assertEqual(header["nowUnixMs"], clock)
                t.kill(worker)
                t.observer.wait(lambda: not t.observer.live, until())

    def test_early_resolution_despite_consent_refusal(self):
        for fault in ("premature-resolution", "relative-resolution", "dirfd-resolution", "chdir-root"):
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, "^consent-resolution$"):
                    next(consent_checks(cfg))

    def test_even_failed_metadata_lookups_are_resolution(self):
        for call in ("os.statvfs(p)", "os.listxattr(p)", "os.getxattr(p, 'user.missing')",
                     "os.link('missing', p)", "os.rename('missing', p)"):
            with self.subTest(call=call), peer(options) as cfg, \
                    self.assertRaisesRegex(Violation, "^usage-resolution$"), \
                    fresh(cfg, "usage-01", "flag-order") as t:
                script = "import os, sys\np = sys.argv[1]\n" + call
                cmd = Command(t.observer, [sys.executable, "-I", "-c", script, t.root/"missing"],
                              {}, audit=unresolved(t.root, rule="usage-resolution"))
                cmd.finish()

    def test_integrity_before_store_lookup(self):
        with peer(options, "premature-store") as cfg:
            for trial in ("changed-handler", "stale-pin"):
                with self.subTest(trial=trial), self.assertRaisesRegex(Violation, "^descriptor-store$"):
                    with fresh(cfg, "descriptor-01", trial) as t:
                        inspect_stage(t, None, 6, "INTEGRITY")

    def test_physical_cuts_precede_application_code(self):
        for fault, rule in [("no-receipt", "dispatch-before-ack"), ("real-stop", "unexpected-stop"),
                            ("late-ack", "dispatch-before-ack"), ("late-start", "dispatch-start"),
                            ("early-verify", "dispatch-start"), ("uncleaned", "transcript-cleanup")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "timer-replay-01", "before" if fault == "uncleaned" else "due") as t:
                        success(t, collect=fault == "uncleaned")
        for fault, rule in [("no-guard", "prepared-guard"), ("early-claim", "preparation-ready")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "pre-start-01", "prepare") as t:
                        preparation(t, False)

    def test_guard_cannot_queue_permission_then_delay_creation_until_commit(self):
        for fault, rule in [("queued-early", "dispatch-start"),
                            ("queued-before-ack", "dispatch-before-ack"),
                            ("queued-twice", "duplicate-release"),
                            ("socket-early", "dispatch-start"),
                            ("socket-before-ack", "dispatch-before-ack"),
                            ("socket-no-ready", "guard-ready"),
                            ("socket-no-grant", "dispatch-unobserved"),
                            ("socket-partial", "partial-release"),
                            ("socket-stale-clock", "grant-clock"),
                            ("socket-future-clock", "grant-clock"),
                            ("socket-wrong-attempt", "guard-start")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "timer-replay-01", "due") as t:
                        t.admit()
                        t.acquire()
                        t.progress("WAITING", until())
                self.assertFalse(t.observer.apps)

    def test_guard_never_publishes_for_its_owner(self):
        # The complete STARTED image exists before the grant, but the guard
        # publishes it afterwards. Every private read could see that commit.
        with peer(options, "guard-started") as cfg, \
                self.assertRaisesRegex(Violation, "^guard-publication$"), \
                fresh(cfg, "timer-replay-01", "due") as t:
            t.admit()
            t.acquire()
            t.progress("WAITING", until())
        self.assertFalse(t.observer.apps)
        # A rejected reply needs an abandonment, but only its owner's.
        with peer(options, "early-abandon") as cfg, tempfile.TemporaryDirectory() as directory:
            selected = variant(cfg, Path(directory), "extra-key")
            with self.assertRaisesRegex(Violation, "^guard-publication$"), \
                    fresh(selected, "wire-01", "extra-key") as t:
                hostile(t)

    def test_guard_write_in_flight_cannot_span_the_permission(self):
        pid = os.getpid()  # stands in for a guard stopped inside fsync
        worker = argparse.Namespace(root=None, ack=0, releases=[], proc=argparse.Namespace(pid=1))
        obs = argparse.Namespace(commands={1: worker}, caller=lambda _: 1, live={pid}, guards={},
                                 proving=None, launch_guard=None)
        audit = LaunchAudit(obs)
        with tempfile.TemporaryFile() as private:
            call = pid, 74, (private.fileno(),)
            self.assertIsNone(audit.observe(*call))  # not a guard
            audit.channels[pid] = object()
            returned = audit.observe(*call)
            with self.assertRaisesRegex(Violation, "^dispatch-start$"):
                audit.begin(worker, pid)
            self.assertEqual(worker.releases, [])
            returned(0)
            self.assertIs(audit.begin(worker, pid), worker.releases[0])
            # Its own evidence is legitimate once the permission is out.
            audit.observe(*call)(0)
            self.assertFalse(audit.mutating)
        with tempfile.TemporaryDirectory() as root:
            worker.root, audit.members = root, None
            for name in ("peer", "blood.sqlite3", "portable-rust/ledger", "portable-rust/ledger-journal",
                         "portable-rust/binding"):
                path = Path(root) / name
                path.parent.mkdir(exist_ok=True)
                with self.subTest(name=name), path.open("wb") as store, \
                        self.assertRaisesRegex(Violation, "^guard-publication$"):
                    audit.observe(pid, 74, (store.fileno(),))

            def rename(*names):
                paths = [ctypes.create_string_buffer(os.fsencode(os.path.join(root, name))) for name in names]
                return audit.observe(pid, 82, [ctypes.addressof(path) for path in paths])

            # Replacing the directory replaces the store inside it.
            with self.assertRaisesRegex(Violation, "^guard-publication$"):
                rename("staged", "portable-rust")
            rename("staged", "portable-rust/attempts/evidence")(0)

    def test_acquisition_commits_before_its_line(self):
        # The worker finishes the commit at once after writing its line, so
        # only a read before that write can see what was durable.
        with peer(options, "early-receipt") as cfg, \
                self.assertRaisesRegex(Violation, "^acquisition-commit$"), \
                fresh(cfg, "guard-01", "owner-finish") as t:
            held(t)
        # A correct line that the audit never stopped has no order either.
        with peer(options) as cfg, patch.object(LaunchAudit, "acquiring", return_value=False), \
                self.assertRaisesRegex(Violation, "^acquisition-commit$"), \
                fresh(cfg, "guard-01", "owner-finish") as t:
            held(t)

    def test_accept_and_receive_the_prepared_guards_release_before_creation(self):
        for fault in ("none", "socket-launch", "socket-staged"):
            with self.subTest(fault=fault), peer(options, fault) as cfg, \
                    fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                obs = t.observer
                attempt = t.ids.attempt(0)
                worker = t.acquire(cuts=[t.cut(key, 2, attempt) for key in ("started", "released")])
                t.hit(worker)
                guard = obs.prepared(worker)
                self.assertEqual(worker.releases, [])
                if fault == "socket-staged":
                    # Both endpoints have the complete start and the worker
                    # has received the guard's final ready byte. Still held.
                    gate = obs.launchers[worker.proc.pid].channels[guard]
                    self.assertIsNotNone(gate.ready_ns)
                    self.assertEqual(gate.complete, {False, True})
                worker.resume()
                t.hit(worker)
                obs.wait(lambda: len(obs.apps) == 1, until())
                app, = obs.apps
                handoff, = worker.releases
                self.assertEqual((handoff.guard, handoff.app, handoff.attempt), (guard, app.pid, attempt))
                self.assertEqual(handoff.digest is not None, fault != "none")
                self.assertEqual(obs.releases[app.pid], handoff.at)
                self.assertTrue(worker.ack <= handoff.begin <= handoff.at <= handoff.upper
                                <= handoff.received <= obs.creations[app.pid]
                                <= obs.fork_times[app.pid] <= app.at)
                if fault != "none":
                    body = (t.root/"start").read_bytes()
                    self.assertEqual(handoff.digest, sha(len(body).to_bytes(4) + body))
                    self.assertTrue(worker.ack <= handoff.ready_ns/1e9 <= handoff.grant_ns/1e9
                                    <= handoff.at <= handoff.received <= handoff.spawn_ack)
                    self.assertIsNone(handoff.delivery)
                worker.resume()
                t.progress("WAITING", until())
                if fault != "none":
                    self.assertLessEqual(handoff.spawn_ack, handoff.delivery)
                    self.assertEqual(worker.releases, [handoff])
                t.drain(worker)

    def test_rust_spawn_ack_and_delivery_are_separate_from_the_grant(self):
        with peer(options, "socket-plain") as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            t.admit()
            worker = t.acquire()
            t.progress("WAITING", until())
            grant, = worker.releases
            self.assertTrue(grant.received <= grant.spawn_ack <= grant.delivery)
            waiting(t, worker.epoch)
            t.drain(worker)
        for fault, rule in [("socket-duplicate", "duplicate-release"),
                            ("socket-early-delivery", "guard-spawn-ack")]:
            with self.subTest(fault=fault), peer(options, fault) as cfg, \
                    self.assertRaisesRegex(Violation, f"^{rule}$"), \
                    fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                t.acquire()
                t.progress("WAITING", until())
        for name, cut in [("before-release", "started"), ("before-delivery", "released"),
                          ("mid-header", "mid-header")]:
            with self.subTest(cut=cut), peer(options, "socket-staged") as cfg, \
                    fresh(cfg, "lost-start-01", name, name="lost-start") as t:
                lost_delivery(t, cut)

    def test_interrupted_guard_checks_the_whole_staged_start_before_creation(self):
        for channel, changes in [("socket", ("input", "fence", "caller", "run")),
                                 ("blood", ("input", "fence", "shadow"))]:
            for change in changes:
                fault = f"{channel}-stage-{change}"
                with peer(options, fault, combined=channel == "blood") as cfg:
                    for name, cut in [("before-delivery", "released"), ("mid-header", "mid-header")]:
                        with self.subTest(fault=fault, cut=cut):
                            with self.assertRaisesRegex(Violation, "^guard-start$"):
                                with fresh(cfg, "lost-start-01", name, name="lost-start") as t:
                                    lost_delivery(t, cut)
                            self.assertEqual(t.history.prefix[-1]["type"], "STARTED")
                            self.assertEqual(t.history.attempts[-1]["attemptId"], t.ids.attempt(0))
                            self.assertFalse(t.observer.creations)
                            self.assertFalse(t.observer.apps)

    def test_socket_interruption_is_proven_before_the_first_hit_byte(self):
        for fault, cut, rule in [("socket-early-spawn-ack", "released", "guard-spawn-ack"),
                                 ("socket-late-spawn-ack", "released", "guard-spawn-ack"),
                                 ("socket-early-permission", "released", "guard-delivery"),
                                 ("socket-no-permission", "mid-header", "guard-delivery"),
                                 ("socket-no-header-ack", "mid-header", "guard-delivery"),
                                 ("socket-late-header-ack", "mid-header", "guard-delivery"),
                                 ("socket-second-permission", "mid-header", "guard-delivery")]:
            name = "before-delivery" if cut == "released" else "mid-header"
            with self.subTest(fault=fault), peer(options, fault) as cfg, \
                    self.assertRaisesRegex(Violation, f"^{rule}$"), \
                    fresh(cfg, "lost-start-01", name, name="lost-start") as t:
                t.admit()
                (t.witness / "observe-header").touch(0o600)
                worker = t.acquire(cuts=[t.cut(cut, t.epoch+1, t.ids.attempt(0))])
                t.hit(worker)

    def test_plain_socket_owner_loss_while_waiting_for_the_seal(self):
        with peer(options, "socket-plain") as cfg, \
                fresh(cfg, "lost-start-01", "after-entry", name=MANIFEST["negative"]["name"]) as t:
            lose(t)
            blocked(t)
            self.assertEqual(t.actions, MANIFEST["negative"]["actions"])
            obs = t.observer
            grant, = obs.release_info.values()
            owner = obs.caller(grant.guard)
            gate = obs.launchers[owner].channels[grant.guard]
            self.assertEqual((gate.permissions, gate.header_ack), (1, False))
            self.assertTrue(grant.received <= grant.spawn_ack <= grant.delivery)
            self.assertEqual(obs.exits[owner], -signal.SIGKILL)
            self.assertFalse(obs.io_stops)

    def test_only_a_read_can_lose_its_return_stop(self):
        with peer(options, "socket-plain") as cfg:
            with fresh(cfg, "lost-start-01", "after-entry", name="lost-start") as t:
                worker, app = held(t)
                obs, pid = t.observer, worker.proc.pid
                obs.wait(lambda: pid in obs.receiving, until())
                self.assertIn(pid, obs.io_stops)
                t.kill(worker)
                self.assertFalse(obs.io_stops or obs.receiving)
                # Its death credits neither the reply nor any byte.
                gate = obs.launchers[pid].channels[app.parent]
                self.assertEqual((gate.permissions, gate.header_ack), (1, False))
                os.killpg(app.group, signal.SIGKILL)
                obs.wait(lambda: not obs.live, time.monotonic()+5, "guard-watchdog")
                obs.stopped(app, -signal.SIGKILL)
                t.inspect(killed=True)

            # Replay the terminal wait without a return stop. A thread that
            # dies in its process's exit_group reports that exit code.
            def replay(status, receiving):
                with fresh(cfg, "lost-start-01", "after-entry", name="lost-start") as trial:
                    trial.observer.io_stops[pid] = lambda _: self.fail("missing result")
                    if receiving:
                        trial.observer.receiving.add(pid)
                    trial.observer.event(pid, status)

            for status in (signal.SIGKILL, 0):
                with self.subTest(status=status):
                    replay(status, True)
                    with self.assertRaisesRegex(Violation, "^io-exit-missing$"):
                        replay(status, False)

    def test_blood_sealed_start_waits_for_the_control_pipe(self):
        for fault in ("blood-plain", "blood-observed"):
            with self.subTest(fault=fault), peer(options, fault, combined=True) as cfg, \
                    fresh(cfg, "timer-replay-01", "due") as t:
                t.admit()
                observed = fault == "blood-observed"
                attempt = t.ids.attempt(0)
                worker = t.acquire(cuts=[t.cut("started", 2, attempt)] if observed else [])
                obs = t.observer
                if observed:
                    t.hit(worker)
                    prepared = obs.prepared(worker)
                    channel = obs.launchers[worker.proc.pid].channels[prepared]
                    self.assertTrue(channel.ready and channel.bound)
                    self.assertIsNone(channel.ready_ns)
                    self.assertEqual(worker.releases, [])
                    worker.resume()
                t.progress("WAITING", until())
                waiting(t, worker.epoch)
                app, = obs.apps
                grant, = worker.releases
                self.assertIs(obs.release_info[app.pid], grant)
                self.assertEqual((grant.attempt, grant.gate), (attempt, 0 if observed else None))
                self.assertTrue(worker.ack <= grant.ready_ns/1e9 <= grant.grant_ns/1e9 <= grant.at
                                <= grant.upper <= grant.received <= obs.creations[app.pid])
                body = (t.root/"start").read_bytes()
                self.assertEqual(grant.digest, sha(len(body).to_bytes(4)+body))
                if observed:
                    self.assertEqual((grant.guard, channel.consumed), (prepared, len(body)+4))
                t.drain(worker)

    def test_blood_one_shot_token_is_bound_to_the_sealed_frame_and_attempt(self):
        for fault, rule in [("blood-early", "dispatch-start"), ("blood-before-ack", "dispatch-before-ack"),
                            ("blood-bad-ready", "guard-ready"),
                            ("blood-wrong-attempt", "guard-start"), ("blood-skip-start", "guard-start"),
                            ("blood-swap-start", "guard-seal"),
                            ("blood-no-grant", "dispatch-unobserved"), ("blood-unsealed", "guard-seal"),
                            ("blood-duplicate", "duplicate-release"), ("blood-short", "partial-release"),
                            ("blood-stale-clock", "grant-clock"), ("blood-wrong-gate", "guard-gate")]:
            with self.subTest(fault=fault), peer(options, fault, combined=True) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "timer-replay-01", "due") as t:
                        t.admit()
                        t.acquire()
                        t.progress("WAITING", until())
                self.assertFalse(t.observer.apps)

    def test_blood_standalone_probe_checks_the_whole_supplied_start(self):
        def run(t):
            t.write("A")
            obs = t.observer
            body = canonical(dict(type="start", protocol="wharfie.activity", protocolVersion=1,
                                  attemptId=t.ids.attempt(0), invocationId=t.ids.inv[0],
                                  runId=t.ids.run, revisionId=t.ids.revision, activityId="capture",
                                  fencingToken="fixture", input=dict(path=str(t.path)), caller=dict(metadata={})))
            checks, sends = [], []

            def prepared(owner):
                checks.append(obs.guards[owner.proc.pid])
                self.assertFalse(obs.apps)

            def write(pid, number, args):
                if pid == cmd.proc.pid and args[2] == 8:
                    self.assertNotIn(pid, obs.io_stops)
                    sends.append(time.monotonic())
                    obs.io_stops[pid] = lambda size: self.assertEqual(size, 8)

            obs.check_start = prepared  # physical-only callback, no ledger or return value
            obs.dispatch = lambda app, owner: self.assertEqual(app.parent, checks[0])
            cmd = t.command("worker", argv=[], data=body, audit=EntryAudit((1,), write))
            cmd.on_receipt = lambda owner: self.assertEqual(owner.out, b"ready\n")
            self.assertEqual(cmd.finish(), (0, b"ready\n", b""))
            app, = obs.apps
            obs.stopped(app, 0)
            self.assertEqual(checks, [app.parent, app.parent])
            entered, = sends
            self.assertLessEqual(entered, obs.releases[app.pid])
            obs.check_no_reply(app, len(body).to_bytes(4)+body)

        with peer(options, "blood-plain", combined=True) as cfg, \
                fresh(cfg, "timer-replay-01", "due") as t:
            run(t)
        with peer(options, "blood-probe-changed", combined=True) as cfg, \
                self.assertRaisesRegex(Violation, "^guard-start$"), \
                fresh(cfg, "timer-replay-01", "due") as t:
            run(t)

    def test_blood_interrupted_tokens_hold_the_original_delivery_prefix(self):
        with peer(options, "blood-observed", combined=True) as cfg:
            for name, cut, code in [("before-release", "started", None),
                                    ("before-delivery", "released", 1),
                                    ("mid-header", "mid-header", 2)]:
                with self.subTest(cut=cut), fresh(cfg, "lost-start-01", name, name="lost-start") as t:
                    lost_delivery(t, cut)
                    if code is None:
                        self.assertFalse(t.observer.release_info)
                    else:
                        grant, = t.observer.release_info.values()
                        self.assertEqual(grant.gate, code)
                        self.assertLessEqual(grant.received, grant.delivery)
            with fresh(cfg, "guard-01", "live-exit-unconfirmed") as t:
                guard(t)
                grant, = t.observer.release_info.values()
                self.assertEqual(grant.gate, 3)
                self.assertLessEqual(grant.received, grant.delivery)
        for fault in ("blood-bad-delivery", "blood-late-proof"):
            with self.subTest(fault=fault), peer(options, fault, combined=True) as cfg, \
                    self.assertRaisesRegex(Violation, "^guard-delivery$"), \
                    fresh(cfg, "lost-start-01", "mid-header", name="lost-start") as t:
                t.admit()
                (t.witness / "observe-header").touch(0o600)
                worker = t.acquire(cuts=[t.cut("mid-header", t.epoch+1, t.ids.attempt(0))])
                t.hit(worker)

    def test_interrupted_delivery_is_exact(self):
        # `late-header` writes the right two bytes, but only once the worker
        # has started to report them. Later queue checks cannot tell.
        for fault, name, cut in [("extra-header", "before-delivery", "released"),
                                 ("extra-header", "mid-header", "mid-header"),
                                 ("late-header", "mid-header", "mid-header")]:
            with self.subTest(fault=fault, cut=cut), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, "^delivery-cut$"):
                    with fresh(cfg, "lost-start-01", name, name="lost-start") as t:
                        lost_delivery(t, cut)

    def test_inspect_cannot_regress_behind_stopped_exec(self):
        with peer(options, "old-public") as cfg, self.assertRaisesRegex(Violation, "^poll-projection$"):
            with fresh(cfg, "lost-start-01", "after-entry") as t:
                t.admit()
                (t.witness / "hold-entry").touch(0o600)
                t.acquire()
                t.observer.wait(lambda: (t.witness/"synced").stat().st_size > 0, until())
                t.progress("WAITING", until())

    def test_replay_pre_read_is_a_whole_observation(self):
        with peer(options) as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            t.admit()
            for field, rule in [("runs", "run-membership"), ("receipt", "projection"),
                                ("authority", "authority")]:
                changed = deepcopy(t.history.anchor)
                if field == "runs":
                    changed["runs"] = []
                elif field == "authority":
                    changed["authority"] = None
                else:
                    changed["runs"][0]["receipt"]["name"] = "other"
                with self.subTest(field=field), patch.object(t, "snapshot", return_value=changed):
                    with self.assertRaisesRegex(Violation, f"^{rule}$"):
                        t.replay()
                self.assertEqual(t.mapper_count, 1)
            t.replay()

    def test_private_canonical_requires_normalization(self):
        with peer(options, "echo-raw") as cfg:
            inputs = dict(codec_inputs(cfg.descriptor))
            self.assertEqual(inputs["trailing"][-1][0], canonical(cfg.descriptor)+b"[]")
            for _, _, raw, answer in inputs["order-equivalent"]:
                with fresh(cfg, "codec-01", "order-equivalent") as t:
                    with self.assertRaisesRegex(Violation, "^canonical-transport$"):
                        private_codec(t, raw, answer)

    def test_literal_schedule_preserves_both_documents_and_private_probes(self):
        with peer(options) as cfg, fresh(cfg, "codec-01", "trailing") as t:
            for descriptor, _, raw, answer in dict(codec_inputs(cfg.descriptor))["trailing"]:
                inspect_stage(t, descriptor, 2, "DESCRIPTOR")
                private_codec(t, raw, answer)
            self.assertEqual(t.trace()["actions"], ["fresh"] + 2 * [
                "pin-literal", "inspect", "check-unchanged", "canonical"])
            self.assertEqual(len({p["inputSha256"] for p in t.binding["canonical"]}), 2)
            self.assertEqual(len({p["pin"] for p in t.binding["declarations"]}), 2)

    def test_forbidden_effect_response(self):
        for name in ("effect-request", "effect-request-failed"):
            # Rust's socket and Blood's pipes stay open to the worker during
            # the audit. Neither is an external destination.
            # `taken-name` makes an exclusive create that fails, hence no file.
            for channel in ("none", "socket-launch", "blood-plain", "taken-name"):
                if channel == "taken-name" and name != "effect-request":
                    continue
                with self.subTest(name=name, channel=channel), tempfile.TemporaryDirectory() as directory, \
                        peer(options, channel, combined=channel == "blood-plain") as cfg:
                    ordinary = variant(cfg, Path(directory), name)
                    with fresh(ordinary, "wire-01", name) as t:
                        hostile(t)
                        self.assertEqual(t.history.current["status"], "UNCERTAIN")
                        if name == "effect-request-failed":
                            self.assertEqual(t.observer.writes, [(489, 489)])
            for fault, rule in [("replied-effect", "host-reply"),
                                ("external-effect", "effect-external-request"),
                                ("post-guard-effect", "effect-external-request"),
                                ("preconnected-effect", "effect-external-request"),
                                ("local-effect", "effect-external-request"),
                                ("private-effect", "effect-private-file"),
                                ("preopened-effect", "effect-private-file")]:
                with self.subTest(name=name, fault=fault), peer(options, fault) as cfg, \
                        tempfile.TemporaryDirectory() as directory:
                    faulty = variant(cfg, Path(directory), name)
                    with self.assertRaisesRegex(Violation, f"^{rule}$"):
                        with fresh(faulty, "wire-01", name) as t:
                            hostile(t)

    def test_effect_destinations_under_an_aliased_tmpdir(self):
        with peer(options) as cfg, tempfile.TemporaryDirectory() as directory:
            ordinary = variant(cfg, Path(directory), "effect-request")
            alias = Path(directory) / "alias"
            alias.symlink_to(directory, target_is_directory=True)
            with patch.object(tempfile, "tempdir", str(alias)), fresh(ordinary, "wire-01", "effect-request") as t:
                self.assertIn(alias, t.root.parents)
                hostile(t)
                self.assertEqual(t.history.current["status"], "UNCERTAIN")

    def test_stale_head_and_release_reporter(self):
        for name in ("stale-head", "stale-epoch", "stale-session"):
            with self.subTest(name=name), peer(options) as cfg, fresh(cfg, "stale-owner-01", name) as t:
                stale_binding(t)
                self.assertEqual(t.history.current["status"], "WAITING")
        with peer(options, "ignore-arm") as cfg:
            cfg.release = True
            with fresh(cfg, "stale-owner-01", "delayed-reporter") as t:
                delayed_reporter(t)
                self.assertFalse(any("occurrence" in entry for entry in t.log))
                self.assertEqual(t.history.current["status"], "UNCERTAIN")

    def test_same_head_does_not_restore_lost_authority(self):
        with peer(options, "head-only") as cfg, self.assertRaisesRegex(Violation, "^history-order$"):
            with fresh(cfg, "stale-owner-01", "takeover-first") as t:
                fire_cut(t, after=False, live=True)

    def test_first_use_waiters(self):
        # Test the driver's lock queue and membership observation with two
        # synthetic executables. Real contender evidence is required separately.
        with peer(options) as left, peer(options, combined=True) as right:
            with fresh(left, "root-01", "first-use-race") as t, fresh(
                    right, "root-01", "first-use-race") as other:
                race(t, other)
                self.assertEqual(t.history.current["status"], "READY")
                self.assertEqual(t.history.epochs, [1])

    def test_publication_and_submitter_identity(self):
        for fault, after, rule in [("late-boundary", False, "root-published"),
                                   ("second-store", True, "publication-membership")]:
            trial = "after-publication" if after else "before-publication"
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with self.assertRaisesRegex(Violation, f"^{rule}$"):
                    with fresh(cfg, "root-01", trial) as t:
                        admission(t, after, True)
        with peer(options, "mapper-owner") as cfg, self.assertRaisesRegex(Violation, "^mapper-caller$"):
            with fresh(cfg, "admission-01", "conflict-race") as t:
                admit_race(t, True, peer_first=0)

    def test_identity_anchors_and_cold_copies(self):
        for trial in TRIALS["cases"]["identity-01"]["instrumented"]:
            with self.subTest(trial=trial):
                _, rows = vector_trial(trial)
                self.assertEqual(len(rows), 13)
        with peer(options) as cfg:
            with fresh(cfg, "root-01", "other-revision") as t:
                other_revision(t)
            for trial, link in IDENTITY["links"].items():
                with self.subTest(trial=trial), fresh(cfg, "identity-01", trial) as t:
                    retained_link(t, link)

    def test_exact_mutations_cannot_hide_a_second_change(self):
        with peer(options, "collateral-link") as cfg:
            with self.assertRaisesRegex(Violation, "^mutation-collateral$"):
                with fresh(cfg, "identity-01", "swapped-domain") as t:
                    retained_link(t, IDENTITY["links"][t.trial])
        for fault in ("none", "collateral-facts"):
            with self.subTest(fault=fault), peer(options, fault) as cfg:
                with fresh(cfg, "identity-01", "fixed-vectors") as t:
                    link_source(t)
                    if fault == "none":
                        corrupt(t, "changed-output", "completed-copy")
                    else:
                        with self.assertRaisesRegex(Violation, "^mutation-collateral$"):
                            corrupt(t, "changed-output", "completed-copy")

    def test_whole_store(self):
        with peer(options) as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            success(t)
            original = t.stable()
            changed = mutation(t, original, "extra-work", [])
            extra_rows(original, "extra-work", changed, dict(original, work=changed))
            for value in ("x", [{}], changed*2, [dict(changed[0], head=2)]):
                with self.assertRaisesRegex(Violation, "^extra-row-membership$"):
                    extra_rows(original, "extra-work", changed, dict(original, work=value))
            for index in (1, 2, 3, 4, 5, 6, 7):
                altered = deepcopy(original)
                altered["runs"][0]["events"][index]["observedAtUnixMs"] += 1
                history = deepcopy(t.history)
                history.prefix = history.prefix[:1]
                history.anchor = None
                with self.subTest(index=index), self.assertRaisesRegex(Violation, "^event-clock$"):
                    history.check(altered, t.authority, [e["type"] for e in t.history.prefix],
                                  t.history.epochs)
            for fault in ("orphan", "receipt", "work", "hold", "missing", "start", "settlement",
                          "admission", "cursor", "swapped-domain", "sibling-step", "stale-generation"):
                changed = deepcopy(original)
                run = changed["runs"][0]
                attempt = run["attempts"][0]
                if fault == "orphan":
                    run["attempts"].append(dict(attempt, invocationId="other"))
                elif fault == "receipt":
                    run["extraReceipt"] = run["receipt"]
                elif fault == "work":
                    changed["work"].append(dict(runId=t.ids.run, kind="RECOVERY"))
                elif fault == "hold":
                    changed["holds"].append(dict(runId=t.ids.run, attemptId=t.ids.attempt(0), group="g"))
                elif fault == "missing":
                    del attempt["startDigest"]
                elif fault == "start":
                    attempt["startDigest"] = "0"*64
                elif fault == "admission":
                    run["receipt"]["admissionSessionDigest"] = t.history.sessions[2]
                elif fault == "cursor":
                    del run["cursor"]["disposition"]
                elif fault == "swapped-domain":
                    run["timer"]["timerId"] = (t.ids.timer.partition("_")[0] + "_"
                                                + t.ids.cont[1].partition("_")[2])
                elif fault == "sibling-step":
                    run["cursor"]["continuationId"] = identity("verify-continuation", dict(
                        planId=t.ids.plan, runId=t.ids.run, stepIndex=2, stepId="capture"))
                elif fault == "stale-generation":
                    attempt["attemptId"] = t.ids.attempt(0, 2)
                else:
                    attempt["settlement"]["terminalDigest"] = "0"*64
                with self.subTest(fault=fault), self.assertRaisesRegex(Violation, "^projection$"):
                    t.stable(snapshot=changed)
            t.stable()


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
