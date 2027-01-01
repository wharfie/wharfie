# Portable v1 · Blood codec

[Issue #522](https://github.com/wharfie/wharfie/issues/522) implements the
[draft byte and identity rules](https://github.com/wharfie/wharfie/blob/9446d7a37c611bdd174e8efd54cb01d0179f1e0d/conformance/v1/README.md#codec-01).
The `lib` package (`codec`) has no services, FFI or third-party dependencies.
`probe` is a separate consumer, and `checks.py` is its hosted test driver.
Only `lib` belongs in an engine build.

## Using the library

Include `lib` as a Blood workspace member and add `Dep { name: "codec" }`
to the caller's package, as in [the probe](probe/package.blood). Example
for a standalone authored value, in a function that `fails { codec.Invalid }`:

```blood
let value = codec.decode(body)?
codec.check_authored(value)?
let bytes = codec.canonical(value)?
let result = codec.identity(domain, prefix, value)?
```

- `decode([u8]) -> Value` takes exactly one raw UTF-8 JSON document
  (1…1,048,576 bytes, ≤128 levels of nested containers). Bound the length **before**
  allocating or reading it. Supply bytes directly, including whitespace;
  a replacement decoder or map parser would lose evidence.
- [Value](lib/value.blood) owns the data. Match `.Null`, `.Boolean(bool)`,
  `.Number(f64)`, `.String(str)`, `.Array(Vec<Value>)` or
  `.Object(Vec<codec.Member>)`. Members have `key: str` and `value: Value`.
  Iterate every member when checking a closed schema. Construct projections
  with the same variants. Object order is not significant.
- `check_authored(Value)` checks **only depth** on each selected subtree
  of the decoded document. Start at the literal or mapped value, not the
  enclosing envelope. Scalars count 0; the first container counts 1 of 64.
- `canonical(Value) -> Vec<u8>` emits no trailing LF. It also checks
  caller-built values for duplicate keys, bad numbers and document depth.
  A short input such as `1e15` grows to 16 bytes. The encoder allows up to
  `4 * MAX_BYTES`; apply the appropriate frame or aggregate budget separately.
- `identity(domain: str, prefix: str, value: Value) -> Identity` canonicalizes
  the projection. Supply a nonempty domain and a nonempty bare prefix (no
  `_`), neither containing NUL. `sha256` is lowercase hex of the digest over
  domain UTF-8, one zero byte, then canonical bytes. `id` is the prefix, `_`
  and unpadded base64url of the raw digest. `sha256_hex([u8]) -> str` hashes
  exact bytes without identity framing, e.g. the original descriptor.

All refusals are `codec.Invalid {}` without input text. [#492](https://github.com/wharfie/wharfie/issues/492)
owns descriptor and schema checks, stage binding, the projections and trusted
choice of domain and prefix, link verification on admission and reopen,
authority and persistence. Never infer a scheme from an ID prefix.

## Focused hosted check

[Blood codec](../../../.github/workflows/blood-codec.yml) verifies three
sibling checkouts: candidate head, build-only tools from
`451c388e04fcbf5bc025a56bbfd1897f32cfd09a` and contract data from
`9446d7a37c611bdd174e8efd54cb01d0179f1e0d`. These are interim pins pending
integration of #486 and #484. The driver checks the 30-member suite digest
before using the fixed vectors.

On GitHub-hosted Ubuntu 24.04 x64 with Clang and LLD 18, from the parent
of those checkouts:

```sh
tools="$PWD/tools/experiments/blood-runtime/toolchain"
root="$RUNNER_TEMP/blood"
bash "$tools/install.sh" "$root"
mkdir "$root/codec"
git -C source archive HEAD:engines/blood/codec | tar -x -C "$root/codec"
(
  cd "$root/codec/probe"
  bash "$tools/build.sh" "$root" probe.main "$root/probe"
)
python3 -I source/engines/blood/codec/checks.py "$root/probe" contract/conformance/v1
```

The driver sends raw bytes on stdin. It compares canonical bytes, digest and
ID against every fixed row and both raw positives, and requires each raw
negative to fail **decoding** with empty output. Separate cases exercise
identity substitutions, embedded NUL in each label, decimal ties in both
directions, UTF-8, key order, generated depth and byte limits, and constructed
values at the 4 MiB encoder boundary. Only the small check log,
including the verified revisions and executable digest, stays in Actions.
This checks the library; it does not qualify a staged engine.
