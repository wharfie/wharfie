# Make the native builder usable

Proposal for [#359](https://github.com/wharfie/wharfie/issues/359), against
`8ff96b76`. The commands below are the intended experience, not instructions
for v0.0.20. The goal is to edit on a laptop with no Node, Rust, Cargo,
Docker, Python, local daemon or Wharfie checkout. An application author can
install one small native `wharfie-builder` binary, use the system SSH client
and an existing trusted Linux worker, then retrieve a verified executable.
Keep the main `wharfie` CLI and embedded `<app> wharfie` separate. An optional
convenience wrapper can come later.

```sh
wharfie-builder check --host forge
wharfie-builder build --host forge --output ./my-app
wharfie-builder inspect --submission edit-1
wharfie-builder cancel --submission edit-1
```

1. **Native end to end.** Extend `client/` beyond local recording by porting
   the controller functions of `remote.py` into Rust. Use the existing
   pinned SSH exchange, host supervisor and isolated workers. Keep planning,
   private snapshots, explicit placement, mapped diagnostics, durable
   submission IDs, cancellation, reconnection and verified downloads.
   Preserve local development and avoid implicit uploads or paid fallback.
2. **Real applications.** Remove the hardcoded `count-words` dependency.
   Start with standalone locked Wharfie Rust applications. Resolve how an
   author registers a project and prepares dependencies for offline checks
   and release builds on the host. Prove a second, independent project.
3. **Installation.** Ship checksummed native binaries for Apple silicon
   macOS and Linux x64. Document installation and worker setup. The main
   preview package should remain provider-free. Audit what someone using
   a released version can actually access, including the recent Rust MCP
   usage and schedule health features on `master`.
4. **Real-world acceptance.** Test from a separate clean laptop to a named
   host. Exercise dirty edits in two worktrees, a lost launch reply, restart,
   cancellation, slot reuse, cleanup, download, clean Linux execution and
   replay. Measure latency, laptop CPU and cost against the local baseline.

Serverless `--remote` is a later placement subject to the existing
two-provider and capability gates. Warm sessions are conditional on
measurements. A GitHub runner's loopback result is not a laptop trial.
