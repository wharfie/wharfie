"""Exercise the private command transports against the standalone Linux peer."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from boundaries import replace
from contract import Violation
from probes import corruption_checks, identity_checks
from run import peer


class Probes(unittest.TestCase):
    def test_stage_substitution_and_restoration_preserve_role_modes(self):
        with tempfile.TemporaryDirectory() as root:
            for name, mode in (("descriptor.json", 0o400), ("handler", 0o500)):
                member = Path(root) / name
                member.write_bytes(b"original")
                member.chmod(mode)
                for body in (b"changed", b"original"):
                    replace(member, body)
                    self.assertEqual(member.stat().st_mode & 0o7777, mode)
                    self.assertEqual(member.read_bytes(), body)

    def test_depth_and_identity_commands(self):
        depths = [("document-127", 0), ("document-128", 0), ("document-129", 2)]
        changes = ["engine", "source", "loader", "dependencies", "runtime", "delay"]
        links = ["swapped-domain", "sibling-step", "stale-generation"]
        names = ["fixed-vectors", *changes, "signing", *links]
        with peer(options) as cfg:
            rows = list(identity_checks(cfg))
        self.assertEqual([(r["case"], r["trial"]) for r in rows],
                         [("codec-01", name) for name, _ in depths] +
                         [("identity-01", name) for name in names])
        self.assertEqual([(r["actions"][-1], r["order"][-1]["exit"]) for r in rows[:3]], depths)
        anchors = {r["trial"]: r["probes"]["identity"] for r in rows[3:]}
        self.assertEqual(len({a["revision"] for a in anchors.values()}), 7)
        for row in rows[3:]:
            name = row["trial"]
            with self.subTest(trial=name):
                anchor = anchors[name]
                self.assertEqual(anchor["engine"], "blood" if name == "engine" else "rust")
                self.assertEqual(anchor == anchors["fixed-vectors"], name not in changes)
                if name in links:
                    self.assertEqual((row["starts"], row["entries"]), (2, 2))
                    self.assertEqual([e["fields"] for e in row["order"]
                                      if e["action"] == "physical-delta"], [10])
                    self.assertEqual([(e["action"], e["exit"]) for e in row["order"] if "exit" in e],
                                     [("export", 6), ("output", 6)])
                else:
                    self.assertEqual(row["actions"], ["fresh", name])

    def test_correct_id_and_digest_cannot_mask_wrong_preimage(self):
        with peer(options, "wrong-preimage") as cfg:
            with self.assertRaisesRegex(Violation, "^identity-vector$") as caught:
                list(identity_checks(cfg))
        replay = caught.exception.replay
        self.assertEqual((replay["case"], replay["trial"], replay["actions"]),
                         ("identity-01", "fixed-vectors", ["fresh"]))

    def check_copy(self, order, label, head, fields):
        self.assertEqual([e["fields"] for e in order if e["action"] == "physical-delta"], [fields])
        final = order[-1]
        self.assertEqual((final["action"], final["head"]), (label, head))
        self.assertIs(final["healthy"], True)
        self.assertIs(final["exactDelta"], True)

    def test_completed_and_unreleased_corruptions(self):
        consent = ["missing-output", "changed-output", "missing-protocol", "changed-protocol",
                   "missing-exit", "changed-exit"]
        repeated = ["missing-start", "changed-start"]
        observation = ["orphan-attempt", "duplicate-receipt", "extra-work", *repeated,
                       "changed-settlement"]
        with peer(options) as cfg:
            rows = list(corruption_checks(cfg))
        self.assertEqual([(r["case"], r["trial"]) for r in rows],
                         [("consent-01", name) for name in consent] +
                         [("observation-01", name) for name in observation])
        for row in rows:
            name = row["trial"]
            with self.subTest(trial=name):
                self.assertEqual((row["starts"], row["entries"]), (2, 2))
                self.check_copy(row["order"], "completed-copy", 8, 10)
                self.assertEqual("unreleased" in row, name in repeated)
                actions = ["fresh", "write-A", "start", "worker", "wait-committed", "replace-B",
                           "inspect-completed", "drain", "delete", "completed-copy"]
                if name in repeated:
                    actions += ["fresh", "write-A", "start", "worker", "kill-reap", "unreleased-copy"]
                    order = row["unreleased"]
                    self.check_copy(order, "unreleased-copy", 3, 8)
                    self.assertEqual([e["action"] for e in order if e["action"] != "checkpoint"],
                                     ["fresh", "write-A", "start", "worker", "started", "kill-reap",
                                      "physical-delta", "unreleased-copy"])
                self.assertEqual(row["actions"], actions)

    def test_release_has_no_private_trials(self):
        release = argparse.Namespace(release=True, probe=None)
        self.assertEqual(list(identity_checks(release)), [])
        self.assertEqual(list(corruption_checks(release)), [])


if __name__ == "__main__":
    os.umask(0o077)
    handler = Path(sys.argv.pop())
    toolchain = subprocess.check_output(["go", "version", "-m", handler], text=True, timeout=10)
    options = argparse.Namespace(handler=handler, go=toolchain.splitlines()[0].split()[-1])
    unittest.main()
