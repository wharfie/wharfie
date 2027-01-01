# Private READY inputs for the joint gate

Use `ready.inputs(directory, selected, opposite, node, cargo)` once per
[driver engine command](../driver/ENGINE.md). It yields `(root_inputs,
summary)`, a `Path` for `--root-inputs` and a provenance dictionary. Run
serially in a dedicated Linux glibc x64 producer: the driver observes its
children as a subreaper, and umask 077 applies to the whole process until
context exit. Use Python 3.11+ with the [driver's SQLite support](../driver/PUBLICATION.md).

* `directory` is an absent absolute child of a private 0700 directory
  outside all trials. Keep the workspace and tools under exclusive control.
* `selected` and `opposite` are independently measured `argparse.Namespace`
  inputs to [`trial.build`](../driver/trial.py). Pair `rust` / `rust-portable-1`
  with `blood` / `blood.m1.3`. Each supplies `engine`, `schema`, the same
  boolean `release`, the same `go` version string from the witness, and
  absolute `Path` values for `program`, `reader`, `runtime_lock`, `loader_lock`
  and the shared ordinary `handler`. Use the 2000 ms stage even for promotion.
  Test builds supply `verifier` and, for the full command, `probe`. Only
  `verifier` enters the test contender. Omit both from release builds.
* `node` and `cargo` are absolute paths to the measured Node executable
  and `fixture-steady-file` binary. Follow the [legacy build instructions](foreign/README.md#reproduce-the-input-controls)
  in the same checkout, including `npm ci`.

The adapter starts `check` offline with input P on a fresh selected stage.
It pins the committed tree before the first reader, checks the receipt,
full READY observation and public inspection at IDLE epoch 1, then gives
the original membership and descriptor-derived identities to `foreign.prepare`.
It keeps the trial quiescent while the driver uses the four fixtures and
the opposite build. Both sides of the command re-read the exact private
0600 document, check its identity and bytes, and verify its fixture mapping
and all five trees. A failure invalidates the run. A driver exception stays
primary if verification or cleanup also fails.

## Exercise on a hosted runner

From the checkout root, the focused controls use reduced SQLite images and
stand-ins for the legacy programs. They exercise the handoff only.

```sh
python3 -I -B -S conformance/v1/qualification/test_ready.py -v
```

For real builds use the gate's measured namespaces and executables with
the [driver prerequisites](../driver/README.md#reproduce-on-github-actions).
Run this function for each engine as `selected` in each build mode, four
calls in all. Keep binary checks, driver output validation and result
aggregation in the producer.

```python
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

v1 = Path("conformance/v1").resolve()
sys.path[:0] = [str(v1 / "qualification"), str(v1 / "driver")]
import ready

def exercise(selected, opposite, node, cargo):
    command = [sys.executable, "-BES", v1 / "driver/run.py", "engine",
               "--engine", selected.engine, "--schema", selected.schema,
               "--program", selected.program, "--reader", selected.reader,
               "--handler", selected.handler, "--runtime-lock", selected.runtime_lock,
               "--loader-lock", selected.loader_lock]
    if selected.release:
        command.append("--release")
    else:
        command.extend(["--verifier", selected.verifier, "--probe", selected.probe])
    if getattr(selected, "promotion", False):
        command.append("--promotion")
    with TemporaryDirectory() as parent:
        with ready.inputs(Path(parent) / "private", selected, opposite, node, cargo) as (path, summary):
            result = subprocess.run([*command, "--root-inputs", path], check=True, capture_output=True)
    return result.stdout, summary
```

Use `summary` only after successful context exit. `ready` and each of the
four named `fixtures` contain `members` (count excluding the root) and
`sha256` over the driver-canonical JSON of the complete member inventory.
These digests can vary across fresh admissions. Keep paths, stores, raw
inventories, command lines and exception details private.
