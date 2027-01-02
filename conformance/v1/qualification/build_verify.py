"""Verify a completed paired build against the coordinator's clean checkout."""

from argparse import Namespace
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from compare import (ENGINES, Rejected, distinct_roles, fields, matches, number, read_input,
                     regular_file, require, unique_object)
from plan import SUITE, encode, prepare, sha
from subjects import BUILDS, SCHEMAS


REPO = SUITE.parents[1]
FIXTURE = "fixture-steady-file"
PROGRAMS = ("test", "release", "reader", "verifier", "probe")
RECORDS = ("runtime.lock", "loader.lock", "toolchain.json")
STEPS = ("handlers", "rustTest", "rustRelease", "fixture", "blood")
BLOOD_LOCK = "experiments/blood-runtime/toolchain/lock.sh"

# Independently select the sources in resident/portable-locks.sh and
# engines/blood/portable/build.sh. Never open a name supplied by a manifest.
BLOOD_LOADER = ("engines/blood/codec/lib", "engines/blood/stage/lib",
                "engines/blood/roles/lib", "engines/blood/portable/operator")
SOURCES = {
    "rust/runtime.lock": ("sdk/rust/Cargo.toml", "sdk/rust/Cargo.lock", "sdk/rust/src",
                          "sdk/rust/resident/Cargo.toml", "sdk/rust/resident/src"),
    "rust/loader.lock": tuple("sdk/rust/resident/src/" + name for name in (
        "bin/wharfie-portable.rs", "portable.rs", "portable/stage.rs", "portable/descriptor.rs",
        "portable/codec.rs", "native/program.rs", "native/guard.rs", "native/guard/portable.rs")),
    "blood/loader.lock": BLOOD_LOADER,
    "blood/runtime.lock": (*BLOOD_LOADER, "engines/blood/guard/lib", "engines/blood/ledger/lib",
                           "engines/blood/transitions/lib", "engines/blood/portable/operator-ledger",
                           "engines/blood/portable/worker", "engines/blood/portable/release",
                           "engines/blood/portable/workspace.blood", BLOOD_LOCK),
}


def _source(name):
    return sha(read_input(REPO / name, 16 << 20))


def _manifest(roots):
    entries = {}

    def visit(path):
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            for child in path.iterdir():
                visit(child)
        else:
            name = path.relative_to(REPO).as_posix()
            require(stat.S_ISREG(mode) and matches(name, r"[a-zA-Z0-9_./-]+"), "build-source")
            entries[name] = _source(name)

    for name in roots:
        visit(REPO / name)
    # Git tree order compares a directory as its name followed by '/'.
    return "".join(f"{entries[name]}  {name}\n" for name in sorted(entries)).encode()


def _snapshot(root, variants):
    layout = {"": {*ENGINES, "handlers", FIXTURE, "timing.json"}, "handlers": variants,
              **{e: {*PROGRAMS, *RECORDS} for e in ENGINES}}
    stamps = {}

    def check(path, mode):
        info = path.lstat()
        require(info.st_uid == os.geteuid() and info.st_mode == mode, "build-member")
        if stat.S_ISREG(mode):
            require(info.st_nlink == 1 and 0 < info.st_size <= 256 << 20, "build-file")
        stamps[path] = (info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns)

    for folder, expected in layout.items():
        directory = root / folder
        check(directory, stat.S_IFDIR | 0o700)
        require({p.name for p in directory.iterdir()} == expected, "build-members")
        for name in expected:
            if not folder and name in layout:
                continue
            data = name == "timing.json" or name in RECORDS
            check(directory / name, stat.S_IFREG | (0o600 if data else 0o700))
    return stamps


def _image(path):
    marker = b"WHARFIE_TEST_CONTROL_FD"
    digest = hashlib.sha256()
    with regular_file(path) as stream:
        size = os.fstat(stream.fileno()).st_size
        require(0 < size <= (256 << 20) - (path.name == "ordinary"), "build-size")
        remaining, tail, control = size, b"", False
        while remaining:
            chunk = stream.read(min(remaining, 1 << 20))
            require(chunk, "build-short-read")
            if remaining == size:
                # ELF64 little-endian, ET_EXEC or PIE, EM_X86_64.
                require(len(chunk) >= 64 and chunk[:7] == b"\x7fELF\x02\x01\x01"
                        and chunk[16:20] in (b"\x02\0\x3e\0", b"\x03\0\x3e\0"), "build-target")
            if path.name in ("test", "release"):
                control |= marker in tail + chunk
                tail = chunk[1-len(marker):]
            digest.update(chunk)
            remaining -= len(chunk)
        require(not stream.read(1) and control == (path.name == "test"), "build-control")
    return digest.hexdigest()


