# Run a batch that can stop and resume

`runResumableBatch` and `createFileBatchStore` are in the development checkout,
not the published v0.0.17 preview.

Use `runResumableBatch` to work through a queue you own, one item at a time,
within a time limit. It saves a checkpoint for each item, so the next pass
continues where the last one stopped, even if the process was killed.

It does not promise exactly-once effects. If a process dies after an effect but
before its checkpoint, only your destination knows what happened. The runner asks
it, and leaves the item alone when there is no clear answer.

## Example

This activity exports reports from the application's own database:

```js
import { DatabaseSync } from 'node:sqlite';
import { createFileBatchStore, runResumableBatch } from '@wharfie/wharfie/app';
import { archive, loadReport } from './archive.js';

const db = new DatabaseSync('/srv/reports/app.sqlite', { readOnly: true });
const nextReport = db.prepare(
  'SELECT id AS key, digest AS workId FROM reports WHERE id > ? ORDER BY id LIMIT 1',
);

export function exportReports(_input, runtime) {
  return runResumableBatch({
    store: createFileBatchStore('/srv/reports/checkpoints'),
    queue: 'report-export',
    maxItems: 100,
    totalBudgetMs: 60_000,
    itemBudgetMs: 10_000,
    signal: runtime.signal,

    next: ({ after }) => nextReport.get(after ?? '') ?? null,

    async perform({ key, workId, operationId, signal }) {
      const report = loadReport(db, key, workId);
      await archive.put(operationId, report, { signal });
    },

    // This archive keeps the first upload for an operation ID, so a repeated
    // upload is harmless.
    async verify({ operationId, signal }) {
      const found = await archive.has(operationId, { signal });
      return found ? 'committed' : 'safe-to-run';
    },
  });
}
```

It works the same in a source run, a packaged app and an ordinary script. In a
workflow step, set `timeoutMs` well above `totalBudgetMs`, so the pass can return
its counts before the host stops the activity.

## Callbacks

| Callback  | What it must do                                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `next`    | Return the first `{ key, workId }` whose key is after `after` in UTF-8 byte order, or `null`. SQLite's default order matches. |
| `perform` | Do the work. Resolve only once it is committed, and reject otherwise.                                                         |
| `verify`  | Optional. Look up `operationId` at the destination without changing anything.                                                 |

- `key` names an item for good. `workId` names its exact content, such as a
  digest. Have `perform` load the content that `workId` names, not just the latest.
- `operationId` is a hash of the queue, key and `workId`. It is the same on every
  attempt, so store it with the effect or use it as an idempotency key.
- Keys, work IDs and queue names are 1 to 512 bytes. Leave finished rows out of
  `next` if you can: a visit to a completed item still counts toward `maxItems`.

`verify` returns one of three answers:

- `committed`: the destination proves this exact work happened.
- `safe-to-run`: starting now cannot repeat it. Either the work is absent and no
  earlier attempt can still land, or the destination ignores a repeated
  `operationId`. A timed-out request may still arrive, so "not found" alone is
  not enough.
- `unknown`: anything else. An error or any other value counts as `unknown`.

## What happens to an item

1. The runner saves the item as started and moves the queue's position past it.
2. If you gave it `verify`, it calls that with phase `initial`, or `recovery` when
   an earlier effect may have happened. Only `safe-to-run` lets it continue.
3. It calls `perform`, then `verify` with phase `result`.
4. On `committed`, it saves the item as completed.

Without `verify`, a new item runs directly and completes when `perform` resolves
in time.

The position moves before the work starts, so a slow item, or one that kills the
process, goes to the back of the line. A pass visits each key at most once and
wraps around at the end of the queue.

## Read the result

The result is plain JSON with a `reason` and counts for that pass. It never holds
keys, work IDs, errors or content.

| `reason`                                | Meaning                                                               |
| --------------------------------------- | --------------------------------------------------------------------- |
| `exhausted`                             | Every key was visited once. Some may still be unfinished: see counts. |
| `item-limit`, `total-budget`, `aborted` | A limit or your signal ended the pass.                                |
| `unsettled`                             | A callback ignored its signal and may still be running.               |
| `busy`                                  | Another pass holds the queue.                                         |
| `store-conflict`                        | The store refused a checkpoint because this pass no longer holds it.  |

`visited` is the sum of these six counts:

| Count       | Meaning                                                   | What to do                     |
| ----------- | --------------------------------------------------------- | ------------------------------ |
| `completed` | Confirmed in this pass.                                   | Nothing.                       |
| `skipped`   | Completed by an earlier pass.                             | Nothing.                       |
| `deferred`  | No effect was started.                                    | Nothing. A later pass retries. |
| `uncertain` | An effect was started in this pass and is not confirmed.  | Run again: `verify` decides.   |
| `blocked`   | An earlier effect is still not confirmed, so nothing ran. | Add or fix `verify`.           |
| `changed`   | The key now has a different `workId`, so nothing ran.     | Give the new work a new key.   |

