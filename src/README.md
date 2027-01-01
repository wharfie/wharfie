# Source layout

Start with the decision you need to change. Tests follow the same path under
`test/`. Task guides and domain boundaries live in [docs/agents](../docs/agents/).

- `contracts/` defines identities and wire formats; `host/` handles platform access.
- `storage/` owns adapters, payloads and locks. `ledger/` owns durable transitions.
- `application-state/` coordinates checkpoints, recovery and readiness.
- `execution/` runs activities and workflows. `service/` manages resident processes.
- `deployment/` owns single-node deployments and provider drivers.
- `operator/` shares policy between `cli/` and the `cli/packaged/` host.
- `packaging/bundle/` resolves resources and bundles functions. `packaging/`
  also prepares revisions and builds standalone executables.

Public app and single-node deployment entry points remain at this directory's root.
