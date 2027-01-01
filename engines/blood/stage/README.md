# Portable v1 · Blood stage

[#524](https://github.com/wharfie/wharfie/issues/524) is the Linux glibc x64
admission boundary for [M1](../../../conformance/v1/README.md#descriptor-01).
Only [lib](lib) and the [Blood codec](../codec/lib) belong in an engine.
The separate [probe](probe) is a private test consumer. The [fixture](fixture)
is a second real ELF for file observations; it must never run.

## Admission

Copy both library directories as Blood workspace members, including
`lib/bridge.c`. Use `Dep { name: "codec" }` and
`Dep { name: "stage", allow_ffi: true }`. Allow FFI through each upstream
dependency edge. In `main` use `provide { stage.Files }`, as in
[the consumer](probe/main.blood); helpers declare `needs { stage.Files }`.
Every failure is `stage.Error { code: str }`, with just the uppercase class.

1. After operator syntax and consent checks, `stage.load() -> Stage` reads
   the two [private staging controls](../../../conformance/v1/interfaces.md#private-staging).
   It checks the independent lowercase SHA-256 against the **same raw bytes**
   passed to the decoder, including whitespace. For a descriptor larger than
   1 MiB, hash through EOF in bounded chunks first: a matching pin gives
   `DESCRIPTOR`, a stale pin `INTEGRITY`. The 256 MiB limit applies to each
   executable, never to pin verification. The trusted builder/driver
   must already authenticate the selected build, source locks, target and
   pin before staging. The descriptor cannot grant that trust.
2. [Declaration validation](lib/declaration.blood) checks every required
   field, closed shape, version, binding, ID, ordinal reference and limit.
   All workflows are checked even when unused. A first-step timer is valid
   data. Malformed declarations give `DESCRIPTOR` (2) even with an unknown
   feature. Only otherwise valid unsupported features give `UNSUPPORTED`
   (5). A pin or file mismatch, or a valid selection of the other engine,
   gives `INTEGRITY` (6).
3. [File checks](lib/files.blood) use an absolute, link-free path to
   `descriptor.json` (0400) under an owned private directory (0700 or 0500).
   Siblings `engine` and `handler` are 0500. All three must be owned,
   single-link regular files. Look up each name with `O_PATH | O_NOFOLLOW`
   and check its metadata before opening for data. On the pinned Linux host
   reopen **only** `/proc/self/fd/<reference>` while holding that reference.
   If procfs is unavailable, fail `INTEGRITY`. Never retry by leaf name:
   a replacement FIFO could observe the data open even without a read.
   Match the read fd to the original stamp, check the running inode via
   `/proc/self/exe`, verify lengths, SHA-256s, EOF and metadata, then check
   all three names again. Bind the directory by owner, device, inode and
   mode. Its size, link count and ctime may change for unrelated entries. Bind **each**
   selected file by its own identity, size, mode, link count and ctime.
   File measurements stream in ≤1 MiB blocks. The
   [C adapter](lib/bridge.c) exposes `getenv`, `geteuid`, `openat2`,
   `openat`, `open`, `fstat`, `read` and `close`. Blood chooses the names,
   checks returns and owns all handles. No store or app access.
4. [#492](https://github.com/wharfie/wharfie/issues/492) checks the existing
   store **read-only** against `s.app_id` and `s.revision_id` before mapping.
   These fields are compatibility labels. When accepting a `Stage` from
   another caller, use `stage.validate(s)?` before reading them; it checks
   both against the private snapshot. `request`, `declaration` and `recheck`
   do this themselves, refusing drift as `INTEGRITY`. Plan and binding
   always use the same private declaration.
   Then `stage.request(s, workflow, name, input) -> Request` takes a decoded
   mapped `codec.Value`, checks the single absolute UTF-8 `path` without
   opening or normalizing it, and requires representable initial activity
   work. Bad names or unknown workflows give `USAGE`; bad input gives
   `MAPPER`; both exit 2. The activity-only admission seam refuses timer
   entry as `UNSUPPORTED`. The canonical selected `{input,caller}` budget
   is 983,040 bytes; an oversized initial literal gives `DESCRIPTOR`.
   Complete these checks before initialization or mutation.
5. `Request` includes `run_id`, `plan_id`, `definition`, `step_id`,
   `activity_id`, `continuation_id`, `invocation_id`, `selected` and
   `binding`. Compare canonical `binding` **within the named decision**:
   `{revisionId,planId,workflowId,input,caller}`. This uses the original
   mapped input, even for a literal selector. `caller` is `{metadata:{}}`.
   Persist provenance separately. Recompute the request on reopen and check
   every retained link and actual value; mismatches on stored data are
   integrity failures. This package grants no authority or persistence.

## Identity and handoff

[Projections](lib/identity.blood) retain the preimage `value`, lowercase
`sha256` and typed `id`. The validated `revisionScheme` chooses the revision
domain. The projection deliberately excludes both target payloads. Never
infer the scheme from a prefix.

- `stage.declaration(s)?` exports a detached copy. Edits cannot replace the
  authenticated snapshot. `stage.workflow(stage.declaration(s)?, workflow, name)`
  checks the app and engine labels against the revision, recomputes the
  projection and compares it with the original private revision ID before
  deriving `plan`, `run`, `definition` and `count`. Run binds app and name only.
  Both activation and input selection verify the plan and run projections
  against their original IDs, compare the separate definition's canonical
  bytes with the plan, and check the step count. Even a fully consistent
  replacement of all four exported fields gives `INTEGRITY`. The probes
  also replace the plan alone across a runtime change, then alter only
  definition bytes at equal canonical length. Both operations must refuse.
  For any in-range
  ordinal `stage.activate(w, index)` gives `step_id`, `continuation` and
  `target`: the timer for positive `delay_ms`, otherwise the invocation
  with `activity_id`. `stage.attempt(a, generation)` accepts only activities
  and positive safe integer generations. It checks both projections against
  the original private continuation and invocation IDs. Editing a label,
  copying the other activity or disguising a timer gives `INTEGRITY`.
  Separate controls replace just the invocation from another run with
  matching labels and change just the delay of a genuine activity.
  A physical ID is not a fence.
- `stage.select_input(w, index, input, outputs)` selects one entire value.
  Supply the **verified**, rehashed output prefix in ordinal order as
  `Vec<codec.Value>`. [#496](https://github.com/wharfie/wharfie/issues/496)
  owns proof of scope, prefix integrity, eligibility, successor bounds and
  the mutation transaction. Revalidate before each use. `stage.recheck(s)`
  remeasures the descriptor and both executables against the original
  bindings, checks the three names again and returns the freshly verified
  owned handler bytes for sealing by the supervisor. Never reopen the path
  to execute it. No process launch, guard, or barrier policy in this library.
- For a separate offline reader only, `stage.inspect() -> Declaration`
  checks the same stage without equating the reader's own executable to
  the engine. `stage.declare(raw) -> Declaration` is pure for synthetic
  vectors, including the Rust-labelled example. Neither returns a `Stage`
  for admission. The [offline probe](probe/rows.blood) implements
  `identity-rows TRIAL`, `canonical` and `decode` with a single bounded
  uint32be frame and EOF. Link overlays and the two raw codec row inputs
  exist only there. Its additional private verbs are for this proof, not
  operator commands.

## Hosted regression

[Blood stage](../../../.github/workflows/blood-stage.yml) checks one exact
push or PR-head SHA, the reviewed codec and [#511 toolchain](../../../experiments/blood-runtime/README.md#compiler-handoff)
tree IDs and the [32-member case bundle](../../../conformance/v1/README.md#qualification-unit).
Review changes to those pins together. On a fresh GitHub-hosted Ubuntu
24.04 x64 runner with Clang and LLD 18 and `strace`, from the repository root:

```sh
tools="$PWD/experiments/blood-runtime/toolchain"
root="$RUNNER_TEMP/blood"
bash "$tools/install.sh" "$root"
mkdir -p "$root/stage/codec"
git archive HEAD:engines/blood/codec/lib | tar -x -C "$root/stage/codec"
git archive HEAD:engines/blood/stage workspace.blood lib probe fixture | tar -x -C "$root/stage"
(cd "$root/stage/fixture" && bash "$tools/build.sh" "$root" fixture.main "$root/fixture")
(cd "$root/stage/probe" && bash "$tools/build.sh" "$root" probe.main "$root/probe")
chmod 0500 "$root/probe" "$root/fixture"
python3 -I engines/blood/stage/checks.py "$root/probe" conformance/v1
```

The [external checks](checks.py) pin the exact raw inputs and compare all
13 byte/digest/ID triples for the anchor, six changed chains and signing
control. The `blood-stage-locks` artifact retains the exact `source`,
`dependencies`, `runtime` and `loader` JSON files and `descriptor.json`
under `ordinary/` and `omitted-reread/`. Hash each file as stored without
adding a newline. Check the four digests against `descriptor.inputs` and
the descriptor digest against the run log. The action records the commit
and attempt outside these target-free inputs.

For each offline verb the probe accepts JSON whitespace inside the
declared body and rejects it after the frame. Short headers, wrong
lengths, empty bodies and extra frames must exit 2 with both streams
empty. Three compact arrays decode successfully and expand to canonical
bodies of 1,048,575, 1,048,576 and 1,048,577 bytes. Only the last reply
must be refused, with empty output. This exercises the reply limit even
when the request fits. Each wrong link is checked in isolation on synthetic and real
parents. No expected answer enters Blood. The test compares the logical
inputs to the archived build workspace. The dependencies lock covers
`workspace.blood`, the fixture, probe and codec package manifests, and the
pinned upstream Blood source commit. Both runtime and loader bind the stage
library manifest `lib/package.blood`. Tool installation, host, target flags
and executable hashes stay outside the dependencies lock.

The driver compares each launch inode byte-for-byte with the separately
built probe before execution via its open fd. Deliberate engine substitutions
are inspected by the trusted external reader. Only temporary owner changes
use `sudo chown`; the probe runs as the ordinary runner. For wrong owners
and readable wrong modes, require the successful `O_PATH` lookup to be the
last open of any name. The driver separately confirms that each wrong-mode
leaf is readable through `/proc/self/fd`.
A separate negative build must reject direct snapshot replacement with
`sealed_field_write`. Runtime controls change the labels independently and
together, and edit an exported copy.

The file controls run inside `checks.py` on the same host:

- The driver builds [a test-only interposer](swap.c) with Clang 18 and
  preloads it only in the offline reader. For each leaf, it exchanges a
  FIFO with the selected name after a real `fstat` on the `O_PATH` fd and
  before returning the original metadata. Independent `inotify` watches
  require a move followed by an open of the original inode, no FIFO open
  and `INTEGRITY`. The driver then opens the FIFO by name without blocking
  and requires that same watch to report the open.
- A live consumer signals `ready` after load. The driver releases it with
  `G` and checks the returned handler digest. A private `strace` compares
  **all bytes** read on each selected fd against the staged inputs, with a
  final positive-size read returning zero, separately before and after the
  gate. A second build in a temporary workspace omits only the descriptor
  and engine `remeasure` calls. It has its own source and image measurements
  and the same logical dependencies. Load, final metadata and handler checks
  still succeed; the trace must identify exactly those two missing reads.
- During both load and live recheck, a [test-only read interposer](read.c)
  exchanges a measured descriptor during the engine read, or a measured
  engine during the handler read. Each replacement has identical bytes and
  mode. The trace must show EOF, the next read, the exchange and a final
  lookup of the swapped name. Require `INTEGRITY` for each selected name
  and success for an unrelated sibling exchanged at the same point.
- After `ready`, the same interposer mirrors the bytes returned for just
  one file into a private test fd. Require success with the original bytes
  and `INTEGRITY` with only the final byte changed in memory, for each of
  the three files. The descriptor change replaces a newline with a tab.
  The driver compares the complete mirrored stream and verifies that the
  staged bytes and all three file stamps remain unchanged.

The request probe hashes the definition separately and emits the exact
selected value and binding. It admits compact `1e15` literals of 56,000
and 145,000 items even when a duplicate selection would push the report
past 4 MiB. Other controls check exact refusal streams, all descriptor
trials, raw and embedded codec cases, live in-place changes, identical-byte
replacements, unrelated sibling changes and both 256 MiB file boundaries.
Private syscall traces check absence of app launch, store access and file writes on the
descriptor trials. Temporary files and traces are discarded. Successful
validation ends at the library boundary; the `NOT_FOUND` lookup, actual
store corruption probes, mapping process, dispatch and qualification are
later integration checks.
