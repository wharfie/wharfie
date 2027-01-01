# wharfie-builder: native SSH check and offline recorder

This experiment supports one trusted operator per service. The native
client checks the locked [count-words fixture](../../../test/fixtures/apps/builder-count-words)
(protocol 1) or [registered Marginal](../registered-check.md) (protocol 2).
Use an installed `wharfie-builder` and system `/usr/bin/ssh` on Linux
x64 or Apple silicon macOS. The laptop needs the application, a portable
host profile and its own SSH identity. No Wharfie checkout, Cargo, Python,
Node, Docker, Git executable or local daemon is needed to run the binary.
Both protocols are check only, without executable downloads or provider fallback.

Only `host probe`, `ssh check`, `ssh inspect` and `ssh cancel` open SSH.
`ssh plan check`, `ssh list`, `host import`, `--help`, `--version` and all
[original recorder commands](#offline-recorder) stay offline. A legacy
`--host` or `--for-dispatch` request never authorizes a native upload.

## Register a host

For protocol 1 the operator prepares the matching supervisor, private ledger,
image, account and forced command using the [host kit](../host/README.md).
Download the [matching client and starter](../candidate.md).
The operator exports one JSON file like this
(substitute the real values, including the port and the exact image ID):

```json
{
  "schemaVersion": 1,
  "placement": "host-forge",
  "host": "forge.example.org",
  "port": 22,
  "user": "builder",
  "public_key": "ssh-ed25519 HOST_PUBLIC_KEY_BASE64",
  "slots": 2,
  "builds": false,
  "profile": {
    "destination": "SHA256:HOST_FINGERPRINT",
    "image": "IMAGE_ID",
    "target": "x86_64-unknown-linux-gnu",
    "max_seconds": 900,
    "max_bytes": 1048576,
    "micros_per_second": 0
  }
}
```

For protocol 2 use a **separate, matching Marginal service**. Its operator
reviews the public locked dependencies and exports the same portable fields
with `schemaVersion: 2`, `builds: false` and this additional top-level
`project` (a sibling of `profile`). Substitute the two approved lowercase
64-digit SHA-256 digests over the original file bytes:

```json
{
  "package": "marginal-intelligence",
  "bin": "mi",
  "manifest": "<Cargo.toml hash>",
  "lock": "<Cargo.lock hash>"
}
```

The registration selects exactly `marginal-intelligence/mi-check-v2`.
The client checks the complete greeting, including `project`, on probe
and before each exchange. A protocol 1 service cannot handle this profile.
Changing either Cargo file requires a new operator approval and placement.

Use a lowercase DNS name or IPv4, port 1–65535, 1–32 slots, 1–900
seconds, 1–16,777,216 bytes and an unsigned 32-bit rate. The SSH key is
the host's public key **without comment**, not the user's key. The
destination is the canonical unpadded base64 SHA-256 fingerprint. Verify it
independently with the operator before import, then compare the printed
fingerprint. The client recomputes it from the supplied key. A matching
pair alone cannot establish provenance.

`placement`, `slots`, `builds`, `profile` and optional top-level `seed`
must match the service config exactly. `image` and `seed` are 64 lowercase
hex digits. Omit `seed` entirely for cold hosts. If present, the approved
seed is used automatically and the receipt must confirm dependency reuse.
Only protocol 1 allows `builds: true`; this requires a two-recipe greeting
but grants no native build command. `NAME` is the lowercase suffix of `host-NAME`,
1–80 ASCII letters, digits or hyphens, starting with a letter or digit.

Use a trusted, owned, non-group/world-writable home. Keep the profile and
key outside the app. The profile must be an owned regular file without
group/other write permission. Use an absolute path to a private mode-0600
noninteractive identity for this account. No links, `%` or `$` in identity
paths; use a plain home path without whitespace or SSH substitutions.
The path is stored privately; the client never copies the private key.

```sh
wharfie-builder --version
wharfie-builder host import forge --profile "$HOME/forge.json" --identity "$HOME/.ssh/forge"
wharfie-builder host describe forge --json
wharfie-builder host probe forge --json
```

`describe` reads the imported policy **offline**. `registrationDigest`
identifies the complete local registration, including the SSH identity path
without exposing that path. It is also present in `ssh plan check` so
dispatchers can compare the registration they authorized with each new plan.
Import is idempotent for identical settings. A policy change requires a
distinct service placement and name. Probe sends no source or job request.
Fix pin, host, batch authentication, forced-command or service heartbeat
problems before checking. SSH ignores user configuration, agents,
forwarding and connection sharing. Each operation checks the exact
protocol, toolchain, target, image, limits, placement, isolation, recipes,
slots and seed on its **own pinned connection** before writing a request.
Only an accepting service can receive a submission. Control access also
works during drain, offline service state and revocation while SSH remains
authorized.

## Check an edit

Work from the app root. Keep both Cargo files **byte-identical** to the
operator's inputs; even trailing whitespace matters.

- **Protocol 1:** use the locked fixture. Edit `src/main.rs`, `src/app.json`
  or ordinary Rust modules under `src/`.
- **Protocol 2:** the [fixed Linux dev check](../marginal.md#register-marginal-itself)
  selects `marginal-intelligence` 0.2.0, edition 2024, binary `mi`, default
  root features. The client checks the registered root manifest including
  its profiles, SDK revision, resident dependency's `mcp` feature and bundled
  SQLite. It trusts the operator's review of the locked graph.
  In addition to `Cargo.toml` and `Cargo.lock`, it requires
  `dispatcher/src/main.rs` and `dispatcher/crew.example.json`. Only
  nonignored Rust modules below `dispatcher/src/` may be added, including
  nested modules. It skips other `dispatcher/` content, root `tests/`,
  `local/` and `src/`. The example crew file is the only asset.

For a linked worktree, export
`WHARFIE_BUILDER_GIT_COMMON_DIR` pointing to the trusted main `.git`
directory. The [selection rules below](#offline-recorder) apply, including
the same dispatch path, depth and size limits on the full relative paths.
The client reads the filesystem, not the index; nonignored new modules can
be selected before `git add`. Only put shareable content in selected files.

```sh
wharfie-builder ssh plan check --host forge --json
# Inspect the paths, exclusions, cost bound and destination. Use the plan's digest.
wharfie-builder ssh check --host forge --submission edit-1 --plan DIGEST --json
# After fixing the error, a fresh capture needs a new ID.
wharfie-builder ssh check --host forge --submission edit-2
```

The ten-minute plan binds the exact request **and** the registration,
including the endpoint and identity path. The preview rate bound is
`max_seconds × micros_per_second`, excluding storage and networking.
Omit `--plan` to approve the current edit directly. The client rechecks the
worktree and registration before publishing its snapshot. It prints and
flushes the ID before transfer. It sends only the verified staged blobs,
the request (including a hash of excluded names) and a recording receipt.
The SSH greeting is limited to 8 KiB (4 KiB for the standalone probe),
request to 32 MiB before LF and reply
to 256 KiB including LF. The client requires EOF and successful SSH exit.
Probe has 15 seconds; exchanges have up to 120 seconds each within a check
wait budget of `max_seconds + 120` seconds. Polling starts immediately
after admission. Protocol 1 waits half a second between inspections.
Registered hosts budget four seconds for a quiet inspection while queued
or claimed. Each sample uses a fresh read transaction, closed before the
next sleep of at most 50 ms. Diagnostics, stop or settlement end the wait.
Database contention and transport can add time. Cancellation uses a
separate exchange without polling. The v2 client skips the half-second
delay after a long poll or new diagnostic. Older peers need no wire change.

## Recover or cancel

Choose IDs unique across **all** clients of this host. IDs use the same
syntax as host names but allow uppercase. Preserve the same private home
and original control access through settlement. From any directory:

```sh
wharfie-builder ssh list --json
wharfie-builder ssh inspect --submission edit-1 --json
wharfie-builder ssh cancel --submission edit-2 --json
```

`ssh list` shows locally outstanding IDs, not live service status. Ctrl-C
stops waiting and prints a recovery command. A disconnect, capacity
refusal without a valid reply or `unknown` is inconclusive. Inspect the
original ID. An exact repeat of `ssh check` with the same worktree and
registration polls the original; a different edit or approval conflicts.
Even a crash just before upload consumes the ID. No retry resends source.

A validated protocol 2 `busy` reply **settles the ID**. The host was full:
`deadline: 0`, `releases: 1`, `outcome: null`, no diagnostics or check
receipt. Check exits 1 with `certified: false`. Inspect and cancel return
the same refusal; a later launch requires a new ID. A lost reply still
requires recovery by the original ID.

Only explicit `ssh cancel` requests a stop. It saves a local fence first;
repeat it if acknowledgement is lost. The host can fence a delayed upload
even before admission. `stopping` still holds a slot: inspect until
`cancelled` or another terminal result. A late cancel reports the existing
winner. A check receipt can disappear on revocation or one day after the
admission deadline; historical success alone never passes a check.

Both protocols share `~/.wharfie-builder/ssh-v1/` (0700). Protect it and
its backups. Each `job-…` contains the original registration, ID and hashes
in `record`, the exact `request`, and staged `blobs/`. `attempt`, `cancelled`
and `settled` are durable markers. Protocol 2 also binds the first known
`deadline` to distinguish a refusal from an admitted attempt after restart.
A validated settlement binds the winner in `settling`, prunes local blobs,
then commits `settled`. `ssh list` includes interrupted pruning, including
old `settled` records with remaining blobs. Repeat `ssh inspect` on the
original ID to validate the same winner and finish cleanup.
`stage-…` directories left by a crash
can contain source; remove abandoned ones only when all clients have
stopped. Never clear a job to reuse an ID or reset the service ledger.

## Machine contract (schemaVersion 1)

Use `--json`. All outer objects use `schemaVersion: 1` for either protocol.
Parse **stdout** as one JSON object per line; keep stderr
separate. Import, describe, probe, plan, list and control commands return one object.
Check emits a stream ending in exactly one `event: "result"` on normal
process exit. Without `--json`, check prints progress and human diagnostics
on stderr and just the final object on stdout.

| Command | `kind` and fields |
| --- | --- |
| `host import` / `host probe` | `wharfie.builder.host`: `action`, `name`, `placement`, `destination`, `sourceTransferred: false`; probe adds `state: "compatible"` and `capabilities`. |
| `host describe` | `wharfie.builder.host`: `action: "describe"`, `name`, `host` (portable profile), `registrationDigest`, `sourceTransferred: false`. |
| `ssh plan check` | `wharfie.builder.ssh.plan`: `digest` for `--plan`, `requestDigest`, `sourceDigest`, `host`, `registrationDigest`, `plan` (including `expires`, Unix seconds, and `manifest.files`), `localExclusions`, `computeMicros`. |
| `ssh list` | `wharfie.builder.ssh.list`: `jobs[]` with `submission`, `placement`, `digest`, nullable `attempt`, `cancelRequested`. |
| `ssh check` / `inspect` / `cancel` | `wharfie.builder.ssh`: `action`, `event`, `submission`, `placement`, `planDigest`, `digest` (the exact protocol request hash), nullable `attempt`. |
| Error without a job-specific result | `wharfie.builder.error`: `event: "result"`, `exitCode: 1`, bounded `error`. |

`host` in the plan envelope is the full portable configuration, without
the private identity path. For protocol 2, `host.project` and `plan.project`
are identical, `host.schemaVersion` is 2, and `plan.policy` is
`operator-dispatch/registered-source-v2`. The live receipt has kind
`wharfie.builder.check.v2` and binds the same `project`.

For check, `recorded` includes `retry`; `status` reports state changes and
`releases`. `diagnostic` includes `location` (`current` or `stale` at
observation) and `diagnostic` with `submission`, `digest`, `attempt`,
`sourceDigest`, `path`, `line`, `column`, nullable `code`, `message`.
Only mapped diagnostics are shown, at most 24 per attempt. The manifest
hash uses the original ordered compact JSON, not reserialized CLI output.

`result` includes `exitCode`, `certified` and either a bounded `error` or
the validated row fields at top level: `state`, and for known jobs
`deadline`, `releases`, `outcome`, `diagnostics` and optional `check`.
Unresolved responses include `recovery`. Only `certified: true` identifies
a live matching `check` receipt; it binds source, request, recipe, target,
image, submission, attempt, seed and actual Cargo observations.

| `ssh check` exit | Meaning |
| --- | --- |
| 0 | `complete`, one release, `success`, Cargo `exit_code: 0`, app `fresh: false`. |
| 2 | `complete`, one release, `compile-error`, Cargo `exit_code: 101`, `fresh: null`, mapped errors. |
| 3 | Unresolved, interrupted, or lost/unverified exchange. Includes protocol 2 pre-transfer failure after recording. |
| 1 | Refusal, cancellation, expiry, missing live receipt or other failure. |

For inspect/cancel, 0 means a validated known row, **not a check pass**;
3 means unresolved/unknown. Other commands exit 0 on success, 1 on refusal.
For integration, test the check process exit code and the final result,
not an intermediate status or an inspection's exit code.

Follow `recovery` even on exit 1 from a new protocol 1 check or an older
client. A generic error or missing `recorded` event does not prove that
publication failed. Once the sender has stopped, compare `ssh list` with
the original send intent and reconcile by ID before releasing a permit.

## Offline recorder

The original **recording commands** for [#362](https://github.com/wharfie/wharfie/issues/362)
remain available.
It tests which bytes would leave the laptop. Both placements stop at a
private local spool. `recorded` means a request is available for inspection;
no compiler ran, no source left the computer and there is no remote job to
stop. `cancelled` marks that recording withdrawn. Execution and recovery
belong to [#363](https://github.com/wharfie/wharfie/issues/363).

For an explicitly transferable recording use [the dispatch procedure](../remote.md)
instead. `--for-dispatch` changes the policy and digest; ordinary recordings
are never transferable. Use `remote.py` for remote state and cancellation.

`--for-dispatch` also applies the worker's source path rule, for previews
and direct recordings of both recipes on either placement:

- Below `src/`, directory names and module names (before `.rs`) contain only
  ASCII letters, digits, `_` and `-`. `src/words_generated.rs` is accepted;
  `src/words.generated.rs` and `src/gen.v1/words.rs` are refused.
- A directory name has at most 255 characters and a module name 252. The
  path of the containing directory has at most 511 characters, and the
  complete path at most 31 slashes.

One unsupported file refuses the whole request before a plan or job is
saved; the client never drops it to continue. Rename the file, or ignore it
if the app does not need it. The rule covers selected files only. Ignored,
hidden and credential-named files are still excluded and listed locally, as
are files other than `.rs` modules and `src/app.json`. Recordings without
`--for-dispatch` still accept other printable ASCII names within the same
length and depth limits.

From this directory on Apple silicon macOS or Linux, build once with Rust
1.100.1. For development tests only, Python 3.9+ runs local pipe peers:
protocol 1 with SQLite admission and an independent synthetic protocol 2
peer. Both use synthetic Cargo evidence. The tests need no network, SSH
server or Docker once locked crates are available:

```sh
cargo --offline test --locked
cargo --offline build --locked --release
builder="$PWD/target/release/wharfie-builder"
```

Copy that executable to the laptop. It needs neither Cargo nor Node to run.
It does not replace `wharfie`, modify a packaged application or add AWS
dependencies to the published npm package.

## Try it

Use the locked `count-words` consumer from [#370](https://github.com/wharfie/wharfie/pull/370)
(`test/fixtures/apps/builder-count-words`), or a standalone copy of it.
Use a disposable home outside the source tree. The destinations, worker
image digest and price below are examples, not credentials or a quote.

```sh
trial=$(mktemp -d)
mkdir -m 700 "$trial/.wharfie-builder"
(umask 077; cat > "$trial/.wharfie-builder/serverless.json" <<'JSON'
{
  "destination": "111111111111/us-east-1",
  "image": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "target": "x86_64-unknown-linux-gnu",
  "max_seconds": 300,
  "max_bytes": 1048576,
  "micros_per_second": 250
}
JSON
)
```

For a linked Git worktree, set `WHARFIE_BUILDER_GIT_COMMON_DIR` to the
absolute path of the main repository's `.git` directory. The client refuses
to follow a checkout-supplied `gitdir:` pointer. Use a trusted home owned
by the current user, with no group or other write permission.

From the app root (the directory containing `Cargo.toml` and `Cargo.lock`):

```sh
HOME="$trial" "$builder" plan check --remote --json
# Substitute the digest printed above.
HOME="$trial" "$builder" check --remote --plan DIGEST --submission edit-1 --json
HOME="$trial" "$builder" inspect --submission edit-1
HOME="$trial" "$builder" cancel --submission edit-1
```

`--remote` selects `serverless.json` and expects a 12-digit account and
region. For a host, use `--host forge` and a separate `host-forge.json`
with the same fields but the host key fingerprint as `destination`:
`SHA256:` followed by 43 unpadded base64 characters or 64 lowercase hex digits.
Both profiles require a 64-digit lowercase hexadecimal image ID and a
`max_seconds` limit between 1 and 900, including for local recordings.
Host names are lowercase. These checks validate the format of the supplied
identity; the recording transport does not authenticate a remote endpoint.
No placement is chosen implicitly. A profile lives in the operator's private
home, never in the project. `computeMicros` is the configured time limit
times the supplied rate in millionths of a dollar, excluding storage and
networking. Nothing here provisions resources or enforces a cloud budget.

## What the receipt means

A plan expires in ten minutes. It binds the placement, profile, recipe,
included paths, file modes, sizes, SHA-256 digests and listed exclusions.
Submitting an old plan after a source or destination edit fails. Omitting
`--plan` captures a fresh plan under the same operator policy. Use a fresh
submission name for a new edit. Exact retries reuse the first recording
even after expiry. The receipt for that name binds the original digest.
Inspect and cancel use that name; they do not need the worktree.

`count-words/resident-check-v1` selects the `count-words` package and
binary, resident feature only, dev profile, frozen dependencies, Linux x64
glibc 2.39, Rust/Cargo 1.100.1 and GCC 13.3.0, without extra compiler flags.
It accepts the pinned public SDK release, the locked registry inputs, the
two Cargo files, `src/app.json` and nonignored Rust modules under `src/`.
The snapshot replaces the entire source set: an absent path means deletion.
It limits traversal to 2,048 entries, 4 MiB per source file and the profile
byte limit (at most 16 MiB). `target` is always listed as excluded at the
application root. A nonignored `src/target` module is ordinary source.

The client reads `.gitignore` rules without running Git. In repositories it
also reads global excludes, `info/exclude` and rules above the app up to
the worktree root. It does not interpret repository-local Git configuration,
consult the index to override ignore matches for tracked files, or infer
additional assets from Rust code. Check the preview. Use the standalone
workspace without private registries, root build scripts, Cargo or toolchain
overrides. Only put source you intend to share in the selected files. The
client is not a secret scanner.
It compares two captures to detect drift, not to promise an atomic view of
a changing filesystem. The worker must still validate the lock and recipe.

Success exits 0 with one versioned JSON receipt on stdout. Refusal exits 1
with a bounded diagnostic on stderr. Private recordings include the selected
source bytes in `job-NAME/blobs/` and metadata in `job-NAME/request`.
In directory names, uppercase letters in submission IDs are escaped as an
underscore and a lowercase letter to prevent collisions on macOS. Preview
expiry does not erase these files. Remove the disposable trial home after
inspecting it.
