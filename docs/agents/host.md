# Host access

[Route by behavior](node-review.md): verify shared host access cannot
silently change Node ownership, admission or recovery.

`src/host/` adapts OS, SEA and optional module APIs to callers in storage,
execution and packaging. Read embedded assets through `embedded/`. Keep
bounded JSON input and terminal-safe output distinct. Depend only on contracts.

For provider resolution start at `aws-provider-module.js` and
`test/host/aws-provider-module.test.js`. Exercise absent, broken, incompatible
and sealed installations with `npm run verify:provider-boundary`. A sealed
host must not discover a companion on the recipient's machine. For SEA
assets run `test/host/node-sea-bundle.test.js` and the Linux packaged proof.
