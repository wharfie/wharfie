# Working on Wharfie

Check `git status --short --branch` first. Preserve other work. Pick **one**
card below for the decision you need to change; follow its callers only as
far as the task requires. `test/` mirrors `src/`; process deaths live in
`test/recovery/`. Put fixtures beside their consumers.

**Node orchestration is maintenance-only.** No new scheduling, ledger,
execution, recovery or coordinator behavior, including via shared modules.
For repairs, cite the existing guarantee, a specific regression case, the
owner and release impact. JS/TS authoring, activity adapters and transport,
packaging and build tools remain active. Split mixed changes. Start new
engine behavior with a conformance case and implement it independently in
Rust and Blood. See the [routing rules](docs/architecture/dual-engine-plan.md#freeze-and-baseline).

| Task | Start here |
| --- | --- |
| IDs, wire formats, manifest rules | [contracts](docs/agents/contracts.md) |
| Embedded assets, platform or optional module access | [host](docs/agents/host.md) |
| DB, payloads, holder lock or routed reads | [storage](docs/agents/storage.md) |
| Reject a signal, replay, transactions or ready work | [ledger](docs/agents/ledger.md) |
| Snapshot, restore or application readiness | [application state](docs/agents/application-state.md) |
| Activities, workers, effects or batches | [execution](docs/agents/execution.md) |
| Resident ownership, admission or installed service upgrade | [service](docs/agents/service.md) |
| Deployment status, remote operations or providers | [deployment](docs/agents/deployment.md) |
| Command policy, logs, output or MCP | [operator](docs/agents/operator.md) |
| Source and packaged command mounts | [CLI](docs/agents/cli.md) |
| Function bundles, revision identity, inputs or SEA | [packaging](docs/agents/packaging.md) |
| Rust SDK, resident, schedules or native host | [Rust](docs/agents/rust.md) |
| Offline legacy evidence | [quarantine](docs/agents/quarantine.md) |

Use `.nvmrc` and `package.json#packageManager` (see
[setup](contributing/contributing.md)), then `npm ci`. Run `node bin/wharfie`.
Use ESM, explicit `.js` imports, `node:` built-ins and checked JSDoc.
Keep product imports within the owning domain or its direct dependencies.
Never import tests, quarantine or experiments from production code. Paths
and bytes under `src/` affect revision identity; keep agent notes outside it.

Run `npm test -- --runInBand --runTestsByPath test/<domain>/<name>.test.js`
and `node scripts/check-layout.js`. Run `npm run test:ci` before review.
For generated entries, embedded commands, native dependencies or fault sites,
also run `npm run verify:package:sea` on Linux. See the
[gate matrix](docs/guides/development-validation.md) for service, provider,
release and platform proofs. Report commands, results and skipped checks.

Change the nearest test and task guide with the decision. Keep published
URLs and heading fragments stable. `PROJECT.md` and accepted ADRs set the
product contract. `llm/checkpoints/` and `llm/design/` are historical evidence.
