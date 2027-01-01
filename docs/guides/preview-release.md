# Preview releases

The published [v0.0.20 preview](https://github.com/wharfie/wharfie/releases/tag/v0.0.20)
is available on npm's `preview` channel. Its manifest records source commit
[`84bd9bc39e03fbf713055a4a59081c3283abb229`](https://github.com/wharfie/wharfie/commit/84bd9bc39e03fbf713055a4a59081c3283abb229).
Use the [recipient handoff](recipient-preview.md) to build, share, keep work
running on Linux, reconnect, and clean up with that exact release. v0.0.20
includes the [fix for operator reads during writes](https://github.com/wharfie/wharfie/issues/183).
The [v0.0.18 tag](../../ROADMAP.md#release-state) was never published.

Wharfie previews are experimental, intentionally outside npm's
`latest` channel, and supported only for evaluation. The npm package requires
Node `>=24.13.1 <25`. A provider-free, Node-free standalone CLI is produced for
Linux x64 glibc; other standalone targets remain application-build targets,
not Wharfie CLI release downloads.

Install the exact Node-hosted preview version with:

```bash
npm install --save-dev @wharfie/wharfie@0.0.20 --save-exact
./node_modules/.bin/wharfie --help
```

Use `@wharfie/wharfie@preview` to follow the moving evaluation channel instead.
Do not omit a version or channel: preview publication does not move `latest`.
For a Node-free Linux x64 glibc installation, download the versioned binary, its
artifact record, `preview-release.json`, and `SHA256SUMS` from the matching
[v0.0.20 prerelease](https://github.com/wharfie/wharfie/releases/tag/v0.0.20).
Verify the checksums before running the binary:

```bash
sha256sum --ignore-missing --check SHA256SUMS
chmod +x wharfie-v0.0.20-linux-x64
./wharfie-v0.0.20-linux-x64 --version
```

Expect version `0.0.20`. The recipient of a generated application likewise needs
no separate Node installation, while the Node-hosted author/build recipe uses
Node 24.13.1 and npm 11.12.0.

**v0.0.20 had hosted checks only.** No live AWS or Hetzner checks, operational
soak or in-place upgrade from v0.0.19. Use a fresh data root or new deployment.
See the [versioned evidence](recipient-preview.md#release-evidence).

GitHub also records build-provenance attestations for every release asset.
With a current GitHub CLI, verify a downloaded asset against this repository:

```bash
gh attestation verify wharfie-v0.0.20-linux-x64 \
  --repo wharfie/wharfie
```

`preview-release.json` binds one exact four-artifact set: the core npm tarball,
AWS companion tarball, Linux x64 glibc standalone CLI, and its adjacent native
Wharfie `.artifact.json` record. It records the package version and tag, source
commit, npm integrity, standalone target, artifact/revision identities, byte
sizes, and SHA-256 digests.

Every release also carries a checksummed and attested
`wharfie-aws-<version>.tgz` companion. Its exact package name, version, npm
integrity, npm shasum, size, and SHA-256 are recorded in
`preview-release.json`. By default, including for v0.0.20, this is a
GitHub-release handoff. A
provider-enabled evaluator must download and checksum the matching companion
tarball, then install that exact local tarball alongside the matching core
version. Publishing `@wharfie/aws` later requires its own deliberately
configured trusted-publisher boundary.

### Opt in one future tag to paired npm publication

First confirm ownership of `@wharfie/aws` and configure a separate npm
trusted publisher for `wharfie/wharfie`, `release-preview.yml`, environment
`npm-preview`. Confirm first-publication eligibility before tagging. Set
the repository variable `WHARFIE_AWS_NPM_TAG` to the exact reviewed future
tag (including `v`). An unset variable keeps the asset-only handoff. Never
change it to retrofit an already built candidate.

Check that the frozen manifest lists **both** packages as `npm-preview`.
Approve the usual held publish job only after reviewing that candidate.
It checks both registries before mutation, publishes the retained core then
companion with provenance under `preview-candidate`, and leaves the draft
held. npm has no atomic two-package promotion. On partial failure, check the
registry against the manifest and resume the same candidate. Never replace
bytes at a published version.

Both registry consumers check the installed pair's lock and verified
attestations against the same source and tag. The draft recipient packages
from those exact registry versions. After all checks pass, promote **both**
exact versions to `preview` using the reviewed promotion procedure below.
Check both tags before approving finalization. A split pair blocks
finalization, including in recovery. Do not move `latest`. Clear the
opt-in variable after the campaign.

The downloadable standalone Wharfie CLI is deliberately sealed provider-free.
Putting the companion beside that finished executable cannot add AWS support.
To build an AWS-enabled self-deployable application, use the Node-hosted core
package with this exact companion in the builder: only the outer operator may
embed it. Ordinary application SEAs and the nested Linux deployment payload
remain provider-free.

For example, after downloading the matching companion asset and
`SHA256SUMS`:

```bash
sha256sum --ignore-missing --check SHA256SUMS
npm install --save-dev @wharfie/wharfie@0.0.20 ./wharfie-aws-0.0.20.tgz --save-exact
```

`--ignore-missing` verifies the subset downloaded into the current directory;
omit it only when every asset listed by `SHA256SUMS` is present.

## Check the 0.0.21 candidate

**Candidate only.** v0.0.20 remains the published preview. The two Rust
features below require rebuilding the application with the new resident.
Installing a different npm package or standalone builder won't change it.

From a full checkout at the reviewed commit, use Python 3.9+, Git, Rust
1.100.1 and a native C toolchain. Run on each target with temporary space
outside the checkout. The first command prepares the registry cache and needs
network access on a cold machine. The remaining commands use local inputs:

```sh
cargo fetch --locked --manifest-path sdk/rust/Cargo.toml
python3 -B sdk/rust/tests/git_consumers_test.py
python3 -B sdk/rust/tests/git_consumers.py
```

The [check](../../sdk/rust/tests/git_consumers.py) clones committed `HEAD`,
removes `origin` and pins both crates to that full revision over `file://`
Git. It vendors the SDK's locked registry dependencies offline. Each run has
a fresh Cargo home and target directory. Each external project gets a new
lockfile. Keep the two printed source IDs per project: frozen Cargo metadata
must show one copy of each crate at the expected commit, with `mcp` enabled
only for the greetings app. After frozen release builds, the check removes
the build tree and runs the relocated executables with an empty `PATH` and
separate private data roots.

- [MCP usage](rust/mcp.md#inspect-local-mcp-usage): real stdio calls
  with recording off and with `WHARFIE_USAGE=1`. Expect one success and one
  tool error, latency buckets, no test payload markers in the report or
  store, then zero calls after purge.
- [Schedule health](rust/health.md#find-a-schedule-that-keeps-failing):
  allow about four minutes for real calendar slots.
  `trigger-status --max-consecutive-failures 3` exits 0 below the threshold and 2 on the
  third failure. `--max-success-age 1m` then reports `no-recent-success`
  while `doctor --require-worker` reports healthy. Both thresholds pass
  after the next success. Invalid input exits 1.

For a public source check, set `commit` to the independently reviewed full
SHA. These modes fetch from GitHub and crates.io with fresh Cargo state.
Run the first once the commit is publicly reachable. Run the second **only
after publication**, using `source.commit` from the verified release manifest:

```sh
python3 -B sdk/rust/tests/git_consumers.py --public-rev "$commit"
python3 -B sdk/rust/tests/git_consumers.py --public-rev "$commit" --tag v0.0.21
```

Before tagging, inspect both packed READMEs and the starter against the
reviewed versions. For the local build below, from the repository root:

```sh
core=dist/preview-release/wharfie-wharfie-0.0.21.tgz
aws=dist/preview-release/wharfie-aws-0.0.21.tgz
tar -xOzf "$core" package/README.md | cmp - README.md
tar -xOzf "$core" package/examples/hello-world/README.md | cmp - examples/hello-world/README.md
tar -xOzf "$core" package/examples/hello-world/package.json | cmp - examples/hello-world/package.json
tar -xOzf "$aws" package/README.md | cmp - packages/aws/README.md
```

Record the commit, target, toolchain and results alongside the normal core
checks. This is source evidence only. [ADR 0051](../architecture/decisions/0051-rust-application-authoring.md#consequences)
still requires clean SDK and builder integration, relocated execution on the
advertised targets, recovery, update, rollback and a 48-hour service soak
before advertising Rust preview support. Keep host stores separate; follow
the [upgrade procedure](rust/upgrade.md#upgrade-or-roll-back) for existing data.

## Maintainer release boundary

Ordinary CI runs `npm run verify:release:preview`. It validates publishable
metadata, the exact self-host target, the publication guard, and a real npm
tarball without publishing or creating release state. On Linux x64 under the
exact contributor Node/npm pins, the artifact set can be built locally with:

```bash
npm run build:release:preview -- \
  --tag "v$(node --print "require('./package.json').version")"
```

The builder packs Wharfie and the required AWS handoff once, installs only the
core tarball into a clean consumer, invokes the self-package seam from the
installed package with an explicit provider-free policy, and smoke-tests the
result with an empty `PATH`. The smoke also rejects the removed
source-deployment command before creating state. Before granting
the installed self-host seam its
narrow runtime-graph authority, it hashes and independently extracts the
candidate tarball and compares the installed package's complete regular-file
tree and bytes. The source checkout still owns release orchestration and
contract validation; the actual self-package transaction runs through the
installed candidate. The output directory must not already exist, so a
previous artifact set cannot be overwritten accidentally.

The tag workflow accepts only `v<package version>` tags whose commit remains on
`master`. An unprivileged candidate job first packs both npm packages and hands
them off only after the core tarball passes the
[fresh consumer audit](development-validation.md#production-dependency-audit),
which the publication helper repeats later. The unprivileged build job tests,
builds, checksums, manifests, and retains the candidate artifacts. A small
downstream job holds the attestation identity only long enough to attest those
retained bytes. A separate consumer
matrix proves the packed starter on the minimum supported Node 24 version and
the current Node 24 release without first installing the repository dependency
graph. Candidate publication waits for those jobs and fails closed unless all
of these controls agree:

- the repository variable `WHARFIE_PREVIEW_PUBLISH_ENABLED` is exactly `true`;
- the `npm-preview` GitHub environment admits the job;
- the workflow runs in `wharfie/wharfie` on the exact version tag; and
- the publication helper's explicit release flag and environment guard pass.

The workflow runs a visible fail-closed guard step, and the repo-owned
publication helper repeats the same authorization before its first remote
mutation. The guard is not an npm package lifecycle hook: publishing a
prebuilt tarball does not give that hook a useful safety boundary.

All third-party actions in the release workflow are pinned to full commit IDs.
Immediately before each remote mutation, the helper resolves the exact tag
from the canonical Wharfie GitHub URL, peels annotated tags to the manifest
source commit, and rechecks that commit against the current canonical `master`.
It repeats those checks before GitHub finalization, so a mutable local `origin`,
moved tag, or force-pushed release authority cannot redirect publication.

Publication is a convergent sequence with a quarantine boundary. The helper
first validates `preview-release.json`, `SHA256SUMS`, the exact four artifacts,
and both packed package manifests. A stable-form candidate version must be
greater than every published Wharfie version and the current `preview` target,
preventing a stale tag from rolling the channel backward. The first phase
creates or reconciles a draft GitHub prerelease, uploads only missing assets,
and rejects any existing metadata, size, or digest mismatch. Only after that
exact draft is complete does an explicit missing-version response permit one
trusted publish. npm receives the immutable version under the deliberately
unsupported `preview-candidate` dist-tag; the automated publisher never moves
`preview`. A recovery read must match the manifest's integrity, shasum, and
attestation metadata exactly. This phase deliberately leaves the GitHub release
as a draft. After creating a draft, the helper waits up to one minute for it to
appear in GitHub's release listing. After each npm publish attempt, even if
the response is lost, it waits up to 15 minutes for that package to become
visible, including npm's publication scanning delay. The exact version, version
list, and dist-tags can appear at different times. One observation must match
the manifest, include the candidate in the version list, and show
`preview-candidate` or an already promoted `preview` pointing to it.
These waits repeat reads only. Malformed responses, conflicting
metadata, a superseding version, and authorization errors fail immediately;
a timeout leaves the candidate available for a later reviewed rerun.

While the release is still a draft, a minimum/current Node 24 matrix packs the
exact version back from the canonical public npm registry, checks its integrity
against the retained release manifest, copies the versioned hello-world
starter, and runs a plain consumer `npm install`. It requires every resolved
registry URL and the generated lockfile's installed `@wharfie/wharfie`
integrity to match the release contract before running pinned npm's
cryptographic signature verification. The verifier inspects the verified SLSA
statement and binds its package digest, repository, commit, workflow file, tag
ref, push event, and GitHub-hosted builder to `preview-release.json`; it then
runs the complete magnetic demo. This is the registry-byte-and-provenance
proof, while the earlier matrix remains the prepublication candidate-byte
proof.

Alongside the registry checks, a recipient job downloads the actual
GitHub draft assets, verifies their complete manifest/checksum/record contracts,
and runs the [author-to-recipient service proof](recipient-preview.md).
GitHub requires push access to list drafts, so this job has `contents: write`;
the download token is scoped to the verifier step and stripped from child
build and execution environments.
Draft assets are fetched only through their exact canonical GitHub API asset
URLs. GitHub can assign temporary `untagged-...` browser URLs to a draft; those
URLs are not download authority. Anonymous public downloads still require the
exact versioned browser URL for every asset.
The core and matching AWS companion are installed together in a private builder;
only the resulting application handoff reaches the isolated recipient. Neither
the build nor the target receives the GitHub download credential. Finalization
waits for both registry jobs and this recipient proof.

After those checks pass, a maintainer with an interactive, short-lived
npm session promotes only the frozen manifest's exact `version` (without
`v`). Set `VERSION` to that reviewed value. For a **paired** release,
promote the companion first and verify it before moving core:

```bash
npm dist-tag add "@wharfie/aws@${VERSION:?}" preview \
  --registry=https://registry.npmjs.org
```

For every release, promote core:

```bash
npm dist-tag add "@wharfie/wharfie@${VERSION:?}" preview \
  --registry=https://registry.npmjs.org
```

No npm credential or long-lived write token belongs in the workflow. Configure
the `npm-preview-promotion` GitHub environment with required reviewers, and
approve its finalizer only after verifying `preview` on every package marked
`npm-preview`. If promotion was interrupted, recheck both tags and complete
only the missing promotion for the same candidate. The finalizer has
GitHub contents authority but no npm trusted-publishing identity. It revalidates
the local artifact set, exact npm bytes and provenance metadata, `preview`
dist-tag, current source authority, and complete matching draft before its sole
permitted mutation: changing that draft to a prerelease with `--latest=false`.
Without the reviewed npm promotion it fails closed and the GitHub release stays
a draft. After finalization, an anonymous recipient check downloads the public
assets again and exercises the standalone binary with an empty `PATH`. That
check can report a public-distribution failure, but it does not undo publication
or move an npm dist-tag.

After the public download and [Git tag checks](#check-the-0021-candidate)
pass, update the installation examples and the `publishedVersion` in
`test/cli/docs-command-surface.test.js`.
Use that same release tag for [both Cargo dependencies](rust-applications.md#write-the-program)
and the [MCP example](rust/mcp.md). Build the example from outside
the Wharfie checkout and check that `Cargo.lock` pins both crates to the
released commit. Record the checks that ran for this tag in the
[recipient guide](recipient-preview.md#release-evidence), README, docs
index and [roadmap](../../ROADMAP.md#release-state).

Once those guides land, [update the docs site](docs-site.md#update-content-or-roll-it-back).
Pin walkthroughs to the **reviewed guide commit** and the source link to
the **release commit**. The release tag may still contain the previous
preview's documentation. Publishing the site is a separate operation.

A rerun resumes a matching draft, accepts a matching npm publication when an
earlier command response was lost, and treats an already finalized exact
release as success. It never overwrites release assets, republishes an existing
version, or treats an ambiguous read as absence. Promotion to `latest`, if it
is later authorized, likewise moves only that dist-tag to the already-verified
version; it never rebuilds or republishes existing bytes. Any source, declared
dependency contract, package metadata, or artifact change requires a new,
higher version and a fresh preview cycle. Compatible transitive ranges retain
ordinary npm resolution semantics, so the registry matrix is a release-time
closure proof rather than a permanent shrinkwrap guarantee.

Configure the npm trusted publisher for `@wharfie/wharfie` as GitHub Actions
organization/user `wharfie`, repository `wharfie`, workflow filename
`release-preview.yml`, and environment `npm-preview`, with direct publishing
enabled. That identity is used
only by the phase-one `npm publish`; do not provision a workflow token or
separate automation with `npm dist-tag` authority. Disabling the repository
variable leaves tag builds as attested, downloadable workflow artifacts
without changing npm or GitHub Releases.

## Recover an existing candidate after a workflow repair

An immutable release tag keeps its original workflow. When that workflow needs
a repair after publishing `preview-candidate`, merge and review the repair on
`master`, then use `recover-preview-release.yml` to finish the existing release.
The candidate version must still match `package.json` at the selected `master`
commit. A different package version needs a new release cycle. Never move the
existing tag or rebuild its assets to repair publication.

Keep the required reviewer and existing `v*` tag policy on the
`npm-preview-promotion` environment, and add only the exact `master` branch
policy for recovery. The `npm-preview` publishing environment does not need a
branch policy change. Dispatch recovery from `master` with the existing tag and
the full source commit recorded in its release manifest:

```bash
gh workflow run recover-preview-release.yml --repo wharfie/wharfie \
  --ref master -f tag=v0.0.20 -f source_commit=84bd9bc39e03fbf713055a4a59081c3283abb229
```

The recovery workflow checks out the exact dispatch commit. A job with draft
download access validates the six existing release assets without executing
them, then retains those bytes under an artifact identity tied to the producing
run and attempt. The full recipient proof and both registry consumers use that
same artifact; the recipient job has read access and no download token. A
download receipt and independent recipient cleanup report accompany the proof.

After all three checks pass, follow the same interactive promotion steps above
for every `npm-preview` package, then approve `npm-preview-promotion`. Recovery
can only finalize an existing candidate. It cannot publish npm bytes, create a
release, upload assets, or move a dist-tag. Its finalizer repeats the original
byte, provenance, tag, source ancestry, and promotion checks before exposing the
GitHub prerelease. The last job verifies anonymous public downloads.
