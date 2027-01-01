# Portable v1 · Blood activity guard

[#528](https://github.com/wharfie/wharfie/issues/528) implements the
[ordinary M1 activity process contract](../../../conformance/v1/interfaces.md#entry-and-supervision)
on Linux glibc x64. [The library](lib) supervises one trusted external
handler and verifies its evidence. Only the
[#496 worker](https://github.com/wharfie/wharfie/issues/496) can authorize
release or commit a decision. The standalone consumers have no store.

## Worker integration

Stage `guard/lib` (including `linux.c`), [stage/lib](../stage/lib) and
[codec/lib](../codec/lib) as Blood workspace members. Allow FFI on every
dependency edge to `guard` and `stage`, as in the [probe manifest](probe/package.blood).
Provide `guard.Os` and `stage.Files`. Call **`guard.bootstrap()` first**
in the trusted executable, before argument parsing, operator output or
reading control settings. It recognizes a private re-exec by `argv[0]`.
The normal path returns immediately. Keep the handler in its own executable.

Use a single-threaded, single-slot worker with exclusive ownership of its
child tree. Do not copy the `Handle`, fork unrelated children or install
another waiter. Preparation sets `SIGCHLD` to default, ignores `SIGPIPE`
and makes the owner a subreaper for the lifetime of the process.

1. Use [stage admission](../stage/README.md#admission) and check
   `guard.settings()?` before acquisition. The only activity setting is
   `WHARFIE_SETTING_WITNESS`, an absolute, owned 0700 directory without
   symlink traversal. The caller binds this directory for the trial.
2. After acquisition and acknowledgement, call
   `guard.prepare(app, spool, settings)?` outside the database writer.
   Supply an authenticated, private 0700 directory under the bound root.
   The worker must provision it after store publication and account for
   it on authenticated reopen. Neither the directory nor its contents
   establish store ownership. The probes use a fresh disposable root.
3. At `prepared` the **guard** has acknowledged readiness. Revalidate with
   `guard.check(h)?` after the pause, immediately before claim. On failure,
   abort with `guard.cleanup(mut h)` and leave the work ready. Claim and
   persist the exact start under the current fence. Use `start_body(start)?`
   for the canonical body and `start_digest(start)?` for its redacted digest.
   Resolve IDs, generation, selected input, caller and fence from the ledger.
4. **After durable STARTED**, `guard.bind(mut h, start)?` frames and seals
   that same value off-channel, checks revision and remeasures the stage.
   Under a short writer, recheck authority, session, epoch, head, attempt,
   generation, fence and start. Only if current, call `guard.release(mut h)`
   once. This is the nonblocking permission write. Drop the writer immediately.
   A false return, interrupted caller or ambiguous send never permits retry.
5. With no writer held, `guard.collect(mut h)` joins the guard and checks
   its receipt and original bytes. Only `report.verified is .Some(proof)`
   is a candidate for settlement. Recheck the live fence in the outcome
   transaction. Commit `report.bytes`, `report.observed`, integrity bindings
   and the decision together. Preserve the exact `proof.terminal`, including
   valid `failed` and `protocol-failed`. A missing proof after STARTED means
   uncertainty. The current authority handles abandonment. A stale reporter
   cannot write, and recovery must never adopt a loose result.
6. After the commit and any authorized capture, call `guard.cleanup(mut h)`.
   Also arrange cleanup on every early return, outside any writer. It can
   block to finish supervision. Require success before acknowledging cleanup.
   If safe removal cannot be established, preserve the files for inspection.
   A later read must validate the **committed** evidence and its bindings,
   including `guard.verify(expected, bytes, observed)?` against the independently
   resolved complete start. Never use the temporary source for readback.

[Owner](lib/owner.blood) and [collection](lib/collect.blood) define the API.
The [plain consumer](plain/main.blood) supplies a fixture start and attempts
a duplicate release to test refusal. Its `ready` line represents the worker
acknowledgement, **before** preparation. No fixture marker proves a commit.

## Physical boundaries

* Preparation has a 60 s monotonic budget. The owner creates an exclusive
  random directory and 0600 `frames`, checks user xattr support, and seals
  the `stage.recheck` bytes and launch parameters in separate memfds.
  [The guard](lib/child.blood) re-execs the engine with an empty environment,
  a new session, `/dev/null` stdio and only its reserved descriptors. It checks
  the sealed image digest, sets up pipes, subreaping and fresh scratch, then
  writes `R` on fd 9. No app process exists yet. EOF on fd 8 before release
  aborts the preparation, including after owner death.
* Observe the owner's **accepted write** to the pipe read on guard fd 8.
  The first eight bytes are big-endian `CLOCK_MONOTONIC` nanoseconds sampled
  immediately before the write. `F_SEAL_SEAL` consumes the right to send.
  Launch follows permission: `execveat(AT_EMPTY_PATH)` on the sealed image,
  absolute staged handler name as `argv[0]`, no arguments, only activity
  mode and witness setting, new process group, private 0700 cwd, umask 077,
  blocking pipes on 0/1 and null stderr. The guard independently supervises
  through owner death. It never opens the ledger.
* [The pump](lib/supervise.blood) counts actual accepted start bytes and
  drains stdout concurrently. The 60 s exercise clock starts at release.
  Stalled writes, incomplete frames and terminal-to-exit each have 5 s.
  Invalid traffic closes input immediately and stops parsing. Continue
  draining for evidence. Cooperative exit, TERM at 200 ms for a live
  leader, escalation to group KILL at 400 ms, waits and EOF share the same
  5 s shutdown budget. An already exited leader remains pinned with
  `waitid(WNOWAIT)` through the last group signal to stop surviving helpers.
* Reserve the final second for fallback. Confirm leader status, `ECHILD`,
  absent process group and EOF. A missed deadline stays missed. On failure
  [sweep current direct children](lib/reap.blood), including new adoptions.
  The owner allows 66 s from release for the complete guard receipt, then
  a dedicated secondary wait and a separate adoption sweep (2 s each).
  A bounded last sweep can collect late statuses. It cannot restore proof.
  Never signal a reaped child. Keep the guard status distinct from adopted
  children even when the dedicated waits expire.

## Evidence

`frames` holds the actual accepted start prefix followed by stdout, with
the original four-byte lengths. The guard syncs a JSON receipt as
`user.wharfie.guard` on this inode and sends its SHA-256 over fd 9. The
owner checks this independent receipt, the pinned linked file and the
sealed start. After owner death the original source stays private. Protect
it like a credential: it contains the fence. Never log or export raw bytes.

`sent`, `received`, `sha256` and `truncated` describe the retained stream.
`status` is the raw leader wait status. `stdoutEnded`, `groupExited`, `empty`,
`adopted`, `killed` and `signalled` record physical observations. `released`,
`exit` (leader peek), `eof`, `rejected`, `term`, `kill`, `groupAt` and
`shutdownBy` are decimal strings of monotonic ns; zero means unobserved.
`termResult` and `killResult` apply only with the corresponding timestamp.
`ended` and `group` are confirmations for verification. `eligible` alone
never grants settlement. Scratch cleanup is separate from transcript removal.

[Verification](lib/protocol.blood) enforces 1..1,048,576-byte bodies,
at most 256 logs / 8 MiB canonical log bodies and independently 257 component
frames / 9 MiB raw bodies. Prefixes and the start are outside those two
totals. After rejection retention is bounded; excess bytes are counted and
discarded, and truncation disqualifies the result. A valid foreign transcript
is distinguished from malformed data only after validating its own sequence,
attempt and terminal through EOF. The three digest fields follow
[Observation 1](../../../conformance/v1/observations.md). The verifier cannot
authenticate caller-supplied exit assertions or a store on its own.

## Observation and hosted proof

Build the release library with [lib/direct.blood](lib/direct.blood).
For instrumentation **replace** it with [observe/direct.blood](observe/direct.blood)
in a disposable build. Before the release fence, `arm(mut h, boundary)?`
selects `released`, `mid-header` or `withhold-exit`. The ninth token byte
selects full, zero, two-byte or unconfirmed delivery. Outside the writer
require `await_cut(h)` before reporting the hit. Interrupted starts cannot
resume. Withholding changes only settlement confirmation. For a matching
committed successful capture, `capture(mut h)?` rereads the linked original
once, bounded to 2,097,160 bytes. The worker owns the [keyed exchange](../../../conformance/v1/driver/ENGINE.md#instrumented-program-only),
10 s control watchdog and cleanup acknowledgement.

Use the [Blood guard workflow](../../../.github/workflows/blood-guard.yml)
on a branch push or PR head. Check the source SHA, reviewed trees, runner,
verified Blood 0.0.30 toolchain, Go version, witness source and executable
hashes, driver and bundle digests in the same job. It stages only libraries
and the plain caller before adding observation code. No generated binaries
or private transcripts are checked in or uploaded.

| Control | Independent check |
| --- | --- |
| [verify.py](verify.py) | Raw readback, missing exit facts, foreign starts, failure shapes, exact log and raw limits. |
| [live.py](live.py) | Locked external [handler](../../../conformance/v1/driver/witness.go), capture, verify, large start, all 21 linked variants on both builds, including pressure, one-write request pairs and no effects. |
| [cuts.py](cuts.py) | Preclaim abort and replacement, sealed launch, death at delivery cuts, real capture arm ignored vs consumed, nested scratch cleanup, withheld exit and two real 60 s watchdogs. |
| [limits.py](limits.py) | Held-open request alone, terminal hang, blocked start, incomplete header and five full-size logs. [Additional senders](fixtures/control.go) are separate from the driver witness. |
| [reaping.py](reaping.py) | Delayed zero exit, late waits, missing EOF, changed evidence, guard death, pending helper with live and dead owner. [Fault copies](fixtures/faults.py) shorten only the primary owner wait and add pause sites, or provoke real `EINVAL` on group KILL. |

This requires procfs, `openat2`, executable memfds, seals, `close_range`,
user xattrs and local filesystem sync. Trusted handlers must stay in their
group. Scratch traversal never follows links and is bounded to 32 levels
and 4,096 entries. A descheduled process or blocked kernel operation can
miss a deadline; failed confirmation blocks settlement. The probes cover
physical behavior only. Public commands, store layout, dispatch fencing,
timer replay, recovery, committed verification and full driver runs belong
to #496; paired qualification belongs to #500.
