# Which CI work could a builder save?

**2026-12-28 · #361 · Recommendation, no changes to required checks**

Keep both suites. See the [January follow-up](#measure-superseded-rwx-runs)
for a larger supersession sample. The first opportunity is earlier cancellation of
**superseded revisions**, not a third permanently running test suite.
Actions already cancels them. In two cancelled runs of #335,
RWX kept going for another 533 and 561 elapsed seconds after Actions ended.
That tail is what the evidence exposes to RWX cancellation. It is not compute
time or a promised saving. The 8,264 job seconds (137:44) recorded for those
two Actions runs were spent before cancellation finished, so cancelling RWX
would not recover them.

## Evidence

Use Python 3.9+ from the repository root:

```sh
python3 scripts/ci-overlap.py
python3 -B scripts/test_ci_overlap.py # offline
# Optional online refresh with authenticated gh while job logs are available:
python3 scripts/ci-overlap.py --collect > /tmp/ci-overlap.csv
```

[The frozen rows](ci-overlap.csv) keep the exact head and the test merge
printed by Actions checkout, not the misleadingly named job `head_sha`.
`job` is the `test-ci` job whose log was checked. The collector reads the
fixed run list, requires one PR and one pending/terminal RWX pair per head,
checks the complete job inventory and looks up both Git trees, verifying
the head is a parent of the test merge. No build is triggered. Logs expire;
the offline summary does not need them. Both modes refuse rows outside the
listed runs or with a different attempt, layout or unfinished result.

Ten distinct PRs, one completed attempt 1 per PR, on the **19-job** layout
between #308 and #320: most recent eligible head per PR going backwards
from 52329185124, excluding #320 itself. Includes one Actions failure
(#321), zero RWX failures and zero reruns of these run IDs at collection.
New pushes are new runs. All ten test merges differ from the pushed head
by commit ID. **Nine also differ by tree.** Only #327 has identical source
trees. Even on #327 the jobs have different runner environments.

| Seconds | Median | p90 |
| --- | ---: | ---: |
| Creation → first job start | 19 | 201 |
| Creation → Actions result | 1,890 | 2,364 |
| Creation → both results | 1,890 | 2,364 |
| Sum of Actions job durations | 5,901.5 | 6,453 |
| Of which successful `npm ci` steps | 81.5 | 88 |
| Of which successful replacement regression and open-handle steps | 116 | 145 |
| RWX pending → terminal status | 844.5 | 859 |

Median averages the middle pair; p90 is the ninth sorted value. Both
results means the later of Actions completion and RWX's terminal status,
including failure. Delays include scheduling and are not pure queue time.
Durations overlap across jobs. **Actual charges for both services are
unknown**; RWX status elapsed is not compute time, and Actions job seconds
are not an invoice. The old combined `test:ci` step does not expose separate
lint and typecheck times; corresponding CSV cells are blank. All ten runs
had 12 successful `npm ci` steps each (15 for each ordinary 22-job run).
Sum only the named steps, not runner setup, npm installation or cache time.

**Do not mix layouts.** Three ordinary 22-job first attempts after #320
(#330, #332, #333) took 1,049, 1,090 and 868 seconds to both results.
Their summed job seconds were 6,437, 6,551 and 5,989. Lint plus typechecking
used 139, 139 and 192 seconds respectively. These three observations do not
meet [#305's ten-run acceptance rule](development-validation.md#inspect-hosted-jest-coverage).
They also predate #334, which changed Jest worker recycling on Actions, so
start a fresh ten-run sample instead of extending them.
The separate `cancel` rows are two superseded attempts from #335, not
successful runs. Their `all_s` includes RWX after Actions cancellation.
Their `job_s` excludes cancelled jobs with no steps; GitHub reports
timestamps even for a `coverage` job that never got a runner.

## What each lane proves

[RWX](../../.rwx/push.yaml) runs on push or explicit CLI invocation, in
Ubuntu 24.04 on the pushed commit (architecture not pinned in YAML).
Its three tasks inherit one `npm ci` task filtered by package and lock;
actual cache hits are unknown. [Actions](../../.github/workflows/ci.yml)
runs on PR test merges, master pushes and explicit dispatch. Unless listed,
Actions uses isolated Ubuntu 26.04 x64 runners. JS jobs use Node 24.13.1 and npm 11.12.0
and lock, except the packed-candidate consumers; Rust uses 1.100.1. These are
contributor validation requirements and workflow dependencies, not a claim
that every job is a branch rule.
The master branch protection endpoint reported unprotected and the active
branch rules API returned no required status contexts at collection.
Only `test-ci`, `jest`, `coverage`, `package-sea`, `soak-controller` and
`preview-dry-run` feed the Actions `build` aggregate. The remaining proofs
report separately; `preview-candidate` gates both consumer jobs and self-host,
which in turn gates the recipient proof.

| Lane | Evidence and disposition |
| --- | --- |
| RWX lint/typecheck vs Actions `test-ci` | `npm run lint` (ESLint and Prettier) and `npm run typecheck` (four programs), different revision and OS, 3 GiB TypeScript heap on RWX. Actions also checks package, provider boundary and audit. Keep both until equivalent inputs and desired coverage are demonstrated. |
| RWX test vs Actions `jest` + `coverage` | `npm run test` with an RWX-specific tmpfs vs two `test/ci-jest.js record` shards and `merge` for inventory and global Istanbul coverage. Both recycle workers, at 512 MB on RWX and normally 1,536 MB on Actions since #334. Optional full reference is a separate comparison. Not interchangeable. |
| `build` | Always evaluates all six dependencies, including package, soak and dry run; never replace with a cached result. |
| `package-sea`, `magnetic-first-run` | `verify:package:sea`, `verify:magnetic-first-run` and `verify-app-init.js`: clean Linux packaging, native/MCP, copied starter and app init. Preserve the clean consumer. |
| `soak-controller`, `preview-dry-run` | Python unittest discovery and `verify:release:preview`, independent of Jest. |
| `replacement-recovery` | `test:replacement-input` repeats 19 suites that RWX `test` and the Actions Jest shards also run, here serially; four run again under `test:replacement-process-death` with open handle detection. Keep it until that distinct evidence has another home. |
| Three `remote-*` jobs | Native SSH, account and systemd recovery, restore and update. Require disposable privileged machines. |
| `node-free` | Linux x64, ARM64 (Ubuntu 24.04) and macOS 15; blocks Node and runs systemd or launchd installation where supported. |
| `rust-runtime` | Native compilation, bridge tests and delegated cgroup measurement. Moving one compiler command does not replace this job. |
| `preview-candidate`, `preview-self-host`, `preview-recipient`, two `preview-consumer` jobs | No-root-install candidate audit, exact bytes, separate account and two Node versions. Preserve the chain. Release attestations and publishing remain separate. |

## Measure superseded RWX runs

**2027-01-01, 18:00–19:00 UTC.** Of the [last 20 transitions](ci-superseded.csv)
in this fixed window, **14 (70%)** had an older RWX run still active at
the next pending status. Median remaining time among those 14 was **612.5 s**.
Six had already finished. The sum of overlapping tails was 7,538 elapsed
seconds. Both thresholds below were met. This warrants testing selective
cancellation; the report itself has no write access.

The 39 `ci.yml` PR runs produced 30 consecutive transitions within the
window. The last 20 cover eight PRs (six transitions from #526) and 28
distinct heads, all on `dual/` branches. Run `head_sha` identifies the
historical revision. The associated PR's head can move and GitHub omitted
the association on #516 after merge. Match branch, repository and the
PR's open interval; refuse contradictory associations.

For all 28 IDs, `rwx results ID --json` (CLI 3.41.1) independently confirmed
`github.push`, repository, `.rwx/push.yaml`, PR, branch and commit. Using
RWX `StartedAt` and `CompletedAt` instead of GitHub status times gives the
same 14 overlaps and a 606.406 s median. On #515 RWX posted `Failed (still
in progress)` before a separate final failure on the same run. The collector
accepts that sequence only from the RWX bot and uses the terminal time.
Even counting the one affected overlapping row as finished early leaves
13/20 and a 636 s median. These observations cannot establish how many
seconds an enabled controller would actually save.

```sh
python3 scripts/ci-superseded.py --input docs/guides/ci-superseded.csv
python3 -I -B -S scripts/test_ci_superseded.py -v
# Optional: collect through authenticated gh, using GET requests only.
python3 scripts/ci-superseded.py --collect \
  --since 2027-01-01T18:00:00Z --until 2027-01-01T19:00:00Z > /tmp/ci-superseded.csv
```

The CSV has exactly this header and 20 rows, newest `new_created` first:

```text
pr,branch,old_run,old_head,old_created,new_run,new_head,new_created,old_rwx,old_start,old_end,new_rwx,new_start
```

Each row is one **transition**: two consecutive, distinct heads of one
same-repository PR to master. `run` and `created` are the Actions `ci.yml`
run ID and creation time. `rwx` is the 32-digit hex ID from
`https://cloud.rwx.com/wharfie/runs/ID`. `start` and `end` are when the
`RWX: push.yaml (push)` status became pending and terminal. Times are
`YYYY-MM-DDTHH:MM:SSZ`. Forks, tags, releases, merge queue and manual runs
are out of scope. The file cannot prove the event type, so whoever collects
it must.

Fix the window first, then take its latest 20 transitions, whether or not
they overlap. Fix or recollect refused input; never swap in another
transition. The report refuses any other count, malformed values, an ID
shared by two heads, a PR whose rows do not join up, and a head created or an
RWX run ended out of order. It cannot see an omitted PR, or an omitted
transition before or after the ones listed for a PR.

The collector also refuses incomplete listings, a head without exactly one
RWX run, an unclear PR and a PR whose earlier head may predate the window.
The tests replay synthetic responses and check the frozen CSV offline.

A row overlaps when `old_start <= new_start < old_end`. The share is out of
all 20, including runs that had finished. An old run that became pending only
after its successor stays in the 20 as not overlapping, and the report shows
how many there were. The median and sum of `old_end - new_start` cover
overlapping rows only. The decision is **go** at 20% or more overlapping
**and** a median of at least 180 seconds, otherwise **hold**. Go qualifies
the sample for a prototype. Activation is a separate decision.

Limits:

- Twenty recent transitions are not a random sample, and a busy PR can
  supply many of them.
- Status times include posting delay. The sum is elapsed time, not compute,
  cost or a promised saving.
- A status names a commit, not a branch. A large `gap_s` can mean that the
  RWX run came from another branch or from before the PR was reopened.
- A head pushed while the PR conflicts with master gets no Actions run, so
  it is missing here even if RWX tested it.

Before cancelling any run, a prototype must positively prove all of these,
then check them again immediately before the request:

1. RWX itself reports this repository, branch and commit for the run, and a
   push as its trigger. A commit status is not enough.
2. Exactly one open, same-repository PR to master has that branch as its head.
3. That PR's current head SHA, read from GitHub, differs from the run's SHA
   and has its own RWX run.

If anything is unknown, closed, reused or ambiguous, leave the run alone.

To see one run's slowest Actions jobs, a separate question from RWX overlap:

```sh
gh api --paginate "repos/wharfie/wharfie/actions/runs/$RUN_ID/attempts/$ATTEMPT/jobs?per_page=100" \
  --jq '.jobs[] | select(.started_at and .completed_at and (.steps | length > 0))
    | [((.completed_at | fromdate) - (.started_at | fromdate)), .conclusion, .name] | @tsv' \
  | sort -rn | head
```

This prints elapsed seconds, conclusion and name, leaving out jobs that never
got a runner. To identify the last job, sort by completion time. Of the four
successful first attempts in this window, `rust-runtime` finished last on
[53178939828](https://github.com/wharfie/wharfie/actions/runs/53178939828)
and [53181893715](https://github.com/wharfie/wharfie/actions/runs/53181893715),
`node-free (macos-15)` on
[53183034185](https://github.com/wharfie/wharfie/actions/runs/53183034185),
and `build` on [53181720047](https://github.com/wharfie/wharfie/actions/runs/53181720047).
On that run `jest (1)` finished at 19:02:46, `coverage` ran 19:05:50–19:06:16
and `build` ran 19:08:28–19:08:31. Queueing between jobs matters. Cutting
RWX usage alone would not shorten this chain.

## Decision and rollback

Actions already cancels superseded PR runs. The
[January sample](#measure-superseded-rwx-runs) supports testing
[selective RWX cancellation](rwx-cancel.md). The workflow defaults to off
and requires an independent check for the new head. Keep master, release,
manual and unrelated branches intact. A missing
or cancelled result cannot count as a pass. Roll back if a live head loses
evidence, checks stall or p90 time to all checks worsens. Without RWX task
timings and billing, the net cost benefit is unknown.

Only consider a builder after identifying a specific execution it can retire.
Proposed experiment, subject to separate authorization: replay only `npm run
lint` against trusted master `3f9f1763e93348540e7c05ac1beda83301990cd9`
on matched Ubuntu 26.04 x64, pinned Node/npm, clean `npm ci` and identical
inputs. Stop at three pairs, USD 5 total or 2027-01-31 UTC, whichever comes
first. Include dispatch, queue, retries, cancellations and retained compute.
Compare diagnostics, exit status, end-to-end time and charges. Retiring the
Actions lint step alone saves at most its step time (83–112 s in the three
newer examples) before added costs; it does not retire the `test-ci` runner.
No fork-supplied code with developer credentials, shared writable caches
or polling-only hosted runner. Keep existing gates through the comparison.
If testing Jest later, use [the existing verifier](../../test/ci-jest.js);
mixed run/attempt/SHA, missing suites, changed skips or incomplete coverage
must fail. Require parity, a net improvement and a separate rollback-ready
decision before replacing a check.
