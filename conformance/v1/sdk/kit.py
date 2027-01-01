"""Linux glibc x64, Python standard library only. See README.md for the ABI."""

import argparse
from hashlib import sha256
import os
from pathlib import Path
import platform
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from examples import HERE, declarations
from probes import bounds, probes
from process import stage, supervise
from wire import Violation, decode, require


M1_DIGEST = "6a0805deaf1f0540e936b463c61d83d472dbe21f16ff9bd0b71c2629cd154846"

# One real bad program per control. The unmodified program must first pass
# that very case. No unexpected failure, missing process or timeout counts.
MUTANTS = {
    "capability": ("local", "capabilities"),
    "plan": ("m1", "declaration"),
    "drop-workloads": ("workload-activity", "unsupported-declaration"),
    "early-init": ("mapper", "early-init"),
    "no-init": ("echo", "initializer"),
    "argv": ("cli", "cli-stdio"),
    "cli-exit": ("cli", "cli-exit"),
    "mapper-write": ("mapper", "preflight-write"),
    "stat": ("mapper", "mapper-exit"),
    "double-map": ("mapper", "mapper-count"),
    "double-entry": ("echo", "entry-count"),
    "empty-log": ("linear", "signal-log"),
    "lossy": ("failure", "failure"),
    "foreign": ("echo", "attempt"),
    "gap": ("echo", "sequence"),
    "effect": ("echo", "frame-type"),
    "extra": ("echo", "result-shape"),
    "leak": ("echo", "fence-leak"),
    "missing": ("split-file", "missing-terminal"),
    "rewrite": ("cancel-file", "file-rewritten"),
    "noise": ("split-pipe", "frame-length"),
    "short-body": ("large-pipe", "short-body"),
    "two-terminals": ("echo", "after-terminal"),
    "trailing": ("echo", "short-header"),
    "nonzero": ("echo", "activity-exit"),
    "orphan": ("echo", "group-exit"),
    "precision": ("echo", "number-precision"),
    "duplicate-key": ("echo", "duplicate-key"),
    "duplicates": ("invalid-duplicate", "entry-on-invalid"),
    "utf8": ("invalid-utf8", "entry-on-invalid"),
    "round": ("invalid-rounded", "entry-on-invalid"),
    "order": ("order", "canonical-value"),
    "output-over": ("output-1048576", "frame-length"),
    "log-over": ("logs-8388608", "log-bytes"),
    "too-many-logs": ("count-256", "log-count"),
    "too-many-frames": ("count-256", "stdout-count"),
    "pad-over": ("padding", "stdout-bytes"),
    "early-deadline": ("deadline", "early-deadline"),
    "crossed": ("cancel-split", "cancel-outcome"),
    "repeat-write": ("write-normal", "write-count"),
}


def digest(files):
    hashed = sha256()
    for file in sorted(files, key=lambda p: p.relative_to(HERE.parent).as_posix().encode()):
        name = file.relative_to(HERE.parent).as_posix().encode()
        require(file.is_file() and not file.is_symlink(), "missing-member")
        blob = file.read_bytes()
        hashed.update(name + b"\0" + str(len(blob)).encode() + b"\0" + blob)
    return hashed.hexdigest()


def suite():
    base = HERE.parent
    registry = decode((base / "profiles.json").read_bytes())
    inherited = [base / f for f in registry["suiteFiles"]]
    inherited += [p for p in (base / "vectors").rglob("*") if p.is_file()]
    require(digest(inherited) == M1_DIGEST, "m1-lock")
    kit = [p for p in HERE.iterdir() if p.suffix in (".raw", ".py", ".json", ".md")]
    return digest(inherited + kit)


def peer(root, fault):
    # Only self-test ever stages these bytes. The same role dispatch, stderr,
    # fd and environment rules apply to a real executable and every mutant.
    source = (HERE / "peer.py").read_bytes().split(b"\n", 1)[1]
    require(source.count(b'FAULT = ""') == 1, "mutation-site")
    source = source.replace(b'FAULT = ""', f'FAULT = "{fault}"'.encode())
    source = f"#!{sys.executable} -ISB\n".encode() + source
    path = root / ("input-" + fault)
    path.write_bytes(source)
    path.chmod(0o500)
    return path, sha256(source).hexdigest()


