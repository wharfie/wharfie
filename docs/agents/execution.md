# Executing work

[Maintenance only for Node decisions](node-review.md). Transport work in
`activities/` needs adapter evidence. Check that dispatch, retry and outcome
decisions cannot change through a worker or shared protocol adapter.

`src/execution/app-runs.js` resolves a sealed source or embedded execution.
Verify live runtime inputs before and after an attempt, including when the
attempt fails. `activities/` owns worker and native adapters. For effects
start at `managed-effect.js`; a destination receipt by itself does not settle
the ledger. For a competing recovery, `stopped-effect-recovery.js` verifies
the winning invocation and attempt for both the resident and operator.

Run `test/execution/managed-effect.test.js` and the matching crash case in
`test/recovery/`. For workers run `test/execution/worker-lifecycle-isolation.test.js`
and the Linux SEA proof. For `batch/` see `test/execution/resumable-batch.test.js`
and `docs/guides/resumable-batches.md`. Dependencies: contracts, host, storage,
ledger; only `app-runs.js` may consume the function resource from the bundler.
