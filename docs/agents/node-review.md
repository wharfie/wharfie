# Route changes to the Node host

Review by **behavior** throughout the diff, including shared code, generated
entry points and code outside `src/`. New state, admission, scheduling,
retry, reconciliation, recovery, managed-effect, placement and coordinator
decisions go to the [portable contract](../../conformance/v1/README.md) and
both engines. Split mixed work. A PR label, unchanged file location or
passing compatibility test never authorizes a feature.

`src/{ledger,application-state,storage,service,execution}` is frozen by
default, including internal mesh work. For a documented guarantee,
integrity, security, compatibility or supported-release repair, put one of
each of these fields on separate lines in the PR body:

```text
Node-Behavior: maintenance
Node-Reason: <what violated the existing behavior and why this is the smallest repair>
Node-Guarantee: PROJECT.md :: <existing rule or clause>
Node-Regression: test/<domain>/<suite>.test.js :: <literal regression case title>
Node-Owner: <responsible maintainer>
Node-Release: <affected releases, retained state and compatibility impact>
```

Use `PROJECT.md` or a `docs/` Markdown path present at the merge base.
Add or change the cited test in the PR. Verify the regression fails before
the repair, passes afterward and adds no capability. Preserve current Node
checks, recovery paths, package and operator behavior.

For active authoring, transport, CLI, builder or existing provider work with
**no** changed Node orchestration decision:

```text
Node-Behavior: adapter-only
Node-Reason: <exact non-orchestration responsibility>
Node-Evidence: <specific comparison or test and why the same decisions result>
```

Trace callers across `operator`, `contracts`, `host`, `cli`, `packaging`,
`deployment` and worker adapters. The only adapter-only exception inside
the frozen trees is `src/execution/activities/` transport; any policy change
there still needs maintenance evidence. Check generated code and both sides
of moves. Keep portable descriptors out of legacy acceptance.

[Hosted routing](../../scripts/layout/node-routing.js) checks the PR's
merge-base diff, including deletions, for all `src/`, `bin/`, `packages/`,
root package manifests and JS/TS outside tests, docs, scripts and the
conformance tree. Explicit declarations are checked anywhere. It checks
evidence **presence**, not truth: review the cited guarantee, actual
regression and downstream effects even when automatic routing is silent.
The [guardrail lane](../../.github/workflows/portable-contract.yml) also
reports exact whole-tree snapshot headroom. Keep compilers, downloaded
SQLite, SDKs, caches, binaries and generated fixtures outside Git. Budget
an explicit format/limit review and boundary tests before reaching 36 MiB
expanded, 40 MiB tar, 2 MiB/file or 4,096 entries including directories.
