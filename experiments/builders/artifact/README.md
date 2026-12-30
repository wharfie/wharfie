# Receiving a linked fixture

This is the receiving boundary for #367. [Named builds](../remote.md) supply
an actual supervisor receipt and stream over pinned SSH. Separately, the
[local hosted proof](../../../.github/workflows/builder-artifact.yml)
builds a Linux x64 glibc 2.39 fixture with Rust/Cargo 1.100.1 and GCC
13.3.0. It models an immutable supervisor receipt with an in-memory stream
and a synthetic image identifier derived from the runner version. No
artifact or source is uploaded. A Cargo check cannot supply this receipt.

`receive` takes a bounded binary stream, exact expected build identity and
a trusted lookup of the winning receipt. The supervisor must permanently
exclude a cancelled attempt from winning and authorize only the selected
release binary. A missing, stale or expired receipt fails the transfer.
The caller owns the private destination directory and the transfer deadline.
The receiver checks the digest, ELF target, entry and loader, then atomically
links the file without replacing a previous download. It never executes it.

The local hosted test executes the moved fixture with an empty search path
and a fresh data root. It checks ordinary arguments, durable output,
replay and the resident revision computed from the actual executable and the
fixture's embedded manifest. The job prints both digests after a clean second
link. It also checks and links a copy with an invalid embedded manifest and
requires the resident to reject it. The receipt is not application verification.

The [worker workflow](../../../.github/workflows/builder-worker.yml) also
transfers **only the SSH-downloaded public fixture** as a one-day Actions
artifact. The first job passes the winning receipt's SHA-256 separately.
On a second runner, [recipient.py](recipient.py) checks the file against
that digest before execution and again inside a clean, offline Ubuntu 24.04
container. Only the binary is mounted. The target has no source, Node,
Cargo or builder state. The same CLI, revision and paused replay assertions
run there. This tests the received copy, not a second download after
revocation. The Actions artifact is not a release or a signed receipt.

The controller and SSH host still share the first runner. A real named-host
trial needs an approved image and independent laptop, and repeat-link
measurements on that host. CodeBuild only supports the check recipe.
