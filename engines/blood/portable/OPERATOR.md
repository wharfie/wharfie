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
their FFI dependencies. For both operator builds, overlay
[operator-ledger/drain.blood](operator-ledger/drain.blood) into the
execution `ledger` package after `transitions/lib`. It uses private
transaction and ownership helpers. Keep it out of the `portable` namespace,
the admission-only ledger and the independent reader and verifier.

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
   null attempt. Use the `Decision` returned by `commit` for the reply.
   [Ambiguous commit readback](../transitions/AMBIGUITY.md) can see a
   worker advance the cursor while the original call remains its creator. A failed
   exchange before commit closes the pending transaction. No command
   retries a mutation or writes a start receipt before commit.

`inspect` and confirmed `output` use query-only ledger connections and
the [verified document renderers](../transitions/lib/documents.blood).
Build the entire result before writing one line. Pre-ack refusals expose
only the public error class. A failed stdout write loses the reply.

## Drain and reacquisition

[Drain](operator/drain.blood) submits one request against the observed
ACTIVE worker at epoch E. Only that worker can release its session. Each
`ledger.drain_released` poll opens a read transaction with `begin_read`,
verifies the store and acquisition chain with `verify_all`, then reads the
WORKER row for E and the original private session in the same snapshot.

- A durable `drain_id` and `release_id` on that row prove release. Return
  the receipt for E even if another worker already acquired from IDLE.
- With only `drain_id`, wait while that same session is DRAINING. End the
  read transaction before sleeping so the worker or a replacement can write.
- Direct takeover leaves the old session without a release. Return
  `STALE_EPOCH` (exit 4). A successor's release cannot satisfy the request.

The session and both IDs stay private. Store verification errors propagate
before the drainer classifies the outcome.

## Hosted private checks

Run [tests/operator.py](tests/operator.py) from the checkout root on a
GitHub Linux x64 runner with the [driver inputs](../../../conformance/v1/driver/ENGINE.md)
for the same commit. Use absolute paths, the ordinary Go witness, and
the matching source locks for each build. Python isolated mode keeps the
script name from shadowing the standard library's `operator` module.

```sh
python3 -I -B engines/blood/portable/tests/operator.py \
  --program "$ENGINE" --reader "$READER" --verifier "$VERIFIER" --probe "$PROBE" \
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

Two more trials use the 60-second timer to keep the same WAITING head. The
driver pauses the worker at a sleep, observes DRAINING, then pauses the
drainer between reads. In one order the worker resumes, releases and exits
before ordinary acquisition. In the other a takeover occurs while the old
worker stays paused. Both resume the drainer with an ACTIVE successor at
E+1. The checks compare the original session and durable IDs, require
success for E or `STALE_EPOCH` respectively, and verify the successor can
still drain. These pauses use the Linux process observer in both builds.

The instrumented run also kills submitters at all four boundaries and
checks a second admission under an active worker. `trial.build` measures
the verifier in this mode; these checks do not exercise its transport.
