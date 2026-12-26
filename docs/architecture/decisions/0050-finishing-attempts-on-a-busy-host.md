# 0050 — Let a finished attempt close on a busy host

**Status:** Proposed; implemented in the candidate · **Date:** 2026-12-26

## Context

[0049](0049-worker-start-before-claim.md) stopped a slow worker start from
leaving an uncertain attempt. The other end of an attempt had the same
problem. The host gave each of these steps five seconds:

- the runner's wait for the host to accept a frame;
- delivery of a helper's result to the handler;
- the runner's close after its terminal frame;
- the exit of the one-shot worker after a closed transcript; and
- the disappearance of a helper's process group after its command ended.

A host that is swapping or waiting for its disk can take longer. The work had
already succeeded, but its result was discarded and the attempt became
uncertain. For the last two steps the coordinator session closed as well.

These limits exist to stop a wait that will never end. They should not
measure the host.

## Decision

Allow 60 seconds for each of these steps.

Keep five seconds for a stop that the host forces: after a cancellation, an
expired deadline, an expired drain or a transport failure. This includes a
handler that cooperates and closes its own transcript, and the adapter's
`forceTerminate` call. A resident drains for 30 seconds and the systemd unit
stops it after 45, so a forced stop has to fit in what remains.

An interruption during a helper's exit brings that limit forward to at most
five seconds, since its result can no longer be delivered. An interruption
after the host accepted a terminal frame changes nothing. The result stands
and is committed even after the drain expires, once the worker exits. Cutting
that wait short would discard it.

A helper that exceeds its own `timeoutMs` or output limit has not been
interrupted. Its handler still receives the failure and may continue, so its
group gets 60 seconds to disappear.

What counts as proof does not change. Evidence is withheld until the worker
exits. A group is absent only after `ESRCH`. An exit that cannot be confirmed
still fences the coordinator and keeps the scratch.

## Consequences

A worker or helper that never exits is reported after 60 seconds instead of
five. The limits are separate, so one attempt can use several of them. The
resident is serial, and other work waits for that time too. If a drain
expires while an accepted result waits for its worker, the service manager
may kill the resident first. The attempt is then recovered as uncertain, as
it would have been before.

Manual activities and prepared source attempts share these limits. So do
attempts on a [trusted node](../../guides/trusted-node-proof.md), but their
connection still ends after 30 seconds in total.

Not covered: forced stops on a busy host, the cancellation grace, and the
five seconds a [supervised replacement](0046-supervised-local-resident-replacement.md)
gives the previous helper group. Existing blocked attempts still need
reconciliation or retirement.
