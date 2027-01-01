# Paired M1 merge check

[Wharfie CI](../../../.github/workflows/ci.yml) runs the `pr` inventory on
every pull request to `master`, push to `master` and manual dispatch. Both
paired jobs check out and verify the PR head SHA, or `github.sha` for a push
or dispatch. They use separate GitHub-hosted Ubuntu 24.04 x64 runners,
read-only repository access and no persisted checkout credentials.

The existing `build` check requires `node-free`, `rust-runtime`,
`paired-producer` and `paired-qualification` alongside its other prerequisites.
Only `success` counts. **Re-run all jobs** after a failure: a rerun changes
`GITHUB_RUN_ATTEMPT` even when the commit and `GITHUB_RUN_ID` stay the same.
Both the verifier and `build` reject a producer from an earlier attempt.

## Produce the evidence

`paired-producer` has 180 minutes for the serial proof. Follow
[BUILDS.md](BUILDS.md) for host tools and the cold and warm builds. The
[driver](../driver/README.md#reproduce-on-github-actions) needs `/proc`,
permission to trace its own children and Python 3.11+ with
[SQLite image and JSON support](../driver/PUBLICATION.md). Use the same Go
installation throughout, with `GOTOOLCHAIN=local`, `CGO_ENABLED=0`,
`GOENV=off` and `GOWORK=off`. Use `RUSTUP_TOOLCHAIN=1.100.1`. The
[foreign roots](foreign/README.md) require `.nvmrc`, the npm version from
`package.json#packageManager`, `npm ci` and the native LMDB adapter.

From the verified repository root with `CANDIDATE_SHA` set and both output
paths absent, the job runs:

```sh
python3 -I -B -S conformance/v1/qualification/test_build_verify.py -v
python3 -I -B -S conformance/v1/qualification/test_ready.py -v
python3 -I -B -S conformance/v1/qualification/test_subjects.py -v
python3 -I -B -S conformance/v1/qualification/test_receipts.py -v
python3 -I -B -S conformance/v1/qualification/test_paired.py -v
bash conformance/v1/qualification/build.sh "$RUNNER_TEMP/paired"
python3 -I -B -S conformance/v1/qualification/paired.py produce pr "$RUNNER_TEMP/paired" "$RUNNER_TEMP/m1-evidence"
```

The [PR inventory](README.md#prepare-the-m1-inventory) requires 26 partitions,
183 instrumented and 129 release cells per engine (624 total), plus the
independent judge's 22 controls once per attempt. The separate `promotion`
mode adds the 60000 ms trials. Dispatch still runs `pr`. This workflow grants
no release or publication authority.

## Check the handoff

The producer writes `manifest_sha256` to its step output on success. It
uploads only the flat files under `m1-evidence/` as the immutable artifact
`wharfie-m1-<run ID>.<attempt>` for seven days. Keep builds, stores, private
driver inputs and scratch directories on the disposable runner.

`paired-qualification` runs even if the producer failed, was skipped or was
cancelled. Before downloading, it requires producer success, the current
attempt's name, one positive artifact ID and two lowercase SHA-256 outputs.
The pinned action downloads that ID from this run into a new private
directory. The verifier checks the ZIP against `artifact_digest` before
writing flat files with exclusive creation. It runs only checkout code,
passing the producer's separate manifest digest to the [receipt checks](RECEIPTS.md):

```sh
python3 -I -B -S conformance/v1/qualification/paired.py aggregate pr "$RUNNER_TEMP/download" "$MANIFEST_SHA256"
```

Missing outputs, a missing artifact, changed bytes or an incomplete
comparison block `build`. The handoff trusts the reviewed checkout,
hosted runners and pinned actions. The digests bind the transferred bytes;
they cannot authenticate a compromised producer.
