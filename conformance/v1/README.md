# Portable v1 · first-proof contract (draft)

[M1.01](https://github.com/wharfie/wharfie/issues/484) specifies a **staged
experiment** on Linux glibc x64. It doesn't describe the current CLI or
authorize a change to a released store. [ADR 0052](https://github.com/wharfie/wharfie/issues/476#issuecomment-8283938530)
is proposed. The [charter](../../PROJECT.md) and
[accepted decisions](../../docs/architecture/decisions/README.md) still apply.

Read [the trial matrix](trials.json) and [ordered probes](schedules.json)
with [the action manifest](timer-replay-01.json),
[the assertions and crash schedules](timer-replay-01.md),
[the interfaces](interfaces.md) and [observation format](observations.md).
These and the schemas, vectors and [profile registry](profiles.json) are
normative together. Schema validation alone cannot check wire bytes, links
or ordering. Resolve a contradiction by stopping the affected proof and
reviewing the contract, never by adopting an implementation's answer.

## Qualification unit

`suiteVersion` versions the **case bundle**. Version the descriptor,
operator, process, Activity Protocol, test observation and
[verification-only](observations.md#verification-only-v1) formats
independently. Pin the Git commit and `caseBundleSha256`. The
[Actions snapshot](../../.github/workflows/portable-contract.yml) reports
`Case bundle SHA-256 (32 files)`: exactly the registry's 13 `suiteFiles`
(including the registry itself) plus all 19 tracked files recursively in
`vectors/`. No other inputs: `guest/`, `qualification/`, driver, witness
and tooling bytes are independently versioned. In ascending
unsigned UTF-8 path-byte order relative to `conformance/v1/`, concatenate
`relative/path`, NUL, decimal byte length without leading zeros, NUL, then
exact blob bytes. No leading `./`, trailing separator or newline conversion.
Hash that stream from the verified whole-commit snapshot; report lowercase hex.

For [#500 qualification](qualification/README.md#trust-boundary),
`suiteSha256` must bind **both** this reviewed case bundle **and** the
exact bytes of the driver, witness and every faulty peer. The printed
`caseBundleSha256` alone cannot fill that field. Independently verify
`inventorySha256` over the exact inventory file (including whitespace)
and `handlerSha256` over the compiled common external handler. Never
substitute any of these digests for another or add fields to the closed
[qualification receipts](qualification/README.md#version-1).

Keep old vectors; breaking changes require a new version. Review answers
independently before engines. Never regenerate expected values from an
engine, SDK or the Node host.

Expand the [trial matrix](trials.json) before running a candidate.

* For **each** declared engine, target and seed, take every `required`
  case, adding `promotion` before promotion. Each `both` trial produces
  two cells: `instrumented` and uninstrumented `release`. Each
  `instrumented` trial produces just that cell. An absent column adds
  nothing; a missing case, empty list or repeated trial is invalid. Every
  cell runs the full schedule, including all mutations named by its recipe.
  The real-time timer cases thus run on both builds. Controlled time,
  private capture, verifier calls and internal fault injection are
  instrumented only. Release evidence uses external observers, independently
  staged probe handlers and the read-only exporter. The external
  [release control probe](observations.md#release-control-probe) must
  demonstrate that a valid instrumented arm is ignored. Bind engine
  results to commit, case bundle, qualification suite, driver, witness
  and build digests, engine, target, build mode, profile, case, trial,
  seed, toolchain, revision and minimized redacted schedule.
* `controls` enumerates the independent judge's required peer trials per
  seed, once for the suite. Require all valid histories and each exact
  [mutant failure](observations.md#cuts-and-judge-controls). Reject missing,
  extra, duplicated, stale, skipped, unsupported or timed-out cells. Never
  collapse trials to a case count.
* [Cut sequences](schedules.json) use the `cuts[case][trial]` array in
  order. In any action list expand each `@name` in place from `sequences`
  recursively. Unknown or cyclic references fail. Arm the named cut
  **before** the triggering action. `probes` pins the ordered-list
  descriptor mutations, [codec inputs and replies](#codec-01),
  [identity and revision inputs](#identity-01),
  [usage and mapper inputs](interfaces.md#usage-01),
  [consent argv](interfaces.md#root-01-and-consent-01),
  [drain refusals](timer-replay-01.md#admission-01-and-drain-01),
  [stale bindings and takeover](timer-replay-01.md#timer-consumed-01-and-stale-owner-01) and
  [wire recipes](interfaces.md#wire-01).
  Other trials follow the [timer manifest](timer-replay-01.json) or
  the single-probe recipes under the corresponding case heading.
  Compare the three channels against this fixture before comparing engines.
  No engine supplies another's transitions or reference answers.

`counts` is a cross-check per engine, target and seed. PRs require 20
cases: **129 release + 183 instrumented = 312** cells per engine (624
across both). With promotion require 21 cases: **131 + 188 = 319** per
engine (638 across both). Separately require **22** control cells per
seed: nine valid orderings and thirteen named mutant assertions. Every
subprobe of a cell must pass, including all three `projection-drift`
mutations, both `reset-dispatch` inputs and both legs of each successful
wire trial. Repeated setup is not a cell. Keep the #500 schedule key
within 32 concrete tokens including any discriminators. The longest cut,
`drain-01/interrupted`, expands to 30 actions. Keep setup for linked
trials and separate judge subprobes out of one another's keys; never
truncate, reorder or omit required actions to meet the bound.

`local.v1` inherits M1; its [blocking case pairs](decisions.md) are mandatory.
Other profiles have independent blockers and confer no implicit capabilities.
No `blockedBy` profile is claimable. M1 rejects any other profile or capability
before mutation. Passing this slice alone qualifies neither local v1, any SDK
or release, nor migration or failover. The driver and witness are
[#491](https://github.com/wharfie/wharfie/issues/491); the two-engine gate is
[#500](https://github.com/wharfie/wharfie/issues/500).

### Qualification partitions

`qualification` in [trials.json](trials.json) describes the gate's mapping
to [receipt v1](qualification/README.md#version-1), not new receipt fields.
Before collecting results, independently expand the exact **positive**
inventory shared by Rust and Blood. Map instrumented to `buildKind:"test"`
and release to `"release"`. Keep `caseId` equal to the matrix case, seed 1
and profile `m1.timer.v1`. Start each `schedule` with `trial:<trial>` and
pin the ordered concrete action tokens for that trial and build in advance.
Keep the trial token even when two schedules otherwise coincide. Never
learn an expected schedule, variant or revision from results.

1. Partition that inventory into nonempty disjoint sets by trusted staged
   input variant, common compiled handler and authored delay. A staged
   variant pins the intended descriptor and source locks for each build.
   Use the `stagedVariant` mapping: for `wire-01`, `trial` means the exact
   trial name. Lock each of the 24 handlers separately, including
   `effect-request` and `effect-request-failed`. Each has one release and
   one instrumented cell per engine, as does `mapper-timeout` for
   `mapper-01/timeout`. Everything else uses `ordinary`: 104 release and
   158 instrumented cells at 2000 ms, including the codec and stale-owner
   trials. That gives 26 PR partitions. Promotion adds one `ordinary`
   partition for `timer-replay-60` (2 release and 5 instrumented cells at
   60000 ms); it does not relabel the original trials.
2. Use one inventory, candidate and results stream per partition. Require
   a unique `inventorySha256` for each exact inventory and one common
   `handlerSha256` within it. Across **all** partitions require the same
   workflow run and attempt (qualification `runId`, not the app's run ID),
   `candidateSha`, full `suiteSha256` and `platform`. Pin exactly one
   build per engine × required `buildKind` in each partition, with its
   artifact, toolchain and **primary** `revisionId` independently
   [computed](#identity-01) for that variant. A matching binary digest
   alone cannot identify a revision across variants.
3. For refusal and corruption subjects bind the original trusted variant,
   handler and revision. Separately verify the exact probe inputs, pins
   and changes, including substituted bytes, invalid declarations,
   foreign stores and corrupt copies. For example, `root-01/other-revision`
   keeps the original 2000 ms binding and checks the 60000 ms probe and Q
   separately. Codec literals, the trailing document and private decoder
   calls are probe inputs within their cells. Check each exact descriptor
   pin, raw input and response separately. These subprobes do not split
   the ordinary partition. Synthetic vector inputs never replace the
   build identity.
4. **Before invoking the comparator**, verify trusted producer and artifact
   provenance, exact trial inputs, primary revisions and partition assignment
   for **both engines**. Check every partition against its expected members
   and the disjoint union against the full expanded matrix for each engine.
   Reject missing, extra, duplicate or misplaced cells or partitions, even
   if counts agree. Require every producer job and artifact, even on missing
   receipts. Require each partition comparison to pass.

Every engine trial, including an expected refusal, has `mutants:{}` and
requires one `passed` result with `mutantId:null` and `failedAssertion:null`
per engine. Verify the **22 independent judge controls once** for this
suite and seed in the same run/attempt and candidate scope. Require all
nine valid peers to pass and all thirteen mutants to fail first as named.
Never put controls in engine inventories, duplicate them per engine, build
or partition, or count them toward engine coverage.

## Descriptor-01

Validate the exact bounded UTF-8 bytes (1..1,048,576) against the codec below,
then [descriptor schema 1](descriptor.schema.json), then these rules. The
builder and engine both check; an operator adapter cannot supply missing
fields. No coercion, inherited properties, getters, expressions, imports,
callbacks, dynamic edges, path lookup, dropped declarations or defaults.
Only the declared ID-keyed workflow map and literal JSON are open data.
IDs are 1..63 ASCII characters, lower-case words and digits joined by single
hyphens, first character a letter. Names use the same grammar for M1.

* Activities are unique in ascending byte order. Each workflow is one finite
  linear plan of 1..64 steps with unique IDs. Every activity must resolve to
  a declared ID and the bound activity program. `workflow-input` selects the
  whole mapped input; `literal` selects exactly `value`; `step-output` selects
  one earlier step's entire verified output in the same workflow. Rehash
  before use; never merge. Timer output is `{scheduledAt,dueAt,firedAt}` in
  Unix ms. Only the next ordinal can follow. Final success returns its value.
* `roles`, settings names, empty interpreter prefix, ordered capabilities
  and version fields are exact. `handler` is one locked native file in three
  modes. `engine` includes the trusted guard. No ambient interpreter. A
  descriptor is data, not its own trust anchor: require an independent
  trusted staging record of descriptor SHA-256, source locks, selected
  engine, platform and both payload lengths and digests. Check against
  the actual bytes and variant before use; see [launch](interfaces.md).
* Positive: [descriptor.json](descriptor.json) with synthetic locks for
  identity only. Independently mutate each version to 2, add `workloads`,
  point mapper at `engine`, add a prefix, drop a digest, repeat a step ID,
  use zero delay, select `verify` from itself, select `verify` from `capture`,
  name an undeclared activity, repeat a capability, set profile to null,
  or insert a 65th step. Also run `unsorted-activities` (`verify` before
  `capture`), `reordered-capabilities` (`timer` before `linear`) and
  `missing-capability` (omit `timer`), each separately. For these probes
  replace only the indicated `contract` member with the exact array in
  [schedules](schedules.json), pin those new bytes and inspect. Never sort
  or fill the declarations to make them valid.
  Each gives `DESCRIPTOR` (2). Separately replace `timer` in capabilities
  with `signals`, append `signals`, or set the profile to `local.v1`:
  each gives `UNSUPPORTED` (5). Combine `signals` with a duplicate step ID
  or `local.v1` with `workloads`: `DESCRIPTOR` (2) wins. Test with matching
  stage locks. Use `inspect` on an absent run: valid descriptors reach
  `NOT_FOUND`; [refuse](interfaces.md#reads-and-refusals) invalid ones
  before any app code, store or marker. Require
  [unchanged state](interfaces.md#usage-01) on every refusal.
  For size cases generate
  distinct `s0`…`s64` timer steps of delay 1 in memory: 63 and 64 accepted,
  65 rejected. Never commit expanded boundary inputs, downloads or traces.

## Codec-01

Exactly one JSON value, strict UTF-8 without BOM, JSON whitespace only.
Reject duplicate decoded keys at every depth, unpaired surrogates in keys
or values, nonfinite numbers, negative zero and integral values outside
±9,007,199,254,740,991. Round to nearest binary64, ties to even; require
the original decimal value to equal the shortest round-trip decimal **as
a decimal**, ignoring exponent notation and insignificant zeros. Thus `1.0`
and `1` coincide, not `0.10000000000000001` and `0.1`. Never turn a rounded
integer into another request. Max 128 nested objects/arrays in a document;
64 separately in each authored JSON value, counting its own outer container
as 1. Scalars count 0.

Canonical bytes are compact UTF-8, no trailing LF, no Unicode normalization.
Arrays retain order. At every object emit canonical decimal array indices
`0`..`4294967294` first in numeric order, then all other keys in unsigned
UTF-16 code-unit order. `01` is not an index. Use ECMAScript JSON string and
number spelling: escape quote, backslash and U+0000–001F (short escapes
where available, otherwise lowercase `\u00xx`); no other escapes. Use
shortest decimal, fixed for nonzero magnitudes in [1e−6, 1e21), otherwise
lowercase `e`, signed exponent without padding. The unsafe-integer rule
applies before formatting, including `1e20` and `1e21`.

Use `probes["codec-01"]` in [schedules](schedules.json). Keep each raw
file byte-for-byte, including its final LF. Split the fixed answers in
[canonical.raw](vectors/canonical.raw) only on byte `0a`; exclude that
delimiter from the answer.

| Trial | Inputs in order | Required canonical bytes |
| --- | --- | --- |
| `order` | [order.raw](vectors/order.raw) | Line 12: `2` before `10`, U+10000 before U+E000. |
| `order-equivalent` | [order-equivalent.raw](vectors/order-equivalent.raw), then the separate literal `[1.0,1e2,1.50]` without LF | The **same line 12**, then `[1,100,1.5]`. |
| `escapes` | [escapes.raw](vectors/escapes.raw) | Line 13: shortest control escapes, escaped backslash and literal U+2028. |

`order-equivalent.raw` changes only `0.1`, `1e-7`, `0.000001` and
`9007199254740991` to `0.10`, `10e-8`, `1.00e-6` and
`9007199254740991.0`, respectively. Normalization must preserve each
decimal value. This adds no identity row: still require all 13 exact
[canonical bytes, digest and ID triples](#identity-trial-anchors).

Feed **all 14** [reject files](vectors/reject) as bytes; each must fail
decoding, not merely the surrounding schema.
Reject both [exponent.raw](vectors/reject/exponent.raw) (`1e20` + LF)
and [exponent-upper.raw](vectors/reject/exponent-upper.raw) (`1e21` + LF)
on both builds, below and at the formatting threshold respectively.
`utf8.raw` is hex `22 c3 28 22 0a`, `bom.raw` starts `ef bb bf`, and
`1e-400` cannot silently become zero.

**Public, both builds.** For each input above, including the extra literal,
replace capture's selector with `{"kind":"literal","value":null}` and
substitute the input bytes verbatim for `null`. Also try the BOM at document
start. Independently [pin](interfaces.md#private-staging) each complete
descriptor and `inspect` the absent run. Require empty stdout and precisely
`NOT_FOUND` + LF (exit 3) for each positive or `DESCRIPTOR` + LF (exit 2)
for each negative on stderr, with [unchanged state](interfaces.md#usage-01).
No parse and re-encode, replacement character or private diagnostic.

In `trailing`, after the [embedded `{}[]` + LF](vectors/reject/trailing.raw),
also take the **whole valid canonical staged descriptor** from
`descriptor-01/valid`, including real locks and its original selector.
The prefix alone reaches `NOT_FOUND`. Append exactly `[]` (hex `5b5d`),
no separator or LF. Pin SHA-256 of the **concatenation**, then inspect.
Require the same `DESCRIPTOR` refusal before app or store access. This
isolates trailing data after a valid top-level object; a stale pin or an
invalid first object cannot prove it.

**Instrumented only, in addition to public probes.** Invoke the engine's
real decoder and canonical encoder before role or descriptor checks via
the private `canonical` probe. Send a single four-byte unsigned big-endian
length, exactly that many raw bytes, then EOF. No trial name or expected
answer. Bound each request and reply body to 1..1,048,576 bytes.

* For each of the four positive inputs in the table require exit 0, empty
  stderr and stdout exactly one identically framed **canonical** UTF-8
  answer without LF, then EOF. Compare length and bytes, not parsed
  equality, a digest, shape or acceptance alone.
* For every raw negative and the complete descriptor with `[]` appended
  require exit 2, both streams empty. Include these calls and both public
  `trailing` checks in the respective existing cells. Neither a missing
  reply on success nor an unrelated probe failure counts.

M1 includes the following generated depth probes. For `authored-n` put
`0` inside n nested arrays as the literal above. At 63 and 64 accept;
at 65 refuse `DESCRIPTOR`. For `document-n` send the same n nested
arrays around `0` directly through the instrumented `decode` probe,
**before** role/schema checks and without the authored bound. Use the
same input framing, empty streams; accept depths 127 and 128 (exit 0),
reject 129 (exit 2). No expanded fixture in Git.

## Identity-01

Line *i* of `canonical.raw`, excluding the LF delimiter, is the exact
preimage JSON for row *i* in [ids.json](vectors/ids.json). Compute
`SHA-256(UTF8(domain) || 0x00 || canonicalBytes)`; compare **both** lowercase
hex and `prefix + "_" + unpadded base64url(raw digest)`. The prefix is the
part before the first underscore of each answer. The last two rows use a
codec test domain only. Fixed inputs must yield all rows on either engine.

1. The example locks are hashes of `source`, `dependencies`, `runtime`,
   `loader`, `engine`, `handler` respectively, each followed by one LF.
   Real trials replace the first four with SHA-256 of the exact trusted,
   target-free lock documents for handler sources, dependencies and their
   interpretation, engine runtime sources and loader sources respectively.
   Include all behavior-bearing assets. Retain the documents and verify
   against the independent build inputs. Replace the two file locks with
   measured target bytes. Select `engine` explicitly. For promotion change
   only the authored delay to 60000 before computing identities.
2. Use the explicit `revisionScheme` as domain for the exact first-row
   projection of the descriptor: `contract, descriptorVersion, engine,
   inputs, kind:"portableRevision", schemaVersion:1`. No target, payload
   bytes, installation, settings values, signing or path. Changing engine,
   source, loader, runtime, dependency lock or delay changes revision; changing
   signing alone does not. `wrv1_` is syntax, not permission to guess a
   scheme. This is a draft new domain under ADR 0008, not an alternative
   interpretation of either existing scheme.
3. Substitute the resulting revision and exact workflow definition in the
   plan row. The run row binds app and request name only. Bind the retained
   decision separately as specified in [start](interfaces.md). Every step's
   continuation and the timer ID use the indicated domain over the same
   activation shape, with the exact zero-based ordinal and step ID. Use
   each activity's continuation, step coordinates and **activity** ID in
   its invocation. Attempts use that invocation, run and positive generation
   (first is 1; never recycle a claim). No epoch in these IDs. Each attempt
   also needs a distinct private fence, including epoch and generation.
   Verify all links again on reopen. Swapped domains, sibling step IDs,
   stale generations and a changed revision under an old request must fail.
   Never treat matching IDs in isolated test roots as shared authority.

### Identity trial anchors

Run every `identity-01` trial on each instrumented engine. Use
`probes["identity-01"]` in [schedules](schedules.json). Row numbers are
one-based; step and array indexes are zero-based. Both engines use the
same synthetic **rust** descriptor for vector calculations, independent
of the actual engine selected for store trials. Never execute the
synthetic payloads. Require the engine's own identity computations and
compare against independently constructed canonical bytes, digest and
typed ID at every row. An inequality alone is insufficient.

* `fixed-vectors`: require all 13 exact rows above. Use `steady-file`,
  workflow and name `check`, delay 2000, and generation 1 for each
  activity. Include the two codec rows.
* `engine`, `source`, `loader`, `dependencies`, `runtime`, `delay`: start
  each from that fixed anchor. Change only the declared engine to `blood`,
  the named `inputs` digest to SHA-256 of its exact `lockUtf8` (one LF),
  or `check.steps[1].delayMs` to 60000, respectively. Recompute the whole
  chain, substituting the new definition as well as revision for `delay`.
  Rows 1, 2 and 4–11 must each change in both digest and ID. The run
  (row 3) and codec rows 12–13 stay byte-identical.
* `signing`: model only a target signature appended to synthetic engine
  bytes. Replace `engine` + LF by `engine` + LF + `signature` + LF and
  recompute `payloads.engine` length and SHA-256. Require that lock to
  change and **all 13** identity rows to stay identical. Do not add a
  signing field to the descriptor.
* The real changed-revision request belongs to the existing both-build
  [root-01/other-revision](interfaces.md#root-01-and-consent-01) cell.
  A matching run ID does not permit opening that root under a new plan.

### Retained-link probes

Each of the last three trials requires **both** a vector check and an
actual corrupt-store refusal. For the vector check apply `links[trial]`
to the indicated canonical preimage only: overlay `replace`, hash with
the specified domain and NUL, encode with the indicated prefix. Require
exact independently computed bytes, digest and ID, with digest **and**
ID different from the correct row. Repeat using the **real** plan, run,
invocation and activation anchors in `linkProbe.source`:

| Trial | Only retained field changed in a copy | Replacement calculation |
| --- | --- | --- |
| `swapped-domain` | `timer.timerId` | Row 8, `wait/1` unchanged. Use row 7's continuation domain instead of the timer domain. Digest equals the wait continuation digest; retain `wft_`. |
| `sibling-step` | `cursor.continuationId` | Row 9, keep the verify ordinal 2 but use `stepId:"capture"` under the continuation domain with `wfc_`. |
| `stale-generation` | `attempts[0].attemptId` | Row 6, capture invocation, generation 2 under the attempt domain with `wla_`. The stored generation stays 1. |

For each source use the [ordinary fresh fixture](timer-replay-01.md#inputs-and-notation)
and real pinned payloads. Run `@waiting` with the eligibility clock at S,
then set it to D. Require [single-worker completion](interfaces.md#successful-wire-trials)
with F=J=D, both attempts at epoch 2, head 8 and verified `[A(P),T,V]`.
Drain, confirm IDLE 2 and close. `check-source` and `check-copy` require
healthy read-only export and exact confirmed output on cold reopen.

`copy-store` takes an isolated, complete copy with no shared writable
files. After the healthy check, `replace-link` changes the **stored**
field alone, preserving valid encoding. Leave events, generation,
coordinates, other links, evidence, outputs and all other facts intact.
Verify the injected change independently. Editing an exported snapshot
or submitting a malformed ID cannot satisfy the trial.

On the copy require **both** failed read-only export identifying that
broken link privately, with **no snapshot**, and exact confirmed `output`
refusal: exit 6, empty stdout, `INTEGRITY` + LF on stderr. Compare bytes,
membership and journals before and after each read. No repair, mutation,
app launch or partial output. Recheck the clean source against its
original bytes, snapshot and output. An unrelated open or setup failure
does not count.
