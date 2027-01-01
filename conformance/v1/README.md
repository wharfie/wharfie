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

`suiteVersion` versions this bundle. Version the descriptor, operator, process,
Activity Protocol, test observation and [verification-only](observations.md#verification-only-v1)
formats independently. Pin the Git commit **and** first-proof suite SHA-256.
The exact membership is the
registry's `suiteFiles` (including the registry itself) plus every tracked
file recursively in `vectors/`. No other inputs: `guest/`, `qualification/`
and later driver/tooling bytes are independently versioned. In ascending
unsigned UTF-8 path-byte order relative to `conformance/v1/`, concatenate
`relative/path`, NUL, decimal byte length without leading zeros, NUL, then
exact blob bytes. No leading `./`, trailing separator or newline conversion.
Hash that stream; report lowercase hex. The [Actions check](../../.github/workflows/portable-contract.yml)
uses the verified whole-commit source snapshot. Keep old vectors; breaking
changes require a new version. Review answers independently before engines.
Never regenerate expected values from an engine, SDK or the Node host.

Expand the [trial matrix](trials.json) before running a candidate.

* For **each** declared engine, target and seed, take every `required`
  case, adding `promotion` before promotion. Each `both` trial produces
  two cells: `instrumented` and uninstrumented `release`. Each
  `instrumented` trial produces just that cell. An absent column adds
  nothing; a missing case, empty list or repeated trial is invalid. Every
  cell runs the full schedule, including all mutations named by its recipe.
  The real-time timer cases thus run on both builds. Controlled time,
  capture, private verifier calls and internal fault injection are
  instrumented only. Release evidence uses external observers, independently
  staged probe handlers and the read-only exporter.
* `controls` enumerates the independent judge's required peer trials per
  seed, once for the suite. Require all valid histories and each exact
  [mutant failure](observations.md#cuts-and-judge-controls). Reject missing,
  extra, duplicated, stale, skipped, unsupported or timed-out cells. Never
  collapse trials to a case count. Bind results to commit, suite, driver,
  witness and build digests, engine, target, build mode, profile, case,
  trial, seed, toolchain, revision and minimized redacted schedule.
* [Cut sequences](schedules.json) use the `cuts[case][trial]` array in
  order, expanding each `@name` in place from `sequences` recursively.
  Unknown or cyclic references fail. Arm the named cut **before** the
  triggering action. `probes` pins the three ordered-list descriptor
  mutations, [usage and mapper inputs](interfaces.md#usage-01) and
  [successful wire trials](interfaces.md#successful-wire-trials).
  Other trials follow the [timer manifest](timer-replay-01.json) or
  the single-probe recipes under the corresponding case heading.
  Compare the three channels against this fixture before comparing engines.
  No engine supplies another's transitions or reference answers.

`counts` is a cross-check per engine, target and seed. PRs require 20
cases: **124 release + 176 instrumented = 300** cells per engine (600
across both). With promotion require 21 cases: **126 + 181 = 307** per
engine (614 across both). Separately require **19** control cells per
seed: seven valid orderings and twelve named mutant assertions. Every
subprobe of a cell must pass, including both reset-dispatch inputs and
both legs of each successful wire trial. Repeated setup is not a cell.

`local.v1` inherits M1; its [blocking case pairs](decisions.md) are mandatory.
Other profiles have independent blockers and confer no implicit capabilities.
No `blockedBy` profile is claimable. M1 rejects any other profile or capability
before mutation. Passing this slice alone qualifies neither local v1, any SDK
or release, nor migration or failover. The driver and witness are
[#491](https://github.com/wharfie/wharfie/issues/491); the two-engine gate is
[#500](https://github.com/wharfie/wharfie/issues/500).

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

Feed [order.raw](vectors/order.raw) and [escapes.raw](vectors/escapes.raw)
as written. Their canonical answers are lines 12 and 13 of
[canonical.raw](vectors/canonical.raw): `2` before `10`, U+10000 before
U+E000, shortest control escapes, escaped backslash and literal U+2028.
Split only on byte `0a`. Feed **every** [reject file](vectors/reject)
as bytes; each must fail decoding, not merely the surrounding schema.
`utf8.raw` is hex `22 c3 28 22 0a`, `bom.raw` starts `ef bb bf`, and
`1e-400` cannot silently become zero. For the public probe replace
capture's selector with `{"kind":"literal","value":null}` and substitute
the raw bytes verbatim for `null` (also try the BOM at document start).
Expect `DESCRIPTOR` for each negative and `NOT_FOUND` for each positive
as in descriptor-01. No parse and re-encode, replacement character or
secret-bearing parser diagnostic.

M1 includes the following generated depth probes. For `authored-n` put
`0` inside n nested arrays as the literal above. At 63 and 64 accept;
at 65 refuse `DESCRIPTOR`. For `document-n` send the same n nested
arrays around `0` directly through the framed body decoder, **before**
role/schema checks and without the authored bound. Accept depths 127
and 128, reject 129. No expanded fixture in Git.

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
