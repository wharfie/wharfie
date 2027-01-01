# Operator policy

[Route by behavior](node-review.md): distinguish presentation and transport
from a new Node decision to recover, retry or settle work.

Start at `src/operator/operations/` for inspection, cancellation, recovery
and reconciliation. `execution-ledger-operator.js` assembles commands for
both hosts. Keep process I/O and Commander out of reusable operations.
Take local ownership before coordinator authority; unwind in reverse.

Check `test/operator/execution-ledger-owner-cancel.test.js` for owner routing.
For logs or output, require confirmation before identity or store resolution,
including JSON mode. Test with a throwing resolver, terminal escapes and a
secret sentinel in `test/operator/execution-ledger-run-output-command.test.js`.
Exercise `test/operator/mcp-server.test.js` when a shared policy changes.
Dependencies: contracts, host, storage, ledger, application-state, execution,
service and deployment.
