# Check an edit on a named Linux host

Use this contributor experiment for **one trusted operator** and the locked
[count-words](../../test/fixtures/apps/builder-count-words) app only. Run the
controller and host scripts from a trusted copy of this repository, separate
from the edited app. Both need Python 3.9+ and the reference fixture.
The laptop needs the [native recorder](client/README.md) and OpenSSH,
but no Node, Cargo, Docker or cloud credentials. A host is always explicit.

## Register `forge`

1. Use a dedicated non-root account on a native Linux x86-64 host with a
   **local** Docker engine. Engine access is privileged; do not share the
   account, engine or ledger with untrusted projects. Allow two CPUs, 5 GiB
   of memory and a 3 GiB tmpfs limit per slot. Keep the service directory
   private, persistent and outside all source trees. Protect and back up its
   ledger; never start a fresh ledger for an existing identity.
2. Select and verify a local image by its full image ID (64 lowercase hex
   digits without `sha256:`). See the [disposable CI recipe](Workerfile)
   and [toolchain contract](README.md). The immutable image contains the
   locked public Cargo sources. For optional seeded checks it also includes
   `/dependencies.tar`: offline dev dependencies with the application outputs
   removed. Record its SHA-256 separately. The service verifies the selected
   seed before accepting jobs. CI images are not approved for deployment.
3. Verify the machine's Ed25519 host public key **out of band**. Use the
   `SHA256:…` fingerprint from `ssh-keygen -lf /trusted/host.pub` in the
   profile. Prepare a dedicated SSH client key for this controller.
4. Put this `config.json` in a new mode-0700 service directory on the host.
   Substitute actual values. Omit `seed` on both ends for cold-only checks.

```json
{
  "placement": "host-forge", "slots": 2, "builds": true, "seed": "SEED_SHA256",
  "profile": {
    "destination": "SHA256:HOST_FINGERPRINT", "image": "IMAGE_ID",
    "target": "x86_64-unknown-linux-gnu", "max_seconds": 900,
    "max_bytes": 1048576, "micros_per_second": 0
  }
}
```

Use stable absolute paths. Initialize once, then run `serve` under the
account's service manager with restart enabled, independently of SSH:

```sh
python3 -B /opt/wharfie/experiments/builders/supervisor.py /srv/forge init
python3 -B /opt/wharfie/experiments/builders/supervisor.py /srv/forge serve
```

Restrict the controller's entry in the account's `authorized_keys` to the
exchange command. Disable user-controlled SSH startup scripts and alternate
login methods for the account. No forwarded agent, environment or shell
access is required. Example single line:

```text
restrict,command="/usr/bin/python3 -B /opt/wharfie/experiments/builders/supervisor.py /srv/forge exchange" ssh-ed25519 CONTROLLER_PUBLIC_KEY
```

On the laptop create `~/.wharfie-builder` mode 0700. Copy **only the profile
object** into `host-forge.json` and put this in `host-forge.ssh.json` there:

```json
{
  "host": "forge.example.org", "port": 22, "user": "builder",
  "identity": "/absolute/path/to/controller-key",
  "public_key": "ssh-ed25519 HOST_PUBLIC_KEY_WITHOUT_COMMENT",
  "slots": 2, "builds": true, "seed": "SEED_SHA256"
}
```

## Submit and reconnect

From a standalone copy of the app, with `builder` the absolute recorder
path and `tools` the absolute trusted `experiments/builders` directory:

```sh
"$builder" plan check --for-dispatch --host forge
"$builder" check --for-dispatch --host forge --plan DIGEST --submission edit-1
python3 -B "$tools/remote.py" submit edit-1
python3 -B "$tools/remote.py" inspect edit-1
python3 -B "$tools/remote.py" cancel edit-1
```

