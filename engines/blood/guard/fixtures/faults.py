"""Two isolated compile-time fault builds; no test branches in either library."""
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
if sys.argv[2] == "signal":
    # Linux x64: a real EINVAL on the last negative-PGID kill. The direct
    # cleanup sweep and its signals, clocks, waits and proof stay untouched.
    replace(lib / "supervise.blood", "Os.signal(-pid, 9)", "Os.signal(-pid, 65)")
elif sys.argv[2] == "wait":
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
