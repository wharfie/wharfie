# SDK kit v1 · Linux glibc x64

Use this [#485](https://github.com/wharfie/wharfie/issues/485) fixture to test a
front end **without an engine**. A compiler probe and a fresh handler process
are the only interfaces. The judge and its [standalone control](peer.py) use
only Python 3.11+ standard libraries. Neither imports the other. The control
is not a Python SDK, the [M1 witness](../observations.md), or an oracle for
an engine. A green self-test qualifies the kit only.

## Run from a clean checkout in Actions

```sh
python3 -ISB conformance/v1/sdk/kit.py digest
python3 -ISB conformance/v1/sdk/kit.py self-test
python3 -ISB conformance/v1/sdk/kit.py check --sdk rust \
  --suite-sha256 "$SUITE" \
  --compiler "$PROBE" --compiler-sha256 "$PROBE_SHA256" \
  --handler "$PROGRAM" --handler-sha256 "$PROGRAM_SHA256"
```

Choose `rust`, `blood`, `go`, `js-ts` or `python`. Pass absolute paths to
two owner-executable regular files (one link, no symlinks or group/world
write, ≤256 MiB each). Supply **independent** expected SHA-256 values from
the reviewed build record. No shell, PATH lookup or runtime prefix. Each
file must run from its own staged bytes; seal any runtime it needs. Use an
isolated trusted runner. The kit controls process inheritance and reaps
descendants; it is not an isolation boundary for malicious code.

`digest` reports two lowercase hex digests. Pin the first as `SUITE`
(CI reads `conformance/v1/sdk/suite.sha256`): hash
the union of the [first-proof members](../README.md#qualification-unit)
and the direct `sdk/` files ending in `.md`, `.py`, `.json`, `.raw`, using
the same relative paths, byte ordering and framing. The second must be the
reviewed M1 digest at `6c0925d38dac577a1172a9eb78e5dea05a52da58`. Review
changes before updating either pin. [CI](../../../.github/workflows/portable-sdk-kit.yml)
checks out the exact candidate. The [inventory](probes.py) runs before
the [mutant table](kit.py); every mutant must fail its paired positive's
specific assertion. A timeout, crash, unexpected refusal or missing case
fails. `check` uses the same probes on supplied binaries. Retain the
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
   the expected files. A positive `appId` substitution proves the input is
   used. Reject unsupported declarations with empty stdout and exit 2,
   including `workloads.fresh` referring to `capture` or `check`.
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
If that setting is absent use `./init`, so a misplaced import is observable.
At handler entry, before work, append and sync `{"activityId":A,"attemptId":T}`
to `entries`. Use a single append of compact JSON + LF per row. Never reset
or deduplicate. The kit releases the activity process only after preflight;
even malformed starts get an initializer, **zero** handler entries. Proving
a real fenced STARTED before process launch requires the engine tests.

* **CLI** receives unchanged argv, caller cwd, ordinary streams and the
  example caller's `SDK_CLI_LABEL=visible`. Write compact UTF-8 argv JSON
  plus LF, then echo stdin byte-for-byte; write `cli` plus LF to stderr;
  exit 7. With only `--cwd` write relative `message` contents, `:` and the
  label plus LF, exit 0. With only `--terminate` die by SIGTERM. Only leading
  `wharfie` belongs to a packaged operator.
* **Mapper** receives only mode, null stdin. Apply the exact M1 absolute-path
  and framed-reply rules, including the 4,096-byte boundary. Never normalize,
  stat, read or write. Repeat with changed and deleted files. Check no writes
  in scratch and no mutation of the observed paths; language-level purity
  also needs source review.
* **Activity** receives only mode and the witness setting, no arguments.
  Mapper and activity get fresh empty 0700 scratch, umask 077, fds 0–2 and
  null stderr. Control peers check the actual exec environment, descriptors
  and group even with an inheritable fd and synthetic credentials in the
  parent. No private runtime fields on stdout. Logs are frames. Use
  [wire-01](../interfaces.md#wire-01) and [codec-01](../README.md#codec-01).
  Exit 0 on any valid terminal. For malformed host input the test adapter
  exits 2 with no new stdout, including after a `ready` log. Reject a bad
  length from the prefix alone. Only truncated inputs require stdin EOF.

## Activity answers

The [calls and observations](examples.py) give exact log fields, structured
errors, opaque frame IDs and the cancel reason. All example logs use `info`,
empty fields unless specified. Emit consecutive sequences from 1.

| Activity | Required behavior |
| --- | --- |
| `capture`, `verify` | Read the file and return the [M1 fingerprints](../timer-replay-01.md#inputs-and-notation) for `alpha` + LF then `bravo` + LF at the same path. No logs. |
| `echo`, `note` | Return input unchanged. `note` first logs `approved` with the exact signal object as fields. `flow` supplies mapped input, its prior output, a timer output, accepted signal and literal in order. |
| `canonical` | Return the canonical JSON **text** of input as a string. Compare exact UTF-8, index and UTF-16 order and shortest decimal spelling; ordinary frame property order is immaterial. |
| `fail` | Send `failed` with `ERROR`, no result or stack. |
| `burst` | For each integer in `input.logs` log that many ASCII `x` characters. Return `input.tail` copies of `x`. Use compact unpadded UTF-8 to hit exact limits. |
| `pause` | On `expire`, observe `deadlineUnixMs`, no logs, then `deadline-exceeded` with `EXPIRY`. Otherwise log `ready` (append 65,536 `x` for `pressure`), accept one matching cancel, log `cleanup`, then `cancelled` with the exact reason. No success after cancel. |
| `write` | Log `before`; hold while `hold-before` exists. Append and sync one `{"attemptId":T,"value":"post"}` line to `destination`. If `hold-after` exists, start a live same-group helper and sync `{"pid":PID}` to `helper`. Log `after`; hold while gated. Ungated, return `"posted"`. |

The judge waits for kernel consumption between individual bytes, sends
coalesced and split cancel frames and withholds pipe reads under measured
capacity pressure, also during cancel. Compare file output through final
size after group exit. Use independent five-second monotonic exercise and
cleanup bounds. Observe leader exit without reaping, reject surviving
helpers even with perfect stdout, stop the group, reap adopted children,
then remove scratch. At each named write cut observe the log and exact
receipt count, kill the group while the judge lives, require no terminal,
no second entry and zero/one writes respectively. Both are uncertain.

Generate large inputs only in memory. Exercise frame sizes, log and frame
counts, canonical log and raw stdout totals at `n−1`, `n` and `n+1`.
Oversized outputs and raw JSON space padding are judge controls;
never require a normal SDK to emit illegal bytes. Check selected-request
overflow before dispatch, 64 authored levels independently of the outer
128, and feed every raw rejection vector directly in `start.input`.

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
