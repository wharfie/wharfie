"""Bind temporary build inputs and check synthetic reports without executing a subject."""

from argparse import Namespace
from copy import deepcopy
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import batch
from compare import Rejected, read_input
from plan import SUITE, encode, prepare, sha
import receipts
import subjects
from test_plan import SCOPE, digest
from test_receipts import BUILDS, Fixture, item, payload, peers, stream


GO = "go1.26.1"
TEST = "rust", "test"
RELEASE = "rust", "release"


class Reports(Fixture):
    """Use the receipt tests' synthetic histories with the checkout's actual sources."""

    def __init__(self, mode):
        self.script = (SUITE / "driver/peer.py").read_text(encoding="utf8")
        source = (SUITE / "driver/witness.go").read_bytes()
        self.witness = dict(bytes=len(source), sha256=sha(source))
        super().__init__(mode)
        self.pins["witness"] = self.witness

    def identify(self, engine, kind, variant, delay, peer=None):
        record, doc = super().identify(engine, kind, variant, delay, peer)
        inputs = doc["inputs"]
        inputs["source"] = self.witness["sha256"] if variant == "ordinary" else sha(
            encode(dict(variant=variant, witness=self.witness))[:-1])
        if peer:
            lines = self.script.splitlines(keepends=True)
            if peer not in ("role-peer", "separate-peer", "combined-peer"):
                lines[lines.index('FAULT = "none"\n')] = f'FAULT = "{peer}"\n'
            if engine == "blood":
                lines[lines.index("COMBINE = False\n")] = "COMBINE = True\n"
            image = payload("".join(lines))
            inputs.update(runtime=image["sha256"], loader=sha(self.script.encode()))
            doc["payloads"]["engine"] = image
            record["payloads"].update(engine=image, reader=image, verifier=image, probe=image)
        record["descriptorSha256"] = sha(encode(doc)[:-1])
        return record, doc


