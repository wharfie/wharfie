# 0046 — Supervised local resident replacement

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-23

## Context

The coordinator epoch in [0033](0033-explicit-coordinator-epoch-authority.md)
survives a resident process crash. A closed socket, free lock or old heartbeat
alone cannot establish that a replacement is safe. A helper's grandchild can
still be writing after the resident dies. A paused resident can also miss
every heartbeat without giving up ownership.

## Decision

Keep inspected takeover as the default. Allow a packaged local LMDB worker
on macOS or Linux to opt in under **one surviving supervisor**. Require
[writer classifications](0045-retiring-unknown-workflow-attempts.md) and
trusted applications that keep all writing descendants in
[supervised helper groups](0044-supervised-local-activity-helpers.md).
Direct child creation, daemonization, uncoordinated writers, shared volumes
and restoration of the whole control store are outside this contract.

1. Enroll only when no coordinator is active and the selected private file
   does not exist. Bind the app and revision, executable and data paths,
   profile location, OS principal, host, boot, PID namespace on Linux, parent
   PID and parent start time and command. Pin both LMDB directories, data
   files and holder locks by canonical path, device and inode. Bind the full
   ownership claim (including generation and timestamps) and the adopted
   application-state record by digest. Never store environment values,
   arguments or application data in the profile.
2. Before admission, bind the resident PID and initially empty group to the
   current coordinator by an exact record-version renewal. Before granting
   each helper a launch lease, renew again with its group ID. Publish the
   matching owner-only file atomically, syncing the file and directory.
   Retain the last group until another can safely replace it. A torn write
   or crash between stores sacrifices availability. A recomputed file
   checksum cannot replace the durable binding. A graceful release binds
   the final profile in its request ID and advances exactly one version.
3. For restart, check scope and file identity before writable open. Under
   the exclusive control-store holder, match the exact authority and
   adoption, preflight destination identity and authority floor, require
   kernel-confirmed absence of both PID and group and prove both session
   endpoints absent. For a killed resident, the parent may start its one
   replacement while the pinned helper group is still handling lease EOF.
   After confirming resident death, allow up to five seconds for that group
   to disappear under the exclusive lock. Only `ESRCH` proves absence.
   A changed boot or parent, stale proof, reused PID,
   uncertain probe or replaced store requires inspection. A clean release
   requires no retained service owner and uses ordinary acquisition.
4. For `ACTIVE`, require the matching durable resident owner. Verify local
   principal and scope at the ownership claim. Only the exact inspected
   snapshot and still-held context can consume the one-shot takeover
   capability. Compare and replace the full predecessor atomically. Recheck
   application-state readiness and reconstruct execution history under the
   new epoch using [0038](0038-authority-bound-replacement-reconstruction.md)
   before admitting commands, observing schedules or dispatching work.
5. Never translate replacement into retry permission. Recover a stale claim
   through the existing claim protocol; an unverified `STARTED` remains
   uncertain. Keep later conflicting writers fenced. The application still
   owns destination exclusion and checking durable effects.

## Consequences

`worker` reports `recovery-required` and exits 78 on ambiguous ownership,
unconfirmed termination or failed supervised startup. The reference parent
allows one supervised replacement after a killed worker, forwards a drain
signal and stops on 78. The outer manager must leave it stopped. Reboot,
parent replacement, revision changes and inspected handoffs require fresh
enrollment after review. A surviving process ID can cause a conservative
refusal. No inspection path signals an arbitrary process from a saved file.

The public worker flags do not change the installed systemd service, the
DynamoDB replacement protocol or the authority of a foreground command.
See the [operator procedure](../../guides/cli-reference.md#supervise-one-packaged-worker).
