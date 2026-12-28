# Recover a packaged app after losing its machine

`backup` and `restore` are in the development checkout, not the published
v0.0.17 preview. The executable already running your app must include them: a
newer build can't export its data.

Make a **cold backup while the machine is healthy**. Recovery needs three
things kept off that machine: the checkpoint file, the trusted manifest digest
from the export, and the **exact packaged executable** that exported it. A new
build of the same source is not a substitute. An installed Linux service that
has been updated also needs its **rollback executable**; the backup names it.
The replacement can use a different absolute data root.

This recovers one application at the checkpoint, including committed outputs,
waiting timers, run history, attempts, logs, schedules and Wharfie application
state. **Later changes are lost. External actions are not rolled back.** A job
that paid an invoice after the backup may be ready to pay it again. Reconcile
with external systems before resuming.

Run these commands in a shell on the app's own host. For an AWS or Hetzner
deployment, `deployment exec` can't run them, because it requires a running
service and a backup requires a stopped one.

## 1. Stop and export

1. Stop submissions, service management, watchdogs and automatic restarts.
   Drain the worker normally (`./app wharfie service stop` for a managed Linux
   service, or SIGTERM for a foreground worker). Wait for it, helpers, readers
   and any other writers to exit. A paused admission gate alone is insufficient.
2. As the store owner, use the selected executable and the same data root as
   the worker. If using the account default, leave `WHARFIE_DATA_ROOT` unset
   for export. Inspect authority and note run IDs to check after recovery.
3. Use an **absent** file outside the data root. Choose absolute physical
   paths without symlinks, with existing parent directories you own and
   others cannot write. Backup verifies private copies beside this file, so
   use a local filesystem with POSIX locking and hard links, not exFAT or a
   network share. Keep the paths, executable and their ancestors under
   exclusive control during both operations.

```bash
umask 077
export WHARFIE_DATA_ROOT=/srv/ada/live
./app wharfie coordinator inspect --json
./app wharfie list --json
mkdir -m 700 /srv/ada/checkpoints
./app wharfie backup --file /srv/ada/checkpoints/monday.wharfie \
  --confirm-stopped --confirm-sensitive-output --json
```

