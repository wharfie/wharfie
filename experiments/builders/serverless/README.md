# Run a check in a disposable CodeBuild proof

[`provision.py`](../provision.py) manages one [CloudFormation stack](template.json)
in an account you own and never starts or stops a build.
[`codebuild.py`](../codebuild.py) submits, inspects and cancels one recorded check.
**Live operations are disabled** in both. The [roadmap](../../../ROADMAP.md#not-now)
requires a passing two-provider proof and an explicit capability decision.
A reviewed commit must name both records in `provision.GATE`; there is no
override flag. Nothing here has run against AWS.

## Preview

Use the `serverless.json` and `codebuild.json` from the
[serverless preview](../remote.md#serverless-preview). The project name must
start with `wharfie-`, with one or two slots. Preview needs no credentials:

```sh
python3 -B experiments/builders/provision.py preview
```

It prints the account, region, both image digests, limits, resource types,
remaining blockers and a digest of the whole plan, including the template.

| Resource | Boundary |
| --- | --- |
| CodeBuild project | On-demand medium Linux; 1-2 concurrent builds, 5-15 minute timeout, 5 minute queue; no source, trigger, fleet, cache, logs or retry |
| S3 bucket | Private, TLS only; objects and incomplete uploads expire after one day. S3 deletes asynchronously, so allow about two |
| IAM role | Assumed only by this project; reads `*/input` and `*/cancel`, creates but cannot replace `*/result`, and pulls the existing `wharfie-supervisor` repository |

## Supervisor image

Start from a reviewed worker image that already exists locally (see the
[toolchain contract](../README.md)). Name it by full image ID; tags are refused.
On a Linux x64 machine with Docker:

```sh
python3 -B experiments/builders/codebuild_image.py WORKER_IMAGE_ID /new/context
docker build --file experiments/builders/serverless/Supervisorfile \
  --build-arg BASE=ubuntu@sha256:REVIEWED_24_04_DIGEST /new/context
```

The first command prints the worker's config digest. Use that value as `image`
in `serverless.json`; it can differ from the ID a containerd-backed engine
shows. The context holds only the [runtime modules](../codebuild_image.py), the
locked Cargo files and the worker archive. Review and push the result to
`wharfie-supervisor` in the same account and region, then pin its registry
manifest digest as `supervisor`. The stack never creates or deletes that
repository. Ubuntu packages are not pinned: the approved digest is the pin.

CodeBuild gives every build its service role, so only the
[supervisor](../codebuild_supervisor.py) may hold it. It starts a private Docker
daemon with no bridge, loads the embedded worker, and calls `worker.run` as an
unprivileged user with a clean environment. Project code runs only in that
offline container. Nested Docker needs the project's privileged mode.

## Lifecycle once the gate opens

These need AWS CLI v2 and a named profile for the exact account. Ambient AWS
variables are ignored. Approve the digest from preview, then poll:

```sh
python3 -B experiments/builders/provision.py setup --profile NAME --approve DIGEST
python3 -B experiments/builders/provision.py inventory --profile NAME
python3 -B experiments/builders/provision.py teardown --profile NAME --approve DIGEST
```

Exit status is 0 when ready or closed (teardown requires closed), 3 when more
work or evidence is needed, and 1 when refused or unresolved. Protect and back up
`~/.wharfie-builder/provision.sqlite`; it holds the ownership token and stack ID.

- **Setup** refuses existing names, records its intent, then requests the
  stack once. After a lost reply run `inventory`. It adopts only a stack with
  the recorded random token. A failed stack stays for inspection.
- **Teardown** requires a quiescent controller. It refuses active builds,
  stored inputs or uploads, and unsettled reservations. It checks the stack
  token, original template, parameters and each surviving resource's stack ID
  tag. It deletes only the recorded stack ID; repeat it until `closed`.
- **Closed** requires the deleted stack, plus separate CodeBuild, IAM and S3
  reads showing no project, role or bucket. All known builds must still be
  listed and complete. A creation request with no reply and no visible stack
  stays unresolved regardless of elapsed time. Project names are not reused.

Inventory checks the live project, role policy and trust text, bucket expiry and
versioning, and stack parameters. It does not detect an administrator's edits to
the bucket policy, encryption or public access settings.
The build limit and timeout are not an account-wide billing cap.

## Submit, inspect and cancel

Without `--live` the command is an offline preview. With it:

```sh
python3 -B experiments/builders/codebuild.py edit-1 --live submit --profile NAME
python3 -B experiments/builders/codebuild.py edit-1 --live inspect --profile NAME
python3 -B experiments/builders/codebuild.py edit-1 --live cancel --profile NAME
```

Exit status is 0 once the reservation has settled, 3 while a build, receipt or
cleanup is pending, and 1 when refused or unresolved. **Settled does not mean
passed.** Only `result.job` with `complete` + `success` and its `check` receipt does.

- **Submit** requires a ready setup that matches the approved plan. It reserves
  the maximum charge, creates `<dispatch>/input` only if absent, records launch
  intent, then calls StartBuild once. Repeating it never uploads or launches again.
- **Inspect** pages through the project's builds, even long after the
  idempotency token expires. It accepts one build whose image, role, buildspec,
  limits, disabled logs and dispatch variables all match.
- **Cancel** creates `<dispatch>/cancel`. The supervisor polls for it, removes
  the worker container and reports. If StartBuild was never requested, cancel
  fences it, verifies the upload by checksum, removes the input and refunds
  the reservation only after inventory is clear. `--force` also calls
  StopBuild, which can destroy the evidence needed to settle.

Reservations move from `unknown` (staging) through `launching` and `accepted` to
`stopped`, or from `unknown` through `withdrawing` and `withdrawn` to
`expired`. A lost upload reply with no matching object stays `withdrawing`:
an empty listing cannot rule out a late write. Keep the controller database
and repeat inspection. Upgrade only while no reservation is open.

### Result contract

The supervisor creates one `<dispatch>/result` of at most 256 KiB:

```json
{"kind": "wharfie.builder.codebuild-result.v1", "build": "BUILD_ARN", "dispatch": "SHA256",
 "stopped": true, "reason": null, "job": {"attempt": "...", "state": "complete", "...": "..."}}
```

`job` is the worker's ledger row with its mapped diagnostics and `check` receipt,
or null. `reason` is null, `cancelled`, `deadline`, `supervisor-error` or
`result-limit`. `stopped` means the build's own engine never started, exited
before it became ready for a launch, or listed no containers and then exited.
The controller binds the reply to the build,
dispatch, request, source and attempt, and saves it before deleting the object.
It only reports results after settlement. A failed outer build cannot
publish a successful check, even if the nested compiler finished first.
Protect and back up `~/.wharfie-builder/codebuild.sqlite`, which holds it.

Capacity returns only when all of these hold: a terminal provider status, a
`stopped` receipt, and separate reads showing no objects, uploads or log streams
for the dispatch. A forced, timed-out or failed build with no receipt keeps its
slot and blocks teardown. The input is still deleted. An upload or StartBuild
that AWS refuses outright, for example over the account build quota, is treated
like a lost reply: it also keeps its slot and blocks teardown. A staged input
then waits for the bucket's expiry.

The supervisor withdraws work 75 seconds before the build timeout to leave time
to report. Pulling the image and loading the worker use the same budget, so
prefer 15 minutes. A recording also expires ten minutes after it is made.

## Checks

The [worker workflow](../../../.github/workflows/builder-worker.yml) runs
`provision_test.py`, `codebuild_supervisor_test.py` and `codebuild_test.py`
against a fake provider and engine. It then runs `codebuild_proof.py` on
a disposable Linux runner. This builds the supervisor around the job's
own worker. The local queue loses each launch reply; a reopened controller
must find the queued build and retain its reservation. The nested engine
runs a cold broken edit, a seeded fix and a queued cancellation without
network access, with a directory in place of S3. Each needs a stop receipt,
empty inventory and the original charge. This does not exercise AWS.

## Remaining blockers

- Both gate records, and an approved supervisor image in ECR.
- Live proof of the trust policy, role and metadata isolation, nested engine,
  conditional result permission, account build quota, CLI options and error
  codes, and cleanup.
- A decision on what evidence may settle a build that left no stop receipt, or
  an upload or launch that AWS refused.
