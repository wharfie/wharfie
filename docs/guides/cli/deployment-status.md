# Check deployment status

[CLI and runtime reference](../cli-reference.md) · Node host

Use a self-deployable executable for the same app and the instance ID
from [deployment apply](deployment.md). To inspect the current deployment:

```text
<app> wharfie deployment status --deployment-instance <id> [--data-root <absolute>] [--json]
```

Status is read-only, but starts from one exact durable deployment journal
instead of desired input. It derives the provider and scope from that journal,
joins it with an exact provider observation and the pinned guest's packaged
`service status`, and reports one current disposition. Status accepts no
`--provider`, `--region`, or `--location`; use the same `--data-root` used for
apply. It creates no missing local state and mutates neither cloud resources
nor the guest. Its authority is bound to the embedded app identity, not to the
outer SEA's current revision, so a newer SEA for the same application can
inspect an older journal-bound deployment.

Compare `journal.phase`, `providerState.status` and `guest.state` in the
JSON response. Check `nextAction` before taking any recovery step. If a
release switch was interrupted, follow the [remote recovery procedure](../remote-recovery.md).
For destruction, [verify the incarnation](deployment.md#confirm-cloud-data-loss)
before confirming data loss.
