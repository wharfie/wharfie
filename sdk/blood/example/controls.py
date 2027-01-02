"""Show that the checks can fail: controls.py DIRECTORY, as build.sh filled it. Each control takes
one guard out of a copy of the sources, rebuilds it, and must fail exactly the checks it names."""

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(sys.argv[1]).resolve()
EXAMPLE = Path(__file__).resolve().parent
BUILD = EXAMPLE.parents[2] / "experiments/blood-runtime/toolchain/build.sh"
PROGRAMS = {
    "compiler": "example/compiler", "handler": "example/handler", "misuse": "example/misuse",
    "greeter": "guide/handler",
}
ACTIVITY, APP, JSON = (f"wharfie/{name}.blood" for name in ("activity", "app", "json"))
SHAPES = ("prefix", "short", "long", "alphabet")
# The checks in which the SDK drops a log after the expiry.
DROPPED = ["log-after-expiry", "cancel-after-expiry", "invalid-after-expiry", "dropped-log",
           "blocked-log-deadline"]
STOP = "if a.wait(0) is .Some(why) && why != .Cancelled { return }"
RECHECK = f"    a.room()\n    {STOP}\n"
COUNT = "        a.log_bytes += bytes.len() - PREFIX\n"
FAILED_READ = "a.stopped = .Some(.Broken)\n                a.eof = true"

# Name, file, text to take out, its replacement and the checks that must fail.
CONTROLS = [
    ("late-cancel", ACTIVITY, "a.stopped is .Some(.Broken) { return }",
     "a.stopped is .Some(.Broken) || a.stopped is .Some(.Expired) { return }",
     ["cancel-after-expiry", "dropped-log"]),
    ("host-fault", ACTIVITY, "a.stopped = .Some(if valid { .Cancelled } else { .Broken })",
     "if valid { a.stopped = .Some(.Cancelled) } else { a.misused = true }",
     ["invalid-after-expiry"]),
    ("own-fault", ACTIVITY, "a.misused = true", "a.stopped = .Some(.Broken)",
     ["fault-at-deadline"]),
    ("fault-then-cancel", ACTIVITY,
     "if a.misused && a.stopped is .Some(.Cancelled) { a.stopped = .Some(.Broken) }", "",
     ["fault-then-cancel"]),
    ("partial-cancel", ACTIVITY, "if !attempt.inbox.is_empty() { stop = .Some(.Broken) }", "",
     ["partial-cancel-at-result"]),
    ("read-everything", ACTIVITY, "if a.stopped is .Some(.Broken) { return a.stopped }",
     "if a.stopped is .Some(_) { return a.stopped }", ["cancel-then-extra", "fault-then-cancel"]),
    ("expired-log", ACTIVITY, STOP, "let _ = a.wait(0)", DROPPED),
    ("dropped-log-number", ACTIVITY, STOP,
     STOP.replace("return", "\n        a.sequence += 1\n        return\n   "), DROPPED),
    ("dropped-log-size", ACTIVITY, RECHECK + "    if built is .Some(bytes) {\n" + COUNT,
     "    if built is .Some(bytes) {\n" + COUNT + "    }\n" + RECHECK
     + "    if built is .Some(bytes) {\n", ["dropped-log"]),
    ("result-recheck", ACTIVITY, "attempt.room()", "",
     ["blocked-result-cancel", "blocked-result-deadline", "blocked-oversized-control",
      "blocked-failed-read"]),
    ("log-recheck", ACTIVITY, "a.room()\n    if a.wait(0)", "if a.wait(0)",
     ["blocked-log-deadline"]),
    ("started-frame", ACTIVITY, "if sent == bytes.len() { return }",
     "if sent == bytes.len() || !a.inbox.is_empty() { return }",
     ["started-result", "started-oversized-control"]),
    ("keep-reading", ACTIVITY, "if a.eof { -1 }",
     "if a.eof || a.inbox.len() > PREFIX + MAX_BODY { -1 }",
     ["blocked-oversized-control", "started-oversized-control"]),
    ("failed-read", ACTIVITY, FAILED_READ, "retry(code)",
     ["blocked-failed-read", "started-failed-read"]),
    ("failed-read-as-end", ACTIVITY, FAILED_READ, "a.eof = true", ["blocked-failed-read"]),
    ("arguments", ACTIVITY, "if std.os.args_bytes().len() > 0 { fail Invalid {} }", "",
     ["arguments"]),
    ("old-clock", ACTIVITY, "std.num.max(std.sys.Clock.wall().ns, 0)", "std.sys.Clock.wall().ns",
     ["clock-before-1970"]),
    ("shared-stdin", ACTIVITY, "let input = take(0) ?? fail Invalid {}", "let input: i32 = 0",
     ["stray"]),
    ("shared-stdout", ACTIVITY, "let output = take(1) ?? fail Invalid {}", "let output: i32 = 1",
     ["stray"]),
    ("inherited-pipes", ACTIVITY, "fcntl(fd, F_DUPFD_CLOEXEC, 3)", "fcntl(fd, F_DUPFD, 3)",
     ["stray"]),
    ("log-count", ACTIVITY, "a.sequence < MAX_LOGS && ", "", ["log-count"]),
    ("log-total", ACTIVITY, " && a.log_bytes <= MAX_LOG_BYTES", "", ["log-total"]),
    ("frame-size", ACTIVITY, "if body.len() > MAX_BODY { fail Invalid {} }", "",
     ["log-over", "result-over", "mapper-bytes-over"]),
    ("mapper-depth", ACTIVITY, "if !within(value, AUTHORED_DEPTH) { return 2 }", "",
     ["mapper-levels-over"]),
    ("id-shape", ACTIVITY, "let id = string(message, key)?\n",
     "let id = string(message, key)?\n    if true { return id }\n",
     [f"{key}-{shape}" for key in ("revisionId", "runId", "invocationId", "attemptId")
      for shape in SHAPES]),
    ("run-id", ACTIVITY, 'typed_id(message, "runId", "wfr_")',
     'typed_id(message, "invocationId", "wfi_")',
     [*(f"runId-{shape}" for shape in SHAPES), "guide"]),
    ("descriptor-size", APP, "if canonical(descriptor)?.len() > MAX_BODY { fail Invalid {} }", "",
     ["m1-over"]),
    ("integer-spelling", APP,
     "std.num.parse_u64(canonical(field(value, key)?)?)", "field(value, key)?.as_u64()",
     ["mapper-integer-spelling"]),
    ("number-spaces", JSON, "if std.text.trim(n.text) != n.text { fail Invalid {} }", "",
     ["mapper-space-before", "mapper-space-after"]),
    ("integer-size", JSON, "if n > SAFE_INTEGER.to_f64() { fail Invalid {} }", "",
     ["mapper-integer-over"]),
    ("probe-size", "compiler/main.blood",
     "if output.len() > wharfie.MAX_BODY { fail wharfie.Invalid {} }", "", ["local-over"]),
    ("probe-input", "compiler/main.blood", "read_all_bytes(wharfie.MAX_BODY) ?? return 64",
     "read_all_bytes(wharfie.MAX_BODY)?", ["input-over", "input-far-over"]),
]