class Measurements(unittest.TestCase):
    def file(self, name, data):
        path = self.root / name
        path.write_bytes(data)
        return path

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.index, _ = prepare("pr")
        names = {p["stagedVariant"] for p in self.index["partitions"]}
        self.handlers = {name: self.file(name, name.encode()) for name in names}
        self.tools = {key: digest("tools", key[0]) for key in BUILDS}
        self.builds = {}
        # Materialize the byte strings used by test_receipts.Fixture, including
        # the opposite engine's first-use contender and the shared test reader.
        for engine, kind in BUILDS:
            release = kind == "release"
            self.builds[engine, kind] = Namespace(
                engine=engine, schema="rust-portable-1" if engine == "rust" else "blood.m1.3",
                release=release, go=GO, handler=self.handlers["ordinary"],
                program=self.file(engine + kind, f"{engine}:{kind}:None".encode()),
                reader=self.file(engine + "reader", f"{engine}:reader".encode()),
                verifier=None if release else self.file(engine + "verifier", f"{engine}:verifier".encode()),
                probe=None if release else self.file(engine + "probe", f"{engine}:probe".encode()),
                runtime_lock=self.file(engine + "runtime", encode([engine, "runtime"])),
                loader_lock=self.file("loader", encode(["loader", False])))

    def measure(self, **changes):
        args = dict(index=self.index, builds=self.builds, toolchains=self.tools, handlers=self.handlers, go=GO)
        return subjects.measure(**(args | changes))

    def reject(self, **changes):
        with self.assertRaises(Rejected) as caught:
            self.measure(**changes)
        self.assertRegex(str(caught.exception), "^[a-z-]+$")

    def reject_build(self, key, **changes):
        changed = Namespace(**(vars(self.builds[key]) | changes))
        self.reject(builds=self.builds | {key: changed})

    def test_bound_reports_in_both_modes(self):
        for mode, total in (("pr", 624), ("promotion", 638)):
            with self.subTest(mode=mode):
                index, files = prepare(mode)
                directory = self.root / mode
                directory.mkdir()
                (directory / "index.json").write_bytes(encode(index))
                for name, raw in files.items():
                    (directory / name).write_bytes(raw)
                measured = self.measure(index=index)
                bound = batch.bind(mode, directory, SCOPE, measured.handlers, measured.stages)
                f = Reports(mode)
                self.assertEqual(bound.subjects, f.batch.subjects)
                self.assertEqual(measured.pins, f.pins)
                self.assertEqual(measured.engine, f.subjects)
                count = 0
                for key in BUILDS:
                    report = stream(f.engine_rows(*key))
                    groups = receipts.engine(report, f.info, bound, *key, measured.engine[key], pins=measured.pins)
                    count += sum(map(len, groups.values()))
                self.assertEqual(count, total)
                rows, expected = peers(f)
                self.assertEqual(measured.peers, expected)
                selected = receipts.controls(stream(rows), f.judge, bound, measured.peers, pins=measured.pins)
                self.assertEqual(len(selected), 43)
                # No identify line announces this wire setup. Its descriptor
                # still depends on the measured variant size and source lock.
                item(rows, trial="split")["descriptorSha256"] = item(rows, trial="regular-file")["descriptorSha256"]
                with self.assertRaises(Rejected):
                    receipts.controls(stream(rows), f.judge, bound, measured.peers, pins=measured.pins)

    def test_identity_boundaries(self):
        def stage():
            m = self.measure()
            ordinary = item(m.stages, stagedVariant="ordinary", delayMs=2000)
            return m.engine[TEST][ordinary["file"]], item(ordinary["builds"], engine="rust", buildKind="test")

        before, build = stage()
        self.builds[TEST].reader.write_bytes(b"new reader")
        reader, same = stage()
        self.assertEqual(build, same)
        self.assertNotEqual(before["payloads"]["reader"], reader["payloads"]["reader"])
        self.assertEqual(before["descriptorSha256"], reader["descriptorSha256"])
        self.builds[TEST].program.write_bytes(b"new program")
        program, changed = stage()
        self.assertNotEqual(reader["descriptorSha256"], program["descriptorSha256"])
        self.assertNotEqual(build["artifactSha256"], changed["artifactSha256"])
        self.assertEqual(build["revisionId"], changed["revisionId"])
        self.builds[TEST].runtime_lock.write_bytes(b"new runtime sources")
        runtime, updated = stage()
        self.assertEqual(program["payloads"], runtime["payloads"])
        self.assertNotEqual(changed["revisionId"], updated["revisionId"])

    def test_binary_handler_and_substitution(self):
        data = b"\xff\0\r\n" * (1 << 18) + b"\0"
        self.handlers["ordinary"].write_bytes(data)
        measured = self.measure()
        self.assertEqual(measured.handlers["ordinary"], sha(data))
        self.assertEqual(measured.pins["changedHandler"], dict(bytes=len(data)+1, sha256=sha(data+b"\0")))

    def test_changed_case_bundle_and_ambiguous_peer(self):
        def append(name, extra):
            def changed(path, limit):
                raw = read_input(path, limit)
                return raw + extra if path.name == name else raw
            return changed

        with patch("plan.read_input", append("descriptor.json", b"\n")):
            with self.assertRaisesRegex(Rejected, "^case-bundle$"):
                self.measure()
        with patch("subjects.read_input", append("peer.py", b'FAULT = "none"\n')):
            with self.assertRaisesRegex(Rejected, "^peer-template$"):
                self.measure()

    def test_exact_plan_and_membership(self):
        for key, value in (("caseBundleSha256", "0"*64), ("mode", "promotion"), ("controls", [])):
            self.reject(index=self.index | {key: value})
        index = deepcopy(self.index)
        index["partitions"][0]["counts"]["test"] = True
        self.reject(index=index)
        for name, mapping in (("builds", self.builds), ("toolchains", self.tools), ("handlers", self.handlers)):
            missing = mapping.copy()
            first = missing.pop(next(iter(missing)))
            self.reject(**{name: missing})
            self.reject(**{name: mapping | {"extra": first}})

    def test_schema_mode_and_toolchain(self):
        for change in (dict(engine="blood"), dict(schema="peer-1"), dict(release=0), dict(release=True),
                       dict(promotion=True), dict(probe=None), dict(verifier=None), dict(handler=self.handlers["split"]),
                       dict(long_delay=True), dict(handler_variant="split"), dict(go="go1.25.1")):
            with self.subTest(fields=list(change)):
                self.reject_build(TEST, **change)
        self.reject_build(("blood", "release"), schema="blood.m1.2")
        self.reject_build(RELEASE, probe=self.builds[TEST].probe)
        self.reject_build(RELEASE, verifier=self.builds[TEST].verifier)
        for go in ("go1.26", "go1.26.1-dev", "go1.026.1"):
            builds = {k: Namespace(**(vars(v) | dict(go=go))) for k, v in self.builds.items()}
            self.reject(builds=builds, go=go)
        for bad in ("A"*64, "0"*63, self.tools["blood", "release"], sha(b"split"), sha(encode(self.index))):
            self.reject(toolchains=self.tools | {TEST: bad})

    def test_digest_roles_and_file_types(self):
        args = self.builds[TEST]
        self.reject_build(TEST, program=self.builds[RELEASE].program)
        self.reject_build(TEST, program=self.handlers["mapper-timeout"])
        self.reject_build(TEST, program=SUITE / "driver/peer.py")
        self.reject_build(TEST, reader=self.file("reader-copy", args.verifier.read_bytes()))
        self.reject_build(TEST, verifier=args.probe)
        self.reject_build(TEST, runtime_lock=args.program)
        self.reject_build(TEST, loader_lock=args.runtime_lock)
        for path in (self.handlers["failed"], self.file("extension", b"ordinary\0"), SUITE / "driver/witness.go"):
            self.reject(handlers=self.handlers | {"split": path})
        link = self.root / "link"
        link.symlink_to(args.program)
        large = self.root / "large"
        with large.open("wb") as output:
            output.truncate((256 << 20) + 1)
        for path in (link, large, self.root, Path("relative"), self.root / "missing", self.file("empty", b"")):
            self.reject_build(TEST, program=path)


if __name__ == "__main__":
    unittest.main()
