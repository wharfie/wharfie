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
and makes the owner a subreaper for the lifetime of the process. The worker
handles its own shutdown signals; the library leaves them alone. The guard
ignores them, so allow it 66 s after a release before sending `SIGKILL`.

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
   once. This performs one nonblocking permission write. In the final 500 ms
   of preparation it also samples the return time and records an in-time
   bound with one `lseek` on the launch memfd. Drop the writer immediately.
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
  random directory, 0600 `frames` and 0700 `scratch`, checks user xattr support,
  and seals the `stage.recheck` bytes and launch parameters in separate memfds.
  For each directory, reserve an fd before `mkdirat` at a private random
  name, pin the result with `O_PATH`, publish without replacement, then
  open for use. A failed read open leaves a pin for rollback. On a partial
  setup, remove only the verified entries that were created. Preserve
  unknown entries, including an unidentifiable directory if pinning fails.
  [The guard](lib/child.blood) re-execs the engine with an empty environment,
  a new session, `/dev/null` stdio and only its reserved descriptors. It checks
  the sealed image digest, sets up pipes and subreaping, and checks the
  pinned scratch (guard fd 11) before writing `R` on fd 9. No app process
  exists yet. Both processes check the original inode, owner, exact mode,
  name and emptiness: at readiness, after the prepared pause, at binding,
  before fork and again in the child before closing the private descriptors.
  Only a zero read on fd 8 proves pre-release EOF, including after owner
  death. At preparation expiry still inspect the queue. Expiry with no token
  and an open sender is inconclusive.
* Observe the owner's **accepted write** to the pipe read on guard fd 8.
  The first eight bytes are big-endian `CLOCK_MONOTONIC` nanoseconds sampled
  immediately before the write. `F_SEAL_SEAL` consumes the right to send.
  The sample and **accepted write** must precede the preparation cutoff.
  The first clock reading after receipt bounds acceptance from above. A gap
  of 500 ms or more cannot prove both watchdog bounds; the guard refuses
  before fork, leaves the source linked and returns a nonzero status.
  For a shorter interval crossing cutoff, require the owner's post-success
  timestamp between the sample and cutoff (exclusive at cutoff). The sealed
  launch memfd (guard fd 5) shares one Linux open file description across
  fork, duplication and exec. After reading the sealed bytes the guard
  resets its position to zero **before** `R`. Only the trusted owner may
  then set the position, once. A timestamp there is evidence about the
  pipe write; it never authorizes launch without the complete token. The
  guard reads the position with `SEEK_CUR` without waiting. If the owner
  dies or stalls between acceptance and publication and receipt is also
  late, timing is unprovable: refuse with 110 and preserve uncertainty.
  Receipt before cutoff needs no owner publication. The guard always uses
  the original receipt bound for the full exercise.
  Launch follows permission: `execveat(AT_EMPTY_PATH)` on the sealed image,
  absolute staged handler name as `argv[0]`, no arguments, only activity
  mode and witness setting, new process group, private 0700 cwd, umask 077,
  blocking pipes on 0/1 and null stderr. The guard independently supervises
  through owner death. It never opens the ledger.
  A shutdown can signal every process of a service at once. From before `R`
  the guard ignores `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGTERM`, `SIGUSR1` and
  `SIGUSR2`, so running work can still finish, or be stopped by the original
  deadline when the owner is gone. Ignored signals survive exec. Just before
  entering the image the child therefore resets **every** signal except KILL
  and STOP to its default and empties the mask. The handler starts the same
  way whatever the guard, the worker or the worker's own parent had set. The
  guard does not shield the handler: a signal sent to it has its usual effect.
  The guard and its child share the position of the sealed image (guard fd 6).
  The guard sets it to zero before fork. The child sets it to one immediately
  before `execveat`, and back to zero if that call returns. Cleanup may remove
  scratch contents only at one, which includes a child killed inside exec.
  Exit status cannot decide this: a handler may also exit 121, the child's
  refusal status. The handler inherits no descriptor for the image and exec
  opens a separate file description, so the handler cannot move the position.
