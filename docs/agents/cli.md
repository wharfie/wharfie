# Command mounts

[Route by behavior](node-review.md): check both mounts for new Node
transitions even when the change appears limited to argument parsing.

Source commands start at `src/cli/entry.js`; the embedded operator starts
at `src/cli/packaged/index.js` or `with-mcp.js`. Keep command order explicit
and construct fresh instances. Dispatch private runtime commands before
argv. Developer CLI arguments and `<app> wharfie …` must stay separate.

Run `test/cli/entry.test.js` and the affected suites in `test/cli/cmds/`
and `test/cli/packaged/`. Compare help order, exit status, stdout and stderr.
Update the relevant `docs/guides/cli/` page and `test/cli/docs/` suite.
Source mounts may use contracts, host, storage, operator and packaging;
packaged mounts use contracts, host, application-state, service, deployment
and operator. Test packaged changes with the Linux SEA proof.
