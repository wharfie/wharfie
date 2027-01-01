# Discrepancy register · local.v1 candidate 2

Baseline: `2830ea99`, [accepted decisions](../../../docs/architecture/decisions/README.md),
and [M1 draft `db6fcf5b`](README.md#m1-handoff). **Keep** carries the named
invariant; **isolate** puts a different interface or limit behind the new profile; **extend**
requires explicit portable-profile approval before enabling it. Existing
versions never acquire these extensions. A `P` denotes a proposal, not
accepted authority. The last column names the assertion for the bad peer
and the fact to change. Cases use the proposed additional recipes in
[profile](profile.md), [operator](operator.md), [interruption](interruption.md)
and [limits](limits.md).

## Assertions and inventory

**No local trial inventory is sealed.** The 27 pairs are proposed case
families. The [#494 driver](https://github.com/wharfie/wharfie/issues/494)
must expand all variants and cuts into explicit trial keys, pin the complete
inventory and faulty peers, and obtain contract, Rust and Blood owner
sign-off. Counts of fixture rows, files or passing checks cannot fill that
gate or `inventorySha256`. Slash pairs here are case references, not
[receipt tokens](../qualification/README.md#version-1). The inherited
[partition rules](README.md#qualification-partitions) apply to M1. Its
22 judge cells are separate from these proposed pairs.

For each local `/reject` the exact **judge assertion** is the first code
in the last column of its row. First accept the corresponding good peer.
Then isolate the indicated fault and require that assertion as the first
failure. The **fixture reason** is the lower-level check inside a recipe;
the **operator diagnostic** describes the product's own response. Neither
can substitute for the judge assertion. Map by case, never by global
string replacement. For example:

* `identity-lock-02/reject` → `lock-link`, including `path-order`,
  `closure`, `lock-path`, `lock-bytes` and `scheme` in the fixture.
* `codec-02/reject` → `strict-value` for canonical drift or accepting a
  second top-level value with a matching pin. An old pin masks this fault.
* `successor-02/reject` → `successor-atomic` for `fire-prefix`,
  `activity-locator`, `activation`, `pre-release` or `fire-time`.
* `cancel-02/reject` → `intent-order` for a second decision or missing
  intent, even if a receipt comparison detects it. A malformed foreground
  receipt in `operator-02/reject` instead maps to `receipt-shape`.
* `relay-02/reject` → `relay-once` for `relay` or late `intent`;
  `cancel-proof-02/reject` → `cancel-evidence` for `cancel-link`,
  `delivery`, `abandoned-request` or `insufficient`. A wrong disclosed
  reason goes to `disclosure-02/reject` → `confirmed-read`.
* `wire-02/reject` → `stdout-envelope` for ordinary-mode `type`,
  `effect-leak` or `invalid-settlement`. The `effect-bytes` check verifies
  the fault was actually delivered; a broken probe cannot prove a refusal.
  `group-02/reject` → `stopped-group` for late cleanup or accepting
  missing exit evidence.
* Inherited M1 controls keep their [own first failures](../trials.json),
  including `projection`, `authority-session` and `original-dispatch`.
  `mixed-admission` must fail at `admission-winner` **before** `projection`.
  A local changed winner maps to `admission-02/reject` → `decision-scope`.
  A local stale publication maps to `recovery-02/reject` → `current-fence`.
  A session-only submission tests the writer; `session-drift` instead
  mutates the exported digest. An activated release arm or an extra hit
  field maps to `observe-02/reject` → `independent-facts`.

| Blocker | Baseline → candidate and compatibility | /accept | /reject · named assertion and mutant |
| --- | --- | --- | --- |
| `identity-lock-02` | 0008 target-free vs 0051 executable; extend with explicit portable scheme. Isolate 0030 Node package fields from staged identities. | Match fixed policy, UTF-8 ordered locks and ID links; re-sign changes artifact only, engine change rotates revision. | `lock-link`: sort paths as UTF-16 keys, drop asset, change policy, use foreign plan, legacy scheme, prefix alias, unverified artifact or old revision after changing engine. |
| `codec-02` | 0008/0010; keep strict bytes even for native callers that would round, reorder or overwrite a key. | Round-trip every accepted spelling and selector at each binding, including both row 12 inputs and the extra literal. | `strict-value`: change canonical bytes, reject an equivalent decimal, accept `1e20` or `1e21`, any malformed raw token, a second document, hidden field, self or forward selector. |
| `root-02` | 0033/0051; isolate legacy Cargo upgrades from new exclusive root publication. | Race Rust/Blood; reopen each initialization cut under the winning identity only. | `root-binding`: write during absence read, reuse a partial or foreign root, migrate on read or create a second DB. |
| `admission-02` | 0011/0036; keep immutable request and private attribution despite native replay spellings. | Verify both winners against their own mappers and replies. Race same and changed submissions with response loss; retry under a higher epoch. | `decision-scope`: retain the losing choice throughout, change input, caller, plan or admitting token on replay, or authorize a second dispatch. |
| `operator-02` | 0028 vs native names and result-only output; isolate schema 2, keep durable in-progress receipts. | Verify each command, including READY generation 1 ABANDONED on post-claim overflow, head vs original uncertainty sequence, live projections and null attempts. | `receipt-shape`: give bare LIMIT after admission, count a replay, log or release, collapse a combined commit, move the uncertainty anchor, invent an attempt or collapse BLOCKED and UNCERTAIN. |
| `disclosure-02` | 0023/0031 vs native unconfirmed output; keep exact consent, isolate local output and log kinds. | Refuse five consent variants on absent and present roots before lookup. Freeze an attempt page across append; verify unfinished and terminal snapshots including the durable cancellation reason. | `confirmed-read`: disclose the component error instead of the request reason, resolve on bad consent, change page scope, print a partial or unescaped document or reveal data on inspect. |
| `schedule-work-02` | 0019; keep one cursor, direct work remains distinct. | Foreground and queued direct and linear successes, null and structured failure, all selectors. | `cursor-work`: advance on failure, dispatch a wait or admit an impossible first request. |
| `signals-02` | 0019; keep Node/Rust order, rejected delivery in history, no inbox. | Passed `a` at wait `b` is unexpected; future `c` early while running, late while blocked. Replay each after progress. | `delivery-once`: reverse that precedence, return absence or unsupported instead of conflict on changed target, consume unknown ID, buffer rejection or advance twice. |
| `logs-02` | 0022; keep fenced auxiliary append; a native write has no ACK. | Lose append reply; read back an earlier commit after death, takeover, abandonment or terminal, unchanged run head. | `log-commit`: accept fresh L after first loss even before A, settle after sink rejection, acknowledge staging alone or a changed duplicate, or derive an outcome from logs. |
| `wire-02` | 0010/0022 vs Rust transcript counting; isolate ordinary stdout budgets. Keep the 0004/0019 settlement distinction. | Fragment and coalesce on pipe and file; full stdout plus host frames fits. Distinguish verified failure from a forbidden request followed by completed or failed. | `stdout-envelope`: count start, omit terminal, allow wrong attempt, gap, trailing byte, extra terminal, unknown effect or well-formed effect-request, wait for its suffix to reject, reply to it or fabricate a settlement. |
| `cancel-02` | 0013/0019; keep intent separate from delivery and continuation. Extend cancelled output only as proposed below. | Cancel ready, claimed, waiting and started work; reverse races. Replay REQUESTED after abandonment and FENCED on blocked work before considering fresh IDs, which conflict. | `intent-order`: append a second decision, rebase stale cancel, replace the decision with signal rejection, drop verified nonfinal local output, deliver before commit, settle on request alone or create further work. |
| `deadline-02` | 0010 plus P0043; extend timed workflows only, no manual deadline. | Start once; accept before expiry with later commit, deadline terminal exactly at expiry or unstarted release on unsafe sum. | `deadline-clock`: reset on replay, release app on overflow, early deadline, cancel wins tie or kill creates outcome. |
| `crossed-02` | 0010 vs 250 ms/5 s hosts; isolate 5 s grace, reject P0043 expiry logs under wire v1. | Pre-expiry host cancel, cleanup log across expiry, then cancelled inside grace. | `first-interrupt`: accept crossed completion/failure, expiry log, effect, duplicate terminal or grace extension. |
| `cancel-proof-02` | 0010 permits protocol failure; keep 0013/0019 stricter settlement even on replay. | Exact prior request, matching host frame and valid cancelled terminal, including a different component error in a fresh capture. | `cancel-evidence`: settle protocol-failed after host cancel, change the host reason even under a fresh hash, require component echo, omit a binding or substitute altered evidence. |
| `relay-02` | 0013/0019 vs native post-death requests; extend relay of prior authority only. | W before loss, or R and matching G before loss with W after; test C on both sides of death and takeover. | `relay-once`: count C as W, accept late G, use A96 R97 C98 as authority, infer order from equal times, resend partial bytes or let guard commit. |
| `recovered-deadline-02` | 0019/0031 exclude; extend only local recovery and disclosure per timed subset of P0043. | Deadline ≤ observed ≤ original abandonment; reconcile to FAILED, disclose verified deadline error. | `observation-window`: accept missing, contradictory or post-abandonment observation using a later operator clock. |
| `group-02` | 0010/0051 vs P0044/P0050; isolate process bounds from thread defaults. | Confirm leader and helper exits at busy finish, interruption, invalid traffic and owner death. | `stopped-group`: reset cleanup on EOF, infer settlement from timeout, bad exit, missing EOF, unaccounted helper or one alive at leader exit despite later cleanup. |
| `init-02` | 0010 Node top-level evaluation vs P0049; isolate trusted preparation barrier for all portable roles. | Fail before claim with zero markers; release exactly once after STARTED. | `first-side-effect`: run an import, constructor or rehearsal before start, mutate in mapper or inherit credentials. |
| `limits-02` | 0019/0022/0031; isolate byte envelopes, preserve all independent ceilings. | Exercise triplets including numeric expansion in a fitting frame, masked depth and raw-only padding. | `exact-envelope`: accept 120,000 compressed numbers over the result limit, count characters or wrong wrapper, truncate, or reject an inclusive limit. |
| `successor-02` | 0019 vs native next-frame and 64 KiB signal checks; keep successful cursor on overflow. | All six predecessor/overflow combinations, reconciled activity, unselected data and fitting timer → READY/CLAIMED/STARTED cuts. | `successor-atomic`: lose the history-6 claim, misbind RECOVERY, hold or generation, release before start, substitute replay time or firedAt, lose predecessor, blame next cursor, create work on overflow or classify missing bytes/I/O as overflow. |
| `unsafe-02` | 0004/0013 vs optional retry/retirement; keep unresolved writer blocked. | Kill before and after a witnessed write; zero and one writes, both uncertain on restart. Foreground contender returns READY and releases authority. | `writer-hold`: retry, infer result from write count, leak session or let a second writer through. |
| `reconcile-02` | 0013/0019; keep append-only resolution distinct from M1 verification. | Reconcile stopped evidence against actual A and original U under fresh authority; replay after successor advances. | `anchored-proof`: settle after death or takeover from wire success alone, use latest head as U, accept live, partial, foreign or loose evidence, rewrite abandoned attempt or create another successor. |
| `quiesce-02` | 0033 vs P0047; isolate pause generation from worker epoch and release. | Drain active only, pause admissions while existing work finishes, recover to idle. | `quiescent`: claim during drain, admit while paused, use stale generation or dispatch unrelated work in recovery-only. |
| `atomic-02` | 0011/0019; keep one event/projection boundary including overflow. | Abort each compound write, then lose the reply after commit; old or full new prefix respectively. | `whole-prefix`: expose staged bytes, partial receipt, missing cursor or split successor. |
| `recovery-02` | 0033/0036; keep exact takeover and original admission, no clock replacement. | Fence the loser at unchanged WAITING 4; reverse the race. Delay reporter through live takeover on both builds. Reject each of six isolated comparisons at STARTED 3 then commit once. Interrupt recovery itself; read back actual epoch. | `current-fence`: infer takeover by age, publish under stale head/epoch/session/attempt/generation/fence, abandon twice or redeliver. |
| `storage-02` | 0011/0019; keep work as locator, no inferred repair on read. | Inject contention, full disk, sync error, hot journal and corrupt references; verify prefix or refuse. | `durable-readback`: blindly retry ambiguous write, trust queue alone, bypass a missing hold or report missing payload as empty. |
| `observe-02` | 0028/0031 vs test instrumentation; isolate factual reader and private barriers. | All three channels, admission provenance through replacement, stored dispositions and both measured dispatch orders on both builds. Release ignores a valid queued arm through cleanup. | `independent-facts`: accept drift in session, generation, disposition or admitting digest, reset dispatch with unchanged due, mixed history, skipped or misplaced cell, read, refuse or leak the arm, public fence or matching wrong peers. |

## Owner decisions still blocking implementation

The contract owner and **each** engine owner must decide these recommendations
against the combined M1 evidence. No baseline reader gains a new interpretation.

* **Identity:** approve the separate `wharfie:portable-revision:v1` scheme
  with explicit scheme binding throughout and existing wire spelling, never
  as a new preimage under 0008's domain. Review the four lock roles and
  their policy closure independently of either builder.
* **Operator:** approve schema 2's app-wide key scopes, event granularity,
  foreground exit 1 `IN_PROGRESS` on post-claim overflow, stale conflicts
  and no second cancellation decision even after abandonment. In particular,
  the retained Node ledger
  [direct](../../../src/ledger/execution/workflow-activities.js#L1529-L1536)
  and [reconciled](../../../src/ledger/execution/workflow-activities.js#L2115-L2124)
  branches suppress **both** continuation and the new workflow-output
  reference on cancelled nonfinal success. The invocation can be COMPLETED
  while the run is CANCELLED and the verified prefix stops **before** that
  step. Never backfill a value from evidence into that prefix. For new
  local.v1 only recommend retaining the successful value, CANCELLED with
  the durable reason, no successor, physical ABANDONED unchanged on
  resolution. Require explicit 0019/0031 disposition for this difference.
* **Interruption:** confirm the distinction between exact host reason and
  independently captured component error. Approve the already-authorized
  guard relay through complete write (no new intent authority), the first
  loss boundary, monotonic five-second bound and only the timed-workflow subset
  of P0043, including the original observation window and schema 2 disclosure.
  0019 and 0031 exclude recovered deadlines in their own scopes. Keep 0010
  precedence and no expiry logs, 0013 settlement and 0022 sink failure.
  Take only P0049's trusted pre-claim setup and post-STARTED app barrier.
* **Evidence:** require reviewed M1 driver/witness and two-engine comparison
  at one SHA. Confirm the local ordinary-mode budgets and settlement probes;
  the new M1 decision does not settle `wire-02` or grant `effects-01`.
  The [integrated draft](https://github.com/wharfie/wharfie/issues/484#issuecomment-8287815083)
  supplies discriminators for the [re-review findings](https://github.com/wharfie/wharfie/pull/515#issuecomment-8287510331).
  Require actual evidence for the failed suffix and bounded group exit,
  unchanged-head takeover and isolated epoch/session, equivalent canonical
  bytes, matched trailing document and ignored release arm. A changed head,
  pending completion alone or nested trailing token cannot substitute.
  Review #494's expanded local keys, assertion names and faulty peers and
  #508's mapping to legal receipt tokens, partitions and provenance. Until decisions
  and evidence are recorded, all 27 pairs stay blocked; no parent waiver,
  change to an accepted ADR, or product pass follows from fixture checks.
