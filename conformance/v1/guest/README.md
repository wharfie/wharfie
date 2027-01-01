# Remote guest v1 · proposed optional profile

[#509](https://github.com/wharfie/wharfie/issues/509) tests what an external
controller can conclude from **one** guest exchange. Run from the repository
root with Python 3.10+ and its standard library on POSIX:

```sh
python3 -BES conformance/v1/guest/test_guest.py -v Positive Refusals Mutants
```

[Cases](test_guest.py) pin the inputs, complete replies and permitted changes.
The [judge](client.py) sends bytes once, checks against those answers and
reports only fixed failure names. The [double](peer.py) owns all decisions.
Each installation is disposable and in memory. Only the fixture can inject
loss, change physical observations or count transitions. No sockets, services,
engine imports, private database reads or generated answers.

## One exchange

One UTF-8 JSON object each way, **4,096 bytes each** including whitespace.
Reject duplicate keys at any depth, missing/extra fields, wrong types, unsupported
versions, non-finite or fractional numbers, trailing documents and truncation.
Object order is immaterial. The examples use only positive integers for counters
and versions; booleans are distinct. All names below are required unless a
variant replaces them. `v` is the integer `1`; `requestId` matches
`[a-z][a-z0-9-]{0,31}`. Use fresh IDs for reads and retain the exact original
mutation, including its ID, before sending.

- **Scope** is `{appId, engine, target, deploymentInstanceId, incarnationId,
  storeId}` from one pinned installation. **Release** is `{revisionId, artifactId}`
  in that scope. The fixture uses short public references and trusted byte
  pairs, independent of requests. A matching revision alone cannot select
  another artifact. Recheck installed bytes against the record; never rebuild.
- **Inspection** is `{scope, selected, retained, rollbackEnabled, selection,
  admission, closedBy, unfinished, worker, authority, pending}`. `selected` and
  nullable `retained` are releases; `selection` and `admission` are monotonic
  generations. `closedBy` is the managed drain ID or null. `rollbackEnabled`
  and `unfinished` are booleans. `worker` is `live`, `stopped` or `unknown`.
  `authority` is `{coordinatorId, authorityRef, epoch, version, status}` with
  `active` or `released` status. The public reference and version identify the
  complete predecessor in this store, never a writer token. `pending` is null
  or `{requestId, phase}` with phase `taken`, `staged` or `selected`.

| Request: `{v, op, requestId}` plus | Guest rule | Success |
| --- | --- | --- |
| `inspect`: `scope, selected` | Read exact installation and selection, even with a stopped worker. | `observed`, no receipt |
| `inspect`: `scope, lookup` | Read the receipt for the **whole original mutation** in `lookup`, even after selection changes. | `readback` |
| `takeover`: `inspection, coordinatorId, confirm` | Require explicit `true`, fresh temporary `recovery-[a-z0-9]{1,23}`, stopped owner, active predecessor and open admission. Advance one epoch and release that successor only. | `released` |
| `drain`: `inspection, direction, target` | Pin `update` or `rollback` and its exact release; close admission on the live worker. Accepted work may finish. | `paused`, not proof of quiescence |
| `update` or `rollback`: `inspection, target` | Require that exact drain, settled work, stopped worker, released authority and verified pair. Select, activate under a new epoch and reopen only this pause. | `updated` or `rolled-back` |

New writes compare the **entire** inspection against current guest facts at
the transition. Only the exact live owner of a busy managed drain can finish
and release it. A stopped worker can still hold active authority, even with
no work left (`authority-held`). Closed admission blocks takeover
(`admission-closed`), separately from a released predecessor (`not-active`).
An update enables one rollback to the retained release. A
rollback consumes that option; replay cannot switch back or undo data. See
[#187](https://github.com/wharfie/wharfie/issues/187) and
[#132](https://github.com/wharfie/wharfie/issues/132).

## Evidence and refusal

Success is `{v, replyTo, mode, current, selectedBytes, receipt}`. `replyTo` is
the lowercase SHA-256 hex of the exact request bytes, for correlation only.
`current` reports the guest's current **selection** and owner. `selectedBytes`
is `verified` on `observed` and `committed` only. `readback` and `replay`
report `unchecked`: exact history and pending refusals survive byte drift.
Fresh inspection and new writes still require verified selected bytes.
A mutation returns `mode: committed`; an exact duplicate
returns `replay` without writing. Both and `readback` return the same immutable
`{request, outcome, epoch, selection}` at decision time. `observed` returns
`receipt: null`. A request ID belongs to the installation across operations
and revisions; changed intent conflicts. Historical success grants no authority.

Refusal is **only** `{v, replyTo, error}` with a fixed reason from the cases
(`replyTo: null` for oversized input). The judge discards peer stdout/stderr
and rejects noise (`noisy-peer`) and unexpected exceptions (`peer-error`)
without quoting them. No private fences, inputs, credentials, paths, parser
messages or raw diagnostics. A missing, oversized, ambiguous,
malformed or mismatched reply cannot settle anything. Stop. Preserve the
request and use a separate read-only lookup. `unresolved` proves neither
absence nor permission to resend. `interrupted-takeover` (acquired but not
released) and `interrupted-switch` (before or after selection) block new
writes. Never infer death, refresh consent, restart the old owner, retry a
write or reverse direction from silence. See the lost-reply cuts in
[#420](https://github.com/wharfie/wharfie/issues/420).

## Limits

Only the single-threaded, disposable fixture redirects process-wide stdout
and stderr. During one send a bounded, nonblocking pipe catches writes to
descriptors 1 and 2, including loggers bound before the call. Output takes
precedence (`noisy-peer`); a silent `SystemExit` yields `peer-error`.
A child process checks external silence and restoration of both channels.

The existing [recovery command](../../../docs/guides/remote-recovery.md)
can finish a temporary takeover on explicit repeat and supports
[guarded recovery during a pending drain](../../../docs/guides/remote-recovery.md#recover-a-source-killed-during-a-pending-drain).
This proposal refuses even the exact resend at `taken` and leaves a crashed
drain closed. Both repairs need a separate proof under
[#498](https://github.com/wharfie/wharfie/issues/498).

The [core operators](https://github.com/wharfie/wharfie/issues/484) and
same-engine lifecycle are dependencies. This profile defines no local CLI,
identity scheme or transport. Rust and Blood are fixture labels. Durable
CAS, crash recovery, pending-transition repair, service supervision, reader
and backup compatibility, verified packages, authenticated host binding and
redaction on real commands need candidate proofs. [#498](https://github.com/wharfie/wharfie/issues/498)
remains gated on [#497](https://github.com/wharfie/wharfie/issues/497).
Controller operation does not prove self-deployment, live acceptance or soak.
