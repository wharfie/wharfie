"""Hosted handoff controls. Only the joint gate supplies real engine builds."""

from argparse import Namespace
from contextlib import contextmanager
from copy import copy
import hashlib
import json
import os
from pathlib import Path
import stat
from subprocess import CalledProcessError
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "driver")]

import foreign
import ready
from contract import Violation, canonical, decoded
from foreign.files import capture, materialize
from foreign.tests.images import image
from roots import contender
from test_publication import rust_admission, rust_example
from trial import Trial, build, contents


def inventory(path):
    members = capture(path).evidence()
    raw = json.dumps(members, sort_keys=True, separators=(",", ":")).encode()
    return dict(members=len(members), sha256=hashlib.sha256(raw).hexdigest())


class Ready(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o027))
        self.base = Path(self.enterContext(TemporaryDirectory()))
        self.out = self.base / "private"
        self.node, self.cargo = self.base / "node", self.base / "fixture-steady-file"
        self.rust, self.blood = self.stage("rust"), self.stage("blood")
        self.enterContext(patch.object(foreign, "legacy", self.legacy))

    def stage(self, engine, release=False):
        def file(name):
            path = self.base / name
            path.write_text(name)
            return path

        roles = ["program", "reader", "runtime_lock", "loader_lock"]
        if not release:
            roles += ["verifier", "probe"]
        return Namespace(engine=engine, release=release, go="go1.26.0", handler=file("handler"),
                         schema="rust-portable-1" if engine == "rust" else "blood.m1.3",
                         **{role: file(engine + "-" + role) for role in roles})

    def legacy(self, out, node, cargo):
        self.assertEqual((node, cargo), (self.node, self.cargo))
        return {name: materialize(out / name, {"private-member": name.encode()})
                for name in ("legacy-node", "legacy-cargo")}

    def seed(self, t):
        # The existing reduced SQLite controls exercise the real prepare(),
        # batch verification, membership pin, document and cleanup paths.
        self.source = t.root
        ids = t.ids
        files = image(dict(engine=t.build.engine, schema=t.build.schema, app=ids.app,
                           revision=ids.revision, run=ids.run, plan=ids.plan, path=str(t.path)))
        for name, raw in files.items():
            if raw is None:
                (t.root / name).mkdir()
            else:
                (t.root / name).write_bytes(raw)
        return contents(t.root)

    @contextmanager
    def handoff(self, selected=None, opposite=None):
        with patch.object(ready, "_admit", self.seed):
            with ready.inputs(self.out, selected or self.rust, opposite or self.blood,
                              self.node, self.cargo) as pair:
                yield pair

    def test_document_and_summary_for_both_directions_and_modes(self):
        original = foreign.Batch.verify
        seen = []

        def verify(batch, *args):
            seen.extend(args)
            return original(batch, *args)

        self.enterContext(patch.object(foreign.Batch, "verify", verify))
        for selected, other in ((self.rust, self.blood),
                                (self.stage("blood", True), self.stage("rust", True))):
            seen.clear()
            with self.handoff(build(selected), build(other)) as (path, summary):
                self.assertEqual(os.umask(0o077), 0o077)
                self.assertEqual(self.out.stat().st_mode, stat.S_IFDIR | 0o700)
                self.assertEqual(path.stat().st_mode, stat.S_IFREG | 0o600)
                doc = decoded(path.read_bytes())
                self.assertEqual(set(doc), {"fixtures", "contender"})
                fixtures, fields = doc["fixtures"], doc["contender"]
                self.assertEqual(seen, [fixtures])
                self.assertEqual(set(fixtures), {"legacy-node", "legacy-cargo",
                                                 "other-schema", "partial-marker"})
                expected = {"engine", "schema", "program", "reader", "loaderLock", "runtimeLock"}
                if not selected.release:
                    expected.add("verifier")
                self.assertEqual(set(fields), expected)
                reconstructed = contender(selected, fields)
                self.assertEqual(reconstructed.descriptor_hash, other.descriptor_hash)
                self.assertEqual(reconstructed.locks, {k: v for k, v in other.locks.items() if k != "probe"})
                expected_fixtures = {k: inventory(Path(v)) for k, v in fixtures.items()}
                self.assertEqual(summary, dict(ready=inventory(self.source), fixtures=expected_fixtures))
            self.assertEqual(seen, [fixtures, fixtures])
            self.assertIsNot(seen[0], seen[1])
            self.assertFalse(self.out.exists() or self.source.exists())
            self.assertEqual(os.umask(0o027), 0o027)

    def test_wrong_epoch_stops_before_preparation(self):
        absent = dict(observationVersion=1, store=None, authority=None, runs=[], work=[], holds=[])

        def start(t, op):
            # Publication proves every cell of a new store first, so only a
            # complete image can show that the epoch is checked as well.
            self.assertEqual(op, "start")
            self.source = t.root
            rust_admission(t, rust_example(t))
            return {}

        self.enterContext(patch.object(Trial, "call", autospec=True, side_effect=start))
        self.enterContext(patch.object(Trial, "snapshot", side_effect=[absent, {"authority": {"epoch": 2}}]))
        with self.assertRaisesRegex(Violation, "offline-epoch"):
            with ready.inputs(self.out, self.rust, self.blood, self.node, self.cargo):
                self.fail("admitted epoch 2")
        self.assertFalse(self.out.exists() or self.source.exists())

    def test_refuse_incompatible_contender_or_stale_measurement(self):
        for change, rule in [
            (dict(engine="rust", schema=self.rust.schema), "ready-engines"),
            (dict(schema="peer-1"), "ready-engines"), (dict(release=True), "ready-mode"),
            (dict(verifier=None), "ready-tools"), (dict(program=self.rust.program), "ready-payloads"),
            (dict(handler=self.node), "ready-handler"), (dict(go="go1.24"), "ready-handler"),
            (dict(long_delay=True), "ready-variant"), (dict(handler_variant="split"), "ready-variant"),
            (dict(reader=Path("relative")), "absolute"),
        ]:
            other = Namespace(**(vars(self.blood) | change))
            with self.subTest(change=list(change)), self.assertRaisesRegex((ValueError, Violation), rule):
                with self.handoff(opposite=other):
                    self.fail("accepted incompatible contender")
        measured = build(copy(self.blood))
        measured.program.write_bytes(b"substituted")
        with self.assertRaisesRegex(Violation, "ready-measurements"), self.handoff(opposite=measured):
            self.fail("accepted a stale build")

    def test_document_and_original_are_pinned_until_exit(self):
        for change, rule in [("contender", "root-inputs-changed"), ("append", "root-inputs-changed"),
                             ("replace", "root-inputs-changed"), ("duplicate", "duplicate-key"),
                             ("permissions", "root-inputs-file"), ("swap", "fixture mapping"),
                             ("source", "READY source changed")]:
            with self.subTest(change=change), self.assertRaisesRegex((Violation, ValueError), rule):
                with self.handoff() as (path, _):
                    raw = path.read_bytes()
                    doc = decoded(raw)
                    if change == "contender":
                        doc["contender"]["program"] = str(self.rust.program)
                        path.write_bytes(canonical(doc))
                    elif change == "append":
                        path.write_bytes(raw + b"\n")
                    elif change == "replace":
                        new = path.with_suffix(".copy")
                        new.write_bytes(raw)
                        new.replace(path)
                    elif change == "duplicate":
                        path.write_bytes(raw[:-1] + b',"fixtures":{}}')
                    elif change == "permissions":
                        path.chmod(0o644)
                    elif change == "swap":
                        f = doc["fixtures"]
                        f["legacy-node"], f["legacy-cargo"] = f["legacy-cargo"], f["legacy-node"]
                        path.write_bytes(canonical(doc))
                    else:
                        (self.source / "journal").touch()
            self.assertFalse(self.out.exists() or self.source.exists())

    def test_preserve_driver_failure_through_document_and_batch_postchecks(self):
        for change in ("document", "fixture"):
            failure = CalledProcessError(17, ["driver"])
            with self.subTest(change=change), self.assertRaises(CalledProcessError) as caught:
                with self.handoff() as (path, _):
                    if change == "document":
                        path.write_bytes(path.read_bytes() + b"\n")
                    else:
                        fixture = decoded(path.read_bytes())["fixtures"]["legacy-node"]
                        (Path(fixture) / "private-member").write_bytes(b"changed")
                    raise failure
            self.assertIs(caught.exception, failure)
            self.assertEqual(failure.__notes__, ["READY verification or cleanup also failed"])
            self.assertFalse(self.out.exists() or self.source.exists())
            self.assertEqual(os.umask(0o027), 0o027)

    def test_cleanup_only_our_own_partial_workspace(self):
        with patch.object(foreign, "legacy", side_effect=ValueError("legacy failed")):
            with self.assertRaisesRegex(ValueError, "legacy failed"), self.handoff():
                self.fail("accepted incomplete fixtures")
        self.assertFalse(self.out.exists() or self.source.exists())
        self.out.mkdir()
        sentinel = self.out / "existing"
        sentinel.touch()
        with self.assertRaises(FileExistsError), self.handoff():
            self.fail("reused destination")
        self.assertTrue(sentinel.exists())


if __name__ == "__main__":
    unittest.main()
