# Deliver the current workflow signal

[CLI and runtime reference](../cli-reference.md) · Node host

When [inspection](inspection.md) shows that the cursor is waiting for a signal step, deliver
one required JSON payload with a caller-stable delivery ID:

```bash
wharfie ops signal --run-id <run-id> --signal <signal-step-id> \
  --delivery-id <stable-delivery-id> --payload '{"approved":true}'

<app> wharfie signal --run-id <run-id> --signal <signal-step-id> \
  --delivery-id <stable-delivery-id> --payload '{"approved":true}'
```

The source command resolves app scope from the existing run; the packaged
command also enforces the app identity embedded in the artifact. Signal
delivery routes to the authenticated resident when it owns the local control
store or acquires a short-lived app owner when no resident is active. Only the
signal named by the current wait can advance the cursor. An early, unexpected,
or late request is durably rejected as `early-signal`, `unexpected-signal`, or
`late-signal`; Wharfie does not keep an early-signal inbox. Retry the exact
run, signal, delivery ID, and payload after response loss to receive the
retained accepted or rejected decision. Reusing the delivery ID with changed
contents conflicts. An unknown run is refused without creating durable state.

## Read a durable receipt

Add `--json` to [activity `run` or `submit`](activities.md),
[`start`](workflows.md), or `signal` when another program or agent will
retain the decision. For a packaged activity use `activity run`; the
[foreground workflow](workflows.md#run-a-packaged-workflow-in-the-foreground)
uses top-level `run --name`. Source and packaged forms emit byte-equivalent
schema-v1 receipts for the same immutable result. Their kinds are:

- `wharfie.execution-ledger.activity-run`;
- `wharfie.execution-ledger.activity-submit`;
- `wharfie.execution-ledger.workflow-start`; and
- `wharfie.execution-ledger.signal`.

The activity and start receipts use camelCase and bind `appId`, `revisionId`,
`runId`, and the public idempotency/activity/workflow identity. Run additionally
reports `disposition`, `reused`, lifecycle statuses, and an attempt summary or
`null`; submit reports accepted lifecycle and replay state without inventing an
attempt. Start reports the current cursor and either the next activation
kind/status or `null` after terminalization. Signal returns its retained
accepted/rejected delivery receipt or an explicit unpersisted unknown-run
refusal. None of these documents includes inputs, metadata, signal payloads,
results, errors, actors, private activation IDs, payload references, evidence,
or fences.

The JSON receipt reports durable truth rather than process success. A
failed/blocked/in-progress run, rejected signal, or unknown-run refusal writes
its valid receipt and then exits nonzero. Loading, validation, or service
failure before a durable decision or explicit absence writes no JSON. Human
output is derived separately and its snake_case table columns are not a
machine contract.
