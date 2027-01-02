# Engine handoff · Linux glibc x64

This is the test transport for [timer-replay-01](../timer-replay-01.md).
Both engines use the same driver and the **same file** for the native
witness. The [interfaces](../interfaces.md), [observations](../observations.md)
and [manifest](../timer-replay-01.json) define the answers, not this transport.

From the repository root on a GitHub Linux runner:

```sh
CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -buildvcs=false -o "$RUNNER_TEMP/handler" conformance/v1/driver/witness.go
python3 -B conformance/v1/driver/run.py engine \
  --engine rust --program "$ENGINE" --reader "$READER" --verifier "$VERIFIER" \
  --handler "$RUNNER_TEMP/handler" --schema "$SCHEMA" --probe "$PROBE" \
  --root-inputs "$ROOT_INPUTS" \
  --runtime-lock "$RUNTIME_LOCK" --loader-lock "$LOADER_LOCK"
```

For Blood substitute `blood` and that build's inputs. Supply absolute paths
to regular files. `SCHEMA` is the private store schema string. The two lock
documents are trusted target-free source locks for runtime and loader from
the build, not executable hashes. The driver locks the witness source and
its standard-library toolchain, measures the payloads, selects the engine
and creates fresh stages per trial. For the separate uninstrumented run use
`--release` and omit `--verifier` and `--probe`. `--promotion` adds a
separate delay-60000 plan and revision, keeping the ordinary 2 s trials.

`ROOT_INPUTS` is an absolute path to a private JSON file supplied by the
two-engine gate. `fixtures` maps `legacy-node`, `legacy-cargo`,
`other-schema` and `partial-marker` to **absolute paths to fixture
directories**. Supply fresh, nonempty synthetic stores for the declared
condition; each is copied before probing. `contender` describes the other
real engine in the same build mode: `engine`, `schema`, `program`,
`reader`, `loaderLock`, `runtimeLock` and instrumented-only `verifier`.
Use absolute file paths. The driver stages a separate program and the same
witness. The [joint first-use proof](CUTS.md) requires the subject asleep
on the driver's root-directory lock while the contender's original `flock`
is held at entry. Once the subject owns the lock, observe the contender
asleep on that lock before publication. Repeat with the other engine as
subject for the opposite winner. No FIFO assumption. Missing inputs leave explicit missing
cells and a failing exit; development without the counterpart cannot
produce a complete engine result.

Until the counterpart exists, an engine branch can check everything else
with [preflight.py](preflight.py). Pass the saved JSONL report, the judge's
exit status and the build mode:

```sh
status=0
python3 -B conformance/v1/driver/run.py engine "${inputs[@]}" >"$RUNNER_TEMP/rust-test.jsonl" || status=$?
python3 -B conformance/v1/driver/preflight.py "$RUNNER_TEMP/rust-test.jsonl" "$status" instrumented
```

It reads each line strictly. Every cell must have this build mode and the
run's own engine build. It succeeds only if all other required cells passed
and the judge then refused the run for exactly the six `root-01` trials that
need shared inputs. The judge still fails, and the result is not a
qualification.

## Entry points

* `program`: copied as `engine` alongside `descriptor.json` and `handler`.
  The driver sets `WHARFIE_PORTABLE_DESCRIPTOR`, `WHARFIE_DATA_ROOT`,
  `WHARFIE_PORTABLE_DESCRIPTOR_SHA256` and `WHARFIE_SETTING_WITNESS` per
  trial. The trusted SHA-256 (64 lowercase hex) is pinned over the exact
  intended descriptor bytes **before staging**. Check that pin, the selected
  engine and both measured payloads before use. Simultaneous handler and
  descriptor substitution with the original pin must return `INTEGRITY`;
  isolated descriptor rejections use matched pins. Invoke the absolute `handler` directly
  in each specified mode. Isolate it from the operator environment and all
  extra fds. The driver observes the process tree, so use real processes,
  an independent surviving guard, a private app group and a foreground
  worker. Flush the acquisition line before dispatch. Close inherited
  operator streams in the guard. The witness owns its journals and gates;
  engines must never read or write them.
  Commit an acquisition before writing any byte of its line. Only the
  worker may change the store. The guard can write its own evidence but
  never the database, its journal, the store's `binding` marker or a
  replacement, even on behalf of a live worker. Send the activity's start
  with `write` or `writev`; the judge refuses `sendfile`, `splice`, `tee`
  and `vmsplice` into that input, also before the activity's exec.
