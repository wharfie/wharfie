# SDK kit v1 · Linux glibc x64

Use this [#485](https://github.com/wharfie/wharfie/issues/485) fixture to test a
front end **without an engine**. A compiler probe and a fresh handler process
are the only interfaces. The judge and its [standalone control](peer.py) use
only Python 3.11+ standard libraries. Neither imports the other. Hosted CI
also builds [two native process fixtures](native/) with the runner's Go
standard library and external linker and exercises the public command. These test peers qualify
the kit only. They are independent of production SDKs, engines and the
[M1 witness](../observations.md).

## Run from a clean checkout in Actions

```sh
python3 -ISB conformance/v1/sdk/kit.py digest
SUITE=$(cat conformance/v1/sdk/suite.sha256)
python3 -ISB conformance/v1/sdk/kit.py self-test --suite-sha256 "$SUITE"
python3 -ISB conformance/v1/sdk/kit.py check --sdk rust \
  --suite-sha256 "$SUITE" \
  --compiler "$PROBE" --compiler-sha256 "$PROBE_SHA256" \
  --handler "$PROGRAM" --handler-sha256 "$PROGRAM_SHA256"
```

Choose `rust`, `blood`, `go`, `js-ts` or `python`. Pass absolute paths to
two distinct owner-executable Linux x64 ELF files (different bytes, one
link, no symlinks or group/world write, ≤256 MiB each). Supply **independent**
expected SHA-256 values from the reviewed build record. No shell, PATH
lookup, runtime prefix, scripts or ambient interpreter. Only a native
glibc loader or no ELF interpreter is allowed. Each file must run from its
own staged bytes; seal any runtime it needs. The compiler stage is removed
before the handler is opened. Use an isolated trusted runner. File checks
cannot prove that native code never loads an ambient dependency; offline
sealing and relocation proofs belong to #489 and #507. This is supervision
of trusted programs, not a sandbox.

`digest` reports two lowercase hex digests. Pin the first as `SUITE`
(CI reads `conformance/v1/sdk/suite.sha256`): hash
the union of the [first-proof members](../README.md#qualification-unit)
and the direct `sdk/` files ending in `.md`, `.py`, `.json`, `.raw` plus
`sdk/native/**/*.go`, using the same relative paths, byte ordering and
framing. The second must match the 32-member M1 case bundle:
`fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`. Review
changes before updating either pin. [CI](../../../.github/workflows/portable-sdk-kit.yml)
checks out the exact candidate. All **191** [declaration](scenarios.py) and
[process](probes.py) cases run before the [107 named mutants](controls.py)
and two additional valid padding peers. Only `self-test` stages private Python
scripts with the judge's interpreter. Each mutant needs a passing counterpart,
the named rejection **and** evidence of the specific fault: actual wait
status, affected records and accompanying observations. A crash after a
good echo is distinct from exit 9. Timeouts never count.

The [external check](external.py) repeats the same ordered inventory on
the native fixtures, once dynamically linked and once statically linked.
Build each role in a separate directory with the same [fixture decoder](native/json.go).
Only the handler includes activity initialization. The judge has its own decoder.
Use `readelf` to check both allowed glibc paths against actual `PT_INTERP`
segments, one per role, and their absence in both static files. Nine refusals cover
three altered pins, a reused path, identical bytes, and a script and
disallowed loader for each role. For the loader controls replace only the
interpreter bytes with a non-resolving path beneath `/dev/null`, pin the
changed bytes and require `program-loader` **before staging completes**.
No refused role may run. Handler refusals must follow all successful
compiler cases. Runner-measured binary hashes exercise the command;
they do not supply consumer provenance. Retain the
candidate, suite, toolchain, two file digests, case names and verdicts,
never private paths, frames, journals, fences or process diagnostics.

## Author the example

1. Implement the CLI, mapper and activities below with the SDK. In a separate
   **test-only compiler executable**, build the declarations idiomatically.
   Invoke it as `PROBE m1` or `PROBE local`, with empty environment and one
   UTF-8 JSON object followed by EOF on stdin. `{}` selects the authored
   app; otherwise shallowly replace the supplied contract fields **before**
   SDK validation. Pass unknown declarations through to the actual front
   end. The adapter must not filter fields, return canned verdicts or read
   the expected files. Accept a changed `appId`, literal, delay, prior-step
   selector, timed local plan and generated 63/64-step plans. Accept
   unchanged `roles` and `activities` overlays by JSON value: object key
   order is immaterial, array order and value types are significant.
   Exercise a literal nested 63, 64 and 65 levels in an authored activity
   input: accept the first two, refuse the third. Reject
   unsupported declarations with empty stdout and exit **64**, including
   `workloads.fresh` referring to `capture` or `check`, unknown fields,
   invalid bindings, zero delay/timeout, repeated step IDs, forward/self
   selectors and a 65th step. Require an object with 1–64 workflows;
   compare a complete 64-workflow declaration before rejecting 65.
   Validate `delayMs` and local `timeoutMs` as positive safe integers.
   Send the original tokens: `1.0` must become 1, but `1.0000000000000001`
   must fail before rounding. Reject fractions, negatives, nulls, booleans,
   strings and unsafe integers. Accept the exact safe maximum.
   Refuse malformed plans, steps and selectors, including nulls, wrong
   field types and unknown siblings at each level. Local steps extend the M1 shapes only with
   `{id,kind:"signal"}` and optional positive integer activity `timeoutMs`.
   Each of those additions must independently fail in `m1`.
2. On success return one unframed strict JSON document (≤1 MiB) on stdout
   and exit 0. For `m1`, return exactly `kind`, `descriptorVersion`,
   `revisionScheme` and `contract` from [descriptor.json](../descriptor.json).
   For `local`, return [application.json](application.json). Compare all
   fields by canonical value, including ordered capabilities, settings,
   bindings, selectors and step order. Complete both comparisons before
   staging the handler or binding any engine, target or language locks.
3. `local` is **SDK test data only**. It isn't an M1 descriptor, register
   entry or production capability vocabulary. The program under test
   implements the union of the example activities. The kit supplies known
   handler inputs; it cannot commit a timer, deliver a durable signal, grant
   cancellation authority or reconcile a write. Keep the
   [blocking decisions](../decisions.md) with #483, including interruption
   races, actual signal-output envelopes and disclosure. The refusal and
   error fixtures below don't amend the [process contract](../interfaces.md#process).

## Program roles

Dispatch on `WHARFIE_NATIVE_MODE`. No activity imports or initializers in
the compiler, CLI or mapper. In the fixture's actual activity module
initializer (including native constructors or Go `init`) append and sync
`{"pid":PID}` to `init` in the absolute `WHARFIE_SETTING_WITNESS` directory.
Only when the setting is absent use `./init`, so a misplaced import is
observable. Activity scratch may use that filename independently.
At handler entry, before work, append and sync `{"activityId":A,"attemptId":T}`
to `entries`. Use a single append of compact JSON + LF per row. Never reset
or deduplicate. The kit releases the activity process only after preflight;
even malformed starts get an initializer, **zero** handler entries. Proving
a real fenced STARTED before process launch requires the engine tests.

* **CLI** receives unchanged argv, caller cwd, ordinary streams and the
  example caller's `SDK_CLI_LABEL=visible`. Write compact UTF-8 argv JSON
  plus LF, then echo stdin byte-for-byte; write `cli` plus LF to stderr;
  exit 7. With only `--cwd` write relative `message` contents, `:` and the
   label plus LF, exit 0. With `--raw` and one argument copy that argument's
   exact bytes (including invalid UTF-8) to stdout without LF, exit 0.
   With only `--terminate` die by SIGTERM. A lone `--helper` or `--raw`
   is ordinary caller input. Only leading
  `wharfie` belongs to a packaged operator.
* **Mapper** receives only mode, null stdin. Apply the exact M1 absolute-path
   and framed-reply rules, including the 4,096-byte boundary. Invalid UTF-8
   or other invalid argv requires empty stdout and exit **2**. Never normalize,
   stat, read or write. Repeat with changed and deleted files. Check scratch,
   membership, bytes, file identity and metadata including stale access time.
   The judge's own read must advance it; the `mapper-read` mutant reads
   the first file before returning the correct mapping. Check the actual
   initializer PID row before discarding scratch on `early-init`.
   The `stat` control must first return both correct mappings, then refuse
   the deleted path. `mapper-chmod` must change 0600 to 0400 on the first
   intact file and return its correct mapping.
   This cannot detect every stat/read or reverted write. With null stderr an
   empty Go panic exiting 2 is indistinguishable from a mapper refusal.
   Consumer source and runtime-specific panic checks are also required.
* **Activity** receives only mode and the witness setting, no arguments.
  Mapper and activity get fresh empty 0700 scratch, umask 077, fds 0–2 and
  null stderr. Control peers check the actual exec environment, descriptors
  and group even with an inheritable fd and synthetic credentials in the
  parent. No private runtime fields on stdout. Logs are frames. Use
  [wire-01](../interfaces.md#wire-01) and [codec-01](../README.md#codec-01).
   Exit 0 on any valid terminal. A malformed **first** frame (including
   duplicate decoded envelope keys, a second JSON value or a well-formed
   cancel before start) has no registered attempt: the test adapter exits
   **64** with empty stdout. This test-only status also used by the compiler
   distinguishes normal validation from a panic exit of 2. Reject a bad
   length from the prefix alone. Normally stdin stays open through exit.
   In `echo-eof`, the complete start and clean EOF are present at launch:
   enter once and echo normally. EOF alone is neither a cancel nor a
   partial frame. EOF within a declared frame is a truncation, even if
   only a trailing space is missing and the received JSON is complete.
   Check the positive integer `deadlineUnixMs` constraint separately from
   the number codec, including zero, fractions and non-numbers.

## Activity answers

The [calls and observations](scenarios.py) give exact log fields, structured
errors, opaque frame IDs and the cancel reason. All example logs use `info`,
empty fields unless specified. Emit consecutive sequences from 1.

| Activity | Required behavior |
| --- | --- |
| `capture`, `verify` | Read the file and return the [M1 fingerprints](../timer-replay-01.md#inputs-and-notation) for `alpha` + LF then `bravo` + LF at the same path. No logs. |
| `echo`, `note` | Return input unchanged. `note` first logs `approved` with the exact signal object as fields. `flow` supplies mapped input, its prior output, a timer output, accepted signal and literal in order. |
| `canonical` | Return the canonical JSON **text** of input as a string. Compare exact UTF-8, index and UTF-16 order and shortest decimal spelling; ordinary frame property order is immaterial. |
| `fail` | Send `failed` with `ERROR`, no result or stack. |
| `burst` | For each integer in `input.logs` log that many ASCII `x` characters. Return `input.tail` copies of `x`. Use compact unpadded UTF-8 to hit exact limits. |
| `pause` | On `expire`, wait for `deadlineUnixMs`, no logs, then `deadline-exceeded`. On `return`, try to return `"finished"` 25 ms after expiry; the SDK must report `deadline-exceeded` instead. Otherwise, when entered, log `ready` (append 65,536 `x` for `pressure`), accept one matching cancel, log `cleanup`, then `cancelled`. For `across`, defer cleanup until the deadline. |
| `write` | Log `before`; hold while `hold-before` exists. Append and sync one `{"attemptId":T,"value":"post"}` line to `destination`. If `hold-after` exists, start a live same-group helper and sync `{"pid":PID}` to `helper`. Log `after`; hold while gated. Ungated, return `"posted"`. |

Follow [ADR 0010](../../../docs/architecture/decisions/0010-versioned-activity-attempt-protocol.md#cancellation-and-deadlines).
Interruption and protocol terminals need a valid structured `error` per
[process schema](../process.schema.json); the SDK chooses its contents.
Never include the witness setting name or its actual directory, even
in nested details or keys. Compare decoded strings including JSON escapes.
`fail` alone checks the exact authored error. Cases in isolation:

* Start and valid cancel in one atomic pipe write: initializer, **no entry
  or logs**, `cancelled` at sequence 1, even for an absent activity or a
  prior cancellation persisted before expiry but delivered after it.
  Require the `expiry-wins` mutant to consume that entire valid cancel.
  A coalesced cancel for a foreign attempt instead requires `protocol-failed`
  at sequence 1 with no entry or logs.
* Absent activity alone: no entry, `protocol-failed` at 1. A pre-expired
  start alone: no entry, `deadline-exceeded` at 1. Future absolute instants
  at 600 and 2,200 ms require one entry, no early output and the complete
  terminal within 750 ms of expiry (a test tolerance). The fixed 1,500 ms
  `relative` control must be late on the short case; immediate expiry must
  be early on the long one. `deadline-future` requires a successful echo
  strictly before expiry; `deadline-return` crosses the deadline in work.
  Observe the complete entry row before expiry in all three waiting cases.
  The `late-entry` peer enters only after expiry and returns an otherwise
  on-time deadline terminal.
* Before releasing control, snapshot the four pinned journals at `ready`
  (while output is blocked for `pressure`). Require one initializer, one
  matching entry, no other new rows, then identical files through exit.
  A valid cancel requires cleanup and `cancelled`, including with no
  deadline, with a decimal `0.1` in details, and across expiry. Before
  closing the writer, require no unread input after exit. The `unread-cancel`
  peer gives an on-time cleanup and cancellation with the full frame still
  queued; writing a cancel alone does not prove consumption. Withhold the
  last byte of `cancel-split` and check for premature stdout. The
  `partial-cancel` peer sends cleanup and cancellation after one byte,
  then consumes every remaining byte before exit.
* Invalid control confers no cancellation grace. After `ready`, require
  `protocol-failed` at sequence 2, exit **0**, no cleanup and the **last
  terminal byte strictly before expiry**. Exercise duplicate decoded
  keys, wrong protocol, wrong or boolean version, an unknown envelope field
  independently of a reason sibling, invalid UTF-8, a second JSON value, a rounded decimal, array
  `details`, and a truncated body (valid JSON missing a declared trailing
  space, then EOF), as well as foreign, repeated or extra control, zero
  length, effect traffic and duplicate and distinct second starts. The
  `late-control` peer sends an on-time header and delays the body. Check
  both distinct start fences in every decoded reply, including escaped
  strings in error details (`second-leak` uses a digit-leading second
  fence with every character escaped).
  These are wire observations; durable acceptance and settlement are separate.

The judge verifies kernel consumption between individual bytes. Withhold
stdout credit until less than `PIPE_BUF` space remains and require the peer
to drain a valid 128 KiB-plus cancel through a 4 KiB input pipe while the
ready log is still blocked. Measure partial writes and pending bytes in
both directions. Compare file output through final size after group exit.
Only regular-file stdout trials apply `RLIMIT_FSIZE` (9 MiB plus 257
prefixes plus one detection byte); it also bounds **other** regular files
written by those processes. Use independent five-second monotonic exercise and
cleanup bounds. Observe leader exit without reaping, reject surviving
helpers even with perfect stdout, stop the group, reap adopted children,
then remove scratch. Rescue and reject escaped helpers even at forced cuts.
Reuse pinned regular witness files across calls (nonblocking, no following
links, ≤64 KiB total per journal, ≤4 KiB growth per attempt). Compare the
previous byte prefix and the exact new rows. At each named write cut snapshot
all four journals with the log, kill the group while the judge lives, and
compare the same files again. Require no terminal, one entry and zero/one
new writes respectively. Both are uncertain. The `fifo` and `truncate`
controls independently re-read every pinned descriptor and check the
other journals, including zero new writes at the before cut. Checkpoints cannot attest to
transient changes fully hidden between observations.

Generate large inputs only in memory. Exercise frame sizes, log and frame
counts, canonical log and raw stdout totals at `n−1`, `n` and `n+1`.
Oversized outputs and raw JSON space padding are judge controls;
never require a normal SDK to emit illegal bytes. Check selected-request
overflow before dispatch, 64 authored levels independently of the outer
128, and feed every raw rejection vector (including BOM and underflow)
directly in `start.input`. Compare both `order.raw` and `order-equivalent.raw`
to row 12 and `escapes.raw` to row 13, splitting canonical bytes only at LF.
Also require `[1.0,1e2,1.50]` to produce `[1,100,1.5]` in the judge and
in each independently staged handler.

## Evidence from each SDK

Start outside the checkout with a locked consumer and reproducible build
commands. Pin sources, transitive dependencies and resolution, runtime,
loader, protocol and compiler/linker versions and licenses. Keep the
pre-binding declaration evidence. Record actual source locks, revision
scheme, engine selection, target bytes, CPU/libc floor and final signed
artifact digest separately. Verify against independent trusted metadata.

| SDK | Additional evidence |
| --- | --- |
| Rust #501 | `wharfie-app` without resident linkage, locked Cargo consumer, first on Blood; preserve direct Node-free Cargo. |
| Blood #503 | Separate handler and compiler lock, first on Rust, repeat on compiler changes. |
| Go #504 | Locked modules and toolchain, `init` marker, strict decoding before typed conversion. |
| JS/TS #505 | JS and compiled TS, sealed module/runtime closure, dropped workload and live-owner watchdog regressions (#447, #450). |
| Python #506 | Isolated redistributable CPython, stdlib and hashed pure wheels; no user site, native wheels or ambient imports. |

With #489 and #507, relocate each single-file pair offline at its platform
floor, with empty caches, no checkout, tools or ambient interpreter. Test
changed descriptor, engine, program and runtime bytes. Run the same CLI,
mapper, wire, operator, timer recovery and replay, signal, interruption,
logs and uncertain-work cases on **both** engines. Link per-SHA Actions,
locks, artifacts, seed, redacted schedule and named negative controls for
every pair. Missing, skipped, stale or duplicate cells block qualification.
Linux glibc x64 first; other targets, service and release proofs are separate.
