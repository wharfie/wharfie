# Blood process supervision probe

[#488](https://github.com/wharfie/wharfie/issues/488) asks whether a Blood
guard can finish supervising an already released attempt after its owner
dies. This is a Linux x64 process experiment for
[M1.03](https://github.com/wharfie/wharfie/issues/477#issuecomment-8283957412).
It uses a fresh private directory per attempt and no service or database.

## Reproduce on GitHub Actions

[Blood supervision](../../../.github/workflows/blood-supervision.yml) runs
on process, toolchain or workflow changes targeting `master`. It checks
out the exact PR head or master push SHA on `ubuntu-24.04`. Use the
[verified compiler recipe](../README.md#compiler-handoff) (Blood 0.0.30,
glibc 2.39, Clang and LLD 18.1.3, `-march=x86-64`). From the checkout root
on a fresh runner:

```sh
set -euo pipefail
export HEAD_SHA="$(git rev-parse HEAD)"
tools="$PWD/experiments/blood-runtime/toolchain"
root="$RUNNER_TEMP/blood"
bash "$tools/verify.sh" "$root"
cp -R experiments/blood-runtime/process "$root/process"
cd "$root/process"
bash "$tools/build.sh" "$root" supervision.main "$root/supervisor"
cd "$root"
/usr/bin/python3 -I -B -u process/witness.py ./supervisor | tee trace.jsonl
/usr/bin/python3 -I -B process/verify_trace.py < trace.jsonl
```

Check the job conclusion and the trace together. Expect the checkout and
executable hashes, then **74 cases**: 9 `ELIGIBLE`, 49 `BLOCKED`, 13 with the
owner gone after release and 3 killed before release. The
[independent inventory](verify_trace.py) checks the saved trace's revision
and exact case/outcome counts, including duplicates. Each passing case
records PIDs and counts. `*Mono` times are monotonic milliseconds from
the runner's clock; other timestamps are Unix milliseconds. `status` and
`guardStatus` are raw `waitpid` statuses (9 means SIGKILL, 4352 means exit
17). `notice` is the owner's control write result. `startWrite` records
accepted bytes, last syscall result and fatal errors on the activity pipe.
`cancelWrites` counts real cancel writes and `cancelResult` is the last
return value. `-32` means `EPIPE` on the indicated channel.
`kill` timestamps the final **group signal attempt**, even for an exited
leader. `killResult` is the syscall result or negative errno. The job
retains `trace.jsonl` for seven days. Input, output, cancellation frames and
physical journals stay in disposable test roots.

## Who controls what

- [Owner](main.blood): keep the decision stream, replace stdin and stderr
  with `/dev/null` and close other inherited descriptors. Before forking,
  re-exec `/proc/self/exe` with an empty environment if the initial image
  contains any environment bytes. The driver supplies a synthetic operator
  canary and checks empty `/proc/<pid>/environ` for **both** owner and guard.
  The activity separately checks its single explicit setting after exec.
  Restore `SIGCHLD` to `SIG_DFL` before the first fork. An inherited
  `SIG_IGN` would let Linux auto-reap the guard or leader before observation.
- After readiness, fsync the start frame, rename it to `started`, fsync the
  directory, then release the guard with the original absolute deadline.
  This file models the start barrier; the fenced transaction belongs to the ledger.
- The owner alone writes start to a 4 KiB nonblocking pipe, advancing on short
  writes. `S` confirms the whole write, `A` abandons it. The guard drains
  pending control bytes and EOF again before recording evidence. `A` or owner
  loss without `S` closes stdin; a full reply cannot replace `S`. With `S`,
  keep stdin open for at most one cancel. Never resend start.
- Every live owner path after fork waits for the guard, including failed
  release and `EPIPE`. Sample `waitedMono` after the wait. A status observed
  40 seconds or more after `waitMono` cannot qualify, even with `VX`. Keep
  that status and never signal the reaped PID. If the guard is still live,
  force a stop and allow two seconds to reap. `guardWait` is the primary
  wait result (PID or zero on timeout); `guardSignalled` records the
  owner's signal attempt separately from `guardTimely`.
- `guardRetryMono` starts the secondary wait. `guardSecondWait` records
  its result (−1 when unused). If neither dedicated wait consumed the
  guard, match its pinned PID in both subsequent `waitpid(-1)` passes.
  `guardFallback` records the recovered PID and `guardFallbackCleanup`
  identifies recovery in the extra pass. Keep the guard's raw status in
  `guardStatus`; neither pass counts it as an adopted activity.
- The single-attempt owner is a subreaper. Eligibility requires `ECHILD`
  with no adoptions and `checkedMono < adoptMono + 2000`. If the primary
  pass did not reach `ECHILD`, make up to 256 more nonblocking waits,
  pausing 2 ms on a live child. Recheck direct parentage with
  `waitid(WNOWAIT)` before each signal: killing the leader may expose a
  newly adopted helper. `adopted` counts descendant reaps, `adoptKilled`
  counts their SIGKILL statuses and `adoptCleanup` counts descendant
  reaps in this extra pass.
  `adoptComplete` records eventual `ECHILD`. Cleanup cannot restore
  eligibility.
- [Guard](guard.blood): detach from the owner, give up its decision stream
  before readiness, become a Linux subreaper and create 0700 scratch. Only
  after release, launch the external fixture in a new process group with an
  isolated interpreter, a single setting, protocol streams and discarded
  stderr. `Sent` means a complete cancel write; `cancelDeliveredAt` records
  a decoded frame at the reader. Only zero-byte `EAGAIN` or `EINTR` on a
  nonblocking write within `PIPE_BUF` leaves delivery pending.
- After checking authorization, sample monotonic time (`interruptMono`)
  **before** wall time (`at`). Expiry wins ties. Subtract lateness from the
  five-second grace, down to zero. A scheduling gap can shorten the interval
  measured from the later wall sample; it cannot grant extra time. Check
  both bounds against the monotonic stop and the upper bound against wall
  time. The first interruption stays latched across clock
  changes, retries and owner loss. A terminal caps exit at five seconds from
  frame observation (`terminalMono`), including validation and logging time.
  Each cap can only shorten `stopMono`.
- The watchdog starts at guard receipt (`originMono`). Sample `exitMono`
  immediately after `waitid(WNOWAIT)` observes the leader. Exit at or after
  `stopMono` cannot qualify, even with a valid terminal and status zero.
  On a forced stop send TERM, allow 100 ms, then KILL the group. On normal
  exit KILL remaining helpers too. Keep the leader unreaped through the last
  group signal. Sample `reapMono` just after that attempt and `drainMono` after
  reaping and probing the group. `empty` requires the leader status,
  `ECHILD` and group absence **before** `reapMono + 2000`. A late group
  observation cannot authorize scratch removal or either proof byte.
- Give queued output its own two seconds from `drainMono`, even after a
  reap timeout. Sample `drainedMono` **after** the last read. Only a zero
  read with confirmed exit and `drainedMono < drainMono + 2000` proves
  EOF. A late read retains its bytes but cannot validate a late frame or
  establish EOF. With timely exit but late EOF, only `X` is possible.
  Neither budget extends `stopMono` or the frame acceptance window.
  With the longest watchdog, the budgets through drain total 30 + 0.1 + 2 + 2 =
  34.1 seconds. Cleanup adds at most 64 requested 2 ms pauses. The driver brackets
  injected stops on its own monotonic clock and records `finishedMono`
  after reaping the owner or orphan guard.
- On unconfirmed exit a zero read or `EAGAIN` ends the drain without
  declaring EOF. Before checking the owner channel again, make up to 64
  nonblocking `waitpid` calls including retries. Reap waitable children.
  On zero, discover a fresh direct child, check `waitid(WNOWAIT)` before
  sending SIGKILL, pause 2 ms and try again. Never reuse the old group
  number. `cleanupTarget` and `cleanupSignalMono` identify the last
  successful direct signal. `cleanupReaped`, `cleanupStatus` and
  `cleanupHelperStatus` record this sweep separately from `reaped`, `status`
  and `helperStatus` in the initial phase. `cleanupComplete` means the
  sweep reached `ECHILD`; `cleanupPending` means `waitpid` returned zero
  at least once. Both can be true.
  Both are false when the initial exit proof succeeded and no sweep ran.
  Even a complete sweep leaves `empty=false`, preserves scratch and emits
  neither proof byte. Guard cleanup runs with or without the owner.
  A live owner can inherit children after guard death or exhaustion of
  the bounded pass. The fixture has one leader and at most one helper;
  a child that remains unkillable beyond the bound is outside this proof.
- Save evidence before sending observations to the owner. Remove empty scratch
  only after confirming exit. `V` means valid fixture evidence; `X` means
  confirmed exit. Only a live owner with a successful `S`, both observations,
  timely clean guard exit and timely absence of adopted children can report
  `ELIGIBLE`. This is a precondition for
  settlement, **not** a commit.
- [Wire](wire.blood) accepts just two known JSON bodies per reply (one log
  and a matching terminal), with 4-byte big-endian lengths, a 1 MiB per-frame
  limit and at most 4 KiB per read. A regular file has independent reader and
  writer offsets; an early zero-byte read is provisional. The fixture writes
  sequentially to either kind of stdout. After a rejected frame, stop parsing
  but keep draining raw evidence up to the same 2,097,161-byte ceiling (two
  maximum frames and one trailing byte). This tests transport, not a general
  JSON parser, the full Activity Protocol validator or evidence reconciliation.
  [Accepted ADR 0010](../../../docs/architecture/decisions/0010-versioned-activity-attempt-protocol.md)
  permits cleanup logs across expiry only if cancellation won earlier.
  Otherwise only `deadline-exceeded` is allowed after expiry.
  [ADR 0043](../../../docs/architecture/decisions/0043-workflow-activity-deadlines.md)
  is proposed; it does not change this probe's protocol.
- [Linux bindings](linux.blood) call libc or [single-call ABI adapters](linux.c)
  for pointers, `errno`, variadic calls and native structs. The Python
  [activity](activity.py) supplies observable behavior; the [driver](witness.py)
  injects cuts, checks actual bytes and reaps orphan **guards**. Any leader
  or helper left for the driver to reap fails the case.

## Cancellation authority

[ADR 0013](../../../docs/architecture/decisions/0013-durable-cancellation-and-evidence-reconciliation.md#durable-intent-precedes-physical-delivery)
requires the active attempt owner to receive or reread a committed, fenced
request before signaling the exact attempt with the matching canonical reason.
A failed, conflicting or ambiguous append authorizes no signal. A request
alone does not settle begun work; `CANCELLED` requires matching history and
a complete, revalidated transcript, including the host frame.

Here a second Blood invocation syncs and renames one fixed request, verifies
its bytes and syncs the directory before exposing `authorized`. The guard
checks that latch and rereads the exact frame. These files model ordering.
After owner loss the guard can still relay one authorized frame on this
attempt's pipe. That physical capability grants no new ledger authority,
external cancellation route, right to restart work or settlement power.
A production external command must reach the exact live owner.

## Read the cases

| Cut or control | Required observation |
| --- | --- |
| `unstarted`, `started` | SIGKILL before start or between sync and release. Zero module initializations or entries. Only the second retains a durable start. |
| `fail-file-sync`, `fail-dir-sync`, `expired-release`, `expired-write` | Inject `EBADF` at either start sync or delay release past expiry: no initialization. Delay only the first write: zero bytes. |
| `expired-launch`, `guard-first` | Expire between receipt and fork, or finish a file reply before `S`. Observe real `EPIPE` on `A` or `S`, reap, retain no `V` and report `BLOCKED`. |
| `guard-before`, `guard-death` | Kill the guard before release or with a live leader and helper. Verify blocked settlement, adoption counts, retained scratch and no surviving descendants. |
| `owner-cap` | Stop the guard with `SIGSTOP` before `S`. With only the owner's wait reduced from 40 s to 1.5 s, require `SIGKILL`, two adopted reaps, retained scratch and `BLOCKED`. |
| `owner-cap-gap`, `owner-cap-sweep` | After the owner sends SIGKILL, stop it for 2.05 s across the secondary wait cutoff. Verify the guard is a zombie before and after the cutoff and the activity tree is still live. In the second case also stop before the first adoption poll for 2.05 s. Recover the guard PID and status 9 in the respective fallback pass, count only the two descendants, reach `ECHILD` and report `BLOCKED`. |
| `owner-zombie` | Stop the owner before its first wait check. Allow a timely activity and guard exit, verify the guard zombie before 1.5 s, then resume past the cap. Require no signal, primary timeout, secondary guard status zero, `VX` and `BLOCKED`. |
| `late-guard` | Stop the owner after its loop check but before `waitpid`. Only after 1.55 s allow the activity to reply. Observe a zombie guard before resuming the owner. Require intact frames, `VX`, status zero, no owner signal and `BLOCKED` at the 1.5 s cap. |
| `adopt-gap` | Kill the guard. Stop the owner immediately after it kills the adopted leader. After 2.05 s verify the zombie and live helper are both its children. Require two SIGKILL reaps in the extra pass, `ECHILD`, no proof and `BLOCKED`. |
| `late-owner-empty` | Stop the owner at `ECHILD` after a timely guard exit. Resume after 2.05 s. Even with `VX` and zero adoptions, require `BLOCKED`. |
| `pipe`, `file` | Exact large start under backpressure; fragmented UTF-8 log and terminal; stdin open; one initialization and entry. |
| `ignored-chld` | Launch with `SIGCHLD` ignored. Check default dispositions in owner and guard, leader and helper statuses, and `VX`. |
| `queued-s`, `queued-eof` | Pause before `waitid`. Finish a regular-file reply without waiting for the guard to read `S`. Recover `S` alone or followed by owner EOF; only a live owner may decide. |
| `released`, `partial`, `unacknowledged` | Kill just after release, during a blocked write or after a whole write before notification. Observe zero bytes, a strict prefix or exactly one full frame followed by EOF. No resend or decision. |
| `partial-live` | Hold reads through expiry after a positive write. Require the live owner's `A`, the exact prefix through the blocked offset then EOF, no entry and `BLOCKED`. |
| `start-epipe` | Close stdin after 16 bytes with a measured unread suffix. Require one fatal start write, `A`, no entry or cancel relay despite replay, and TERM at the original expiry grace. Kill and reap the leader and helper; `X` alone. |
| `cancel-epipe` | Close stdin after entry. Publish and replay the exact request with a matching `cancelled` terminal queued. Require one failed cancel write, no host frame or retry, immediate forced cleanup of both processes, retained invalid terminal and `X` alone. |
| `finish`, `between`, `cancel` | Kill after entry or after the guard observed the log. Retain completion or cancellation across expiry without a live decision stream. |
| `full-cancel`, `after-cancel` | Hold 4,096 queued bytes at acknowledgement. Require `EAGAIN`, owner death and one cancel after drain. Separately kill after delivery, repeat the request and require the original grace. |
| `no-drain`, `eintr` | Keep the page full through cancellation grace with no relay. Separately inject one no-byte `EINTR` before the syscall and verify one real delivery. |
| `publication` | Wait for a guard poll while publication is held, kill the publisher and check for no interruption or readable stdin. Retry the same request, then replay after receipt. Require exactly one complete relay. |
| `stale`, `altered` | Check rejection by the publisher and separately by the guard after changing the authorized attempt ID. |
| `crossed`, `deadline`, `late` | Reject success after cancellation or expiry as invalid. A cancel pending on the first post-expiry check loses. Accept a matching deadline terminal. |
| `late-log`, `cleanup-log` | Send the same log after expiry. Reject it unless cancellation already owns grace. |
| `late-zero`, `late-grace` | Pause after a terminal but before `waitid`. Allow exit zero only after watchdog or cancellation grace expires; require `X` alone. |
| `sample-gap` | Park 1.5 s between clock samples at expiry. From the driver's own expiry observation wait 5.2 s, then allow a matching deadline reply and zero exit. Require retained bytes, `X` alone and `BLOCKED`. |
| `cancel-gap`, `terminal-gap` | Park 1.5 s between monotonic and wall samples on cancellation or terminal observation. Independently bracket the pause. Require TERM at the original monotonic stop through +750 ms, even though less than 4.5 s elapses from the wall sample. |
| `leftover`, `unknown`, `unknown-group` | Reap a helper after normal exit. Losing `X` blocks settlement. An inconclusive group check also preserves scratch, even when the driver independently confirms cleanup. |
| `unknown-pipe`, `unknown-file` | Park after the log, queue the terminal, observe a zombie, then release `waitid` with an inconclusive group check. Match both frames byte for byte; no final EOF, `V` or `X`. Keep scratch and report `BLOCKED`. |
| `reap-pipe`, `reap-file`, `reap-file-post` | Stop the guard for 2.05 s after the group signal; verify its zombie before `SIGCONT`. In `reap-file` pause another 1.5 s after the terminal header. Check `/proc` for the reader offset at the first body byte, then require `reapMono + 3550 <= terminalMono < drainMono + 2000`. In `reap-file-post` pause at `capping` after the body read. Require both frames byte for byte, one cleanup reap to `ECHILD`, zero owner adoptions, no EOF or proof, retained scratch and `BLOCKED`. |
| `reap-owner` | Repeat the pipe timeout, reach `capping`, kill the owner and verify the zombie still belongs to the parked guard. Release `resume-cap`. Require exact output, one guard cleanup reap, no inherited activity, retained scratch and no owner proof or decision. |
| `reap-cap` | Repeat with a helper and a two-second watchdog. Confirm both zombies at the stop. Retain both frames but reject the terminal observed after the original cutoff. Require cleanup statuses 0 and 9, no EOF or proof and `BLOCKED`. |
| `pending-helper`, `pending-owner` | Inject signal 65 on Linux x64 for a real `EINVAL` on the last group signal. After the two-second reap window, stop the guard at the first zero `waitpid`. Verify the live helper still belongs to it. In the second case kill the owner and verify its death before resuming. Require a direct guard signal to that helper, cleanup status 9, `cleanupPending=true`, `cleanupComplete=true`, both frames intact, retained scratch and no proof. The live owner adopts zero and reports `BLOCKED`; the killed owner emits no decision. |
| `late-group` | Stop after `ECHILD` but before the group probe for 2.05 s. Despite the clean initial reap and absent group, require exact output, no EOF or proof, retained scratch and `BLOCKED`. |
| `late-read`, `late-eof` | With timely exit, stop for 2.05 s after the last positive pipe read or the zero file read, before accepting the result. Keep both frames exactly; only the second terminal was timely. Require no final EOF, `X` alone and `BLOCKED`. |
| `late-pipe`, `late-file` | Let a zero-exit reply wait past expiry. Reject the late terminal or log respectively, retain the raw suffix (binary tail or entire terminal), and require `X` alone. |
| `oversize`, `truncated`, `trailing`, `nonzero` | Reject an impossible size without waiting for its body, a short body, an extra byte or a nonzero exit. |
| `stuck`, `ignore`, `cap`, `terminal-hang` | Bound cleanup after owner loss, cancellation or a terminal without exit. Count a 1.5 s pause before applying the terminal cap against its budget. A shorter watchdog still wins. |
| `watchdog` | [#450](https://github.com/wharfie/wharfie/issues/450) control: owner alive, 30-second watchdog, 60-second same-group helper. Require both exits and a blocked outcome. |

The driver checks `/proc`, process-group absence and no adopted children
left to reap, including zombies. The envelope is trusted same-user work in
one process group, a responsive kernel and local filesystem. It excludes
detached descendants, hostile code, loss of both supervisors, power loss and
distributed recovery. The watchdog case exercises Blood, not the experimental
Rust/Node bridge.
