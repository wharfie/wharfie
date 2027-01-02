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

The draft portable handler is `App::portable()` in `src/`, with declarations
in `src/portable.rs`. Nothing else may select it: keep every other caller's
bytes, statuses and limits the same. Its [locked example](../../sdk/rust/examples/portable/README.md)
is a separate Cargo workspace. The [SDK kit](../../conformance/v1/sdk/README.md)
judges it in `.github/workflows/portable-sdk-rust.yml`. Never adjust the kit
or its expectations to fit the SDK. `tests/portable.test.mjs` covers the mapper
replies that the example can't produce. `tests/controls.py` breaks each guard on
the portable pipes in turn, and the unit tests in `src/` must notice.

Keep native fixture default features independent of SDK all-feature tests.
Use `--workspace --exclude resident-apps` for SDK-wide runs. For changes to
the recurring fixture or public crates, run `python3 -B tests/git_consumers_test.py`,
`cargo fetch --locked` and `python3 -B tests/git_consumers.py` from `sdk/rust/`.
The external consumers clone the committed tree and run with Node blocked.
The JS bridge in `experiments/rust-runtime/` has a separate workspace and
target directory. Check the node-free workflow on both OS families when
changing host startup or native execution. Preserve the first consumer
examples in the Rust guide hubs.
