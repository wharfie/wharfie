# Portable v1 · Blood CLI and mapper

[#532](https://github.com/wharfie/wharfie/issues/532) implements the
[CLI and mapper process contract](../../../conformance/v1/interfaces.md#process)
on Linux glibc x64. [#496](https://github.com/wharfie/wharfie/issues/496)
owns operator syntax, store checks, admission, receipts and dispatch. Only
[lib](lib), [stage](../stage/lib) and [codec](../codec/lib) belong in this
part of the engine. There is no ledger, guard, SDK, driver, experiment or
other engine dependency.

## Calling interface

Use those three packages as Blood workspace members. Allow FFI through
each dependency edge to `roles` and `stage`, as in
[the private consumer](probe/package.blood). In `main`, use
`provide { roles.Os, stage.Files }`. The helpers below need both services
and fail with `stage.Error { code }`; the argv accessors need only `roles.Os`
and do not fail.

1. After private guard bootstrap, inspect `roles.arg(0)` for literal
   `wharfie`. `roles.argc() -> u64` and `roles.arg(i: u64) -> Option<str>`
   **exclude** the executable. Empty is `Some("")`; absent or invalid UTF-8
   is `None`. Read just the operator tokens. Never turn the entire argument
   list into text.
2. For anything else, including no arguments, use
   `return roles.cli(stage.load()?)?`. Successful exec replaces the operator
   and owns its status and signals. The `u8` return type allows a tail call.
   No root resolution, mapper or worker.
3. For `start`, validate the operator prefix including `--`. Load the stage
   and check existing store compatibility **read-only**. On a matching or
   empty root call `let input = roles.mapper(app, 7)?` once, including on
   replay. `7` is the first suffix index after the seven locked tokens
   `wharfie start check --name N --json --`. An index equal to `argc()` is
   valid and invokes the handler with zero arguments. An index beyond the
   argument list is caller error (`USAGE`).
4. Feed that `codec.Value` to `stage.request(app, workflow, name, input)?`
   before initialization or admission. Only its exact `{path}` value leaves
   this role. No framework output or logging. A mapper refusal, invalid wire,
   nonzero exit, surviving helper or expired deadline gives `MAPPER` (2).
   Changed stage or sealed bytes give `INTEGRITY` (6). Host setup, exec,
   watchdog or cleanup failures give `IO` (6). Never retry inside the command.

Use a single-threaded, single-use operator with stable argv and environment.
The mapper requires exclusive child ownership: it restores default SIGCHLD
handling and becomes a Linux child subreaper for the rest of the command.
Use the pinned Linux host with procfs, executable memfds and `/tmp`.
Trusted components must stay in their group. This boundary supplies process
isolation for the proof; it cannot confine hostile native code.

## What crosses exec

[Blood](lib/image.blood) rechecks the admitted stage, copies the returned
bytes into a private 0500 memfd, applies and checks `F_SEAL_WRITE`,
`F_SEAL_GROW`, `F_SEAL_SHRINK` and `F_SEAL_SEAL`, then reads back and
hashes through EOF. `execveat` uses only
that fd with `AT_EMPTY_PATH`. The absolute sibling `handler` spelling
derived from the validated descriptor control is argv[0] only. The
[Linux adapter](lib/bridge.c) receives glibc's original argument pointers
before `main`. It adapts byte slices, vectors, syscall structures, errno and
varargs. Blood selects every suffix, environment entry and launch policy.

- **CLI:** Keep cwd, 0/1/2 and the original arguments. Preserve unrelated
  environment entries as bytes. Drop `WHARFIE_DATA_ROOT` and the reserved
  `WHARFIE_SETTING_`, `WHARFIE_NATIVE_`, `WHARFIE_PORTABLE_` and
  `WHARFIE_TEST_` families. Set only the fresh `WHARFIE_NATIVE_MODE=cli`
  bootstrap. Close extra descriptors across exec.
- **Mapper:** The original suffix goes to a new process group with only
  `WHARFIE_NATIVE_MODE=mapper`. Use a fresh private 0700 cwd, umask 077,
  null stdin/stderr, blocking pipe stdout and no extra descriptors.
  [Frame parsing](lib/frame.blood) bounds the unsigned big-endian length
  at 1…1,048,576 before allocating. Decode with the strict codec. Require
  exactly `{"processVersion":1,"input":{"path":P}}` and EOF. Order and
  legal JSON whitespace may vary. Require one nonempty absolute UTF-8 path,
  at most 4096 bytes, no NUL, equal to the original single argument. No
  normalization, lookup or existence check.

## Timing and cleanup

The submitter and a short-lived trusted [sibling](lib/clock.blood) both
observe exec. The submitter closes its copies of the mapper's output and
exec-status writers before forking the sibling. The sibling switches to
three private pipe ends, closes all other descriptors and releases the
mapper's exec gate. Setup or exec failure writes two bytes atomically;
each reader consumes at most one. Successful exec closes the last status
writer, leaving persistent EOF for both readers.

Each observer samples `CLOCK_MONOTONIC` at EOF. The sibling publishes an
eight-byte timestamp and exits. The submitter starts draining output on its
own observation and keeps the earlier deadline when it collects the sibling.
A delay at fork or before exec uses the separate 60-second setup watchdog.
Pausing either observer across exec cannot restart the five seconds. This
assumes one observer can run; polling and scheduler latency still apply.
The submitter performs enforcement and must be runnable to send signals.

On leader exit or refusal the submitter kills a still-pending sibling by
its pinned PID. It requires that child's own `waitpid` result and checks
any timestamp already published, including one just before the kill.
Only an intentional cancellation permits a missing timestamp. The sibling
must be reaped before the helper check and final group collection.

[Supervision](lib/mapper.blood) interleaves bounded nonblocking reads with
child and absolute clock checks. `waitid(WNOWAIT)` keeps the leader's
group number reserved through signaling. Inspect the subreaper's direct
children at leader exit even when a helper closed stdout. A refusal stays
latched. Drain for physical closure, allowing an exiting writer to finish;
signal survivors with TERM at 50 ms and KILL at 200 ms within one five-second
cleanup bound. Require the actual leader status, `ECHILD` and an absent
group. Acceptance requires status zero, EOF and completion within the
original deadline. Remove [scratch](lib/scratch.blood) only after confirmed
reap, using owned directory descriptors, no-follow opens and `unlinkat`.
Unconfirmed reap leaves scratch in place and fails closed.

## Hosted checks

[Blood roles](../../../.github/workflows/blood-roles.yml) builds one exact
push or PR head on Ubuntu 24.04 x64. It verifies the compiler tooling,
codec, stage and witness pins before compiling an isolated workspace. The
[external tests](checks.py) verify the 32-member case bundle, compare
archived inputs and measure the actual probe, native handler and each variant.
The [probe](probe/main.blood) emits canonical input on success to let the
external check compare every returned byte. These are process checks;
the full admission and two-engine matrices remain with #496 and #500.

The independent driver's exec stops and syscall observations check the
handler image, seals, argv, environment, cwd, fds, actual accepted stdout
bytes, EOF, status and group disappearance. Cases include `cli-01`, all
`mapper-01` suffixes, and the three `wire-01` mapper faults with their
separately locked Go builds. For each silent trial hold `execveat` until
at least 400 ms after fork. Park the submitter at its first wait or the
sibling at its first read after a confirmed gate write, separately, through
exec +1.2 s. A third run never resumes the sibling. Require five seconds of
live silence from the observed exec, termination initiated by +5.5 s,
mapper death before +6 s, both children reaped before scratch removal and
the first refusal write after cleanup.

The tests compare raw absolute suffix bytes at pathname syscalls before
the driver's directory and fd checks. Both accepted sizes must pass without
a lookup. A separate fixture deliberately calls `stat` on the 4095-byte
operand and `open` on the 4096-byte operand. Each must trigger the matching
audit exactly once, even though the kernel rejects the lookup. The checks
also run their own entry point with a timed-out CLI and a missing private
executable. Only fixed diagnostics may escape; both streams are checked for
the private stage, raw argument and sentinels.

Additional checks replace the stage name with identical bytes at recheck
and a different ELF at exec. The first must refuse before launching; the
second must execute the sealed original. A separate
[adversarial fixture](fixture.c) exercises valid replies just before and
after expiry, successful cleanup with a parked sibling, fragmented maximum frames, short
and oversized replies, malformed schemas, invalid path claims, later bytes,
stalls, signal death, a TERM-resistant helper and nested scratch debris
including symlinks. An authenticated invalid executable exercises `ENOEXEC`,
the failure write, `IO` and reap without a handler launch. Private arguments
and streams stay on the runner.
