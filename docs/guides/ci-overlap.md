# Which CI work could a builder save?

**2026-12-28 · #361 · Recommendation, no changes to required checks**

Keep both suites for now. The first opportunity is earlier cancellation of
**superseded revisions**, not a third permanently running test suite.
Actions already cancels them; RWX does not. In two cancelled runs of #335,
RWX kept going for another 533 and 561 elapsed seconds after Actions ended.
That tail is what the evidence exposes to RWX cancellation. It is not compute
time or a promised saving. The 8,263 job seconds (137:43) recorded for those
two Actions runs were spent before cancellation finished, so cancelling RWX
would not recover them.

## Evidence

Use Python 3.9+ from the repository root:

```sh
python3 scripts/ci-overlap.py
python3 -B scripts/test_ci_overlap.py # offline; not part of a CI job
# Optional online refresh with authenticated gh while job logs are available:
python3 scripts/ci-overlap.py --collect > /tmp/ci-overlap.csv
```

[The frozen rows](ci-overlap.csv) keep the exact head and the test merge
printed by Actions checkout, not the misleadingly named job `head_sha`.
`job` is the `test-ci` job whose log was checked. The collector reads the
fixed run list, requires one PR and one pending/terminal RWX pair per head
and checks the complete job inventory. No build is triggered. Logs expire;
the offline summary does not need them. Both modes refuse rows outside the
listed runs or with a different attempt, layout or unfinished result.

Ten distinct PRs, one completed attempt 1 per PR, on the **19-job** layout
between #308 and #320: most recent eligible head per PR going backwards
from 52329185124, excluding #320 itself. Includes one Actions failure
(#321), zero RWX failures and zero reruns of these run IDs at collection.
New pushes are new runs. All ten test merges differ from the pushed head
by commit ID; this does not imply different tree contents.

| Seconds | Median | p90 |
| --- | ---: | ---: |
| Creation → first job start | 19 | 201 |
| Creation → Actions result | 1,890 | 2,364 |
| Creation → both results | 1,890 | 2,364 |
| Sum of Actions job durations | 5,901.5 | 6,453 |
| Of which successful `npm ci` steps | 81.5 | 88 |
| RWX pending → terminal status | 844.5 | 859 |

Median averages the middle pair; p90 is the ninth sorted value. Both
results means the later of Actions completion and RWX's terminal status,
including failure. Delays include scheduling and are not pure queue time.
Durations overlap across jobs. **Actual charges for both services are
unknown**; RWX status elapsed is not compute time, and Actions job seconds
are not an invoice. The old combined `test:ci` step does not expose separate
lint and typecheck times; corresponding CSV cells are blank.

**Do not mix layouts.** Three ordinary 22-job first attempts after #320
(#330, #332, #333) took 1,049, 1,090 and 868 seconds to both results.
Their summed job seconds were 6,437, 6,551 and 5,989. Lint plus typechecking
used 139, 139 and 192 seconds respectively. These three observations do not
meet [#305's ten-run acceptance rule](development-validation.md#inspect-hosted-jest-coverage).
They also predate #334, which changed Jest worker recycling on Actions, so
start a fresh ten-run sample instead of extending them.
The separate `cancel` rows are two superseded attempts from #335, not
successful runs. Their `all_s` includes RWX after Actions cancellation.
Their `job_s` is an upper bound: when these rows were collected, a job
cancelled before it got a runner could still count its waiting time. The
collector now skips jobs without steps, so a refresh may report less.

## What each lane proves

[RWX](../../.rwx/push.yaml) runs on push or explicit CLI invocation, in
Ubuntu 24.04 on the pushed commit. [Actions](../../.github/workflows/ci.yml)
runs on PR test merges, master pushes and explicit dispatch. Unless listed,
Actions uses Ubuntu 26.04 x64. JS jobs use the checkout's pinned Node and npm
and lock, except the packed-candidate consumers; Rust uses 1.100.1. These are
contributor validation requirements and workflow dependencies, not a claim
that every job is a branch rule.
The master branch protection endpoint reported unprotected and the active
branch rules API returned no required status contexts at collection.

| Lane | Evidence and disposition |
| --- | --- |
| RWX lint/typecheck vs Actions `test-ci` | Same commands, different revision and OS, larger RWX TypeScript heap. Actions also checks package, provider boundary and audit. Keep both until equivalent inputs and desired coverage are demonstrated. |
| RWX test vs Actions `jest` + `coverage` | Ordinary Jest with an RWX-specific tmpfs vs two coverage shards, inventory and global Istanbul gate. Both recycle workers, at 512 MB on RWX and 1,536 MB on Actions since #334. Optional full reference is a separate comparison. Not interchangeable. |
| `build` | Always evaluates all six dependencies, including package, soak and dry run; never replace with a cached result. |
| `package-sea`, `magnetic-first-run` | Clean Linux packaging, native/MCP, copied starter and app init. Preserve the clean consumer. |
| `soak-controller`, `preview-dry-run` | Python controller tests and release contract, independent of Jest. |
| `replacement-recovery` | Repeats 19 suites that RWX `test` and the Actions Jest shards also run, here serially; four of them run again with open handle detection. This is the clearest repeated test work inside Actions, but its time was not collected. Keep it until the serial and open handle evidence has another home. |
| Three `remote-*` jobs | Native SSH, account and systemd recovery, restore and update. Require disposable privileged machines. |
| `node-free` | Linux x64, ARM64 (Ubuntu 24.04) and macOS 15; blocks Node and runs systemd or launchd installation where supported. |
| `rust-runtime` | Native compilation, bridge tests and delegated cgroup measurement. Moving one compiler command does not replace this job. |
| `preview-candidate`, `preview-self-host`, `preview-recipient`, two `preview-consumer` jobs | No-root-install candidate audit, exact bytes, separate account and two Node versions. Preserve the chain. Release attestations and publishing remain separate. |

## Decision and rollback

Actions already cancels superseded PR runs. First measure how often an RWX
head is still running when its successor starts. Prototype cancelling only
that obsolete PR-head work if the current head still has an independent
check. Keep master, release, manual and unrelated branches intact. A missing
or cancelled result cannot count as a pass. Roll back if a live head loses
evidence, checks stall or p90 time to all checks worsens. Without RWX task
timings and billing, the net cost benefit is unknown.

Only consider a builder for one portable lane after identifying a specific
execution it can retire. Compare lint on identical authorized commits,
toolchains and environments, cap the experiment by runs, date and spend,
and include dispatch, queue, retries, cancellations and retained compute.
No fork-supplied code with developer credentials, shared writable caches
or polling-only hosted runner. Keep existing gates through the comparison.
If testing Jest later, use [the existing verifier](../../test/ci-jest.js);
mixed run/attempt/SHA, missing suites, changed skips or incomplete coverage
must fail. Require parity, a net improvement and a separate rollback-ready
decision before replacing a check.
