"""Measure the paired build inputs and outputs without invoking any subject."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from compare import Rejected, matches, number, require
from plan import encode, prepare, sha


def output(*argv):
    return subprocess.check_output(argv, text=True).strip()


def digest(path, algorithm="sha256"):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def host_tools():
    go = output("go", "env", "GOVERSION")
    require(matches(go, r"go1\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"), "go-version")
    tools = Path(output("go", "env", "GOTOOLDIR"))
    return dict(schemaVersion=1, platform="linux-glibc-x64", glibc=os.confstr("CS_GNU_LIBC_VERSION"),
                go=go, goSha256=digest(shutil.which("go")), compileSha256=digest(tools / "compile"),
                linkSha256=digest(tools / "link"), recipeSha256=digest(Path(__file__).with_name("build.sh")))


def rust_tools(host):
    version = output("rustc", "-Vv").splitlines()
    require("release: 1.100.1" in version and "host: x86_64-unknown-linux-gnu" in version, "rust-toolchain")
    # Hash the selected tools behind the rustup proxies, including the driver,
    # LLVM, target libraries and bundled linker under the sysroot.
    lib = Path(output("rustc", "--print", "sysroot")) / "lib"
    libraries = {str(p.relative_to(lib)): digest(p) for p in lib.rglob("*") if p.is_file()}
    require(libraries, "rust-libraries")
    return encode(dict(host, engine="rust", rustc=version, cargo=output("cargo", "-Vv").splitlines(),
                       rustcSha256=digest(output("rustup", "which", "rustc")),
                       cargoSha256=digest(output("rustup", "which", "cargo")),
                       sysrootLibSha256=sha(encode(libraries)), cargoLockSha256=digest("sdk/rust/Cargo.lock"),
                       ccSha256=digest(shutil.which("cc")), ldSha256=digest(shutil.which("ld"))))


def blood_tools(host, blood):
    receipt = (blood / "verified").read_text().splitlines()
    pins = {Path(name).name: value for value, name in (line.split("  ", 1) for line in receipt)}
    require(len(pins) == len(receipt) and {"blood", "sysroot.k2", "std-store", "clang", "ld.lld",
                                         "lock.sh"} <= pins.keys(), "blood-toolchain")
    versions = {tool: (blood / f"{tool}.version").read_text().splitlines()[0]
                for tool in ("blood", "clang", "linker")}
    return encode(dict(host, engine="blood", versions=versions, verifiedSha256=pins,
                       archiveSha256=digest(blood / "blood.tar.gz"),
                       sqliteZipSha3=digest(blood / "sqlite.zip", "sha3_256"),
                       sqliteCSha3=digest(blood / "storage/sqlite3.c", "sha3_256"),
                       assemblySha256=digest("engines/blood/portable/build.sh")))


def durations(path):
    lines = iter(path.read_text().splitlines())
    both = {}
    for phase in ("cold", "warm"):
        times = {}
        for step in ("handlers", "rustTest", "rustRelease", "fixture", "blood"):
            row = next(lines, "").split()
            require(len(row) == 3 and row[:2] == [phase, step], "build-steps")
            times[step] = number(row[2])
            require(times[step] > 0, "build-time")
        times["total"] = sum(times.values())
        both[phase + "Ns"] = times
    require(next(lines, None) is None, "build-steps")
    return both


def main(root, action):
    index, _ = prepare("pr")
    names = [part["stagedVariant"] for part in index["partitions"]]
    host = host_tools()
    rust = rust_tools(host)
    record = root / "rust/toolchain.json"
    if action == "prepare":
        record.write_bytes(rust)
        print(*names, sep="\n")
        return
    require(action == "finish" and record.read_bytes() == rust, "changed-tools")
    work = root / ".work"
    (root / "blood/toolchain.json").write_bytes(blood_tools(host, work / "blood"))
    settings = {"\tbuild\t" + s for s in ("CGO_ENABLED=0", "GOARCH=amd64", "GOOS=linux")}
    for name in names:
        info = output("go", "version", "-m", root / "handlers" / name).splitlines()
        require(info[0].split()[-1] == host["go"] and settings <= set(info), "go-handler")
    files = [root / "fixture-steady-file", *(root / "handlers").iterdir(),
             *(root / "rust").iterdir(), *(root / "blood").iterdir()]
    hashes = {str(p.relative_to(root)): digest(p) for p in files}
    require(len(hashes) == len(set(hashes.values())) == 43, "build-files")
    timing = dict(schemaVersion=1, candidateSha=os.environ["CANDIDATE_SHA"], platform=index["platform"],
                  go=host["go"], sha256=hashes, **durations(work / "times"))
    (root / "timing.json").write_bytes(encode(timing))
    print("Build nanoseconds:", timing["coldNs"], timing["warmNs"])


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1]), sys.argv[2])
    except Rejected as error:
        sys.exit(f"build evidence: {error}")
    except (OSError, ValueError, TypeError, KeyError, IndexError, subprocess.SubprocessError):
        sys.exit("build evidence: input-error")
