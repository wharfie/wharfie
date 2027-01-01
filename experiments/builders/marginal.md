# Remote Rust checks for Marginal reviewers

**Pilot: the author enables one project once, then asks Marginal for
reviews as usual.** Agents and Git stay local. Marginal sends selected Rust
inputs to one named Linux worker and checks the final patch even if the
reviewer forgets. The only additions to a working `mi`/OpenCode/Git laptop
are a native `wharfie-builder` and system OpenSSH. No local Cargo, Docker,
Node, Python, project scripts or persistent builder daemon.

Start with the [pairing guide](candidate.md#use-with-marginal).
Use the locked `count-words` starter for protocol 1 or the
[registered Marginal project](registered-check.md) for protocol 2.
This is the design and acceptance contract, including rollout gates.
The `mi` dispatcher ships separately; `e14282b8` predates this route.

## What an agent does

Give eligible reviewers **one command**, `mi builder-check`, via the shell
they already use for Git. The brief supplies the installed absolute path.
No host, directory, flags, credentials or job ID. Example after registration:

```text
agent A  edits dispatcher/src/plan.rs → mi builder-check
         Linux mi (dev) · dispatcher/src/plan.rs:42:9 E0599 …
agent B  edits a different checkout   → mi builder-check → passed
agent C  requests a check             → waiting → running
agent A  fixes the error              → mi builder-check → passed → commits
```

Wait at most five seconds per call, less if the slot deadline is near.
On `waiting` or `running`, repeat the command to join the existing job.
The driver keeps working when the helper stops waiting. A newer
edit makes the old result stale; wait for settlement before checking the
new bytes. Show unsupported inputs, excluded changes (e.g. tests), refusal
and unresolved work distinctly. No local compilation or alternate host on
failure. A pass covers only the selected Linux binary in the dev profile.

**The slot driver owns the job.** In `dispatcher/src/worker.rs` serve a
private per-slot Unix socket outside the OpenCode process group. Pass its
location only to that reviewer at launch. Keep SSH work off the loop that
drains OpenCode events and checks cancellation. Give the helper a narrow
entry point before `main.rs`'s `MI_REVIEWER` rejection; keep nested dispatch
disabled. Bind the channel to the claimed run, slot, reviewed head, actual
detached checkout, grant and deadline. Never trust caller cwd or session
metadata for authority. Close the channel when the reviewer exits.

This avoids a Git hook that can be bypassed, a new MCP server per reviewer
and config files in the checkout. A future MCP tool can wrap the same
operation once per-session routing and cancellation are proven.

## What enables a check

1. **Operator:** dedicate a [service](host/README.md), ledger and restricted
   SSH identity to one trusted project and controller. Prepare reviewed,
   locked public dependencies separately with a synthetic entry point.
   Qualify the pinned image and optional read-only dependency seed. Even
   `check` can execute dependency code: use fresh unprivileged, networkless
   containers with read-only source, private bounded scratch and targets,
   no keys, host sockets or shared writes.
2. **Author:** verify the host fingerprint independently, import and probe
   without source. Pairing alone grants no uploads. Owner-only setup outside
   Git previews the original repo, destination, recipe, exact eligible paths,
   exclusions, retention, limits and rate. Explicitly authorize a clean
   baseline check and future edits at those paths. Activate only after a
   certified baseline pass. Bind the expiring grant to the original Git
   common directory and root, both Cargo digests, input policy, client and
   complete registration, not just a host alias or ten-minute plan.
3. **Marginal:** resolve the grant at enrollment, including all parallel
   slots, and revalidate before each launch. A retry of the same review key
   cannot acquire a new grant. Without opt-in keep today's brief, environment
   and offline builder behavior. Only enabled patch reviews get a `plan.rs`
   exception for this helper. Keep other external services, delegation,
   publishing and local Cargo fallback forbidden. Show lost eligibility to
   the author. Keep grading and blind comparisons free of builder feedback.
   Grant creation, changes and removal belong to the owner, never to
   reviewer commands, project files or the review MCP tools.

**Trust limit:** today's `runtime.rs` passes the same user's HOME and XDG
paths to OpenCode. A private socket, a separate HOME and mode 0700 prevent
accidents, not access by a same-user shell. Limit the pilot to cooperative
reviewers and projects trusted by the operator. Before allowing untrusted
work, demonstrate OS confinement or distinct user identities: reviewers and
descendants must not reach controller processes, keys, grants, spools, peer
checkouts or direct builder transport. A brief cannot enforce that boundary.

## Which bytes are checked

Marginal's `git.rs` initializes and fetches a separate repo per slot. The
author's `.git/info/exclude` does **not** follow it. Freeze the author's
exclusions at grant time; apply them and current ignores as restrictions
on the approved paths. Never widen the grant because an ignore file changed.
The [native selector](client/src/snapshot.rs) reads files, not the Git index.

- For interactive checks take current bytes of approved tracked files,
  including dirty edits and deletions. Reject new unapproved modules, changed
  Cargo inputs, missing required assets, build or toolchain overrides, links,
  special files, ambiguous paths and oversize input before upload. Keep
  ignored, untracked, hidden and credential files, review data, `.git` and
  outputs out of the snapshot. Approved files themselves must be shareable.
- Use a fresh private staging tree outside all checkouts, runtime roots and
  client state. Preserve relative paths and normalize regular modes from
  the executable bit. Run the pinned client with a clean environment and
  separate private HOME. Compare the [offline plan](client/README.md#check-an-edit)
  to the registration and **every** expected path, mode, size and hash.
  Fail closed on omissions or additions. Recheck the source before launch.
- After OpenCode exits, preserve normal patch capture and bundle verification
  even on failure. For a clean, verified descendant tip, independently export
  the selected Git blobs without hooks, filters, replacements or lazy fetch.
  Compare the same normalized file list, recipe and registration. A previous
  pass on dirty bytes is stale if the commit differs. A manifest hash also
  binds exclusions and modes; keep it for wire validation, not as a Git ID.
- For a proposed patch without matching live evidence, automatically check
  that export under the remaining slot budget. Reserve time and one launch
  for it. Join a matching active job; cancel and settle superseded work
  first. Skip on cancellation, timeout, reviewer failure or an unverified
  patch; show **unchecked** if no evidence is available. Do not hold patch
  capture for recovery. The host agent rechecks the combined commit as a
  separate job under its own grant. Three passes don't certify the combination.

## Three reviewers, two worker slots

Use one shared SQLite queue in Marginal's private `reviews.sqlite`, **not**
the separate Wharfie driver roots. All runs on this controller count against
the same service. Two drivers may send; the third waits locally without an
ID or upload. The [host ledger](worker.py) still decides admission. In
protocol 1 even a full host advertises `accepting`; rejection after upload
can look exactly like a lost reply.

1. **Queue.** Allow one pending or active check per reviewer. Coalesce
   duplicate calls. Bound FIFO waiters by the service's slot count and each
   review deadline; report busy on overflow. Atomically grant at most the
   configured number of permits, capped at host slots. Count uncertain and
   stopping jobs. Never hold a database transaction over SSH.
2. **Plan.** After acquiring a permit run `ssh plan check --host NAME --json`.
   In one transaction recheck eligibility, expiry and cancellation, reserve
   per-slot and per-run launch, byte and compute allowances and commit a
   single send intent. Charge `max_seconds × micros_per_second` even on
   uncertain or cancelled launches. This is an estimate, not a bill or a
   cloud spending limit. Always cap counts and time even at rate zero.
3. **Send once.** Record grant, run, slot, sequence, snapshot, recipe,
   destination, expiry, random host-unique submission ID, approval `digest`,
   `requestDigest` and `sourceDigest`. Only the transaction winner invokes
   `ssh check --host NAME --plan DIGEST --submission ID --json`. The client
   persists its job before sending and checks the pinned greeting on that
   connection. Bind the first validated remote attempt. An ID identifies
   one launch, not an edit forever. A fresh attempt on identical bytes
   requires confirmed prior settlement, a new ID and fresh budget. Allow
   one retry for a transient worker failure, never for a compiler error,
   user cancellation or an unresolved send.
4. **Verify.** Parse bounded [JSON lines](client/README.md#machine-contract-schemaversion-1)
   separately from stderr. Require one final result matching the process exit,
   submission, placement, hashes and attempt. Require `complete`, one release
   and the matching live `certified` receipt. Exit 0 needs success, Cargo 0
   and a non-fresh binary; 2 needs mapped compiler errors and Cargo 101.
   Exit 1 is failure, 3 unresolved. An inspect/cancel exit 0 only means a
   known row. Report recovered evidence separately; require the same full
   receipt and terminal invariants on inspection. Revalidate before credit:
   receipts expire a day after the admission deadline or on revocation.

Return at most 24 escaped diagnostics to the originating reviewer. Treat
messages as untrusted data. Recompare inputs for staleness, including on
inspection. Session-scoped cards read local state only. While parallel
reports are sealed show progress, not outcomes or error counts. After batch
collection show status, counts and coverage, never paths, logs or payloads.
Keep builder evidence separate from the review verdict and grade.

## When a reviewer disappears

| Event | Driver or owner action |
| --- | --- |
| Disable, cancel, timeout or reviewer failure | Serialize the stop against launch. Remove local waiters, fence outstanding sends and request `ssh cancel` by original ID. Killing the reviewer group or interrupting the client only stops local work. |
| Lost reply, `unknown` or ambiguous failure after intent | Inspect the original ID, even without `recorded`. If still unknown after a bounded wait, cancel that ID to fence delayed admission. Repeat lost cancellations. Never resubmit to discover what happened. |
| Cancel races upload or completion | A local intent may precede the client's job directory. Stop and reconcile the sender; retry control once the job exists. Respect an already settled winner. `stopping` holds capacity. |
| Driver crash, missing spool or unreachable host | Keep unresolved rows and permits. Offline owner status lists them across sessions. An explicit owner reconcile operation uses the original client, HOME, identity and ledger, without restarting the reviewer. Missing evidence needs [operator reconciliation](host/README.md#drain-rotate-and-recover). |

Release a permit exactly once on proven non-send or validated terminal
release. Neither elapsed time nor absence from `ssh list` proves a non-send.
An SSH `result` error with `recovery` is outstanding even before transfer
(including exit 1 from older clients). New v2 clients exit 3 here. A generic
error, missing `recorded` event or driver crash can straddle publication:
join the sender, compare `ssh list` to the dispatcher even on failed grants,
and recover by original ID. A listed recording still needs inspect or an
explicit cancel fence, even when dispatcher status says settled. Keep any
discrepancy visible to the owner and block retirement until reconciled.
Bound foreground recovery; keep unresolved work visible after review finish.
Preserve control through settlement and retention, clean private staging
when no sender needs it, and retain the existing dirty/ignored and bundle
checks before removing a reviewer checkout.

## Register Marginal itself

Extend [protocol 2](native-client-plan.md#2-deliver-a-matched-host-and-project)
on **both** ends. Its initial `src/main.rs` + `src/app.json` shape also
excludes Marginal. At `e14282b8` the check input is 13 files: `Cargo.toml`,
`Cargo.lock`, ten Rust files under `dispatcher/src/` including `main.rs`,
and `dispatcher/crew.example.json` for `plan.rs`'s `include_str!`. No
`src/app.json`. Never substitute the private crew configuration.

```sh
# Fixed worker recipe, not a command supplied by the agent.
cargo check --frozen --package marginal-intelligence --bin mi --profile dev \
  --target x86_64-unknown-linux-gnu --message-format=json --jobs 2
```

Bind the project and recipe through profile, greeting, request, admission,
Cargo evidence and receipt. Pin the actual Cargo profiles, public Wharfie
Git revision, resident dependency's `mcp` feature, bundled SQLite build,
toolchain, target, image and optional seed. Prepare a synthetic entry point
at the registered path. Replace fixture selectors and verify actual binary
features, output, seed reuse and diagnostic paths in [worker evidence](worker.py).
Requalify changed inputs under a distinct service identity; never downgrade.
Add a validated full-host refusal that settles the ID against delayed sends.

Defer test compilation to a separate recipe with `tests/dispatcher.rs` and
`opencode/fixtures/dispatcher.js`. Running those tests needs `CARGO_BIN_EXE_mi`,
Git, real OpenCode with a synthetic provider, a disposable home and separate
execution isolation. Keep executable handoff separate: `runtime.rs` embeds
`CARGO_MANIFEST_DIR`, which would refer to the worker's `/source`.

## Proof before rollout

1. **Offline:** real Git and standalone OpenCode, synthetic provider and
   [fake peer](client/tests/peer.py). Prove helper permission and bounded wait,
   no nested dispatch, zero uploads without a grant or on policy drift,
   exclusion canaries, deletion, changed lock, wrong pin, missed helper call,
   stale pass, sealed reports, intact patch capture and clean checkout removal.
2. **Installed:** standalone `count-words` repo first, then `mi`. Three
   reviewers on two slots: overlap two checks and queue one. Deliver E0599
   only to its reviewer, check the fix and combined commit. Race external
   capacity, revoke, cancel and expiry; lose replies, kill each process and
   restart both ends. Require no false pass, replay, premature release or
   retained source after verified settlement.
3. **Usefulness:** adapt the [paired trials](latency/README.md#exact-targets)
   to a separate host. Replay two checkouts, cold and read-only seeded,
   initial bad/fix pair then at least five warm pairs. Include queue, SSH and
   feedback. Warm p90 diagnostic ≤5 s, completion ≤10 s, mean laptop CPU
   ≥80% below limited local (two jobs), observed compute ≤$0.05/useful edit
   including idle, failed and cancelled work. Report cold times, queue delay,
   bytes, memory and other costs separately. As a pilot target, require
   matching evidence without author intervention on at least 9 of the first
   10 eligible real patches, counting unresolved jobs as misses. Consider
   more hosts only for measured queue delays; warm leases only if both modes
    miss latency or compute cost. Missing trial data isn't a miss.

## Local loopback trial

For developers with the matching Marginal checkout, installed OpenCode,
Git, Python 3 and an unprivileged `/usr/sbin/sshd` supporting inetd mode:

```sh
# From Wharfie's root. Use absolute paths to both compiled binaries.
proof=experiments/builders/marginal_proof.py
plugin="$MARGINAL/opencode/fixtures/dispatcher.js"
python3 -B "$proof" "$BUILDER" --mi "$MI" --plugin "$plugin"
python3 -B "$proof" "$BUILDER" --mi "$MI" --plugin "$plugin" --registered
```

Omit both `--mi` and `--plugin` for the native-only subset. This creates
disposable SSH keys, binds only to IPv4 loopback and uses a fresh local
ledger and an isolated OpenCode home. The native binary uses real OpenSSH
and checks actual supervisor admissions, control replies and receipts.
The compiler result and OpenCode provider are **synthetic**. The full trial
includes a slow two-slot worker, a third reviewer, interactive diagnostics,
an edit changed at commit, a missed helper call, bundle checks and transport
loss during cancellation. The [candidate workflow](../../.github/workflows/builder-client.yml)
exercises real Cargo in Linux containers on both fixture layouts. Neither
test measures independent-host latency or cost.

## Installed two-slot acceptance

The isolated bridge trial runs both protocols. For the interrupted
`count-words` check it requires a `stopping` reply with capacity held,
then inspects the same ID after release. In both runs it checks the native
settlement markers against the worker ledger, an empty `ssh list` and
removal of staged source before discarding the paired HOME.

The candidate workflow also runs [registered_proof.py](registered_proof.py)
against the installed Linux binary and verified kit. It registers a distinct
cold service on the image that passed both offline qualifications. After
the first daemon heartbeat it probes the service, then cuts SSH before
acknowledgement and before delivery of a claimed inspection reply. It
observes both Cargo checks with live rustc children and distinct write
locks before pausing either container. It freezes the same Cargo processes,
matches the mounted edits to linked Git worktrees (including shared
exclusions) and compares the actual
target, home, scratch and Cargo directories. It observes occupancy
on every ledger transition and counts sends before reservation deduplication,
including a same-ID check retry with intact blobs and no known attempt.
A third attempt must be durably busy while the first is uncertain, stopping
and removed but not cleaned. It loses a cancellation reply, repeats the
original fence and checks a late cancel against a certified winner.
Restart must reconcile lost remove and create
replies before reuse. Revocation, a pre-transfer fence, source removal and
the retention hold are checked on the original IDs. This is a destructive
hosted fixture with test-only gates; never use its timings for latency.

## Dispatcher timing handoff

For private CI, [registered native trials](latency/native.md) describes
the installed candidate entry point, paired workloads, sidecars and offline
join. The driver supplies the two edit clocks, reviewer delivery, CPU and
queue evidence. Keep Git selection, enrollment, permits, send intents,
helper joins, final verification and sealed feedback in Marginal. Propagate
`WHARFIE_BUILDER_TIMING=1` only for an opted-in measurement. No changes to
the JSON event parser, check receipt or SSH profile are needed.
