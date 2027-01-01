# Registered Marginal check: protocol 2

First registered layout for the [Marginal pilot](marginal.md). It is a
single trusted operator's locked `marginal-intelligence` binary. The
operator supplies an approved pair of Cargo files, never a remote command
or an arbitrary pattern. Keep protocol 1 unchanged.

## Wire contract

- Portable host JSON is the v1 shape with `schemaVersion: 2`, `builds: false`
  and **one additional top-level** `project` object. Host config.json is the
  usual service subset plus that same `project`. Never put it in `profile`.
- Exact project shape (lowercase SHA-256 over original bytes):
  `{"package":"marginal-intelligence","bin":"mi","manifest":"<Cargo.toml hash>","lock":"<Cargo.lock hash>"}`.
  This tuple and the immutable versioned recipe identify the registration.
  No missing, null, duplicate or extra fields. No builds or downgrade.
- Greeting as v1 except `protocol: 2`, top-level `project`, `recipe` set to
  `marginal-intelligence/mi-check-v2`, `recipes` containing just that string.
  Before source, compare the entire greeting with the pinned profile.
- Plan/request as v1 with top-level `project`, that recipe and
  `policy: "operator-dispatch/registered-source-v2"`. Packet, recording
  receipt, control requests, diagnostic and hashing rules unchanged.
- Check receipt as v1 with `kind: "wharfie.builder.check.v2"` and one
  additional `project` object. All other receipt rules remain (including
  `reused_dependency` for a seeded check). Client JSON event envelopes
  and CLI remain schemaVersion 1 for both protocols.
- A full accepting service atomically records a terminal `busy` row for a
  valid new submission (normal fields, `deadline: 0`, fresh attempt,
  `releases: 1`, `outcome: null`; empty diagnostics on inspect or cancel,
  never a check receipt). Persist no packet. Same-ID replay, cancel and
  inspection see the same row, never a new admission. Native check exits 1.
- If SSH preflight refuses a new check after `recorded`, v2 exits 3
  instead of v1's 1. Recover by the original ID in either case.
  Otherwise retain the v1 uncertainty, recovery and cancellation rules.
- New submissions use the native ten-minute expiry. The worker permits up
  to 15 seconds of positive clock skew and rejects longer requests before
  reservation, including when full. A host lease may close admissions earlier.

## Fixed recipe

Use the [Cargo command](marginal.md#register-marginal-itself) with default
root features (no root `resident` or `mcp` flag). `mcp` is enabled on the
resident dependency in the approved manifest. Require the two Cargo files,
`dispatcher/src/main.rs`, and `dispatcher/crew.example.json` (the only
asset). Allow additional nonignored Rust modules under `dispatcher/src/`
with the same safe component, suffix, depth and size limits as v1 `src/`.
Do not include `tests/`, `local/`, other assets or `src/app.json`. Reject
unsafe paths, overrides, missing inputs and Cargo digest drift. The worker
validates independently. Prepare locked public dependencies from only the
approved Cargo metadata and a synthetic `dispatcher/src/main.rs`, never an
author's checkout. Select and certify the actual `mi` binary, default
features, output and diagnostics; never use a cached app artifact as proof.

## Optional private timing v1

For a measurement only, pass `WHARFIE_BUILDER_TIMING=1` in the clean native
process environment. Read the sidecars **after process exit**, in the paired
HOME's `.wharfie-builder/ssh-v1`: `timing-plan-DIGEST.json` beside the
approval, `timing-check.json` inside the job. Retry, inspect and cancel
write their own latest file. Files are private, best effort, one per
operation per record. Copy a plan observation immediately if the same
approval might recur. A directory join cannot disambiguate repeated approvals.
There are no extra stdout events or receipt fields.
Join `wharfie.builder.native-timing` schemaVersion 1 to the real result by
submission, attempt when known, `planDigest`, `registrationDigest`,
`requestDigest` and `sourceDigest`. Never treat timings as a result.

The first `diagnostic` span brackets emission, so a reader may see the line
before the span ends. For exactly one mapped error, `diagnosticDigest` is the
lowercase SHA-256 of compact UTF-8 JSON `[code,path,line]`, otherwise null.
Match it to the same field from the intended error in each broken limited-local
edit. Record monotonic `startUs` and elapsed `completionUs` for each local
edit too. Missing diagnostic identity or pair timing leaves qualification pending.

`spans` contains at most 1,024 `[label,startUs,endUs]` intervals since
native entry; `truncated` means partial detail. `elapsedUs` includes result
delivery. `cpuUs` includes reaped descendants (`childCpuUs`), `maxRssBytes`
is the largest single process, and sent/received bytes count protocol
data including LF, not SSH framing. `auth_greeting` includes authentication
and forced-command startup through reading the greeting; `verify_greeting`
checks it. `transfer` ends at pipe close, so remote transport can overlap
`ack`. `submit` and `inspect` enclose their components; `stage` includes
recapture. `approval` measures reading the saved `--plan` approval; a
direct check omits it even if it computed the same digest in the same
second. Use interval unions, never sum nested spans.

On Linux create a builder-owned `0700` directory `timing` under the original
service root to opt in separately. Collect `ATTEMPT-{admit,execute}.json`
privately after settlement. Publication is atomic and best effort; the
execute file can appear shortly **after** the terminal reply. The two
fixed timing markers do not count against the 4 MiB Cargo output limit.
`wharfie.builder.worker-timing` schemaVersion 1
uses monotonic `pointsUs` on one `boot`; join on attempt, submission,
request and source hashes. No cross-machine timestamp subtraction.
`dependencies` through `cargo` includes the private Cargo copy, metadata
and optional seed extraction. `cargoFinished` is observed at Cargo's JSON
finish, `detached` after the attached CLI exits, `removed` after confirmed
removal. Only `settled` follows source cleanup and committed release.
Interrupted attempts may lack observations. Remove collected sidecars and
the opt-in directory after the trial. Keep IDs opaque. Never collect raw
SSH debug logs, compiler output, paths or credentials in timing files.
See [registered native trials](latency/native.md) for the dispatcher join,
clock boundaries, reference workload and compute allocation.
