"""Hosted black-box test of `check` with freshly built, distinct native peers."""

import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
LOADERS = {"compiler": "/lib64/ld-linux-x86-64.so.2",
           "handler": "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"}


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def change_loader(role, source, target):
    # Locate the actual segment independently of the kit. A static binary
    # containing the right string is not a positive control for PT_INTERP.
    headers = subprocess.check_output(["readelf", "-lW", source], text=True)
    segment, = [line.split() for line in headers.splitlines() if line.lstrip().startswith("INTERP ")]
    start, size = int(segment[1], 16), int(segment[4], 16)
    data = source.read_bytes()
    if data[start:start + size] != LOADERS[role].encode() + b"\0":
        sys.exit("unexpected fixture interpreter: " + role)
    # Only change PT_INTERP. Even a broken guard could never resolve a
    # loader beneath /dev/null. Require refusal before publishing the stage.
    bad = b"/dev/null/".ljust(size - 1, b"x") + b"\0"
    target.write_bytes(data[:start] + bad + data[start + size:])
    target.chmod(0o500)


def main(compiler, handler, results, static_compiler, static_handler):
    suite = (HERE / "suite.sha256").read_text().strip()
    pins = {"suite-sha256": suite, "compiler": compiler, "compiler-sha256": digest(compiler),
            "handler": handler, "handler-sha256": digest(handler)}
    passed = [line for line in results.read_text().splitlines() if line.startswith("pass ")]
    declarations = passed[:passed.index("pass cli")]

    def check(label, reason=None, **changes):
        args = [sys.executable, "-ISB", HERE / "kit.py", "check", "--sdk", "go"]
        inputs = pins | changes
        roles = [name + " " + inputs[name + "-sha256"] for name in LOADERS]
        for key, value in inputs.items():
            args.extend(["--" + key, value])
        run = subprocess.run(args, capture_output=True, text=True, timeout=90)
        lines = run.stdout.splitlines()
        staged = [line for line in lines if line.startswith(("compiler ", "handler "))]
        cases = [line for line in lines if line.startswith("pass ")]
        if reason is None:
            print(run.stdout, end="")
            if (run.returncode or run.stderr or not declarations or not lines
                    or lines[-1] != f"ok {len(passed)} cases; 0 mutants"
                    or staged != roles or cases != passed):
                sys.exit("external check failed: " + run.stderr)
            return
        # On handler refusal all declarations must have passed. No refused
        # role can have reached Program.run, even for the first invocation.
        expected = (roles[:1], declarations) if label.startswith("handler-") else ([], [])
        if (run.returncode != 1 or run.stderr != f"FAIL {reason}\n"
                or (staged, cases) != expected):
            sys.exit("unexpected external refusal: " + label)
        print("reject-external", label, reason)

    check("positive")
    static = {"compiler": static_compiler, "handler": static_handler}
    for role, path in static.items():
        headers = subprocess.check_output(["readelf", "-lW", path], text=True)
        if any(line.lstrip().startswith("INTERP ") for line in headers.splitlines()):
            sys.exit("unexpected interpreter for static " + role)
    check("static", **static, **{name + "-sha256": digest(path) for name, path in static.items()})
    for name, path in static.items():
        print("accept-static", name, digest(path))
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
            changed = Path(temp) / name
            change_loader(name, pins[name], changed)
            lock = digest(changed)
            if lock in (pins["compiler-sha256"], pins["handler-sha256"]):
                sys.exit("unchanged loader fixture")
            print("accept-loader", name, LOADERS[name], pins[name + "-sha256"])
            print("changed-loader-lock", name, lock)
            check(name + "-loader", "program-loader", **{name: changed, name + "-sha256": lock})


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:]))
