# Reconcile an uncertain effect

[CLI and runtime reference](../cli-reference.md) · Node host

```bash
wharfie ops reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped
<app> wharfie reconcile-effect --run-id <run-id> --effect-id <effect-id> --reconciliation-id <stable-id> --confirm-runner-stopped
```

`reconcile-effect` is distinct from [transcript-backed `reconcile`](recovery.md). It requires
the exact `--run-id`, `--effect-id`, a stable `--reconciliation-id`, and
`--confirm-runner-stopped`. Reuse the same reconciliation ID and exact request
after a lost response; exact replay returns the retained status with
`changed: false` instead of repeating destination or ledger work. Both source
and packaged forms require the held app-scoped LMDB local-owner protocol and
refuse to race a live resident session or prior runner. This is a trusted local
operator boundary, not remote coordinator routing.

The finite reconciliation catalog either recovers a late verifier-backed
positive receipt or atomically installs a permanent `NOT_APPLIED` destination
finalization that fences the original destination effect ID. It does not accept
an operator-selected status, load application source, or redispatch the effect.
The enclosing run and invocation remain `BLOCKED` / `UNCERTAIN`, and the
abandoned physical attempt remains unchanged. Human and `--json` output are
redacted to safe lifecycle state plus the reconciliation ID, effect ID,
resulting status, and `changed` flag; requests, values, destinations, store
identity, receipts, finalizations, evidence, private reason text, and fencing
material remain hidden.

After an exact application-state V2 effect has been verified permanently
`NOT_APPLIED`, a trusted local operator can authorize and run its one finite
causally linked successor:

```sh
wharfie ops retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped
```

The packaged equivalent is:

```sh
<app> wharfie retry-effect --run-id <run-id> --effect-id <effect-id> --successor-id <stable-id> --confirm-runner-stopped
```

Both forms accept an optional private `--reason <text>` and redacted `--json`
output. Reuse the exact source run, effect, successor ID, actor, and reason
after a lost response. Exact replay returns or advances the one retained target;
it cannot authorize a sibling or enter an already-started adapter again.

The successor receives fresh run, invocation, attempt, effect, destination,
and fence identities through a dedicated effect-only lifecycle. It never
redispatches the abandoned authored activity, and the source remains `BLOCKED`
/ `UNCERTAIN` even when the target completes. This is only the finite
application-state V2 `put-if-absent` retry policy; it is not generic handler
retry or compensation.
