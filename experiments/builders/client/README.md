# Record an application check without contacting a builder

This is the native **recording client** for [#362](https://github.com/wharfie/wharfie/issues/362).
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
1.100.1:

```sh
cargo test --locked
cargo build --locked --release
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
