# Blood offline probes

The [Linux build](build.sh) produces a separate `probe` executable for
the [instrumented judge](../../../conformance/v1/driver/ENGINE.md).
Only that package contains the mutation functions and enables SQLite's
`sqlite_dbpage` virtual table. Neither operator, the reader nor the
verifier accepts these commands. Keep the binary and every response
private. The stored start includes the original fencing token.

`decode`, `canonical` and `identity-rows` use the [stage vector
consumer](../stage/probe/rows.blood) on one framed input through EOF.
For physical probes the judge first stops all writers and copies the
private database. Use only fresh, disposable directories beside `stage`:
`link-copy`, `completed-copy` and `unreleased-copy`. The probe refuses the
source `root`, checks the descriptor pin and both staged files, and opens
the bound `blood.m1.3` copy with the normal catalog and membership checks.
The directory names are an accident prevention measure. Keep the whole
exercise isolated from retained data.

* `mutate TRIAL` requires a verified single run at head 8, or head 3 for
  the two start controls. It applies one change in a writer transaction.
  The three replacement links come from the staged descriptor. A changed
  wire body keeps the original framed start; missing protocol truncates
  the transcript just after that start. Neither edit updates the seals.
* `stored-link TRIAL` returns one framed string. `stored-facts TRIAL`
  returns one framed array. Both use a query-only snapshot and read
  physical fields without replay. Capture is the first inserted attempt
  and settlement. The attempt projection is separate from the exit and
  transcript so a missing exit or changed link leaves other facts intact.
* For `duplicate-receipt` the two uniqueness constraints make a normal
  insert impossible. On a one-cell leaf with an inline payload, the probe
  copies the complete cell under rowid 2 and leaves the indexes unchanged.
  A table scan exposes two identical receipts. The ordinary reader's
  integrity check must reject that copy. Other page shapes fail closed.

[Operator tests](tests/operator.py) inspect both rows through a second
SQLite implementation, check source refusal and run the judge's identity
and corruption cases. The [workflow](../../../.github/workflows/blood-portable.yml)
also exercises both staged builds. Complete `root-01` qualification needs
the same-mode Rust operator and verified foreign inputs in #500.
