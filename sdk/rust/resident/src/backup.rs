//! Safe offline backup and restore of one application's SQLite stores.
//!
//! Exports require all SQLite writer locks, an IDLE active-revision store with
//! zero in-flight/uncertain runs or unsettled effects, and explicit operator
//! confirmations. Restores verify the trusted manifest digest, application and
//! executable revision identity, section hashes, SQLite integrity, foreign keys,
//! and complete event replay in private staging before atomically publishing to
//! an absent `WHARFIE_DATA_ROOT`.
mod sqlite;
#[cfg(test)]
mod sqlite_tests;
pub(crate) use sqlite::validate_paths;

use crate::{
    host::Identity,
    ledger::{
        admission::{read_admission, read_authority},
        check_schema_version, configure_writer, destination,
        inspect::{
            existing_database_path, read_managed_worker, scan_runs, verify_sqlite_integrity,
        },
        jobs::Successor,
        layout::Layout,
        triggers::handoff,
    },
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use rustix::fs::{CWD, Mode, OFlags, RenameFlags, renameat_with, statvfs};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf, absolute},
};

const MAGIC: &[u8; 24] = b"WHARFIE-RESIDENT-BACKUP\0";
const STORES_ONLY: u32 = 1;
const WITH_SQLITE: u32 = 2;
const MAX_V2_PAYLOAD: u64 = 32 * 1024 * 1024 * 1024;
const MANIFEST_KIND: &str = "wharfie.resident.backup-manifest";
const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
const COPY_BUF_SIZE: usize = 64 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupAuthority {
    epoch: i64,
    mode: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupAdmission {
    state: String,
    version: u64,
    selected_revision_id: Option<String>,
    paused_revision_id: Option<String>,
    previous_revision_id: Option<String>,
    handoff_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupRuns {
    total: usize,
    completed: usize,
    failed: usize,
    #[serde(default)]
    cancelled: usize,
    retired_unknown: usize,
    ready: usize,
    timers: usize,
    signals: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupSection {
    size: u64,
    sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupDestination {
    store_id: String,
    size: u64,
    sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupManifest {
    schema_version: u32,
    kind: String,
    app_id: String,
    revision_id: String,
    created_at_unix_ms: u64,
    /// Restore a store under the name it had, so that its earlier executables
    /// still find it. Without this field the archive is one of theirs.
    #[serde(default, skip_serializing_if = "Layout::is_legacy")]
    store_directory: Layout,
    authority: BackupAuthority,
    admission: BackupAdmission,
    runs: BackupRuns,
    control: BackupSection,
    destination: Option<BackupDestination>,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "sqlite::read_sections"
    )]
    sqlite: Vec<sqlite::Section>,
}

fn payload_bytes(control: u64, destination: u64, sqlite: impl Iterator<Item = u64>) -> Result<u64> {
    let mut bytes = control
        .checked_add(destination)
        .context("backup size overflow")?;
    for size in sqlite {
        ensure!(size > 0, "empty backup.sqlite database");
        bytes = bytes.checked_add(size).context("backup size overflow")?;
        ensure!(bytes <= MAX_V2_PAYLOAD, "backup exceeds v2 size limit");
    }
    Ok(bytes)
}

impl BackupManifest {
    fn check_layout(&self, version: u32, declared: &[String]) -> Result<u64> {
        let expected = if declared.is_empty() {
            STORES_ONLY
        } else {
            WITH_SQLITE
        };
        ensure!(
            self.kind == MANIFEST_KIND && self.schema_version == version && version == expected,
            "unsupported backup manifest schema or backup scope"
        );
        ensure!(
            self.sqlite.iter().map(|section| &section.path).eq(declared),
            "backup SQLite sections disagree with this executable's backup.sqlite"
        );
        payload_bytes(
            self.control.size,
            self.destination.as_ref().map_or(0, |state| state.size),
            self.sqlite.iter().map(|db| db.size),
        )
    }

    // The same order, paths, lengths and checksums in both directions.
    fn sections(
        &self,
        staging: &Path,
        identity: &Identity,
        declared: &[String],
        mut copy: impl FnMut(&Path, u64, &str, &str) -> Result<()>,
    ) -> Result<()> {
        let store = self.store_directory.directory(staging);
        copy(
            &store.join(format!("app-{}.sqlite3", identity.app_id)),
            self.control.size,
            &self.control.sha256,
            "control database",
        )?;
        if let Some(dest) = &self.destination {
            copy(
                &store.join(format!("state-{}.sqlite3", identity.app_id)),
                dest.size,
                &dest.sha256,
                "destination database",
            )?;
        }
        for (relative, section) in declared.iter().zip(&self.sqlite) {
            copy(
                &sqlite::stage_path(staging, relative)?,
                section.size,
                &section.sha256,
                relative,
            )?;
        }
        Ok(())
    }

    fn receipt(&self, digest: &str, restore: bool) -> Value {
        let mut receipt = json!({
            "schemaVersion": 1,
            "archiveVersion": self.schema_version,
            "scope": if self.sqlite.is_empty() { "wharfie-stores-only" } else { "wharfie-stores-and-declared-sqlite" },
            "appId": self.app_id,
            "revisionId": self.revision_id,
            "manifestSha256": digest,
            "createdAtUnixMs": self.created_at_unix_ms,
            "authority": self.authority,
            "admission": self.admission,
            "runs": self.runs,
            "controlBytes": self.control.size,
            "destinationBytes": self.destination.as_ref().map_or(0, |state| state.size),
            "sqlite": self.sqlite,
        });
        if restore {
            receipt["kind"] = json!("wharfie.resident.restore");
            receipt["destinationRestored"] = json!(self.destination.is_some());
        } else {
            receipt["kind"] = json!("wharfie.resident.backup");
            receipt["destinationIncluded"] = json!(self.destination.is_some());
        }
        receipt
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn open_nofollow_readonly(path: &Path) -> Result<File> {
    let fd = rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )
    .with_context(|| format!("open {} without following symlinks", path.display()))?;
    let file = File::from(fd);
    ensure!(
        file.metadata()?.is_file(),
        "{} must be a regular file",
        path.display()
    );
    Ok(file)
}

fn create_private_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?)
}

fn sync_dir(path: &Path) -> Result<()> {
    File::open(path)?.sync_all()?;
    Ok(())
}

fn normal_target_in_existing_parent(raw: &Path, label: &str) -> Result<(PathBuf, PathBuf)> {
    let abs = absolute(raw)?;
    let Some(Component::Normal(name)) = abs.components().next_back() else {
        anyhow::bail!("{label} must name a final path component");
    };
    let parent = abs
        .parent()
        .with_context(|| format!("{label} must have an existing parent directory"))?;
    let parent_meta = fs::metadata(parent)
        .with_context(|| format!("parent directory of {label} does not exist"))?;
    ensure!(
        parent_meta.is_dir(),
        "parent of {label} must be a directory"
    );
    let canonical_parent = parent.canonicalize()?;
    let target = canonical_parent.join(name);
    Ok((canonical_parent, target))
}

fn database_size(db: &Connection) -> Result<u64> {
    // A user table can shadow a table-valued pragma.
    let pages: u64 = db.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: u64 = db.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    pages.checked_mul(page_size).context("SQLite size overflow")
}

// All stores are streamed. Concurrent allocations can still fail a write.
fn require_space(directory: &Path, bytes: u64) -> Result<()> {
    let disk = statvfs(directory)?;
    ensure!(
        disk.f_bavail.saturating_mul(disk.f_frsize) >= bytes,
        "insufficient space for {bytes} bytes in {}",
        directory.display()
    );
    Ok(())
}

// The caller holds BEGIN IMMEDIATE without writes on all stores. Use a
// separate SQLite reader for the backup API: copying the main file directly
// can miss WAL commits, and closing a raw fd can drop process-wide locks.
fn snapshot(source_path: &Path, dest_path: &Path) -> Result<(u64, String)> {
    use rusqlite::backup::{Backup, StepResult};
    let source = Connection::open_with_flags(
        source_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let bytes = database_size(&source)?;
    drop(create_private_file(dest_path)?);
    {
        let mut dst = Connection::open_with_flags(
            dest_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        configure_writer(&dst)?;
        let backup = Backup::new(&source, &mut dst)?;
        ensure!(
            matches!(backup.step(-1)?, StepResult::Done),
            "SQLite snapshot did not complete"
        );
    }
    let mut src = open_nofollow_readonly(dest_path)?;
    let mut hasher = Sha256::new();
    let total = io::copy(&mut src, &mut hasher)?;
    ensure!(total == bytes, "unexpected SQLite snapshot length");
    Ok((total, format!("{:x}", hasher.finalize())))
}

fn copy_exact_stream_hashed(
    reader: &mut impl Read,
    dst: &mut impl Write,
    expected_size: u64,
    expected_sha256: &str,
    label: &str,
) -> Result<()> {
    ensure!(
        is_sha256_hex(expected_sha256),
        "{label} manifest hash is malformed"
    );
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; COPY_BUF_SIZE];
    let mut remaining = expected_size;
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let read = reader.read(&mut buf[..want])?;
        ensure!(read > 0, "truncated backup archive while reading {label}");
        hasher.update(&buf[..read]);
        dst.write_all(&buf[..read])?;
        remaining -= read as u64;
    }
    let actual = format!("{:x}", hasher.finalize());
    ensure!(actual == expected_sha256, "{label} checksum mismatch");
    Ok(())
}

fn verify_staged_store(
    staging: &Path,
    identity: &Identity,
    manifest: &BackupManifest,
    declared: &[String],
) -> Result<()> {
    let store = manifest.store_directory.directory(staging);
    let control_path = store.join(format!("app-{}.sqlite3", identity.app_id));
    let mut db = Connection::open_with_flags(
        &control_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA foreign_keys=ON;")?;
    check_schema_version(&db)?;
    verify_sqlite_integrity(&db)?;
    let tx = db.transaction()?;
    let authority = read_authority(&tx)?;
    let _ = read_managed_worker(&tx, &authority)?;
    ensure!(
        authority.revision == identity.revision_id,
        "staged backup belongs to a different application revision"
    );
    ensure!(
        authority.is_idle(),
        "staged backup authority is not IDLE (mode: {})",
        authority.mode
    );
    ensure!(
        authority.epoch == manifest.authority.epoch && authority.mode == manifest.authority.mode,
        "staged backup authority disagrees with manifest"
    );
    let admission = read_admission(&tx, &authority)?;
    let actual_admission = BackupAdmission {
        state: admission.state,
        version: admission.version,
        selected_revision_id: admission.selected_revision,
        paused_revision_id: admission.paused_revision,
        previous_revision_id: admission.previous_revision,
        handoff_count: admission.handoff_count,
    };
    ensure!(
        actual_admission == manifest.admission,
        "staged backup admission state disagrees with manifest"
    );
    handoff::progress(&tx, &identity.app_id, &authority.revision)?;
    let scan = scan_runs(
        &tx,
        &identity.app_id,
        &authority,
        manifest.created_at_unix_ms,
        Successor::Later,
    )?;
    ensure!(
        scan.started == 0
            && scan.uncertain == 0
            && scan.unsettled_effects == 0
            && scan.unresolved_writers == 0,
        "staged backup contains in-flight, uncertain, or unresolved writer work"
    );
    ensure!(
        scan.foreign_nonterminal == 0,
        "staged backup contains foreign-revision nonterminal work"
    );
    let actual_runs = BackupRuns {
        total: scan.total,
        completed: scan.completed,
        failed: scan.failed,
        cancelled: scan.cancelled,
        retired_unknown: scan.retired,
        ready: scan.ready,
        timers: scan.timers,
        signals: scan.signals,
    };
    ensure!(
        actual_runs == manifest.runs,
        "staged backup run summary disagrees with manifest"
    );

    let bound = destination::bound_store_id(&tx)?;
    match (bound, &manifest.destination) {
        (Some(store_id), Some(dest)) => {
            ensure!(
                store_id == dest.store_id,
                "staged backup destination store ID disagrees with manifest"
            );
            let state_path = store.join(format!("state-{}.sqlite3", identity.app_id));
            destination::verify_state_file(&state_path, &identity.app_id, &store_id)?;
        }
        (None, None) => {
            let state_path = store.join(format!("state-{}.sqlite3", identity.app_id));
            match fs::symlink_metadata(&state_path) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Ok(_) => anyhow::bail!("staged backup has unexpected unbound destination database"),
                Err(err) => return Err(err.into()),
            }
        }
        (Some(_), None) => anyhow::bail!("backup is missing required bound destination database"),
        (None, Some(_)) => anyhow::bail!("backup includes unexpected unbound destination database"),
    }
    for (relative, section) in declared.iter().zip(&manifest.sqlite) {
        sqlite::verify_staged(staging, relative, section.size)
            .with_context(|| format!("verify staged backup.sqlite {relative}"))?;
    }
    Ok(())
}

pub fn backup(
    root: &Path,
    file: &Path,
    identity: &Identity,
    declared: &[String],
    confirm_stopped: bool,
    confirm_sensitive_output: bool,
) -> Result<Value> {
    ensure!(
        confirm_stopped,
        "backup requires --confirm-stopped after draining and stopping the worker"
    );
    ensure!(
        confirm_sensitive_output,
        "backup archive is unencrypted and requires --confirm-sensitive-output"
    );
    validate_paths(declared)?;
    let (parent, target) = normal_target_in_existing_parent(file, "--file")?;
    match fs::symlink_metadata(&target) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Ok(_) => anyhow::bail!("backup destination already exists; choose a new --file path"),
        Err(err) => return Err(err.into()),
    }
    let Some(control_path) = existing_database_path(root, &identity.app_id)? else {
        anyhow::bail!("no store found at WHARFIE_DATA_ROOT to back up");
    };
    let canonical_root = root.canonicalize()?;
    let store_directory = Layout::find(&canonical_root, &identity.app_id)?;
    ensure!(
        control_path.parent() == Some(store_directory.directory(&canonical_root).as_path()),
        "store directory changed during backup"
    );
    if !declared.is_empty() {
        ensure!(
            fs::symlink_metadata(root)?.is_dir(),
            "backup.sqlite requires a real data root"
        );
    }
    ensure!(
        !target.starts_with(&canonical_root),
        "backup --file must be outside WHARFIE_DATA_ROOT"
    );
    let source_ids = sqlite::inspect(&canonical_root, &control_path, &identity.app_id, declared)?;

    let mut control_db = Connection::open_with_flags(
        &control_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    control_db.busy_timeout(std::time::Duration::from_millis(250))?;
    configure_writer(&control_db)?;
    control_db.execute_batch("PRAGMA foreign_keys=ON;")?;
    check_schema_version(&control_db)?;

    let staging = tempfile::Builder::new()
        .prefix(".wharfie-backup-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&parent)?;
    let staged_store = store_directory.directory(staging.path());
    fs::DirBuilder::new().mode(0o700).create(&staged_store)?;
    let staged_control = staged_store.join(format!("app-{}.sqlite3", identity.app_id));
    let staged_state = staged_store.join(format!("state-{}.sqlite3", identity.app_id));

    let manifest = {
        let control_tx = control_db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .context("could not acquire store writer lock; stop all workers")?;
        let authority = read_authority(&control_tx)?;
        ensure!(
            authority.revision == identity.revision_id,
            "data root belongs to a different application revision"
        );
        ensure!(
            authority.is_idle(),
            "stop the worker or foreground run before backup (current mode: {})",
            authority.mode
        );
        verify_sqlite_integrity(&control_tx)?;
        let _ = read_managed_worker(&control_tx, &authority)?;
        let admission = read_admission(&control_tx, &authority)?;
        handoff::progress(&control_tx, &identity.app_id, &authority.revision)?;
        let now = crate::now_ms()?;
        let scan = scan_runs(
            &control_tx,
            &identity.app_id,
            &authority,
            now,
            Successor::Later,
        )?;
        ensure!(
            scan.started == 0,
            "cannot back up while {} started attempt(s) remain",
            scan.started
        );
        ensure!(
            scan.uncertain == 0,
            "cannot back up while {} uncertain run(s) remain; reconcile first",
            scan.uncertain
        );
        ensure!(
            scan.unsettled_effects == 0,
            "cannot back up while {} run(s) have unsettled effects",
            scan.unsettled_effects
        );
        ensure!(
            scan.unresolved_writers == 0,
            "cannot back up while {} unresolved writer hold(s) remain; resolve uncertain writers first",
            scan.unresolved_writers
        );
        ensure!(
            scan.foreign_nonterminal == 0,
            "cannot back up with foreign-revision nonterminal runs"
        );

        let state_path = destination::state_path_for(&control_tx, &identity.app_id)?;
        let bound = destination::bound_store_id(&control_tx)?;
        let mut dest_conn = None;
        let mut dest_path_store = None;
        if let Some(store_id) = bound {
            let state_db = destination::open_state_rw(&state_path)
                .context("bound destination database is missing or unreadable")?;
            dest_conn = Some(state_db);
            dest_path_store = Some((state_path, store_id));
        } else {
            ensure!(
                destination::unbound_is_unused(&state_path, &identity.app_id).unwrap_or(false),
                "unbound destination database exists on disk; inspect before backup"
            );
        }

        let mut state_tx = if let Some(state_db) = dest_conn.as_mut() {
            Some(
                state_db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .context("could not acquire destination writer lock")?,
            )
        } else {
            None
        };

        let state_bytes = match &state_tx {
            Some(tx) => database_size(tx)?,
            None => 0,
        };
        let locks = declared
            .iter()
            .map(|path| {
                sqlite::Locked::open(canonical_root.join(path))
                    .with_context(|| format!("lock backup.sqlite {path}"))
            })
            .collect::<Result<Vec<_>>>()?;
        let bytes = payload_bytes(
            database_size(&control_tx)?,
            state_bytes,
            locks.iter().map(|db| db.size),
        )?;
        // Private snapshots and the finished archive coexist until publication.
        require_space(
            &parent,
            bytes
                .saturating_mul(2)
                .saturating_add(MAX_MANIFEST_BYTES as u64 + 32),
        )?;

        let destination_section = if let (Some(tx), Some((state_path, store_id))) =
            (state_tx.as_ref(), dest_path_store)
        {
            let integrity: String = tx.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0))?;
            ensure!(
                integrity == "ok",
                "destination database integrity check failed: {integrity}"
            );
            {
                let mut fk = tx.prepare("PRAGMA foreign_key_check")?;
                let mut rows = fk.query([])?;
                ensure!(
                    rows.next()?.is_none(),
                    "destination database foreign key check failed"
                );
            }
            let actual_store: String = tx.query_row(
                "SELECT store_id FROM identity WHERE app=?1",
                [&identity.app_id],
                |r| r.get(0),
            )?;
            ensure!(
                actual_store == store_id,
                "destination store identity mismatch"
            );
            let (size, sha256) = snapshot(&state_path, &staged_state)?;
            Some(BackupDestination {
                store_id,
                size,
                sha256,
            })
        } else {
            None
        };

        let (control_size, control_sha256) = snapshot(&control_path, &staged_control)?;
        let sqlite = locks
            .iter()
            .zip(declared)
            .map(|(db, path)| {
                db.copy(staging.path(), path)
                    .with_context(|| format!("snapshot backup.sqlite {path}"))
            })
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            source_ids
                == sqlite::inspect(&canonical_root, &control_path, &identity.app_id, declared)?,
            "SQLite files changed during backup"
        );
        drop(locks);
        drop(state_tx.take());
        drop(control_tx);

        BackupManifest {
            schema_version: if declared.is_empty() {
                STORES_ONLY
            } else {
                WITH_SQLITE
            },
            kind: MANIFEST_KIND.into(),
            app_id: identity.app_id.clone(),
            revision_id: identity.revision_id.clone(),
            created_at_unix_ms: now,
            store_directory,
            authority: BackupAuthority {
                epoch: authority.epoch,
                mode: authority.mode,
            },
            admission: BackupAdmission {
                state: admission.state,
                version: admission.version,
                selected_revision_id: admission.selected_revision,
                paused_revision_id: admission.paused_revision,
                previous_revision_id: admission.previous_revision,
                handoff_count: admission.handoff_count,
            },
            runs: BackupRuns {
                total: scan.total,
                completed: scan.completed,
                failed: scan.failed,
                cancelled: scan.cancelled,
                retired_unknown: scan.retired,
                ready: scan.ready,
                timers: scan.timers,
                signals: scan.signals,
            },
            control: BackupSection {
                size: control_size,
                sha256: control_sha256,
            },
            destination: destination_section,
            sqlite,
        }
    };
    drop(control_db);

    // Independently verify the exact copied snapshot bytes before archiving.
    manifest.check_layout(manifest.schema_version, declared)?;
    verify_staged_store(staging.path(), identity, &manifest, declared)?;

    let manifest_bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        manifest_bytes.len() <= MAX_MANIFEST_BYTES,
        "backup manifest exceeds size limit"
    );
    let manifest_sha256 = sha256_hex(&manifest_bytes);

    let archive_tmp = staged_store.join("archive.tmp");
    {
        let mut out = create_private_file(&archive_tmp)?;
        out.write_all(MAGIC)?;
        out.write_all(&manifest.schema_version.to_be_bytes())?;
        let manifest_len = u32::try_from(manifest_bytes.len()).context("manifest too large")?;
        out.write_all(&manifest_len.to_be_bytes())?;
        out.write_all(&manifest_bytes)?;
        manifest.sections(
            staging.path(),
            identity,
            declared,
            |path, size, sha, label| {
                let mut src = open_nofollow_readonly(path)?;
                ensure!(
                    src.metadata()?.len() == size,
                    "{label} snapshot length changed"
                );
                copy_exact_stream_hashed(&mut src, &mut out, size, sha, label)
            },
        )?;
        out.sync_all()?;
    }

    fs::hard_link(&archive_tmp, &target)
        .context("publish backup archive (destination may already exist)")?;
    sync_dir(&parent)?;

    Ok(manifest.receipt(&manifest_sha256, false))
}

