# Scheduled Hetzner API contract check

[`hetzner-contract.yml`](../.github/workflows/hetzner-contract.yml) runs
`npm run verify:hetzner:contract` every day at 07:23 UTC, and on demand. It
reads the live location, server type and image catalogs through Wharfie's own
decoders and planner selectors. It sends only GET requests and creates nothing.

It does not decode servers, firewalls, primary IPs or actions. Those need
existing resources and remain covered by
[live deployment acceptance](../docs/guides/live-deployment-acceptance.md).

## Set it up once

A repository administrator does this. Until then every run fails with
`verify:hetzner:contract requires HCLOUD_TOKEN.`

1. Create the `hetzner-contract` GitHub environment **before** the workflow
   first runs; GitHub otherwise creates it without protection. Allow only the
   exact `master` branch. Do not add required reviewers, which would hold every
   scheduled run.
2. In the Hetzner Cloud Console, create an API token with **Read** permission.
   The catalogs are the same in every project, so an empty project keeps the
   token from seeing any deployment.
3. Add the token to that environment, entering it at the prompt:

   ```sh
   gh secret set HCLOUD_TOKEN --repo wharfie/wharfie --env hetzner-contract
   ```

4. Dispatch a run and confirm that it reports `"result": "passed"`:

   ```sh
   gh workflow run hetzner-contract.yml --repo wharfie/wharfie --ref master
   ```

Keep the token out of repository secrets: a workflow on any pushed branch can
read those. The environment's branch rule is what protects the token, because a
branch can edit the workflow's own `master` condition. The workflow has no pull
request trigger, and only the check step receives the token. To rotate it, set
the secret again, dispatch a run, then delete the old token in Hetzner.

## Notifications

Failures use GitHub's default notification; the workflow opens no issue. For
scheduled runs GitHub notifies the user who last changed the `cron` line, so
that person needs Actions failure notifications turned on. GitHub also disables
schedules in a public repository after 60 days without activity; re-enable the
workflow from its Actions page.

## Read a failure

The log holds one JSON report without the token or response bodies.

| Report                                               | Meaning and next step                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reads.<name>.path`, e.g. `images[0].deprecation`    | Hetzner changed or removed that field. Compare its [API changelog](https://docs.hetzner.cloud/changelog) with `api-documents.js`, then fix the decoder and its fixture before a release. |
| `failed with status 401` or `403`                    | The token is wrong, expired or revoked. Rotate it.                                                                                                                                       |
| `failed with status 5xx` or `could not be completed` | Hetzner or the network failed after three attempts. Run it again.                                                                                                                        |
| `selectionError`, with every read decoded            | Check the message for a missing or ambiguous location, ambiguous type or availability records, no available small type, or no unique current Ubuntu 24.04 image. Retry capacity gaps.     |
