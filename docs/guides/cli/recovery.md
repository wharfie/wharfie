# Recover, reconcile or cancel a run

[CLI and runtime reference](../cli-reference.md) · Node host

[Inspect the run](inspection.md) first. Use recovery and reconciliation
only after every prior runner has stopped. To reconcile a managed effect,
see [effect reconciliation](effects.md).

```bash
wharfie ops recover --run-id <run-id> --confirm-runner-stopped
wharfie ops retire-unknown --run-id <run-id> --decision-file <decision.json> \
  --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript [--json]
wharfie ops reconcile --run-id <run-id> --reconciliation-id <stable-id> \
  --evidence-file <host-transcript.json> --confirm-runner-stopped [--reason <text>]
wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>
```

For a packaged application:

```bash
<app> wharfie recover --run-id <run-id> --confirm-runner-stopped
<app> wharfie retire-unknown --run-id <run-id> --decision-file <decision.json> \
  --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript [--json]
<app> wharfie reconcile --run-id <run-id> --reconciliation-id <stable-id> \
  --evidence-file <host-transcript.json> --confirm-runner-stopped [--reason <text>]
<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>
```

## Recover a stopped attempt

Inspection opens existing control state read-only and never creates missing
state. Recovery is deliberately explicit: use it only after confirming every
prior runner is gone. For a manual or workflow run, it can release a current
claim that never started; a begun attempt becomes visibly blocked as
`UNCERTAIN` instead of replaying code. Workflow recovery conditions on the
exact retained cursor, continuation, invocation, generation, attempt, and
fence. The successor lifecycle instead uses the
[effect-only recovery policy](effects.md) and has no generic claim. V10 retains V9's recovery of
the complete active-effect set, bounded to 16 unresolved effects, for an
ordinary stopped attempt under the held local owner. Every `PENDING` request
becomes `CANCELLED` without a destination probe because its durable start
authorization never committed.

When any sibling is `STARTED`, recovery also opens application state read-only
and probes each exact destination receipt before changing the control ledger.
A verified receipt makes that effect `COMPLETED` or `FAILED`; strict absence
makes it `UNCERTAIN`. One compound event then applies every sibling disposition,
abandons the stopped physical attempt, makes its invocation `UNCERTAIN`, and
blocks the run. A missing or replacement store, unsupported contract, corrupt
receipt or business row, thrown probe, or verifier failure leaves the entire
set unchanged. Recovery never invokes the application or adapter executable.
Packaged recovery requires the LMDB local-ownership protocol and refuses to
race a live resident service. The same local exclusion applies to packaged
reconciliation; source effect-free recovery and reconciliation retain their
configured adapter's documented manual/diagnostic behavior.

## Reconcile a verified transcript

Reconciliation is not a retry or an operator-selected status. It can address
only a blocked `UNCERTAIN` run whose retained current attempt is `ABANDONED`.
The command requires a stable `--reconciliation-id` for response-loss retries,
a bounded UTF-8 JSON file containing the complete host Activity Protocol
transcript, and `--confirm-runner-stopped`. Wharfie revalidates that transcript
against the retained revision, input, caller metadata, attempt identity,
fencing token, and exact earlier uncertainty event. It appends one terminal
resolution only when the evidence proves it; the abandoned physical attempt is
never rewritten, and the transcript, result, reason, and fence are never echoed
in the operator response. For a workflow, verified `completed` evidence
normally creates the next activity, timer or signal wait, or completes the
run. If the next request is too large, the run fails but retains the completed
step's output. Verified `failed` or `protocol-failed` evidence ends the run
without a successor.

A rejected signal recorded while the run is blocked does not prevent
reconciliation. Exact replay remains bound to the original uncertainty event
even after the cursor has advanced. A `cancelled` result for either a manual or
workflow attempt requires the matching earlier durable cancellation request
on that exact attempt and the corresponding host cancellation frame and
reason. A cancellation recorded only after a workflow attempt became uncertain
prevents continuation but cannot authorize a historical cancelled transcript.
Only a workflow activity with a persisted deadline can reconcile
`deadline-exceeded`. Its exact deadline must occur no later than abandonment
and no host cancel frame may have been accepted. Time passing after loss of
the reporter cannot establish expiry.

## Cancel a run

