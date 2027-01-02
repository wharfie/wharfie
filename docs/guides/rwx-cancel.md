# Cancel one superseded RWX push

**Replaced. Leave this workflow off.** A [concurrency pool](../../.rwx/push.yaml)
in RWX now cancels the older run on `dual/` branches. It goes by branch name
and needs no credential, but makes none of the identity checks below. This
guard accepts only runs whose sole init value is `commit-sha`, so it skips
every run started with the pool.

**Off by default.** The [January sample](ci-overlap.md#measure-superseded-rwx-runs)
met the experiment gate: 14 of 20 pairs overlapped (70% vs 20%),
with a median of 612.5 seconds remaining (vs 180). The bill depends on
actual compute. A branch concurrency pool alone cannot check PR identity,
SHA freshness or the replacement run.
This [workflow](../../.github/workflows/rwx-cancel.yml) is independent of
the required checks. A skip, cancellation or missing result never counts as
a pass.

## Roll out in order

1. Check the trusted `master` revision and the
   [synthetic tests](../../scripts/test_rwx_cancel.py) on Actions:
   `python3 -I -B -S scripts/test_rwx_cancel.py`. They replace the event,
   clock and both CLIs. Verify that `master` is the default branch and that
   changes to it, the workflow, the script and the following controls are
   restricted to trusted maintainers.
2. **Before setting any variables**, create the protected GitHub environment
   `rwx-cancel`. Select only the **branch** `master` for deployments, no
   tags, PR refs or wildcards. Require trusted approval and prevent self-review.
   Check the workflow path, event and trusted revision before approving.
   Put `RWX_CANCEL_TOKEN` **only** in this environment. Use a dedicated,
   revocable RWX credential with the least access available to read results
   and cancel runs for this repository. Check its actual scope before use.
   Do not set a repository or organization secret of that name. If these
   protections are unavailable, leave the experiment off.
3. Leave `RWX_CANCEL_ENABLED` unset. Set the Actions **repository variable**
   `RWX_CANCEL_MODE` to `dry-run`. Observe fresh synchronizations. Require
   a real `would-cancel` match and independently confirm both runs, their
   association with the exact PR revisions, and the successor's eventual
   check. Investigate skips rather than broadening the gate. Do not enable
   on skips alone.
4. Only after a separate decision, set `RWX_CANCEL_MODE` to `cancel`, then
   set the repository variable `RWX_CANCEL_ENABLED` to exactly `true`.
   Avoid same-named organization or environment variables. Audit the first
   cancellation before approving further jobs.

## Decision and audit

Only a first-attempt `pull_request_target` `synchronize` to `master` in
`wharfie/wharfie` (668704142) qualifies. Checkout uses the trusted workflow
SHA, never the PR head or test merge. The runner verifies the pinned Linux
x86_64 RWX v3.41.1 download before the credential step. Only that step maps
the secret to `RWX_ACCESS_TOKEN`; `gh api` gets a separate read-only GitHub
token. Never print CLI results, event bodies, errors or credentials, or
copy them into artifacts, step outputs or debug logs.

The [guard](../../scripts/rwx_cancel.py) takes only the event's `before`
and `after`. It checks the open same-repository PR and its exact
`dual/<digits>-<lowercase-hyphenated-slug>` branch twice, rejecting other
open PRs from that branch. Both full commit
status histories must fit below 100 entries and each have a single pending
`RWX: push.yaml (push)` status from the pinned bot. The distinct run IDs
must identify two in-progress, untargeted GitHub pushes of `.rwx/push.yaml`
for this PR, branch and respective commit, including the init SHA. Require
first-attempt tasks including `lint`, `typecheck` and a running `test`.
The starts must straddle the event
PR's `updated_at`, with ordered pending statuses within 60 seconds of their
starts. The decision expires after five minutes. Missing, delayed, retried,
ambiguous or unfamiliar evidence can therefore save nothing. No polling.

The old SHA must no longer be a branch tip. The guard rechecks both RWX
results, both statuses, the PR and branch. `skip` gives a fixed reason.
`would-cancel` and `request-cancel` give the PR, full SHAs and exact old/new
IDs. Only the latter precedes one `rwx runs cancel <old-id>` invocation.
`cancel-command-succeeded` is a CLI acknowledgement; confirm the actual
old result and continued independent head check in GitHub and RWX. Keep
the Actions run link and these identifiers for the audit. Treat any error
after `request-cancel` as an unknown outcome. **Do not retry or rerun.**

## Stop and recover

GitHub and RWX have no common transaction. A push back to the old SHA,
another branch taking that SHA, closure, a retry, failure or completion
can race the final reads. Serialization by PR cannot prevent those races
or guarantee exactly-once delivery.

Stop on lost live-head evidence, unexpected cancellation, ambiguous outcomes,
stalled checks or worse p90 time to all checks. Remove `RWX_CANCEL_ENABLED`
and `RWX_CANCEL_MODE`, reject queued approvals and stop in-flight jobs:
already queued jobs can have the old settings. Revoke the RWX credential
and remove the environment secret. Revert the workflow to retire it.
Stopping cannot undo a submitted cancellation. Hold merges until fresh,
independent checks on the current revision finish; use the normal push
path to restore missing evidence. Return through dry-run before re-enabling.
