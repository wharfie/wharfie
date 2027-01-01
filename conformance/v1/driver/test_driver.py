"""Judge regression checks. Use real accepted inputs before each isolated change."""
import argparse
from contextlib import redirect_stdout
from copy import deepcopy
import io
import os
from pathlib import Path
import subprocess
import sys
import unittest

from contract import TRIALS, Violation, identity, matrix, packed
from probes import IDENTITY, retained_link, vector_trial
from roots import other_revision, race
from run import Inventory, peer, run_engine
from schedules import success, verdict
from trial import fresh


class Judge(unittest.TestCase):
    def test_exact_cells(self):
        ordinary = matrix(False, False)
        release = matrix(True, False)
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
        # Exercise the external timing proof with no socket and no controlled
        # clock. The synthetic executable itself must fail the release gate.
        with peer(options) as cfg:
            cfg.release = True
            cfg.promotion = False
            with self.assertRaisesRegex(Violation, "^release-control$"):
                run_engine(cfg)
            for timing in ("before", "after"):
                with self.subTest(timing=timing), fresh(cfg, "timer-replay-01", timing) as t:
                    self.assertIsNone(success(t))
                    self.assertFalse(any("occurrence" in entry for entry in t.log))
                    self.assertEqual(t.history.current["status"], "COMPLETED")

    def test_first_use_waiters(self):
        # Test the driver's lock queue and membership observation with two
        # synthetic executables. Real contender evidence is required separately.
        with peer(options) as left, peer(options, combined=True) as right:
            with fresh(left, "root-01", "first-use-race") as t, fresh(
                    right, "root-01", "first-use-race") as other:
                race(t, other)
                self.assertEqual(t.history.current["status"], "READY")
                self.assertEqual(t.history.epochs, [1])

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

    def test_whole_store(self):
        with peer(options) as cfg, fresh(cfg, "timer-replay-01", "due") as t:
            success(t)
            original = t.stable()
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
