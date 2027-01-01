# Local v1 · implementation guide

**Candidate 2 for [#483](https://github.com/wharfie/wharfie/issues/483).**
These are proposed answers for the **new portable profile** on Linux glibc
x64. They are ready to review separately from either engine. The contract
owner and both engine owners must review them, resolve conflicts with the
[decision log](../../../docs/architecture/decisions/README.md) and check the
[M1 evidence](https://github.com/wharfie/wharfie/issues/477) before sealing.
Until then **all** [local blockers](../profiles.json) stand. This directory
accepts no ADR and changes no legacy command, default, reader or wire version.

## How to use the cases

1. Run the [first proof](../README.md) unchanged, including **three** private
   verifier calls: matching, foreign and same IDs/different fence. Its
   `m1.timer.v1` schema 1 documents remain closed.
   Select `local.v1` explicitly for **additional** trials. Its descriptor,
   mapper/process and operator versions are 2. Its Activity Protocol is 1.
2. Use the [discrepancy register](register.md) as the proposed case index.
   **No sealed local trial inventory exists** pending #494 expansion and
   contract and both engine owners' sign-off. Each row
   names a logical pair: the literal blocking ID plus `/accept` and `/reject`.
   Run **every** listed variant; distinguish trials by concrete cut, order,
   size, role and transport when applicable. `/accept` means a correct
   observation, including a correct refusal. `/reject` changes one fact at a
   time. Require the [mapped assertion](register.md#assertions-and-inventory)
   for that row; the Python fixture reasons are internal. Race both ways.
   Check the [actual committed fire prefix](limits.md#six-continuation-trials)
   on each engine. The judge exercises **all three** synthetic histories
   5/6/7; a runtime need not implement three different transaction layouts.
3. Build the [sealed inputs and histories](profile.md) and observe the
   [operator](operator.md), [physical evidence](interruption.md) and
   [size boundaries](limits.md). Start fresh per trial and engine. Drive
   controlled cuts using the [M1 channel](../observations.md#cuts-and-judge-controls);
   repeat externally observable trials on uninstrumented releases. Reopen
   and check the same prefix, receipts, holds, actual entries and external
   writes after **every** refusal, crash and lost reply.
4. The [hosted check](../../../.github/workflows/portable-local-rules.yml)
   runs `python3 -EsB checks.py` here with only the standard library. It
   checks fixture integrity, 29 run histories (including [seven losing
   cancels and their exact winning work sets](operator.md#dispatch-stops)), 128 [ordered interruption
   examples](interruption.md#concrete-orders) and six fixed frame bodies.
   Distinguish [live takeover, dead ACTIVE and explicit replacement after death](operator.md#replacement-intent).
   Check the bound head and activation before each race, then the winning
   head and each locator. At blocked replay and conflict check empty work
   and the exact `pages` holder. Verify all six open reconciliation prefixes,
   all nine fields of R and its copies, the sole writer and direct U4 vs
   FENCED at 5. Delay only K and swap tied [observations](interruption.md#capture-and-later-decisions)
   under retained resolutions. Reject an already resolved prefix even
   with fresh hashes. Compare nested values by type, including in private
   records carrying raw frames or session bytes. Reject JSON `true` for
   `1` and `false` for `0` (and the reverse) in mapper, exit, count,
   projection and evidence checks. Check [first log excess](limits.md#ordinary-wire-and-logs)
   before malformed tails, [equivalent cursor boundaries](operator.md#sensitive-reads)
   across append and [independently timed starts](limits.md#six-continuation-trials).
   Verify the failed run, predecessor invocation, zero releases and empty
   hold set on successor overflow, including after reconciliation.
   [Peer observations](peers.py) and [partition examples](matrix.py) are
   synthetic. A fixture pass is not an engine verdict.
   The [independent driver](https://github.com/wharfie/wharfie/issues/494)
   owns real I/O, crash injection, independent history folds and faulty peers.
   Do not import the checks into a product, SDK or exporter.
5. Pin Git SHA, M1 digest, local digest, driver, witness and measured build
   inputs separately. The local digest uses [M1 framing](../README.md#qualification-unit)
   over the **union** of the M1 members and all tracked `local/**` (including
   checks), relative to `conformance/v1/`. The **63-file local pin** (32 M1
   + 31 local) lives outside that set in the [focused workflow](../../../.github/workflows/portable-local-rules.yml)
   as `LOCAL_FIXTURE_SHA256`. Compare its value with `Local SHA-256` from
   both hosted jobs at the exact head. To prepare a new pin, review the
   delta and hash the tracked bytes in unsigned UTF-8 path order, feeding
   `path`, NUL, decimal byte length, NUL, then unchanged file bytes for
   each member. Require the independent Actions measurements on push and PR.
   Bind [#515](https://github.com/wharfie/wharfie/pull/515) at
   [`db6fcf5b1f06a06fc611e321ef9a23c9c70feb72`](https://github.com/wharfie/wharfie/actions/runs/53179873093/job/164680908646):
   32 members (13 registry files + 19 vectors), SHA-256
   `fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`.
   Check all 13 M1 identity triples and 14 raw rejections, including both
   exponent probes, BOM, invalid UTF-8 and underflow. Recheck both digests at the
   combined head. Neither this `caseBundleSha256` nor the local fixture
   digest is the qualification `suiteSha256`, which must also bind the
   actual driver, witness and every faulty peer. Pin `inventorySha256` and
   `handlerSha256` separately. A changed M1 input requires renewed comparison
   and review.
   Keep raw bytes, markers, keys and transcripts private; retain assertion
   names and minimal synthetic recipes. A changed answer requires separate
   review; a breaking change after sealing needs a new version.

## M1 handoff

Expand the full [matrix](../trials.json) and [schedules](../schedules.json)
for Rust and Blood, Linux glibc x64, seed 1:

| Scope | Cases | Release | Instrumented | Per engine | Both engines | Partitions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Required | 20 | 129 | 183 | 312 | 624 | 26 |
| Including promotion | 21 | 131 | 188 | 319 | 638 | 27 |

Separately check **22 judge cells once per suite and seed** in the same
candidate and workflow run/attempt: nine valid peers and thirteen mutants
with their exact first failures. Require both
offline winners and `mixed-admission` → `admission-winner`, session-only
drift, all three mutations in the single `projection-drift` cell and
`reset-dispatch` against **both** measured orders.

* Preserve [admission, reporter, takeover and release cuts](profile.md#inherited-m1-probes).
  `delayed-reporter` runs on both builds. Use instrumentation for the six
  isolated stale comparisons at STARTED 3 and for the two timer races.
  The valid ignored arm is part of release `timer-replay-01/before`.
* Keep [all codec probes](profile.md#locks-and-ids). Both builds inspect
  the verbatim literals and the complete descriptor with trailing `[]`.
  Instrumented `canonical` also checks four exact replies and all refusals.
  `order-equivalent` reuses row 12; the extra literal, trailing document
  and private probes add no cells.
* Preserve the three descriptor list mutations, eight malformed argv
  probes, nine mapper probes, exact [command arrays](../timer-replay-01.json)
  and [consent substitutions](operator.md#sensitive-reads).
* Require direct **and** through-engine legs for each successful wire trial.
  Use individually locked handlers and fresh overlays for both failure
  terminals, all 16 invalid activity
  exchanges (including [both effect-request suffixes](limits.md#ordinary-wire-and-logs))
  and three mapper faults. `bad-value` and `mapper-malformed` are the
  **whole** `000000017b` stream, distinct from `short-body`. `wrong-attempt`
  uses the fixed row 11 verify ID, distinct from the actual capture ID. Require
  verified FAILED vs ABANDONED/UNCERTAIN vs no admission respectively.
  A helper alive at leader exit fails even if reaped later.

### Qualification partitions

Follow [M1's partition rules](../README.md#qualification-partitions) and
the [closed receipt format](../qualification/README.md#version-1). Pin
the **same positive inventory** for both engines before collecting results:
`m1.timer.v1`, matrix case ID, seed 1, `test` for instrumented and `release`
for release. Start each ordered schedule with `trial:<trial>` even for
identical cuts. Expand `@` references in place; reject unknowns or cycles.
`drain-01/interrupted` takes 30 actions plus its discriminator. Never trim
to fit 32 tokens. Each trial, even an expected refusal, has `mutants:{}`
and one `passed` result per engine with null `mutantId` and `failedAssertion`.
Judge controls stay outside all engine partitions.

Partition by trusted staged variant, compiled handler digest and authored
delay. Apply `qualification.stagedVariant` before running either engine:

| Variant | Delay (ms) | Release + instrumented per engine |
| --- | ---: | --- |
| `ordinary` | 2000 | 104 + 158, including all codec and stale-owner cells |
| Exact `wire-01` trial name | 2000 | 1 + 1 **each** for 24 separately locked handlers |
| `mapper-timeout` for `mapper-01/timeout` | 2000 | 1 + 1 |
| `ordinary` for `timer-replay-60` (promotion only) | 60000 | 2 + 5 |

Promotion **adds** one partition. `root-01/other-revision` still binds the
2000 ms primary and checks the changed descriptor, pin and Q separately.
Keep the trusted primary for codec substitutions, corrupt copies and other
refusals too. `effect-request` and `effect-request-failed` use distinct
variants even though the action arrays coincide. Derive each attempt from
its own staged inputs. Never use vector IDs or an observed result to select
a build or partition.

Use a separate inventory, candidate and result stream per nonempty
partition. Hash exact inventory bytes including whitespace, unique per
partition; bind one common handler within it. Require the same workflow
run **and attempt** (`runId`, not an application ID), `candidateSha`,
`suiteSha256` and `platform` throughout. Pin one artifact, toolchain and
independently calculated primary revision per engine × required build kind
within each partition. Before comparison verify every producer and artifact,
each assignment and the exact disjoint union for each engine. A missing,
repeated, extra or misplaced member fails even at equal counts. Require
every partition comparison. [#500](https://github.com/wharfie/wharfie/issues/500)
owns this M1 proof; #494 and #508 still need a reviewed local mapping.

## Review boundaries

The [charter](../../../PROJECT.md) and accepted ADRs govern existing callers.
The [first-proof brief](https://github.com/wharfie/wharfie/issues/477#issuecomment-8283957412)
and [0052](https://github.com/wharfie/wharfie/issues/476#issuecomment-8283938530)
are planning inputs. See [specific owner decisions](register.md#owner-decisions-still-blocking-implementation),
including [0013 and planning differences](register.md#cancellation-and-reconciliation-differences),
replacement intent, nonfinal cancellation output and timed recovery/disclosure.
No switch from Node packaging or the supported
Cargo path; never apply this profile to retained legacy work. Services,
distribution, deployment and the other [separate profiles](../decisions.md#separately-gated-profiles)
keep their own gates. Refuse requests for those capabilities before mutation.

Once sealed, qualification requires every inventory cell on **each** engine
at the same commit, not engine agreement or the intersection of capabilities.
See [#479](https://github.com/wharfie/wharfie/issues/479) and
[#508](https://github.com/wharfie/wharfie/issues/508). No shared decisions,
per-engine answers, implicit retries or migrations.
