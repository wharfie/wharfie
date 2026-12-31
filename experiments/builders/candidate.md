# Try a native check on a named host

This evaluation kit checks the included `count-words` app (protocol 1)
or a separately registered Marginal `mi` binary (protocol 2).
It checks uncommitted Rust edits for Linux x64. Bring a dedicated Linux
worker and an SSH key. The author needs only the native client and system
OpenSSH. The worker runs Python and Docker.

## Get the matching files

Choose a trusted commit in the **Builder native candidate** Actions
workflow. Download its `wharfie-builder-COMMIT` artifact, not the staging
artifacts. Unzip it into a new directory and work there. Compare the digest
of `SHA256SUMS` with the candidate job summary, verify the files, and check
the source commit in `builder-candidate.json` before installation.

```sh
# Apple silicon macOS
shasum -a 256 SHA256SUMS
shasum -a 256 -c SHA256SUMS
```

```sh
# Linux x64
sha256sum SHA256SUMS
sha256sum -c SHA256SUMS
```

This is a CI build, not a notarized Mac distribution or an npm release.
The tested platforms are macOS 15 on Apple silicon and Ubuntu 24.04 on
x86-64. Install the matching binary in a new private directory:

```sh
case "$(uname -sm)" in
  'Darwin arm64') target=aarch64-apple-darwin ;;
  'Linux x86_64') target=x86_64-unknown-linux-gnu ;;
  *) echo 'Unsupported client platform' >&2; exit 1 ;;
esac
mkdir -m 700 "$HOME/forge-trial"
builder="$HOME/forge-trial/wharfie-builder"
install -m 755 "wharfie-builder-$target" "$builder"
"$builder" --version
tar -xzf count-words.tar.gz -C "$HOME/forge-trial"
```

## Pair once

On the Linux host verify the download, then run `tar -xzf wharfie-builder-host.tar.gz`
in a new directory. Use `hostChecksumsSha256` from the verified
`builder-candidate.json` as `TRUSTED_SUMS_SHA256` for the inner kit.
Follow `wharfie-builder-host/README.md` to prepare the locked image, start the
supervisor and authorize the controller's **public** key for the forced
command. Ask the operator for the exported `forge.json` and verify the
server's Ed25519 fingerprint independently. Keep your SSH identity on the
laptop. Use a noninteractive key; the client does not use an SSH agent
or aliases from your SSH config.

```sh
"$builder" host import forge --profile "$HOME/forge.json" --identity "$HOME/.ssh/forge"
"$builder" host probe forge
```

## Check an edit

```sh
cd "$HOME/forge-trial/count-words"
"$builder" ssh plan check --host forge --json
```

Review the local plan. Only the explicit `ssh check` below submits source.
For a deliberate compiler error, edit `src/main.rs` and change `words.len()`
to `words.lun()`. Use a new ID for each change.

```sh
"$builder" ssh check --host forge --submission edit-1
```

Expect E0599 in `src/main.rs` and exit 2. Restore `words.len()` and run:

```sh
"$builder" ssh check --host forge --submission edit-2
```

Expect exit 0 with a successful check. To require an exact preview add
`--plan DIGEST` using the digest of a new `ssh plan check` **after** the
edit. Plans expire after ten minutes. Commands such as `check --host`
without the `ssh` subcommand use the old local recorder.

After a disconnect, use the same account, private state and original ID
from any directory. Inspect before retrying; `unknown` does not prove the
job never started. To stop an outstanding check, repeat cancellation if
the reply was lost and inspect until settled:

```sh
"$builder" ssh inspect --submission edit-2
"$builder" ssh cancel --submission edit-2
```

Keep the original binary, profile and job state through recovery. Install
an upgrade alongside the old binary and re-run the probe. Use the old
installation for outstanding IDs if the new one is incompatible.

## Use with Marginal

Use a `mi` version whose help lists `builder`. The `count-words` trial needs
a standalone Git repository with the starter files tracked. For `mi` itself,
the operator must prepare and register a **different** service with
`--marginal DIR` as described in the host kit. Only the two approved Cargo
files go into `DIR`. A change to either requires fresh registration.

Choose a separate private HOME outside the repository for this pairing.
Substitute the registered service name for `forge` throughout. Run from a
clean Git repository:

```sh
paired="$HOME/forge-trial/paired"
mkdir -m 700 "$paired"
HOME="$paired" "$builder" host import forge --profile "$HOME/forge.json" --identity "$HOME/.ssh/forge"
HOME="$paired" "$builder" host probe forge --json
mi builder preview "$builder" "$paired" forge
```

Review the paths, destination and limits first. `mi builder enable "$builder"
"$paired" forge DIGEST` authorizes a baseline upload and future checks at
those paths. Use the preview's actual digest. Only a successful baseline
activates the grant. The slot driver gives eligible cooperative reviewers
`mi builder-check`; it also checks the proposed patch. Use `mi builder check`
for a clean combined commit. Inspect `mi builder status`, `mi builder disable`
to stop using the grant and `mi builder reconcile` to settle uncertain jobs.
These are Linux dev checks; they do not run tests, link a deployable app
or provision infrastructure.