def controls(root, passed):
    for fault in ("pad-minus", "pad-exact", *MUTANTS):
        case, expected = MUTANTS.get(fault, ("padding", None))
        require(case in passed, "unpaired-control")
        path, lock = peer(root, fault)
        candidate = stage(path, root / fault, lock)
        fn = dict(passed[case](candidate))[case]
        try:
            fn()
        except Violation as error:
            if expected is None or str(error) != expected:
                print("wrong-control", fault, case, "got", error)
                raise
            print("reject", fault, case, expected)
        else:
            print("accept", fault, case)
            require(expected is None, "escaped-mutant")


def run(options):
    require(sys.platform == "linux" and platform.machine() == "x86_64"
            and os.confstr("CS_GNU_LIBC_VERSION").startswith("glibc "), "target")
    require(sys.version_info >= (3, 11), "python")
    pin = suite()
    print("sdk-kit-v1", pin, "m1", M1_DIGEST, flush=True)
    if options.command == "digest":
        return
    if options.suite_sha256 is not None:
        require(pin == options.suite_sha256, "suite-lock")
    print("linux-glibc-x64", os.confstr("CS_GNU_LIBC_VERSION"),
          platform.python_version(), options.command)
    os.umask(0o077)
    supervise()
    bounds()
    # Exercise non-inheritance even on a runner devoid of ambient settings.
    os.environ.update(AWS_SECRET_ACCESS_KEY="synthetic-private-setting",
                      WHARFIE_DATA_ROOT="synthetic-private-root", WHARFIE_TEST="not-for-app")
    passed = {}
    with tempfile.TemporaryDirectory() as directory, open(os.devnull, "rb") as extra:
        os.set_inheritable(extra.fileno(), True)
        root = Path(directory)
        testing = options.command == "self-test"
        if testing:
            compiler, compiler_lock = handler, handler_lock = peer(root, "")
        else:
            print("sdk", options.sdk)
            compiler, compiler_lock = options.compiler, options.compiler_sha256
            handler, handler_lock = options.handler, options.handler_sha256
        # Finish declaration comparison before opening or binding a handler.
        for role, inventory, source, lock in (
            ("compiler", declarations, compiler, compiler_lock),
            ("handler", probes, handler, handler_lock),
        ):
            program = stage(source, root / role, lock)
            print(role, program.digest)
            for name, case in inventory(program):
                require(name not in passed, "duplicate-case")
                try:
                    case()
                except Exception:
                    print("case-failed", name)
                    raise
                passed[name] = inventory
                print("pass", name)
        if testing:
            controls(root, passed)
    print("ok", len(passed), "cases;", len(MUTANTS) if testing else 0, "mutants")


def arguments():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("digest")
    tests = commands.add_parser("self-test", allow_abbrev=False)
    tests.add_argument("--suite-sha256")
    check = commands.add_parser("check", allow_abbrev=False)
    check.add_argument("--sdk", choices=("rust", "blood", "go", "js-ts", "python"), required=True)
    check.add_argument("--suite-sha256", required=True)
    for name in ("compiler", "handler"):
        check.add_argument("--" + name, type=Path, required=True)
        check.add_argument("--" + name + "-sha256", required=True)
    return parser.parse_args()


if __name__ == "__main__":
    try:
        run(arguments())
    except Violation as failure:
        sys.exit("FAIL " + str(failure))
    except Exception as failure:
        # No paths, peer bytes, exception text, secrets or traceback locals.
        trace = failure.__traceback__
        while trace.tb_next:
            trace = trace.tb_next
        sys.exit(f"ERROR {type(failure).__name__} {trace.tb_frame.f_code.co_name}:{trace.tb_lineno}")
