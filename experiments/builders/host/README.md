# Install one named check worker

Operator kit for **one trusted principal** on a dedicated Linux x86-64 host.
Protocol 1, `count-words/resident-check-v1` only. No other dependency graph,
release builds or artifact downloads. The installed laptop client is separate.
Use the unmodified starter in `test/fixtures/apps/builder-count-words/`:
the worker compares both Cargo files byte for byte. The SDK tag is v0.0.19,
locked to `f1c396428850b2c00190f431dba2e8acb0d7d942`.

## Package and verify

From a trusted clean checkout (packager only), choose a **new** directory:

```sh
python3 -B experiments/builders/host/bundle.py --output "$PWD/forge-kit"
python3 -B experiments/builders/host/kit_test.py
```

Record the source commit and the printed SHA-256 of `SHA256SUMS` in the
trusted delivery record. Transfer the whole directory, including `.gitignore`,
without adding files. The allowlist, paths, bytes, modes and timestamps are
fixed; the Docker image and live state are **not** part of this directory.
The checksums alone do not authenticate the sender.

Have the administrator place the directory at `/opt/wharfie/forge`,
readable but **not writable** by the service account. Verify against the
independent record before executing anything from it. On Linux:

```sh
kit=/opt/wharfie/forge
tools="$kit/experiments/builders"
cd "$kit"
printf '%s  SHA256SUMS\n' "$TRUSTED_SUMS_SHA256" | sha256sum -c -
sha256sum --strict -c SHA256SUMS
python3 -I -B "$tools/host/bundle.py" --verify "$kit"
```

Stop on any failure. The final check also rejects extra files and links.
Keep this copy immutable for the lifetime of this service. Keep logs, state,
exported profiles and editable copies of the starter **outside** it.

## Host prerequisites

- Python 3.9+ with SQLite at `/usr/bin/python3`, system OpenSSH (Ed25519,
  `restrict` and forced commands), systemd for the example unit, current
  local Docker Engine and CLI with BuildKit/buildx, native `linux/amd64`.
  Use `/usr/bin/docker`, `/var/run/docker.sock`, normal UID mapping, cgroup
  CPU/memory/pid limits and executable tmpfs. No remote daemon, emulation,
  host Rust, Node, Git checkout, cloud credentials or shared builder cache.
- A dedicated non-root `builder` account with a working shell for sshd's
  forced command, access to that local socket and no interactive login.
  Docker access is effectively root. Trust the operator, account, project,
  dependencies and daemon. Use an otherwise empty account/engine; remove
  inherited Docker contexts, proxy/build configuration and startup hooks.
  The kit provisions nothing and never edits accounts, sshd or keys.
- Provision a private persistent local parent `/srv/wharfie` owned by
  `builder` (0700). Use stable absolute paths without symlinks. Protect and
  back up state including SQLite and sidecars. Keep host and laptop clocks
  synchronized. Allow 2 CPUs, 5 GiB memory (including up to 3 GiB tmpfs)
  **per slot**, plus OS/daemon headroom, space for Docker builds, images,
  the source staging area and the persistent ledger.

## Build and qualify on the host

Run as `builder` from a trusted maintenance session. This is separate from
installing an SSH key. **Only `build` needs network access.** Review `KIT_PINS`
in `host/prepare.py` before choosing `--kit-pins`. The candidate workflow uses
that same set: the Noble amd64 manifest, the 2026-11-27 Rust channel manifest
and Kitware's `cmake-3.31.6-SHA-256.txt`. To supply your own verified values,
replace `--kit-pins` with `--base "docker.io/library/buildpack-deps@sha256:$BASE_SHA256"
--rust-sha256 "$RUST_SHA256" --cmake-sha256 "$CMAKE_SHA256"`. Use authenticated
release records/signatures and your approved registry digest.

| Variable | Required value |
| --- | --- |
| `BASE_SHA256` | 64 lowercase hex digits of the approved `docker.io/library/buildpack-deps` Noble (Ubuntu 24.04) linux/amd64 image manifest, including GCC 13.3.0, glibc 2.39, C/C++ build tools, make, git, Perl, curl, CA certificates, xz and GNU tar |
| `RUST_SHA256` | SHA-256 of the Rust standalone `rust-1.100.1-x86_64-unknown-linux-gnu.tar.xz` |
| `CMAKE_SHA256` | SHA-256 of Kitware `cmake-3.31.6-linux-x86_64.tar.gz` |

