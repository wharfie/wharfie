# Check one recorded edit on disposable hosted Linux

The [worker proof](../../.github/workflows/builder-worker.yml) runs the native
[recording client](client/README.md) and worker together on one GitHub runner.
Only use operator-trusted projects. The fixture's host name and key are dummy
values. The proof does not contact a host, submit to AWS, or grant permission
to transfer a recording.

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

- `host/placement.py` performs a source-free, authenticated capability
  probe. Configure a dedicated client key and externally verified Ed25519
  public host key (two fields without a comment). The fixed command expects
  the operator's capability endpoint; no agent or forwarding is used.
  Registration, a detached remote supervisor and a real two-client trial
  remain open. Neither a local plan nor a compatible answer starts a job.
- `serverless/reservations.py` uses a fake submission port. A single private
  controller commits the rounded maximum compute charge and dispatch ID
  before calling it. An ambiguous response retains the slot even past token
  expiry. Bind an independently verified build ID before marking it stopped;
  the compute allowance never refunds cancellations. Storage, logs and
  network charges are excluded. This is not an account-wide billing limit.
  CodeBuild remains blocked on independent stop evidence, a durable lookup
  after token expiry, service-role separation and verified cleanup.

Run `python3 -B experiments/builders/worker_test.py` on a CI runner for the
provider-free fault cases. The Docker proof drops requests and replies on
both sides of admission and loses the completion reply. It counts frozen
check invocations separately from container starts: zero for a pre-claim
withdrawal and one each for the broken edit and its fix, including replay.
A separate sentinel checks cancellation while a child is running. These
results do not establish placement parity, remote performance, lease
eligibility or executable identity.