* [The pump](lib/supervise.blood) counts actual accepted start bytes and
  drains stdout concurrently. A held group gets the full 60 s from the
  receipt bound. The watchdog targets TERM 200 ms later, moving it up
  toward sample +60.4 s when necessary, always after the full exercise.
  The [independent observer](../../../conformance/v1/driver/LAUNCH.md#independent-bounds)
  requires first termination by sample +60.5 s and cleanup by sample +65 s.
  Fork and exec never reset either clock. Settlement conservatively
  requires leader exit observed before sample +60 s.
  Stalled writes, incomplete frames and terminal-to-exit each have 5 s.
  Check the previous deadline on return from each nonblocking transfer;
  count the next interval from entry. The actual detection time is separate.
  Invalid traffic closes input immediately and stops parsing. Continue
  draining for evidence. Cooperative exit, TERM for a live leader,
  escalation to group KILL at 400 ms, waits and EOF share the same
  5 s shutdown budget. An already exited leader remains pinned with
  `waitid(WNOWAIT)` through the last group signal to stop surviving helpers.
* Reserve the final second for fallback. Confirm leader status, `ECHILD`,
  absent process group and EOF. A missed deadline stays missed. On failure
  [sweep current direct children](lib/reap.blood), including new adoptions,
  until `ECHILD` or the deadline. Read the entire current child list on
  an idle turn and check direct parentage with `waitid` before signalling.
  Remember every accepted direct KILL until a final wait for that PID.
  A pending first child cannot prevent signals to siblings. Only after the
  deadline spend up to 256 late turns, including child scans.
  Even after a missed deadline, drain queued bytes without parsing or
  waiting for input (at most 256 extra reads, stopping after the transcript
  byte bound). Late observations cannot qualify the attempt.
  The owner allows 66 s from release for the complete guard receipt, then
  a dedicated secondary wait and a separate adoption sweep (2 s each).
  A bounded last sweep can collect late statuses. It cannot restore proof.
  Never signal a reaped child. Keep the guard status distinct from adopted
  children even when the dedicated waits expire.
* On deliberate pre-release abort the owner sets the launch position to
  one before closing the pipe. Only EOF selects this path. The guard exits
  leaving cleanup to the owner, which requires the guard's actual wait and
  `ECHILD` before deletion or acknowledgement. On unmarked EOF the guard
  cleans up independently after owner death. An owner crash before readiness
  or during an explicit abort can leave private residue. Pre-release cleanup
  permits only empty scratch.
* After checking the published scratch binding, atomically rename `scratch`
  without replacement to a fresh random 128-bit name in its private parent.
  Verify that name against the pin **before** clearing contents and again
  before `rmdir`. Never `rmdir` the public name. On mismatch try to restore
  the detached entry without replacement and refuse cleanup credit. Require
  zero links on the original and absence of both names.
  Clearing takes two passes over the detached tree. The first only checks:
  every entry, the limits below and the deadline. Only if the whole tree
  qualifies does the second pass delete, repeating each check as it goes.
  Both share the one shutdown deadline. Entry names are raw bytes, never
  decoded. Open each entry with `openat2(RESOLVE_NO_XDEV)` and
  `O_PATH|O_DIRECTORY|O_NOFOLLOW`. The kernel then refuses any mount, on a
  file or a directory, including a bind mount of the same filesystem that
  `st_dev` cannot reveal. Without `openat2` every entry is refused.
  An application can leave subdirectories without owner access, such as mode
  0500 or 0000. Require our own directory on its parent's filesystem, and
  restore only the missing owner bits through the pin. A refusal can leave
  these bits restored, but in the first pass it deletes nothing. Scratch
  itself must still have exact mode 0700. The owner rechecks the original
  pin and public name. The published `frames` name stays stable through
  capture and unlink, including the [driver's checks](../../../conformance/v1/driver/private_facts.py).
  This requires exclusive control of the private spool: no competing writer
  may enumerate and mutate unpublished names, the detached tree, `frames`
  or its parent during removal. Linux has no inode-conditional `rmdir`.

## Evidence

`frames` holds the actual accepted start prefix followed by stdout, with
the original four-byte lengths. The guard syncs a JSON receipt as
`user.wharfie.guard` on this inode and sends its SHA-256 over fd 9. The
owner checks this independent receipt, the pinned linked file and the
sealed start. After owner death the original source stays private. Protect
it like a credential: it contains the fence. Never log or export raw bytes.

`sent`, `received`, `sha256` and `truncated` describe the retained stream.
`status` is the raw leader wait status. `stdoutEnded`, `groupExited`, `empty`,
`adopted`, `killed` and `signalled` record physical observations. `released`
(token sample), `grantUpper` (guard receipt), `terminalFrom` and `terminalSeen`
(last terminal read), `exit` (leader peek), `eof`, `rejected` (shutdown
anchor), `detected` (first rejection observation), `direct`, `term`, `kill`,
`groupAt` and `shutdownBy` are decimal strings of monotonic ns; zero means
unobserved. `directResult` is the direct leader KILL result on failed group
setup. `termResult` and `killResult` describe group signals. Each result
applies only with its corresponding timestamp; a failed attempt still
sets `forced` on the direct path.
`ended` and `group` are confirmations for verification. `eligible` alone
never grants settlement. Scratch cleanup is separate from transcript removal.

[Verification](lib/protocol.blood) enforces 1..1,048,576-byte bodies,
at most 256 logs / 8 MiB canonical log bodies and independently 257 component
frames / 9 MiB raw bodies. After every log, reserve at least the raw size of
the shortest valid terminal: compact `completed` with the current attempt,
the **next** decimal sequence and `result: 0`. Reject immediately if even
one byte short. Prefixes and the start are outside
those two totals. After rejection retention is bounded; excess bytes are
counted and discarded. `truncated` also covers failed or exhausted final
reads. Require physical EOF separately. A valid foreign transcript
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
| [verify.py](verify.py) | Compare the returned terminal and all three digests. Reject malformed anchors, noncanonical starts, mismatched terminal attempts and missing exit facts before classifying foreign starts. Check failure shapes, exact log and raw limits. |
| [live.py](live.py) | Locked external [handler](../../../conformance/v1/driver/witness.go), capture, verify, large start, all 21 linked variants on both builds, including pressure, one-write request pairs and no effects. |
| [cuts.py](cuts.py) | Preclaim abort and replacement, sealed launch, death at delivery cuts, real capture arm ignored vs consumed, nested scratch cleanup, withheld exit and four real 60 s watchdogs: live owner, dead owner, delayed send and fork, and every process signalled. In the last, TERM kills the owner, the held leader and helper ignore it, and the guard must still kill and reap both by the original deadline. |
| [boundaries.py](boundaries.py) | Queued and late grants, empty pipe at expiry, over-wide bracket, scratch refill between fork and exec, before an exec that returns or before a SIGKILL of the parked child, setup under umask `0777`, substitutions through removal, a link swapped in before the pin or between pin and chmod, both sides of each scratch limit, bind mounts on a directory and a file, all six shutdown signals to worker, guard and handler during normal work, incomplete join, failed group setup, interrupted escalation and evidence retention. [Scratch handlers](fixtures/scratch.go) exit 121 after writing, finish after the signals, or leave raw names, inaccessible directories, outside links, or trees at and just past a limit. The mount control needs `sudo` and fails without it. |
| [limits.py](limits.py) | Held-open request alone, terminal hang, blocked start, header write during a parked read, five full-size logs and raw exhaustion, one byte short and exact fit. [Additional senders](fixtures/control.go) are separate from the driver witness. |
| [reaping.py](reaping.py) | Delayed terminal read and zero exit, queued suffix past shutdown, late waits, missing EOF, changed evidence, guard death, pending helper with live and dead owner. For [129 live helpers](fixtures/children.c), independently time the guard's first `waitid` return showing leader exit through `ECHILD` and group disappearance within five seconds, including a held first exit. |
| [missing.py](missing.py) | Take away one guard per disposable build. Each corresponding control must object, for its stated reason: late joins and group probes, the reserved second, adoption on abort, handler signals (each the guard sets and those only inherited), the guard's own survival with a live and a dead owner, the owner's `SIGCHLD` reset, exec evidence in both directions, raw names, restored modes, no-follow pins in each pass, chmod by pin, mount refusal, the checking pass, and each limit off by one either way. |

The standalone worker probe supplies the complete fixture body on stdin
without an epoch. The driver matches its digest to the sealed start. Return
observers compose at the same syscall stop. `NoRequests` checks the sole
guard transcript against the entire wire. The driver's `attached_exit`
checks the complete receipt on both request pairs and clean completions,
including owner loss and withheld confirmation. Replay the same completion
receipt with the opposite confirmation expectation and require
`guard-exit-evidence` in all three cases. Supplemental pre-exec refusals
trace both token endpoints and require zero handler execs. [Fault copies](fixtures/faults.py)
change one exercise at a time: a shorter preparation or primary owner wait,
a delayed read observation, or real invalid syscall arguments during
directory setup, group setup, exec, shutdown or owner join. An interrupted
`waitid` after TERM must leave time to retry the non-consuming wait
before group KILL and the first consuming wait. If every peek after TERM is
interrupted, require the direct KILL and `ECHILD` within the reserved final
second. An extra child reaped by the owner, before or after release, a late
join or a recorder suffix following an otherwise valid terminal must block
cleanup even with matching counts and digests. Start one owner with every
catchable signal ignored, including the two glibc reserves, and all but
SIGTRAP blocked. Preparation must restore default SIGCHLD. Every handler
exec in every control must have an empty signal mask and nothing ignored.
The fault copies run only in the probe.

This requires procfs, `openat2`, `renameat2(RENAME_NOREPLACE)`, executable memfds, seals, `close_range`,
user xattrs and local filesystem sync. Trusted handlers must stay in their
group. Scratch traversal never follows links and is bounded to 32 levels,
counting scratch itself, and 4,096 entries in the whole tree. **A handler that
leaves more than that, or any mount, blocks its own otherwise valid
completion**: nothing is deleted, no evidence is verified, and the attempt
stays uncertain. Handlers must clean up large scratch trees themselves.
A descheduled process or blocked kernel operation can
miss a deadline; failed confirmation blocks settlement. The probes cover
physical behavior only. Public commands, store layout, dispatch fencing,
timer replay, recovery, committed verification and full driver runs belong
to #496; paired qualification belongs to #500.
