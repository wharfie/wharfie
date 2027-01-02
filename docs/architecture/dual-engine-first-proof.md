# First milestone: recover the same workflow on two engines

[Program plan](dual-engine-plan.md) · [M1 tracker #477](https://github.com/wharfie/wharfie/issues/477) · Proposed work, not a released command reference

The first milestone answers two questions: can Blood implement the durable
path independently, and can a third party tell if **either** engine gets it
wrong? Use staged Linux glibc x64 binaries and a single test handler executable.
Keep the full operator surface, other SDKs and production installers off the
critical path. A successful first proof qualifies only this slice.

## Pull requests in dependency order

Numbers 01–08 refer to tasks M1.01–M1.08, not GitHub pull request numbers.
Review each implementation against the same pinned case bundle.

| Task | Owner | Depends on | Review unit | Done when |
| --- | --- | --- | --- | --- |
| 01 [#484](https://github.com/wharfie/wharfie/issues/484) | Contract | — | Commit `conformance/v1/` draft schemas, profile registry, repository guardrails and `timer-replay-01` below. Define the [verification-only request and result schemas](#evidence-verifier-controls), including acceptance and a named `foreign-attempt` rejection. | Every observation in this slice has an expected value or predicate. Invalid values are raw bytes. Every deferred decision has a blocking case ID. |
| 02 [#486](https://github.com/wharfie/wharfie/issues/486) | Blood | — | Pin and verify the compiler and upstream SQLite, compile on a GitHub Linux runner, link a minimal Blood-only host and exercise SQLite from two processes. | Terminate around a transaction, reopen, prove old-or-new state, contender exclusion, busy timeout and stale epoch rejection. Capture actual compiler, library and target metadata. |
| 03 [#488](https://github.com/wharfie/wharfie/issues/488) | Blood | 02 toolchain pin | Prove supervision separately: child plus helper, partial framed I/O, bounded reads, cooperative cancel, stuck child, parent death and guard cleanup. | No inherited operator secrets, no orphan in the supervised group and no success inferred from a kill. Provide a reproducible blocker for any unsupported primitive. |
| 04 [#491](https://github.com/wharfie/wharfie/issues/491) | Harness | 01 | Add a standalone driver, correct and deliberately faulty command peers, plus a small external mapper and handler with an independent entry journal. Exercise both [verifier controls](#evidence-verifier-controls) with a correct peer and accept-all and reject-all mutants. | Accept valid histories and the correct verifier. Fail the accept-all mutant on the mismatch and the reject-all mutant on the match. Detect duplicate physical entries even with a perfect final reply, reset timers, forged replay flags and two peers returning the same incorrect result. |
| 05 [#493](https://github.com/wharfie/wharfie/issues/493) | Rust | 04 | Adapt the resident's program launch and guard behind `Host`/`Runner`/`Launch`. Add portable commands and a read-only history exporter for tests. | Pass `timer-replay-01`, its negative cases and both [verifier controls](#evidence-verifier-controls) with the production scheduler, fencing and persistence. Existing Rust consumer and identity jobs still pass. |
| 06 [#492](https://github.com/wharfie/wharfie/issues/492) | Blood | 01, 02 | Implement validated descriptor, revision and request identities, root ownership, transactional run history, cursor and indexed work in Blood. | Concurrent starts give one durable request; a changed request conflicts. Stale epochs and wrong roots fail. An interrupted commit cannot expose a partial run. |
| 07 [#496](https://github.com/wharfie/wharfie/issues/496) | Blood | 03, 04, 06 | Implement claim, start, supervisor, completion, timer, explicit takeover, operator and test history exporter in Blood. | Pass the same fixtures and both [verifier controls](#evidence-verifier-controls) without loading a Rust/Node coordinator. A lost started attempt with no evidence blocks. |
| 08 [#500](https://github.com/wharfie/wharfie/issues/500) | Qualification | 05, 07 | Add the two-engine GitHub Actions gate. Stage both engines with the same handler digest, each with its own revision and data root. | Produce one comparison for a single SHA and suite digest, including both [verifier controls](#evidence-verifier-controls) per engine and expected failures of faulty peers. Removing a case or one engine fails the aggregate. |

Start 01 and 02 together. Start 03 from the toolchain commit in 02 without
waiting for SQLite. A failed Blood probe blocks the affected implementation and all
dual-engine claims, not the independent contract work or existing support.
After 08, qualify the remaining mandatory local cases and all five language
adapters under the [program gates](dual-engine-plan.md#release-and-transition).

### Repository guardrails

- Route orchestration changes through the [maintenance rule](dual-engine-plan.md#freeze-and-baseline).
  Teach the [layout inventory](../../scripts/check-layout.js) and language
  checks about `conformance/`, `engines/`, `.blood` and `.go`. Keep malformed
  or spelling-sensitive JSON in `.raw` fixtures, out of the repository-wide
  [JSON formatter](../../package.json). Generate large cases from small recipes.
- The [AWS source snapshot](../../scripts/aws-host-retained-storage-host-preflight-sea-source.js)
  covers the **whole tree**: 38 MiB expanded, 40 MiB tar, 2 MiB per file,
  4,096 entries, regular files only. At `2830ea99` the 1,867 tracked blobs
  already total 32.73 MiB. Track remaining headroom in Actions. Keep compiler,
  SQLite distribution, SDK caches, executables and generated traces outside Git.
  Budget a reviewed snapshot-format or limit change with its boundary tests
  before source growth exhausts the allowance.

## Blood feasibility gate

Use `experiments/blood-runtime/` until the probes pass. A language feature
listed in [Blood's documentation](https://github.com/anomalyco/blood) is a
lead, not proof of a working package. Save each probe's source, exact build
recipe, target, result and smallest failure in GitHub Actions.

| Gate | Evidence required on Linux glibc x64 |
| --- | --- |
| Rebuild | Lock compiler source commit, bootstrap inputs or release archive, hashes, licenses, target, linker flags and SQLite amalgamation. Build twice on clean runners, compare digests and explain any variance. Test a bad download digest. Key caches by the verified lock and target. |
| Relocate | Link the pinned SQLite library into the probe. Inventory dynamic dependencies and CPU/libc requirements. Copy just the executable into a minimal image at the declared libc floor. Run offline without compilers, Node, a Rust resident or a system SQLite installation. |
| Bindings | Use C only for library calls and narrow OS wrappers. Test buffer lifetime, nulls, embedded NULs, partial I/O, error propagation, clock and integer limits. Inspect the link map and shim: ownership, retries, timeouts, SQL transitions and recovery belong in Blood. |
| Storage | Verify actual sync and journal settings, read-only open, bounded lock waits, transactional epoch comparison with the mutation, and backup/reopen. Race two writers and kill one on both sides of commit, ten trials per cut. Every trial must retain exactly the permitted prefix. |
| Supervision | Start trusted guard before release. Test private scratch, descriptor inheritance, restricted environment, pipes and regular files, group signals and reaping. Kill the owner with an incomplete frame, a cooperative child and an unresponsive child with a helper. Never resend a possibly delivered frame. |
| Guard after owner death | Let an already released attempt finish under supervision. Enforce the original deadline or a subsequent cancellation, bound forced cleanup and retain evidence without granting the guard commit authority. Demonstrate that otherwise valid evidence cannot be accepted for reconciliation while the runner's or any supervised helper's exit is unconfirmed. Test this predicate directly; the probe needs no M2 settlement command. |

Require all probes before task 07. Repeat per new compiler, SQLite build and
target. A missing primitive needs an upstream fix, a reviewed thin binding or
a blocked milestone. No Rust/JS helper may make a Wharfie decision for Blood.

## Rust integration gate

The [trait boundary](../../sdk/rust/resident/src/host.rs) alone does not
provide equivalent supervision. [Native startup](../../sdk/rust/resident/src/native.rs)
validates registered handlers in-process, opens its own executable, uses it
for mapping and activities, and rehearses an expired start against it.
Separate the trusted resident/guard from the locked app program. Keep the
native Cargo path. For portable operation validate the descriptor and bytes
without executing the activity program for rehearsal. Use the actual guard,
deadline monitor and evidence verifier with external handlers. Test a changed
executable between verification and launch and a guard surviving its owner.

## `timer-replay-01`

Use a fixture based on [steady-file](../../examples/steady-file/wharfie.app.js).
The handler is independent of the two engines and the five SDKs. Give it
absolute paths to a synthetic input and a test-only append journal. Append
and sync the activity and attempt IDs at entry, before reading the file.
Return the file path, byte count and SHA-256 at
`capture` and both fingerprints at `verify`. The driver computes the expected
values from the bytes `alpha\n` and `bravo\n` (UTF-8, LF). Keep the path
fixed during replacement. The mapper only parses arguments; it must work
after deletion. A matching `stable: false` alone is insufficient.

| Action | Required observation |
| --- | --- |
| Create clean private root. Inspect a missing run. Submit invalid mapper input. | No logical store or run created; no handler markers. |
| Start named workflow `check` with file A while the worker is offline. Discard the successful reply and repeat. Change only the path under the same name. | One run; replay returns its identity. The changed input conflicts, nothing ran. |
| Start one worker with a single slot. Wait for `capture` followed by a committed timer wait. | Exactly one marker. Record run, revision, step, timer ID, `dueAtUnixMs` and observed owner epoch. No started attempt occupies the wait. |
| Kill and reap that owner. Change A to B. Inspect before takeover. Attempt takeover with a wrong epoch, then the exact observed epoch. | The wrong epoch changes nothing. The new epoch advances. The old due time is retained; restart never grants a fresh interval. |
| Wait for completion, then request a drain and confirm the worker stopped. | No early `verify`. Exactly `capture`, `verify`, in order. Two committed starts, each matching a marker. The original and current fingerprints match A and B. No extra entries, pending work or live supervised helpers. |
| Delete the input and repeat the original request. Inspect and request the confirmed output again. | Same run, revision and result, still two markers. The conflict remains a conflict. Inspection does not print the file contents, raw input, result or fence. |

Use a two-second PR fixture and repeat the original 60-second wait before
promotion. Derive the expected due time from the committed observation
that enters the wait plus the declared delay. Run takeover once before it
and once after it. With a controlled clock check eligibility at due − 1 ms,
due and due + 1 ms. With a free slot, require one fire and dispatch within
a ten-second test watchdog after both eligibility and takeover. This bounds
the test, not production latency. Compare the fire and next start times, not
the time of a later inspection. Missing a required ordering fails that trial.

**Separate negative:** use a distinct request name, kill after the first
physical entry and prevent a verified terminal. Let the supervisor account
for the entire process group. After explicit takeover require an `UNCERTAIN`
invocation, a `BLOCKED` run, no successor and no automatic second entry,
even on restart or duplicate submission. The timer scenario's two entries
are not a general exactly-once claim.

### Evidence verifier controls

In test builds only, copy the exact bytes of the engine-written transcript
for the successful `capture` attempt once complete and **before normal
cleanup**. In Rust the [scheduler](../../sdk/rust/resident/src/scheduler.rs)
calls `runner.committed` immediately after commit and the
[native runner](../../sdk/rust/resident/src/native.rs) removes the `.frames`
file. Let cleanup proceed normally. Fail the test on missing, partial or
oversized capture. Never reconstruct the transcript from the ledger, entry
journal or expected data.

Keep one bounded copy in private test storage, out of logs and published
artifacts. Delete it after the controls. Release builds must retain their
existing cleanup, retention and disclosure behavior without a capture hook.

On each engine, exercise the same engine evidence verifier twice with that copy:

1. **Match:** take the separate successful `capture` attempt from the timer
   case. Require acceptance of its complete, ordered transcript through the
   verified terminal against its own exact committed start, attempt ID and
   fence, with the runner and all supervised helpers confirmed stopped.
2. **Mismatch:** present that same transcript against the lost attempt's
   start. Require the named `foreign-attempt` rejection for the binding mismatch.
   Verify that the lost invocation remains `UNCERTAIN` and its run `BLOCKED`,
   with no outcome, successor or repeat entry.

These are verification-only calls. Neither authorizes settlement of the lost
attempt. A missing verifier, unsupported command or blanket rejection fails
M1. The full reconciliation command belongs to M2.

## Decisions for PR 01 and local v1

Freeze the first-proof subset in task 01. These are proposed defaults for
the portable profile. For each discrepancy record the applicable ADR, a
positive case, a rejection case, compatibility impact and a decision before
implementing the affected rule. [M2.01 (#483)](https://github.com/wharfie/wharfie/issues/483)
tracks the resolutions. Unresolved rows block local certification. Do not
change legacy behavior to make a fixture pass.

1. **Descriptor and IDs.** Define a closed schema for app, capabilities,
   role bindings, a finite linear plan, input bindings and locked payloads.
   Use separate versions for the descriptor, wire protocol and suite.
   Include acceptance and rejection vectors for numeric-looking keys,
   non-BMP keys, unsafe numbers, negative zero and duplicate keys. See
   [the existing Rust ordering rules](../../sdk/rust/resident/src/native/ids.rs).
   Check `2`, `10`, `01`, U+10000 versus U+E000, exponent thresholds,
   unpaired surrogates and malformed UTF-8. For valid vectors provide the
   domain, separator, canonical bytes, digest and unpadded base64url ID from
   revision through plan, run, wait, invocation and attempt. Never derive
   expectations by calling a production encoder.
2. **Public operator contract.** Pin argv, exit status, stdout schema, redaction,
   error class, request scope and replay fields for every required operation.
   Distinguish replaying a creation decision from returning the run's current
   state. An operator binding may translate spelling but must not issue retries,
   compute missing answers or inspect a private database. Start from
   [ADR 0028](decisions/0028-versioned-durable-operation-receipts.md) and
   [ADR 0031](decisions/0031-verified-sensitive-run-output.md). The current
   [Rust commands](../../sdk/rust/resident/src/operator.rs) use names and
   different output disclosure rules. Propose `--name`, `worker --takeover EPOCH`,
   redacted `inspect` and `output --confirm-sensitive-output` for
   portable apps. Require exact consent and complete verified data before
   disclosure. Map the blocked run and uncertain invocation of ADR 0019 to
   an explicit portable `UNCERTAIN` status without losing either fact.
3. **Interruption.** Specify the ordering of request persistence, protocol
   delivery, terminal evidence and commit. A cancellation request is not
   proof of delivery or completion. Include terminal-before-delivery,
   cancel-before-deadline, deadline-first, crossed terminal, missing terminal,
   helper still alive and restart. Use the [interruption rules below](#interruption-and-recovery).
4. **Storage identity.** Refuse a mismatched engine, app, selected revision
   or unsupported schema before a write. Test a wrong root in both directions,
   including a root with [legacy Rust state](../../sdk/rust/resident/src/ledger/layout.rs).
   Make fresh-root initialization exclusive, interrupted initialization
   recoverable and read-only absence observable. Retain the existing Rust
   upgrade path separately.
5. **Earliest possible activity side effect.** During attempt preparation
   only trusted launch code may run before the fenced `STARTED` commit.
   Keep ordinary CLI and pre-admission mapping separate; the mapper must
   be side-effect free and safe to repeat. Hold the activity program behind an
   execution barrier: JS imports, Python module initialization, Go `init`
   and native constructors can mutate a destination before the handler
   runs. Use a fixture with a marker in module initialization. Fail the
   launch before the barrier and require zero markers plus unchanged ready
   work. Kill immediately after release and require conservative recovery
   even if no activity frame was received. See the rationale in
   [proposed ADR 0049](decisions/0049-worker-start-before-claim.md).
6. **Observability.** Enumerate each field the public interface exposes.
   For private evidence such as the writer fence, test rejection through
   controlled stale submissions and handler journals, not disclosure through
   `inspect`. Instrumented builds may expose a bounded test-only barrier
   channel. Repeat externally observable cases with uninstrumented binaries.
7. **Limits.** Test limit − 1, limit and limit + 1 in each exact envelope.
   Separate [64 levels of authored payload](../../sdk/rust/resident/src/ledger.rs)
   from 128 levels in a framed JSON document. Propose the [native wire limits](../guides/native-activity-protocol.md#frames)
   for ordinary attempts: 1 MiB per frame, 256 logs / 8 MiB canonical,
   257 stdout frames / 9 MiB raw excluding length prefixes. The [Rust
   transcript limit](../../sdk/rust/resident/src/transcript.rs) counts
   different frames, including the start. Budget effect traffic separately.
8. **Successor failure.** Follow [ADR 0019](decisions/0019-persisted-linear-workflow-continuations.md):
   983,040 bytes for selected input plus caller metadata, separately for
   whole signal output. The current [Rust successor test](../../sdk/rust/apps/tests/native/activities.rs)
   and [64 KiB signal payload cap](../../sdk/rust/resident/src/ledger/signals.rs)
   differ. Reject impossible initial work. On oversized next request or
   timer overflow, atomically retain the successful activity, timer or signal
   output, fail at that cursor with the specified successor error and create
   no successor. Repeat after reconciliation. A large unselected value,
   missing evidence or a storage error cannot trigger this disposition.

### Interruption and recovery

The [existing hosts disagree](../guides/native-activity-protocol.md#interruption)
on crossed terminals and allow 250 ms versus five seconds. Propose five
seconds of cooperative grace on both portable engines. Separate observation
time from ledger commit time and test each order:

| Winner or evidence | Proposed portable rule |
| --- | --- |
| Terminal accepted before host interruption | A verified terminal can commit later. Preserve its outcome. A durable cancellation that wins the continuation race prevents a successor. |
| Host accepts cancel before expiry | Under [Activity Protocol v1](decisions/0010-versioned-activity-attempt-protocol.md), cancellation owns grace even across expiry. The wire permits cleanup logs and a `cancelled` or `protocol-failed` terminal, never a crossed success. |
| Ledger evidence after host `cancel` | Under [ADR 0013](decisions/0013-durable-cancellation-and-evidence-reconciliation.md), `protocol-failed` after `cancel` cannot prove the handler stopped or settle the attempt, even on reconciliation. `cancelled` requires a complete verified transcript matching the exact prior request and host frame. Without a verified outcome, recovery leaves the invocation `UNCERTAIN` and the run `BLOCKED`. |
| Expiry first, including a tie | A later cancel cannot displace expiry. Require `deadline-exceeded` at or after the persisted instant. A kill or expired clock alone leaves no verified terminal. |
| Owner dies | The guard can relay a later cancellation but cannot publish an outcome. Require a request retained on the abandoned attempt and an exact host cancel frame for `cancelled` reconciliation. A request first recorded after uncertainty fences continuation only. Test the different [Rust relay and settlement case](../../sdk/rust/apps/tests/native/interruption.rs) explicitly. |
| Recovered deadline | ADR 0019 excludes it. [Proposed ADR 0043](decisions/0043-workflow-activity-deadlines.md) and [Rust recovery tests](../../sdk/rust/apps/tests/native/interruption.rs) support an extension. Require an explicit decision before enabling it, including proof of observation by abandonment time. A later operator clock cannot suffice. |

Apply `timeoutMs` to timed workflow steps initially. Compute the absolute
instant at durable start, reject overflow and never reset it on replay.
Exercise cancellation against ready work, signal acceptance and timer fire
as well as active work. A change to v1 wire semantics needs a new version.

## Failure schedules

In test builds use a dedicated channel for a named boundary, case, run,
attempt, epoch and occurrence. Pause until released, killed or timed out.
The driver checks the target, injects once, confirms exit or abort, then
reopens normally. Bound every barrier with a monotonic watchdog independent
of the eligibility clock. Release builds ignore test controls; require the
[release control probe](../../conformance/v1/observations.md#release-control-probe).
Use handler acknowledgments, process death and public state to repeat
observable cuts there. Task 08 requires the admission, timer, lost-start
and takeover cuts for the first fixture; the full table gates local v1.

| Cut | Required state after recovery |
| --- | --- |
| Before admission commit / after commit before reply | Absent / one replayable run. Repeat with original and conflicting requests. |
| Before durable start | No activity initialization or entry. Return proven unstarted work to ready, retaining any claimed generation. |
| After `STARTED`, before delivery / partial frame / after entry | On reporter loss without a committed outcome, fence and block unsafe work even with zero markers. Never resend a possibly delivered frame. |
| After terminal or payload staging, before commit | No authoritative outcome or successor. Require verified reconciliation after reporter loss; a loose payload is insufficient. |
| Timer wait committed / timer consumed | Before consumption there is one original wait, even if overdue. After consumption there is one firing and the exact successor or terminal decision. Replay cannot schedule another. |
| During event, output, receipt, cursor or work update / after commit before acknowledgment | Old prefix on abort / one complete transition on commit. No externally visible half-step. Allow a timer and next start in one transaction. Repeat for signal, cancel and reconciliation. |
| Exact takeover against a delayed live owner | A prior commit survives. If takeover wins, stale head, epoch, attempt or fence cannot publish, even if the old child finishes. |
| Recovery itself interrupted | Inspect actual authority. Resume from the last committed epoch. Recovery-only must fence begun work, leave authority idle and dispatch nothing, including unrelated ready work. Repeating cannot abandon twice. |

Also inject contention, full disk, sync failure, a hot journal and corrupt
or missing payload, work index or writer hold. Resolve ambiguous commit by
reading durable state before retry. A queue row alone never authorizes work.

## Existing work to route

Issue references below describe inputs to planning, not new assignments or
claims that every reported bug reproduces at the baseline.

- **JS adapter:** [#447](https://github.com/wharfie/wharfie/issues/447)
  and [#450](https://github.com/wharfie/wharfie/issues/450) supply negative
  cases. Reject an unsupported `workloads` declaration even if its activity
  runs. Force the watchdog timeout with a same-group helper while the owner
  stays alive. Require the helper to exit, or block resolution. Include both
  cases in [JS/TS qualification](https://github.com/wharfie/wharfie/issues/505)
  on each engine. The bridge bugs still need their own proofs.
- **Node maintenance:** investigate [#420](https://github.com/wharfie/wharfie/issues/420)
  under existing recovery guarantees. After a lost takeover reply, replay the
  original request and require a single epoch advance and release. For
  [#448](https://github.com/wharfie/wharfie/issues/448), test key collisions
  and missing-row updates separately. Distinguish an integrity repair from a
  new storage contract before changing behavior.
- **Rust compatibility:** use [#417](https://github.com/wharfie/wharfie/issues/417)
  to test rollback refusal after a retained retry even with an empty queue.
  Never infer reader compatibility from a successful drain.
- **Future coordination:** route [#136](https://github.com/wharfie/wharfie/issues/136)
  to a separate Rust/Blood distributed profile after single-host qualification.
  Reuse the frozen Node proofs as evidence; do not extend Node coordination.