* `reader`: no arguments, null stdin, descriptor, pin and root environment
  variables as above. Exit 0, empty stderr, stdout one strict UTF-8
  [Observation 1](../observations.md#committed) document ≤16 MiB, EOF.
  Include the null-store snapshot on absence. Private `authority` adds
  `sessionDigest` (null at IDLE, hash of the exact private session bytes
  otherwise). `receipt.admissionSessionDigest` is the hash of the original
  admitting session, including after offline release, takeover and replay.
  Neither digest is public. Export `cursor.disposition` from the stored
  activation, including the distinction between FAILED and PROTOCOL_FAILED.
  One stable read, whole store, real values. `definition` is
  `contract.workflows.check`. Use public
  `invocationStatus` spellings for the invocation projection, e.g.
  `RUNNABLE` for READY. Return rows in creation order. Report the whole
  retained prefix on replay, including transaction ordinals.
* `verifier`: no arguments, same three environment variables. stdin and
  stdout are exactly [verification-only v1](../observations.md#verification-only-v1),
  including lengths and EOF. Use the actual verifier executable's SHA-256
  in the reply. The only accepted negative reply has `status:"REJECTED"`
  and `reason:"foreign-attempt"` (assertion `evidence-foreign`).
  The same bytes also target a separate completed run with identical IDs,
  input and generation but a different fence (`evidence-fence`). Resolve
  each start in its selected root. No expected verdict is supplied. The reader and
  verifier can be separate test builds, never release operator verbs.
* `--probe "$PROBE"` (additional instrumented-only probes): same environment
  as the reader. `mutate TRIAL` injects only the named corruption from
  `observation-01`, `consent-01` or `identity-01` into a private offline
  copy, exits 0 with empty streams. For identity use `swapped-domain`,
  `sibling-step` and `stale-generation` on separate completed copies.
  Reader refusal: 6, empty stdout and `INTEGRITY` plus LF on stderr.
  Unrepresentable extra rows may instead name the exact trial plus LF.
  `decode` tests the framed body decoder
  alone, one length-prefixed body on stdin, empty streams, exit 0 or 2.
  `canonical` takes one length-prefixed raw document, no trial argument,
  through the real decoder and encoder. Return exactly the
  [framed canonical bytes](../README.md#codec-01) on stdout, exit 0,
  or empty stdout and exit 2 on rejection. Use uint32be lengths, 1..1 MiB
  bodies, EOF and empty stderr. The two order files share one answer;
  the extra literal and complete trailing descriptor are separate inputs.
  A probe or verifier that takes stdin must read it through EOF before
  exiting, **including when it refuses**. Finish reading after a length,
  UTF-8, syntax or depth error, then exit 2. Leaving bytes behind fails
  `input-unconsumed`, and never reading the end fails `input-eof`.
  `identity-rows TRIAL` takes one length-framed synthetic descriptor and
  returns one framed array of 13 `{canonicalHex,sha256,id}` records in
  vector order (`check`, generation 1, both codec vectors). Both hex
  strings are lowercase. `canonicalHex` encodes just the canonical preimage;
  `sha256` hashes domain, NUL and preimage. The driver supplies the changed
  descriptor for engine/locks/delay/signing. For a retained-link trial
  independently apply the named overlay to its single indicated vector
  row, without propagation. The existing `identity` array of ID strings
  alone is insufficient. `stored-link TRIAL` takes no stdin data and
  returns one framed JSON string: the actual selected ID read directly
  from the offline copy's stored projection. Use it read-only, even on
  the corrupted copy. No expected ID is supplied. Both commands exit 0,
  empty stderr. No signing or stage paths enter the IDs.
  `stored-facts TRIAL` reads actual stored rows on each healthy and
  damaged copy, without validation or repair; return one framed array,
  exit 0, empty stderr. Follow the
  [per-field recipes](https://github.com/wharfie/wharfie/issues/491#issuecomment-8287478972).
  Missing fields are absent, duplicate physical members stay duplicated.
  The judge also queries the other applicable fact families and stored
  links on each copy. Keep them readable after unrelated mutations.
  For an unreleased start the continuation is still capture's, work
  contains the recovery row, and there is no exit, timer or terminal.
  Changing the first attempt ID must change both views of that ID.
  Preserve the exact start privately; never publish that array.

## Instrumented program only

If `WHARFIE_TEST_CONTROL_FD` is present it is the decimal fd of an inherited
full-duplex Unix stream socket, private to this command. Never pass it to
the app. No other lookup or discovery. All control documents: 4-byte
unsigned big-endian length, 1..65536 bytes strict UTF-8 JSON, no LF
delimiter. Read/write exactly; handle fragments. Use a 10 s monotonic
watchdog per exchange. Missing, extra, repeated or mismatched hits fail.

1. Before work read one `{version:1,clockUnixMs,cuts:[key,...]}`. A null
   clock means real time. A number freezes workflow observations and
   eligibility, **not** sleep, retry, watchdog or guard clocks. A clock
   may be supplied with zero cuts. No initial acknowledgement.
2. `key` is exactly `{case,boundary,occurrence,runId,attemptId,epoch}`.
   Occurrence is one-based per boundary in that command. The driver arms
   specific contexts in order. At a requested boundary write
   `{hit:key,nowUnixMs,bytes}` with **observed** coordinates and time.
   `bytes` is 0 except at capture. Flush, then block at the boundary.
   Emit only armed hits. No progress messages.
3. The driver either kills the process or replies `{clockUnixMs}`. Install
   this clock before the next poll. Continue normal cleanup, including
   on capture error. Close the channel at command exit or after the last
   release. An aborted exchange is not authority to publish anything.

The following are the only extensions to that closed exchange:

* `capture-ack`: add `sha256` (lowercase hex over B) to the
  `capture-before-cleanup` hit before the raw bytes. The driver inspects
  WAITING, validates B, then responds `{clockUnixMs:null,release:key}`
  (`release-capture`). On failure/EOF still clean up. `cleanup-ack` is
  the following `wait-committed` hit with `cleaned:key` added, repeating
  the **capture** key. Send it after removing the transient transcript
  and scratch. Only the 2 s instrumented `before` trial arms capture.
* On **all** instrumented `timer-replay-01` or `timer-replay-60` takeovers
  `poll-empty` and `fire-committed` hits add `pass` (one-based eligibility
  poll number since takeover), `timerId`, `head:4` (retained wait) and
  `decisions` (cumulative array, length `pass`). Append one tuple per
  actual scheduling decision: `[sampleUnixMs,D,D,null]` for a defer to
  original D, `[sampleUnixMs,D,null,5]` for fire at sequence 5. The last
  sample equals `nowUnixMs`. Keep the 65536-byte bound. For controlled
  time `pass` is 1 at D−1 then 2 at D, or 1 on either directly eligible
  trial. For real time arm only `fire-committed`; never freeze the clock.
* `prepared` may receive `{clockUnixMs:null,inject:"IO"}` instead of
  normal release. Fail preparation before claim. After either post-ack
  failure leave ACTIVE at the acquired epoch, unchanged READY.

Match the requested boundary generically, preserving the armed case.
`wait-committed` is also used by `timer-replay-60`, `identity-01`,
`pre-start-01`, `timer-consumed-01`, `stale-owner-01` and `settings-01`;
`started` is also used by `observation-01`. The 60 s promotion plan
uses its own case label for `poll-empty` and `fire-committed` as well.

| Case | Boundary | Observation at pause |
| --- | --- | --- |
| `timer-replay-01` | `capture-before-cleanup` | Capture attempt and worker epoch. Complete successful commit, leader exit 0, stdout end, stopped reporter and whole group reaped. Follow the hit immediately by `bytes` raw bytes from the engine's finished transcript (1..2097160), **before** ordinary removal. |
| `timer-replay-01` | `wait-committed` | Same attempt and epoch, after ordinary cleanup, durable WAITING, before selecting more work. In `before` this follows capture in the same command. |
| `timer-replay-01` | `poll-empty` | Null attempt, replacement epoch. First completed timer eligibility pass with a free slot at D−1, unchanged WAITING. Resume at D. |
| `timer-replay-01` | `fire-committed` | Null attempt (timer boundary), replacement epoch. First eligible pass has committed the fire; before releasing verify. `nowUnixMs` is the sampled eligibility time. Keep clock fixed through dispatch. |
| `admission-01` | `admission-before-commit`, `admission-committed` | Null attempt. Before durable decision / after durable decision before reply. Offline admission epoch is bound at acquisition (see below). |
| `root-01` | `root-before-publication`, `root-published` | Admission run, null attempt and epoch. Immediately before publishing a binding / immediately after publication before admission. |
| `timer-consumed-01`, `stale-owner-01` | `fire-before-commit`, `fire-committed` | Null attempt, acting worker epoch. Before the fenced decision, outside any lock that would exclude takeover / after commit before any release. |
| `stale-owner-01` | `takeover-observed` | Null attempt, **predecessor** epoch. Pause the contender after observation but before the writer lock, then recheck the predecessor under lock. |
| `stale-owner-01` | `takeover-acquired` | Null attempt, successor epoch 3 at D+1. After flushing its acquisition line but before the first pass, pause through E's stale exit at D and unchanged WAITING 4 reinspection. No additional hit fields. |
| `stale-owner-01` | `reporter-ready`, `stale-rejected` | Acting epoch and capture attempt. Before the writer lock after physical completion, the release additionally has `inject` equal to `stale-attempt`, `stale-generation`, `stale-fence`, `stale-head`, `stale-epoch` or `stale-session`. Change only that field in a one-shot commit submission: head 3→2, epoch 2→1, or distinct same-length opaque session bytes at epoch 2. Hit `stale-rejected` only after real fenced refusal. Resume the unmodified reporter. |
| `pre-start-01` | `prepared`, `claimed` | Before claim with trusted guard ready (null attempt) / after claim before STARTED (capture attempt). Acting worker epoch. |
| `lost-start-01` | `started`, `released`, `mid-header` | Capture attempt, acting epoch. After fenced commit before release / after release before delivery / after two header bytes. Serialize the delivery cut with the supervisor. |
| `guard-01` | `withhold-exit` | Capture attempt, acting epoch. Hit after delivery while held, once the worker has the guard's word that the whole start was delivered. Withhold the confirmation from settlement only. Keep supervising and recording the actual exit, even if the worker dies. Neither a live worker nor a fork of it may read anything that confirms the exit before it commits ABANDONED. The judge samples after that commit, so leave the seal and the exit receipt unread afterwards too. See the [accepted evidence](PUBLICATION.md). |

For the first offline admission only, the arm has `epoch:null` because no
authority has yet been assigned. Return a positive acquired epoch in the
hit; only a committed admission retains that epoch (IDLE). All worker arms use the exact
next epoch from the preceding snapshot. Identities are independently
derived; the arm is never a source of ledger IDs.

The lost **after-entry** cut uses no private engine control. The witness
syncs its marker then waits on `hold-entry`. The driver kills and reaps the
owner, kills the still-held app group separately and checks guard cleanup.
Release executables must have no control reader, test clock, capture,
export or verification-only surface. On the 2 s release `before` trial the
driver offers just the occurrence-1 capture key to the first worker with
epoch 2 and a null clock. Ignore the entire private FD, including its
environment variable. The driver requires no reads, peeks or waits,
the complete arm to remain unread and the reverse stream empty
through worker death. Repeat real-time public and physical cuts with the
release program and an external test reader. Run `delayed-reporter` on
both builds with the witness entry gate and ordinary public commands only.

The independent [private storage checks](private_facts.py) distinguish
the committed evidence required for output from an extra diagnostic copy.
They inspect quiet post-cleanup WAITING and blocked snapshots, including
the ordinary-mode effect probes before and after drain. A new storage
layout needs a reviewed read-only adapter for its actual private records
and temporary writes. An unknown layout fails closed. No control is added
to a release binary for this purpose.

At `released` and `mid-header` the witness stays alive without reading
even on EOF. Keep the guard alive across owner death. The driver measures
zero or two bytes before and after that death. The guard must have written
both header bytes before the worker starts to report `mid-header`; an
acknowledgement alone is not enough. The driver then explicitly kills the group
and checks the final channel contents. On both ordinary-mode effect
trials the writer emits both frames in one write, closes and exits 0.
Reject immediately, send nothing, and finish shutdown within the original
five seconds, preserving all bytes, EOF and the specified exit.
The engine's own integration tests must also keep a sender open after
the invalid request alone. Check that shutdown starts without a second
frame or EOF, within the same five-second cleanup limit. The two prescribed
pairs exit naturally and cannot by themselves prove this separate property.

[Contract revision handoff](https://github.com/wharfie/wharfie/issues/491#issuecomment-8284990589):
include `startDigest` and `settlement` in **every** exported attempt, null
before the respective facts exist. Retain the start at STARTED before
release. Preserve the committed evidence after reporter scratch cleanup.
Pause stale observations before the writer lock. Takeover compares the full
observed ACTIVE or DRAINING predecessor at the supplied epoch.