def control(name, file, old, new, wanted):
    """Return whether exactly the wanted checks fail."""
    copy = ROOT / "controls" / name
    for workspace in ("example", "guide"):
        shutil.copytree(ROOT / workspace, copy / workspace)
        source = copy / workspace / file
        if source.exists():
            text = source.read_text()
            if text.count(old) != 1:
                sys.exit(f"{name}: {file} doesn't contain the guard once")
            source.write_text(text.replace(old, new))
    for program, package in PROGRAMS.items():
        entry = Path(package).name + ".main"
        built = subprocess.run(["bash", BUILD, ROOT, entry, copy / program], cwd=copy / package,
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True)
        if built.returncode:
            sys.exit(f"{name}: {program} doesn't build\n{built.stdout}")
    checked = subprocess.run([sys.executable, "-I", EXAMPLE / "checks.py", copy], text=True,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    lines = [line for line in checked.stdout.splitlines() if line.startswith("FAIL ")]
    names = [line.split(" ")[1] for line in lines]
    exact = checked.returncode == 2 and sorted(names) == sorted(wanted)
    print("ok" if exact else "NOT OK", name, *(f"\n  {line:.160}" for line in lines), flush=True)
    return exact


if __name__ == "__main__":
    with ThreadPoolExecutor(os.cpu_count()) as pool:
        results = list(pool.map(lambda row: control(*row), CONTROLS))
    sys.exit(not all(results))
