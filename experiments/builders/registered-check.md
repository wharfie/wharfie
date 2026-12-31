# Registered Marginal check: protocol 2

First registered layout for the [Marginal pilot](marginal.md). It is a
single trusted operator's locked `marginal-intelligence` binary. The
operator supplies an approved pair of Cargo files, never a remote command
or an arbitrary pattern. Keep protocol 1 unchanged.

## Wire contract

- Portable host JSON is the v1 shape with `schemaVersion: 2`, `builds: false`
  and **one additional top-level** `project` object. Host config.json is the
  usual service subset plus that same `project`. Never put it in `profile`.
- Exact project shape (lowercase SHA-256 over original bytes):
  `{"package":"marginal-intelligence","bin":"mi","manifest":"<Cargo.toml hash>","lock":"<Cargo.lock hash>"}`.
  This tuple and the immutable versioned recipe identify the registration.
  No missing, null, duplicate or extra fields. No builds or downgrade.
- Greeting as v1 except `protocol: 2`, top-level `project`, `recipe` set to
  `marginal-intelligence/mi-check-v2`, `recipes` containing just that string.
  Before source, compare the entire greeting with the pinned profile.
- Plan/request as v1 with top-level `project`, that recipe and
  `policy: "operator-dispatch/registered-source-v2"`. Packet, recording
  receipt, control requests, diagnostic and hashing rules unchanged.
- Check receipt as v1 with `kind: "wharfie.builder.check.v2"` and one
  additional `project` object. All other receipt rules remain (including
  `reused_dependency` for a seeded check). Client JSON event envelopes
  and CLI remain schemaVersion 1 for both protocols.
- A full accepting service atomically records a terminal `busy` row for a
  valid new submission (normal fields, `deadline: 0`, fresh attempt,
  `releases: 1`, `outcome: null`; empty diagnostics on inspect or cancel,
  never a check receipt). Persist no packet. Same-ID replay, cancel and
  inspection see the same row, never a new admission. Native check exits 1.
  Otherwise retain the v1 uncertainty, recovery and cancellation rules.
- New submissions use the native ten-minute expiry. The worker permits up
  to 15 seconds of positive clock skew and rejects longer requests before
  reservation, including when full. A host lease may close admissions earlier.

## Fixed recipe

Use the [Cargo command](marginal.md#register-marginal-itself) with default
root features (no root `resident` or `mcp` flag). `mcp` is enabled on the
resident dependency in the approved manifest. Require the two Cargo files,
`dispatcher/src/main.rs`, and `dispatcher/crew.example.json` (the only
asset). Allow additional nonignored Rust modules under `dispatcher/src/`
with the same safe component, suffix, depth and size limits as v1 `src/`.
Do not include `tests/`, `local/`, other assets or `src/app.json`. Reject
unsafe paths, overrides, missing inputs and Cargo digest drift. The worker
validates independently. Prepare locked public dependencies from only the
approved Cargo metadata and a synthetic `dispatcher/src/main.rs`, never an
author's checkout. Select and certify the actual `mi` binary, default
features, output and diagnostics; never use a cached app artifact as proof.