Three more counts overlap with those. `attempted` is how many effects were
started. `recovered` is the part of `completed` that `verify` proved without a new
effect. `timedOut` is the part of `deferred`, `uncertain` and `blocked` that ran
out of time. After `store-conflict`, an item whose outcome was refused counts as
`uncertain`, even if no effect was started.

To process new content for the same thing, put a version in the key, such as
`report-17@v2`. An item whose effect never started may change its `workId`
freely.

The runner discards errors from `perform` and `verify`, because they can hold
private data. Log what you need inside the callback. A `verify` that always fails
leaves new items `deferred` on every pass.

A pass rejects with a `BatchError` when `next` or the store fails. Its `message`,
`code` and `details` (the counts so far) are safe to record. Its `cause` is the
original error and may hold private data. An activity's recorded failure leaves
`cause` out, so catch the error inside the activity if you need it.

## Time limits and cancellation

- `itemBudgetMs` covers one item's `verify` and `perform` calls together.
  `totalBudgetMs` covers the whole pass.
- When time runs out or your signal aborts, the callback's `signal` aborts.
  Nothing can force a callback to stop.
- The runner then waits `settleGraceMs` (100 by default) for the callback to
  settle. If it does, the pass continues or ends as usual. If it doesn't, the pass
  returns `unsettled`.
- After `unsettled`, the queue stays held until that callback settles or its
  process or activity worker ends. Until then, other passes return `busy`, so its
  work never overlaps with a new attempt.
- Ending a process does not recall a request it already sent, or stop a child
  process it started. `verify` must allow for both.

`totalBudgetMs` is a cooperative limit. The runner waits for every store call,
including `acquire` and `release`, to settle even after the budget runs out.
A custom store that never settles can stall the pass indefinitely. A callback
that blocks the thread can also overrun the budget.

## The file store

`createFileBatchStore(directory)` keeps one SQLite file per queue. Create the
directory first, on a local macOS or Linux disk, with access only for its owner
(`chmod 700`). Network filesystems are not supported.

- **Access:** files are created with mode `0600`. A missing directory, or a
  directory or file that is a symbolic link, belongs to another user or is open to
  others, is refused (`batch-store-unsafe`). Links higher up in the path are not
  checked.
- **One pass at a time:** a kernel file lock covers other processes and other
  passes in the same process. The kernel drops it when its process ends, so a dead
  holder leaves no stale lock to clear. An item it was working on needs `verify`.
- **Process kill:** every saved checkpoint survives. One that was being written is
  either fully there or not there at all.
- **Power loss:** each checkpoint is flushed to the drive before the runner goes
  on (`synchronous=EXTRA`, plus `fullfsync` on macOS). It survives if the
  filesystem and drive honor that flush.
- **Damage:** each time a pass opens a queue, it checks the file's structure and
  a checksum covering the cursor and all checkpoint keys. A missing or renamed
  checkpoint stops the pass before selection. Each checkpoint's contents are
  checked when read. Detected damage, including an emptied file, is refused
  (`batch-store-corrupt`). To start over, move the file away together with any
  `-journal` file beside it.

Earlier development files without the checkpoint key checksum are also refused.
Their remaining rows cannot prove that no checkpoints were lost.

Checksums catch accidents, not a deliberate edit. Nothing can detect a deleted
file or an older copy put back in its place: the items it has forgotten count as
new. With `verify` they are checked first. Without it they run again.

Don't open these files from your own code while a pass runs in the same process.
Closing them again can drop the lock.

Completed checkpoints are kept, and the opening checks get slower as a file
grows. When a queue is retired, delete its directory.

## Use your own store

You can keep checkpoints in your own database by passing a `BatchStore`:

```ts
interface BatchStore {
  acquire(queue: string): BatchLease | null | Promise<BatchLease | null>;
}
```

The lease has `after`, `read`, `compareAndSet` and `release`. The type
declarations give each signature. The store must keep these rules:

1. `acquire` returns `null` at once while another holder has the queue.
2. A lease must not expire while its holder may still be running. If you replace a
   holder, first make sure its process is gone. The compare-and-set protects your
   checkpoints from the old holder, but not your destination.
3. `compareAndSet(expectedRevision, next)` applies only if the stored revision for
   `next.key` equals `expectedRevision` (`null` means no checkpoint) and the lease
   is still the holder.
4. It saves `next` and sets `after` to `next.key` in one transaction, and returns
   `true` only once that is durable. When the condition fails, it changes nothing
   and returns `false`. When it can't tell, it throws.
5. `after` is the key of the last checkpoint saved by any pass, or `null`.
6. `read` returns the saved checkpoint with all its fields. For a key without one
   it returns `null`, not `undefined`.

The runner calls `release` once, after its callbacks have settled. A working
example that keeps its checkpoints in an application's own SQLite database is in
[`test/fixtures/batch-outbox.js`](../../test/fixtures/batch-outbox.js).
