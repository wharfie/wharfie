"""Hosted black-box test of `check` with freshly built, distinct native peers."""

import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def main(compiler, handler, results):
    suite = (HERE / "suite.sha256").read_text().strip()
    pins = {"suite-sha256": suite, "compiler": compiler, "compiler-sha256": digest(compiler),
            "handler": handler, "handler-sha256": digest(handler)}

    def check(label, reason=None, **changes):
        args = [sys.executable, "-ISB", HERE / "kit.py", "check", "--sdk", "go"]
        for key, value in (pins | changes).items():
            args.extend(["--" + key, value])
        run = subprocess.run(args, capture_output=True, text=True, timeout=90)
        lines = run.stdout.splitlines()
        if reason is None:
            print(run.stdout, end="")
            passed = [line for line in results.read_text().splitlines() if line.startswith("pass ")]
            if (run.returncode or run.stderr or not passed or not lines
                    or lines[-1] != f"ok {len(passed)} cases; 0 mutants"
                    or [line for line in lines if line.startswith("pass ")] != passed):
                sys.exit("external check failed: " + run.stderr)
            return
        staged = [line.split()[0] for line in lines if line.startswith(("compiler ", "handler "))]
        expected = ["compiler"] if label in ("handler-pin", "handler-script") else []
        if run.returncode != 1 or run.stderr != f"FAIL {reason}\n" or staged != expected:
            sys.exit("unexpected external refusal: " + label)
        print("reject-external", label, reason)

    check("positive")
    for name in ("suite", "compiler", "handler"):
        check(name + "-pin", "suite-lock" if name == "suite" else "program-lock",
              **{name + "-sha256": "0" * 64})
    check("same-path", "distinct-programs", handler=compiler)
    with tempfile.TemporaryDirectory() as temp:
        copy = Path(temp) / "copy"
        shutil.copyfile(compiler, copy)
        copy.chmod(0o500)
        check("same-bytes", "distinct-programs", handler=copy, **{"handler-sha256": digest(copy)})
        script = Path(temp) / "script"
        shutil.copyfile(HERE / "peer.py", script)
        script.chmod(0o500)
        for name in ("compiler", "handler"):
            check(name + "-script", "native-program", **{name: script, name + "-sha256": digest(script)})


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:]))
