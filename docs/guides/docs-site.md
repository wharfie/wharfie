# Publish the documentation landing page

Deploy [the landing page](../site/index.html) through private S3, CloudFront OAC, and a
CloudFront Function. This manual AWS CLI runbook uses repository templates and local helpers; there is no CI deployment workflow.
`https://docs.wharfie.dev/` uses `d1sdjfclzv637e.cloudfront.net` as its
CloudFront endpoint. See the [publication record](#publication-record) for
previously verified deployments. Check the live stack's `ContentSha256`
before updating; a change to `docs/site/index.html` does not deploy the site.

The fixed destination is AWS account `411430101559`, region `us-east-1`, stack
`wharfie-docs`, bucket `wharfie-docs-411430101559-us-east-1`, and certificate stack
`wharfie-docs-certificate`. The bucket blocks public access (restored 2026-11-25; see [publication record](#publication-record)); its policy permits this distribution to read release HTML through signed [OAC requests](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html).
CloudFront serves HTTPS and the function enforces this route contract:

| Request                                                                | Response                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `/`, `/index.html`                                                     | `200`, exact reviewed HTML bytes.                                      |
| `/service-worker.js`                                                   | `200`, fixed JavaScript that retires the v0.0.14 offline worker.       |
| `/install`, `/install/`, `/install.html`                               | `302` to the current [installation guide](installation.md).            |
| `/quickstart`, `/quickstart/`, `/quickstart.html`                      | `302` to the [recipient guide](recipient-preview.md).                  |
| `/project-structure`, `/project-structure/`, `/project-structure.html` | `302` to [application structure](application-structure.md).            |
| `/install.sh`, `/install.ps1`                                          | `410`, plain text linking to current installation; no executable body. |
| Every other accepted request path                                      | `404`, with a link to current documentation.                           |
| Methods other than GET/HEAD                                            | `405`, `Allow: GET, HEAD`.                                             |

Application HTTPS responses use `Cache-Control: no-store` and security headers. Redirects discard queries; unknown paths cannot reach arbitrary objects or the old origin.
CloudFront can reject malformed paths with `400` before the function runs. The verifier checks 38 application requests and one explicit provider rejection (`/%2e%2e/install`), for 39 total checks; provider errors are outside the application header/body contract.

### When a returning visitor sees v0.0.14

The [old Workbox app](https://github.com/wharfie/wharfie/blob/56f61cf9e094d5359652d27530a586c59e441901/docs/scripts/generate-service-worker.js)
cached `index.html` for navigations. A hard reload can bypass that worker
once. A `404` at its update URL [leaves it active](https://web.dev/articles/service-worker-lifecycle#updating_the_service_worker)
even when fresh clients get the current page. In Chromium, check **Application
→ Service Workers** on `docs.wharfie.dev`. To fix just that profile, unregister
the worker for this origin, close its tabs and reopen the site.

Serve the replacement at exactly `/service-worker.js` so returning browsers
can update. It skips waiting and unregisters itself without handling requests,
clearing storage or forcing a reload. Keep the route for infrequent visitors.
After the update activates, a normal reload should get the network page.
Check this with a previously controlled browser as well as a fresh one.
The HTTPS verifier checks the replacement bytes, not browser registrations.

## Prepare a reviewed bundle

Use the repository-pinned Node.js `24.13.1`, AWS CLI v2 with a working `wharfie` login, and Cloudflare DNS access.
Run blocks in one Bash session from a clean, reviewed checkout. Retain evidence privately outside Git; never commit credentials, emails, or DNS backups.

```bash
set -eu
umask 077
export AWS_PROFILE=wharfie AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
export AWS_DEFAULT_OUTPUT=json AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off
docs_account_guard() {
  test "$(aws sts get-caller-identity --query Account --output text)" = 411430101559
}
docs_account_guard
test -z "$(git status --porcelain --untracked-files=normal)"
docs_run=$(mktemp -d "${TMPDIR:-/tmp}/wharfie-docs.XXXXXX")
docs_bundle="$docs_run/bundle"
docs_evidence="$docs_run/evidence"
mkdir -m 700 "$docs_evidence"
node scripts/prepare-docs-site.js --output-dir "$docs_bundle"
docs_sha=$(node --input-type=module - "$docs_bundle" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const dir = process.argv[2];
const m = JSON.parse(readFileSync(`${dir}/manifest.json`));
assert.equal(m.git.dirty, false);
assert.equal(m.contentSha256, m.files.find(f => f.name === 'index.html').sha256);
for (const f of m.files) {
  const bytes = readFileSync(`${dir}/${f.name}`);
  assert.equal(bytes.length, f.size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), f.sha256);
}
console.log(m.contentSha256);
NODE
)
docs_bucket=wharfie-docs-411430101559-us-east-1
```

The bundle contains `manifest.json`, `index.html`, rendered `hosting.template.json`, `certificate.template.json`, and `parameters.json`. The packager embeds
`docs/assets/beanie.svg` in the HTML. Upload and hash the **bundled** page,
not the source file. The manifest records Git provenance,
file sizes/hashes, and `releases/<contentSha256>/index.html`. Retain accepted bundles.
**Generated `parameters.json` is staging-only:** its empty hostname/certificate values
would detach the production alias if reused in an update.

## Create staging and verify its object

For an absent stack, create this change set; for an existing stack, inspect its outputs/parameters and use the update procedure. Guard the account before mutations.

```bash
docs_account_guard
docs_change="docs-create-$(date -u +%Y%m%dT%H%M%SZ)"
aws cloudformation create-change-set --stack-name wharfie-docs \
  --change-set-name "$docs_change" --change-set-type CREATE \
  --template-body "file://$docs_bundle/hosting.template.json" \
  --parameters "file://$docs_bundle/parameters.json"
aws cloudformation wait change-set-create-complete --stack-name wharfie-docs --change-set-name "$docs_change"
aws cloudformation describe-change-set --stack-name wharfie-docs --change-set-name "$docs_change" > "$docs_evidence/create-change.json"
```

Review `create-change.json` and the template for the expected bucket, OAC, distribution, function, headers, and policy. Stop on unexpected changes.

```bash
docs_account_guard
aws cloudformation execute-change-set --stack-name wharfie-docs --change-set-name "$docs_change"
aws cloudformation wait stack-create-complete --stack-name wharfie-docs
aws cloudformation describe-stacks --stack-name wharfie-docs > "$docs_evidence/staging-stack.json"
docs_distribution=$(aws cloudformation describe-stacks --stack-name wharfie-docs --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue | [0]" --output text)
docs_account_guard
if ! aws s3api put-object --bucket "$docs_bucket" --key "releases/$docs_sha/index.html" \
  --body "$docs_bundle/index.html" --content-type 'text/html; charset=utf-8' \
  --cache-control no-store --if-none-match '*' --expected-bucket-owner 411430101559 \
  > "$docs_evidence/upload.json" 2> "$docs_evidence/upload.err"; then
  case "$(cat "$docs_evidence/upload.err")" in
    *'(PreconditionFailed)'*) ;; # Existing immutable object: verify it below.
    *) cat "$docs_evidence/upload.err" >&2; exit 1 ;;
  esac
fi
aws s3api get-object --bucket "$docs_bucket" --key "releases/$docs_sha/index.html" \
  --expected-bucket-owner 411430101559 "$docs_evidence/download.html" > "$docs_evidence/download.json"
node --input-type=module - "$docs_evidence" "$docs_sha" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [dir, sha] = process.argv.slice(2);
assert.equal(createHash('sha256').update(readFileSync(`${dir}/download.html`)).digest('hex'), sha);
const metadata = JSON.parse(readFileSync(`${dir}/download.json`));
assert.equal(metadata.ContentType, 'text/html; charset=utf-8');
assert.equal(metadata.CacheControl, 'no-store');
NODE
node scripts/verify-docs-site.js --url "https://$docs_distribution" \
  --bundle-dir "$docs_bundle" --output "$docs_evidence/staging.json"
```

On [`412 PreconditionFailed`](https://docs.aws.amazon.com/cli/latest/reference/s3api/put-object.html), verify the existing object; never overwrite it. Different bytes or metadata stop publication.
Initial staging can return `403` before its policy/object exist; require stack completion, readback, and **39 passing live verifier checks**.
Validate function changes in the actual AWS runtime and repeat the live gate: Node tests alone do not establish CloudFront compatibility. Initial staging caught a default-parameter syntax error that passed Node checks.
Inspect mobile/desktop rendering, keyboard navigation, and outgoing links.

## Validate the certificate and attach the hostname

CloudFront requires the ACM certificate in [us-east-1](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-procedures.html).
Inspect `wharfie-docs-certificate` first; it may already be waiting for DNS. Execute
the creation command below only when absent, after reviewing the bundled template.

```bash
# First installation only, after confirming the certificate stack is absent:
docs_account_guard
aws cloudformation create-stack --stack-name wharfie-docs-certificate \
  --template-body "file://$docs_bundle/certificate.template.json"
# For either an existing or newly created stack, once its certificate appears:
docs_certificate=$(aws cloudformation describe-stack-resources --stack-name wharfie-docs-certificate --query "StackResources[?LogicalResourceId=='DocsCertificate'].PhysicalResourceId | [0]" --output text)
aws acm describe-certificate --certificate-arn "$docs_certificate" \
  --query 'Certificate.DomainValidationOptions[].ResourceRecord'
```

Add the exact returned validation CNAME in Cloudflare as **DNS only**; retain it for
renewal. After these waits, confirm ACM status `ISSUED`, domain `docs.wharfie.dev`, and
ARN account `411430101559`/region `us-east-1`. Attach the alias with the content preserved:

```bash
aws acm wait certificate-validated --certificate-arn "$docs_certificate"
aws cloudformation wait stack-create-complete --stack-name wharfie-docs-certificate
docs_account_guard
docs_change="docs-alias-$(date -u +%Y%m%dT%H%M%SZ)"
aws cloudformation create-change-set --stack-name wharfie-docs --change-set-name "$docs_change" \
  --change-set-type UPDATE --use-previous-template --parameters \
  ParameterKey=ContentSha256,UsePreviousValue=true \
  ParameterKey=CustomDomain,ParameterValue=docs.wharfie.dev \
  ParameterKey=CertificateArn,ParameterValue="$docs_certificate"
aws cloudformation wait change-set-create-complete --stack-name wharfie-docs --change-set-name "$docs_change"
aws cloudformation describe-change-set --stack-name wharfie-docs --change-set-name "$docs_change" > "$docs_evidence/alias-change.json"
```

Review `alias-change.json`, execute the exact change set with the guarded command
above, and wait for `stack-update-complete`. Before changing public DNS, run:

```bash
node scripts/verify-docs-site.js --url https://docs.wharfie.dev \
  --connect-host "$docs_distribution" --bundle-dir "$docs_bundle" \
  --output "$docs_evidence/alias-before-dns.json"
```

`--connect-host` changes only the connection destination; verified TLS, SNI, and HTTP Host use `docs.wharfie.dev`. Public DNS remains unchanged.

## Cut over the Cloudflare record (completed)

This cutover is done: by 2026-11-20 the `docs` record resolved to the
distribution, and the custom domain has passed the live verifier since. No
private DNS backup or cutover record from that change is retained. Before the
cutover the record targeted `docs.wharfie.dev.s3-website-us-west-2.amazonaws.com`,
an old origin whose AWS bucket owner remains unknown; DNS ownership does not
establish S3 ownership. Leave that bucket untouched.

The zone is managed in a personal Cloudflare account. Before any future change
to the `docs` record, privately back up the **exact DNS record**: ID, type, full
name, target, proxy state, TTL, and other editable metadata. The intended record
is type `CNAME`, name `docs`, target `$docs_distribution`, **DNS only**
(`proxied: false`), TTL `300`. Save the resulting record and timestamp. Keep
validation CNAMEs separate; leave other records and Cloudflare rules unchanged.

After a DNS change, check with an independent resolver and allow the previous
TTL to expire. Run from a fresh client/network with the bundle and scripts,
without a connection override:

```bash
node scripts/verify-docs-site.js --url https://docs.wharfie.dev \
  --bundle-dir "$docs_bundle" --output "$docs_evidence/public.json"
```

Require all 39 checks, including the manifest's root SHA. Repeat after DNS convergence with a new report path.
Check public mobile/desktop rendering, keyboard navigation, links, and the feedback form without submitting an issue.

## Update content or roll it back

Prepare a new clean bundle/evidence directory and repeat immutable upload/readback before switching content.
When updating the preview version, pin **all walkthrough and reference
links** to the full commit SHA of the reviewed guides for that published
version. Check their version and linked headings at that commit. Keep the
general docs index on `master` and the downloads on the matching release tag.
The release source link uses the commit recorded in `preview-release.json`.

For v0.0.20 the [reviewed guides](https://github.com/wharfie/wharfie/tree/ac81b52efe907cb2129f6d7e0816983e8fc8177c/docs/guides)
landed after [the release commit](https://github.com/wharfie/wharfie/commit/84bd9bc39e03fbf713055a4a59081c3283abb229).
Check the page against [that version's evidence](recipient-preview.md#release-evidence):
the Linux service and Cargo replay checks were hosted; the live two-provider
soak belongs to v0.0.17.

Retain current `describe-stacks` output including `ContentSha256` and the accepted bundle for rollback.

**Router or policy changes.** A content-only update cannot change the
retirement worker or the browser policy that enables search and navigation.
Use `--template-body "file://$docs_bundle/hosting.template.json"`
instead of `--use-previous-template`, retaining the same three parameter
arguments. Review the changes to `DocsRoutes`, `DocsResponseHeaders` and
the distribution reference. Stop on unexpected changes or replacements.
For just the retirement worker, use its own reviewed template and keep the
live `ContentSha256` as well as the current certificate and domain.

The page uses fragment links for the four local topics; the legacy paths
above still redirect. Search, copy and mobile navigation use one inline
script. After editing it, update the `script-src` SHA-256 in the hosting
template to match the exact script text, including whitespace. Verify
the bundled page under the response policy, including Back, search, copy
and the mobile menu. If reverting a UI script, restore its matching policy
and keep the worker retirement route.

For **content-only** changes with the same router and policy:

```bash
docs_account_guard
docs_change="docs-content-$(date -u +%Y%m%dT%H%M%SZ)"
aws cloudformation create-change-set --stack-name wharfie-docs --change-set-name "$docs_change" \
  --change-set-type UPDATE --use-previous-template --parameters \
  ParameterKey=ContentSha256,ParameterValue="$docs_sha" \
  ParameterKey=CustomDomain,UsePreviousValue=true \
  ParameterKey=CertificateArn,UsePreviousValue=true
```

Wait for change-set completion, inspect it, execute it after an account guard, and wait
for stack-update completion. Verify both endpoints against the new bundle. This recipe
preserves the existing template; router/template changes require a separate reviewed
update. Never use the generated staging parameters in production.

For rollback, select the prior bundle's verified hash in the same content-only change
set and repeat public verification. Prefer this certificate-backed origin or reviewed
maintenance HTML linking to `https://github.com/wharfie/wharfie/blob/master/docs/guides/recipient-preview.md`,
published with the same bundle/upload/update procedure. If DNS rollback is necessary,
verify the destination and TLS first, restore the exact saved record, and recheck after
its TTL. The old origin contains retired installers; returning users there is not a
successful recovery. If no safe origin is available, send testers the repository guide
and record the outage. Retain the bucket, certificate, and rollback releases; do not
use recursive sync, broad deletion, or old-origin cleanup.

## Publication record

**2026-12-30, reviewed v0.0.20 articles.** Clean commit `41687dee` clarified
the starter files, build targets, Linux service setup and separate Node and
Rust recovery procedures. The content-only update ran 22:27:45–22:28:30 UTC.
S3 readback and both public endpoints matched `ContentSha256`
`86d3db43cfa364829cd5b7dd576993382d34996eca92f6260761c6c4a44472f4`.
Each endpoint passed 39/39 checks. Live Chromium checks passed at 375, 768
and 1440 px, including navigation, search, copy and two normal reloads.
The active template matched the previous deployment. The `ab8940f4` object
was verified and retained for content-only rollback.

### Earlier deployments

**2026-12-30, v0.0.14 docs layout with v0.0.20 content.** Clean commit
`ab8940f4` restored the sidebar, search and mobile navigation. The stack
update ran 21:34:29–21:35:08 UTC and deployed the retirement worker and
the policy for the embedded logo and UI script. S3 readback and both public
endpoints matched `ContentSha256`
`55617a0b2d9dabba6c80b5b3c0f772b786ad6b46db30aa3b11005847d96e456e`.
Each endpoint passed 39/39 checks. Live Chromium checks passed at 375, 768
and 1440 px, including repeated reloads, navigation, search and copy.
In a separate local test with the historical Workbox worker, two normal
reloads used the network after the replacement activated. The `33575e6c`
object was verified for rollback. Keep the retirement route when reverting.

**2026-12-30, v0.0.20 in the v0.0.17 landing-page layout.** Clean commit `33575e6c`
restored the layout and styles from `2ed63e5b` with current copy and links.
The content-only update ran 19:49:12–19:49:56 UTC. The S3 readback and both
public endpoints matched `ContentSha256`
`30f3a6df0d6a2b32b955fdf957b443531755f8728a7ba79b4a955ebdeab0661d`.
Each endpoint passed 37/37 checks. Keyboard navigation passed in Chromium
at 360, 768 and 1280 px. The previous object from `ed1bd457` was verified
and retained for rollback.

**2026-12-30, initial v0.0.20 page.** Published the landing page from clean commit
`ed1bd457` with `ContentSha256`
`907f30d0c3cf902862d1ea3267ef99016fa815d3f4ec017c5ff98c19070aca67`.
The immutable upload matched the bundle on readback, including content type
and cache policy. The content-only update ran 19:12:32–19:13:11 UTC. Both
`https://docs.wharfie.dev/` and `https://d1sdjfclzv637e.cloudfront.net/`
passed 37/37 live checks, including the HTML hash. In Chromium, all 20 links
had visible keyboard focus and the skip link worked at 360 and 1280 px.

**Rollback target for the initial v0.0.20 update.** The live stack before the switch used
`f4a7ec8a5636a66a13c48f6c96baf3a9f958bb00d7a7995da8d891cf53f17421`,
the v0.0.17 page with pinned guide links from `2ed63e5b`. Its S3 object
matched a clean rebuild. The previous stack state and both bundles were
saved privately. Rollback was not exercised.

**2026-11-24, v0.0.17 page.** A clean detached checkout of `fd4d9cef`
(`git.dirty: false`) produced `ContentSha256`
`7df7fc8cf8a8a1f5bb4c69d799fef8f6cc523bb7fd97e6d52580fdd6286d2051`. It was
uploaded immutably to `releases/<sha>/index.html` and read back. The
content-only change set modified only `DocsRoutes` and `DocsDistribution` and
ran 23:49:55–23:51:03Z. The live verifier then passed 37/37 against
`https://d1sdjfclzv637e.cloudfront.net/` and 37/37 against
`https://docs.wharfie.dev/`.

**Rollback target for the November 24 update.** The previous `ContentSha256`,
`0c17e89550a07f3ebb05fdff691eb6ba7da8d75abdfaf1168a6e83ccb67cd808`, remains in
the bucket and was confirmed present; the stack's state before the switch is
saved privately. Rollback is a content-only change set back to that hash, as
described above. It has not been rehearsed.

**2026-11-25, private bucket (00:28:09–00:29:13Z).** The `wharfie-docs` stack
had been running a September template from PR #171 that gave the bucket an
S3-website configuration and a public-read policy on root `index.html` and
`404.html`. It now runs this repository's template from the `fd4d9cef` bundle,
with every parameter unchanged; the change set modified only `DocsBucket` and
`DocsBucketPolicy`. All four public-access-block settings are on, the policy
holds only `DenyInsecureTransport` and the distribution's read grant, and there
is no website configuration. The S3 website endpoint returns 404 and a direct
object request returns 403. Both public endpoints passed 37/37 again
afterwards. The old root `index.html` and `404.html` and two earlier
`releases/*` objects remain, now private, because this runbook forbids broad
deletion.

Evidence checked on 2026-09-15: `staging-verification-v2.json` finished at 16:35 UTC with all 37 checks passing; `fixed-api-proof.json` records six passing AWS `LIVE` function cases. Retain these bounded reports with the bundle; they do not establish custom-domain publication.

| Acceptance evidence                                                | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Staging immutable object and authenticated readback                | Passed; SHA-256 `0c17e89550a07f3ebb05fdff691eb6ba7da8d75abdfaf1168a6e83ccb67cd808` matches bundle, origin readback, and public staging HTML.                                                                                                                                                                                                                                                                                                                                                     |
| Clean committed release bundle                                     | Done 2026-11-24: built from a clean checkout of `fd4d9cef` (`git.dirty: false`), `ContentSha256` `7df7fc8cf8a8a1f5bb4c69d799fef8f6cc523bb7fd97e6d52580fdd6286d2051`, uploaded immutably and read back.                                                                                                                                                                                                                                                                                           |
| CloudFront staging endpoint                                        | [d1sdjfclzv637e.cloudfront.net](https://d1sdjfclzv637e.cloudfront.net/) (`EITEBWLWDGRVN`); **37/37 passed** on 2026-09-15, 2026-11-24 and 2026-11-25.                                                                                                                                                                                                                                                                                                                                            |
| AWS `LIVE` function runtime                                        | **6/6 passed** after the default-parameter syntax fix.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Issued certificate and pre-DNS hostname/TLS report                 | Certificate in use: the custom-domain verifier, which checks TLS, passed 37/37 on 2026-11-24 and 2026-11-25. No pre-DNS report was retained; the cutover has already happened, so one can no longer be produced.                                                                                                                                                                                                                                                                                 |
| PR 169 public guides and feedback form                             | PR 169 merged on 2026-09-15. The published page's guide and feedback links resolve (static review, 2026-11-25).                                                                                                                                                                                                                                                                                                                                                                                  |
| Private DNS backup, cutover record, independent public reports     | Public reports: 37/37 against `https://docs.wharfie.dev/` on 2026-11-24 and 2026-11-25. No DNS backup or cutover record was retained from the cutover.                                                                                                                                                                                                                                                                                                                                           |
| Public rendering/keyboard/link review and verified rollback record | Static review of `docs/site/index.html` passed (2026-11-25): viewport meta, `lang`, one `h1` then `h2`s, skip link to `main`, visible `:focus-visible` outline, links and no scripts, buttons, click handlers or `tabindex`; every link resolves. No human visual or keyboard review on real devices is recorded. Rollback record: the prior `ContentSha256` `0c17e895…` object is retained and was confirmed present, and the stack's previous state is saved; rollback has not been rehearsed. |

This cutover does not publish a Wharfie package or prove soak/tester acceptance.
