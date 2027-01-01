"""Isolated compile-time fault builds; no test branches in either library."""
from pathlib import Path
import sys


def replace(path, original, replacement):
    data = path.read_text()
    if data.count(original) != 1:
        raise ValueError("fault site changed")
    path.write_text(data.replace(original, replacement))


lib = Path(sys.argv[1]).resolve()
if lib.is_relative_to(Path(__file__).resolve().parents[1]):
    raise ValueError("use a disposable build")
fault = sys.argv[2]
if fault == "signal":
    # Linux x64: a real EINVAL on the last negative-PGID kill. The direct
    # cleanup sweep and its signals, clocks, waits and proof stay untouched.
    replace(lib / "supervise.blood", "Os.signal(-pid, 9)", "Os.signal(-pid, 65)")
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
elif fault in ("setup", "setup-error"):
    target = lib / "child.blood"
    # Make both sides' group setup fail (EINVAL). Keep the child alive long
    # enough to observe the guard's direct attempt on the still-pinned PID.
    replace(target, "Os.setpgid(pid, pid)", "Os.setpgid(pid, -1)")
    replace(target, "Os.setpgid(0, 0)", "Os.setpgid(0, -1)")
    site = "activity(options, input, output, end)"
    replace(target, site, "let _ = Os.sleep_us(100000)\n        " + site)
    replace(target, "close(IMAGE)", "close(IMAGE)\n    let _ = Os.sleep_us(10000)")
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
