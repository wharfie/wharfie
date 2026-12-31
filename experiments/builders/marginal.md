# Remote Rust checks for Marginal reviewers

**Design proposal, not installed behavior.** Keep the agents and Git on
the author's machine. Move compilation and eventually tests to a named
Linux worker. The author sets up one project once, then asks Marginal for
parallel work as usual. The builder adds only a native `wharfie-builder`
binary and system OpenSSH to the laptop. No local Cargo, Docker, Node,
Python, repository scripts or persistent builder daemon required.

Today the [candidate](candidate.md) checks only the locked `count-words`
fixture over SSH. Marginal provides no builder capability. Keep protocol
1, existing offline commands and unconfigured reviews unchanged. Build on
the [registered-project plan](native-client-plan.md) rather than adding
arbitrary remote shell access.

## What the agent sees

For an enabled project the reviewer edits its private checkout, calls
`builder-check` with no path or flags, fixes a reported `src/...` error,
checks again and commits. Other reviewers work independently. Marginal's
live cards show queued, running, diagnostics count, passed or unresolved
under the right reviewer. Per-slot results go back to that agent. The
host can inspect the checks behind each patch and recheck the integrated
tree. A successful check doesn't mean tests passed or the review succeeded.

Start with check, status and cancel. Add `builder-test` for a qualified
test recipe, then consider build and verified download separately. Never
run a downloaded Linux executable on the laptop.

## One-time setup and dispatch

1. A trusted operator prepares an offline image from reviewed, locked
   public dependency metadata, qualifies the recipe, and exports a pinned
   project profile. Use a single-operator host, fresh containers, private
   targets and optionally read-only dependency seeds. No AWS requirement.
2. The author pairs the native client as in the candidate guide and opts
   a repository into that project, host and bounded set of recipes in
   private Marginal configuration. Preview eligible files, exclusions,
   destination, limits and costs before granting automatic submission
   of future in-scope edits. Disable the grant to stop new work.
3. Marginal resolves the grant at dispatch. For eligible slots only, change
   the local-only brief to allow the named builder tools for checks. Keep
   other external services, delegation and publication forbidden. Don't
   silently compile locally, redirect jobs or bypass a failed check.
4. Launch a slot-scoped native MCP adapter with the reviewer. Marginal
   binds it to the actual detached checkout, run, slot, approved profile
   and deadline. No model-provided paths, credentials, hosts, command
   lines or other reviewers' IDs. Keep SSH state outside the checkout.
   Revalidate the grant, profile and source before upload. Return bounded
   structured diagnostics, never raw logs or source on cards.

## Work and recovery

Use a private durable mapping from run, slot, edit and recipe to a fresh
submission ID and immutable snapshot. Keep the local plan digest distinct
from the remote request digest. Record intent before sending; exact retries
recover the same ID. Store the matching remote attempt and final evidence.
Only a live, certified receipt for the exact job can attest a result. Use
the [client's exit contract](client/README.md): distinguish compile errors,
refusal and unresolved work. Mark diagnostics stale after further edits.

Start with one job per reviewer, a bounded queue for the named host and
explicit limits on time, bytes and spend. Handle capacity without flooding
the worker. Propagate slot cancellation and timeouts to the builder, fence
late submissions, reconcile unknowns by ID across restarts, and retain
control access until settlement. A lost reply isn't permission to run
again. Show unresolved jobs to the host even after a reviewer exits.

## Acceptance

First exercise the installed integration against the fixture, then make
Marginal itself the first real consumer. Expand the registered-project
format to cover its Rust binary and required files. General workspaces
can follow. Qualify tests separately because running project code needs
stronger isolation and an offline test environment.

Use three concurrent reviewers, one deliberately bad edit and a clean fix.
Verify correct attribution, contention, dropped replies, cancellation,
restart, stale diagnostics, clean checkout removal and a final recheck.
Compare local and remote runs for wall time, laptop CPU and memory, bytes,
queueing and cost per useful edit on a separate host. Keep scheduling across
machines and warm leases conditional on measurements.
