# Resident and installed service

[Maintenance only](node-review.md), including mesh and coordinator activation.
Reproduce the existing service guarantee; route new policy to both engines.

For upgrades start at `src/service/systemd/upgrade.js` and
`test/service/systemd/upgrade.test.js`. Follow `systemd-service-drain.js` for
quiescence and `local-application-systemd-activation.js` for persisted phases.
Update `docs/guides/cli/service.md` for command behavior.

The manager owns the service lock, control-store handles, suspension around
systemctl and cleanup. Revalidate selection and admission after waits. A
prior status cannot authorize takeover; never undo a later manual pause.
Keep read-only status free of writes and store creation.

In `QUIESCING`, closed run admission alone does not evict the exact selected
source. Check `resident-schedule-observer.js` and
`test/service/resident-schedule-observer.test.js` for the service-start fence,
coordinator and session checks. Exercise both a closed poll and a write
that loses to activation after the poll. A manual pause is distinct from a drain.
`local-admission-client.js` checks the owner session and admission receipt
for both the command and systemd drain.

Run `test/storage/lmdb-open-choke-point.test.js`, `npm run verify:service:systemd:lima`
and the remote update and restore proofs for release switches. For resident
IPC, pair `local-owner-command.js` with `test/service/local-owner-command.test.js`;
test generation changes and lost replies. Dependencies: contracts, host,
storage, ledger, application-state, execution.