The optional plan expires after ten minutes. Omitting `--plan` records a
fresh request. To try seeded dependencies add `--seed SEED_SHA256` to both
recorder commands. A seeded result requires Cargo to report a fresh
`wharfie_app` dependency and still rebuild the application. Only the `submit`
step transfers source. Exclusions stay
local except for a hash of their names. The controller checks host key,
profile, protocol, toolchain, isolation, slots, enabled recipes and seed in
the same SSH connection **before** sending a bounded request. The host
revalidates every blob and checks capacity during admission. Full capacity
refuses a new job; there is no overflow placement.

An interrupted reply leaves the result uncertain. Use `inspect` with the
same ID and private spool after reconnect. The original SSH connection
does not own the job. Never use a new ID to recover one. `unknown` does
not establish a non-start. `cancel` also fences delayed uploads; if the
acknowledgement is lost, repeat it. A controller command's success means
the exchange succeeded. Check `state` and `outcome` in its JSON:

- Only `complete` + `success` passes. `compile-error` includes mapped
  diagnostics bound to this source, request and attempt. Inspect a settled
  check to obtain its `check` receipt: actual exit code, Cargo freshness
  for the app (null on compiler error), seed and dependency reuse. The
  receipt expires one day after the start deadline or on revocation.
- `queued` can expire before launch. `claimed` and `stopping` still hold a
  slot. A confirmed cancellation reports `cancelled`; a late cancellation
  returns the existing winner. No release on uncertain teardown.
- Host-local `status`, `drain` and `revoke` replace `serve` in the command
  above (run separately). Drain retires admission and cancels the queue.
  Revoke also requests running stops and clears retained receipts and
  executable bytes from the service ledger in the same transaction. Remove the
  authorized key to cut off inspection. Keep the service running through
  cleanup. Retirement is permanent for this ledger.

After a restart the daemon removes **only** recorded full container IDs
and their staged sources, then settles interrupted work as cancelled or
`worker-error`. A lost removal reply can be reconciled by confirming absence
of the full container ID on its original Docker engine. If creation or removal
cannot be confirmed, retain the claim and investigate on the original engine.
Never infer a stop from an empty name lookup. Active work is bounded by the
in-container timeout. Finished downloads remain available through drain
or a daemon restart until expiry or revocation.
Released jobs discard the packet; the daemon expires linked files after
15 minutes and prunes diagnostics a day after the start deadline. Keep the
small submission records for replay. Protect the database and its backups.

### Run the acceptance sequence from a laptop

With two free slots on an authorized host, use a trusted checkout of this
experiment and the prebuilt recorder. This sends only the four public fixture
files (including an intentional error and its fix). It starts three checks.
Add `--builds` only to authorize **two additional release builds** and
download both executables. Choose a new output directory outside the app:

```sh
python3 -B "$tools/trial.py" --host forge --client "$builder" \
  --output "$HOME/forge-trial" --builds
```

The trial discards a submit reply, recovers by ID, requires two overlapping
claims, cancels one and checks the other's exact E0599 location. The fix
must be rebuilt. `events.jsonl` records each ID before transfer, then
the settled receipts. With `--builds`, compare the two independent links
by elapsed time and digest. The controller never runs either file. A
different digest is an observation, not a failed identity check.

Require the final `complete` event. An interruption can leave outstanding
work. Use the original spool and `remote.py inspect ID` / `remote.py cancel ID`
for each recorded ID without a settlement before starting a new run. Keep
the event log private. This is a functional trial, not a substitute for
the [paired laptop measurements](latency/README.md).

### What the hosted SSH proof covers

[`controller_proof.py`](controller_proof.py) runs that same command from
a separate compiler-free container over a private Docker bridge. It checks
the five attempts against the host ledger and checks for retained packets
and staged sources. Only the disposable controller home is shared with
the runner. Neither the host's ledger nor the Docker socket is mounted.