```sh
kit=/opt/wharfie/forge
tools="$kit/experiments/builders"
cd /srv/wharfie
umask 077
python3 -E -s -B "$tools/host/prepare.py" build --kit-pins --seeded
```

Omit `--seeded` for cold only. `host/Hostfile` consumes a fresh context
containing only the recipe and the two hash-approved Cargo files. It fetches
the pinned tool archives from Rust and Kitware, verifies both before offline
installation, then uses `cargo fetch --locked --target x86_64-unknown-linux-gnu`
with an empty Cargo home and a synthetic `fn main() {}`. Restrict preparation
egress to the approved registry, release assets, GitHub and crates.io/index
and their required download endpoints. No user source or credentials are
needed. Do not substitute the disposable CI image. Nothing is pushed.

Every image includes `/seed` with the public locked sources. Optional seed
creation checks offline as a non-root user, removes application outputs
and stores only the dev dependency target tree in `/dependencies.tar`.
Qualification verifies the exact local ID, toolchain and optional tar digest,
then runs a synthetic cold check and, when requested, a seeded check through
the actual worker with network disabled, read-only source and private scratch.
Both require a newly checked binary; seeded also requires a fresh `wharfie_app`
dependency. On failure do not register; investigate any printed `wf-…`
qualification attempt on that engine. Qualification uses disposable synthetic
state, not a service ledger.

On success, record `image` and, if present, `seed` from stdout with the input
pins. These are 64 lowercase hex digits, **no** `sha256:` prefix. Use the
actual output; two builds need not have identical IDs. To retest an approved
local image offline, set `IMAGE` and `SEED` from that record:

```sh
python3 -E -s -B "$tools/host/prepare.py" qualify --image "$IMAGE" --seed "$SEED"
```

For a cold registration omit `--seed "$SEED"` here and below. Do not prune
images needed by a live or draining service.

## Register `forge` once

Authenticate the **host** Ed25519 public key independently, e.g. from the
machine console. Compare `ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub`
with the trusted record. Set `PIN` to that record's `SHA256:…` fingerprint
(base64 without padding). Never enroll a first-contact scan. Set the actual
DNS name or IPv4 address, account and port. Use the qualified image values.

```sh
state=/srv/wharfie/forge
python3 -E -s -B "$tools/host/register.py" init forge --root "$state" \
  --host forge.example.org --port 22 --user builder \
  --host-key /etc/ssh/ssh_host_ed25519_key.pub --fingerprint "$PIN" \
  --image "$IMAGE" --seed "$SEED" --slots 2 \
  --max-seconds 900 --max-bytes 1048576 --micros-per-second 0
python3 -E -s -B "$tools/host/register.py" export forge --root "$state" \
  --output /srv/wharfie/forge.json
```

`init` is offline: it checks policy and key agreement and creates a **new**
0700 directory, private endpoint, config and ledger. It does not attest
image provenance; qualify first. Expect `offline` until the daemon checks
the image and heartbeats. `export` reads the ledger-bound policy and creates
a new 0600 file. Choose 1–32 slots within capacity, 1–900 seconds, 1–16777216
source bytes and a rate from 0 to 4294967295 millionths of USD/second. Rate
is descriptive, not billing enforcement. `builds` is always false.

## Serve independently of SSH

Have the administrator review `experiments/builders/host/wharfie-builder.service`
and adapt the user and **all** paths if needed. The following are explicit
administrator actions, not steps run by the kit. Use a new unit name:

```sh
install -m 0644 /opt/wharfie/forge/experiments/builders/host/wharfie-builder.service \
  /etc/systemd/system/wharfie-builder-forge.service
systemctl daemon-reload
systemctl enable --now wharfie-builder-forge.service
systemctl status wharfie-builder-forge.service
```

The unit runs `supervisor.py /srv/wharfie/forge serve` with restart enabled.
As `builder` check `python3 -E -s -B "$tools/supervisor.py" "$state" status`.
Require `accepting`, protocol 1, the exact profile, slots and only the
check recipe before handing off.

