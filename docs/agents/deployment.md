# Single-node deployment

For status start with `deriveDisposition` in
`src/deployment/single-node-deployment-status.js`. Creation and validation
must agree on status, reason and next action. Follow provider observations
in `providers/{aws,hetzner}/single-node-status.js` and remote reads in
`single-node-remote-exec.js`. An unavailable observation is not success.

Use `test/deployment/single-node-deployment-status.test.js`, then
`test/cli/cmds/deployment-command.test.js` and the matching provider suites.
Update `docs/guides/cli/deployment-status.md`. Check wrong-app and historical
revision cases without writing the journal. For recovery, run the synthetic
SSH repair, restore and update jobs. Live deployment has separate policy.

Keep AWS loading behind the host boundary. `packages/aws` is the optional
companion. Historical controller evidence is outside the active provider.
Dependencies: contracts, host, ledger, service.
