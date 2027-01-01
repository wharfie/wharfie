"""Hosted producer controls. There is no contender, judge or qualification result here."""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

QUALIFICATION = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(QUALIFICATION))

from foreign import prepare
from foreign.files import capture, materialize
from foreign.legacy import CARGO_DB, DATA
from foreign.portable import Admission, variants
from foreign.tests.images import RUST_NONCE, RUST_SESSION, digest, image, selection


SCHEMAS = ("rust-portable-1", "blood.m1.2", "blood.m1.3")
KEYS = {"other-schema", "partial-marker", "legacy-node", "legacy-cargo"}
MARKER = "portable-rust/binding"
LEDGER = "portable-rust/ledger"
BLOOD = "blood.sqlite3"


def measured(path):
    result = {}
    for item in path.rglob("*"):
        raw = None if item.is_dir() else digest(item.read_bytes())
        result[str(item.relative_to(path))] = (item.lstat().st_mode, raw)
    return result


def rows(raw):
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(raw)
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")]
        return {table: db.execute(f"SELECT * FROM {table}").fetchall() for table in tables}


class AdmissionControls(unittest.TestCase):
    def setUp(self):
        self.values = selection("rust-portable-1", "/input")
        self.admission = Admission(**self.values)

    def test_canonical_identity_endings(self):
        alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        for key in ("revision", "run", "plan"):
            value = self.values[key]
            for index, last in enumerate(alphabet):
                with self.subTest(key=key, last=last):
                    changed = self.values | {key: value[:-1] + last}
                    if index % 4 == 0:
                        Admission(**changed)
                    else:
                        with self.assertRaisesRegex(ValueError, "^invalid identity$"):
                            Admission(**changed)
            for bad in (None, value[:-1], value + "=", "x" + value[1:]):
                with self.subTest(key=key, bad=bad):
                    with self.assertRaisesRegex(ValueError, "^invalid identity$"):
                        Admission(**(self.values | {key: bad}))

    def reject(self, reason, sql, *parameters):
        with self.subTest(mutation=sql, parameters=parameters):
            files = image(self.values, sql, parameters)
            with self.assertRaisesRegex(ValueError, f"^{reason}$"):
                variants(files, self.admission)

    def test_rust_requires_exact_version_103(self):
        for version in (102, 104):
            self.reject("Rust version", f"PRAGMA user_version={version}")

    def test_rust_private_admission_fields(self):
        change = "UPDATE events SET private=json_set(private,?,?)"
        self.reject("Rust admission", change, "$.extra", 1)
        self.reject("Rust admission", change, "$.action", "Claim")
        self.reject("Rust admission", change, "$.store.schema", "rust-portable-0")
        self.reject("Rust admission", change, "$.nonce", RUST_SESSION)
        for field in ("$.nonce", "$.session"):
            self.reject("Rust admission", "UPDATE events SET private=json_remove(private,?)", field)
            for bad in ("c" * 31, "c" * 33, "C" * 32, "g" * 32, 42, None):
                self.reject("Rust admission", change, field, bad)

    def test_rust_receipt_requires_the_session_digest(self):
        change = "UPDATE projections SET data=json_set(data,'$.receipt.admissionSessionDigest',?)"
        self.reject("Rust projection", change, digest(RUST_NONCE.encode()))
        self.reject("Rust projection", change, digest(b"unrelated"))


