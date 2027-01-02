# Compare qualification receipts

For the complete Linux proof, follow the [paired workflow](WORKFLOW.md),
[build measurements](BUILDS.md) and [driver report checks](RECEIPTS.md).
The commands below exercise the individual comparator.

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
[The M1 gate](https://github.com/wharfie/wharfie/issues/500) owns the trusted
inputs, provenance and two-engine proof. It must check every producer job
and artifact, even when no usable receipt arrives.

## Prepare the M1 inventory

From a clean checkout use **new** destinations. The hosted
[synthetic checks](test_plan.py) run the same preparation and call
`compare.py` on each partition. They cannot qualify an engine.

```sh
python3 -I -B -S conformance/v1/qualification/plan.py pr /tmp/m1-pr
python3 -I -B -S conformance/v1/qualification/plan.py promotion /tmp/m1-promotion
python3 -I -B -S conformance/v1/qualification/test_plan.py -v
```

[plan.py](plan.py) checks all 32 case files against
`fafa8ebb54b82c6684818b66de33d005d9ebd6c37cef503826dda741b0fca6bf`.
It expands [trials](../trials.json), [cuts](../schedules.json) and
[timer actions](../timer-replay-01.json) before any build reports arrive.
Each inventory uses sorted compact JSON keys and one final LF. `index.json`
records each filename, digest, variant, authored delay, counts and standalone
controls. Keep the index and inventories under trusted workflow ownership.

| Inputs | Partitions | Test / engine | Release / engine | Combined receipts |
| --- | ---: | ---: | ---: | ---: |
| PR | 26 | 183 | 129 | 624 |
| Promotion | 27 | 188 | 131 | 638 |

The ordinary 2000 ms partition has 158 test and 104 release trials.
Each wire handler and the timeout mapper have one of each. Promotion
adds five test and two release trials using the ordinary handler at 60000 ms.
`trial:` preserves the exact matrix name even for otherwise identical
actions. For example the instrumented trailing-document cell includes two
separate pin, inspect, unchanged and canonical checks. The missing and
changed STARTED cases retain both the completed and unreleased copies.

### Use in the trusted gate

1. Construct `scope = workflow(commit, suite, run, attempt)` in
   [batch.py](batch.py) with positive integer GitHub run and attempt IDs.
   Measure the complete suite independently. Map each of the 26 variant
   names to a distinct compiled handler digest in `handlers`. Both delays
   use the same `ordinary` handler. For each partition supply a stage with
   `file`, `stagedVariant`, `delayMs` and four [build records](#version-1).
   Keep each `(engine, buildKind)` artifact and toolchain fixed for all
   partitions. The staged handler and authored delay can vary. Keep the
   case bundle, complete suite, index, inventories, compiled handlers,
   engine images and toolchain digests separate. Reuse within one role
   (for example a compiler shared by two builds of Rust) is permitted
   subject to the build rules below.
   Compute the primary revisions from independently checked descriptor
   inputs including the variant source lock and authored delay. A probe's
   changed descriptor, store or payload stays inside that trial.
2. Before collecting results call `batch = bind(mode, directory, scope,
   handlers, stages)` with a `Path` for the directory. It rederives the
   exact file set and bytes and freezes the two comparator inputs per
   partition. Keep the returned object in the trusted process. Each
   `(inventory_bytes, candidate_bytes)` is in `batch.subjects[filename]`.
3. Check origin, completeness, seed, header, completion, primary subject,
   raw schedules and probe evidence on the producer artifacts. Reject any
   failed or unrecognized row. Supply the standalone judge's 22 `pass`
   rows, all 19 `caught` rows and two `exercise` rows with `timing` to
   `batch.check(control_scope, control_rows, partitions)`. Derive
   `control_scope` from independently verified producer provenance.
   `partitions` is a sequence of `(inventory_filename, results_path)`
   pairs. Preserve duplicates. The return value counts engine receipts
   only. A `Rejected` exception or any input error blocks the entire run.

The controls cover nine valid orderings, thirteen required rejection keys
with seventeen variants and two additional driver diagnostics (`wrong-cut`
and `short-capture`). The dispatch controls also retime the two positive
legs independently. Keep the controls separate from the two engine streams.

The synthetic receipts use an independent action list for every trial and
build. The test reads the locked cuts and timer sequences directly and
spells out the other actions, including the separate direct-handler leg.
It assigns each trial to its handler and authored delay before reading
the index, then checks the full partition membership and each filename,
variant and delay. Swapping variant or delay labels while retaining the
original inventories must fail. The test also supplies its own mutant
variants. Each admission peer must report transaction `[1]`: fresh
root, two mapper barriers, the single P/Q race with its appointed winner,
three head-1 checkpoints (admission and both sides of the read), then
`inspect-ready`. The separate timer peer reports ordinals 1–8;
the combined peer reports `[1,2,3,4,5,5,5,6]`. These fixed histories apply
only to the judge controls. Real writers can also group fire and claim.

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
  toolchain digests. The comparator rejects reuse across suite, handler,
  inventory, artifact and toolchain roles even when all receipts agree.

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