[`ssh_proof.py`](ssh_proof.py) runs only on the disposable GitHub runner,
with real OpenSSH, Docker and Rust. Besides the two-slot cases it registers
a separate **one-slot** host and drops the TCP path while Cargo has a live
`rustc` child and the submit reply is still unsent. The controller process
survives and sees an uncertain result. A new process with only the ID and
private spool must then find the same attempt, with its original Cargo
process still running. Cargo check starts are counted inside the sandbox
and recorded in a directory that is never synced or mounted.

A second ID must be refused for capacity while that work runs, while its
cancelled process tree is still alive, and after the container is gone but
before its staged source is. Only then may the second ID run in the slot.
[`ssh_fault_host.py`](ssh_fault_host.py) adds these pauses and the counter
around the real supervisor entry point; never use it to serve a host.

The two-slot proof pauses a compiler tree and verifies that the same
Cargo process retains a write lock in `/proc/locks` while the other
worktree finishes its check. It then stops the daemon during two live
attempts, cancels one and simulates a lost removal reply for the
other. It then restarts the daemon to reconcile both attempts, links a
binary, and restarts again before retrieving the original winner.

The bridge and loopback proofs share one machine and one engine.
They do not cover a real network's silent packet loss, latency, laptop sleep
or address changes, a host reboot or power loss, a separate controller
machine, or an approved image. Collect that evidence on a real named host
before relying on it.

## Retrieve a release binary

```sh
"$builder" build --for-dispatch --host forge --submission link-1
python3 -B "$tools/remote.py" submit link-1
python3 -B "$tools/remote.py" inspect link-1
# After complete/success with a live artifact:
mkdir -m 700 "$HOME/received"
python3 -B "$tools/remote.py" download link-1 --output "$HOME/received/count-words"
```

`count-words/resident-build-v1` uses the [check selectors](README.md)
with `cargo build`, `--profile release`, two jobs and no writable cache
reuse. The only output is the newly linked `count-words` at the specified
target. The supervisor publishes the receipt and bytes in the winning
settlement transaction. The [receiver](artifact/README.md) rechecks the
winner and verifies the digest, ELF and loader before atomic placement.
It never replaces a file, rebuilds or runs it. A build receipt is not a
resident revision, signature, deployment or proof that the app runs.

## Serverless preview

`--remote` selects serverless. **Live operations are disabled.** Use
[serverless.json](client/README.md)
with a whole 5–15 minute timeout and positive rate, plus `codebuild.json`
in the same private directory (illustrative limits, not a quote):

```json
{
  "project": "wharfie-proof", "supervisor": "SUPERVISOR_IMAGE_DIGEST",
  "bucket": "private-fixture-bucket", "slots": 2, "allowance": 1000000,
  "quantum": 60, "minimum": 60
}
```

```sh
"$builder" check --remote --for-dispatch --submission preview-1
python3 -B "$tools/codebuild.py" preview-1
```

To preview seeded execution add `seed` to `codebuild.json` and pass the
same SHA-256 via `--seed` to the recorder. This validates the packet locally.
The preview shows account, region,
supervisor and nested worker images, proposed project, storage, networking,
retention, quota and rounded maximum compute charge in millionths of USD.
`minimum` and `quantum` are seconds. The private controller reserves this
allowance before staging and retains the charge on cancellation. It is
not an account-wide billing cap. The fixture tests follow all inventory
pages after a lost launch reply, never repeat StartBuild, and require
separate matched stop and cleanup evidence even after a terminal response.
An interrupted staging call with no matching build remains unresolved.

Preview [disposable setup and teardown](serverless/README.md) separately with
`python3 -B "$tools/provision.py" preview`. The submission adapter shares
the [roadmap gate](README.md#gate-before-remote-work) with setup. Neither
preview contacts AWS. Adoption requires live evidence of credential
separation, physical stop and private cleanup, plus real two-worktree
[measurements](latency/README.md). The SSH proof uses loopback; it cannot
measure a laptop-to-host network or settle a warm lease decision.
