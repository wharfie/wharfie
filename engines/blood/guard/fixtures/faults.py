"""Isolated compile-time fault builds; no test branches in either library."""
from pathlib import Path
import sys


def replace(path, original, replacement):
    data = path.read_text()
    if data.count(original) != 1:
        raise ValueError("fault site changed")
    path.write_text(data.replace(original, replacement))


# Each entry takes away one guard, or puts back the defect it replaced.
# missing.py requires the corresponding control to object.
MISSING = {
    "late-join": ("collect.blood", "    if !report.owner.complete || !report.owner.timely ||",
                  "    if !report.owner.timely { h.removable = true }\n"
                  "    if !report.owner.complete || !report.owner.timely ||"),
    "late-group": ("child.blood", "let cleaned = r.timely && ", "let cleaned = "),
    "reserve": ("supervise.blood", "now < stop - SWEEP_RESERVE", "now < stop"),
    "adopted": ("reap.blood", "|| r.adopted != 0 { h.removable", "{ h.removable"),
    "mask": ("child.blood", " || Os.unblock() != 0", ""),
    "sigpipe": ("child.blood", "if sig != 9 && sig != 19 &&", "if sig != 9 && sig != 13 && sig != 19 &&"),
    "sigterm": ("child.blood", "if sig != 9 && sig != 19 &&", "if sig != 9 && sig != 15 && sig != 19 &&"),
    # Reset only the range that holds every signal the guard itself ignores.
    "inherited": ("child.blood", "let sig: i32 = 64", "let sig: i32 = 15"),
    "mortal": ("child.blood", "Os.disposition(signals[i], 1)", "Os.disposition(signals[i], 0)"),
    "sigchld": ("owner.blood", " Os.disposition(17, 0) != 0 ||", ""),
    "status": ("child.blood", "Os.seek(IMAGE, 0, 1) == ENTERED", "r.status != 121 * 256"),
    "return": ("child.blood", "    let _ = Os.seek(IMAGE, 0, 0)\n", ""),
    "allowance": ("child.blood", "Os.seek(IMAGE, 0, 1) == ENTERED", "pid > 0"),
    "names": ("linux.c", "    size_t size = strlen(item->d_name) + 1;",
              "    for (const char *c = item->d_name; *c; c++) if (*c & 0x80) return -EILSEQ;\n"
              "    size_t size = strlen(item->d_name) + 1;"),
    "modes": ("linux.blood", " || Os.chmod_pin(pin, (info.mode & 4095) | 448) == 0", ""),
    "follow": ("linux.blood", "ENTRY: i32 = 0x2b0000", "ENTRY: i32 = 0x290000"),
    "follow-removal": ("linux.blood", "Os.entry(dir, path, ENTRY)",
                       "Os.entry(dir, path, if remove { 0x290000 } else { ENTRY })"),
    "chmod-name": ("linux.c", "    return chmod(path, mode) < 0 ? -errno : 0;",
                   "    char name[4096];\n"
                   "    ssize_t n = readlink(path, name, sizeof(name) - 1);\n"
                   "    if (n < 0) return -errno;\n"
                   "    name[n] = 0;\n"
                   "    return chmod(name, mode) < 0 ? -errno : 0;"),
    "mounts": ("linux.c", ".resolve = RESOLVE_NO_XDEV", ".resolve = 0"),
    "unchecked": ("linux.blood", "mut seen, end, false)", "mut seen, end, true)"),
    "entries-more": ("linux.blood", "ENTRIES: u64 = 4096", "ENTRIES: u64 = 4097"),
    "entries-fewer": ("linux.blood", "ENTRIES: u64 = 4096", "ENTRIES: u64 = 4095"),
    "levels-more": ("linux.blood", "LEVELS: u64 = 32", "LEVELS: u64 = 33"),
    "levels-fewer": ("linux.blood", "LEVELS: u64 = 32", "LEVELS: u64 = 31"),
}

lib = Path(sys.argv[1]).resolve()
if lib.is_relative_to(Path(__file__).resolve().parents[1]):
    raise ValueError("use a disposable build")
fault = sys.argv[2]
if fault in MISSING:
    name, original, replacement = MISSING[fault]
    replace(lib / name, original, replacement)
elif fault == "signal":
    # Linux x64: a real EINVAL on the last negative-PGID kill. The direct
    # cleanup sweep and its signals, clocks, waits and proof stay untouched.
    replace(lib / "supervise.blood", "Os.signal(-pid, 9)", "Os.signal(-pid, 65)")
