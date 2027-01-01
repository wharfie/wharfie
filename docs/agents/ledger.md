# Ledger

[Maintenance only](node-review.md): cite the existing transition or replay
guarantee and add its smallest regression. New decisions go to both engines.

For a signal, start at `src/ledger/execution/signal-rules.js`. The live
transition in `waits.js` and the history fold must agree. Rejecting an early,
late or unexpected delivery records it without advancing the cursor. Retry
the same delivery ID with the same digest, then with a different one.

Use `test/ledger/execution-ledger-workflow-lifecycle.test.js`, then
`test/execution/workflow-ledger-continuation.test.js` and
`test/operator/durable-workflow-signal-command.test.js`. Document behavior in
`docs/guides/cli/signals.md`. Exercise process death with
`test/recovery/ops-workflow-sigkill.test.js`.

`execution-ledger.js` binds each store. Keep the coordinator, ownership and
admission checks in the transaction with events, projections and receipts.
Look up exact replay before classifying stale authority. Ready rows locate
work; they cannot authorize it. Run the transaction-fence and affected
adapter suites when a write changes. Dependencies: contracts, host, storage.

`records/` owns service and activation IDs. Keep session creation and writes
in the lifecycle modules. `coordinator-authority-documents.js` validates the
same inspection and takeover records for local commands and remote execution.
