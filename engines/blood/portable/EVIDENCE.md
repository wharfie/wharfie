# Blood private evidence tools

Build [reader](reader) and [verifier](verifier) separately for the
[Linux driver](../../../conformance/v1/driver/ENGINE.md#entry-points).
Use one package at `probe/` per workspace, with its own `package.blood`
and entry `reader.main` or `verifier.main`. Include `codec`, `roles`,
`stage`, `guard` and the `blood.m1.3` execution `ledger` at `lib/`.
Follow the [execution build](../transitions/README.md#build-boundary):
add `transitions/reader-stage` to `stage` and `transitions/reader` to
`lib/` only in these private workspaces. Keep the Python checks out of
the executables. Release trials use an external reader and omit the verifier.

Both processes take **no arguments**. Set `WHARFIE_PORTABLE_DESCRIPTOR`,
`WHARFIE_PORTABLE_DESCRIPTOR_SHA256` and `WHARFIE_DATA_ROOT` for the
selected trial. `stage.offline()` verifies the descriptor pin and both
staged payloads. Each store connection uses `ledger.open(root, app, false)`
with SQLite `query_only` and the ledger's ordinary hot-journal recovery.
Neither process acquires authority, launches a handler or settles work.

* **Reader:** supply null stdin. A missing root or an empty private root
  yields the null-store document. A published binding is already a store,
  even before admission. `ledger.snapshot_json` checks the whole store and
  serializes the retained [Observation 1](../../../conformance/v1/observations.md#committed)
  in one transaction. Success writes just that document (≤16 MiB), empty
  stderr, exit 0. Invalid input or failed verification gives empty stdout,
  `INTEGRITY` plus LF on stderr and exit 6.
* **Verifier:** send one [verification-only v1](../../../conformance/v1/observations.md#verification-only-v1)
  header with uint32be length, the original framed transcript and EOF.
  The header and reply each have a 65,536-byte body limit. The verifier
  checks app and revision against the stage and resolves the exact run,
  invocation, attempt and generation via `ledger.anchor`. Both verdicts
  require a start and a single completed frame, each at most 1 MiB.
  `guard.verify` checks the submitted bytes and exit observations against
  that retained start, including the fence. Only its `foreign-attempt`
  error produces `REJECTED`. Both `VERIFIED` and `REJECTED` return one
  framed reply, empty stderr and exit 0. The digests cover `/proc/self/exe`
  and the submitted transcript including both lengths. A failed probe
  (including an absent anchor) exits 2 with both streams empty.

## Private Linux checks

On a GitHub Linux x64 runner, use absolute paths from the same instrumented
build and the driver's Go witness:

```sh
python3 -I -B engines/blood/portable/verifier/checks.py \
  --program "$ENGINE" --reader "$READER" --verifier "$VERIFIER" \
  --handler "$RUNNER_TEMP/handler" \
  --runtime-lock "$RUNTIME_LOCK" --loader-lock "$LOADER_LOCK"
```

[These controls](verifier/checks.py) capture through the driver's first
worker, check the verifier digest with a different `argv[0]`, and exercise
bad pins, framing, closed records, target selection and a damaged copy.
They change a fence and rehash malformed transcripts to check that later
damage still fails the probe. The [driver's three-store comparison](../../../conformance/v1/driver/schedules.py)
uses the unmodified capture for the matching, abandoned and different-fence
targets. Keep all snapshots, requests, replies, journals and copies private.
