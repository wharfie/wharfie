# Run a workflow on a trusted node (internal proof)

This is an opt-in checkout experiment for [#136](https://github.com/wharfie/wharfie/issues/136).
It has no packaged command, automatic discovery, public resident switch or
production deployment profile. Use the pinned Node/npm checkout toolchain on
macOS or Linux with `openssl` available:

```sh
npm ci
npm test -- --runInBand --detectOpenHandles --runTestsByPath test/runtime/trusted-node*.test.js
```

The [suite](../../test/runtime/trusted-node.test.js) creates disposable
certificates and private temporary application copies, binds loopback port
**0** (OS selection), and reaps the children. It
needs no account, existing data root, fixed port or cloud credentials. The
application increments a number twice; the second invocation consumes the
first invocation's persisted output. Check the assertions on worker PID,
physical entries, verified ledger history, schedule cursor and run outputs.
The **coordinator** selects and settles work. The **worker** runs the authored
activity. A test-only parent brokers one conditional lease redemption; it
does not forward activity inputs or results. Those travel over TLS.

## Provisioning and operating the internal port

The checkout modules are [registry.js](../../src/core/runtime/trusted-nodes/registry.js)
(grants and leases), [transport.js](../../src/core/runtime/trusted-nodes/transport.js)
(TLS listener and pins) and [dispatch.js](../../src/core/runtime/trusted-nodes/dispatch.js)
(resident adapter).

1. Provision the same immutable application revision independently at both
   ends. Use distinct TLS leaf keys and exchange the exact public leaves over
   a trusted provisioning channel. The worker certificate must identify its
   host. Use dedicated credentials, never command-line private keys. The
   fixture uses short-lived self-signed leaves and an independently staged
   coordinator role credential on the replacement.
2. Make one exact grant. The operator chooses the deployment, node identity,
   application revision, activity and required target; an advertisement is
   not permission. `certificatePin` hashes DER bytes. Example for one Linux
   worker, with the revision and certificates supplied by provisioning:

   ```js
   const grant = {
     deploymentId: 'test-site',
     nodeId: 'east',
     appId: 'trusted-counter',
     revisionId,
     activityId: 'increment',
     workerPin: certificatePin(workerCert),
     coordinatorPin: certificatePin(coordinatorCert),
     required: { platform: 'linux', architecture: 'x64', runtime: 'node-24' },
   };
   const registry = createTrustedNodeRegistry(control);
   await registry.enroll(grant, ledger.getCoordinatorAuthority());
   ```

   The accepted vocabulary is Linux or Darwin, x64 or arm64, Node 24. All
   fields are mandatory. `control` contains the ledger's exact `db`, `tableName`
   and `payloadStore`; the ledger must be authority-bound. The first enrollment
   pins one deployment per application in that table. Enrollment is an
   out-of-band create-only transaction, not a reusable join token. A node ID
   and worker leaf can each be used once in that lineage. After an ambiguous
   response use `registry.inspect(grant)` against the same table. A different
   grant for the same ID fails closed.

3. Start `openTrustedNode({ listen, credentials, grant, execution, consume })`
   using the worker's local execution binding. Credentials at each end are
   `{ key, cert, peerCert }` buffers. Supply one leaf per certificate buffer,
   not a certificate bundle. `consume` must return the acknowledgement
   from `advanceNodeLease(control, pinnedGrant, lease, 'consume')` in the
   original transaction domain. This is a trusted, independently provisioned
   capability: do not accept a grant, control route or approval from the wire.
   The fixture implements this port over private parent-child IPC. A production
   restricted provider endpoint and its provisioning are still needed.
4. In the coordinator's existing resident, supply
   `createTrustedWorkflowDispatch({ control, deploymentId, grant, credentials, endpoint })`
   as `runWorkflowActivity`. Endpoints are explicit `{host, port}`
   pairs. One port selects one activity/worker; an ineligible selection fails
   instead of silently executing locally. This port does not place manual
   activities. If the worker cannot be reached, or ends the connection after
   a valid hello and before the claim, the resident stays up and leaves
   the step `RUNNABLE` without a claim. It holds back the workflow steps for
   that activity, serves other ready work and tries the oldest held step again
   after about a second, or once the current local attempt ends.
   Nothing reports that wait except the queued run itself. A refused identity,
   placement or revoked grant still stops the resident with an error. So does
   a connection that ends before a valid hello: TLS 1.3 can report a refused
   certificate that late. Each try runs in the resident's single work loop, so
   an address that never answers can delay other work by up to 30 seconds.
   The harness rejects local dispatch. See
   [the resident wiring](../../test/helpers/trusted-node.js) and
   [child process](../../test/fixtures/trusted-node-child.js).
5. To revoke, call `registry.revoke(grant, ledger.getCoordinatorAuthority())`
   under current authority. Check for `REVOKED`. Rotate by retiring the old
   grant, provisioning fresh keys and a new node ID, enrolling the new exact
   grant and restarting the listener/dispatch port. Retain the tombstone,
   certificate reservation and lease evidence. `await node.close()` closes
   the listener and waits for active sessions to finish. A stalled redemption
   or handler that ignores cancellation can delay shutdown.
   If revocation wins before redemption, the worker cannot enter the handler.
   If redemption wins, the handler can still start or finish, but revocation
   fences later log and terminal writes. Treat inputs, evidence and logs as
   application data. Enrolled applications and machines are trusted, not
   sandboxed peers.

## What the failure boundaries mean

- The worker advertises its actual host target and a fresh challenge on
  mutually authenticated TLS 1.3. Each connection carries one attempt, bounded
  to 30 seconds and 8 MiB total. Evidence repeats the input, output and logs;
  the limit admits any one input and output that the workflow ledger accepts. The
  clock starts at connect, so slow claim, start or redemption writes use it too. These are
  transport limits, **not** authority expiry or a hard stop for handler code.
  Lost delivery is not retried in the socket layer.
- An operator cancellation is delivered to the worker as the protocol's
  cancel frame. The run becomes `CANCELLED` only from the worker's own verified
  terminal. If that evidence does not return, or a resident drain expires, the
  started step stays uncertain. A workflow `timeoutMs` is measured against the
  **worker's** clock, so keep both hosts synchronized. The ledger rejects an
  expiry claimed before its own deadline, which leaves the step uncertain.
- The resident checks the exact manifest plan, then uses the ordinary
  workflow claim/start path. An extra condition compares the active grant
  alongside the ledger's coordinator and attempt fences. A local
  `admission pause` still drains accepted remote steps on the paused revision.
  A recovery close prevents new placement, including a redemption racing that
  close. Only a newly authorized start issues a lease. Issuance and one-shot
  redemption each compare the current admission generation, live `STARTED`
  projection, epoch, invocation generation and token in one transaction.
  The lease binds the whole start frame and challenge
  by digest. Logs and verified terminal writes require the consumed lease and
  active grant **in the same transaction**. Recovery uses the original
  coordinator-bound ledger so revocation cannot prevent safe settlement.
- After worker `SIGKILL` following physical entry, inspect the `BLOCKED` run
  and `UNCERTAIN` invocation. Rejoining permits fresh work; it does not retry
  a possibly executed handler. Resolve uncertainty from independent evidence.
  A retained pre-start claim instead permits ordinary recovery and a fresh
  generation. A connection lost between claim and start releases the claim as
  an `ABANDONED` attempt and waits for the same retry. There is no
  unmanaged-effect exactly-once guarantee.
- A separate connection-loss case breaks only the data connection after
  physical entry. It keeps the lease broker reachable and reconnects to the
  same worker PID. Repeating the original submission must return the same
  blocked run. The physical entry log must show `30` just once, followed by
  `50` and `51` from new work. A successful reconnect does not resolve the
  earlier uncertainty.
- The coordinator-loss fixtures deliberately cut a settled, sealed LMDB
  checkpoint under a closed barrier. One kills the owner before the second
  start. Another pauses renewal and holds a real terminal transaction until
  after takeover. The successor observes an unchanged RVN, advances the epoch,
  reconstructs history, hydrates an empty replica, adopts readiness and
  reopens admission. The resident schedule observer resumes the retained
  minute cursor with a controlled clock. Check for one scheduled run (worker
  inputs `100`, `101`) in each case. After the kill, the interrupted workflow
  returns `42` on generation two of its second step. After the partition,
  the delayed terminal loses and the step stays uncertain. The physical
  inputs `40` and `41` occur just once in either case.

This is one-host, independent-process evidence. The persistent provider-shaped
test client substitutes for DynamoDB and injects topology validation; the
payload and snapshot distributions are local filesystem fixtures. The proof
controls service ownership and the interruption points, including the pause
after renewal outside the fixture's directory lock. It does not certify live
provider behavior, arbitrary machine or storage loss, replacement without a
sealed checkpoint, cross-host service ownership, or public automatic failover.
The activation gate remains closed. See [ADRs 0037–0042](../architecture/decisions/README.md).
