# Measure M1 subjects before collection

Use [subjects.py](subjects.py) in the trusted coordinator after preparing
the [inventory](README.md#prepare-the-m1-inventory) and all builds. Keep
the verified checkout, build files, plan and returned measurements immutable
throughout the attempt. Discard the attempt on any error, including
`compare.Rejected`. Measure and bind before launching any producer.

```python
import batch
import plan
import receipts
import subjects

index, _ = plan.prepare(mode)
expected = subjects.measure(index, builds, toolchains, handlers, go)
bound = batch.bind(mode, directory, scope, expected.handlers, expected.stages)

# After successful, bounded capture and independent provenance checks:
key = (engine, build_kind)
other = "blood" if engine == "rust" else "rust"
opposite = expected.engine[other, build_kind]["ordinary-2000.json"]["payloads"]["engine"]
groups = receipts.engine(raw, info, bound, *key, expected.engine[key],
                         pins=expected.pins, contender_payload=opposite)
selected = receipts.controls(judge_raw, judge_info, bound, expected.peers, pins=expected.pins)
```

Call `receipts.engine` for each of the four builds and `receipts.controls`
once. Follow the [report checks](RECEIPTS.md) through `bound.check`.

## Inputs

* `index` must match a fresh `plan.prepare(mode)` for `pr` or `promotion`.
  This rechecks the case bundle containing [descriptor.json](../descriptor.json).
* `builds` and `toolchains` are dictionaries keyed by every pair of
  `rust` or `blood` and `test` or `release`. Supply the lowercase SHA-256
  of each trusted toolchain record. Two modes of one engine may share it.
* Each build is a namespace with `engine`, `schema` (`rust-portable-1` or
  `blood.m1.3` respectively), boolean `release`, `go`, and absolute `Path`
  values for `program`, `reader`, `handler`, `runtime_lock` and `loader_lock`.
  Supply `probe` and `verifier` paths for test builds and `None` for both on
  release. Start with the ordinary 2000 ms configuration in both modes.
  If present, the boolean `promotion` must match the inventory mode.
  The runtime and loader files contain the exact target-free lock documents.
* `handlers` maps each of the 26 staged variant names to an absolute `Path`
  for the precompiled executable. Use the same `ordinary` path on all four
  builds. `go` is the common witness toolchain version, e.g. `go1.26.1`.
  Supply nonempty regular files up to 256 MiB; the ordinary executable must
  also fit with one NUL appended. The gate owns parent directories, compiler
  choices, build flags, artifact provenance, suite digest and report headers.

## What is measured

`handlers` holds the compiled digests. `stages` binds every inventory file
to four build records. `engine` maps each build key to its complete set of
expected identify objects by filename. The descriptor pins the engine and
handler bytes. The [portable revision](../README.md#identity-01) binds the
engine choice, source locks and authored delay. Identify records also pin
the reader and any probe and verifier outside the descriptor. The four
engine artifacts and 26 handlers must be distinct. Digest roles are disjoint,
including auxiliary programs, source locks, toolchains and synthetic peers.
The paired build retains one reader per engine. Its byte count and digest
must match in both build modes when restoring the sealed measurements.

`pins` supplies the [additional measurements](RECEIPTS.md#additional-measurements)
for both adapters. The ordinary source digest covers the exact
[witness.go](../driver/witness.go) bytes. Each other variant hashes canonical
`{variant,witness}` with the witness byte length and digest. Promotion reuses
the ordinary executable with an authored 60000 ms delay. The substitution
probes use the digest of the ordinary executable followed by one NUL.

`peers` contains the 22 identify objects in standalone judge order. Each
script derives from the exact [peer.py](../driver/peer.py) template with
the selected fault and writer constants. Its four entry points and runtime
lock share the patched script; the loader pins the original. The judge runs
`accept-all`, `reject-all` and `attempt-id-only` on the separate peer's own
stores. Each keeps that peer's descriptor and other programs, and replaces
only the `verifier`. Both restart legs and both wrong-answer writers retain
their positions. Only `disposition-drift` uses `protocol-failed`. The judge
always uses 2000 ms.

The [synthetic tests](test_subjects.py) bind temporary files and validate
complete engine and judge reports in both modes. They need Python 3.10+
and the checkout, with no compiler or engine process:

```sh
python3 -I -B -S conformance/v1/qualification/test_subjects.py -v
```
