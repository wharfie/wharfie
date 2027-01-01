# Storage and ownership

[Maintenance only](node-review.md): tie lock, identity and read repairs to
the existing guarantee and a regression, including through shared openers.

Start at `src/storage/db.js` for control and application-state opens.
`local-store-host.js` routes reads to a running resident. A direct second
LMDB open can lose another process's writes. Preserve holder locking,
read-only absence and independent application/control paths. Keep the
holder-lock module's built-in imports and ownership rules narrow.
`node scripts/check-layout.js` checks the lazy adapter boundary, including
quarantine. Only the adapter may import `src/host/lmdb-module.js`.

For routed reads, `test/storage/local-store-host.test.js` distinguishes a
socket removed after listing from a refused socket with a live owner.
Run `test/storage/lmdb-open-choke-point.test.js` before changing an opener,
then `test/storage/local-store-single-holder.test.js` and the affected
adapter cases in `test/storage/db-adapters-contract.test.js`. For payload
changes run `npm run test:replacement-input`. Dependencies: contracts, host.
