"""Synthetic paired builds. Never execute a subject or invoke a compiler."""

from argparse import Namespace
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "driver")]
from build_evidence import durations
from build_verify import verify
from compare import Rejected
from plan import encode, prepare, sha
import ready
import subjects


REPO = HERE.parents[2]
CANDIDATE = "abcdef01" * 5
GO = "go1.26.1"
LOCK = "experiments/blood-runtime/toolchain/lock.sh"
CONTROL = b"WHARFIE_TEST_CONTROL_FD"


def image(name):
    header = b"\x7fELF\x02\x01\x01".ljust(16, b"\0")
    kind = b"\x03" if name.startswith("blood/") else b"\x02"
    raw = (header + kind + b"\0\x3e\0").ljust(64, b"\0") + name.encode()
    return raw + CONTROL if name.endswith("/test") else raw


def digest(name):
    return sha((REPO / name).read_bytes())


def manifest(base, *members):
    names = []
    for item in members:
        path = REPO / base / item
        files = [path] if path.is_file() else path.rglob("*")
        names.extend(p.relative_to(REPO).as_posix() for p in files if p.is_file())
    return b"".join(f"{digest(n)}  {n}\n".encode() for n in sorted(names))


def locks():
    rust = "sdk/rust"
    return {
        "rust/runtime.lock": manifest(rust, "Cargo.lock", "Cargo.toml", "resident/Cargo.toml", "src", "resident/src"),
        "rust/loader.lock": manifest(rust + "/resident/src", "bin/wharfie-portable.rs", "native/guard.rs",
                                     "native/guard/portable.rs", "native/program.rs", "portable.rs",
                                     "portable/codec.rs", "portable/descriptor.rs", "portable/stage.rs"),
        "blood/runtime.lock": manifest("engines/blood", "codec/lib", "stage/lib", "guard/lib", "roles/lib",
                                       "transitions/lib", "ledger/lib", "portable/operator", "portable/worker",
                                       "portable/operator-ledger", "portable/release", "portable/workspace.blood")
                              + manifest("", LOCK),
        "blood/loader.lock": manifest("engines/blood", "codec/lib", "roles/lib", "stage/lib", "portable/operator"),
    }


def tools():
    common = dict(schemaVersion=1, platform="linux-glibc-x64", glibc="glibc 2.39", go=GO,
                  goSha256=sha(b"go"), compileSha256=sha(b"compile"), linkSha256=sha(b"link"),
                  recipeSha256=digest("conformance/v1/qualification/build.sh"))
    host = "host: x86_64-unknown-linux-gnu"
    rust = dict(common, engine="rust", rustc=["rustc 1.100.1", "release: 1.100.1", host],
                cargo=["cargo 1.100.0", "release: 1.100.0", host],
                cargoLockSha256=digest("sdk/rust/Cargo.lock"), sysrootLibSha256=sha(b"lib"),
                rustcSha256=sha(b"rustc"), cargoSha256=sha(b"cargo"), ccSha256=sha(b"cc"), ldSha256=sha(b"ld"))
    lock = dict(s.split("=", 1) for s in (REPO / LOCK).read_text().splitlines() if "=" in s)
    pins = {n: sha(n.encode()) for n in ("std-store", "clang", "ld.lld", "libLLVM.so.18.1", "libclang-cpp.so.18.1")}
    pins.update({"blood": lock["compiler_sha256"], "sysroot.k2": lock["sysroot_sha256"], "lock.sh": digest(LOCK)})
    blood = dict(common, engine="blood", verifiedSha256=pins, assemblySha256=digest("engines/blood/portable/build.sh"),
                 archiveSha256=lock["blood_sha256"], sqliteZipSha3=lock["sqlite_zip_sha3"],
                 sqliteCSha3=lock["sqlite_c_sha3"], versions=dict(
                     blood="blood 0.0.30", clang="Ubuntu clang version 18.1.3 (1ubuntu1)", linker="Ubuntu LLD 18.1.3"))
    return {"rust/toolchain.json": encode(rust), "blood/toolchain.json": encode(blood)}


