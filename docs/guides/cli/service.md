# Manage a Linux service

[CLI and runtime reference](../cli-reference.md) · Node host

The packaged service runs the [local resident](resident.md). On Linux,
install it as a systemd user service from a non-root account with a running
user manager and lingering already enabled by an administrator.

Choose the command for your task. To [update or roll back](#install-update-or-roll-back),
check which executable to use before switching releases.

```bash
<app> wharfie service install
<app> wharfie service status --json
<desired-app> wharfie service converge
<next-app> wharfie service update [--drain]
<next-app> wharfie service rollback
<next-app> wharfie service recover
<selected-app> wharfie service prune --json
<app> wharfie service stop
<app> wharfie service start
<app> wharfie service restart
<app> wharfie service uninstall
<app> wharfie service purge --confirm-data-loss <app-id>
```

## Converge on a desired release

Use `service converge` when automation owns one exact desired artifact and may
have lost an earlier response. It recovers a non-rollback durable transition
first, except that an in-flight first install of a different artifact is
replaced through the coordinator's explicit replacement path. It then makes at
most one install, repair, or ordinary update attempt toward the invoking
artifact. Convergence can repair an exact receipt-backed ACTIVE source before
updating, including restarting an exact projection whose liveness is stopped,
failed, or degraded and clearing systemd failure/start-limit state. Missing,
corrupt, or contradictory source authority still fails closed. A pending,
refused, or failed settlement exits unsuccessfully and can be retried after its
blocker changes. Convergence never expresses or recovers rollback; after an
ambiguous rollback, use `service recover`.

## Choose the data root and keep the service identity

The commands never invoke `sudo` or accept arbitrary unit/environment input.
The unit location is fixed to the account's `~/.config/systemd/user`; custom
`XDG_CONFIG_HOME` topology is rejected, installation verifies the live
manager's search path, and unit-name mutations require an exact, non-stale
effective fragment without drop-ins. Packaged durable state is likewise fixed
to one root rather than ambient `XDG_DATA_HOME` or `HOME`. By default that
is the operating-system account's stable data root. Set
`WHARFIE_DATA_ROOT` to a canonical absolute path to choose an explicit root;
use that same value for every foreground and service-management invocation,
and the generated unit pins it for the resident. Retired per-store overrides
are rejected for every packaged invocation, even when `WHARFIE_DATA_ROOT` is
unset. Wharfie does not automatically migrate a legacy split-store layout.
`service stop` and `service uninstall` clear a lingering systemd failure
only on the exact managed unit with no main process, then check inactivity
again. That cleanup does not replace a retained coordinator.
Uninstall disables the unit and removes the executable selector while preserving
immutable releases, ledger data, payloads, and application state. It retains
both an installation identity tombstone and
the durable `ACTIVE` selection, rollback candidate, and same-revision run
admission. Run `service install` again from that same selected SEA to rehydrate
the service without changing activation record version or selection generation.
When the tombstone proves an intentional uninstall, `service install` or
`service update` from a new target SEA automatically reprojects and proves the
exact retained source before entering the ordinary durable update. If the
receipt disappears without that tombstone, the operation fails closed and the
exact selected SEA must run `service install` to repair it.

`WHARFIE_DATA_ROOT` selects packaged execution and service storage only.
Self-deployable cloud commands keep their local deployment journal under the
separate `--data-root` option, or the deployment command's stable default, and
do not consult `WHARFIE_DATA_ROOT` for that authority.

## Prune releases or purge data

Use `service prune` separately when accumulated local release copies should be
removed. It is accepted only from the exact selected SEA with settled `ACTIVE`
activation and a coherent installed or intentionally uninstalled projection.
The command verifies the entire namespace before mutation, retains the selected
and rollback releases, and removes only verified unreferenced content-addressed
directories. Both prune and release staging enforce at most 128 namespace
entries and 64 GiB of logical artifact bytes. Rename-first recovery tombstones
make a killed prune safe to retry. Prune also authenticates interrupted private
staging directories and removes them in the crash-safe `release.json`, `app`,
directory order; a receipt without its staged app is refused. JSON kind
`wharfie.service.release-prune` reports the removed releases, logical artifact
byte lengths, `resumedPruneCount`, and `recoveredStagingCount`; it does not
claim filesystem blocks reclaimed or garbage-collect run history, payloads,
remote artifacts, or provider resources.

If activation is in flight, run `service recover` before pruning. If activation
is missing, there is no transition for recovery to resume: retry
`service install` or `service converge` from the exact selected SEA instead.

`service purge` is the irreversible cleanup boundary after uninstall. The
confirmation must exactly repeat the embedded application ID. Purge refuses
live ownership, nonterminal durable runs, activation transitions, residual
systemd wiring, unexpected app-root anchors, and ambiguous retry state. It
renames only the derived application root to an authenticated retry tombstone,
then removes releases and durable state without following symlinks or touching
sibling apps, shared roots, or the invoking SEA. Do not invoke another ordinary
application command concurrently with purge; remove the external SEA handoff
separately if it should not remain.

Status schema V3 reports `wiring.state` as `managed`, `absent`, `orphaned`,
`conflicting`, or `unknown`; `wiring.selection` separately reports the redacted
immutable-selector state. It also requires one `desiredConvergence` V1
decision whose application, unit, artifact, and revision identify the exact
SEA that ran status. The disposition is `authorized`, `conflict`, or `unknown`.
An authorized decision has exactly one basis: `physical-absence`,
`durable-install`, `durable-change`, or `durable-active`. Conflict and unknown
decisions have a null basis. The decision is read-only: it reports whether
retrying `service converge` from that SEA is authorized without itself
repairing or adopting host state.

If wiring is `orphaned`, run `service uninstall`: that existing command is the
explicit cleanup path and returns `outcome: orphan-reconciled`. There is no
separate `service reconcile` command. A missing receipt, selector, or unit is
repairable only when the durable activation record names the exact projection.
Physical wiring with no activation record is degraded and is not adopted by
install, converge, start, update, rollback, or recovery; uninstall's exact
orphan checks are cleanup authority, not activation authority.

## Install, update or roll back

First install requires physical absence and records a transition with no
source. Existing queued work is compatible when every nonterminal run has the
target revision; the new resident may start and process it. Foreign-revision
nonterminal work leaves install `pending` in `QUIESCING`, with no selected
service and admission fenced. Wharfie enables the exact fixed unit without
starting it, records `ACTIVATING`, and only then admits the separate systemd
start. During an update or rollback, the selected source alone has a narrow
`QUIESCING` start exception so it can drain or be retained safely.

During an ordinary update or rollback, the selected resident can still
report `READY` while activation reports `QUIESCING`. When the schedule observer
sees that phase at its admission check or loses a schedule write to the
update, it verifies the selected source and waits. The failed write neither
starts a run nor advances its cursor. If the update is aborted, the next
poll covers the missed window. This lets the manager read the store through the
resident. A recorded `READY` alone does not prove the worker is live.
The manager must stop that resident and verify release of coordinator
authority before selecting the target. If the command is interrupted, use
`service recover` to resume the recorded transition.

Run `service update` from the new packaged artifact. One local coordinator
serializes the change, closes both durable-run and service-start admission,
and scans the verified run directory before and after stopping the resident.
Every existing run must be terminal; otherwise the request is refused and the
source release is kept healthy. A successful switch retains exactly one prior
release. Invoke a fresh rollback from the currently selected SEA—`<next-app>`
immediately after the example update. If its response is ambiguous, run
`service recover`; do not send a new rollback that could request the reverse
transition. A rollback invocation from the prior/candidate SEA is rejected
because it cannot be distinguished from a stale retry. If target activation
definitively fails, Wharfie restores the source.

For a busy installed service use [`service update --drain`](../graceful-updates.md)
from the target SEA, or `deployment update --drain` for a journal-owned guest.
Both releases must support managed drains. Accepted runs continue on the
source. A timeout or blocked run leaves admission paused for explicit retry.

Activation receipts separate `requestStatus` (`fulfilled`, `refused`,
`failed`, or `pending`) from `outcome` (`target-active`, `source-retained`,
`source-restored`, `in-flight`, or `absent`). Non-fulfilled receipts use a
nonzero exit code even in `--json` mode. The repository's disposable Ubuntu
proof covers crash replacement, abrupt reboot, pre-login automatic-start
refusal followed by post-login operator recovery through exact inspected
takeover-and-release, workflow continuation, and state-preserving uninstall.
Its current three-SEA matrix also kills update and rollback after each durable
phase write, recovers a lost committed response, refuses a stale reverse
request, and restores the source across every phase after a clean target exit
before readiness.

The current worker executes exact workflow
`ACTIVITY` rows, conservatively handles `RECOVERY` rows, and fires due `TIMER`
rows as framework-owned continuations without Activity Protocol or authored
code dispatch. A timer's persisted deadline is not recomputed after restart;
if no matching resident is running, it remains waiting until one resumes.
There is no public timer-fire command. Managed-effect workflow successors,
per-schedule pause, multi-host leases and heartbeats remain
unsupported. The reserved framework-only `CONTINUATION` row remains
fail-closed repair authority, not a signal queue or user-code dispatch
request.
