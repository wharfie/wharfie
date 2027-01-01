# Application state

Start at `src/application-state/application-state-readiness.js` for the
handoff between retained control and destination state. The destination's
authority and the adopted control pin must agree before dispatch. Record
formats live in `src/ledger/destinations/`. Dependencies: contracts, host,
storage and ledger.

Run `test/application-state/application-state-readiness-handoff.test.js`
and `test/recovery/application-state-readiness-crash-subprocess.test.js`.
For checkpoints start with `cold-checkpoint.js` and its mirrored test;
exercise missing payloads and interrupted hydration with
`npm run test:replacement-process-death`. See `docs/guides/backup-restore.md`.