Backup requires exclusive local holder locks, `RELEASED` coordinator authority,
no service owner and a stopped lifecycle if present. It refuses an unfinished
activation, incompatible unfinished runs, in-flight attempts, unsettled
application-state effects and missing required state or payloads. If admission
is manually paused, the schedule watermark and its cursors must still match.
The restored worker keeps that pause until you explicitly resume. A killed
owner can leave `ACTIVE` authority behind even after its lock is gone. Resolve
that on the original machine using the
[coordinator recovery procedure](../../src/cli/README.md#recover-a-local-coordinator)
and stop cleanly before exporting. If a service update restored the previous
release, finish its managed drain before export: the selected release can
already be active while admission is still closed for the handoff. Never
remove locks to force an export.

After a successful exit, save the `manifestSha256` field (64 lowercase hex
characters) in a trusted record **separate from the checkpoint**. The JSON
receipt also identifies `appId`, `revisionId`, `artifactId`, `createdAt`
(Unix milliseconds), `runs` and `rollbackArtifactId`. If the last is not
`null`, keep that executable too: a restored service cannot be reinstalled
without it. The release is retained at
`applications/<app-id>/releases/<rollbackArtifactId>/app` under the source data
root. Without `--json`, the command prints the digest and any rollback
executable for you to record. Protect the executable and transfer the checkpoint
using encrypted storage and transport. Keep the previous good backup until
you have verified the new copy. Export does not start the source.

## 2. Fence the source and restore

**Ensure the old owner and every other copy cannot execute again.** Disable
restart or replacement automation, isolate the old host and revoke its access
as needed. If you cannot establish that, stop here. Two independent local
databases cannot fence each other. `--confirm-source-fenced` records your
decision at invocation; it does not contact another host or revoke authority.

Use the same OS/architecture target and compatible LMDB platform (including
page size). Provision a private local directory on Linux or macOS with POSIX
locking, hard links, directory sync and atomic rename. Copy the checkpoint
into it as a regular, single-link file owned by the restoring user, mode
`0600`. Use a trusted executable and only your own known-good exports. The
digest detects changes against your original receipt; it is not a signature.
Never take a replacement digest from the archive or an untrusted sender.

Set the **new root itself** to a path that does not exist, even as an empty
directory or dangling link. Only its parent should exist. Do not start any
app process or point a supervisor at this path during recovery.

```bash
export WHARFIE_DATA_ROOT=/srv/ada/recovered
./app wharfie restore --file /srv/ada/monday.wharfie \
  --manifest-sha256 "$TRUSTED_MANIFEST_SHA256" --confirm-source-fenced --json
```

Restore verifies the receipt, embedded app and revision, executable bytes and
all section hashes. It opens private copies read-only, rebuilds history and
checks the application-state binding and exact payload inventory before
publishing. It never takes coordinator authority, changes admission, installs
a service or starts a worker.

## 3. Verify, then explicitly resume

Keep `WHARFIE_DATA_ROOT` set to the new absolute path for every invocation.
Check the restore receipt against your export. Compare the run IDs, committed
steps and due times with your records. Use a private terminal for sensitive
output.

```bash
./app wharfie coordinator inspect --json
./app wharfie list --json
./app wharfie inspect --run-id "$RUN_ID" --json
./app wharfie output --run-id "$RUN_ID" --confirm-sensitive-output --json
```

Expect released authority. Timers retain absolute deadlines: an overdue timer
may fire immediately once you resume. Check the clock, schedules, external
effects and any retained [admission pause](cli-reference.md#pause-drain-and-switch-revisions).
Reprovision application dependencies and credentials independently. Only then
resume the way the source ran. Normal startup acquires fresh authority.

- **Foreground worker:** run `./app wharfie worker`, or repeat the original
  [named foreground invocation](cli-reference.md#run-a-packaged-workflow-in-the-foreground)
  with the same arguments to drive just that run. Recreate your own
  supervision separately.
- **Installed Linux service:** run `./app wharfie service install` with the
  same `WHARFIE_DATA_ROOT`. This starts the service. The checkpoint retains the
  service's selection, which admits only that exact managed release, so
  `worker` and `run` are refused. If the receipt names a
  `rollbackArtifactId`, first run `service install` from that rollback
  executable. It copies itself into the restored root, starts nothing and exits
  unsuccessfully with the next step. Then run it from `./app`.
  If that first install is interrupted during reload or startup, retry
  `service install` from the exact selected executable. A restored manual
  pause stays closed. The retry is tied to that selection and pause watermark
  and ends once installation is verified healthy.

## Interrupted operations

- **Backup:** a partial export stays in a private `.wharfie-backup-*`
  directory beside the file. Publication never replaces an existing file.
  Without a successful receipt, repeat from a stopped source to a fresh name.
- **Restore:** a private sibling `.wharfie-restore-*` holds staging data.
  After verification Wharfie reserves the absent root with an exclusive
  directory creation, then renames the complete `applications` tree into it
  in one operation. A process kill can leave no root, an empty reservation,
  or a complete tree with no acknowledgement. **Do not start or merge an
  unacknowledged restore.** Keep it fenced and retry from the same trusted
  export to another absent root. Existing roots are always refused.
- After confirming all maintenance processes exited, secure and retire
  abandoned staging directories and unused roots as sensitive data. Never
  copy individual stores from staging or start more than one restored copy.

## What travels

Version 1 carries the dedicated control and optional application-state LMDB
`data.mdb` files, plus verified content addressed by retained history and
attempt logs. The original logical payload store ID is preserved privately at
the destination; keep the `.wharfie-payload-id-v1` file with its payloads.
No filesystem paths are taken from the archive. Locks, sessions, service
files, host credentials, deployment journals, other applications, orphan
payloads, releases and arbitrary files outside these stores are excluded.

The archive is **unencrypted**. Whole LMDB files may include old pages and
anything the application persisted, including secrets in inputs, outputs,
logs or business data. Use only dedicated, healthy packaged stores. This is
an offline physical checkpoint, not a repair tool, live replica or backup of
external databases or files.

Limits: 512 MiB per LMDB file, 16 MiB per payload, 50,000 distinct payloads,
4 MiB for the manifest and 8 GiB total. Allow space for the archive plus
private copies of both databases on export, and for the unpacked data
alongside the archive on restore.
