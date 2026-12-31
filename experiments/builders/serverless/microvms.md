# Lambda MicroVMs as a second check provider

**Decision (2026-12-31): keep the SSH pilot on Hetzner.** A Lambda MicroVM
is a plausible runner for sparse, isolated checks, but is not a compatible
replacement for the supervisor. This is a design and price comparison only.
There has been no account access, live AWS trial or change to the
[serverless gate](README.md).

## What crosses the provider boundary

The [image contract](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html)
supports x86-64 on base image version 3 or later. Require it explicitly:
ARM64 is the default. A 4 GB / 2 vCPU baseline can reach 16 GB / 8 vCPU,
with 64 GB disk. Peak is not reserved capacity. Measure concurrent checks
before promising two slots. Start with one isolated VM per check.

- Bake only the approved toolchain, public dependencies and synthetic entry
  point. Start with a clean snapshot, never a live worker ledger, private
  source or credentials. The current host assumes Docker, a stable engine
  identity, writable local SQLite and systemd. A Dockerfile image build does
  not establish nested engine support or equivalent sandboxing.
- Replace SSH with a narrow authenticated
  [HTTPS adapter](https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html).
  The operator, not the compiler or reviewer, should own provisioning and
  cancellation. Bind the VM ID, exact image version and project registration
  to every attempt and receipt. Prove deny-by-default compiler egress and
  lack of access to runtime credentials; default outbound access is public.
- Keep the durable ledger and receipts outside the VM. The
  [8-hour maximum lifespan](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html)
  includes suspension, shorter than the 24-hour evidence window. Fence lost
  sends, track cancellation by original ID and require stop evidence before
  releasing capacity. An expired endpoint is not proof of settlement.
- Suspend only after verified cleanup. A suspended VM retains memory and
  disk, including any surviving source. Revalidate identity and reconnect
  on resume. Do not share a snapshot containing user data across grants.

## Cost sensitivity, not measured performance

The [US East (N. Virginia) public price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/us-east-1/index.json)
lists x86 CPU at $0.0000326557/vCPU-second and memory at
$0.0000043235/GB-second. [Billing](https://aws.amazon.com/lambda/pricing/)
charges the running baseline plus active resources above it. Snapshot reads
are $0.0015467699/GB, writes $0.0037977138/GB, storage $0.0001111111/GB-hour.
Image storage has a one-week minimum.

| Hypothetical usage | USD |
| --- | ---: |
| One hour running at 2 vCPU / 4 GB | 0.2974 |
| One minute consuming 4 vCPU / 8 GB | 0.0099 |
| Ten minutes consuming 8 vCPU / 16 GB | 0.1983 |
| Launch from a 4 GB image | 0.0062 |
| Suspend and resume 4 GB once, before storage | 0.0214 |
| Store 4 GB for 720 hours | 0.3200 |

A 4 GB save/restore alone costs about 4.3 minutes at the 2 vCPU baseline.
Actual snapshot bytes include disk and memory, not just the source bundle.
Twenty ten-minute peak sessions with one 4 GB launch each and a month of
image storage would cost about $4.41 before transfer, logging, storage of
receipts and other services. These are scenarios, not a predicted bill.
For Hetzner compare **actual rounded hours including retention**, not just
time spent compiling. Separate the ledger first if short-lived compute is
the goal.

Before live evaluation, require the roadmap approvals and a separately
authorized account. Use public fixtures, inject a disconnect and a lost
launch response, verify no retained source, and measure queue, launch, first
diagnostic, completion, snapshot I/O and total charges per useful edit against
the [same targets](../latency/README.md#exact-targets).
