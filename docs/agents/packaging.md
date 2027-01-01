# Bundling, revision and packaging

[Route by behavior](node-review.md): inspect generated loaders and shared
manifest code. Keep portable inputs outside the Node orchestration path.

Under `src/packaging/`, `bundle/` builds a function from frozen inputs.
Keep it below execution: use only contracts, host and storage. `revision/`
seals sources, `inputs/` prepares portable inputs, `application/` orchestrates
and `builds/actor-system.js` generates executable imports. These higher layers
can also consume bundle, execution, service, deployment and operator. Only
the actor-system builder may load the packaged CLI entry.

Use `test/packaging/compile-application-revision.test.js` for revision
identity and `test/packaging/bundle/aws-provider-embedding.test.js` for
provider sealing. Compare checkout with an isolated packed install. Run
`npm run verify:package`, `npm run verify:provider-boundary` and the Linux
SEA proof when locators change. Check source-map breakpoints in
`scripts/packaging/sea/breakpoints.js`. Match each harness's source, anchor
and ordinal. Record case completion only after recovery and cleanup; use
`test/scripts/package-sea-controls.test.js` for negative controls.
See `docs/guides/package-inputs.md`.
