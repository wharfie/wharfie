# Compare qualification receipts

From the checkout root, with Python 3.10+ on Linux or macOS:

```sh
python3 -I -B -S conformance/v1/qualification/test_compare.py -v
python3 -I -B -S conformance/v1/qualification/compare.py inventory.json candidate.json results.jsonl
```

The first command runs the [synthetic CLI controls](test_compare.py) used by
[Actions](../../../.github/workflows/qualification-controls.yml). They exercise
the comparator only. The second command requires three separately supplied
regular files. Exit 0 prints `matched N results`. A rejection exits 1 with
only `qualification: REASON` on stderr. Incorrect argument count exits 2.

## Trust boundary

1. Select the reviewed **inventory** before collecting any results. Never
   discover requirements from an engine, available builds or downloaded files.
2. Supply a **candidate** from trusted checkout and build steps. Pin the
   exact commit, independently verified suite, inventory and common external
   handler, target platform and a fresh run ID including the attempt. Pin
   each engine build's revision, final bytes and toolchain separately.
   For #500, `suiteSha256` must bind the reviewed rules and the exact bytes
   of the driver, witness and every faulty peer. Compute and verify this
   digest independently of `handlerSha256` and `inventorySha256`.
3. Collect **results** from the independent driver. Preserve every receipt,
   including repeats and failures, in any order. Each verdict must come from
   checking that trial against the independent oracle. Agreement between
   engines and process exit codes cannot establish a verdict.

This compares metadata and verdicts. It cannot authenticate a producer,
detect fabricated observations with copied labels, or verify build bytes.
[The M1 gate](https://github.com/wharfie/wharfie/issues/500) owns the real
inventory, trusted inputs, provenance and two-engine proof. It must also
check every producer job and artifact, even when no usable receipt arrives.
Case IDs and assertions come from the contract and driver; this directory
defines no suite answers, release or merge policy.

## Version 1

Objects are closed: all listed keys are required, including nullable ones.
Each top-level object has integer `schemaVersion: 1` and the indicated
`kind`. Use UTF-8 JSON with unique keys, no BOM, no negative, fractional,
exponent or nonfinite numbers. Tokens match `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`.
SHA-256 fields are 64 lowercase hex digits. Identifiers are case-sensitive.

**Inventory** (`wharfie.qualification.inventory`, up to 1 MiB): `cases` is
a nonempty array. This synthetic entry requires one positive trial and one
named mutant **per engine**:

```json
{
  "buildKind": "test",
  "profile": "demo",
  "caseId": "pair",
  "seed": 0,
  "schedule": ["x", "y"],
  "mutants": { "bad-a": "demo.a" }
}
```

The first five fields form a unique trial. `buildKind` is `test` or
`release`; profile and case ID are opaque tokens. Use `null` for an
inapplicable seed or schedule. Otherwise supply a seed from 0 to 2⁵³ − 1
and an ordered sequence of 1–32 concrete barrier tokens respectively.
Receipt order is immaterial; barrier order is part of the key. `mutants`
maps faulty-peer tokens to exact assertion tokens; `{}` means no controls
for this trial. At most 2,048 trials including mutants before expanding
across engines.

**Candidate** (`wharfie.qualification.candidate`, up to 16 KiB):

- Shared fields: `candidateSha` (40 lowercase hex digits), `suiteSha256`,
  `inventorySha256` (hash of the exact inventory file including whitespace),
  `handlerSha256`, `platform` and `runId` (both tokens).
- `builds`: one object per `engine` (`rust`, `blood`) × required `buildKind`,
  with those two fields plus `revisionId` (canonical `wrv1_` with 32 bytes
  in unpadded base64url), `artifactSha256` and `toolchainSha256` (digest of
  the pinned toolchain record). Artifacts must be distinct from each other
  and the handler. Only builds of the same engine may share revisions or
  toolchain digests.

**Results** (`wharfie.qualification.result`): one flat object per line,
up to 8 KiB including any line ending. Include the six shared fields, the
five fields of the selected build, `profile`, `caseId`, `seed`, `schedule`,
and exactly these outcome fields:

- Positive: `mutantId: null`, `status: "passed"`, `failedAssertion: null`.
- Control: `mutantId` names the required faulty peer in that trial's
  `mutants`, `status: "assertion-failed"` and `failedAssertion` equals
  its expected assertion. A control is scoped to the build under test;
  it never counts as the positive execution of that build.

`skipped`, `unsupported`, `timeout` and `failed` always reject, even with
the expected assertion. Missing, duplicate, extra and mixed-scope records
fail the whole comparison. Do not include logs, raw observations or paths.