class Builds(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        index, _ = prepare("pr")
        cls.variants = {p["stagedVariant"] for p in index["partitions"]}
        programs = ["fixture-steady-file", *(f"handlers/{v}" for v in cls.variants)]
        for engine in ("rust", "blood"):
            programs.extend(f"{engine}/{role}" for role in ("test", "release", "reader", "verifier", "probe"))
        cls.files = {name: image(name) for name in programs} | locks() | tools()
        cls.timing = dict(schemaVersion=1, candidateSha=CANDIDATE, platform="linux-glibc-x64", go=GO,
                          sha256={name: sha(raw) for name, raw in cls.files.items()},
                          coldNs=dict(handlers=1, rustTest=2, rustRelease=3, fixture=4, blood=5, total=15),
                          warmNs=dict(handlers=6, rustTest=7, rustRelease=8, fixture=9, blood=10, total=40))

    def setUp(self):
        self.base = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.root = self.base / "paired"
        for directory in ("", "handlers", "rust", "blood"):
            (self.root / directory).mkdir(0o700)
        for name, raw in self.files.items():
            path = self.root / name
            path.write_bytes(raw)
            path.chmod(0o700 if raw.startswith(b"\x7fELF") else 0o600)
        self.record = self.root / "timing.json"
        self.record.write_bytes(encode(self.timing))
        self.record.chmod(0o600)

    def reject(self, **changes):
        args = dict(root=self.root, candidate=CANDIDATE, mode="pr") | changes
        with self.assertRaises(Rejected) as caught:
            verify(**args)
        self.assertRegex(str(caught.exception), "^[a-z-]+$")
        self.assertNotIn("sensitive", str(caught.exception))

    def tamper(self, name, raw, *, rebind=True):
        path = self.root / name
        path.write_bytes(raw)
        if rebind:
            self.record.write_bytes(encode(self.timing | {"sha256": self.timing["sha256"] | {name: sha(raw)}}))
        try:
            self.reject()
        finally:
            path.write_bytes(self.files[name])
            self.record.write_bytes(encode(self.timing))

    def test_all_subjects_and_ready_stages(self):
        for mode in ("pr", "promotion"):
            with self.subTest(mode=mode):
                timing, builds, toolchains, handlers = verify(self.root, CANDIDATE, mode)
                self.assertEqual(timing, self.timing)
                self.assertEqual(handlers, {v: self.root / "handlers" / v for v in self.variants})
                self.assertEqual(len(handlers), 26)
                self.assertEqual(set(builds), set(subjects.BUILDS))
                self.assertEqual(set(toolchains), set(builds))
                index, _ = prepare(mode)
                measured = subjects.measure(index, builds, toolchains, handlers, timing["go"])
                self.assertEqual(len(measured.stages), 27 if mode == "promotion" else 26)
                for key, args in builds.items():
                    engine, kind = key
                    d = self.root / engine
                    self.assertIsInstance(args, Namespace)
                    self.assertIs(args.promotion, mode == "promotion")
                    self.assertEqual(args.handler, handlers["ordinary"])
                    self.assertEqual(args.program, d / kind)
                    self.assertEqual(args.reader, d / "reader")
                    self.assertEqual(args.probe, d / "probe" if kind == "test" else None)
                    self.assertEqual(args.verifier, d / "verifier" if kind == "test" else None)
                    self.assertEqual(args.runtime_lock, d / "runtime.lock")
                    self.assertEqual(args.loader_lock, d / "loader.lock")
                    self.assertEqual(toolchains[key], sha(self.files[f"{engine}/toolchain.json"]))
                    stage = ready._stage(args)
                    expected = measured.engine[key]["ordinary-2000.json"]
                    self.assertEqual(stage.descriptor_hash, expected["descriptorSha256"])
                    self.assertEqual(stage.locks, expected["payloads"])
                    self.assertFalse(hasattr(args, "locks"))

    def test_timing_and_scope(self):
        self.reject(candidate="a" * 40)
        self.reject(candidate="sensitive")
        self.reject(mode="sensitive")
        ordinary = self.timing["coldNs"]
        for change in (dict(schemaVersion=True), dict(platform="elsewhere"), dict(extra="sensitive"),
                       dict(go="go1.26.0"), dict(go="go1.026.1"), dict(sha256={}),
                       dict(sha256=self.timing["sha256"] | {"../sensitive": "a"*64}),
                       dict(coldNs=ordinary | {"handlers": True}), dict(coldNs=ordinary | {"total": 16}),
                       dict(warmNs=ordinary | {"fixture": 0, "total": 11}), dict(warmNs={"total": 1}),
                       dict(warmNs=ordinary | {"other": 1}), dict(warmNs=ordinary | {"blood": 2**53})):
            with self.subTest(fields=list(change)):
                self.record.write_bytes(encode(self.timing | change))
                self.reject()

    def test_record_framing_and_nested_keys(self):
        raw = encode(self.timing)
        for other in (raw[:-1], b" " + raw, raw + raw, b"\xffsensitive", b"[]" * (64 << 10),
                      raw.replace(b'"handlers":1,', b'"handlers":1,"handlers":1,'),
                      raw.replace(b'"handlers":1,', b'"handlers":1e0,')):
            self.record.write_bytes(other)
            self.reject()
        self.record.write_bytes(raw)
        name = "blood/toolchain.json"
        self.tamper(name, self.files[name].replace(b'"versions":{', b'"versions":{"blood":"sensitive",'))
        self.tamper(name, b'{"sensitive":')
        self.tamper("rust/toolchain.json", self.files["rust/toolchain.json"] + b"\n")

    def test_rehashed_source_lock_cannot_change_selection_or_order(self):
        for name in locks():
            rows = self.files[name].splitlines(keepends=True)
            with self.subTest(name=name):
                self.tamper(name, b"".join(rows[1:]))
                self.tamper(name, b"".join(reversed(rows)))
                self.tamper(name, b"0" * 64 + b"  ../../sensitive\n")
        name = "blood/runtime.lock"
        extra = manifest("engines/blood/portable", "probe-ledger", "probe", "observe")
        self.tamper(name, self.files[name] + extra)
        self.tamper("rust/loader.lock", self.files["rust/runtime.lock"])

    def test_rehashed_toolchain_provenance(self):
        bad = sha(b"sensitive")
        for engine in ("rust", "blood"):
            name = f"{engine}/toolchain.json"
            doc = json.loads(self.files[name])
            for key, value in (("schemaVersion", True), ("engine", "other"), ("extra", "sensitive"),
                               ("platform", None), ("glibc", "glibc 2.40"), ("go", "go1.26.0"),
                               ("goSha256", bad), ("compileSha256", bad), ("recipeSha256", bad)):
                with self.subTest(engine=engine, field=key):
                    self.tamper(name, encode(doc | {key: value}))
        name = "rust/toolchain.json"
        rust = json.loads(self.files[name])
        for change in (dict(rustc=rust["rustc"] + ["host: aarch64-unknown-linux-gnu"]),
                       dict(cargo=["cargo 1.100.1"]), dict(rustc=[{}]), dict(cargoLockSha256=bad),
                       dict(rustcSha256=self.timing["sha256"]["rust/test"]),
                       dict(cargoSha256=rust["rustcSha256"]), dict(sysrootLibSha256="X"*64)):
            self.tamper(name, encode(rust | change))
        name = "blood/toolchain.json"
        blood = json.loads(self.files[name])
        pins = blood["verifiedSha256"] | {"clang": self.timing["sha256"]["blood/release"]}
        self.tamper(name, encode(blood | {"verifiedSha256": pins}))
        for key in ("archiveSha256", "assemblySha256", "sqliteCSha3", "sqliteZipSha3"):
            self.tamper(name, encode(blood | {key: bad}))
        for key in ("blood", "sysroot.k2", "lock.sh", "unexpected"):
            pins = blood["verifiedSha256"] | {key: bad}
            self.tamper(name, encode(blood | {"verifiedSha256": pins}))
        pins = {k: v for k, v in blood["verifiedSha256"].items() if not k.startswith("libLLVM")}
        self.tamper(name, encode(blood | {"verifiedSha256": pins}))
        for key in blood["versions"]:
            self.tamper(name, encode(blood | {"versions": blood["versions"] | {key: "sensitive"}}))

    def test_retained_images_and_aliases(self):
        for name in ("fixture-steady-file", "handlers/ordinary", "handlers/split", "rust/reader",
                     "blood/probe", "rust/verifier", "blood/release", "rust/test"):
            self.tamper(name, self.files[name] + b"\0", rebind=False)
        self.tamper("rust/probe", self.files["blood/probe"])
        self.tamper("handlers/split", self.files["handlers/ordinary"])
        self.tamper("blood/test", image("no-control"))
        self.tamper("rust/release", self.files["rust/release"] + CONTROL)
        self.tamper("fixture-steady-file", b"sensitive")
        self.tamper("rust/reader", b"")
        self.reject(root=Path("relative"))
        link = self.base / "sensitive"
        link.symlink_to(self.root)
        self.reject(root=link)
        link.unlink()
        reader = self.root / "rust/reader"
        reader.rename(link)
        reader.symlink_to(link)
        self.reject()
        reader.unlink()
        os.link(link, reader)
        self.reject()
        reader.unlink()
        os.mkfifo(reader, 0o700)
        self.reject()

    def test_closed_private_tree(self):
        extra = self.root / ".work"
        extra.mkdir()
        self.reject()
        extra.rmdir()
        reader = self.root / "blood/reader"
        reader.chmod(0o600)
        self.reject()
        reader.chmod(0o700)
        with reader.open("wb") as output:
            output.truncate((256 << 20) + 1)
        self.reject()
        reader.unlink()
        self.reject()
        reader.write_bytes(self.files["blood/reader"])
        reader.chmod(0o700)
        handlers = self.root / "handlers"
        handlers.rename(self.base / "saved")
        handlers.symlink_to(self.base / "saved")
        self.reject()

    def test_member_replaced_during_measurement(self):
        def replace(*_):
            original = self.root / "rust/reader"
            original.rename(self.base / "old")
            original.write_bytes(self.files["rust/reader"])
            original.chmod(0o700)

        with patch("build_verify._tools", side_effect=replace):
            self.reject()

    def test_timer_input_order_and_completeness(self):
        rows = [f"{phase} {name}" for phase in ("cold", "warm")
                for name in ("handlers", "rustTest", "rustRelease", "fixture", "blood")]
        lines = [f"{step} {i}\n" for i, step in enumerate(rows, 1)]
        path = self.base / "times"
        path.write_text("".join(lines))
        self.assertEqual(durations(path), {k: self.timing[k] for k in ("coldNs", "warmNs")})
        for changed in (lines[:-1], lines + lines[:1], lines[1:] + lines[:1], ["cold handlers 0\n", *lines[1:]]):
            path.write_text("".join(changed))
            with self.assertRaises(Rejected):
                durations(path)


if __name__ == "__main__":
    unittest.main()