class Producer(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.node = os.environ["FOREIGN_NODE"]
        self.cargo = os.environ["FOREIGN_CARGO"]

    def inputs(self, schema="rust-portable-1", parent=None):
        base = parent or self.base
        a = selection(schema, base / "input")
        ready = base / (schema + "-ready")
        materialize(ready, image(a))
        return dict(a, ready=ready, members=measured(ready), node=self.node, cargo=self.cargo,
                    out=base / (schema + "-out"))

    def exercise(self, schema):
        args = self.inputs(schema)
        src = args["ready"]
        with prepare(**args) as batch:
            # The private JSON fragment and the directory copy used by #491.
            fragment = json.loads(json.dumps({"fixtures": batch.fixtures}))
            paths = fragment["fixtures"]
            self.assertEqual(paths.keys(), KEYS)
            evidence = batch.verify(paths)
            swapped = dict(paths)
            swapped["legacy-cargo"], swapped["legacy-node"] = paths["legacy-node"], paths["legacy-cargo"]
            for bad in (swapped, {}, None, paths | {"extra": paths["legacy-node"]},
                        paths | {"other-schema": paths["partial-marker"]}):
                with self.assertRaisesRegex(ValueError, "mapping"):
                    batch.verify(bad)
            self.assertEqual(evidence["store"]["schema"], schema)
            self.assertNotIn(str(self.base), json.dumps(evidence))
            self.assertEqual(measured(src), args["members"])
            seen = capture(src).inodes
            for key, path in paths.items():
                self.assertTrue(Path(path).is_absolute())
                copy = self.base / ("copy-" + key)
                copy.mkdir(0o700)
                shutil.copytree(path, copy, dirs_exist_ok=True)
                self.assertEqual(measured(copy), measured(Path(path)))
                self.assertEqual(capture(copy).evidence(), evidence["fixtures"][key])
                for root in (Path(path), copy):
                    inodes = capture(root).inodes
                    self.assertTrue(seen.isdisjoint(inodes))
                    seen.update(inodes)
            node = Path(paths["legacy-node"]) / DATA
            cargo = Path(paths["legacy-cargo"]) / CARGO_DB
            self.assertGreater(node.stat().st_size, 8192)
            self.assertEqual(rows(cargo.read_bytes())["pending"], [("check", 0, "READY", None)])

            wrong, partial = (Path(paths[name]) for name in ("other-schema", "partial-marker"))
            ledger = LEDGER if schema == "rust-portable-1" else BLOOD
            original = (src / ledger).read_bytes()
            updated = (wrong / ledger).read_bytes()
            self.assertEqual(len(updated), len(original))
            self.assertEqual(sum(a != b for a, b in zip(original, updated)), 1)
            before, after = rows(original), rows(updated)
            old, new = before.pop("binding"), after.pop("binding")
            self.assertEqual(before, after)
            if ledger == LEDGER:
                old_store, new_store = json.loads(old[0][1]), json.loads(new[0][1])
                self.assertEqual(old_store, evidence["store"])
                self.assertEqual(new_store, dict(old_store, schema="rust-portable-0"))
                marker = (src / MARKER).read_bytes()
                changed = json.loads((wrong / MARKER).read_bytes())
                self.assertEqual(changed, dict(json.loads(marker), identity=new_store))
                prefix = (partial / MARKER).read_bytes()
                self.assertTrue(marker.startswith(prefix) and prefix.endswith(b'"state":"read'))
                with self.assertRaises(json.JSONDecodeError):
                    json.loads(prefix)
                self.assertEqual((partial / LEDGER).read_bytes(), original)
            else:
                self.assertEqual(new, [(*old[0][:3], "blood.m1.0", "READY")])
                self.assertEqual(old[0][3], schema)
                end = 8192 if schema == "blood.m1.2" else 16384
                self.assertEqual(original[end-5:end], b"READY")
                self.assertEqual((partial / BLOOD).read_bytes(), original[:end-1])
            self.assertEqual(batch.verify(), evidence)
            print(f"{schema}: cold Node LMDB + Cargo v4, four disjoint copies, "
                  "one ledger byte changed, exact marker prefix, source and fixtures unchanged")
        with self.assertRaisesRegex(ValueError, "expired"):
            batch.verify()
        with self.assertRaises(FileExistsError), prepare(**args):
            self.fail("reused output")

    def test_rust_handoff_with_real_legacy_stores(self):
        self.exercise("rust-portable-1")

    def test_blood_admission_handoff_with_real_legacy_stores(self):
        self.exercise("blood.m1.2")

    def test_blood_transitions_handoff_with_real_legacy_stores(self):
        self.exercise("blood.m1.3")

    def test_identity_is_independent_of_the_supplied_tree(self):
        for schema in SCHEMAS:
            args = self.inputs(schema)
            rust = args["engine"] == "rust"
            scope = "Rust request" if rust else "Blood scope"
            # Canonical alternatives must reach the store comparison.
            for key, bad, reason in (
                ("engine", "peer", "unsupported layout"),
                ("schema", "future", "unsupported layout"),
                ("app", "foreign", "unexpected application"),
                ("revision", args["revision"][:-1] + "Q", "Rust marker" if rust else "Blood binding"),
                ("run", args["run"][:-1] + "U", scope),
                ("plan", args["plan"][:-1] + "Y", scope),
                ("path", "/other", "Rust request" if rust else "Blood admission"),
            ):
                with self.subTest(schema=schema, key=key):
                    with self.assertRaisesRegex(ValueError, reason), prepare(**(args | {key: bad})):
                        self.fail("wrong selection")
            self.assertFalse(args["out"].exists())

    def test_rejects_invalid_admissions_even_when_measured_again(self):
        for schema in SCHEMAS:
            values = selection(schema, self.base / "input")
            a = Admission(**values)
            bad = ["UPDATE authority SET epoch=2", "DELETE FROM events", "PRAGMA user_version=1"]
            if a.engine == "rust":
                bad += ["UPDATE pending SET phase='STARTED'", "UPDATE binding SET identity='{}'",
                        "UPDATE events SET private='{}'", "UPDATE runs SET name='other'",
                        "INSERT INTO worker_releases VALUES(1)"]
            else:
                bad += ["UPDATE binding SET phase='READ'", "UPDATE binding SET schema_id='blood.m1.0'",
                        "UPDATE cursors SET status='STARTED'", "UPDATE runs SET revision='elsewhere'",
                        "UPDATE acquisitions SET origin='WORKER'", "DELETE FROM receipts"]
                if schema == "blood.m1.3":
                    bad.append("INSERT INTO timers VALUES('unexpected')")
            for sql in bad:
                with self.subTest(schema=schema, mutation=sql):
                    with self.assertRaises(ValueError):
                        variants(image(values, sql), a)
            files = image(values)
            db = LEDGER if a.engine == "rust" else BLOOD
            malformed = [{db: files[db][:-1]}, {db: files[db][:18] + b"\2\2" + files[db][20:]},
                         {db+"-journal": b""}, {"other": None}]
            if a.engine == "rust":
                malformed += [{MARKER: files[MARKER][:-1]}, {MARKER: b'{"state":1,"state":2}'},
                              {MARKER: files[MARKER].replace(b"schemaDigest", b"otherDigest")}]
            for patch in malformed:
                with self.assertRaises(ValueError):
                    variants(files | patch, a)
            for broken in variants(files, a).values():
                with self.assertRaises(ValueError):
                    variants(broken, a)

    def test_refuses_changed_source_before_any_creation(self):
        args = self.inputs()
        (args["ready"] / MARKER).write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "measurements"), prepare(**args):
            self.fail("accepted drift")
        self.assertFalse(args["out"].exists())

    def test_no_ancestor_links_nested_output_or_existing_destination(self):
        args = self.inputs()
        alias = self.base / "alias"
        alias.symlink_to(self.base)
        for changed in (dict(ready=alias / args["ready"].name), dict(out=alias / "escaped"),
                        dict(out=args["ready"] / "portable-rust" / "nested"),
                        dict(out=self.base / ".." / "outside"), dict(out=self.base / "alias")):
            with self.subTest(changed=list(changed)):
                with self.assertRaises((ValueError, OSError)), prepare(**(args | changed)):
                    self.fail("aliased output")
        self.assertFalse((self.base / "escaped").exists())
        self.assertEqual(measured(args["ready"]), args["members"])

    def test_no_shared_inodes_links_special_or_public_members(self):
        args = self.inputs()
        marker = args["ready"] / MARKER
        outside = self.base / "outside"
        marker.rename(outside)
        marker.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "file type"):
            capture(args["ready"])
        marker.unlink()
        os.link(outside, marker)
        with self.assertRaisesRegex(ValueError, "shared file"):
            capture(args["ready"])
        marker.unlink()
        os.mkfifo(marker, 0o600)
        with self.assertRaisesRegex(ValueError, "file type"):
            capture(args["ready"])
        marker.unlink()
        outside.rename(marker)
        marker.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "non-private"):
            capture(args["ready"])

    def test_live_sqlite_reader_prevents_preparation(self):
        args = self.inputs()
        with closing(sqlite3.connect(args["ready"] / LEDGER)) as db:
            db.execute("BEGIN")
            db.execute("SELECT * FROM authority").fetchall()
            # F_GETLK reports conflicting locks owned by *other* processes.
            child = """import sys
sys.path.insert(0, sys.argv[1])
from foreign.files import capture
try:
    capture(sys.argv[2])
except ValueError as e:
    if str(e) == "live store lock":
        sys.exit(0)
    raise
sys.exit(1)
"""
            subprocess.run([sys.executable, "-I", "-B", "-S", "-c", child, QUALIFICATION, args["ready"]],
                           check=True, timeout=10)
        self.assertEqual(capture(args["ready"]).members, args["members"])

    def test_substitution_and_drift_fail_automatic_postcheck(self):
        def swap(out, ready):
            (out / "legacy-node").rename(out / "temp")
            (out / "legacy-cargo").rename(out / "legacy-node")
            (out / "temp").rename(out / "legacy-cargo")

        def identical(out, ready):
            path = out / "other-schema" / LEDGER
            copy = out / "replacement"
            shutil.copy2(path, copy)
            copy.replace(path)

        def content(out, ready):
            (out / "legacy-node" / DATA).write_bytes(b"changed")

        def member(out, ready):
            (out / "legacy-cargo" / "journal").touch(0o600)

        def link(out, ready):
            path = out / "partial-marker" / LEDGER
            path.unlink()
            os.link(ready / LEDGER, path)

        def source(out, ready):
            (ready / MARKER).write_bytes(b"drift")

        for change in (swap, identical, content, member, link, source):
            with self.subTest(change=change.__name__):
                with TemporaryDirectory(dir=self.base) as tmp:
                    args = self.inputs(parent=Path(tmp))
                    with self.assertRaisesRegex(ValueError, "changed|shared file"):
                        with prepare(**args) as batch:
                            change(args["out"], args["ready"])
                            with self.assertRaises(ValueError):
                                _ = batch.fixtures


if __name__ == "__main__":
    unittest.main()
