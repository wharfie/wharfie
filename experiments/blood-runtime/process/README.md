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
[verified compiler recipe](../README.md#cold-compiler-check) (Blood 0.0.30,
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
```

Check the job conclusion and the trace together. The first record identifies
the checkout and executable. Each passing case records PIDs, counts and the
owner's decision when present. `*Mono` times are monotonic milliseconds from
the runner's clock; other timestamps are Unix milliseconds. `status` and
`guardStatus` are raw `waitpid` statuses (9 means SIGKILL, 4352 means exit
17). `notice` is the owner's control write result (`-32` means `EPIPE`).
`kill` is the time of the final **group signal**, even for an exited leader. The job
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
  release and `EPIPE`. After 40 seconds force a stop and allow two seconds
  to reap. The single-attempt owner is itself a subreaper: if the guard dies,
  allow two seconds to kill and reap adopted children. Check direct parentage
  with `waitid(WNOWAIT)` before signaling. Adoption blocks settlement and
  cannot replace guard evidence.
- [Guard](guard.blood): detach from the owner, give up its decision stream
  before readiness, become a Linux subreaper and create 0700 scratch. Only
  after release, launch the external fixture in a new process group with an
  isolated interpreter, a single setting, protocol streams and discarded
  stderr. `Sent` means a complete cancel write; `cancelDeliveredAt` records
  a decoded frame at the reader. Only zero-byte `EAGAIN` or `EINTR` on a
  nonblocking write within `PIPE_BUF` leaves delivery pending.
- After checking authorization, sample monotonic time (`interruptMono`)
  **before** wall time (`at`). Expiry wins ties. Subtract lateness from the
  five-second grace, down to zero. A scheduling gap can shorten grace; it
  cannot grant extra time. The first interruption stays latched across clock
  changes, retries and owner loss. A terminal caps exit at five seconds from
  frame observation (`terminalMono`), including validation and logging time.
  Each cap can only shorten `stopMono`.
- The watchdog starts at guard receipt (`originMono`). Sample `exitMono`
  immediately after `waitid(WNOWAIT)` observes the leader. Exit at or after
  `stopMono` cannot qualify, even with a valid terminal and status zero.
  On a forced stop send TERM, allow 100 ms, then KILL the group. On normal
  exit KILL remaining helpers too. Keep the leader unreaped through the last
  signal. Allow two seconds to reap to `ECHILD`, check group absence and
  drain output. If group absence is inconclusive, still drain available
  bytes within that budget. A zero read or `EAGAIN` ends that drain without
  declaring EOF. Keep scratch and emit neither proof byte.
- Save evidence before sending observations to the owner. Remove empty scratch
  only after confirming exit. `V` means valid fixture evidence; `X` means
  confirmed exit. Only a live owner with a successful `S`, both observations
  and a clean guard exit can report `ELIGIBLE`. This is a precondition for
  settlement, **not** a commit.
- [Wire](wire.blood) accepts just two known JSON bodies per reply (one log
  and a matching terminal), with 4-byte big-endian lengths, a 1 MiB per-frame
  limit and at most 4 KiB per read. A regular file has independent reader and
  writer offsets; an early zero-byte read is provisional. The fixture writes
  sequentially to either kind of stdout. This tests transport, not a general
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
| `pipe`, `file` | Exact large start under backpressure; fragmented UTF-8 log and terminal; stdin open; one initialization and entry. |
| `ignored-chld` | Launch with `SIGCHLD` ignored. Check default dispositions in owner and guard, leader and helper statuses, and `VX`. |
| `queued-s`, `queued-eof` | Pause before `waitid`. Finish a regular-file reply without waiting for the guard to read `S`. Recover `S` alone or followed by owner EOF; only a live owner may decide. |
| `released`, `partial`, `unacknowledged` | Kill just after release, during a blocked write or after a whole write before notification. Observe zero bytes, a strict prefix or exactly one full frame followed by EOF. No resend or decision. |
| `partial-live` | Hold reads through expiry after a positive write. Require the live owner's `A`, the exact prefix through the blocked offset then EOF, no entry and `BLOCKED`. |
| `finish`, `between`, `cancel` | Kill after entry or after the guard observed the log. Retain completion or cancellation across expiry without a live decision stream. |
| `full-cancel`, `after-cancel` | Hold 4,096 queued bytes at acknowledgement. Require `EAGAIN`, owner death and one cancel after drain. Separately kill after delivery, repeat the request and require the original grace. |
| `no-drain`, `eintr` | Keep the page full through cancellation grace with no relay. Separately inject one no-byte `EINTR` before the syscall and verify one real delivery. |
| `publication` | Wait for a guard poll while publication is held, kill the publisher and check for no interruption or readable stdin. Retry the same request, then replay after receipt. Require exactly one complete relay. |
| `stale`, `altered` | Check rejection by the publisher and separately by the guard after changing the authorized attempt ID. |
| `crossed`, `deadline`, `late` | Reject success after cancellation or expiry as invalid. A cancel pending on the first post-expiry check loses. Accept a matching deadline terminal. |
| `late-log`, `cleanup-log` | Send the same log after expiry. Reject it unless cancellation already owns grace. |
| `late-zero`, `late-grace` | Pause after a terminal but before `waitid`. Allow exit zero only after watchdog or cancellation grace expires; require `X` alone. |
| `sample-gap` | Park 1.5 s between clock samples at expiry. From the driver's own expiry observation wait 5.2 s, then allow a matching deadline reply and zero exit. Require retained bytes, `X` alone and `BLOCKED`. |
| `leftover`, `unknown`, `unknown-group` | Reap a helper after normal exit. Losing `X` blocks settlement. An inconclusive group check also preserves scratch, even when the driver independently confirms cleanup. |
| `unknown-pipe`, `unknown-file` | Park after the log, queue the terminal, observe a zombie, then release `waitid` with an inconclusive group check. Match both frames byte for byte; no final EOF, `V` or `X`. Keep scratch and report `BLOCKED`. |
| `oversize`, `truncated`, `trailing`, `nonzero` | Reject an impossible size without waiting for its body, a short body, an extra byte or a nonzero exit. |
| `stuck`, `ignore`, `cap`, `terminal-hang` | Bound cleanup after owner loss, cancellation or a terminal without exit. Count a 1.5 s pause before applying the terminal cap against its budget. A shorter watchdog still wins. |
| `watchdog` | [#450](https://github.com/wharfie/wharfie/issues/450) control: owner alive, 30-second watchdog, 60-second same-group helper. Require both exits and a blocked outcome. |

The driver checks `/proc`, process-group absence and no adopted children
left to reap, including zombies. The envelope is trusted same-user work in
one process group, a responsive kernel and local filesystem. It excludes
detached descendants, hostile code, loss of both supervisors, power loss and
distributed recovery. The watchdog case exercises Blood, not the experimental
Rust/Node bridge.
