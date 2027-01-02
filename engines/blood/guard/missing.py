"""Take away one guard at a time. Its control must object, and for that reason."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundaries import (adopted_abort, before_exec, bounded, crossed, interruption_held, reserved_exit, residue,
                        restrictive_setup, signalled)
from contract import Violation
from cuts import watchdog
from live import config
from reaping import delayed


def objects(build, rule, control, *args, handler="handler"):
    try:
        control(config(root, build, handler), *args)
    except Violation as error:
        if not str(error).startswith(rule):
            raise
    else:
        raise Violation(f"{build}: passed without its guard")
    print(f"{build}:", control.__name__, *args, f"objects, {rule}", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    objects("late-join", "late-retention", delayed, "late-empty")
    objects("wait+late-join", "late-retention", delayed, "late-guard")
    objects("late-group", "late-retention", delayed, "late-group")
    objects("interrupt-hold+reserve", "reserved-sweep", interruption_held, handler="request")
    objects("adopted", "caller-exit: 12 expected 9", adopted_abort)
    for build in ["mask", "sigpipe", "sigterm", "inherited"]:
        objects(build, "handler-signals", restrictive_setup, False)
    objects("sigchld", "prepared-signals", restrictive_setup, False)
    objects("mortal", "guard-survival", signalled, handler="signalled")
    objects("mortal", "guard-survival", watchdog, "owner-signalled")
    objects("status", "caller-exit: 9 expected 10", reserved_exit, handler="exit-121")
    objects("status", "child-refusal-retention", before_exec, "kill")
    objects("allowance", "child-refusal-retention", before_exec, "refill")
    objects("exec+return", "child-refusal-retention", before_exec, "exec")
    for build in ["names", "modes"]:
        objects(build, "caller-exit: 9 expected 0", residue, handler="residue")
    objects("follow", "outside-mode", residue, handler="residue")
    objects("follow-removal", "outside-mode", residue, "pin", handler="residue")
    objects("chmod-name", "outside-mode", residue, "chmod", handler="residue")
    objects("mounts", "mount-contents", crossed, "directory")
    for kind, limit in [("entries", 4096), ("levels", 31)]:
        objects("unchecked", "bounded-contents", bounded, kind, limit+1, handler=f"{kind}-{limit+1}")
        objects(f"{kind}-more", "caller-exit: 0 expected 9", bounded, kind, limit+1, handler=f"{kind}-{limit+1}")
        objects(f"{kind}-fewer", "caller-exit: 9 expected 0", bounded, kind, limit, handler=f"{kind}-{limit}")