The V10 ledger carries forward cancellation by the active local owner. During
`wharfie ops run`, the first `SIGINT` or `SIGTERM` becomes a durable request
before the owner signals the physical attempt. An LMDB-backed foreground run
or resident worker that owns the exact `STARTED` attempt can also receive
source `wharfie ops cancel` or packaged `<app> wharfie cancel` through its
bounded, authenticated same-principal local command endpoint:

```bash
wharfie ops cancel --run-id <run-id> --request-id <stable-request-id>
<app> wharfie cancel --run-id <run-id> --request-id <stable-request-id>
```

Reuse the same request ID after a lost response. For a manual run, the owner
persists durable intent before delivery and reports `delivery: "started"` only
after that handoff begins. After a timeout, dropped or invalid reply, or
handler failure, the client rereads the exact run once. Only the matching
durable request establishes acceptance. `delivery: "unconfirmed"` means
the client cannot establish physical delivery; the handler may still be
running. Inspect the run before retrying. No transport failure triggers
another signal or a fallback ledger write. A moved owner, inactive or wrong
run, idle resident, or resident executing another manual run refuses delivery.
The local transport is deliberately unsupported on Windows.

That active-attempt-only restriction remains deliberate for manual runs. A
workflow cancellation is instead a cursor-aware run decision. `RUNNABLE` or
`CLAIMED` work becomes `CANCELLED` without authored dispatch. An exact live
`STARTED` attempt records the request before delivery. If its deadline has
already passed when the request is recorded or would be delivered, the
deadline wins. The request can be durable without starting signal delivery.
A blocked `ACTIVITY_UNCERTAIN` cursor retains its physical uncertainty
but gains a durable no-continuation fence. The same request replays without a
second transition or signal. Verified completion or failure evidence remains
authoritative, but a non-final completion observed after cancellation cannot
create a successor; unconfirmed termination remains blocked uncertainty.

If cancellation wins while the workflow is waiting for a timer or signal,
both the wait and the run become `CANCELLED`. The JSON result identifies
the wait in `activationKind` (`timer` or `signal`) and reports
`delivery: "not-required"` because no activity needs to be interrupted.
The resident handles the request when running. With no resident, the operator
can cancel the wait under temporary local ownership. If the reply is lost,
retry with the same request ID. A later signal cannot restart the run.

## Retire an unknown workflow outcome

Use `reconcile` when a verified host transcript is available. Otherwise, to
end scheduling for one **blocked workflow activity**:

1. Stop admission and all runners and writing descendants. Check the external
   destination under exclusion. Preserve a private reference to that check.
   Resolve stranded coordinator ownership through inspected takeover first.
2. Use `inspect --run-id <run-id> --json`. Check the run is `BLOCKED`, the
   invocation `UNCERTAIN` and the current attempt `ABANDONED`. Copy the run
   version, attempt ID and the `uncertaintyEventId` from the corresponding
   `workflow-activity-became-uncertain` history item.
3. Write one private regular JSON file (mode `0600`, owned by the operator,
   one link, no symlink, at most 4096 bytes including the decision's bounded
   representation). For example, substituting the inspected values:

   ```json
   {
     "runId": "<run-id>",
     "expectedVersion": 4,
     "attemptId": "<attempt-id>",
     "uncertaintyEventId": "<uncertainty-event-id>",
     "requestId": "handoff-01",
     "effectCheckRef": "verification-01",
     "reason": "Verified destination under lock; original result unavailable"
   }
   ```

4. Run the `retire-unknown` command above with all three confirmations.
   The command requires exclusive local LMDB ownership. For a lost reply,
   use the identical decision, request ID and operator identity. The JSON
   reply contains `applied` and a verified `view`. Replay reports `false`.
   If the head changed before the decision, inspect and review it again.

`RETIRED_UNKNOWN` ends scheduling and removes this run as an upgrade
blocker. It does not supply a terminal, redispatch work, undo a write or
authorize a managed-effect retry. Earlier outputs remain readable; the
attempt and uncertain cursor are retained. Inspection shows the handoff
identities and time; the private reason and check reference remain in the
ledger. Verify both upgrade and rollback readers support this status.

After retirement, `cancel` reports `outcome-uncertain` unless a cancellation
request was already recorded. In that case it replays `cancellation-requested`.
Neither response delivers a signal or establishes how the attempt ended.
