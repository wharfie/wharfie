# Deployment journal capacity

## How long can one deployment run?

**Keep the finite journal for now.** A deployment updated daily has about
3.7 years of ordinary updates in the example below. A 15-minute **observation**
schedule does not use up that budget. A 15-minute **release** schedule would
exhaust it in just over two weeks. Do not use this deployment model for that
cadence without planning a replacement.

The limit is 4,096 immutable records including generation zero. The last
32 are reserved for recovery and destruction. For a settled deployment at
generation `g`, the ordinary update budget is:

```text
used records       = g + 1
remaining switches = max(0, floor((4096 - 32 - used records) / 3))
```

Use the latest validated generation, not elapsed time, disk bytes or the
number of files including temporary files. A pending switch must settle first.
The [journal admission check](../../src/core/runtime/single-node-deployment-journal.js)
requires room for all three writes before starting a switch.

| Operation | Added records | What advances the controller journal |
| --- | ---: | --- |
| First apply, Hetzner fixture | 16 | Initial record and provisioning, three prepare/complete pairs, two address observations, provisioned, SSH host, activating, activation evidence, settlement, active |
| [Update](../../src/core/runtime/single-node-deployment-update.js) or [rollback](../../src/core/runtime/single-node-deployment-rollback.js) | 3 | Intent, activation evidence, settlement |
| Lost activation reply followed by successful recovery | 3 total | Recovery finishes the existing transition; the intent is not written twice |
| Prepared transition abandoned before activation evidence | 2 total | Intent and abandonment; a new request consumes its own budget |
| Repair of an already active release, settled rollback replay, status, exec or normal soak tick | 0 | No new deployment transition; guest workflow history and controller sample receipts are separate |
| Interrupted purge and resumed destruction, Hetzner fixture | 8 total | Start destruction, three prepare/complete pairs, destroyed |

The switch rows assume the original intent stays valid. If the guest retired
or reopened a pending `--drain` request, continuing to the target
[renews the intent](../../src/core/runtime/single-node-deployment-journal.js).
Each renewal adds one record and must pass the same three-write admission
check. Count renewals separately; the proof does not exercise them.

These are counts from the [capacity proof](../../scripts/verify-deployment-journal-capacity.js)
and the paths above, not a provider-independent upper bound on apply or
cleanup. Other observations and retries can advance the journal. In the proof
report, check `seed.initialActiveGeneration + 1`, `update.recordsWritten`,
`repair.recordsWritten` and `destroy.recordsWritten`. The seed inserts some
abandonments to hit the exact reserve boundary; exclude those from a
success-only estimate. Use the observed generation for AWS as well.

Starting at generation 15 leaves 4,048 ordinary records:

- **1,349** successful switches, or **674** update/rollback pairs plus one
  switch. One abandoned attempt before each success reduces this to **809**
  successes. A refusal before intent costs nothing.
- **192** scheduled workflows in 48 hours or **288** in 72 hours add no
  deployment records in steady state. Apply, release switches and teardown
  remain separate. The same interval used to ship releases instead would
  consume 288 records **per day**.

Revisit rollover before adopting a cadence that cannot fit the intended
deployment lifetime. Until then, plan migration with time for rollback, data
transfer and independent cleanup. Never remove generations, reset the counter
or spend the recovery reserve to admit an update.

## Reproduce the boundary

Run the local near-limit acceptance proof from a checkout using the pinned Node
version:

```sh
node scripts/verify-deployment-journal-capacity.js \
  --report /absolute/new/journal-capacity-report.json
```

The report destination must be new. Without `--report`, the supervisor chooses
a temporary report path and prints it before starting. An independent 45-minute
deadline bounds the worker; its owned temporary journal files are removed after
success, failure, or forced termination. The bounded report survives cleanup.

The proof seeds a valid history close to the 4,096-record limit, then uses fresh
production filesystem stores and update, recovery, and destruction coordinators
to verify:

- An interrupted final allowed update recovers from a fresh controller.
- New updates refuse before remote mutation or any journal write when the
  update budget reaches the 32-record recovery reserve.
- Recovery of the current release remains available without extra journal writes.
- Interrupted destruction resumes from a fresh controller and completes within
  the reserved records.
- Refused operations preserve the exact journal bytes and the owned fixture is
  removed at the end.

This is local evidence: provider and remote activation operations are injected,
and no cloud resources or credentials are used. The report records operation
durations, byte and record counts, refusal checks, and cleanup results. Cloud
soaks and packaged lifecycle acceptance provide separate evidence.

Journal validation reuses only exact immutable objects returned by a successful
complete-document validation in the current process. Mutable inputs, copies,
and newly parsed disk records still receive full validation. Every store read
and commit rereads disk history and verifies canonical bytes, predecessor links,
and allowed transitions. This optimization changes neither the stored journal
format nor its record limits or recovery reserve.

## Concurrent publication and recovery

Writers stage private `.journal-….tmp` files and claim an immutable generation
with a hard link. If another writer wins, reread the journal before deciding on
the next transition. Readers can see the previous generation or the newly linked
one; they never clean up files.

After validating the history, the next writer removes temps that can no longer
publish: those already linked, and those staged for a generation that has since
been claimed. A temp for the next generation might belong to a live writer, so
it stays until that generation is claimed, even if its writer crashed. A journal
with more than 16 temps is refused. Never delete a temp based on its age. If the
journal refuses a scan, stop competing operations and preserve the private
directory for inspection, including all links.

Temp names have not changed, so controllers packaged with an earlier Wharfie
version can still read and recover the same journal.
