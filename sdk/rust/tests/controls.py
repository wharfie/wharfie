"""Show that the tests of the portable pipes can fail: controls.py DIRECTORY. Each control changes
one guard in a copy of the SDK and must fail exactly the tests it names."""

from pathlib import Path
import re
import shutil
import subprocess
import sys


SDK = Path(__file__).resolve().parents[1]
CONTEXT, WIRE = "src/context.rs", "src/wire.rs"
TERMINAL = "a_waiting_terminal_is_chosen_once_there_is_room"
LOG = "a_waiting_log_is_checked_once_there_is_room"
STARTED = "a_started_frame_outlives_a_cancellation"
OVERSIZED = "an_oversized_control_cannot_block_a_waiting_frame"
FAILED_READ = "a_failed_read_is_not_a_failed_write"
STARTED_READ = "a_started_frame_outlives_a_failed_read"
FIRST_WRITE = "a_frame_starts_without_reading_stdin"
ONE_LOOK = "a_cancellation_refuses_no_portable_log"
OWN_FAULT = "a_passed_deadline_outranks_the_activitys_own_fault"

# Name, file, text to change, its replacement and the tests that must fail.
CONTROLS = [
    ("look-twice", CONTEXT, "None => Ok(()),\n            Some(Interruption::Cancelled) if",
     "None => self.checkpoint(),\n            Some(Interruption::Cancelled) if", [ONE_LOOK]),
    ("terminal-wait", CONTEXT, "self.wait_for_room()?;", "", [TERMINAL]),
    ("log-wait", CONTEXT, "self.wait_for_room().map_err(undelivered)?;", "", [LOG, OVERSIZED]),
    ("dropped-log-limit", CONTEXT, "self.wait_for_room().map_err(undelivered)?;",
     "self.log_count.set(self.log_count.get() + 1);"
     " self.wait_for_room().map_err(undelivered)?;", [LOG]),
    ("dropped-log-sequence", CONTEXT, "self.wait_for_room().map_err(undelivered)?;",
     "self.sequence.set(self.sequence.get() + 1);"
     " self.wait_for_room().map_err(undelivered)?;", [LOG, OVERSIZED, STARTED]),
    ("partial-control", CONTEXT, "_ if self.controls.borrow().partial() => None,", "",
     [TERMINAL, LOG]),
    ("deadline-first", CONTEXT, "Ok(true) => Some(Interruption::Cancelled),",
     "Ok(true) if self.expired() => Some(Interruption::DeadlineExceeded),"
     " Ok(true) => Some(Interruption::Cancelled),", [TERMINAL, LOG]),
    ("own-fault-first", CONTEXT, "Some(Interruption::DeadlineExceeded) => self",
     "Some(Interruption::DeadlineExceeded) if candidate.is_none() => None,"
     " Some(Interruption::DeadlineExceeded) => self", [OWN_FAULT]),
    ("first-write", WIRE, "let mut rest = frame;",
     "let mut rest = frame; self.wait_writable(output)?;", [FIRST_WRITE]),
    ("started-frame", WIRE, "if rest.is_empty() {", "if rest.is_empty() || self.partial() {",
     [STARTED, OVERSIZED]),
    ("overflow-stops", WIRE, "Ok(_) => self.failed = true,",
     "Ok(_) => { self.failed = true; self.reading = false; }", [OVERSIZED]),
    ("overflow-forgotten", WIRE, "Ok(_) => self.failed = true,", "Ok(_) => {}", [OVERSIZED]),
    ("failed-read-forgotten", WIRE, "self.failed = true;\n", "\n", [FAILED_READ, STARTED_READ]),
    ("failed-read-repeats", WIRE, "self.failed = true;\n                self.reading = false;",
     "self.failed = true;", [FAILED_READ]),
    ("failed-read-stops-output", WIRE, "self.take_in();",
     "self.take_in(); if self.failed { return Err(io::ErrorKind::InvalidData.into()); }",
     [FAILED_READ, STARTED_READ, OVERSIZED]),
    ("end-repeats", WIRE, "Ok(0) => self.reading = false,", "Ok(0) => {}", [TERMINAL, LOG]),
]


def failures(copy):
    """Return the unit tests that fail."""
    done = subprocess.run(["cargo", "test", "--locked", "--package", "wharfie-app", "--lib"],
                          cwd=copy, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True, timeout=300)
    if "\ntest result: " not in done.stdout:
        sys.exit(f"The tests didn't run.\n{done.stdout}")
    return sorted(re.findall(r"^test \S+::(\w+) \.\.\. FAILED$", done.stdout, re.M))


def main():
    copy = Path(sys.argv[1]).resolve() / "sdk"
    shutil.copytree(SDK, copy, ignore=shutil.ignore_patterns("target"))
    if failed := failures(copy):
        sys.exit(f"Without a change these fail: {failed}")
    exact = True
    for name, file, old, new, wanted in CONTROLS:
        source = copy / file
        text = source.read_text()
        if text.count(old) != 1:
            sys.exit(f"{name}: {file} doesn't contain the guard once")
        source.write_text(text.replace(old, new))
        failed = failures(copy)
        source.write_text(text)
        verdict = "ok" if failed == sorted(wanted) else "NOT OK"
        exact = exact and verdict == "ok"
        print(verdict, name, *(f"\n  FAILED {test}" for test in failed), flush=True)
    sys.exit(not exact)


if __name__ == "__main__":
    main()
