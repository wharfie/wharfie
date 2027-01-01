# Try the experimental deployment lifecycle

[CLI and runtime reference](../cli-reference.md) · Node host

Build an application with `wharfie app package --self-deployable` to run
these AWS and Hetzner deployment commands through its executable. This remains
an experimental operator surface. v0.0.20 includes `update --drain` and
`deployment rollback` but had [hosted checks only](../recipient-preview.md#release-evidence),
with no live AWS or Hetzner checks. Use a new deployment.

```text
<app> wharfie deployment preview --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment preview --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment apply --deployment <logical-id> --provider aws --region <region> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<app> wharfie deployment apply --deployment <logical-id> --provider hetzner --location <name> --allow-ssh-from <ipv4/32>... [--data-root <absolute>] [--json]
<next-app> wharfie deployment update --deployment-instance <id> [--data-root <absolute>] [--json] [--drain]
<app> wharfie deployment rollback --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment recover --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment exec --deployment-instance <id> [--data-root <absolute>] [-- <application argv...>]
<app> wharfie deployment coordinator inspect --deployment-instance <id> [--data-root <absolute>] [--json]
<app> wharfie deployment coordinator takeover --deployment-instance <id> [--data-root <absolute>] --inspection-file <local-path> --coordinator-id <stable-id> --request-id <stable-id> --confirm-authority-replacement [--json]
<app> wharfie deployment destroy --deployment-instance <id> --confirm-data-loss <incarnation-id> [--data-root <absolute>] [--json]
```

The command authenticates its embedded revision and Linux deployment SEA,
creates the fixed small single-node systemd-user intent, and applies or
recovers it through durable local authority. Repeat `--allow-ssh-from` for each
operator IPv4 `/32`. AWS preview/apply requires `--region`; Hetzner
preview/apply requires `--location`. Supplying the other provider's selector is
rejected.

Credentials are never CLI arguments. AWS uses the ordinary credential chain;
Hetzner reads `HCLOUD_TOKEN` from the ambient process. Receipts and human
output omit credentials. Use a dedicated Hetzner project for this preview
because its token is project-wide.

**Deployment lock upgrades.** Controllers built from this checkout take two
kernel locks for the entire operation, keyed by the deployment instance ID
across users and data roots in the same host network namespace:

- v2 uses a Linux abstract socket, or loopback TCP port 16384–32767 on
  macOS and Windows, below their default ephemeral ranges.
- v1 still reserves the original loopback TCP port (49152–65535) so that
  v1-only executables are excluded. Those are any built with Wharfie v0.0.18
  or earlier. v0.0.19 is the first release that takes both locks.

Both are released on process exit. If either address is busy, the command
stops. The error names the lock (`current (v2)` or `legacy (v1)`), its address
and a read-only command that lists the holder:

| Controller | TCP port                            | v2 socket                                      |
| ---------- | ----------------------------------- | ---------------------------------------------- |
| Linux      | `sudo ss -tanp 'sport = :<port>'`   | `sudo ss -xap \| grep -F '@wharfie-lock-<id>'` |
| macOS      | `sudo lsof -nP -iTCP:<port>`        | Not used                                       |
| Windows    | `netstat -ano \| findstr ":<port>"` | Not used                                       |

Run it on the controller's host, inside the same container if there is one,
and omit `sudo` if you are already root. The holder has `<port>` as its
local port; ignore connections to that port on
another host. Without `ss`, `/proc/net/unix` still shows whether the v2 socket
is held, but not by which process.

If the holder is a Wharfie command, let it finish. Otherwise wait for the
port to become free or reconfigure the other program. An empty
result means the address may already be free, so retry.

An unrelated program can still block this transition release on the old
ephemeral port. Wharfie does not try to identify the holder or continue
without v1: even a known unrelated listener could exit and let an older
controller start mid-operation. There is no bypass.

A future v2-only controller can run alongside these dual-lock controllers,
**never alongside v1-only ones**. Before dropping the v1 bind, require a
host-wide cutover: drain older commands and retire or fence every v1-only
controller across all accounts, including retained executables used for
recovery and automation. Upgrading the builder or waiting one release does
not establish that condition. Until it can be guaranteed, keep both locks.

Preview authenticates the same embedded desired state but never prepares the
data root, takes the operation lock, generates deployment secrets, or calls a
provider mutation. It performs only AWS identity/describe or Hetzner list
queries and a side-effect-free read of any existing local journal. The
redacted JSON receipt distinguishes referenced infrastructure from the three
managed resource roles and reports the semantic steps apply would evaluate.
It is a point-in-time diagnostic: apply re-plans provider state and persists
its exact generated identities before mutation. AWS reports its exact
account/partition/region scope; Hetzner validates its project-scoped token but
the API does not expose the project identity.

[Check deployment status](deployment-status.md) against the journal after apply.

For a busy guest, see [graceful updates](../graceful-updates.md) for
`deployment update --drain` and the recovery commands.
During a pending drain, `deployment coordinator takeover` requires a
guard-capable installed source, including for legacy journals.
`service status --retained-transition` alone is insufficient. If the source
rejects the guard, preserve the journal and follow the
[pending-drain recovery procedure](../remote-recovery.md#recover-a-source-killed-during-a-pending-drain).

Invoke `deployment update` through the new SEA. Its authenticated embedded
Linux payload is the only new release authority; provider, placement, machine,
access, mode, and deployment identity remain journal-bound. Invoke
`deployment recover` after interruption. The target SEA resumes a pending
update, while the committed-current SEA can reconverge current and abandon a
failed target before a later update. A third release cannot replace an
unresolved transition. `deployment exec` runs only the committed current
artifact and fails closed if the guest advanced before local settlement. Its
argv may be ordinary application arguments or the artifact's reserved
`wharfie ...` operator namespace; it is not a remote shell.
It relays confirmed exit statuses 0–254. SSH also uses 255 for transport
failure, so even a genuine application exit 255 is treated as unconfirmed:
the controller exits 1 and withholds partial output. Inspect the run and
any external effects before retrying a command that may have executed.

`deployment rollback` selects the one prior release retained by a settled
deployment. It verifies that release on the pinned guest without a local copy
of the previous executable. After `deployment update --drain`, rollback
automatically hands admission and schedule progress back to the retained
revision. Use `deployment recover` for a pending rollback.
Repeating rollback after success verifies the same release until the next
update settles. See [remote recovery](../remote-recovery.md#roll-back-a-settled-deployment).

Destroy authenticates only the embedded app identity and uses the exact
deployment instance plus durable local authority without decoding the large
embedded Linux payload. The journal supplies the provider and the AWS region
or Hetzner location selected by apply. Destroy therefore accepts no provider,
region, or location selector; pass the same `--data-root` used for apply if the
default stable root is not being used.

This experimental slice assumes provider networking already exists. AWS needs
one available default VPC with a usable default subnet that assigns public IPv4
addresses, has address and instance-type capacity, and has working internet
route, gateway, and network-ACL evidence. Hetzner uses its public network in
the selected location; Wharfie does not create a private network.

## Confirm cloud data loss

**Destroy permanently deletes the node's root disk, including application
data, workflow history and control state.** It does not back up data or
retain a separate application volume. If you need the data, keep the node
and the controller journal. The node can continue to incur charges.

Since v0.0.19, destroy treats every root as potentially nonempty, even
after an interrupted apply. It refuses to start without confirmation. Get
`journal.incarnationId` from `deployment status --json` or the local refusal
message if the guest is unavailable. Check the deployment, then pass that
value to `--confirm-data-loss`. The `--deployment-instance` ID identifies a
placement; it cannot confirm deletion of a specific host. Older binaries
such as v0.0.17 lack this guard.

Wharfie records the purge decision before provider mutation. Keep the same
controller data root. Repeat the confirmed command after interruption, or
use `deployment recover` once the decision is recorded. A legacy `destroying`
journal without that decision requires the confirmed command. A completed
destroy needs no further confirmation.

AWS removes the owned EC2 instance, its encrypted root EBS volume (including
an owned root left behind by termination) and security group. Hetzner removes
the server with its disk, Primary IPv4 and firewall. Confirmation never
overrides ownership checks or authorizes cleanup of other disks or external
network resources. Resolve conflicting ownership or unsafe attachments before
retrying. Verify absence independently in the provider account.

Packaged `deployment inspect` and `deployment reconcile` are not exposed yet.
For a crashed cloud resident, use the [remote recovery procedure](../remote-recovery.md).
Focused automated tests cover both provider coordinators. On earlier builds, AWS
completed a live packaged apply/activate/adopt/restart/destroy slice with
independently verified cleanup in `us-east-2` on 2026-07-29. Hetzner completed
the equivalent live slice in `fsn1`, including second-process adoption without
replacement and independently verified cleanup.
