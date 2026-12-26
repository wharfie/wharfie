# 0044 — Supervised local activity helpers

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-23

## Context

Terminating a Node worker thread does not stop a program it launched. A
grandchild can retain a database write lock after the activity deadline and
the worker's exit. A worker's `finally` block cannot handle resident SIGKILL.
Signalling a process ID recovered from disk risks targeting a new process.

## Decision

Expose `runtime.helpers.run` on prepared Node attempts. New wrappers opt in;
the runner still sends the original exact transport to older sealed wrappers.
One attempt can own one helper group at a time. Use the authenticated private
control channel in both directions. Only the host admits and supervises
commands. It rejects overlapping calls, closes admission on interruption and
rejects ordinary terminals racing an unfinished helper. Program requests and
responses are not Activity Protocol frames, ledger payloads or log records.
The runner acknowledges the exact result control sequence before resuming
the handler. An undelivered result fails the transport after 60 seconds
even when the activity itself has no deadline.

On macOS and Linux start a detached `/bin/sh` group leader with a fixed
program, empty search path and private pipes. Require a successful group
probe before launch. Pass arguments literally and environment values through
a separate pipe, leaving the supervisor's own environment independent. Close
the status, configuration and lease descriptors to the program. Use a
separate status channel so a program writing to stdout cannot fake completion.

Only the host holds the write end of the lease. EOF after completion, timeout,
worker loss, cancellation, overflow or host death triggers TERM to the group,
then KILL after a separate 100 ms grace (`/bin/sleep`). The leader signals
its own still-live group. The host only probes: it never signals a remembered
numeric group after the leader exits. Even a zero exit must pass through this
shutdown, so a surviving descendant cannot silently hold the attempt open.

Wait up to 60 seconds for process close and group absence together, and at
most five more after an interruption
([0050](0050-finishing-attempts-on-a-busy-host.md)). Only `ESRCH`
confirms absence; `EPERM` can be transient during reaping and never grants
authority. Worker exit and helper exit are both required before scratch
removal or release of terminal evidence. Missing confirmation preserves
scratch and closes local coordinator admission without releasing `ACTIVE`
authority. The workflow enters uncertainty. After host death default to
the inspected procedure in [0033](0033-explicit-coordinator-epoch-authority.md).
[0046](0046-supervised-local-resident-replacement.md) defines a narrower
opt-in replacement path. Both require independent writer exclusion.

## Limits

This contract covers trusted programs that remain in their group, including
their descendants. It is not an OS security boundary. Direct `child_process`
calls, daemonization, session changes, deliberate supervisor interference and
unrelated writers are outside it. Application locks and destination evidence
remain necessary. No logical outcome, compensation, automatic retry or
unattended takeover can be inferred from process exit.
