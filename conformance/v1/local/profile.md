# Inputs, identity and durable observations

## Local descriptor 2

Use the [descriptor 1 schema](../descriptor.schema.json) and
[semantic checks](../README.md#descriptor-01) **with exactly these substitutions**
for `local.v1`. Revalidate independently at build and engine entry. Closed
records, all fields required except where explicitly optional.

* `descriptorVersion:2`; in `contract`, `profile:"local.v1"`,
  `capabilities:["linear","signals","timer","unsafe-activity"]`,
  `operatorVersion:2`, `processVersion:2`, `protocolVersion:1`.
  The staged proof retains the three roles, empty interpreter prefix and
  witness setting. No author-supplied settings values or live dependencies.
* Add `contract.writerGroups`, an object mapping zero or more **declared**
  activity IDs to logical group IDs. Omission of a key means no declared
  exclusion. All ordinary handlers are unsafe after `STARTED`, grouped or not.
* Add step `{id,kind:"signal"}`; `id` names the wait. An activity step only
  may add `timeoutMs` (positive safe integer). Keep the three selectors
  exactly. Select one entire rehashed value, including null. A forward or
  self reference, another workflow's step, duplicate ID, extra selector
  key, dynamic input, `workloads`, timeout on a wait or missing group binding
  target is `DESCRIPTOR` before any app load or store creation. Reject
  unsupported capabilities; never translate by discarding fields.
* Use [M1 process isolation](../interfaces.md#process) for each role. Invoke
  the pure mapper once per creation call, including repeats, with the exact
  suffix after `--`; one reply `{processVersion:2,input,caller:{metadata}}`
  where metadata is an authored object, then EOF and exit 0. Test mapper
  accepts one token `a` or `b`, returning that string with empty
  metadata; `nil` returns null with empty metadata; `meta` returns `"a"` with
  `{"m":1}`. Other input including `bad` exits 2 with no reply.
  No settings, activity initialization or input file access. For large tests
  give the mapper a short recipe key in a separately locked fixture.
* [Process schema 1](../process.schema.json) activity branch still applies,
  replacing only the fixture-specific empty `caller` constraint by the exact
  mapped `caller` above. Require the exact selected input, current attempt,
  IDs, fence and timed/untimed deadline presence, in addition to shape.
  [Activity Protocol v1](../../../docs/architecture/decisions/0010-versioned-activity-attempt-protocol.md)
  already separates caller metadata from runtime identity. No new frame type.

## Locks and IDs

Use [codec-01](../README.md#codec-01) before interpreting **any** JSON, including
object keys and nested options. No native parser rounding, collapsing duplicate
keys, Unicode normalization or implicit defaults. See [limits](limits.md).
For [accepted.raw](accepted.raw) split each LF line at the first ASCII space:
input bytes → canonical bytes; for [rejected.raw](rejected.raw), reason then
input. Exclude those delimiters from the tokens, but hash exact fixture files
including delimiters for the bundle. Also require every
[M1 rejection](../vectors/reject) verbatim (in particular `22 c3 28 22 0a`).
On **both** builds require all 14 to fail decoding and the raw literal
selector probes to fail `DESCRIPTOR` with a matching pin. Test BOM also at
document start. Use `exponent.raw`
(`1e20` + LF) and `exponent-upper.raw` (`1e21` + LF) in addition to the
local token `1e21` without LF. Both magnitudes are unsafe integers
**before** upper-cutover formatting. `1e-7` and `0.000001` straddle the
lower cutover and are valid.

For `order`, [order-equivalent](../vectors/order-equivalent.raw) and
`escapes` keep the input LF. The 131-byte equivalent uses `0.10`, `10e-8`,
`1.00e-6` and `9007199254740991.0`. Follow it with the separate literal
`[1.0,1e2,1.50]` **without** LF. Pin each complete descriptor with the
verbatim literal; all four must reach `NOT_FOUND` on an absent run.
Also keep the embedded `{}[]` + LF refusal. Separately check the **valid**
canonical staged descriptor with its original selector and actual locks
(`NOT_FOUND`), then append `[]` directly, no LF. Pin the concatenation:
`DESCRIPTOR`, empty stdout, no app or store access. Reusing the first pin
tests `INTEGRITY` instead. Apply both trailing checks to local descriptor 2
as well as M1 descriptor 1.

Within those M1 cells also run instrumented `canonical` on the raw
values, before schema checks. One unsigned four-byte big-endian length,
1..1,048,576 body bytes, EOF each way on success. Require exit 0, empty
stderr and exact framed bytes: [line 12](../vectors/canonical.raw) for
both order files, `[1,100,1.5]` for the extra literal, line 13 for
`escapes`. Strip **only** the answer LF. All 14 raw negatives and the
complete descriptor followed by `[]` require exit 2 and both streams
empty. Keep private `decode` depth checks separate. No private invocation
on release. Use these positive spellings and all raw refusals at every
[local value boundary](limits.md), including signal replay by canonical
value. The top-level document probe is additional to token substitution.

[descriptor.raw](descriptor.raw) is a synthetic identity input, not a launch
manifest: as in M1 each lock or payload hashes its role name in ASCII plus LF.
For actual staging, seal a private regular-file snapshot without links,
unstable reads or paths escaping the snapshot. Take each `inputs` hash over
the exact canonical bytes of a target-free lock:

```text
{schemaVersion:1,role,policy,entries:[{path,bytes,sha256},…]}
```

`role` is the field name. `policy` is the SHA-256 of the exact versioned
interpretation/build rules for this role, including any code generator.
Each path is a unique root-relative UTF-8 slash path (no empty, dot, parent,
backslash or NUL segments); sort by unsigned UTF-8 path bytes. Lengths are
nonnegative safe bytes; hashes lowercase 64 hex. Bind handler sources and
all behavior assets in `source`, resolved dependencies and lockfiles in
`dependencies`, selected engine, guard, language runtime sources and wire
rules in `runtime`, loader and bootstrap sources in `loader`. Empty
dependencies still have a lock. Include transitive inputs; reject missing,
shadowed, unlocked or off-snapshot code. Verify closure and actual bytes
against independently trusted build inputs, not the descriptor alone.

### Fixed lock exercise

Use [policy.raw](policy.raw) without the final LF as the exact interpretation
document for **all four roles** of a second, sealed `paper` example.
This fixture reads the `entry` followed by the listed `assets` as exact
UTF-8 files ending in LF; `generator:null` means no generated inputs.
No dependency resolution, discovery, links or target fields. Use the
following independent inventory (file contents are the ASCII word plus
one LF). Build one canonical lock per role, including empty `entries`.

| Role | Path → contents |
| --- | --- |
| source | `main` → `source`, `text/` + U+E000 → `alpha`, `text/` + U+10000 → `bravo` |
| dependencies | none |
| runtime | `guard` → `runtime` |
| loader | `bootstrap` → `loader` |

After the common `text/` bytes, `ee 80 80` **precedes** `f0 90 80 80`.
Sorting paths as JSON keys places `d800 dc00` before `e000` and must
fail the fixture's `path-order` check (judge assertion `lock-link`) even
with matching hashes. Reject an extra or omitted
asset, repeated/escaping path, changed byte count or policy, target field,
or a trailing LF in a hashed lock. [locks.raw](locks.raw) fixes the four
answers in table order: lowercase SHA-256, space, exact canonical lock
bytes, LF delimiter. No domain or delimiter in either policy or lock hash.
Substitute the four digests together for the four `inputs` fields in
`descriptor.raw`, retaining `algorithm`. Require revision
`wrv1_Fh3VBT0Hzffz1wS5fDxYJGP9jgps6Uvp-pdQ6ND7-PM` and `publish` plan
`wfp_eFSM30RwRKD10mT7hT2C5obuFS6zYKp7pqiuoIN8NDQ`. This is an additional
identity exercise; never replace the original synthetic vectors or infer
executable support.

### Identity domains

Version the portable revision preimage separately from ADR 0008's
`wharfie:revision:v1` and Cargo's `wharfie:native-executable-revision:v1`.
Require explicit `revisionScheme:"wharfie:portable-revision:v1"` and bind it
in stage, store and retained history. **No scheme detection by prefix.**
SHA-256 input is UTF-8 domain, exactly one NUL byte, canonical UTF-8 JSON,
no LF. Compare lowercase hex and `prefix` concatenated with unpadded base64url
of the **raw** 32 bytes (43 ASCII characters, zero spare bits). The table
prefix includes `_`. A prefix or length check alone is insufficient.

| Identity | Prefix | Domain | Exact preimage fields |
| --- | --- | --- | --- |
| revision | `wrv1_` | `wharfie:portable-revision:v1` | `{kind:"portableRevision",schemaVersion:1,descriptorVersion,engine,contract,inputs}` |
| plan | `wfp_` | `wharfie:workflow-plan:v1` | `{kind:"workflowPlan",schemaVersion:1,appId,revisionId,workflowId,definition}` |
| workflow run | `wfr_` | `wharfie:workflow-run:v1` | `{appId,idempotencyKey:name}` |
| continuation | `wfc_` | `wharfie:workflow-continuation:v1` | X = `{planId,runId,stepId,stepIndex}` |
| timer | `wft_` | `wharfie:workflow-timer:v1` | X |
| signal wait | `wfs_` | `wharfie:workflow-signal-wait:v1` | X |
| workflow invocation | `wfi_` | `wharfie:workflow-invocation:v1` | `{runId,continuationId,stepId,stepIndex,activityId}` |
| direct run | `wfr_` | `wharfie:portable-activity-run:v1` | `{appId,idempotencyKey:name}` |
| direct invocation | `wfi_` | `wharfie:portable-activity-invocation:v1` | `{runId,revisionId,activityId}` |
| either attempt | `wla_` | `wharfie:execution-ledger-attempt:v10` | `{runId,invocationId,generation}` |

See [vectors.raw](vectors.raw): one LF-delimited row per answer, first four
ASCII spaces separate name, domain, digest, ID and exact preimage. Use plan
`publish` (definition is the whole workflows entry), name `print`, zero-based
steps. `write` invokes **save**. Direct `save` uses name `single`; its second
generation follows a proven unstarted claim. Validate [all M1 rows](../vectors/ids.json)
too. Refuse domain swaps, padded IDs, changed ordinals, sibling outputs,
generation zero/reuse, stale generation or changed request under a matching
run ID. Never use a digest match to skip checking scope, contents or authority.
Keep the [M1 identity anchors](../README.md#identity-trial-anchors) separate:
each single edit rotates rows 1, 2 and 4–11; signing rotates none. For
`swapped-domain`, `sibling-step` and `stale-generation` check the vector
and the [real retained link](../README.md#retained-link-probes) on a fresh
copy each time. No snapshot, output 6 `INTEGRITY` with empty stdout;
compare the corrupt copy, clean source and journals directly for no writes.

Change one lock, asset, engine, timeout or writer binding: revision **and**
plan rotate; run keyed by app/name does not. Change signing only: revision
stays; final byte digest and `waf1_` plus base64url digest change. Require a
separate trusted record binding actual final engine and handler bytes, lengths,
loader/runtime, toolchain, target, engine, descriptor bytes and revision.
For Linux staging use the [M1 paths](../interfaces.md#root-01-and-consent-01)
and require `WHARFIE_PORTABLE_DESCRIPTOR_SHA256` from that trusted record:
64 lowercase hex digits over the exact descriptor including whitespace.
Absent, malformed or stale pin → `INTEGRITY` before decode. A matched
pin over malformed bytes → `DESCRIPTOR`. Check the actual immutable
payloads after decoding; mismatch → `INTEGRITY`. Recheck at launch. Remove
the descriptor, pin and data root variables from every app role.
An installation binds those records to an isolated root
and settings. Neither a copied 0030 path receipt nor a fabricated `nodeVersion`
is evidence. A portable package receipt belongs to `artifact-01`, not M1 or
this staged contract.

## Inherited M1 probes

Use M1 schema 1, the [exact cuts](../schedules.json) and real staged
identities. [peers.py](peers.py) checks synthetic examples of the
cross-channel comparisons. Require independent observations on the
actual builds, including the original private authority and disposition
checks [below](#storage-scheduling-and-cuts).

* **Offline admission.** In `admission-01/conflict-race` label the two
  overlapping processes by their distinct absolute P and Q suffixes before
  launch. Same empty root, workflow and name. Match each argv to its own
  mapper child, single `{processVersion:1,input:{path:P}}` reply (substitute
  Q for the other caller), EOF and clean exit. The fresh READY reply
  (0, `replayed:false`) identifies the
  winner. The other gets 4, empty stdout, `CONFLICT` + LF. Never infer the
  winner from completion order, identical run ID or stored data.
  Compare the winning input to `events[0].body.input`, `receipt.input`
  and `invocations[0].input` **before** generic projection checks. Require
  one admitted READY capture at head 1, IDLE 1, one ACTIVITY row and no
  attempt, dispatch, activity initialization or entry. Accept both
  [winner peers](../observations.md#admission-winner). For `mixed-admission`
  keep the `admission-p` calls, mappers and replies; change only all three
  retained choices to Q throughout. The private rows agree with one another
  but fail first at `admission-winner`. Keep P/P creation plus replay too.
* **Delayed reporter, both builds.** Use real time and the synced
  `hold-entry` gate after capture entry at STARTED head 3. Keep worker
  E=2 and its handler alive. Public takeover at E must reach ACTIVE 3,
  head 4 ABANDONED (`started:true`), BLOCKED/UNCERTAIN **before** removing
  the gate. Require a genuine capture result for A, EOF, exit 0, stopped
  reporter and group, then the old worker's
  post-ack exit 4 `STALE_EPOCH` without a second document. Observe the
  whole 10 s no-retry interval under the replacement, drain and confirm
  unchanged blocked head 4, IDLE 3, empty outputs, null terminal, no
  work or second launch. No private pause, killed owner or manufactured
  failure can substitute for this race.
* **Current reporter, instrumented only.** Use
  [the six stale bindings](../timer-replay-01.md#timer-consumed-01-and-stale-owner-01).
  On a fresh store per trial freeze S through drain, remove the entry
  gate and require genuine A success, EOF, exit 0 and group exit. Pause
  `reporter-ready` before the writer. Submit once, changing **only** the
  attempt, generation, fence, expected head (3 → 2), expected epoch (2 → 1
  with authentic session) or presented session (different valid opaque
  bytes of equal length at epoch 2). Compare private session bytes, never
  a digest. Keep every other binding and the evidence exact.
  In the [synthetic reporter](peers.py) fix the six substitutions to
  the staged verify attempt, generation 2, the fixture's alternate fence,
  head 2, epoch 1 and the fixture's alternate session bytes respectively.
  Compare the entire submitted tuple for that trial, including types.
  Reject head 4, a different same-length substitute, boolean epoch `true`
  and the correct epoch substitution combined with `generation:true`.
  These choices exercise the inherited probes without pinning runtime
  fence or session values.
  `stale-rejected` follows the actual fenced-write refusal. Compare the
  full snapshot and journals: still serving, ACTIVE 2 with unchanged
  session, STARTED **3**, one RECOVERY row, no settlement, timer, extra
  release or entry. Resume the original reporter: exactly one authentic
  commit, `wait-committed` at WAITING 4, sole TIMER due S+L, one capture
  entry total, clean drain at 2.
* **Takeover first, instrumented only.** Hold live E=2 at D, after seeing
  WAITING 4 and eligibility but before the writer. Acquire at D+1 using
  expected epoch 2. Require the flushed epoch-3 receipt and pause at
  `takeover-acquired` **before any scheduling pass**. Neither worker may
  hold a needed lock. Inspect and export ACTIVE 3, fresh session. Resume
  only E at D against unchanged head 4. Require fenced refusal, exit 4
  `STALE_EPOCH`, only the earlier receipt, then reap. Recheck the same
  ACTIVE 3 session, admission, WAITING prefix, original S and D, sole
  TIMER and journals: no fire, verify claim, release or entry. Only now
  release 3 at D+1. Its first pass fires once; F=J=D+1, success at 8,
  `[A(P),T,V]`, drain 3. Include the pause in the original dispatch bound.
  Keep `fire-first` separately: E's committed fire survives takeover;
  verify the [actual fired prefix](limits.md#six-continuation-trials).
* **Private cuts.** Use the [version 1 control socket](../observations.md#cuts-and-judge-controls)
  per instrumented command. Ordered keys, occurrence 1 per boundary, real
  run and acting epoch. Use the capture attempt for reporter and wait
  cuts, null for timer and acquisition. Substitute numeric clock values;
  frame exactly `{hit:key,nowUnixMs,bytes:0}` and release `{clockUnixMs}`.
  Only the `reporter-ready` release adds `inject` equal to that trial's
  name, once. `passes:0` is an observed position, **not** a hit field.
  No session, fence, payload or extra hit. No watchdog reset.
* **Ignored arm.** In release `timer-replay-01/before` only, queue the
  [valid private arm](../observations.md#release-control-probe) before
  the first ordinary worker exec on a fresh full-duplex Unix stream
  socket pair. Set `WHARFIE_TEST_CONTROL_FD` to the inherited fd above 2
  for that worker only. Prefix the canonical UTF-8 body (1..65536 bytes,
  no LF) with its four-byte unsigned big-endian length. Version 1, real
  clock (`null`), occurrence 1 of `capture-before-cleanup`, exact run,
  generation-1 capture attempt and E=2; check against actual acquisition
  and start. A bad key or dummy fd proves nothing.
  Keep the peer open, no release or EOF. Observe worker, aliases and
  descendants externally through reap: no read or peek, wait, response,
  activation, private copy, stall, refusal or fd/environment leak to
  the app. Closing unused fds is fine. Verify the entire frame still
  queued byte-for-byte via a driver-only duplicate after reap. Require
  ordinary capture, WAITING commit and scratch/transcript cleanup before
  `kill-reap`, then the remaining success sequence, original D and timing
  bounds. Only the instrumented 2 s `before` inserts `capture-ack`,
  `release-capture`, `cleanup-ack`. No release control reader or test mode.

## Storage, scheduling and cuts

* Serialize root selection **across engines** before any DB creation.
  Use Linux `flock(LOCK_EX)` on the precreated private root directory
  itself, opened read-only with `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`.
  Check identity and enumerate afresh under lock. Release after stable
  initialization, before admission; this is not the writer lock. Under
  exclusive ownership, bind `{engine,appId,revisionScheme,revisionId,schema}`
  to a private empty root, durably claim initialization, then publish one
  complete matching store. Kill before claim (empty), after claim (only that
  exact owner identity may finish a provably intact partial initialization),
  and after publication (cold reopen). Unknown files, ambiguous interruption,
  Cargo/Node legacy state, unsupported schema or a mismatch in either
  direction: `WRONG_STORE` before mutation, including on adoption/restore.
  Race both engines from empty; one complete owner, one refusal. Reads on
  absence never create a root, lock or DB. Fence legacy producers separately.
* A mutation compares the exact stable active tuple (schema/kind, app,
  coordinator, unique session, epoch, active status) **in the same transaction**,
  plus revision, head, cursor, expected work, generation and private fence
  where applicable. Authority changes compare the entire observed predecessor,
  including version. Absent → first epoch 1; each new session increments
  exactly once; release keeps the epoch. Idle and dead-active differ. Compare
  epoch **and** session, never heartbeat age. Retain stable operation receipts;
  resolve ambiguous commit by strong readback, never by guessing a new owner.
  Late predecessor before takeover: retain that whole commit. After takeover:
  its append, log, terminal and release all fail, even if a helper finishes.
* Preserve the [private authority witness](../observations.md#authority-session).
  Null until first acquisition; thereafter `{state,epoch,sessionDigest}`.
  IDLE clears the digest; ACTIVE/DRAINING bind SHA-256 hex of exact private
  session bytes, unchanged across reads, replay, refusals, ordinary writes,
  death, reopen and drain entry. Require rotation at acquisition/replacement
  even after idle. Compare before and after each refusal **before** takeover.
  In the synthetic case, compare both the replacement and draining digest
  to SHA-256 of the known replacement bytes. Reject even a matching pair
  carrying another session's digest or a boolean.
  Only `{state,epoch}` is public. No app or public digest. Keep private
  start, fence, settlement and original byte bindings after scratch cleanup.
  As in [M1 admission](../observations.md#admission-provenance), bind
  `receipt.admissionEpoch` to ADMITTED and non-null `admissionSessionDigest`
  to the exact admitting session. At offline IDLE 1 the receipt already
  has its digest, the current authority has none, and the subsequent worker
  at 2 has a different one. At live creation match the active pair. Preserve
  it on every reopen, refusal, replay, drain and takeover. Compare stored
  `cursor.disposition` and both invocation and attempt generations with
  the independent fold. Mutate
  only capture generation 1 → 2 at `wait-committed`, PROTOCOL_FAILED → FAILED
  at `inspect-failed`, or the receipt digest to the replacement's at
  `await-terminal`, one at a time. Require `projection` in each M1 probe.
  At each cut the synthetic capture prefix has one claim. Change **both**
  generations to 2, or substitute `true` for either or both generation
  values or for admission epoch 1. Agreement of the copies cannot override
  the original admission and claim.
  Judge `authority-session` independently before generic snapshot equality.
* On both builds preserve `drain-01/interrupted`: refuse takeover 1 at
  IDLE 1/head 1, then takeover 1 and drain 1 at held ACTIVE 2/head 3.
  Each exits 4 `STALE_EPOCH`, empty stdout, unchanged public inspect,
  snapshot, journals and group. Then interrupt the actual DRAINING owner;
  only exact takeover can replace it.
* [Per-run sequence from 1](operator.md#events-and-public-sequences) orders
  facts, never timestamps. Admission stores
  the request, receipt, exact plan if any, private admitting tuple, cursor
  and first activation together. Admission provenance is **not** request
  identity, a physical attempt fence or execution authority. Work is one
  exact locator: READY → ACTIVITY, CLAIMED/STARTED → RECOVERY, waiting
  timer → TIMER with original due, otherwise none. Under the bound app
  compare exactly `{runId,revisionId,head,continuationId,kind,targetId,dueAtUnixMs}`
  with the independent plan and history. Use the current continuation
  (null for direct), invocation for ACTIVITY, attempt for RECOVERY and
  timer ID for TIMER. Only TIMER has non-null due. Refresh head even on
  signal rejection. Returning an unstarted claim to READY restores the
  same invocation at the **new** head. Reject missing, duplicate or
  kind-only rows and mutate each coordinate separately. Signal waits,
  terminals and uncertainty have no work. A stale row cannot dispatch;
  a missing one cannot be replaced by a history scan to authorize work.
* Persist `scheduledAt=S` on entering a timer and `dueAt=S+delayMs` once.
  At due−1, due, due+1 observe no fire, one eligible fire, one eligible fire
  in separate trials. Only the exact waiting timer can commit
  `{scheduledAt,dueAt,firedAt}` with `firedAt >= dueAt`. Replay never
  resets time. Preserve [M1 timing and race controls](../timer-replay-01.md):
  first eligible pass, original D and 10 s watchdog, plus the separate
  real-time test on **both builds and both orders**. O immediately before
  takeover invocation, R at flushed ACK, X at externally observed verify
  exec. With authored delay L require `S+L/2 ≤ O ≤ R ≤ D−L/4` before or
  `O > D` after, and `max(0,D−O) ≤ X−O < L` in both. Use conservative
  monotonic brackets; a kept due time with delayed dispatch still fails.
  The short `publish` identity fixture never replaces these M1 trials.
* Append each terminal or wait consumption atomically with its evidence
  links, output, updated head, cursor, receipt, work and hold change. On
  success either install **one** immediate successor with selected bytes,
  complete, honor a winning cancellation, or record [overflow](limits.md).
  Failure adds no output. No plan recomputation or activity call on read.
* Test `run` and queued `submit` with direct echo of `null` (mapper recipe
  `nil`); `run` and queued `start` on a linear variant: echo workflow input
  `"a"` at `first`, literal `null` at `second`, then the **first** output
  at `third`. Require three starts, prefix `["a",null,"a"]`, final `"a"`.
  Change second to `failed` then `protocol-failed` with
  `{name:"Test",code:"bad",message:"no",details:{n:1}}`. Two starts,
  prefix `["a"]`, exact error, failed second cursor, no third. Repeat on
  reconciliation. A final timer or signal completes with no invocation.
* Kill immediately before and after admission, claim, STARTED, release,
  partial header/body, synced entry, terminal capture, payload staging,
  outcome, timer fire, signal, cancel, reconciliation, takeover and release
  of authority. For each compound transaction abort after each internal
  event, reference, receipt, cursor, work and hold write: recover the
  **old** prefix. After commit before reply recover the **entire new** one;
  exact repeat cannot duplicate it. Fire may commit alone, with just the
  next claim, or with claim and start. Judge the [actual atomic prefix](limits.md#six-continuation-trials)
  in each runtime schedule; exercise all three shapes synthetically.
  A staged payload alone authorizes
  nothing. Cut recovery itself:
  reopen at the actual epoch, take over explicitly if needed, finish only
  unfinished recovery; never abandon a generation twice.
* Contention beyond the bounded wait, full disk, sync failure or hot journal:
  refuse unavailable reads/writes with `IO`; recover under exclusive matching
  ownership. A precommit abort retains old, a confirmed commit new, an
  indeterminate commit requires readback of one complete prefix before any
  further decision. Missing/corrupt payload, locator or required hold:
  `INTEGRITY`, no work or disclosure based on damaged state. Compare
  independently with a stopped verified copy. No clock-based repair.

Use [M1's three observations](../observations.md). For local trials export
also the original request/decision and current projection separately, all
signal decisions (including rejections), timed start and observed arrival,
cancellation binding, abandonment/reconciliation linkage, append-only logs,
group holds and authority/pause transitions. Record actual transaction
boundaries. Supply bounded private chunks from the **same** read snapshot
for large values; verify count, order, complete bytes and hashes. Don't
truncate to fit the M1 reader. Reader transport extension and executable
case inventory are [#494](https://github.com/wharfie/wharfie/issues/494).
