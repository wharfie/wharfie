# Source layout

Start with the decision you need to change. Tests follow the same path under
`test/`. The [task index](../AGENTS.md) links each decision to its guide
and domain boundaries. Process-death tests live in [`test/recovery/`](../test/recovery/).

- `contracts/` defines identities and wire formats; `host/` handles platform access.
- `storage/` owns adapters, payloads and locks. `ledger/` owns durable transitions.
- `application-state/` coordinates checkpoints, recovery and readiness.
- `execution/` runs activities and workflows. `service/` manages resident processes.
- `deployment/` owns single-node deployments and provider drivers.
- `operator/` shares policy between `cli/` and the `cli/packaged/` host.
- `packaging/bundle/` resolves resources and bundles functions. `packaging/`
  also prepares revisions and builds standalone executables.

Public app and single-node deployment entry points remain at this directory's root.

The [Rust SDK and Node-free resident](../sdk/rust/) use a separate Cargo
workspace. The experimental [JS/TS bridge](../experiments/rust-runtime/)
runs Node children under that resident.