def _record(raw):
    doc = json.loads(raw.decode("utf8"), object_pairs_hook=unique_object,
                     parse_int=number, parse_float=number, parse_constant=number)
    require(type(doc) is dict and type(doc.get("schemaVersion")) is int
            and doc["schemaVersion"] == 1 and encode(doc) == raw, "build-record")
    return doc


def _timing(root, candidate, platform):
    timing = _record(read_input(root / "timing.json", 64 << 10))
    return _check_timing(timing, candidate, platform)


def _check_timing(timing, candidate, platform):
    fields(timing, ("schemaVersion", "candidateSha", "platform", "go", "sha256", "coldNs", "warmNs"))
    require(matches(candidate, "[0-9a-f]{40}") and timing["candidateSha"] == candidate
            and timing["platform"] == platform == "linux-glibc-x64"
            and matches(timing["go"], r"go1\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"), "build-scope")
    for phase in ("coldNs", "warmNs"):
        values = timing[phase]
        fields(values, (*STEPS, "total"))
        require(all(type(n) is int and n > 0 for n in values.values())
                and values["total"] == sum(values[s] for s in STEPS), "build-time")
    return timing


def _digests(values):
    require(all(matches(d, "[0-9a-f]{64}") for d in values)
            and len(set(values)) == len(values), "build-digests")


def _rust(doc):
    for name, release in (("rustc", r"1\.100\.1"), ("cargo", r"1\.100\.[01]")):
        lines = doc[name]
        require(type(lines) is list and 3 <= len(lines) <= 32
                and all(matches(s, "[ -~]{1,512}") for s in lines), "rust-version")
        parts = lines[0].split()
        require(len(parts) >= 2 and parts[0] == name and matches(parts[1], release)
                and [s for s in lines if s.startswith("release:")] == ["release: " + parts[1]]
                and [s for s in lines if s.startswith("host:")] == ["host: x86_64-unknown-linux-gnu"],
                "rust-toolchain")
    require(doc["cargoLockSha256"] == _source("sdk/rust/Cargo.lock"), "rust-lock")


def _blood(doc):
    lock = read_input(REPO / BLOOD_LOCK, 16 << 10)

    def pinned(key):
        values = re.findall(rf"^{key}=([a-f0-9]{{64}})$", lock.decode("ascii"), re.M)
        require(len(values) == 1, "blood-pin")
        return values[0]

    pins = doc["verifiedSha256"]
    require(type(pins) is dict, "blood-receipt")
    drivers = {"blood", "sysroot.k2", "std-store", "clang", "ld.lld", "lock.sh"}
    libs = pins.keys() - drivers
    require(drivers <= pins.keys() and len(libs) == 2
            and all(any(matches(lib, rf"{prefix}\.so\.18(\.[0-9]+)*") for lib in libs)
                    for prefix in ("libLLVM", "libclang-cpp")), "blood-libraries")
    _digests(pins.values())
    require(pins["blood"] == pinned("compiler_sha256") and pins["sysroot.k2"] == pinned("sysroot_sha256")
            and pins["lock.sh"] == sha(lock) and doc["archiveSha256"] == pinned("blood_sha256")
            and doc["sqliteZipSha3"] == pinned("sqlite_zip_sha3")
            and doc["sqliteCSha3"] == pinned("sqlite_c_sha3")
            and doc["assemblySha256"] == _source("engines/blood/portable/build.sh"), "blood-toolchain")
    versions = doc["versions"]
    fields(versions, ("blood", "clang", "linker"))
    for key, pattern in (("blood", r"0\.0\.30"), ("clang", r"clang version 18\.1\.3"),
                         ("linker", r"LLD 18\.1\.3")):
        require(matches(versions[key], "[ -~]{1,512}")
                and re.search(rf"(?<![0-9.]){pattern}(?![0-9.])", versions[key]), "blood-version")


