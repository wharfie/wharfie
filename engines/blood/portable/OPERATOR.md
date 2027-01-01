# Blood portable operator · M1 draft

[#496](https://github.com/wharfie/wharfie/issues/496) consumes the locked
[operator interface](../../../conformance/v1/interfaces.md#operator) and
[command arrays](../../../conformance/v1/timer-replay-01.json) on Linux
glibc x64. This is a private integration target. Qualification and release
evidence remain separate.

## Dispatch and admission

Build the files in [operator](operator) in namespace `portable` alongside
the worker and the selected control implementation. Use the
[execution profile](../transitions/lib/profile.blood) of `ledger`
(`blood.m1.3`), [roles](../roles/README.md), `stage` and `guard` with
their FFI dependencies. The external driver, reader and tests stay outside
the operator binary.

1. [Bootstrap](operator/main.blood) the trusted guard first. Only a literal
   leading `wharfie` selects the operator. Otherwise the verified CLI takes
   over the process, including raw argv and stdio.
2. [Parse](operator/commands.blood) operator tokens before stage or root
   lookup. For `output`, a single bare confirmation must occupy its own
   slot before any separator. Reject an absent, repeated or misplaced token
   with `CONSENT`; with that token in place, reject other syntax errors
   with `USAGE`. Unknown reserved verbs also give `USAGE`. Names use
   `stage.valid_id`; epochs must round-trip as positive decimal safe integers.
3. Load the pinned stage. Only `start` and the two worker forms open the
   command control via `control()`. `serve(mut c, root, app, replace)` owns
   worker settings, acquisition, the single flushed acknowledgement and the
   service loop. `replace` is `None` or the explicit predecessor epoch.
4. [Start](operator/admission.blood) checks the selected workflow before
   application execution. The current ledger needs an activity first and
   retains at most one timer per run. Starting a plan outside those limits
   gives `UNSUPPORTED`; inspection still accepts a valid declaration.
   Preflight the root read-only, pass the entire suffix at index 7 to one
   mapper even on replay, then prepare the request and recheck the binding
   under the directory flock.
5. On fresh publication only, `root-before-publication` and `root-published`
   bracket `ledger.publish`. Pass `hit` the prepared run ID, `0` and `""`
   for null epoch and attempt. Leave the publication scope before admission.
   `ledger.begin_admission` compares the receipt and captured authority.
   For a new decision, `admission-before-commit` and `admission-committed`
   bracket `ledger.commit` with the actual positive admission epoch and a
   null attempt. The ledger owns ambiguous commit readback. A failed
   exchange before commit closes the pending transaction. No command
   retries a mutation or writes a start receipt before commit.

`inspect` and confirmed `output` use query-only ledger connections and
the [verified document renderers](../transitions/lib/documents.blood).
Build the entire result before writing one line. Pre-ack refusals expose
only the public error class. A failed stdout write loses the reply.

[Drain](operator/drain.blood) submits one request against the observed
ACTIVE session and exact epoch. Only the worker releases. Between verified
observations `sleep_ms` runs without a transaction. Success requires IDLE
at the requested epoch; a superseding epoch gives `STALE_EPOCH`. The
current `ledger.observe` exposes only the current owner. If the worker
released and a new owner acquired between observations, the drainer also
returns `STALE_EPOCH`. Distinguishing that race from direct takeover
requires a verified ledger read of the prior session's release record.

## Hosted private checks

Run [tests/operator.py](tests/operator.py) from the checkout root on a
GitHub Linux x64 runner with the [driver inputs](../../../conformance/v1/driver/ENGINE.md)
for the same commit. Use absolute paths, the ordinary Go witness, and
the matching source locks for each build. Python isolated mode keeps the
script name from shadowing the standard library's `operator` module.

```sh
python3 -I -B engines/blood/portable/tests/operator.py \
  --program "$ENGINE" --reader "$READER" --verifier "$VERIFIER" \
  --handler "$RUNNER_TEMP/handler" \
  --runtime-lock "$RUNTIME_LOCK" --loader-lock "$LOADER_LOCK"

python3 -I -B engines/blood/portable/tests/operator.py --release \
  --program "$RELEASE_ENGINE" --reader "$RELEASE_READER" \
  --handler "$RUNNER_TEMP/handler" \
  --runtime-lock "$RELEASE_RUNTIME_LOCK" --loader-lock "$RELEASE_LOADER_LOCK"
```

Both runs exercise raw CLI and mapper boundaries, refusal ordering, pinned
declarations, absent and READY reads, conflicts, settings precedence, replay
during drain and after input deletion, and refusal on a damaged settlement
copy. Two trials hold the real activity at entry. One reads the store at the
drainer's first stdout write. The other replaces the worker while the
drainer is still alive.
The instrumented run also kills submitters at all four boundaries and
checks a second admission under an active worker. `trial.build` measures
the verifier in this mode; these checks do not exercise its transport.

These private checks use the driver's staging, process observer and
history checks. Two separate integration gaps affect the locked matrix:
[publication.py](../../../conformance/v1/driver/publication.py) recognizes
`blood.m1.1`, and [boundaries.replace](../../../conformance/v1/driver/boundaries.py)
sets replacement descriptors to `0500` while the
[stage reader](../stage/lib/files.blood) requires `0400`.
