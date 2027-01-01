# One short, two-slot Marginal pilot

`lease.py` is an **operator** tool, separate from the native reviewer client. It
manages one Ubuntu 24.04 x86-64 server in Helsinki, a primary IPv4, a firewall
allowing SSH from one public IPv4, and a temporary administrator public key.
It uses Python 3.10+, system OpenSSH, Git and the downloaded binaries. Only the
new host runs Docker and Cargo. No provider credentials go into the VM, guest
containers, reviewer arguments, CI or the lease file. Run from a trusted checkout
as the owner; do not use the same OS account for untrusted reviewers.

This is an explicitly started session, not automatic routing of arbitrary shell
commands. The [registered `mi` recipe](../registered-check.md) checks the
selected Linux dev binary. Use a private dispatcher store for this pilot.
Wharfie repository reviews on the Mac remain static, including resumed sessions.
The host should use GitHub Actions results for the exact commit and report
missing, incomplete or unsupported coverage as pending. Neither a working
`mi` grant nor installing the pilot dispatcher covers Wharfie's workspace,
TypeScript, Jest, Cargo tests or release builds.

The default is one seeded worker with timing off. For the independent-host
comparison, read [Paired lease](#paired-lease) **before** planning. The
choice is part of the reviewed allocation; an existing lease cannot switch.

## Preview and allocate

Use a dedicated personal or Wharfie-owned Hetzner project with a project-scoped
read/write token. Use a private `~/.config/wharfie-builder` (0700), a token
file `hetzner.token` (0600) in it, or pass `--token-stdin` **before** the
subcommand and pipe the token from a private credential source. No ambient
cloud profile or shell config is loaded. Keep the same credential until closed.
Prefer an empty project. Existing IDs are excluded from the plan and cannot be
adopted. Another live pilot, newcomers and paginated inventories are refused.

Download and [verify the Actions candidate](../candidate.md#get-the-matching-files).
Use a kit with `registered.admitUntil: true` in `builder-candidate.json`.
Install the matching native client and a trusted builder-capable Marginal
dispatcher outside either checkout. Set `DIST` to the unpacked artifact,
`SUMS` to the digest of `SHA256SUMS` from the Actions summary, `SOURCE` to
the Mac's stable public IPv4, `MI` and `BUILDER` to those installed binaries
and `REPO` to the clean Marginal root.

```sh
op=experiments/builders/hetzner/lease.py
python3 -I -B "$op" plan --size cpx42 --source "$SOURCE" --candidate "$DIST" \
    --sums "$SUMS" --marginal "$REPO" --mi "$MI" --builder "$BUILDER"
```

The preview reads inventories, availability and gross prices, checks the
candidate and [two approved Cargo files](../host/README.md#approve-marginal-metadata-protocol-2),
and generates a fresh local identity and two SSH keypairs. Check the project,
revision, paths, pins, rate and resource exclusions. `cx43` is a separate
explicit choice when available. There is no automatic size substitution.
The quote limit is 0.15 USD or EUR per hour including IPv4, not a spending
guarantee. The 27-hour estimate allows two hours of admissions plus receipt
retention and rounding. IP and server billing can round separately.

```sh
python3 -I -B "$op" up --approve "$DIGEST"
```

This allocates the resources and **keeps watching in the foreground**. Keep
this terminal and machine running. Use a second terminal for the following
steps. The preview expires in ten minutes. Intent is saved before each create.
After an interrupted allocation use `status` first; a lost response is matched
by a unique name, label and resource specification. Never retry with a fresh
plan to resolve an ambiguous create. A rejected allocation attempts cleanup.

## Verify, install and check

In Hetzner Console, open the new server's VNC console. The login banner shows
the base64 field of its Ed25519 **public** host key. Use that exact 68-character
value as `CONSOLE_KEY`. No first-contact SSH key is trusted. Installation
transfers only the verified host archive, reviewed `Cargo.toml` and `Cargo.lock`,
and installation metadata including the controller public key and installer.

```sh
python3 -I -B "$op" install --console-key "$CONSOLE_KEY"
```

`wharfie-install.service` runs once under systemd. Inspect its journal on the
host if necessary. It builds and qualifies cold and seeded checks with synthetic
source, then starts a restricted check-only SSH service. The service records
the absolute cutoff at registration and checks it under the admission lock.
A persistent `wharfie-drain.timer` also drains the ledger at that deadline
even if the controller goes offline. It leaves supervision, recovery and
receipts intact. After installation succeeds:

```sh
python3 -I -B "$op" pair
python3 -I -B "$op" preview
```

`pair` validates the exported registration, records `pairing` before import,
probes the host and shows the offline repository grant. If interrupted,
repeat `pair` on the same registration or use `down` to drain it.
Review the exact paths, hash pins, destination,
exclusions, budgets and expiry. Only with owner approval for that transfer:

```sh
python3 -I -B "$op" prove --grant "$GRANT_DIGEST"
```

This probes the pinned worker without source, enables a clean baseline and
rechecks the preview before checking the same clean commit through `mi`.
Reserve the fresh pairing for this proof until both checks finish.
Require an enabled baseline and a settled, non-stale pass on the expected
revision. The operator inspects the two new native IDs and matches each receipt
to the dispatcher's attempt. It requires distinct winners on the same snapshot
and records both receipts, the approved digest, results and elapsed times in
private `<name>/proof.json`. An interrupted proof must be reconciled, never blindly
repeated. For recovery, set `MI_HOME` to the private `<name>/dispatch` directory
under `~/.config/wharfie-builder` and use the installed `mi builder status` and
`mi builder reconcile ID` in the original repository.

### If the Mac changes networks

Independently verify the new public IPv4 of the same authorized client, then:

```sh
python3 -I -B "$op" move-source --source "$NEW_SOURCE"
```

This replaces the old `/32`, never adds a second address. It requires the
original resource IDs, labels and rule, with the firewall attached only to the
pilot server. The endpoint, server key and controller grant stay pinned.
Hetzner applies the rule asynchronously. If a response is lost, repeat the
same `move-source` to reconcile its recorded intent; a pending change cannot
be replaced by a new request. `down` still attempts to disable and drain.
If the rule never changed, confirm the pending action with the provider
and restore the exact intended `/32` before resuming cleanup. Confirm the
connection with the paired client.

If the baseline alone failed **before upload**, use the original submission ID
and paired HOME from the isolated preview. Inspect first; `unknown` does not
mean the worker never received it. Only when abandoning that original request:

```sh
HOME="$PAIRED" "$BUILDER" ssh inspect --submission "$ID" --json
HOME="$PAIRED" "$BUILDER" ssh cancel --submission "$ID" --json
```

Only a verified `cancelled` fence with `deadline: 0` and `releases: 1` proves
the host barred that ID before admission. With approval for the unchanged
inputs, `prove --grant "$GRANT_DIGEST" --after-fence "$ID"` permits one fresh
baseline with a new ID. It requires the original approval digest, a failed
grant, no unresolved submissions, and the same single fenced job in the
paired home and on the worker. A lost cancellation reply, `busy`,
an admitted cancellation or a previous completion cannot authorize that step.

## Paired lease

This opt-in mode is restricted to the synthetic registered project. Use
the same prerequisites and verified download, including `host/timing.py`
and the matching native client. Require a jointly qualified Marginal
dispatcher with `mi builder trial-pair`. Verify its exact kit checksum and
client hash before approving a lease. Use one stable opaque 64-lowercase-hex
controller hash `MACHINE` across both runs and an independently observed
[limited-local reference](../latency/native.md). Verify physical separation.
Without that reference the CPU comparison remains pending.

For this mode only, `REPO` and `SECOND` are two private standalone clones
of the **same** clean, two-commit fixture: an empty root followed by just
the five files in `experiments/builders/fixtures/marginal` at repository
root (tree `902f620d60dd62902ebb02c7c93438ebb8cd9fc5`). Do not point
either argument at the dispatcher development checkout. The plan and
each enrollment recheck the fixture. The two fixed placement names
`host-cold` and `host-seeded` live in separate, fresh client homes.

```sh
python3 -I -B "$op" plan --paired --size cpx42 --source "$SOURCE" --candidate "$DIST" \
    --sums "$SUMS" --marginal "$REPO" --seeded-repo "$SECOND" --mi "$MI" --builder "$BUILDER"
```

Review both placements, private timing, separate controller keys, installer
digests, revision and Cargo hashes, and the **one** server plus IPv4 quote.
Use the reviewed digest for `up`, keep the watcher running and use `install`
with the independently verified console key as above. The two-hour cutoff
starts at allocation. Bootstrap builds one seeded image and independently
qualifies its exact ID without a seed, using the same approved locked graph.
Bootstrap alone enables neither placement. No source approval is implied.

```sh
python3 -I -B "$op" pair --mode cold
python3 -I -B "$op" preview --mode cold
# Only after reviewing this transfer and grant:
python3 -I -B "$op" prove --mode cold --grant "$COLD_GRANT"
python3 -I -B "$op" handoff --mode cold --machine "$MACHINE"
```

`pair` saves the two actual qualification objects, checks the selected
ledger and cutoff, imports and pins the native profile, then starts that
supervisor and timer and probes without source. In paired mode `prove`
enrolls exactly **one** unmeasured baseline. The private trial driver
requires an otherwise empty job history. The 15-minute idle watch begins with the first pairing;
it continues **between modes**. A new mode gets no extra lease time.

### Dispatcher handoff and export

`handoff` prints private JSON for the trusted owner. It runs no workload.
Use `repo` as cwd, the absolute `mi`, `HOME`, `TMPDIR` and `MI_HOME` for Marginal,
and the exact `client`, `pairedHome` (native HOME) and `host` for its
already enabled grant. Propagate `WHARFIE_BUILDER_TIMING=1` to both native
plan and check, only for the measurement. Keep the owner shell's HOME
unchanged for `lease.py`. Never give reviewers the handoff or operator keys.

The handoff installs the two synthetic crew routes in the dedicated store.
After explicit authorization, use `mi builder trial-pair APPROVAL_DIGEST INDEX`
with the handoff's `approvalDigest`, for each index from 0 through 11 in order.
Each index launches two simultaneous checks. Save each successful JSON
acknowledgement as `completed/INDEX.json` and the corresponding
`MI_HOME/paired-INDEX/pair.json` as `pairs/INDEX.json` under `evidence`.
Use private directories, exclusive files and `umask 077`. Preserve the
first four edits separately from the 20 warm edits. Stop on any error;
never rerun an index. Reconcile by original ID. Join all processes before
`finish`. Each complete mode has 25 uploads including its baseline.

```sh
python3 -I -B "$op" finish --mode cold
python3 -I -B "$op" pair --mode seeded
python3 -I -B "$op" preview --mode seeded
# Review and authorize this second grant independently:
python3 -I -B "$op" prove --mode seeded --grant "$SEEDED_GRANT"
python3 -I -B "$op" handoff --mode seeded --machine "$MACHINE"
# Run the same edits through the separate dispatcher and join all senders.
python3 -I -B "$op" finish --mode seeded
python3 -I -B "$op" down
```

`finish` permanently closes that mode. It disables its grant, drains and
checks settlement, stops and disables its unit, and exports private observations
under `<name>/<mode>/evidence/`. `state` and `worker` in the handoff name
the **copies** for [offline binding](../latency/native.md#evidence-v1):

```sh
n=experiments/builders/latency/native.py
python3 -I -B "$n" bind "$COLD_TRIAL" --state "$COLD_STATE" --worker "$COLD_WORKER" --output "$PRIVATE/cold.bound"
python3 -I -B "$n" bind "$SEEDED_TRIAL" --state "$SEEDED_STATE" --worker "$SEEDED_WORKER" --output "$PRIVATE/seeded.bound"
python3 -I -B "$n" report "$PRIVATE/cold.bound" "$PRIVATE/seeded.bound"
```

For the generic commands above, build each trial from the saved `header`
and the validated dispatcher rows following the [clock contract](../latency/native.md#workload-and-clocks).
Prefer the matching private analyzer: use `cold/` and `seeded/` packet
directories containing the respective `evidence/` contents. Alongside
the header and timings, the operator saves `qualification.json`, `service.json`,
`enable.json`, `retired.json`, `list.json`, `drained.json`, `jobs.json` and
`ingress.json`. The last file counts hashes of `[submission, requestDigest]`
before deduplication. The forced command refuses uploads if its ledger was
replaced or its 128-entry journal cannot be appended. Verify one upload per
expected request and the seeded record's `afterLedgerDigest` against cold.
Exclude owner paths, keys, source, logs and the handoff from the packet.
Require clean retirement through deletion. A `revoked.json`, late or duplicate
upload, absent measurement or incomplete pair disqualifies a complete trial.
Keep failed work in the accounting; allocate the one observed bill,
including startup, idle and retention, once across both modes.

### Interrupted comparison

Use `status` to read both stages. Never replay `install` or a requested
proof. Resume `preparing`, `importing` or `pairing` with the same `pair --mode …`;
use `preview` for `ready`. Each mode has its own `profile.json`, `proof.json`,
`paired/` and `dispatch/` under `<name>/<mode>/`. Use that mode's homes and
the original binaries for `mi builder status`, `mi builder reconcile ID`
and the native inspect/cancel procedure above. A fenced baseline invalidates
the paired trial; `--after-fence` remains single-worker only. Resume `closing` with `finish` or use
`down` to abandon further work. A lost reply never licenses a fresh send.

On the VM, `/srv/wharfie/forge-{cold,seeded}` have separate ledgers,
private timing directories, forced keys, `wharfie-builder-<mode>.service`
and `wharfie-drain-<mode>.timer`. The second service requires confirmed
drain and shutdown of the first. Control remains available on the original
keys through retention. `down` and the watcher close all attempted modes,
including a partially installed one. For emergency invalidation, `revoke`
also requests cancellation of claimed jobs and invalidates receipts on
both. Reconcile every unresolved ID even after revocation. Failures on
either side block retirement. Keep the controller and VM available until
the later receipt hold expires, both ledgers and native settlements have
been checked again, and each installed mode's `jobs.json` is archived.
Worker timing files disappear with the VM. Retain the private local
records through analysis; never publish them.

## Stop and recover

```sh
python3 -I -B "$op" status
python3 -I -B "$op" down
python3 -I -B "$op" watch   # only if the original watcher stopped
```

`down` requests early retirement and advances cleanup one step. The watcher
does this automatically after 15 idle minutes or the two-hour deadline. It
disables the isolated grant, drains the original host, checks both the
dispatcher and `HOME="$PAIRED" "$BUILDER" ssh list --json` for unresolved
sends, checks for retained payloads, and preserves the host through receipt expiry
(one day after the last check receipt's admission deadline). It matches
every worker job to its original local settlement in this single-controller
pairing. It archives terminal metadata without diagnostics or source, then removes only the
recorded server, IP, firewall and public key, in order. `closed` requires a
final inventory showing all four absent. Local keys and records remain in
the private session directory.

Emergency revocation does not bypass retirement checks. `down` accepts
`revoked` from the matched kit after physical settlement and observes the
same check deadline plus one day even when receipts have been invalidated.
Even with a failed grant and an empty dispatcher queue, any outstanding
native job blocks retirement. `down` names the first listed ID to inspect
in the original paired HOME even if the worker cannot confirm drain.
An operator SSH failure reports an exit status or timeout without printing
the remote command, SSH diagnostics or identity paths. If both checks fail,
the recovery ID and `worker drain unconfirmed` are reported together.
For `unknown` follow the pre-admission fence procedure
above; a new send is never a way to reconcile the old one.
If an older client's list misses retained `blobs/`, archive refuses and
names the original submission. Even if the list is empty, run
`HOME="$PAIRED" "$BUILDER" ssh inspect --submission "$ID" --json` for that
ID. Investigate `stage-` leftovers only with all senders stopped. Re-run
`down` on the same journal.

For a lease created before the worker cutoff was introduced, keep the original
`profile.json`, native state and installed binaries. The operator can use that
pairing for retirement only. Start a new lease for any new work.

The host cutoff stops new work; only the controller can end billing. A sleeping
Mac, changed public IP, lost credentials, missing state or ambiguous job can
delay deletion. Restore access and resume `watch` on the same state. It
rechecks overdue transitions immediately. Do not discard the ledger or delete
an unresolved worker. A fresh session requires fresh host verification, image
qualification and grant approval.
