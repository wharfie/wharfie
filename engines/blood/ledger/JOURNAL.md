# Deciding whether SQLite may recover a Blood store

This decision covers the pinned Unix pager, one database, FULL synchronous
and DELETE journaling. [Entry](lib/entry.blood) takes SHARED before reading
any journal bytes, using the same 1500 ms budget for lock retries and
[journal inspection](lib/journal.blood). Only SQLite performs recovery.

The raw [identity check](lib/schema.blood) gives a mismatched catalog or
binding precedence over a tail read error. With a matching prefix, a missing
21-page base gives `INTEGRITY` on a journal-free store. With a journal it
gives `WRONG_STORE`: the two matching pages may be uncommitted, and no
supported rollback starts from a smaller base.

| Evidence under SHARED | Decision |
| --- | --- |
| Empty private journal | Check the locked main header's page count, validity counter and exact file length. Death can occur immediately after the writer links the empty file. |
| Unsynced first header | Require a whole header sector, zero magic **and** count, matching original length, valid sector size and 4096-byte pages. Apply the same main-file checks as for an empty journal. Each complete record must still equal its main page, because SQLite syncs this header before writing that page. Refuse a synced header anywhere after it. |
| Live RESERVED writer | A reader may use the committed main image with an empty or unsynced journal. Leave the actively changing body alone, including its last bytes. A nonzero magic or count requires a fresh entry attempt. |
| Writer that reserves after that check | If an unsynced file contradicts a check, read its header again. Each writer replaces it, with a new random seed, before any record. A change requires a fresh entry attempt; otherwise refuse. |
| Writer that rolls back before that check | SQLite deletes the journal, then gives up RESERVED. If an unsynced file contradicts a check and has no links left, it is no longer this store's journal: make a fresh entry attempt. |
| Synced header | Check every declared record and its checksum, including identity on pages 1 and 2. The old image must fit. Compare its length with logged page 1, or with the locked main header when page 1 was never synced. A growing COMMIT can advertise new pages before writing them. |
| Journal magic at EOF, no live writer | Refuse a possible super-journal trailer, even in sector padding. SQLite checks this before playback and may skip rollback if the named file is absent. Blood never resolves the embedded path. |

## Where a reused journal ends

After the declared records, a contiguous extra record with the current
seed makes the count ambiguous. At the next sector boundary, reject a
truncated magic prefix, a one-byte change to the full magic, or a damaged
header still identifiable by the original length and sector size or by
the sector and page sizes. Validate the geometry of an unsynced suffix.
For an abandoned unsynced header, check complete records under its seed
up to the first incomplete record or checksum mismatch. Each one must
still equal its main page: a difference shows a damaged synced header.
These records cannot supply the committed page count.

If the **first** header is unsynced, nobody has written the main file since
any record in this journal. After the first mismatch, compare the older
records too, whatever seed they were given. This finds a synced header that
lost its seed as well. Work out each seed from the record's checksum and
compare only a record with the same seed as the one before it: a writer
killed between its three writes can leave a new page number over old data
at the start of an older run.

After that last header, check every later sector boundary for the full
magic followed by this journal's three size fields. SQLite writes each
header after syncing the one before it. It rolls back and deletes a file
with a synced first header, so such a file is never reused. A synced
header that the walk cannot reach therefore shows damage above it. This
covers a segment whose pages were later written back with their original
bytes, where comparing records with the main file finds nothing.

A shorter writer can leave nonzero bytes from a previous writer at that
boundary, including fewer than 28 bytes. With no recognizable header,
SQLite stops there. Damage that erases all distinguishing evidence can
look exactly like stale data, an empty file, or an unsynced write. The
format cannot authenticate that history. Conversely, a coincidental
header signature or matching checksum can cause a conservative refusal.
So can a power loss that keeps only part of an unsynced file, including a
new file whose header sector reads back as zeros.

The comparison with the main file relies on entry emptying SQLite's page
cache before each transaction. Otherwise SQLite can log a page that an
earlier transaction freed from memory, without having written that version.

The Linux [controls](holds.py) use separate processes and disposable
SQLite witnesses. They cover a second growing COMMIT, shortened lengths
with and without a synced page 1, consecutive deaths reusing one inode,
an incompatible 19-page test schema with a substituted physical prefix,
zeroed synced headers above changed and restored main pages, and a real
writer that reuses the file, or rolls back and deletes it, in the middle
of a check. Three killed writers that leave two torn records in one file,
and bare magic bytes on a sector boundary, must both be accepted.
The historical `blood.m1.1` schema already included `acquisitions`.