pub fn restore(
    root: &Path,
    file: &Path,
    expected_manifest_sha256: &str,
    identity: &Identity,
    declared: &[String],
    confirm_source_fenced: bool,
) -> Result<Value> {
    ensure!(
        confirm_source_fenced,
        "restore requires --confirm-source-fenced after fencing the source host"
    );
    ensure!(
        is_sha256_hex(expected_manifest_sha256),
        "--manifest-sha256 must be 64 lowercase hexadecimal characters"
    );
    validate_paths(declared)?;
    let (canonical_parent, target_root) =
        normal_target_in_existing_parent(root, "WHARFIE_DATA_ROOT")?;
    match fs::symlink_metadata(&target_root) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Ok(_) => {
            anyhow::bail!("target WHARFIE_DATA_ROOT already exists; restore into an absent path")
        }
        Err(err) => return Err(err.into()),
    }

    let mut archive = open_nofollow_readonly(file)?;
    let mut magic = [0u8; 24];
    archive
        .read_exact(&mut magic)
        .context("truncated backup archive header")?;
    ensure!(&magic == MAGIC, "invalid backup archive magic");
    let mut u32_buf = [0u8; 4];
    archive
        .read_exact(&mut u32_buf)
        .context("truncated backup format version")?;
    let version = u32::from_be_bytes(u32_buf);
    ensure!(
        matches!(version, STORES_ONLY | WITH_SQLITE),
        "unsupported backup archive version {version}"
    );
    archive
        .read_exact(&mut u32_buf)
        .context("truncated backup manifest length")?;
    let manifest_len = u32::from_be_bytes(u32_buf) as usize;
    ensure!(
        (1..=MAX_MANIFEST_BYTES).contains(&manifest_len),
        "invalid backup manifest length"
    );
    let mut manifest_bytes = vec![0u8; manifest_len];
    archive
        .read_exact(&mut manifest_bytes)
        .context("truncated backup manifest")?;
    let actual_manifest_sha256 = sha256_hex(&manifest_bytes);
    ensure!(
        actual_manifest_sha256 == expected_manifest_sha256,
        "backup manifest SHA-256 mismatch"
    );

    let manifest: BackupManifest =
        serde_json::from_slice(&manifest_bytes).context("invalid backup manifest JSON")?;
    let bytes = manifest.check_layout(version, declared)?;
    ensure!(
        manifest.app_id == identity.app_id,
        "backup belongs to a different application ({})",
        manifest.app_id
    );
    ensure!(
        manifest.revision_id == identity.revision_id,
        "backup belongs to a different application revision; restore with its exact executable"
    );
    ensure!(
        manifest.authority.mode == "IDLE",
        "backup authority is not IDLE"
    );
    ensure!(
        archive.stream_position()?.checked_add(bytes) == Some(archive.metadata()?.len()),
        "backup archive length disagrees with manifest"
    );
    require_space(&canonical_parent, bytes)?;

    let staging = tempfile::Builder::new()
        .prefix(".wharfie-restore-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&canonical_parent)?;
    let staged_store = manifest.store_directory.directory(staging.path());
    fs::DirBuilder::new().mode(0o700).create(&staged_store)?;
    manifest.sections(
        staging.path(),
        identity,
        declared,
        |path, size, sha, label| {
            let mut dst = create_private_file(path)?;
            copy_exact_stream_hashed(&mut archive, &mut dst, size, sha, label)?;
            dst.sync_all()?;
            Ok(())
        },
    )?;
    let mut trailing = [0u8; 1];
    ensure!(
        archive.read(&mut trailing)? == 0,
        "unexpected trailing bytes in backup archive"
    );
    verify_staged_store(staging.path(), identity, &manifest, declared)?;
    sync_dir(&staged_store)?;
    sync_dir(staging.path())?;
    // Never expose an empty data root, even if the process dies here. Do
    // not replace an empty directory another operator created meanwhile.
    renameat_with(
        CWD,
        staging.path(),
        CWD,
        &target_root,
        RenameFlags::NOREPLACE,
    )
    .context("publish restored store into absent WHARFIE_DATA_ROOT")?;
    let _ = staging.keep();
    sync_dir(&canonical_parent)?;

    Ok(manifest.receipt(&actual_manifest_sha256, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::{Event, Ledger, Request};

    #[test]
    fn backup_and_restore_carry_bound_destination_and_reject_destination_tampering() -> Result<()> {
        let src = tempfile::tempdir()?;
        let out_dir = tempfile::tempdir()?;
        let id = Identity {
            app_id: "ops-dest-backup".into(),
            revision_id: "rev-dest-1".into(),
        };
        let mut ledger = Ledger::open_with_identity(src.path(), true, id.clone(), true)?;
        let req: Request = serde_json::from_value(json!({
            "version": 4,
            "appId": id.app_id,
            "revisionId": id.revision_id,
            "workflowId": "w",
            "planId": "p",
            "runId": "r",
            "input": "hello",
            "steps": [{
                "kind": "activity",
                "id": "s",
                "activity": "a",
                "invocationId": "i",
                "attemptId": "at",
                "input": {"kind": "workflow-input"},
            }],
        }))?;
        let mut session = ledger.start("done", req)?;
        ledger.begin_attempt(&mut session, 10)?;
        ledger.commit(
            &mut session,
            Event::Completed {
                result: json!("ok"),
                logs: vec![],
            },
            20,
        )?;

        // Bind a valid destination SQLite database for this app.
        let store_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let state_path = destination::state_path_for(&ledger.0, &id.app_id)?;
        {
            let state = Connection::open(&state_path)?;
            state.execute_batch(
                "CREATE TABLE identity(app TEXT PRIMARY KEY, store_id TEXT NOT NULL) STRICT;
                 CREATE TABLE entries(key TEXT PRIMARY KEY, value TEXT NOT NULL,
                     owner TEXT NOT NULL UNIQUE, digest TEXT NOT NULL) STRICT;
                 CREATE TABLE decisions(destination_id TEXT PRIMARY KEY, decision TEXT NOT NULL) STRICT;",
            )?;
            state.execute(
                "INSERT INTO identity VALUES (?1, ?2)",
                rusqlite::params![&id.app_id, store_id],
            )?;
            state.execute(
                "INSERT INTO entries VALUES ('k1', '\"v1\"', 'o1', 'd1')",
                [],
            )?;
        }
        ledger
            .0
            .execute("INSERT INTO destination VALUES (1, ?1)", [store_id])?;
        drop(ledger);

        let control_path = src.path().join("wharfie/app-ops-dest-backup.sqlite3");
        // An active writer on the control DB must refuse backup.
        {
            let mut holder = Connection::open(&control_path)?;
            let _lock = holder.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let locked_archive = out_dir.path().join("locked.wharfie");
            assert!(backup(src.path(), &locked_archive, &id, &[], true, true).is_err());
            assert!(!locked_archive.exists());
        }

        // Pin a reader on each store before a commit whose bytes are only in
        // WAL. Neither live open nor backup can switch out of WAL here.
        let control = Connection::open(&control_path)?;
        control.execute_batch("PRAGMA journal_mode=WAL; BEGIN; SELECT * FROM authority;")?;
        let reopened = Ledger::open_with_identity(src.path(), false, id.clone(), true)?;
        let mode: String = reopened
            .0
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        assert_eq!(mode, "wal");
        reopened.0.execute("UPDATE authority SET epoch=42", [])?;
        drop(reopened);

        let writer = Connection::open(&state_path)?;
        writer.execute_batch("PRAGMA journal_mode=WAL;")?;
        let reader = Connection::open(&state_path)?;
        reader.execute_batch("BEGIN; SELECT * FROM entries;")?;
        writer.execute("INSERT INTO entries VALUES ('k2','2','o2','d2')", [])?;
        let archive = out_dir.path().join("with-dest.wharfie");
        let receipt = backup(src.path(), &archive, &id, &[], true, true)?;
        assert_eq!(receipt["archiveVersion"], 1);
        assert_eq!(receipt["scope"], "wharfie-stores-only");
        assert_eq!(receipt["sqlite"], json!([]));
        assert_eq!(receipt["destinationIncluded"], true);
        let sha = receipt["manifestSha256"].as_str().unwrap();

        // Tampering with the final byte (inside destination DB section) fails restore.
        let mut bad_bytes = fs::read(&archive)?;
        *bad_bytes.last_mut().unwrap() ^= 0xff;
        let bad_archive = out_dir.path().join("tampered.wharfie");
        fs::write(&bad_archive, bad_bytes)?;
        let bad_root = out_dir.path().join("bad-restore");
        assert!(restore(&bad_root, &bad_archive, sha, &id, &[], true).is_err());
        assert!(!bad_root.exists());

        // Valid restore publishes both control and destination DBs intact.
        let good_root = out_dir.path().join("good-restore");
        let restored = restore(&good_root, &archive, sha, &id, &[], true)?;
        assert_eq!(
            fs::metadata(&good_root)?.permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(restored["destinationRestored"], true);
        assert_eq!(restored["authority"]["epoch"], 42);
        let restored_state = good_root
            .canonicalize()?
            .join("wharfie/state-ops-dest-backup.sqlite3");
        let value: String = Connection::open(&restored_state)?.query_row(
            "SELECT value FROM entries WHERE key='k2'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(value, "2");
        destination::verify_state_file(&restored_state, &id.app_id, store_id)?;
        let state_conn = Connection::open(&restored_state)?;
        let val: String =
            state_conn.query_row("SELECT value FROM entries WHERE key='k1'", [], |r| r.get(0))?;
        assert_eq!(val, "\"v1\"");

        // All three types of section can coexist. v1 must never satisfy
        // an executable that requires an additional database.
        let paths = ["library.sqlite".into()];
        let all_root = out_dir.path().join("all");
        assert!(restore(&all_root, &archive, sha, &id, &paths, true).is_err());
        assert!(!all_root.exists());
        Connection::open(src.path().join(&paths[0]))?.execute_batch("CREATE TABLE books(id);")?;
        let all = out_dir.path().join("all.wharfie");
        let receipt = backup(src.path(), &all, &id, &paths, true, true)?;
        let sha = receipt["manifestSha256"].as_str().unwrap();
        let result = restore(&all_root, &all, sha, &id, &paths, true)?;
        assert_eq!(result["destinationRestored"], true);
        assert!(all_root.join(&paths[0]).is_file());
        Ok(())
    }

    #[test]
    fn a_store_is_restored_under_the_name_that_its_earlier_executables_know() -> Result<()> {
        let id = Identity {
            app_id: "ops-layout-backup".into(),
            revision_id: "rev-1".into(),
        };
        for (directory, recorded) in [("rust-demo", None), ("wharfie", Some("wharfie"))] {
            let src = tempfile::tempdir()?;
            let out = tempfile::tempdir()?;
            drop(Ledger::open_with_identity(
                src.path(),
                true,
                id.clone(),
                true,
            )?);
            if recorded.is_none() {
                fs::rename(src.path().join("wharfie"), src.path().join(directory))?;
            }
            let archive = out.path().join("backup.wharfie");
            let receipt = backup(src.path(), &archive, &id, &[], true, true)?;
            let sha = receipt["manifestSha256"].as_str().unwrap();

            // Without the field this is what an earlier build wrote, byte for
            // byte, so the archives of such a build restore as before.
            let bytes = fs::read(&archive)?;
            let end = 32 + u32::from_be_bytes(bytes[28..32].try_into()?) as usize;
            let manifest: Value = serde_json::from_slice(&bytes[32..end])?;
            let field = manifest.get("storeDirectory");
            assert_eq!(field.and_then(Value::as_str), recorded);

            let restored = out.path().join("restored");
            restore(&restored, &archive, sha, &id, &[], true)?;
            let names = fs::read_dir(&restored)?
                .map(|entry| Ok(entry?.file_name()))
                .collect::<Result<Vec<_>>>()?;
            assert_eq!(names, [directory]);
            Ledger::open_with_identity(&restored, false, id.clone(), true)?;

            // The archive can't name any other directory.
            let mut forged = manifest;
            forged["storeDirectory"] = json!("../elsewhere");
            assert!(serde_json::from_value::<BackupManifest>(forged).is_err());
        }
        Ok(())
    }

    #[test]
    fn backup_refuses_unresolved_writers_and_unbound_state_store_and_preserves_aux_tables()
    -> Result<()> {
        let src = tempfile::tempdir()?;
        let out_dir = tempfile::tempdir()?;
        let id = Identity {
            app_id: "ops-aux-backup".into(),
            revision_id: "rev-aux-1".into(),
        };
        let mut ledger = Ledger::open_with_identity(src.path(), true, id.clone(), true)?;
        let req: Request = serde_json::from_value(json!({
            "version": 4,
            "appId": id.app_id,
            "revisionId": id.revision_id,
            "workflowId": "w",
            "planId": "p",
            "runId": "r",
            "input": "hello",
            "steps": [{
                "kind": "activity",
                "id": "s",
                "activity": "a",
                "invocationId": "i",
                "attemptId": "at",
                "input": {"kind": "workflow-input"},
            }],
        }))?;
        let mut session = ledger.start("done", req)?;
        ledger.begin_attempt(&mut session, 10)?;
        ledger.commit(
            &mut session,
            Event::Completed {
                result: json!("ok"),
                logs: vec![],
            },
            20,
        )?;
        ledger.0.execute_batch(
            "CREATE TABLE IF NOT EXISTS managed_worker (
                 slot INTEGER PRIMARY KEY CHECK (slot = 1),
                 epoch INTEGER NOT NULL
             ) STRICT;
             INSERT INTO writers VALUES ('done', 'pages', 1);
             INSERT INTO managed_worker VALUES (1, 1);",
        )?;
        drop(ledger);

        // Unresolved writer hold refuses backup.
        let blocked = out_dir.path().join("blocked-writer.wharfie");
        let err = backup(src.path(), &blocked, &id, &[], true, true)
            .expect_err("backup must refuse unresolved writer hold");
        assert!(err.to_string().contains("writer fence disagrees"), "{err}");
        assert!(!blocked.exists());

        // Clear writer hold, but plant an unbound state-<app>.sqlite3 -> must fail closed.
        let control_path = src.path().join("wharfie/app-ops-aux-backup.sqlite3");
        let stray_state = src.path().join("wharfie/state-ops-aux-backup.sqlite3");
        Connection::open(&control_path)?.execute("DELETE FROM writers WHERE name='done'", [])?;
        fs::write(&stray_state, b"stray")?;
        let unbound = out_dir.path().join("unbound.wharfie");
        let err = backup(src.path(), &unbound, &id, &[], true, true)
            .expect_err("backup must refuse unbound state database on disk");
        assert!(err.to_string().contains("unbound destination"), "{err}");
        fs::remove_file(&stray_state)?;

        // Clean backup + restore preserves both writers and managed_worker tables.
        let archive = out_dir.path().join("clean-aux.wharfie");
        let receipt = backup(src.path(), &archive, &id, &[], true, true)?;
        let sha = receipt["manifestSha256"].as_str().unwrap();
        let restored_root = out_dir.path().join("restored-aux");
        restore(&restored_root, &archive, sha, &id, &[], true)?;
        let restored_db =
            Connection::open(restored_root.join("wharfie/app-ops-aux-backup.sqlite3"))?;
        let held: usize =
            restored_db.query_row("SELECT count(*) FROM writers", [], |r| r.get(0))?;
        assert_eq!(held, 0);
        let mw_epoch: i64 =
            restored_db.query_row("SELECT epoch FROM managed_worker WHERE slot=1", [], |r| {
                r.get(0)
            })?;
        assert_eq!(mw_epoch, 1);
        Ok(())
    }

    #[test]
    fn backup_and_restore_reject_missing_or_corrupt_schedule_progress() -> Result<()> {
        let src = tempfile::tempdir()?;
        let out_dir = tempfile::tempdir()?;
        let id = Identity {
            app_id: "ops-sched-backup".into(),
            revision_id: "rev-sched-1".into(),
        };
        let mut ledger = Ledger::open_with_identity(src.path(), true, id.clone(), true)?;
        let epoch = ledger.acquire_worker(None)?;
        let schedule = crate::Schedule {
            id: "hourly".into(),
            definition_id: "wsd_def".into(),
            policy_id: "wap1_pol".into(),
            workflow: "w".into(),
            input: Value::Null,
            coalesce: true,
            run_at_login: false,
            wait_for_full_wake: false,
            calendar: crate::calendar::Calendar::new("0 * * * *", None)?,
        };
        ledger.bind_schedules(epoch, &[schedule], 1_777_638_600_000)?;
        ledger.request_stop(epoch)?;
        ledger.release_worker(epoch)?;
        drop(ledger);

        // Clean backup + restore succeeds when schedule progress is intact.
        let good_archive = out_dir.path().join("good-sched.wharfie");
        let receipt = backup(src.path(), &good_archive, &id, &[], true, true)?;
        let sha = receipt["manifestSha256"].as_str().unwrap();
        let restored = out_dir.path().join("restored-sched");
        restore(&restored, &good_archive, sha, &id, &[], true)?;

        // Missing cursor row refuses backup.
        let control_path = src.path().join("wharfie/app-ops-sched-backup.sqlite3");
        Connection::open(&control_path)?.execute("DELETE FROM schedule_cursors", [])?;
        let broken_archive = out_dir.path().join("broken-sched.wharfie");
        let err = backup(src.path(), &broken_archive, &id, &[], true, true)
            .expect_err("backup must refuse missing schedule progress");
        assert!(err.to_string().contains("schedule hourly"), "{err}");
        assert!(!broken_archive.exists());

        // Restore verification also rejects staged stores with missing schedule progress.
        let restored_store = restored.canonicalize()?.join("wharfie");
        Connection::open(restored_store.join("app-ops-sched-backup.sqlite3"))?
            .execute("DELETE FROM schedule_cursors", [])?;
        let manifest: BackupManifest = {
            let mut archive = open_nofollow_readonly(&good_archive)?;
            let mut header = [0u8; 28];
            archive.read_exact(&mut header)?;
            let mut len_buf = [0u8; 4];
            archive.read_exact(&mut len_buf)?;
            let mut bytes = vec![0u8; u32::from_be_bytes(len_buf) as usize];
            archive.read_exact(&mut bytes)?;
            serde_json::from_slice(&bytes)?
        };
        let err = verify_staged_store(&restored.canonicalize()?, &id, &manifest, &[])
            .expect_err("restore verification must refuse missing schedule progress");
        assert!(err.to_string().contains("schedule hourly"), "{err}");
        Ok(())
    }
}
