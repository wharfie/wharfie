# Rust SDK and resident

Start new portable semantics with the [independent draft](../../conformance/v1/README.md).
Keep the Cargo path separate; [route shared JS work](node-review.md) by
behavior. Never derive conformance answers from a resident.

Work from `sdk/rust/` with the pinned toolchain. For schedule health, start
with `resident/src/ledger/triggers/health.rs` (history and issue selection)
and `resident/src/trigger_status.rs` (presentation). Cover empty history,
pruning, handoff, success age and failed runs. Keep the query read-only.

Use `resident/src/ledger/triggers/tests/health.rs`, then
`apps/tests/native/health.rs`. Update `docs/guides/rust/health.md`. Run
`cargo test --locked -p wharfie-resident` and
`cargo test --locked --release -p resident-apps -- --include-ignored`.
For durable identity changes build the debug fixtures with
`cargo build --locked -p resident-apps` before running
`node --test --test-timeout=60000 apps/identity.test.mjs`.

For transcript cleanup, see `resident/src/native/prune.rs` and its tests.
A busy copy must block pruning even for a replaced attempt. Verify the
retry after unlocking with a duplicate descriptor still open.

Keep native fixture default features independent of SDK all-feature tests.
Use `--workspace --exclude resident-apps` for SDK-wide runs. For changes to
the recurring fixture or public crates, run `python3 -B tests/git_consumers_test.py`,
`cargo fetch --locked` and `python3 -B tests/git_consumers.py` from `sdk/rust/`.
The external consumers clone the committed tree and run with Node blocked.
The JS bridge in `experiments/rust-runtime/` has a separate workspace and
target directory. Check the node-free workflow on both OS families when
changing host startup or native execution. Preserve the first consumer
examples in the Rust guide hubs.

## Staged timer profile (Linux glibc x64)

For [the first proof](../../conformance/v1/driver/ENGINE.md) use
`resident/src/portable/operator.rs` for the reserved `wharfie` argv and
`portable/stage.rs` for the trusted descriptor pin and sealed handler.
`WHARFIE_PORTABLE_DESCRIPTOR_SHA256` must come from the trusted build
before staging. The private directory contains `descriptor.json`, `engine`
and `handler`; give `WHARFIE_DATA_ROOT` its own empty 0700 directory.
Only the worker needs `WHARFIE_SETTING_WITNESS`. Never use an installed
application root or run a handler to check whether it is executable.

`scheduler::coordinate` prepares a trusted guard before claim. Follow
`ledger/portable/worker.rs` for epoch/session fencing, then
`native/guard/portable.rs` for the single release after STARTED. A dead
owner stays ACTIVE or DRAINING. Inspect first; after confirming owner
death use an explicit takeover with that epoch. A lost claim requeues
with a new generation. A lost start blocks, even if the independent
guard finishes. `ledger/portable/history.rs` verifies the retained start,
physical transcript, exit facts and projected rows on readback. Never
recover a result from a loose file. Confirmed output contains application
data; keep it and private observations out of logs and artifacts.

Use [Rust portable](../../.github/workflows/rust-portable.yml) on the
exact candidate. From `sdk/rust/`, the build inputs for the driver are:

- `cargo build --locked -p wharfie-resident --features portable-test --bins`
  → `target/debug/wharfie-portable`, `portable-reader`, `portable-verifier`
  and `portable-probe`. Pass `--schema rust-portable-1`. The mutating
  probe is only for disposable offline copies.
- `cargo build --locked -p wharfie-resident --release --features portable --bin wharfie-portable`
  → `target/release/wharfie-portable`. Use `--release` and the same
  external reader. Test controls require both `portable-test` and debug
  assertions.

`resident/tests/portable.rs` and `resident/tests/portable/cuts.rs` exercise
the native witness and real process deaths. These regressions complement
the independent driver; qualification needs the reviewed suite, both
engine builds, trusted loader/runtime locks and cross-engine root trials.
Use the separate node-free and rust-runtime jobs for Cargo compatibility
and the original identities.
