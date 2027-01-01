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
   expands to the literal blocking ID plus `/accept` and `/reject`. Run
   **every** listed variant; suffix trial keys with the concrete cut, order,
   size, role and transport when applicable. `/accept` means a correct
   observation, including a correct refusal. `/reject` changes one fact at a
   time. Require the [mapped assertion](register.md#assertions-and-inventory)
   for that row; the Python fixture reasons are internal. Run both
   permitted serializations of each race. No combining fields across them.
3. Build the [sealed inputs and histories](profile.md) and observe the
   [operator](operator.md), [physical evidence](interruption.md) and
   [size boundaries](limits.md). Start fresh per trial and engine. Drive
   controlled cuts using the [M1 channel](../observations.md#cuts-and-judge-controls);
   repeat externally observable trials on uninstrumented releases. Reopen
   and check the same prefix, receipts, holds, actual entries and external
   writes after **every** refusal, crash and lost reply.
4. The [hosted check](../../../.github/workflows/portable-local-rules.yml)
   runs `python3 -EsB checks.py` here with only the standard library. It
   checks fixture integrity, 24 run histories, 101 ordered interruption
   examples, exact projections and generated envelope boundaries. It
   neither runs an engine nor judges a
   product pass. The [independent driver](https://github.com/wharfie/wharfie/issues/494)
   owns real I/O, crash injection, independent history folds and faulty peers.
   Do not import the checks into a product, SDK or exporter.
5. Pin Git SHA, M1 digest, local digest, driver, witness and measured build
   inputs separately. The local digest uses [M1 framing](../README.md#qualification-unit)
   over the **union** of the M1 members and all tracked `local/**` (including
   checks), relative to `conformance/v1/`. This does not add files to M1.
   Bind [#515](https://github.com/wharfie/wharfie/pull/515) at
   [`dc3567bb75ee44874b5d5167a68fdfac5b0dfff5`](https://github.com/wharfie/wharfie/actions/runs/53171966656/job/164655950987):
   13 registry files + 17 vectors, SHA-256 `5384121a3f2174a01194f8992d95da078f3e5ef7fd4575d0ea67d82b488e41ff`.
   Check all 13 M1 identity answers and 13 raw rejections, including exact
   escapes, BOM, invalid UTF-8 and underflow. Recheck both digests at the
   combined head. Neither this `caseBundleSha256` nor the local fixture
   digest is the qualification `suiteSha256`, which must also bind the
   actual driver, witness and every faulty peer. Pin `inventorySha256` and
   `handlerSha256` separately. A changed M1 input requires renewed comparison
   and review.
   Keep raw bytes, markers, keys and transcripts private; retain assertion
   names and minimal synthetic recipes. A changed answer requires separate
   review; a breaking change after sealing needs a new version.

## M1 handoff

Use the full [matrix](../trials.json) and [schedules](../schedules.json):
per engine and seed, 20 cases (124 release + 176 instrumented cells), 21
with promotion (126 + 181). Separately verify all 19 judge cells including
session-only drift, all three mutations in the single `projection-drift`
cell and **both** delayed-dispatch peers. Preserve the
[private authority and timing observations](profile.md#storage-scheduling-and-cuts)
as well as the three descriptor list mutations, eight malformed argv probes,
nine mapper probes and the exact positive [command arrays](../timer-replay-01.json).
Run both direct **and** through-engine legs for each successful wire trial.
Use M1 framing and fresh overlays for both failure terminals, the 14
malformed activity trials and three mapper faults. `bad-value` and
`mapper-malformed` are the **whole** `000000017b` stream, distinct from
`short-body`. Require verified FAILED vs ABANDONED/UNCERTAIN vs no
admission respectively. A live helper at leader exit fails even if reaped
later. Neither the synthetic clocks nor the local byte
checker substitute for a measured launch, restart or driver verdict.

## Review boundaries

The [charter](../../../PROJECT.md) and accepted ADRs govern existing callers.
The [first-proof brief](https://github.com/wharfie/wharfie/issues/477#issuecomment-8283957412)
and [0052](https://github.com/wharfie/wharfie/issues/476#issuecomment-8283938530)
are planning inputs. See [specific owner decisions](register.md#owner-decisions-still-blocking-implementation),
including nonfinal cancellation output and timed recovery/disclosure.
No switch from Node packaging or the supported
Cargo path; never apply this profile to retained legacy work. Services,
distribution, deployment and the other [separate profiles](../decisions.md#separately-gated-profiles)
keep their own gates. Refuse requests for those capabilities before mutation.

Once sealed, qualification requires every inventory cell on **each** engine
at the same commit, not engine agreement or the intersection of capabilities.
See [#479](https://github.com/wharfie/wharfie/issues/479) and
[#508](https://github.com/wharfie/wharfie/issues/508). No shared decisions,
per-engine answers, implicit retries or migrations.
