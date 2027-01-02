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
from unittest.mock import patch

QUALIFICATION = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(QUALIFICATION))

from foreign import prepare
from foreign.files import capture, materialize
from foreign.legacy import legacy
from foreign.portable import Admission, variants
from foreign.tests.images import RUST_NONCE, RUST_SESSION, digest, image, selection


SCHEMAS = ("rust-portable-1", "blood.m1.2", "blood.m1.3")
KEYS = {"other-schema", "partial-marker", "legacy-node", "legacy-cargo"}
MARKER = "portable-rust/binding"
LEDGER = "portable-rust/ledger"
BLOOD = "blood.sqlite3"
DATA = "applications/steady-file/state/control/lmdb/data.mdb"
CARGO_DB = "wharfie/app-steady-file-rs.sqlite3"
WRITER = "local-store-host-child.js"
READER = "local-store-host-reader.js"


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
            for bad in (None, value[:-1], value + "=", value + "\n", "x" + value[1:]):
                with self.subTest(key=key, bad=bad):
                    with self.assertRaisesRegex(ValueError, "^invalid identity$"):
                        Admission(**(self.values | {key: bad}))

    def test_identity_alphabet_at_fixed_width(self):
        for key in ("revision", "run", "plan"):
            value = self.values[key]
            for char in ("-", "_", "z", "9", "+", "/", "=", ".", " ", "\n", "é", "９"):
                with self.subTest(key=key, char=char):
                    changed = self.values | {key: value[:-2] + char + value[-1]}
                    if char in "-_z9":
                        Admission(**changed)
                    else:
                        with self.assertRaisesRegex(ValueError, "^invalid identity$"):
                            Admission(**changed)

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

    def test_duplicate_keys_with_a_correct_last_value(self):
        files = image(self.values)
        marker = b'{"state":"other",' + files[MARKER][1:]
        self.assertEqual(json.loads(marker), json.loads(files[MARKER]))
        with self.assertRaisesRegex(ValueError, "^duplicate key$"):
            variants(files | {MARKER: marker}, self.admission)
        self.reject("duplicate key", "UPDATE events SET private=? || substr(private,2)",
                    '{"action":"Claim",')

    def test_rust_rejects_boolean_counters(self):
        event = "UPDATE events SET event=json_set(event,?,json(?))"
        for path in ("$.sequence", "$.transaction", "$.epoch"):
            self.reject("Rust admission", event, path, "true")
        self.reject("Rust admission", event, "$.stepIndex", "false")
        self.reject("Rust admission", "UPDATE events SET observed_ms=0,"
                    "event=json_set(event,'$.observedAtUnixMs',json('false'))")
        data = "UPDATE projections SET data=json_set(data,?,json(?))"
        self.reject("Rust projection", data, "$.head", "true")
        self.reject("Rust projection", data, "$.receipt.admissionEpoch", "true")
        self.reject("Rust projection", data, "$.cursor.current.stepIndex", "false")
        self.reject("Rust invocation", data, "$.invocations[0].generation", "false")
        self.reject("Rust work", "UPDATE pending SET work=json_set(work,'$.head',json('true'))")

    def test_rust_integer_tokens_are_exact(self):
        for token in ("-0", "0.0", "0e0", "NaN", "Infinity", "9007199254740992"):
            self.reject("invalid JSON integer",
                        """UPDATE events SET event=replace(event,'"stepIndex":0',?)""",
                        '"stepIndex":' + token)

    def test_observation_time_storage_and_limits(self):
        maximum = 9007199254740991
        for schema in SCHEMAS:
            values = selection(schema, "/input")
            admission = Admission(**values)
            if admission.engine == "rust":
                # Keep both copies equal, including for invalid timestamps.
                sql = ("UPDATE events SET observed_ms=:ms,"
                       "event=json_set(event,'$.observedAtUnixMs',:ms)")
            else:
                sql = "UPDATE events SET observed=:ms"
            for value in (0, maximum):
                with self.subTest(schema=schema, valid=value):
                    variants(image(values, sql, {"ms": value}), admission)
            for value in (-1, maximum + 1, 123.0, 0.5, "123", None):
                with self.subTest(schema=schema, invalid=value):
                    files = image(values, sql, {"ms": value})
                    reason = f"{admission.engine.title()} observation time"
                    with self.assertRaisesRegex(ValueError, f"^{reason}$"):
                        variants(files, admission)
        self.reject("Rust admission", "UPDATE events SET observed_ms=124")

    def test_blood_private_owner_and_receipt(self):
        for schema in ("blood.m1.2", "blood.m1.3"):
            values = selection(schema, "/input")
            admission = Admission(**values)
            variants(image(values), admission)
            for reason, sql in (
                ("Blood owner", "UPDATE acquisitions SET release_id=session"),
                ("Blood owner", "UPDATE acquisitions SET session=upper(session)"),
                ("Blood owner", "UPDATE acquisitions SET release_id=substr(release_id,2)"),
                ("Blood owner", "UPDATE acquisitions SET release_id=NULL"),
                ("Blood admission", "UPDATE events SET session=(SELECT release_id FROM acquisitions)"),
                ("Blood receipt", "UPDATE receipts SET session=(SELECT release_id FROM acquisitions)"),
                ("Blood receipt", "UPDATE receipts SET session_digest=(SELECT release_id FROM acquisitions)"),
                ("Blood receipt", "UPDATE receipts SET event_seal='different'"),
                ("Blood invocation input", """UPDATE invocations SET input='{"path":"/wrong"}'"""),
                ("duplicate key", """UPDATE invocations SET input='{"path":"/x",' || substr(input,2)"""),
            ):
                with self.subTest(schema=schema, sql=sql):
                    files = image(values, sql)
                    with self.assertRaisesRegex(ValueError, f"^{reason}$"):
                        variants(files, admission)

    def test_blood_work_identities_are_nonempty_text_even_when_they_agree(self):
        for schema in ("blood.m1.2", "blood.m1.3"):
            values = selection(schema, "/input")
            for column, tables in (("continuation", ("cursors", "invocations", "work")),
                                   ("invocation", ("invocations", "work"))):
                for bad in (None, "", 7, b"first"):
                    with self.subTest(schema=schema, column=column, bad=bad):
                        files = image(values)
                        with closing(sqlite3.connect(":memory:")) as db:
                            db.deserialize(files[BLOOD])
                            for table in tables:
                                name = "target" if (table, column) == ("work", "invocation") else column
                                db.execute(f"UPDATE {table} SET {name}=?", (bad,))
                            db.commit()
                            files[BLOOD] = db.serialize()
                        with self.assertRaisesRegex(ValueError, "^Blood work identity$"):
                            variants(files, Admission(**values))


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
        # Publication keeps these handles across the entire #500 handoff.
        for name in args["members"]:
            self.addCleanup(os.close, os.open(src / name, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC))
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
                changed = (wrong / MARKER).read_bytes()
                self.assertEqual(changed, marker.replace(b"rust-portable-1", b"rust-portable-0"))
                self.assertEqual(json.loads(changed), dict(json.loads(marker), identity=new_store))
                prefix = (partial / MARKER).read_bytes()
                self.assertEqual(prefix, marker[:-3])
                self.assertTrue(prefix.endswith(b'"state":"read'))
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

    def legacy_probe(self, disturb):
        # Change only the observation after the real command has exited.
        launch = subprocess.run

        def run(command, **kwargs):
            result = launch(command, **kwargs)
            self.assertEqual(result.returncode, 0)
            step = command[2] if command[1] == "wharfie" else Path(command[3]).name
            disturb(step, kwargs["cwd"], result)
            return result

        with TemporaryDirectory(dir=self.base) as out, patch.object(subprocess, "run", run):
            return legacy(Path(out), self.node, self.cargo)

    def test_legacy_readers_must_exit_successfully_even_with_valid_output(self):
        for reader in (READER, "inspect"):
            def disturb(step, work, result):
                if step == reader:
                    result.returncode = 17

            with self.subTest(reader=reader), self.assertRaisesRegex(ValueError, "^legacy .+ exit 17$"):
                self.legacy_probe(disturb)

    def test_native_open_requires_boolean_access_mode(self):
        def disturb(step, work, result):
            if step == READER:
                log = work / (step + ".jsonl")
                opened = json.loads(log.read_bytes())
                self.assertIs(opened["readOnly"], True)
                log.write_bytes(json.dumps(opened | {"readOnly": 1}).encode())

        with self.assertRaisesRegex(ValueError, "^unexpected native LMDB open$"):
            self.legacy_probe(disturb)

    def test_node_requires_the_real_shutdown_and_cold_read_replies(self):
        for script, before, after, reason in (
            (WRITER, b'"stopped":true', b'"stopped":1', "LMDB writer shutdown"),
            (WRITER, b'"endpoint":"/', b'"endpoint":"', "LMDB writer shutdown"),
            (READER, b'"ready":true', b'"ready":1', "LMDB cold read"),
            (READER, b'"found":2', b'"found":1', "LMDB cold read"),
            (READER, b'"ready":true', b'"ready":false,"ready":true', "duplicate key"),
        ):
            def disturb(step, work, result):
                if step == script:
                    self.assertEqual(result.stdout.count(before), 1)
                    result.stdout = result.stdout.replace(before, after)

            with self.subTest(change=after), self.assertRaisesRegex(ValueError, f"^{reason}$"):
                self.legacy_probe(disturb)

    def test_cold_reads_cannot_replace_data_or_change_its_timestamp(self):
        for reader, member, change, reason in (
            (READER, DATA, "replace", "LMDB data drift"),
            (READER, DATA, "retime", "LMDB data drift"),
            ("inspect", CARGO_DB, "replace", "Cargo cold read"),
            ("inspect", CARGO_DB, "retime", "Cargo cold read"),
        ):
            def disturb(step, work, result):
                if step == reader:
                    data = work / "store" / member
                    if change == "replace":
                        copy = work / "replacement"
                        shutil.copy2(data, copy)
                        copy.replace(data)
                    else:
                        info = data.stat()
                        os.utime(data, ns=(info.st_atime_ns, info.st_mtime_ns - 1_000_000_000))

            with self.subTest(reader=reader, change=change):
                with self.assertRaisesRegex(ValueError, f"^{reason}$"):
                    self.legacy_probe(disturb)

    def test_node_preserves_the_closed_copy_even_when_the_native_lock_changes(self):
        closed = {}

        def disturb(step, work, result):
            store = work / "store"
            if step == WRITER:
                closed.update(measured(store))
            if step == READER:
                (store / DATA).with_name("lock.mdb").write_bytes(b"after cold read")

        saved = self.legacy_probe(disturb)
        self.assertEqual(saved["legacy-node"].members, closed)

    def test_cargo_requires_matching_replies_and_integer_zeroes(self):
        for steps, field, reason in (
            (("inspect",), "epoch", "Cargo cold read"),
            (("start", "inspect"), "epoch", "Cargo admission"),
            (("start", "inspect"), "eventCount", "Cargo admission"),
        ):
            def disturb(step, work, result):
                if step not in steps:
                    return
                reply = json.loads(result.stdout)
                self.assertIs(type(reply[field]), int)
                self.assertEqual(reply[field], 0)
                reply[field] = False
                result.stdout = json.dumps(reply).encode()

            with self.subTest(steps=steps, field=field), self.assertRaisesRegex(ValueError, f"^{reason}$"):
                self.legacy_probe(disturb)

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
                malformed += [{MARKER: files[MARKER][:-1]},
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

    def test_refuses_unusable_executable_paths_before_any_creation(self):
        args = self.inputs()
        for changed in (dict(node="node"), dict(cargo="../fixture-steady-file")):
            with self.subTest(changed=changed):
                with self.assertRaisesRegex(ValueError, "^expected a canonical absolute path$"), \
                        prepare(**(args | changed)):
                    self.fail("accepted a relative executable")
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
        # This spelling reaches the private root itself, so only the path check refuses it.
        with self.assertRaisesRegex(ValueError, "^expected a canonical absolute path$"):
            capture(args["ready"] / "portable-rust" / "..")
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
        marker.chmod(0o600)
        marker.parent.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "non-private"):
            capture(args["ready"])
        marker.parent.chmod(0o700)
        args["ready"].chmod(0o755)
        with self.assertRaisesRegex(ValueError, "^expected a private directory$"):
            capture(args["ready"])
        args["ready"].chmod(0o700)
        self.assertEqual(capture(args["ready"]).members, args["members"])

    def test_tree_limits_are_inclusive(self):
        wide = self.base / "wide"
        wide.mkdir(0o700)
        for index in range(95):
            (wide / str(index)).mkdir(0o700)
        self.assertEqual(len(capture(wide).stamps), 96)
        (wide / "95").mkdir(0o700)
        with self.assertRaisesRegex(ValueError, "^fixture membership limit$"):
            capture(wide)

        deep = leaf = self.base / "deep"
        deep.mkdir(0o700)
        for _ in range(10):
            leaf = leaf / "d"
            leaf.mkdir(0o700)
        self.assertEqual(len(capture(deep).stamps), 11)
        (leaf / "d").mkdir(0o700)
        with self.assertRaisesRegex(ValueError, "^fixture membership limit$"):
            capture(deep)

        large = self.base / "large"
        large.mkdir(0o700)
        (large / "a").touch(0o600)
        os.truncate(large / "a", 16 * 1024 * 1024)
        self.assertEqual(len(capture(large).files["a"]), 16 * 1024 * 1024)
        # The limit applies to the tree, not to each file.
        (large / "b").touch(0o600)
        (large / "b").write_bytes(b"x")
        with self.assertRaisesRegex(ValueError, "^fixture byte limit$"):
            capture(large)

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

    def test_capture_preserves_our_own_sqlite_lock(self):
        args = self.inputs()
        ledger = args["ready"] / LEDGER
        self.addCleanup(os.close, os.open(ledger, os.O_PATH | os.O_CLOEXEC))
        # An independent process tries an exclusive lock covering even the
        # SQLite shared bytes beyond EOF. A close in capture would let it in.
        child = """import fcntl, sys
with open(sys.argv[1], "r+b") as stream:
    try:
        fcntl.lockf(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)
sys.exit(1)
"""
        with closing(sqlite3.connect(ledger)) as db:
            db.execute("BEGIN")
            db.execute("SELECT * FROM authority").fetchall()
            with self.assertRaisesRegex(ValueError, "^open fixture member$"), prepare(**args):
                self.fail("accepted our own reader")
            subprocess.run([sys.executable, "-I", "-B", "-S", "-c", child, ledger],
                           check=True, timeout=10)
        self.assertFalse(args["out"].exists())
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

        def extra(out, ready):
            (out / "unexpected").mkdir(0o700)

        for change in (swap, identical, content, member, link, source, extra):
            with self.subTest(change=change.__name__):
                with TemporaryDirectory(dir=self.base) as tmp:
                    args = self.inputs(parent=Path(tmp))
                    with self.assertRaisesRegex(ValueError, "changed|shared file"):
                        with prepare(**args) as batch:
                            change(args["out"], args["ready"])
                            with self.assertRaises(ValueError):
                                _ = batch.fixtures

    def test_postcheck_runs_even_when_the_consumer_fails(self):
        args = self.inputs()
        with self.assertRaisesRegex(ValueError, "^legacy-node changed$") as caught:
            with prepare(**args) as batch:
                (args["out"] / "legacy-node" / DATA).write_bytes(b"changed")
                raise RuntimeError("driver failed")
        self.assertIsInstance(caught.exception.__context__, RuntimeError)
        with self.assertRaisesRegex(ValueError, "^expired fixture batch$"):
            batch.verify()


if __name__ == "__main__":
    unittest.main()
