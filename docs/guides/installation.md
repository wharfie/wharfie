# Installation

Wharfie **v0.0.20** is published for evaluation on npm's `preview` channel and
as a [GitHub prerelease](https://github.com/wharfie/wharfie/releases/tag/v0.0.20).
It is experimental and not ready for production use. Start with the
[quickstart](quickstart.md) or install the exact Node-hosted builder in your
own npm project:

```bash
npm install --save-dev @wharfie/wharfie@0.0.20 --save-exact
./node_modules/.bin/wharfie --help
```

The READMEs bundled with v0.0.20 still show v0.0.19 examples. Use the
v0.0.20 command above or, for AWS, install the [matching pair](#aws-deployment-companion).
Rebuild v0.0.17 and older executables to get the [operator read fix](https://github.com/wharfie/wharfie/issues/183).

Use a fresh data root or new deployment. v0.0.20 had
[hosted checks only](recipient-preview.md#release-evidence):
no in-place upgrade from v0.0.19, live AWS or Hetzner checks, or operational soak.

Use `@wharfie/wharfie@preview` when you deliberately want the current preview
channel instead of a pinned version. The channel moves only after matching
registry bytes and provenance pass the release proof and a maintainer approves
promotion. Preview publication does not move npm's `latest` tag.

The exact preview package and provider-free Linux x64 glibc standalone builder
binary release contract is documented in
[Preview releases](./preview-release.md). v0.0.20 records source commit
`84bd9bc39e03fbf713055a4a59081c3283abb229`; later changes on `master` are not
part of those published bytes.
For development against current source instead:

```bash
git clone https://github.com/wharfie/wharfie.git
cd wharfie
npm ci
node ./bin/wharfie --help
```

The npm builder requires Node `>=24.13.1 <25`. The handoff recipe and
contributors use Node 24.13.1 and npm 11.12.0, the exact toolchain pins declared
by this release. Recipients of generated application executables do not need
Node, npm, a source checkout, or the builder's dependencies.

The Node-hosted builder can be installed from the published package, verified
release tarball, or a development checkout. The separate provider-free
standalone Wharfie CLI download is Linux x64 glibc only; adding a companion
beside that finished binary cannot change its capabilities. Generated
application executables are the portable deliverable for recipients.

The smallest application example is the [hello-world starter](../../examples/hello-world/README.md).
The [quickstart](quickstart.md) copies it from the release tag and installs
its pinned npm dependency. For a service on a separate Linux host, follow the
[recipient handoff guide](recipient-preview.md).

The deeper tarball-based workflow for the completed service preview is the
[single-host developer preview](./developer-preview.md). The tarball also
includes the supported `examples/steady-file` starter and can be installed into
a clean builder workspace without using the checkout as application runtime
authority. Its accepted split builder/clean-target run is recorded in the
[checksummed checkpoint](../../llm/checkpoints/2026-07-29-single-host-developer-preview.md).

Ordinary `npm test` is coverage-free. The runner places its default Jest cache
and any default coverage output in one owned OS-temporary root and removes it
after success, failure, or a child signal. Use `npm run test:coverage` when
coverage is wanted explicitly. The clean-install path `npm run test:ci` invokes
that coverage run, along with lint and type checks, package-tarball
verification, the provider-boundary receipt, and a production dependency audit.
Native LMDB and generated-SEA proofs are separate because they exercise host
file-locking and platform packaging behavior.

## AWS deployment companion

The core `@wharfie/wharfie` production install deliberately contains no AWS SDK
or Smithy packages. Local `app` and `ops` commands, AWS-provider-free application
builds, and deployment help need only the core package. AWS deployment
operations use the one version-matched `@wharfie/aws` companion. A source
checkout receives it through `npm ci`; a clean consumer installs the matching
companion tarball next to core. The default preview publishes core on npm and
attaches the checksummed companion to the matching GitHub prerelease; it does
not publish the companion to npm. For v0.0.20, download and verify
[wharfie-aws-0.0.20.tgz](https://github.com/wharfie/wharfie/releases/download/v0.0.20/wharfie-aws-0.0.20.tgz)
using that release's manifest and checksums, then install the exact pair:

```bash
npm install --save-dev @wharfie/wharfie@0.0.20 /absolute/handoff/wharfie-aws-0.0.20.tgz --save-exact
```

For a future [paired npm release](preview-release.md#opt-in-one-future-tag-to-paired-npm-publication),
check that both `preview` tags point to the same reviewed version first.
Only then use `npm install --save-dev --save-exact @wharfie/wharfie@preview @wharfie/aws@preview`.
Keep the lockfile. If the tags differ, wait for promotion to finish.

If the companion is absent, malformed, or version-incompatible, a deployment
operation stops before Wharfie creates or mutates local state or contacts AWS,
and prints one matching-version install instruction. The companion exposes an
exact, validated set of AWS constructors and functions; it is not a generic
provider or plugin API.

Application packaging follows the same explicit boundary:

- Ordinary `wharfie app package` output is always AWS-provider-free, even when the
  companion is installed in the builder.
- The private Linux payload created by `--self-deployable` is also always
  AWS-provider-free, so its digest does not depend on the outer operator's cloud
  capability.
- Only the outer `--self-deployable` operator may embed AWS. With the exact
  companion installed beside core, the builder validates and embeds it. With
  core only, the outer executable remains fully usable for Hetzner and is
  sealed AWS-free: placing a companion beside it later cannot add AWS support.
  Neither form resolves `node_modules` at runtime.

Build provenance observes the prepared entry after this decision, followed by
the bundled JavaScript, SEA blob, and final executable bytes. Therefore provider
embedding changes the outer operator's recorded entry-code evidence and
downstream artifact digests. It does not change the logical application
revision or the nested Linux payload digest. `npm run verify:provider-boundary`
exercises both clean installs, keeps the canonical core install within its
dependency and 85 MiB limits, and runs a provider-enabled SEA after hiding its
source install and clearing `PATH`.

With v0.0.20, `wharfie app package --self-deployable`
creates an application SEA with [deployment preview and apply](cli-reference.md#try-the-experimental-deployment-lifecycle)
and the commands below, including
[managed drain](graceful-updates.md) and
[deployment rollback](remote-recovery.md#roll-back-a-settled-deployment).

```text
<app> wharfie deployment status --deployment-instance <id> [--data-root <absolute>] [--json]
<next-app> wharfie deployment update [--drain] --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment rollback --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment recover --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment exec --deployment-instance <id> [--data-root <absolute>] [-- <application argv...>]
<app> wharfie deployment destroy --deployment-instance <id> --confirm-data-loss <incarnation-id> [--data-root <absolute>] [--json]
```

AWS preview/apply requires a region and uses the ordinary credential chain;
Hetzner preview/apply requires a location and reads ambient `HCLOUD_TOKEN`.
Credentials are never CLI arguments. Use a dedicated Hetzner project for this
preview because its token is project-wide. Preview performs only provider
identity/describe/list queries and a side-effect-free local journal read; it
creates neither local state nor cloud resources. Status derives provider scope
from the exact journal and joins that local evidence with an exact provider
observation and the pinned guest's packaged `service status`. It creates or
mutates neither local nor remote state and is app-bound rather than bound to
the current outer SEA revision. Update activates the invoking SEA's exact
embedded Linux release while retaining committed current authority until
settlement. Recover resumes the journal's pending apply, update, rollback,
or destroy transition—or repairs a settled active release; during a failed
update, the committed-current
SEA may reconverge current and abandon the target before a later update.
Destroy reads only embedded app identity plus exact durable local deployment
authority. Its journal supplies the bound provider and location, so destroy
accepts no provider, region, or location selector.

The companion gate follows durable provider authority rather than the whole
deployment command. AWS preview/apply requires it before embedded payload
reads. AWS status and destroy require it only after the local journal identifies
AWS and before provider observation or mutation. Recover requires it for AWS
apply phases and AWS destruction, but not for active release update, rollback,
repair, or restore, or an already destroyed journal. Update, rollback, exec,
and [deployment coordinator commands](remote-recovery.md) are provider-neutral.
Help and every Hetzner path remain available without the companion.

The AWS path requires suitable default-VPC public-network prerequisites;
Hetzner uses its public network and Wharfie creates no private network. Destroy
removes the bounded resources Wharfie created, including the node and its
root-disk data. Use `journal.incarnationId` from
`deployment status --json` to [confirm permanent data loss](cli-reference.md#confirm-cloud-data-loss).
An unconfirmed destroy refuses to start. Packaged `deployment inspect` and `deployment reconcile` are
not exposed yet.
The [live provider results](recipient-preview.md#release-evidence) are for
older builds. Wharfie provisions only its fixed capability substrate and is
not a general infrastructure-as-code system.

### Recovering an interrupted first apply

Keep the original data root and deployment journal. If AWS operator credentials
expire during provisioning, renew them through the normal AWS credential chain
and repeat the same `deployment apply`. The operation checks the original
account, partition and region before resuming. It reconciles the recorded
intent against provider inventory before considering another launch. On
Hetzner, the original `HCLOUD_TOKEN` is required; the preview refuses a
changed token.

On AWS, a first EC2 launch
refused for a recognized quota or permission error (for example
`VcpuLimitExceeded`) reports that code after Wharfie checks for an instance
and disk. Fix the cause and repeat `deployment apply`, or run
the confirmed `deployment destroy` to remove the security group without launching a node.
An earlier request whose reply was lost is different: even a later refusal
cannot prove that the first request failed. Wharfie keeps the paired create
records and checks inventory. Recovery can replay the same fenced request
with the original client token only while no instance or disk has been seen.
Even if a later read fails, Wharfie saves possible launch IDs in the journal.
These IDs rule out a different instance or disk on retry. They do not prove
ownership or authorize deletion. Do not discard the journal to force another
launch.

If a root disk appears before its instance, Wharfie waits for the instance
instead of requesting another launch. If the instance terminated before
apply recorded its root disk, destroy checks for a surviving disk by deployment
tags, instance attachment and any previously observed disk ID. A tag match
does not end the search. A possible root seen only while detaching is still
checked by ID on later retries, even if its tags are gone.

An unrelated data disk seen only through its attachment can block cleanup
until it detaches. If the disk is clearly separate from the root, has no
Wharfie ownership tags and has `DeleteOnTermination` set to `false`, retry
destroy after detachment. The disk can remain in the account. Likewise, a
rescue host can remain after a disk under investigation is removed. Previously
recorded IDs still require independent checks.

EC2 can remove tags from a terminated instance. Wharfie accepts missing tags
only on that termination record, with matching launch token, account and
launch identity. Conflicting tags still block recovery. Live instances and
disks require full ownership evidence.

If EC2 has already dropped the termination record, destroy needs a journal
that recorded the instance as owned or separately saved its verified launch
identity before apply was interrupted. An ID alone, including one from a disk
attachment or an older journal’s partial observation, cannot qualify. Destroy
requires four explicit EC2 not-found responses for that instance over at
least three minutes, with independent inventory checks. If interrupted before
settlement, retry destroy to repeat those checks. Empty listings alone cannot
resolve the launch.

Wharfie verifies ownership of the live root before terminating the instance
and waits for any retained root to detach before deleting it. Even if the
journal lists only a security group, destroy checks for a leftover instance
or disk before deleting the group and confirming cleanup. Unexpected IDs
remain in the journal for independent lookups. A surviving disk without a
verified mapping, an unexpected attachment or conflicting inventory blocks
cleanup. Keep the journal and retry destroy after the inventory settles.
If the journal reaches its limit of 128 unexpected IDs, automatic cleanup
stops because the inventory may be incomplete.

On Hetzner, repeat apply with the same `HCLOUD_TOKEN` to finish publishing a
complete private credential binding after interruption. Status and destroy
can verify an already published binding even if its temporary hard link
remains. Older versions could leave a separate private candidate beside
the published binding. Wharfie leaves that file alone and checks its token
if complete. If only a single private, empty pre-write file remains, apply
can create a fresh binding beside it. If that write also stops before
publication, repeat apply with the same token to resume the one complete
candidate beside the older empty file. Status and destroy still require a
published binding. Multiple unpublished candidates with data, malformed
files, unrelated entries and unverified hard links block recovery. Destroy
also stops if the firewall still has targets or the IP remains assigned.

See the [quickstart](quickstart.md) to package your first CLI, or the
[CLI and runtime reference](cli-reference.md) for local and deployment commands.