def _tools(tools, timing):
    common = ("schemaVersion", "engine", "platform", "glibc", "go", "recipeSha256")
    go = ("goSha256", "compileSha256", "linkSha256")
    rust = ("rustcSha256", "cargoSha256", "sysrootLibSha256", "cargoLockSha256", "ccSha256", "ldSha256")
    fields(tools["rust"], (*common, *go, *rust, "rustc", "cargo"))
    fields(tools["blood"], (*common, *go, "versions", "verifiedSha256", "archiveSha256",
                            "sqliteZipSha3", "sqliteCSha3", "assemblySha256"))
    recipe = _source("conformance/v1/qualification/build.sh")
    for engine, doc in tools.items():
        require(doc["engine"] == engine and doc["platform"] == timing["platform"]
                and doc["glibc"] == "glibc 2.39" and doc["go"] == timing["go"]
                and doc["recipeSha256"] == recipe
                and all(doc[k] == tools["rust"][k] for k in go), "build-host")
    _digests([tools["rust"][k] for k in (*go, *rust)])
    _rust(tools["rust"])
    _blood(tools["blood"])
    # Both records intentionally share the Go tools. None of the installed
    # tools can double as a retained build output, even in a rehashed record.
    components = {tools["rust"][k] for k in (*go, *rust)}
    components.update(tools["blood"]["verifiedSha256"].values())
    distinct_roles(components, set(timing["sha256"].values()))
    return components


def check_records(index, candidate, timing, tools):
    """Check the successful builder's sealed records again in the aggregation job."""
    _check_timing(_record(encode(timing)), candidate, index["platform"])
    hashes = timing["sha256"]
    expected = {FIXTURE, *(f"handlers/{p['stagedVariant']}" for p in index["partitions"])}
    expected.update(f"{engine}/{file}" for engine in ENGINES for file in (*PROGRAMS, *RECORDS))
    fields(hashes, expected)
    _digests(hashes.values())
    fields(tools, ENGINES)
    for engine in ENGINES:
        raw = encode(tools[engine])
        _record(raw)
        require(sha(raw) == hashes[f"{engine}/toolchain.json"], "toolchain-digest")
    components = _tools(tools, timing)
    for name, sources in SOURCES.items():
        require(hashes[name] == sha(_manifest(sources)), "build-source-lock")
    return components


def verify(root: Path, candidate: str, mode: str) -> tuple[
        dict, dict[tuple[str, str], Namespace], dict[tuple[str, str], str], dict[str, Path]]:
    """Check the cold files before measurement. Caller owns checkout and build provenance."""
    try:
        require(isinstance(root, Path) and root.anchor == "/" and root.resolve(strict=True) == root
                and not root.is_relative_to(REPO), "build-root")
        index, _ = prepare(mode)
        handlers = {p["stagedVariant"]: root / "handlers" / p["stagedVariant"] for p in index["partitions"]}
        before = _snapshot(root, handlers.keys())
        timing = _timing(root, candidate, index["platform"])
        hashes = {FIXTURE: _image(root / FIXTURE)}
        hashes.update({f"handlers/{name}": _image(path) for name, path in handlers.items()})
        tools = {}
        for engine in ENGINES:
            for program in PROGRAMS:
                hashes[f"{engine}/{program}"] = _image(root / engine / program)
            name = f"{engine}/toolchain.json"
            raw = read_input(root / name, 64 << 10)
            tools[engine] = _record(raw)
            hashes[name] = sha(raw)
        for name, sources in SOURCES.items():
            raw = read_input(root / name, 1 << 20)
            require(raw == _manifest(sources), "build-source-lock")
            hashes[name] = sha(raw)
        require(len(hashes) == 43 and timing["sha256"] == hashes, "build-hashes")
        _digests(hashes.values())
        _tools(tools, timing)
        require(_snapshot(root, handlers.keys()) == before, "build-changed")

        builds, toolchains = {}, {}
        for engine, kind in BUILDS:
            directory = root / engine
            release = kind == "release"
            builds[engine, kind] = Namespace(
                engine=engine, schema=SCHEMAS[engine], release=release, promotion=mode == "promotion",
                go=timing["go"], handler=handlers["ordinary"], handler_variant="ordinary", long_delay=False,
                program=directory / kind, reader=directory / "reader",
                verifier=None if release else directory / "verifier", probe=None if release else directory / "probe",
                runtime_lock=directory / "runtime.lock", loader_lock=directory / "loader.lock")
            toolchains[engine, kind] = hashes[f"{engine}/toolchain.json"]
        return timing, builds, toolchains, handlers
    except (OSError, ValueError, RuntimeError, TypeError, AttributeError, KeyError, IndexError, OverflowError):
        raise Rejected("build-input") from None