Use a **different**, dedicated controller key pair per service identity.
The private key stays on the laptop; only its public half goes to the
administrator. Require public-key-only authentication, disable alternate
keys/login, forwarding, user environment and user RC, and prevent accepted
environment variables or shell startup scripts from changing the command.
Keep the authorized keys file administrator-controlled. Install one restricted
line for this controller (replace the final field with the real public blob):

```text
restrict,command="/usr/bin/python3 -E -s -B /opt/wharfie/forge/experiments/builders/supervisor.py /srv/wharfie/forge exchange" ssh-ed25519 CONTROLLER_PUBLIC_BASE64
```

Deliver **only** `forge.json` over an authenticated channel plus the separate
locked starter if needed. Check its endpoint, placement `host-forge`, host
public key/fingerprint, limits and image/seed out of band. With the matching
native candidate on the laptop, a private noninteractive identity usable by
system SSH without agent or prompts, and the profile outside the project:

```sh
wharfie-builder host import forge --profile "$HOME/forge.json" --identity "$HOME/.ssh/forge"
wharfie-builder host probe forge
```

Probe sends no source. Require exact agreement before a check. Do not use
the old recording client for these commands. The exported schemaVersion 1
object contains `placement`, `host`, `port`, `user`, `public_key`, `slots`,
`builds`, optional `seed` (absent when cold) and `profile` with `destination`,
`image`, `target`, `max_seconds`, `max_bytes`, `micros_per_second`. No
identity path or private key travels with it.

## Drain, rotate and recover

Never edit policy, reuse an identity with a new ledger, replace a running
kit in place or point an old key at a new root. For a simple restart use
the same unit, engine, kit and state. For upgrades (including limits, pins,
endpoint or key changes) prepare and qualify a separate kit first. A changed
lock needs a separately reviewed and matched kit and client.

1. Stop new submissions. Keep the original daemon and restricted key active.
   As `builder`, retire admissions permanently and check settlement:

   ```sh
   python3 -E -s -B "$tools/supervisor.py" "$state" drain
   python3 -E -s -B "$tools/host/register.py" drained --root "$state"
   ```

   Drain cancels queued jobs. Wait for running work or explicitly cancel via
   the original client. `drained` refuses held slots, retained packets or
   staged source. On a lost reply use the original submission ID, profile,
   private key and spool to inspect/cancel. `unknown` is inconclusive.
   Inspect active claims locally with `python3 -E -s -B "$tools/supervisor.py" "$state" held`.
   Restart the original unit for recovery under its exclusive daemon lock.
   Recovery checks recorded full container IDs on their original engine.
   For a lost creation reply the supervisor can recover the ID from a
   never-started container with matching launch label, image and source
   mount. Check `held` and the service log again. Keep ambiguous claims
   held and investigate; an empty name lookup or elapsed timeout proves no stop.
   Never edit SQLite to release capacity.
2. For example, install the next kit at `/opt/wharfie/forge2`, using new
   qualified values. With the same operator on the same machine:

   ```sh
   next=/opt/wharfie/forge2/experiments/builders
   python3 -E -s -B "$next/host/register.py" init forge2 --after "$state" \
     --root /srv/wharfie/forge2 --host forge.example.org --port 22 --user builder \
     --host-key /etc/ssh/ssh_host_ed25519_key.pub --fingerprint "$PIN" \
     --image "$NEXT_IMAGE" --slots 2 --max-seconds 900 --max-bytes 1048576 --micros-per-second 0
   python3 -E -s -B "$next/host/register.py" export forge2 --root /srv/wharfie/forge2 \
     --output /srv/wharfie/forge2.json
   ```

   This example uses a cold successor. `--after` requires a different
   placement and a settled drain. Create a distinct unit, restricted entry
   and **new controller key**, import and probe `forge2` separately. For
   machine/host-key rotation keep the old pinned endpoint reachable; check
   drain on the original host before initializing the replacement.
3. Keep old control, client, profile, host key, unit, image, ledger and
   backups through recovery and receipt retention (one day after each
   admission deadline; `drained` reports the latest retained expiry as Unix
   seconds). New submissions use new IDs. A drained ledger cannot reopen:
   rollback means qualifying the earlier bits under another fresh identity.
   After retention and reconciliation retire the old key and unit explicitly
   and preserve the ledger. Emergency `supervisor.py ROOT revoke` also
   requests stops **and immediately destroys retained receipts**; it is not
   an upgrade step. Keep supervision running until cleanup is confirmed.
