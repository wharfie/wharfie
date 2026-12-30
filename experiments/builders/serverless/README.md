# Set up and remove a disposable CodeBuild proof

[`provision.py`](../provision.py) manages one [CloudFormation stack](template.json)
in an account you own. It is separate from submissions and never starts or
stops a build. **Live operations are disabled.** The [roadmap](../../../ROADMAP.md#not-now)
requires a passing two-provider proof and an explicit capability decision.
A reviewed commit must name both records in `GATE`; there is no override
flag. Nothing here has run against AWS.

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
| IAM role | Assumed only by this project; reads `*/input` and pulls the existing `wharfie-supervisor` repository |

The supervisor image must already exist in ECR in the same account and region.
The stack does not create or delete it. It must provide
`/opt/wharfie/codebuild-supervisor` and embed the worker image whose local ID
the profile pins. CodeBuild gives every build its service role, so project
code must run only in the nested worker without a network. Nested Docker needs
the project's privileged mode. That isolation still needs a live proof.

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

Inventory checks the live project, role policy names and stack parameters. It
does not detect an administrator's edits to the bucket or inline policy text.
The build limit and timeout are not an account-wide billing cap.

## Remaining blockers

- Both gate records, and an approved supervisor image.
- A result channel. The current contract defines only `<dispatch>/input`, so the
  role cannot write results.
- A live submission port, input cleanup and independent stop evidence.
- Live proof of the trust policy, role isolation, account build quota, CLI
  error codes and cleanup.

The [worker workflow](../../../.github/workflows/builder-worker.yml) runs
`provision_test.py` with a fake provider and no cloud access.
