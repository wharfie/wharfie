# Check one recorded edit on disposable hosted Linux

The [worker proof](../../.github/workflows/builder-worker.yml) runs the native
[recording client](client/README.md) and worker together on one GitHub runner.
Only use operator-trusted projects. `worker_proof.py` uses a dummy host
identity. The separate [SSH proof](ssh_proof.py) generates disposable keys
and sends explicitly authorized fixture recordings over loopback on that
runner. Neither test submits to AWS.

1. Build a disposable image from a native toolchain and the fixed public
   fixture. Only the seed stage can fetch. Use the resulting local image ID,
   never a floating tag, in the worker profile. The supervisor calls
   `qualify` without a source mount before admitting any requests. It checks
   the actual versions and seed directories. The job checks those versions
   again and resolves the locked inputs offline before starting Cargo check.
   This image is not a deployment recommendation.
2. Record the broken and fixed edits separately. The worker accepts a
   matching receipt, profile and digest, validates every blob, and requires
   byte-identical Cargo inputs to the seeded fixture. The private spool and
   supervisor are trusted. New dependency graphs need a new reviewed seed.
3. One SQLite file per principal serializes admissions. `reserve` returns the
   original attempt on replay; `claim` alone gives one caller the launch
   right. A queued cancellation or expired start is a proven non-start.
   Cancellation after claim requests a stop. It wins over a later success.
   Drain refuses queued and new jobs; revoke also requests in-flight stops.
4. Run as a non-root user with only the admitted source mounted read-only.
   Each attempt gets its own bounded tmpfs, Cargo cache, target and home.
   No host network, Docker socket, job database, keys or other checkout
   is mounted. A watchdog inside the container bounds command lifetime.
   The parent limits the output stream, emits mapped diagnostics, checks the
   exact non-fresh Cargo target and removes the container by full ID before
   releasing the slot. Each diagnostic includes the request `digest`, attempt,
   submission and `sourceDigest` (SHA-256 of just the ordered, compact UTF-8
   manifest, including modes, exclusions and byte counts).

Only `complete` with `outcome: success` means the check passed. Use
`reconcile(ledger, submission, digest, attempt)` after a lost reply; omit
the attempt if acceptance never reached the caller. A missing result or
stranded claim is unknown:
do not launch again or credit capacity. Retain the database and inspect the
exact `wf-<attempt>` on the original engine. Removal failure, supervisor loss
or lost dispatch evidence needs operator reconciliation. An empty name lookup
alone proves nothing. The prototype has no automatic orphan collector.

## Placement boundaries

- [Named hosts](remote.md) use a private ledger per principal, an independent
  Linux supervisor, and a pinned capability greeting on each SSH connection.
  The supervisor reconciles known full container IDs on restart. A lost
  creation or removal reply still needs operator reconciliation.
- The [CodeBuild controller](serverless/README.md) uses
  `serverless/reservations.py` to commit the rounded maximum compute charge
  and dispatch ID on a single private controller before staging. An
  ambiguous response retains the slot even past token
  expiry. Bind an independently verified build ID before marking it stopped;
  the compute allowance never refunds cancellations. Storage, logs and
  network charges are excluded. This is not an account-wide billing limit.
  Provider-free tests cannot establish live launch recovery, independent
  stop evidence, service-role separation or verified cleanup.

Run `python3 -B experiments/builders/worker_test.py` on a CI runner for the
provider-free fault cases. The Docker proof drops requests and replies on
both sides of admission and loses the completion reply. It counts frozen
check invocations separately from container starts: zero for a pre-claim
withdrawal and one each for the broken edit and its fix, including replay.
A separate sentinel checks cancellation while a child is running. These
results do not establish placement parity, remote performance, lease
eligibility or executable identity.
