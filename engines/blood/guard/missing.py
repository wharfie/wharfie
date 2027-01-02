"""Take away one guard at a time. Its control must object, and for that reason."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundaries import adopted_abort, before_exec, interruption_held, reserved_exit, residue, restrictive_setup
from contract import Violation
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
    for build in ["mask", "sigpipe", "sigterm"]:
        objects(build, "handler-signals", restrictive_setup, False)
    objects("sigchld", "prepared-signals", restrictive_setup, False)
    objects("status", "caller-exit: 9 expected 10", reserved_exit, handler="exit-121")
    objects("allowance", "child-refusal-retention", before_exec, "refill")
    objects("exec+return", "child-refusal-retention", before_exec, "exec")
    for build in ["names", "modes"]:
        objects(build, "caller-exit: 9 expected 0", residue, handler="residue")
    objects("follow", "outside-mode", residue, True, handler="residue")
