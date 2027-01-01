# Single-node deployment

[Route by behavior](node-review.md): existing provider controllers remain
active. Check that guest commands cannot add new Node recovery decisions.

For status start with `deriveDisposition` in
`src/deployment/single-node-deployment-status.js`. Creation and validation
must agree on status, reason and next action. Follow provider observations
in `providers/{aws,hetzner}/single-node-status.js` and remote reads in
`single-node-remote-status.js` (`inspectSingleNodeRemoteStatus`). An unavailable
observation is not success. `single-node-remote-exec.js` handles operations
and recovery, including their own preflight reads.

Use `test/deployment/single-node-deployment-status.test.js` and
`test/deployment/single-node-remote-status.test.js`, then
`test/cli/cmds/deployment-command.test.js` and the matching provider suites.
Update `docs/guides/cli/deployment-status.md`. Check wrong-app and historical
revision cases without writing the journal. For recovery, run the synthetic
SSH repair, restore and update jobs. Live deployment has separate policy.

Keep AWS loading behind the host boundary. `packages/aws` is the optional
companion. Historical controller evidence is outside the active provider.
Dependencies: contracts, host, ledger, service.
