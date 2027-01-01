# Route changes to the Node host

Review by **behavior** throughout the diff, including shared code, generated
entry points and code outside `src/`. New state, admission, scheduling,
retry, reconciliation, recovery, managed-effect, placement and coordinator
decisions go to the [portable contract](../../conformance/v1/README.md) and
both engines. Split mixed work. A PR label, unchanged file location or
passing compatibility test never authorizes a feature.

`src/{ledger,application-state,storage,service,execution}` and
`src/operator/operations/` are frozen by default, including internal mesh,
retry and settlement policy. For an integrity, security, compatibility or
supported-release repair, cite the existing guarantee. Put each field once
at the start of its own plain line in the PR body. Omit the example fences,
indentation, HTML, comments and fields for other routes.

```text
Node-Behavior: maintenance
Node-Reason: <what violated the existing behavior and why this is the smallest repair>
Node-Guarantee: PROJECT.md :: Only the current fenced attempt can commit Wharfie-managed state.
Node-Regression: test/<domain>/<suite>.test.js :: <literal regression case title>
Node-Owner: <responsible maintainer>
Node-Release: <affected releases, retained state and compatibility impact>
```

Quote `PROJECT.md` or a `docs/` Markdown file **at the merge base** verbatim
(at least four words and 20 characters; join wrapped lines with spaces).
Add or change the body of one uniquely titled literal `test` or `it` with
an inline callback, at file scope or inside plain `describe` blocks.
Use the Jest globals or import those names directly from `@jest/globals`.
Local aliases and shadowed registrations, including a skipped enclosing
suite, do not count. Neither does a comment, renamed title or edit to
another test.
The router compares body tokens against all changed suites at the merge
base, including cases from `describe.each` and `test.each`. It checks
inline second-argument callbacks even for aliases and conditional callees.
Moving a case, enabling a skipped case or reflowing a list with trailing
commas doesn't count. Spaces inside literals and holes in arrays matter.
Remove focused registrations even in nested or parameterized suites,
including named imports, simple aliases and destructured `only`. Do not
reassign global registrations. An unrelated helper parameter is local.
Check that the cited case actually runs, fails before the repair and passes
afterward. Verify that the change restores the guarantee without adding a
capability. Preserve Node checks, recovery paths and package behavior.

For active authoring, transport, CLI, builder or existing provider work with
**no** changed Node orchestration decision:

```text
Node-Behavior: adapter-only
Node-Reason: <exact non-orchestration responsibility>
Node-Evidence: <specific comparison or test and why the same decisions result>
```

Trace callers across `operator`, `contracts`, `host`, `cli`, `packaging`,
`deployment` and worker adapters. The sole exception inside the frozen trees
is [`native-cli.js`](../../src/execution/activities/native-cli.js): e.g.,
passing developer argv and stdio through unchanged before admission. In
contrast, [`NativeActivityWire.settle`](../../src/execution/activities/native-activity-wire.js)
decides an outcome. Check generated code and both sides of moves. Keep
portable descriptors out of legacy acceptance.

Split edits to the router, its test, this card or the portable workflow
from changes to Node product paths. Declare the review separately:

```text
Node-Behavior: guardrails
Node-Reason: <review rule being introduced or changed>
Node-Evidence: <positive and negative controls and why no runtime decision changes>
```

[Hosted routing](../../scripts/layout/node-routing.js) checks the PR's
merge-base diff, including deletions, for all `src/`, `bin/`, `packages/`,
root package manifests and JS/TS (including JSX/TSX) outside tests, docs,
scripts and the conformance tree. Explicit declarations are checked
anywhere. Matching
text and syntax cannot prove behavior: review the cited guarantee, actual
regression and downstream effects even when automatic routing is silent.
Check the [CI trust boundary](../guides/development-validation.md#portable-guardrails).
The [guardrail lane](../../.github/workflows/portable-contract.yml) also
reports exact whole-tree snapshot headroom. Keep compilers, downloaded
SQLite, SDKs, caches, binaries and generated fixtures outside Git. Budget
an explicit format/limit review and boundary tests before reaching 36 MiB
expanded, 40 MiB tar, 2 MiB/file or 4,096 entries including directories.
