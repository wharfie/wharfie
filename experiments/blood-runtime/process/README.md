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
owner's decision when present. Times are Unix milliseconds; `status` is raw
`waitpid` status (9 means SIGKILL, 4352 means exit 17). `kill` is the time
of the final **group signal**, even for a normally exited leader. The job
retains `trace.jsonl` for seven days. Input, output, cancellation frames and
physical journals stay in disposable test roots.

## Who controls what

- [Owner](main.blood): keep only the decision stream, replace stdin and
  stderr with `/dev/null`, clear the environment and fork a trusted guard.
  After readiness, fsync the start frame, rename it to `started`, fsync
  the directory, then
  release the guard through a private pipe with the original absolute
  deadline. Test gates separate readiness, persistence and release. This file
  models the start barrier; the real fenced transaction belongs to the ledger.
- The owner alone writes start to a 4 KiB nonblocking pipe, advancing on short
  writes. A separate control byte says the **whole** write finished. If that
  byte is missing at owner loss, the guard closes its copy of stdin. Otherwise
  it keeps stdin open for at most one cancel. Neither path resends start.
- [Guard](guard.blood): detach from the owner, give up its decision stream
  before readiness, become a Linux subreaper and create 0700 scratch. Only
  after release, launch the external fixture in a new process group with an
  isolated interpreter, a single setting, protocol streams and discarded
  stderr. A second Blood invocation stages, syncs and renames a cancel
  request. Replay checks the actual bytes. A successful request records
  intent; `Sent` means a complete pipe write, `cancelDeliveredAt` a decoded
  frame at the reader. The guard verifies authorization before sampling the
  clock; expiry wins ties. Only zero-byte `EAGAIN` or
  `EINTR` on a nonblocking write within `PIPE_BUF` leaves delivery pending.
  Owner loss, pressure and repeated requests never restart five-second
  grace or extend the independent watchdog.
- The guard observes leader exit with `waitid(WNOWAIT)`. On a forced stop
  send TERM, allow 100 ms, then KILL the group. On normal exit KILL remaining
  helpers too. Keep the leader unreaped through the last signal. Allow two
  seconds to reap to `ECHILD`, check group absence and drain output. Save
  evidence before sending observations to the owner. Remove empty scratch
  only after confirming exit. `V` means valid fixture evidence; `X` means
  confirmed exit. Only a live owner with both and a clean guard exit can
  report `ELIGIBLE`. This is a precondition for settlement, **not** a commit.
- [Wire](wire.blood) accepts just two known JSON bodies per reply (one log
  and a matching terminal), with 4-byte big-endian lengths, a 1 MiB per-frame
  limit and at most 4 KiB per read. A regular file has independent reader and
  writer offsets; an early zero-byte read is provisional. The fixture writes
  sequentially to either kind of stdout. This tests transport, not a general
  JSON parser, the full Activity Protocol validator or evidence reconciliation.
- [Linux bindings](linux.blood) call libc or [single-call ABI adapters](linux.c)
  for pointers, `errno`, variadic calls and native structs. The Python
  [activity](activity.py) supplies observable behavior; the [driver](witness.py)
  injects cuts, checks actual bytes and reaps orphan **guards**. The guard
  must account for the leader and every helper itself.

## Read the cases

| Cut or control | Required observation |
| --- | --- |
| `unstarted`, `started` | SIGKILL before start or between sync and release. Zero module initializations or entries. Only the second retains a durable start. |
| `fail-file-sync`, `fail-dir-sync`, `expired-release`, `expired-write` | Inject `EBADF` at either start sync or delay release past expiry: no initialization. Delay only the first write: zero bytes. |
| `pipe`, `file` | Exact large start under backpressure; fragmented UTF-8 log and terminal; stdin open; one initialization and entry. |
| `released`, `partial`, `unacknowledged` | Kill just after release, during a blocked write or after a whole write before notification. Observe zero bytes, a strict prefix or exactly one full frame followed by EOF. No resend or decision. |
| `finish`, `between`, `cancel` | Kill after entry or after the guard observed the log. Retain completion or cancellation across expiry without a live decision stream. |
| `full-cancel`, `after-cancel` | Hold 4,096 queued bytes at acknowledgement. Require `EAGAIN`, owner death and one cancel after drain. Separately kill after delivery, repeat the request and require the original grace. |
| `publication`, `stale` | Kill the publisher before authorization and recover the exact request. Reject replay against changed bytes. |
| `crossed`, `deadline`, `late` | Reject success after cancellation or expiry as invalid. A cancel pending on the first post-expiry check loses. Accept a matching deadline terminal. |
| `leftover`, `unknown`, `unknown-group` | Reap a helper after normal exit. Losing `X` blocks settlement. An inconclusive group check also preserves scratch, even when the driver independently confirms cleanup. |
| `oversize`, `truncated`, `trailing`, `nonzero` | Reject an impossible size without waiting for its body, a short body, an extra byte or a nonzero exit. |
| `stuck`, `ignore`, `cap`, `terminal-hang` | Bound cleanup after owner loss, cancellation or a terminal without exit. A shorter watchdog still wins. |
| `watchdog` | [#450](https://github.com/wharfie/wharfie/issues/450) control: owner alive, 30-second watchdog, 60-second same-group helper. Require both exits and a blocked outcome. |

The driver checks `/proc`, process-group absence and no adopted children
left to reap, including zombies. The envelope is trusted same-user work in
one process group, a responsive kernel and local filesystem. It excludes
detached descendants, hostile code, guard death, power loss and distributed
recovery. The watchdog case exercises Blood, not the experimental Rust/Node
bridge.