elif fault in ("interrupt", "interrupt-hold"):
    # Interrupt just the first peek after a successful group TERM. The
    # observer holds the marker on the guard's null stderr across KILL time.
    # Leave the Blood pump, clock, all subsequent peeks and waits unchanged.
    # The hold variant interrupts every peek until the first consuming wait.
    target = lib / "linux.c"
    replace(target, "int wf_guard_signal(int pid, int sig) { return kill(pid, sig) < 0 ? -errno : 0; }",
            """static int interrupt_peek;
int wf_guard_signal(int pid, int sig) {
    if (kill(pid, sig) < 0) return -errno;
    if (pid < 0 && sig == SIGTERM) interrupt_peek = -pid;
    return 0;
}""")
    if fault == "interrupt":
        replace(target, "    siginfo_t info = {0};",
                """    if (pid == interrupt_peek) {
        interrupt_peek = 0;
        if (write(2, "!", 1) != 1) return -EIO;
        return -EINTR;
    }
    siginfo_t info = {0};""")
    else:
        replace(target, "    siginfo_t info = {0};",
                "    if (pid == interrupt_peek) return -EINTR;\n    siginfo_t info = {0};")
        site = "    int rc = waitpid(pid, status, options);"
        replace(target, site, "    interrupt_peek = 0;\n" + site)
elif fault == "suffix":
    # A faulty recorder counts a byte after a genuine, parsed terminal.
    # Both digests and both counts agree; only full readback can reject it.
    site = "record(p, r, token, frame, stop, cleaned)"
    replace(lib / "child.blood", site,
            "p.data.push_byte(0)\n    p.received += 1\n    p.offset += 1\n    " + site)
elif fault == "cutoff":
    # The same actual preparation deadline on both sides of the channel.
    replace(lib / "linux.blood", "PREPARATION: i64 = 60000", "PREPARATION: i64 = 3000")
elif fault in ("open-attempt", "open-scratch", "mkdir-scratch"):
    # A real EBADF, either at mkdir or after acquisition of the O_PATH pin.
    target = lib / "owner.blood"
    if fault == "mkdir-scratch":
        replace(target, "Os.mkdir(parent, hidden, 448)",
                'Os.mkdir(if name == "scratch" { -1 } else { parent }, hidden, 448)')
    else:
        op = "==" if fault == "open-scratch" else "!="
        replace(target, "Os.open(parent, path, DIRECTORY, 0)",
                f'Os.open(if name {op} "scratch" {{ -1 }} else {{ parent }}, path, DIRECTORY, 0)')
elif fault == "join":
    # Leave the dedicated guard wait intact. Linux rejects this waitpid
    # option during both adoption sweeps, so neither can establish ECHILD.
    replace(lib / "reap.blood", "Os.wait(-1, mut status, 1)", "Os.wait(-1, mut status, 0x100000)")
elif fault == "transfer":
    # Delay observing an already accepted terminal body, leaving the writer,
    # clocks, headers, deadlines and exit checks unchanged.
    read = "let n = Os.read(fd, mut buf)"
    replace(lib / "supervise.blood", read, read + "\n    if n > 4 { let _ = Os.sleep_us(400000) }")
elif fault == "exec":
    # A real EINVAL from execveat after every check in the child has passed.
    replace(lib / "child.blood", "options.setting, 4096)", "options.setting, 1)")
elif fault in ("setup", "setup-error"):
    target = lib / "child.blood"
    # Make both sides' group setup fail (EINVAL). Keep the child alive long
    # enough to observe the guard's direct attempt on the still-pinned PID.
    replace(target, "Os.setpgid(pid, pid)", "Os.setpgid(pid, -1)")
    replace(target, "Os.setpgid(0, 0)", "Os.setpgid(0, -1)")
    site = "activity(options, input, output, end)"
    replace(target, site, "let _ = Os.sleep_us(100000)\n        " + site)
    replace(target, "close(output)", "close(output)\n    let _ = Os.sleep_us(10000)")
    if fault == "setup-error":
        replace(target, "Os.signal(pid, 9)", "Os.signal(pid, 65)")
elif fault == "wait":
    # Only shorten the owner's primary wait. The independent guard, exercise,
    # secondary wait and adoption budget keep their real clocks. Pause the
    # caller at a write *after* sampling each of the latter two deadlines.
    target = lib / "reap.blood"
    replace(target, "h.released + EXERCISE + CLEANUP + 1000 * MS", "h.released + 1500 * MS")
    replace(target, "dedicated(mut r, Os.now() + 2000 * MS)",
            'let retry_at = Os.now() + 2000 * MS\n        let _ = Os.write(1, "!")\n'
            '        dedicated(mut r, retry_at)')
    replace(target, "sweep(mut r, end, false)", 'let _ = Os.write(1, "!")\n    sweep(mut r, end, false)')
else:
    raise ValueError("fault build")
