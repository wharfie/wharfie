//! No call to Ledger::open, including on an apparent first use. That entry
//! point may recover, initialize or upgrade an embedded Cargo store.
use super::*;
use crate::{native::program::file_id, portable::stage};
use rustix::{
    fs::{FlockOperation, flock},
    io::retry_on_intr,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::{FileExt, MetadataExt},
    path::PathBuf,
};

const VERSION: &str = "rust-portable-1";
const WAIT: Duration = Duration::from_secs(5);
// Earlier drafts lack private admission nonces. Reject them during
// the read-only ownership check; never synthesize receipts.
const SCHEMA_EXTENSION: &str = "
    PRAGMA user_version=103;
    PRAGMA application_id=1464881744;
    CREATE TABLE binding(
        slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL
    ) STRICT;
    ALTER TABLE authority ADD COLUMN session TEXT CHECK(
        (mode='IDLE' AND session IS NULL) OR
        (mode!='IDLE' AND session IS NOT NULL AND length(session)=32
         AND session NOT GLOB '*[^0-9a-f]*'));
    CREATE TABLE drain_requests(
        epoch INTEGER PRIMARY KEY CHECK(epoch>0),
        session_digest TEXT NOT NULL CHECK(length(session_digest)=64),
        nonce TEXT NOT NULL CHECK(length(nonce)=32)
    ) STRICT;
    CREATE TABLE worker_releases(
        epoch INTEGER PRIMARY KEY CHECK(epoch>0),
        session_digest TEXT NOT NULL CHECK(length(session_digest)=64)
    ) STRICT;
    CREATE TABLE projections(
        name TEXT PRIMARY KEY REFERENCES runs(name), data TEXT NOT NULL,
        chain TEXT NOT NULL
    ) STRICT;
    ALTER TABLE pending ADD COLUMN work TEXT;
    ALTER TABLE events ADD COLUMN private TEXT;
    ALTER TABLE events ADD COLUMN transcript BLOB;
    ALTER TABLE events ADD COLUMN chain TEXT;";

pub(crate) fn directory(root: &Path) -> PathBuf {
    root.join("portable-rust")
}

pub(super) fn identity(id: &Identity) -> Value {
    json!({"engine":"rust","appId":id.app_id,"revisionId":id.revision_id,"schema":VERSION})
}

fn publication_parent(root: &Path) -> Result<&Path> {
    let parent = root.parent().context(Refusal::Store)?;
    ensure!(
        parent.metadata()?.dev() == root.metadata()?.dev(),
        Refusal::Io
    );
    Ok(parent)
}

fn initialize(root: &Path, id: &Identity, _admission: Option<&str>) -> Result<()> {
    // Build a *complete* image before its only publication. Even a kill in
    // sqlite3_initialize leaves the locked root empty. A sibling staging
    // directory is never a candidate for discovery or crash recovery.
    let parent = publication_parent(root)?;
    // Test sibling creation with the actual operation, under the root
    // lock. Never fall back to building in the root or copying across mounts.
    let temp = tempfile::Builder::new()
        .prefix(".wharfie-init-")
        .tempdir_in(parent)
        .context(Refusal::Io)?;
    let dir = temp.path();
    let mut db = Connection::open(dir.join("ledger"))?;
    configure_writer(&db)?;
    let tx = db.transaction_with_behavior(Immediate)?;
    tx.execute_batch(&SCHEMA.replace("'READY', 'STARTED'", "'READY', 'CLAIMED', 'STARTED'"))?;
    tx.execute_batch(writers::SCHEMA)?;
    tx.execute_batch(cancel::SCHEMA)?;
    tx.execute_batch(SCHEMA_EXTENSION)?;
    let manifest = identity(id).to_string();
    tx.execute("INSERT INTO binding VALUES(1,?1)", [manifest])?;
    tx.execute(
        "INSERT INTO authority VALUES(1,?1,0,'IDLE',NULL,NULL)",
        [&id.revision_id],
    )?;
    tx.commit()?;
    let seal =
        json!({"identity":identity(id),"schemaDigest":schema(&db)?,"state":"ready"}).to_string();
    db.close().map_err(|(_, e)| e)?;
    let mut marker = File::create_new(dir.join("binding"))?;
    marker.write_all(seal.as_bytes())?;
    marker.sync_all()?;
    fs::DirBuilder::new()
        .mode(0o700)
        .create(dir.join("attempts"))?;
    File::open(dir)?.sync_all()?;
    #[cfg(all(feature = "portable-test", debug_assertions))]
    if let Some(run_id) = _admission {
        control::hit("root-before-publication", run_id, None, 0, now()?, &[])?;
    }
    fs::rename(dir, directory(root))?;
    File::open(root)?.sync_all()?;
    File::open(parent)?.sync_all()?;
    #[cfg(all(feature = "portable-test", debug_assertions))]
    if let Some(run_id) = _admission {
        control::hit("root-published", run_id, None, 0, now()?, &[])?;
    }
    Ok(())
}

fn schema(db: &Connection) -> Result<String> {
    let sql: String = db.query_row(
        "SELECT group_concat(sql, char(0) ORDER BY type,name) FROM sqlite_schema",
        [],
        |r| r.get(0),
    )?;
    Ok(codec::sha(sql.as_bytes()))
}

// Both fstat and the no-follow path lookup can sample the inode just
// after unlink. Only a private, owned, regular file can count as deleted.
fn linked_file(meta: &fs::Metadata) -> Result<bool> {
    ensure!(
        meta.is_file()
            && meta.nlink() <= 1
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & 0o077 == 0,
        Refusal::Store
    );
    Ok(meta.nlink() == 1)
}

fn regular(path: &Path) -> Result<File> {
    let file = stage::open(path)?;
    ensure!(linked_file(&file.metadata()?)?, Refusal::Store);
    Ok(file)
}

// Only deletion (including a now-unlinked open file) permits another
// observation. Never reinterpret an observed link or bad mode as churn.
fn journal(path: &Path) -> Result<Option<File>> {
    fresh_journal(path, stage::open(path))
}

fn fresh_journal(path: &Path, mut opened: Result<File>) -> Result<Option<File>> {
    let start = Instant::now();
    loop {
        match opened {
            Ok(file) => {
                if linked_file(&file.metadata()?)? {
                    return Ok(Some(file));
                }
            }
            Err(e) if missing(&e) => {}
            Err(e) => {
                // A socket, for example, fails open with ENXIO before
                // fstat. Reject invalid membership, but preserve the open
                // error for unavailable storage. Never retry this failure.
                if let Ok(meta) = fs::symlink_metadata(path) {
                    linked_file(&meta)?;
                }
                return Err(e);
            }
        }
        if !retry_journal(fs::symlink_metadata(path), start.elapsed())? {
            return Ok(None);
        }
        opened = stage::open(path);
    }
}

// Only a missing name confirms absence. Reopen a replacement (one link)
// or re-observe another unlink (zero links) under the original deadline.
fn retry_journal(observed: io::Result<fs::Metadata>, elapsed: Duration) -> Result<bool> {
    let meta = match observed {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result?,
    };
    linked_file(&meta)?;
    ensure!(elapsed < WAIT, Refusal::Io);
    Ok(true)
}

fn missing(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<io::Error>()
        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
}

pub(super) fn sqlite_unavailable(error: &anyhow::Error) -> bool {
    use rusqlite::ErrorCode;
    matches!(
        error
            .downcast_ref::<rusqlite::Error>()
            .and_then(rusqlite::Error::sqlite_error_code),
        Some(
            ErrorCode::DatabaseBusy
                | ErrorCode::DatabaseLocked
                | ErrorCode::SystemIoFailure
                | ErrorCode::DiskFull
                | ErrorCode::CannotOpen
                | ErrorCode::ReadOnly
                | ErrorCode::PermissionDenied
                | ErrorCode::OutOfMemory
        )
    )
}

// The probe is both an ownership check and a real read of a potentially
// busy database. A lock timeout or failed copy is not evidence of a
// different owner. Missing mandatory members and invalid bytes are.
fn probe_error(error: anyhow::Error) -> anyhow::Error {
    if error.is::<Refusal>() {
        return error;
    }
    let unavailable = if let Some(e) = error.downcast_ref::<io::Error>() {
        !matches!(
            e.raw_os_error(),
            Some(libc::ENOENT | libc::ELOOP | libc::ENOTDIR | libc::EISDIR | libc::EACCES)
        ) && e.kind() != io::ErrorKind::UnexpectedEof
    } else {
        sqlite_unavailable(&error)
    };
    error.context(if unavailable {
        Refusal::Io
    } else {
        Refusal::Store
    })
}

fn probe(dir: &Path, id: &Identity, access: &Access) -> Result<()> {
    stage::private(dir)?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        match entry.file_name().to_str() {
            Some("attempts" | "binding" | "ledger" | "ledger-journal") => {}
            _ => bail!(Refusal::Store),
        }
    }
    drop(journal(&dir.join("ledger-journal"))?);
    stage::private(&dir.join("attempts"))?;
    let mut marker = Vec::new();
    regular(&dir.join("binding"))?
        .take(4097)
        .read_to_end(&mut marker)?;
    ensure!(marker.len() <= 4096, Refusal::Store);
    let record = codec::parse(&marker)?;
    ensure!(
        record["identity"] == identity(id) && record["state"] == "ready",
        Refusal::Store
    );
    let path = dir.join("ledger");
    // Reject empty and WAL stores before even a read-only SQLite open can
    // clean up a journal or create a sidecar. The two format bytes never
    // change in this DELETE-mode schema. Page count and change counter do.
    let mut format = [0; 2];
    regular(&path)?.read_exact_at(&mut format, 18)?;
    ensure!(format == [1, 1], Refusal::Store);
    let start = Instant::now();
    loop {
        // Never use immutable=1 on a live database. Take a real SQLite
        // snapshot so readers wait out an exclusive writer, including a
        // growing commit that has written page 1 but not the new pages.
        let result = readonly(&path).and_then(|db| verify_owner(&db, id, &record));
        let needs_rollback = result.as_ref().err().is_some_and(|error| {
            error
                .downcast_ref::<rusqlite::Error>()
                .and_then(rusqlite::Error::sqlite_error_code)
                == Some(rusqlite::ErrorCode::ReadOnly)
        });
        if !needs_rollback || !matches!(access, Access::Query | Access::Writer) {
            return result;
        }
        if preview_rollback(dir, id, &record)? {
            return Ok(());
        }
        // Another opener completed or started recovery during the copy.
        // Discard the entire preview and go back through SQLite locking.
        ensure!(start.elapsed() < WAIT, Refusal::Io);
    }
}

fn readonly(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(WAIT)?;
    db.execute_batch("PRAGMA query_only=ON")?;
    Ok(db)
}

fn verify_owner(db: &Connection, id: &Identity, record: &Value) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let digest = schema(&tx)?;
    ensure!(
        *record == json!({"identity":identity(id),"schemaDigest":digest,"state":"ready"}),
        Refusal::Store
    );
    check(&tx, id)
}

// The committed authority revision is part of the ownership proof. A hot
// journal can cover that page too: neither its uncommitted bytes nor the
// external marker alone suffice. Let the same SQLite pager roll back only
// a private copy, checking both source file identities across the copy.
fn preview_rollback(dir: &Path, id: &Identity, record: &Value) -> Result<bool> {
    let ledger = dir.join("ledger");
    let log_path = dir.join("ledger-journal");
    let mut db = regular(&ledger)?;
    let Some(mut rollback) = journal(&log_path)? else {
        return Ok(false);
    };
    let before = (file_id(&db.metadata()?), file_id(&rollback.metadata()?));
    let copy = tempfile::Builder::new()
        .prefix("wharfie-recovery-")
        .tempdir_in("/tmp")
        .context(Refusal::Io)?;
    let path = copy.path().join("ledger");
    for (source, name) in [(&mut db, "ledger"), (&mut rollback, "ledger-journal")] {
        let mut target = File::create_new(copy.path().join(name)).context(Refusal::Io)?;
        io::copy(source, &mut target).context(Refusal::Io)?;
    }
    if file_id(&regular(&ledger)?.metadata()?) != before.0
        || journal(&log_path)?
            .map(|f| f.metadata().map(|m| file_id(&m)))
            .transpose()?
            != Some(before.1)
    {
        return Ok(false);
    }
    let preview = open_query_only(&path, WAIT)?;
    verify_owner(&preview, id, record)?;
    Ok(true)
}

fn bound(db: &Connection, id: &Identity) -> Result<()> {
    let matches: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM binding, pragma_application_id, pragma_user_version
         WHERE application_id=1464881744 AND user_version=103 AND identity=?1 AND slot=1
         AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='drain_requests')
         AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_releases'))",
        [identity(id).to_string()],
        |r| r.get(0),
    )?;
    ensure!(matches, Refusal::Store);
    Ok(())
}

pub(super) fn check(db: &Connection, id: &Identity) -> Result<()> {
    bound(db, id)?;
    let matches: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM authority WHERE slot=1 AND revision=?1
           AND owner IS NULL AND ((mode='IDLE' AND session IS NULL) OR
           (mode IN ('RUNNING','DRAINING') AND length(session)=32
            AND session NOT GLOB '*[^0-9a-f]*')))",
        [&id.revision_id],
        |r| r.get(0),
    )?;
    ensure!(matches, Refusal::Store);
    Ok(())
}

pub(crate) enum Access {
    Query,
    Writer,
    #[cfg(all(feature = "portable-test", debug_assertions))]
    Observer,
}

pub(crate) fn open(
    root: &Path,
    id: &Identity,
    access: Access,
    create: bool,
) -> Result<Option<Ledger>> {
    connect(root, id, access, create, None)
}

pub(crate) fn submit(root: &Path, id: &Identity, run_id: &str) -> Result<Ledger> {
    connect(root, id, Access::Writer, true, Some(run_id))?.context(Refusal::Io)
}

fn connect(
    root: &Path,
    id: &Identity,
    access: Access,
    create: bool,
    admission: Option<&str>,
) -> Result<Option<Ledger>> {
    if let Err(e) = fs::symlink_metadata(root) {
        if e.kind() == io::ErrorKind::NotFound && !create {
            return Ok(None);
        }
        return Err(e.into());
    }
    let guard = stage::private(root).map_err(probe_error)?;
    if create {
        // Join the kernel's queue with every other first-use contender.
        // The lock covers publication only, never an admission decision.
        retry_on_intr(|| flock(&guard, FlockOperation::LockExclusive))?;
    }
    let meta = guard.metadata()?;
    let current = stage::private(root).map_err(probe_error)?.metadata()?;
    ensure!(
        (meta.dev(), meta.ino()) == (current.dev(), current.ino()),
        Refusal::Store
    );
    let mut entries = fs::read_dir(root)?;
    if let Some(entry) = entries.next() {
        ensure!(
            entry?.file_name() == "portable-rust" && entries.next().is_none(),
            Refusal::Store
        );
    } else if create && matches!(access, Access::Writer) {
        initialize(root, id, admission)?;
    } else {
        return Ok(None);
    }
    let dir = directory(root);
    probe(&dir, id, &access).map_err(probe_error)?;
    drop(guard);
    let path = dir.join("ledger");
    // Only the already-proven owner's operator can recover a hot journal.
    // External observation must instead refuse if a write would be needed.
    let db = match access {
        Access::Query => open_query_only(&path, WAIT)?,
        Access::Writer => {
            let db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            db.busy_timeout(WAIT)?;
            configure_writer(&db)?;
            db.execute_batch("PRAGMA foreign_keys=ON")?;
            db
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        Access::Observer => readonly(&path)?,
    };
    check(&db, id)?;
    Ok(Some(Ledger(db, id.clone(), None, Default::default())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::portable::diagnostic;
    use rusqlite::ffi;
    use std::os::unix::fs::PermissionsExt;

    thread_local! {
        // How many reads of a stored column succeed, then what fails the rest.
        static STORED: Cell<(usize, libc::c_int)> = const { Cell::new((usize::MAX, 0)) };
    }

    // SQLite returns this code from the statement, as for a failed page.
    unsafe extern "C" fn stored(
        ctx: *mut ffi::sqlite3_context,
        _: libc::c_int,
        args: *mut *mut ffi::sqlite3_value,
    ) {
        let (left, code) = STORED.get();
        if left == 0 {
            // SAFETY: SQLite owns the live result context for this call.
            unsafe { ffi::sqlite3_result_error_code(ctx, code) }
        } else {
            STORED.set((left - 1, code));
            // SAFETY: as above, and it registers exactly one argument.
            unsafe { ffi::sqlite3_result_value(ctx, *args) }
        }
    }

    // Shadow a table on this connection only. Every other statement and
    // connection still sees the real committed rows.
    fn shadow(db: &Connection, view: &str) -> Result<()> {
        // SAFETY: register a static callback for one argument on this test
        // connection only. No application pointer or borrowed data escapes.
        let rc = unsafe {
            ffi::sqlite3_create_function_v2(
                db.handle(),
                c"stored".as_ptr(),
                1,
                ffi::SQLITE_UTF8,
                std::ptr::null_mut(),
                Some(stored),
                None,
                None,
                None,
            )
        };
        assert_eq!(rc, ffi::SQLITE_OK);
        db.execute_batch(view)?;
        Ok(())
    }

    const PENDING: &str = "CREATE TEMP VIEW pending AS
        SELECT name,stored(seq) AS seq,phase,due_ms,work FROM main.pending";
    const AUTHORITY: &str = "CREATE TEMP VIEW authority AS
        SELECT slot,revision,stored(epoch) AS epoch,mode,owner,session FROM main.authority";

    fn sqlite_code(error: &anyhow::Error) -> Option<libc::c_int> {
        error
            .downcast_ref::<rusqlite::Error>()
            .and_then(rusqlite::Error::sqlite_error)
            .map(|e| e.extended_code)
    }

    #[test]
    fn a_republished_journal_must_be_opened_and_checked_afresh() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (_, store, _) = active_store(root.path())?;
        let path = directory(root.path()).join("ledger-journal");
        let ledger = path.with_file_name("ledger");
        fs::set_permissions(ledger, fs::Permissions::from_mode(0o600))?;
        let begin = "BEGIN IMMEDIATE; UPDATE authority SET epoch=epoch+1";
        store.0.execute_batch(begin)?;
        let old = stage::open(&path)?;
        store.0.execute_batch("ROLLBACK")?;
        assert_eq!(old.metadata()?.nlink(), 0);
        // Feed the inode of a real deletion to the path-lookup branch too.
        assert!(retry_journal(old.metadata(), Duration::ZERO)?);
        let timeout = retry_journal(old.metadata(), WAIT).unwrap_err();
        let refusal = timeout.downcast_ref::<Refusal>();
        assert!(matches!(refusal, Some(Refusal::Io)));
        let unlinked = old.try_clone()?;
        let absent = stage::open(&path);
        assert!(absent.as_ref().is_err_and(missing));
        store.0.execute_batch(begin)?;
        let current = path.metadata()?.ino();
        assert_ne!(current, old.metadata()?.ino());
        for observed in [Ok(old), absent] {
            let reopened = fresh_journal(&path, observed)?.unwrap();
            assert_eq!(reopened.metadata()?.ino(), current);
        }
        // An open failure on a valid replacement is neither proof of
        // deletion nor proof of a foreign object, even for ENXIO.
        for errno in [libc::EIO, libc::ENXIO] {
            let failed = Err(io::Error::from_raw_os_error(errno).into());
            let error = probe_error(fresh_journal(&path, failed).unwrap_err());
            assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        }
        unlinked.set_permissions(fs::Permissions::from_mode(0o644))?;
        for error in [
            retry_journal(unlinked.metadata(), Duration::ZERO).unwrap_err(),
            fresh_journal(&path, Ok(unlinked)).unwrap_err(),
        ] {
            let refusal = error.downcast_ref::<Refusal>();
            assert!(matches!(refusal, Some(Refusal::Store)));
        }
        store.0.execute_batch("ROLLBACK")?;
        assert!(journal(&path)?.is_none());
        Ok(())
    }

    #[test]
    fn a_live_rollback_loop_can_unlink_during_either_journal_lookup() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (_, store, _) = active_store(root.path())?;
        let path = directory(root.path()).join("ledger-journal");
        let ledger = path.with_file_name("ledger");
        fs::set_permissions(ledger, fs::Permissions::from_mode(0o600))?;
        thread::scope(|scope| -> Result<()> {
            let reader = scope.spawn(|| -> Result<()> {
                for _ in 0..4096 {
                    drop(journal(&path)?);
                }
                Ok(())
            });
            let churn = "BEGIN IMMEDIATE; UPDATE authority SET epoch=epoch+1; ROLLBACK";
            for _ in 0..256 {
                store.0.execute_batch(churn)?;
            }
            reader.join().unwrap()
        })?;
        assert!(journal(&path)?.is_none());
        Ok(())
    }

    #[test]
    fn publication_requires_a_same_device_parent() -> Result<()> {
        let mount = Path::new("/dev/shm");
        if mount.metadata()?.dev() != Path::new("/dev").metadata()?.dev() {
            let error = publication_parent(mount).unwrap_err();
            assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        }
        Ok(())
    }

    const PLAN: &[u8] = include_bytes!("../../../../../../conformance/v1/descriptor.json");

    fn active_store(root: &Path) -> Result<(Descriptor, Ledger, Authority)> {
        let d = Descriptor::new(PLAN)?;
        let (store, active) = admitted(root, &d, json!({"path":"/input"}))?;
        Ok((d, store, active))
    }

    fn admitted(root: &Path, d: &Descriptor, input: Value) -> Result<(Ledger, Authority)> {
        initialize(root, &d.id, None)?;
        let mut store = connect(root, d)?;
        let request = d.request("run", "check", input)?;
        admit(&mut store, d, "run", request)?;
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let active = Authority::read(&tx, &d.id)?.acquire(&tx)?;
        commit(tx, &d.id, None)?;
        Ok((store, active))
    }

    fn connect(root: &Path, d: &Descriptor) -> Result<Ledger> {
        let db = Connection::open(directory(root).join("ledger"))?;
        db.busy_timeout(Duration::ZERO)?;
        Ok(Ledger(db, d.id.clone(), None, Default::default()))
    }

    fn assert_busy_abort(error: anyhow::Error) {
        assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        assert_eq!(
            error
                .downcast_ref::<rusqlite::Error>()
                .and_then(rusqlite::Error::sqlite_error_code),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
    }

    fn stage_release(tx: &Connection, worker: &Authority) -> Result<()> {
        worker.transition(tx, "IDLE")?;
        tx.execute(
            "INSERT INTO worker_releases(epoch,session_digest) VALUES(?1,?2)",
            worker.release_key()?,
        )?;
        Ok(())
    }

    #[test]
    fn an_older_store_cannot_prove_which_admission_committed() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, store, _) = active_store(root.path())?;
        store.0.execute_batch("PRAGMA user_version=102")?;
        let error = check(&store.0, &d.id).unwrap_err();
        let refusal = error.downcast_ref::<Refusal>();
        assert!(matches!(refusal, Some(Refusal::Store)));
        Ok(())
    }

    #[test]
    fn offline_epoch_exhaustion_is_not_a_stale_start() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, _) = active_store(root.path())?;
        store.0.execute(
            "UPDATE authority SET epoch=?1,mode='IDLE',session=NULL",
            [codec::MAX],
        )?;
        let request = d.request("new", "check", Value::Null)?;
        let error = admit(&mut store, &d, "new", request).unwrap_err();
        assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        assert!(History::load(&store.0, &d, "new")?.is_none());
        Ok(())
    }

    #[test]
    fn a_failed_projection_read_after_the_admission_seal_is_io() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, _) = active_store(root.path())?;
        // Shadow only the projection read. Authority, seal and event
        // replay still see the real committed rows.
        AFTER_ADMISSION_COMMIT.set(Some(|db, _, _| {
            STORED.set((0, ffi::SQLITE_IOERR_READ));
            shadow(
                db,
                "CREATE TEMP VIEW projections AS
                 SELECT name,stored(data) AS data,chain FROM main.projections",
            )
        }));
        let request = d.request("live", "check", Value::Null)?;
        for error in [
            admit(&mut store, &d, "live", request.clone()).unwrap_err(),
            read(&mut store, &d, "live", false).unwrap_err(),
            admit(&mut store, &d, "live", request.clone()).unwrap_err(),
        ] {
            assert_eq!(sqlite_code(&error), Some(ffi::SQLITE_IOERR_READ));
            assert_eq!(diagnostic(&error), (6, "IO"));
        }
        store.0.execute_batch("DROP VIEW temp.projections")?;
        assert_eq!(admit(&mut store, &d, "live", request)?["replayed"], true);
        assert_eq!(checked(&store.0, &d, "live")?.run.seq, 1);
        Ok(())
    }

    #[test]
    fn no_failed_read_of_the_fence_makes_its_worker_stale() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let (h, _) = start_attempt(&mut store, &d, active.row.epoch)?;
        for (table, view) in [("pending", PENDING), ("authority", AUTHORITY)] {
            shadow(&store.0, view)?;
            for (code, class) in [
                (ffi::SQLITE_IOERR_READ, "IO"),
                (ffi::SQLITE_CANTOPEN, "IO"),
                (ffi::SQLITE_CORRUPT, "INTEGRITY"),
                (ffi::SQLITE_NOTADB, "INTEGRITY"),
            ] {
                // Fail each read in turn until none is left to fail.
                let mut passed = 0;
                loop {
                    STORED.set((passed, code));
                    let tx = store.0.transaction()?;
                    let Err(error) = worker::fenced(&tx, &d, &active, &h.run) else {
                        break;
                    };
                    assert_eq!(sqlite_code(&error), Some(code), "{table} {passed}");
                    assert_eq!(diagnostic(&error), (6, class), "{table} {passed}");
                    passed += 1;
                }
                // The verified row and then the comparison both need it.
                assert!(passed >= 2, "{table}");
            }
            store.0.execute_batch(&format!("DROP VIEW temp.{table}"))?;
        }
        Ok(())
    }

    #[test]
    fn a_report_is_stale_only_after_a_completed_comparison() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let (h, _) = start_attempt(&mut store, &d, active.row.epoch)?;
        let run = &h.run;
        let report = worker::Submission::for_run(run)?;
        for (table, view) in [("pending", PENDING), ("authority", AUTHORITY)] {
            shadow(&store.0, view)?;
            for passed in 0..2 {
                STORED.set((passed, ffi::SQLITE_IOERR_READ));
                let result = worker::settle(&mut store, &d, &active, run, &report, None);
                let error = result.err().context("settled without its fence")?;
                assert_eq!(sqlite_code(&error), Some(ffi::SQLITE_IOERR_READ));
                assert_eq!(diagnostic(&error), (6, "IO"), "{table} {passed}");
            }
            store.0.execute_batch(&format!("DROP VIEW temp.{table}"))?;
        }

        // The authority still matches. Losing the run or its queue entry
        // cannot mean that another writer took it over.
        for damage in [
            "CREATE TEMP VIEW runs AS SELECT * FROM main.runs WHERE 0",
            "CREATE TEMP VIEW pending AS SELECT * FROM main.pending WHERE 0",
            "CREATE TEMP VIEW pending AS
             SELECT name,seq+1 AS seq,phase,due_ms,work FROM main.pending",
        ] {
            store.0.execute_batch(damage)?;
            let result = worker::settle(&mut store, &d, &active, run, &report, None);
            let error = result.err().context("settled a damaged run")?;
            assert_eq!(diagnostic(&error), (6, "INTEGRITY"), "{damage}");
            let table = damage.split_whitespace().nth(3).context("no table")?;
            store.0.execute_batch(&format!("DROP VIEW temp.{table}"))?;
        }

        // Intact rows that no longer match are an authentic stale report.
        let mut behind = run.clone();
        behind.seq -= 1;
        let mut other = active.clone();
        other.session = Some(nonce(&store.0)?);
        for (owner, run) in [(&active, &behind), (&other, run)] {
            let result = worker::settle(&mut store, &d, owner, run, &report, None);
            let error = result.err().context("settled a stale report")?;
            assert_eq!(diagnostic(&error), (4, "STALE_EPOCH"));
        }
        assert_eq!(checked(&store.0, &d, "run")?.chain, h.chain);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let next = active.acquire(&tx)?;
        let mut lost = checked_for(&tx, &d, "run", &active)?;
        lost.publish(&tx, Change::Abandon, &[], next.row.epoch, 3)?;
        commit(tx, &d.id, None)?;
        let result = worker::settle(&mut store, &d, &active, run, &report, None);
        let error = result.err().context("settled after a takeover")?;
        assert_eq!(diagnostic(&error), (4, "STALE_EPOCH"));
        assert_eq!(checked(&store.0, &d, "run")?.chain, lost.chain);
        Ok(())
    }

    #[cfg(all(feature = "portable-test", debug_assertions))]
    #[test]
    fn a_storage_failure_cannot_pass_for_a_rejected_stale_binding() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let (h, _) = start_attempt(&mut store, &d, active.row.epoch)?;
        // Another epoch or session is refused on the authority row alone.
        let owner = ["stale-epoch", "stale-session"];
        let report = [
            "stale-head",
            "stale-attempt",
            "stale-generation",
            "stale-fence",
        ];
        for inject in owner.into_iter().chain(report) {
            worker::challenge(&mut store, &d, &active, &h.run, inject, None)?;
            assert_eq!(checked(&store.0, &d, "run")?.chain, h.chain);
        }
        let mut credited = |view: &str, least: usize, inject: &str| -> Result<()> {
            shadow(&store.0, view)?;
            // Fail each read in turn until the refusal needs no more.
            let mut passed = 0;
            loop {
                STORED.set((passed, ffi::SQLITE_IOERR_READ));
                let result = worker::challenge(&mut store, &d, &active, &h.run, inject, None);
                let Err(error) = result else { break };
                assert_eq!(sqlite_code(&error), Some(ffi::SQLITE_IOERR_READ));
                assert_eq!(diagnostic(&error), (6, "IO"), "{inject} {passed}");
                passed += 1;
            }
            assert!(passed >= least, "{inject} {passed}");
            let table = view.split_whitespace().nth(3).context("no table")?;
            store.0.execute_batch(&format!("DROP VIEW temp.{table}"))?;
            Ok(())
        };
        for inject in owner {
            credited(AUTHORITY, 1, inject)?;
        }
        for inject in report {
            // A different queued head already decides the final comparison.
            // SQLite need not read the authority row a second time.
            let least = if inject == "stale-head" { 1 } else { 2 };
            credited(AUTHORITY, least, inject)?;
            credited(PENDING, 2, inject)?;
        }
        assert_eq!(checked(&store.0, &d, "run")?.chain, h.chain);
        Ok(())
    }

    #[test]
    fn damage_found_outside_replay_is_not_unavailable_storage() {
        for (code, class) in [
            (ffi::SQLITE_CORRUPT, "INTEGRITY"),
            (ffi::SQLITE_CORRUPT_INDEX, "INTEGRITY"),
            (ffi::SQLITE_NOTADB, "INTEGRITY"),
            (ffi::SQLITE_IOERR_READ, "IO"),
            (ffi::SQLITE_BUSY, "IO"),
            (ffi::SQLITE_FULL, "IO"),
        ] {
            let failure = || {
                let error = rusqlite::Error::SqliteFailure(ffi::Error::new(code), None);
                anyhow::Error::from(error)
            };
            // A timer or ready-queue query adds no class of its own.
            assert_eq!(diagnostic(&failure()), (6, class));
            // An existing class, such as a failed commit, still decides.
            let classified = failure().context(Refusal::Io);
            assert_eq!(diagnostic(&classified), (6, "IO"));
        }
    }

    #[test]
    fn a_damaged_authority_row_is_not_unavailable_storage() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        shadow(&store.0, AUTHORITY)?;
        for (code, class) in [
            (ffi::SQLITE_CORRUPT, "INTEGRITY"),
            (ffi::SQLITE_NOTADB, "INTEGRITY"),
            (ffi::SQLITE_IOERR_READ, "IO"),
            (ffi::SQLITE_BUSY, "IO"),
        ] {
            STORED.set((0, code));
            let error = Authority::read(&store.0, &d.id)
                .err()
                .context("accepted an unreadable authority")?;
            assert_eq!(sqlite_code(&error), Some(code));
            assert_eq!(diagnostic(&error), (6, class));
        }
        store.0.execute_batch("DROP VIEW temp.authority")?;
        assert!(Authority::read(&store.0, &d.id)? == active);

        // Another owner's row is readable, so it stays a foreign store.
        store
            .0
            .execute_batch("UPDATE authority SET revision='other'")?;
        let error = read(&mut store, &d, "run", false).unwrap_err();
        assert_eq!(diagnostic(&error), (5, "WRONG_STORE"));
        store.0.execute(
            "UPDATE authority SET revision=?1,epoch=-1,mode='IDLE',session=NULL",
            [&d.id.revision_id],
        )?;
        let request = d.request("run", "check", json!({"path":"/input"}))?;
        for error in [
            read(&mut store, &d, "run", false).unwrap_err(),
            read(&mut store, &d, "run", true).unwrap_err(),
            admit(&mut store, &d, "run", request).unwrap_err(),
            drain(&mut store, 2).unwrap_err(),
        ] {
            assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        }
        Ok(())
    }

    #[test]
    fn a_sealed_admission_requires_the_run_and_projection() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, _) = active_store(root.path())?;
        let absent = read(&mut store, &d, "live", false).unwrap_err();
        assert_eq!(diagnostic(&absent), (3, "NOT_FOUND"));
        AFTER_ADMISSION_COMMIT.set(Some(|db, _, _| {
            db.execute_batch("CREATE TEMP VIEW runs AS SELECT * FROM main.runs WHERE 0")?;
            Ok(())
        }));
        let request = d.request("live", "check", Value::Null)?;
        let error = admit(&mut store, &d, "live", request).unwrap_err();
        assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        store.0.execute_batch("DROP VIEW temp.runs")?;

        AFTER_ADMISSION_COMMIT.set(Some(|db, _, h| {
            db.execute("DELETE FROM projections WHERE name=?1", [h.run.name()])?;
            Ok(())
        }));
        let request = d.request("other", "check", Value::Null)?;
        let error = admit(&mut store, &d, "other", request).unwrap_err();
        assert!(matches!(
            error.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::QueryReturnedNoRows)
        ));
        assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        Ok(())
    }

    #[test]
    fn the_admission_nonce_cannot_be_the_authorizing_session() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let request = d.request("live", "check", Value::Null)?;
        admit(&mut store, &d, "live", request.clone())?;
        let (event, private): (String, String) = store.0.query_row(
            "SELECT event,private FROM events WHERE name='live' AND seq=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut change: Change = serde_json::from_str(&private)?;
        let Change::Admit { session, nonce, .. } = &mut change else {
            bail!("missing admission")
        };
        assert!(Some(session.as_str()) == active.session.as_deref());
        assert!(nonce != session);
        nonce.clone_from(session);

        // Reseal both rows. The public event and the session digest in
        // the projection are unchanged, so only the receipt rule can fail.
        let event: Value = serde_json::from_str(&event)?;
        let sealed = serde_json::to_vec(&("", event, &change, codec::sha(&[])))?;
        let chain = codec::sha(&sealed);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        tx.execute(
            "UPDATE events SET private=?1,chain=?2 WHERE name='live' AND seq=1",
            params![serde_json::to_string(&change)?, chain],
        )?;
        tx.execute("UPDATE projections SET chain=?1 WHERE name='live'", [chain])?;
        tx.commit()?;
        let error = admit(&mut store, &d, "live", request).unwrap_err();
        assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        assert_eq!(error.root_cause().to_string(), "invalid admission receipt");

        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut fresh = History::new("fresh", d.request("fresh", "check", Value::Null)?, &d)?;
        save_request(&tx, &fresh.run)?;
        let result = fresh.publish(&tx, change, &[], active.row.epoch, 7);
        assert_eq!(result.unwrap_err().to_string(), "invalid admission receipt");
        Ok(())
    }

    fn replace_and_claim(
        db: &mut Connection,
        d: &Descriptor,
        original: &History,
    ) -> Result<History> {
        let tx = db.transaction_with_behavior(Immediate)?;
        let next = Authority::read(&tx, &d.id)?.acquire(&tx)?;
        commit(tx, &d.id, None)?;
        let tx = db.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, d, original.run.name())?;
        assert_eq!(h.chain, original.chain);
        let claim = Change::Claim { nonce: nonce(&tx)? };
        h.publish(&tx, claim, &[], next.row.epoch, now()?)?;
        commit(tx, &d.id, Some(&h))?;
        Ok(h)
    }

    #[test]
    fn the_creating_start_returns_the_cursor_after_a_lost_commit_reply() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let request = d.request("live", "check", Value::Null)?;
        AFTER_ADMISSION_COMMIT.set(Some(|db, d, original| {
            assert_eq!(original.status(), "READY");
            let mut peer = Connection::open(db.path().context("missing ledger path")?)?;
            replace_and_claim(&mut peer, d, original)?;
            Ok(())
        }));
        let created = admit(&mut store, &d, "live", request.clone())?;
        let live = checked(&store.0, &d, "live")?;
        assert_eq!(created["replayed"], false);
        assert_eq!(created["current"]["status"], "CLAIMED");
        assert_eq!(created["current"], live.data["cursor"]["current"]);
        assert_eq!(live.data["receipt"]["admissionEpoch"], active.row.epoch);
        assert_eq!(
            live.data["receipt"]["admissionSessionDigest"],
            active.release_key()?.1
        );
        let replay = admit(&mut store, &d, "live", request)?;
        assert_eq!(replay["replayed"], true);
        assert_eq!(replay["current"], created["current"]);
        Ok(())
    }

    #[test]
    fn same_millisecond_admissions_cannot_confirm_each_others_commit() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let mut peer = Connection::open(directory(root.path()).join("ledger"))?;
        let stage = |tx: &rusqlite::Transaction<'_>| -> Result<History> {
            let request = d.request("live", "check", json!({"path":"/input"}))?;
            let mut h = History::new("live", request, &d)?;
            save_request(tx, &h.run)?;
            h.publish(tx, active.admission(tx, &d.id)?, &[], active.row.epoch, 7)?;
            Ok(h)
        };
        // A shared reader forces an explicit BUSY rollback. No readback
        // may convert that failure to a successful creation.
        let read = peer.transaction()?;
        assert!(Authority::read(&read, &d.id)? == active);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut lost = stage(&tx)?;
        assert_busy_abort(commit_admission(tx, &d, &mut lost).unwrap_err());
        assert!(store.0.is_autocommit());
        assert!(History::load(&read, &d, "live")?.is_none());
        drop(read);

        // Complete the transactions behind the handles so COMMIT reports
        // an error in autocommit mode. Another writer wins before readback.
        let first = store.0.transaction_with_behavior(Immediate)?;
        let mut rolled_back = stage(&first)?;
        first.execute_batch("ROLLBACK")?;
        let second = peer.transaction_with_behavior(Immediate)?;
        let mut winner = stage(&second)?;
        second.execute_batch("COMMIT")?;
        assert_eq!(rolled_back.data, winner.data);
        assert_ne!(rolled_back.chain, winner.chain);
        let error = commit_admission(first, &d, &mut rolled_back).unwrap_err();
        assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        let original = checked(&store.0, &d, "live")?;
        assert_eq!(original.chain, winner.chain);
        assert_ne!(original.chain, lost.chain);
        let advanced = replace_and_claim(&mut store.0, &d, &original)?;
        commit_admission(second, &d, &mut winner)?;
        assert_eq!(winner.run.seq, 2);
        assert_eq!(winner.status(), "CLAIMED");
        assert_eq!(winner.chain, advanced.chain);
        assert_eq!(winner.data["cursor"], advanced.data["cursor"]);
        assert_eq!(winner.data["receipt"], original.data["receipt"]);
        let reply = admit(&mut store, &d, "live", winner.run.request)?;
        assert_eq!(reply["replayed"], true);
        let receipt: String = store.0.query_row(
            "SELECT json_extract(private,'$.nonce') FROM events WHERE name='live' AND seq=1",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(receipt.len(), 32);
        assert!(!original.data.to_string().contains(&receipt));
        assert!(!advanced.data.to_string().contains(&receipt));
        assert!(!reply.to_string().contains(&receipt));
        // Matching seal columns alone cannot validate damaged private bytes.
        store.0.execute(
            "UPDATE events SET private=json_remove(private,'$.nonce') WHERE name='live' AND seq=1",
            [],
        )?;
        let read = store.0.transaction()?;
        let error = confirm_admission(&read, &d, &original)
            .err()
            .context("accepted damaged admission")?;
        assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        Ok(())
    }

    #[test]
    fn admission_readback_preserves_the_creator_after_drain_and_replacement() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let offline = checked(&store.0, &d, "run")?;
        assert_eq!(offline.data["receipt"]["admissionEpoch"], 1);
        let request = d.request("live", "check", json!({"path":"/input"}))?;
        assert_eq!(admit(&mut store, &d, "live", request)?["replayed"], false);
        let live = checked(&store.0, &d, "live")?;
        assert_eq!(live.data["receipt"]["admissionEpoch"], active.row.epoch);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        active.transition(&tx, "DRAINING")?;
        let draining = Authority::read(&tx, &d.id)?;
        commit_checked(tx, &d.id, None, Some(&active))?;
        let read = store.0.transaction()?;
        for h in [&offline, &live] {
            assert_eq!(confirm_admission(&read, &d, h)?.chain, h.chain);
        }
        drop(read);

        let tx = store.0.transaction_with_behavior(Immediate)?;
        stage_release(&tx, &draining)?;
        commit_checked(tx, &d.id, None, Some(&draining))?;
        let read = store.0.transaction()?;
        let idle = Authority::read(&read, &d.id)?;
        assert!(idle.row.is_idle());
        assert_eq!(confirm_admission(&read, &d, &live)?.chain, live.chain);
        drop(read);

        let tx = store.0.transaction_with_behavior(Immediate)?;
        let next = idle.acquire(&tx)?;
        commit(tx, &d.id, None)?;
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut current = checked(&tx, &d, "run")?;
        let claim = Change::Claim { nonce: nonce(&tx)? };
        current.publish(&tx, claim, &[], next.row.epoch, 10)?;
        commit(tx, &d.id, Some(&current))?;
        let read = store.0.transaction()?;
        let confirmed = confirm_admission(&read, &d, &offline)?;
        assert_eq!(confirmed.status(), "CLAIMED");
        assert_eq!(confirmed.data["receipt"], offline.data["receipt"]);
        assert_eq!(confirm_admission(&read, &d, &live)?.chain, live.chain);
        Ok(())
    }

    #[test]
    fn a_busy_drain_cannot_borrow_a_competitors_transition_or_release() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let mut peer = Connection::open(directory(root.path()).join("ledger"))?;
        let read = peer.transaction()?;
        assert!(Authority::read(&read, &d.id)? == active);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        active.transition(&tx, "DRAINING")?;
        let lost = active.drain_nonce(&tx)?.unwrap();
        assert_busy_abort(commit_checked(tx, &d.id, None, Some(&active)).unwrap_err());
        assert!(store.0.is_autocommit());
        assert!(Authority::read(&store.0, &d.id)? == active);
        assert!(active.drain_nonce(&store.0)?.is_none());
        let error = confirm_drain(&read, &d.id, &active, Some(&lost)).unwrap_err();
        assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        drop(read);

        // A second connection now wins the identical CAS. Challenge the
        // ambiguous-outcome path with both callers' actual transaction IDs.
        let tx = peer.transaction_with_behavior(Immediate)?;
        active.transition(&tx, "DRAINING")?;
        let winner = active.drain_nonce(&tx)?.unwrap();
        let worker = Authority::read(&tx, &d.id)?;
        commit_checked(tx, &d.id, None, Some(&active))?;
        let check = || -> Result<()> {
            let read = store.0.unchecked_transaction()?;
            confirm_drain(&read, &d.id, &active, Some(&winner))?;
            let error = confirm_drain(&read, &d.id, &active, Some(&lost)).unwrap_err();
            let refusal = error.downcast_ref::<Refusal>();
            assert!(matches!(refusal, Some(Refusal::Stale)));
            Ok(())
        };
        check()?;
        let tx = peer.transaction_with_behavior(Immediate)?;
        stage_release(&tx, &worker)?;
        commit_checked(tx, &d.id, None, Some(&worker))?;
        check()
    }

    #[test]
    fn ambiguous_release_distinguishes_takeover_from_acquisition_after_idle() -> Result<()> {
        for takeover in [false, true] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let tx = store.0.transaction_with_behavior(Immediate)?;
            active.transition(&tx, "DRAINING")?;
            let request = active.drain_nonce(&tx)?.unwrap();
            let worker = Authority::read(&tx, &d.id)?;
            commit_checked(tx, &d.id, None, Some(&active))?;
            let mut peer = Connection::open(directory(root.path()).join("ledger"))?;
            let read = peer.transaction()?;
            let error = confirm_drain(&read, &d.id, &worker, None).unwrap_err();
            assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
            let tx = store.0.transaction_with_behavior(Immediate)?;
            stage_release(&tx, &worker)?;
            if takeover {
                assert_busy_abort(commit_checked(tx, &d.id, None, Some(&worker)).unwrap_err());
                drop(read);
            } else {
                drop(read);
                commit_checked(tx, &d.id, None, Some(&worker))?;
            }

            let tx = peer.transaction_with_behavior(Immediate)?;
            let prior = Authority::read(&tx, &d.id)?;
            let mut other = worker.clone();
            other.session = Some(nonce(&tx)?);
            if takeover {
                assert!(prior == worker);
            } else {
                assert!(prior.row.is_idle());
                confirm_drain(&tx, &d.id, &worker, None)?;
                assert!(confirm_drain(&tx, &d.id, &other, None).is_err());
            }
            let next = prior.acquire(&tx)?;
            commit(tx, &d.id, None)?;
            let check = || -> Result<()> {
                let read = store.0.unchecked_transaction()?;
                let error = confirm_drain(&read, &d.id, &other, None).unwrap_err();
                let refusal = error.downcast_ref::<Refusal>();
                assert!(matches!(refusal, Some(Refusal::Stale)));
                for result in [
                    confirm_drain(&read, &d.id, &worker, None),
                    confirm_drain(&read, &d.id, &active, Some(&request)),
                ] {
                    if takeover {
                        let error = result.unwrap_err();
                        let refusal = error.downcast_ref::<Refusal>();
                        assert!(matches!(refusal, Some(Refusal::Stale)));
                    } else {
                        result?;
                    }
                }
                Ok(())
            };
            check()?;
            // Even the successor's own IDLE receipt proves nothing about
            // the previous session if it was directly replaced.
            let tx = peer.transaction_with_behavior(Immediate)?;
            next.transition(&tx, "DRAINING")?;
            commit_checked(tx, &d.id, None, Some(&next))?;
            let tx = peer.transaction_with_behavior(Immediate)?;
            let later = Authority::read(&tx, &d.id)?;
            stage_release(&tx, &later)?;
            commit_checked(tx, &d.id, None, Some(&later))?;
            check()?;
        }
        Ok(())
    }

    #[test]
    fn commit_readback_needs_the_exact_session_and_the_sealed_decision() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        // A second connection holding a shared lock allows the claim write
        // but not COMMIT. A readback of the same epoch alone would accept it.
        let mut peer = Connection::open(directory(root.path()).join("ledger"))?;
        let read = peer.transaction()?;
        let mut lost = checked(&read, &d, "run")?;
        let claim = |tx: &rusqlite::Transaction<'_>, h: &mut History| {
            h.publish(
                tx,
                Change::Claim { nonce: nonce(tx)? },
                &[],
                active.row.epoch,
                1,
            )
        };
        let tx = store.0.transaction_with_behavior(Immediate)?;
        claim(&tx, &mut lost)?;
        let error = commit(tx, &d.id, Some(&lost)).unwrap_err();
        assert!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
        drop(read);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut winner = checked(&tx, &d, "run")?;
        assert_eq!(winner.status(), "READY");
        claim(&tx, &mut winner)?;
        commit(tx, &d.id, Some(&winner))?;
        let read = peer.transaction()?;
        confirm(&read, &d.id, &active, Some(&winner))?;
        assert!(confirm(&read, &d.id, &active, Some(&lost)).is_err());
        let mut other = active.clone();
        other.session = Some(nonce(&read)?);
        assert!(confirm(&read, &d.id, &other, Some(&winner)).is_err());
        assert_eq!(checked(&read, &d, "run")?.run.seq, 2);
        drop(read);

        let tx = store.0.transaction_with_behavior(Immediate)?;
        active.transition(&tx, "DRAINING")?;
        let draining = Authority::read(&tx, &d.id)?;
        commit_checked(tx, &d.id, None, Some(&active))?;
        let read = peer.transaction()?;
        confirm(&read, &d.id, &active, None)?;
        confirm(&read, &d.id, &active, Some(&winner))?;
        assert!(confirm(&read, &d.id, &active, Some(&lost)).is_err());
        assert!(confirm(&read, &d.id, &other, Some(&winner)).is_err());
        drop(read);

        let tx = store.0.transaction_with_behavior(Immediate)?;
        let replacement = draining.acquire(&tx)?;
        let mut claim = checked_for(&tx, &d, "run", &draining)?;
        claim.publish(&tx, Change::Abandon, &[], replacement.row.epoch, 2)?;
        commit(tx, &d.id, None)?;
        let read = peer.transaction()?;
        confirm(&read, &d.id, &replacement, None)?;
        let error = confirm(&read, &d.id, &active, Some(&winner)).unwrap_err();
        let refusal = error.downcast_ref::<Refusal>();
        assert!(matches!(refusal, Some(Refusal::Stale)));
        Ok(())
    }

    fn start_attempt(store: &mut Ledger, d: &Descriptor, epoch: i64) -> Result<(History, Value)> {
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, d, "run")?;
        h.publish(&tx, Change::Claim { nonce: nonce(&tx)? }, &[], epoch, 1)?;
        commit(tx, &d.id, Some(&h))?;
        let start = h.start()?;
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let change = Change::Start {
            start: start.clone(),
        };
        h.publish(&tx, change, &[], epoch, 2)?;
        commit(tx, &d.id, Some(&h))?;
        Ok((h, start))
    }

    fn settle_attempt(
        store: &mut Ledger,
        h: &mut History,
        start: &Value,
        reply: &Value,
        observed: u64,
    ) -> Result<()> {
        let mut bytes = Vec::new();
        for frame in [start, reply] {
            codec::write(&mut bytes, &codec::canonical(frame))?;
        }
        let exit = json!({"leaderExitCode":0,"groupExited":true,
            "stdoutEnded":true,"reporterStopped":true});
        let tx = store.0.transaction_with_behavior(Immediate)?;
        h.publish(&tx, Change::Settle { exit }, &bytes, h.run.epoch, observed)?;
        commit(tx, &store.1, Some(h))
    }

    #[test]
    fn capture_commits_at_both_sides_of_the_safe_timer_limit() -> Result<()> {
        let max = 9_007_199_254_740_991_u64;
        for at in [max - 2001, max - 2000, max - 1999] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let (mut h, start) = start_attempt(&mut store, &d, active.row.epoch)?;
            let capture = h.data["cursor"]["continuationId"].clone();
            let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
                "attemptId":start["attemptId"],"type":"completed","result":"ok"});
            settle_attempt(&mut store, &mut h, &start, &reply, at)?;

            let retained = checked(&store.0, &d, "run")?;
            let cursor = &retained.data["cursor"];
            let attempt = &retained.data["attempts"][0];
            assert_eq!(retained.run.seq, 4);
            assert_eq!(attempt["status"], "COMPLETED");
            assert_eq!(
                attempt["settlement"]["terminalDigest"],
                codec::digest(&reply)
            );
            assert_eq!(retained.data["invocations"][0]["status"], "COMPLETED");
            let replay = admit(&mut store, &d, "run", h.run.request)?;
            assert_eq!(replay["replayed"], true);
            assert_eq!(replay["current"], cursor["current"]);
            let output = read(&mut store, &d, "run", true)?;
            assert_eq!(
                output["outputs"],
                json!([{"stepId":"capture","stepIndex":0,"value":"ok"}])
            );
            if at + 2000 <= max {
                assert_eq!(cursor["disposition"], "TIMER_WAITING");
                assert_eq!(cursor["current"]["stepId"], "wait");
                assert_eq!(retained.data["timer"]["scheduledAtUnixMs"], at);
                assert_eq!(retained.run.due_ms(), Some(at + 2000));
                assert!(output["terminal"].is_null());
            } else {
                assert_eq!(cursor["continuationId"], capture);
                assert_eq!(cursor["disposition"], "ACTIVITY_SUCCESSOR_FAILED");
                assert_eq!(
                    cursor["current"],
                    json!({"status":"FAILED","runStatus":"FAILED","invocationStatus":"COMPLETED",
                        "stepId":"capture","stepIndex":0})
                );
                assert!(retained.data["timer"].is_null());
                assert!(!store.0.prepare("SELECT 1 FROM pending")?.exists([])?);
                assert_eq!(
                    output["terminal"],
                    json!({"type":"failed","error":{"name":"WorkflowError",
                        "code":"workflow-activity-successor-failed",
                        "message":"Cannot materialize successor.","details":{"stepId":"wait"}}})
                );
            }
        }
        Ok(())
    }

    #[test]
    fn timer_overflow_requires_a_committed_settlement_at_the_retained_time() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let (mut h, start) = start_attempt(&mut store, &d, active.row.epoch)?;
        let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
            "attemptId":start["attemptId"],"type":"completed","result":"ok"});
        let at = codec::MAX - 1999;
        let mut peer = Connection::open(directory(root.path()).join("ledger"))?;
        let lock = peer.transaction()?;
        let before = checked(&lock, &d, "run")?;
        let error = settle_attempt(&mut store, &mut h, &start, &reply, at).unwrap_err();
        assert_busy_abort(error);
        drop(lock);
        let mut h = checked(&store.0, &d, "run")?;
        assert_eq!(h.data, before.data);
        assert_eq!(h.status(), "STARTED");
        settle_attempt(&mut store, &mut h, &start, &reply, at)?;

        // Reseal an earlier completion while keeping the failed projection
        // and timer:null. Replay must now require a timer at the safe limit.
        let (raw, private, bytes): (String, String, Vec<u8>) = store.0.query_row(
            "SELECT event,private,transcript FROM events WHERE seq=4",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let mut event: Value = serde_json::from_str(&raw)?;
        let change: Change = serde_json::from_str(&private)?;
        let seal = |event: &Value| -> Result<String> {
            let record = (&before.chain, event, &change, codec::sha(&bytes));
            Ok(codec::sha(&serde_json::to_vec(&record)?))
        };
        assert_eq!(seal(&event)?, h.chain);
        event["observedAtUnixMs"] = json!(at - 1);
        let chain = seal(&event)?;
        store.0.execute(
            "UPDATE events SET observed_ms=?1,event=?2,chain=?3 WHERE seq=4",
            params![at - 1, event.to_string(), chain],
        )?;
        store
            .0
            .execute("UPDATE projections SET chain=?1", [chain])?;
        for error in [
            read(&mut store, &d, "run", true).unwrap_err(),
            admit(&mut store, &d, "run", h.run.request).unwrap_err(),
        ] {
            assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
            assert_eq!(error.root_cause().to_string(), "changed history");
        }
        Ok(())
    }

    fn planned(steps: Value) -> Result<Descriptor> {
        let mut doc = codec::parse(PLAN)?;
        doc["contract"]["workflows"]["check"]["steps"] = steps;
        Descriptor::new(&codec::canonical(&doc))
    }

    fn activity(id: &str, input: Value) -> Value {
        json!({"id":id,"kind":"activity","activity":id,"input":input})
    }

    fn timer(id: &str, delay: u64) -> Value {
        json!({"id":id,"kind":"timer","delayMs":delay})
    }

    // Complete the first activity at 3 ms.
    fn complete(store: &mut Ledger, d: &Descriptor, epoch: i64, result: &Value) -> Result<History> {
        let (mut h, start) = start_attempt(store, d, epoch)?;
        let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
            "attemptId":start["attemptId"],"type":"completed","result":result});
        settle_attempt(store, &mut h, &start, &reply, 3)?;
        Ok(h)
    }

    fn fire(store: &mut Ledger, d: &Descriptor, observed: u64) -> Result<History> {
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, d, "run")?;
        let epoch = h.run.epoch;
        h.publish(&tx, Change::Fire, &[], epoch, observed)?;
        commit(tx, &d.id, Some(&h))?;
        Ok(h)
    }

    #[test]
    fn a_step_that_can_never_start_fails_the_run_at_the_one_before_it() -> Result<()> {
        let empty = json!({"input":"","caller":{"metadata":{}}});
        let room = 983_040 - codec::canonical(&empty).len();
        let first = activity("capture", json!({"kind":"literal","value":null}));
        // Every plan also holds this. It is too large, but no step selects it.
        let ignored = json!("x".repeat(983_041));
        let ok = json!("ok");
        for past in [false, true] {
            let selected = json!("x".repeat(room + usize::from(past)));
            let output = activity("verify", json!({"kind":"step-output","step":"capture"}));
            let input = activity("verify", json!({"kind":"workflow-input"}));
            // The wait is due at 8 ms. Firing it then puts the next timer
            // exactly at the limit.
            let (wait, again) = (timer("wait", 5), timer("again", codec::MAX - 8));
            let late = 8 + u64::from(past);
            for (steps, input, result, fired) in [
                (json!([first, output]), &ignored, &selected, None),
                (json!([first, wait, again]), &ignored, &ok, Some(late)),
                (json!([first, wait, input]), &selected, &ignored, Some(8)),
            ] {
                let root = tempfile::tempdir()?;
                let d = planned(steps)?;
                let (mut store, active) = admitted(root.path(), &d, input.clone())?;
                let mut before = checked(&store.0, &d, "run")?;
                let mut h = complete(&mut store, &d, active.row.epoch, result)?;
                if let Some(at) = fired {
                    before = h;
                    h = fire(&mut store, &d, at)?;
                }
                drop(store);

                // Replay has to reach the same decision from the rows alone.
                let mut store = connect(root.path(), &d)?;
                let retained = checked(&store.0, &d, "run")?;
                assert!(retained.data == h.data && retained.chain == h.chain);
                let cursor = &retained.data["cursor"];
                let replay = admit(&mut store, &d, "run", h.run.request)?;
                assert_eq!(replay["replayed"], true);
                assert_eq!(replay["current"], cursor["current"]);
                let shown = read(&mut store, &d, "run", true)?;
                let index = usize::from(fired.is_some());
                let outputs = shown["outputs"].as_array().context("missing outputs")?;
                assert_eq!(outputs.len(), index + 1);
                assert!(outputs[0]["value"] == *result);
                let work = store.0.prepare("SELECT 1 FROM pending")?.exists([])?;
                assert_eq!(work, !past);
                if !past {
                    assert_eq!(cursor["current"]["stepIndex"], index + 1);
                    assert!(shown["terminal"].is_null());
                    continue;
                }

                let (step, invocation, disposition, code) = if fired.is_some() {
                    assert_eq!(outputs[1]["value"]["firedAt"], json!(fired));
                    (
                        "wait",
                        Value::Null,
                        "TIMER_SUCCESSOR_FAILED",
                        "workflow-timer-successor-failed",
                    )
                } else {
                    (
                        "capture",
                        json!("COMPLETED"),
                        "ACTIVITY_SUCCESSOR_FAILED",
                        "workflow-activity-successor-failed",
                    )
                };
                let activation = &before.data["cursor"]["continuationId"];
                assert_eq!(&cursor["continuationId"], activation);
                assert_eq!(cursor["disposition"], disposition);
                assert_eq!(
                    cursor["current"],
                    json!({"status":"FAILED","runStatus":"FAILED","invocationStatus":invocation,
                        "stepId":step,"stepIndex":index})
                );
                // The step that could not start left nothing behind.
                let invocations = retained.data["invocations"].as_array();
                assert_eq!(invocations.map(Vec::len), Some(1));
                let kept = &retained.data["timer"];
                assert_eq!(kept["timerId"], before.data["timer"]["timerId"]);
                assert_eq!(kept["firedAtUnixMs"], json!(fired));
                let next = &retained.data["definition"]["steps"][index + 1]["id"];
                assert_eq!(
                    shown["terminal"],
                    json!({"type":"failed","error":{"name":"WorkflowError","code":code,
                        "message":"Cannot materialize successor.","details":{"stepId":next}}})
                );
            }
        }
        Ok(())
    }

    #[test]
    fn a_fire_that_does_not_commit_cannot_fail_the_run() -> Result<()> {
        let root = tempfile::tempdir()?;
        let first = activity("capture", json!({"kind":"literal","value":null}));
        let steps = json!([first, timer("wait", 5), timer("again", codec::MAX)]);
        let d = planned(steps)?;
        let (mut store, active) = admitted(root.path(), &d, Value::Null)?;
        let waiting = complete(&mut store, &d, active.row.epoch, &json!("ok"))?;
        let mut peer = connect(root.path(), &d)?;
        let lock = peer.0.transaction()?;
        assert_eq!(checked(&lock, &d, "run")?.chain, waiting.chain);
        let error = fire(&mut store, &d, 8).err();
        assert_busy_abort(error.context("fired past a reader")?);
        drop(lock);
        let retained = checked(&store.0, &d, "run")?;
        assert_eq!(retained.status(), "WAITING");
        assert_eq!(retained.chain, waiting.chain);
        fire(&mut store, &d, 8)?;
        assert_eq!(checked(&store.0, &d, "run")?.status(), "FAILED");
        Ok(())
    }

    #[test]
    fn a_missing_selected_output_aborts_the_fire() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let waiting = complete(&mut store, &d, active.row.epoch, &json!("ok"))?;
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut lost = checked(&tx, &d, "run")?;
        lost.run.outputs.clear();
        let result = lost.publish(&tx, Change::Fire, &[], active.row.epoch, 2003);
        assert_eq!(result.unwrap_err().to_string(), "missing step output");
        drop(tx);
        assert_eq!(checked(&store.0, &d, "run")?.chain, waiting.chain);
        assert_eq!(fire(&mut store, &d, 2003)?.status(), "READY");
        Ok(())
    }

    #[test]
    fn a_start_before_the_fire_is_refused_and_is_damaged_history() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let epoch = active.row.epoch;
        complete(&mut store, &d, epoch, &json!("ok"))?;
        fire(&mut store, &d, 2003)?;
        // A claim may be earlier than the fire, also for replay.
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, &d, "run")?;
        let claim = Change::Claim { nonce: nonce(&tx)? };
        h.publish(&tx, claim, &[], epoch, 2002)?;
        commit(tx, &d.id, Some(&h))?;
        let claimed = checked(&store.0, &d, "run")?;
        let begin = || -> Result<Change> {
            let start = claimed.start()?;
            Ok(Change::Start { start })
        };

        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, &d, "run")?;
        let error = h.publish(&tx, begin()?, &[], epoch, 2002).unwrap_err();
        assert_eq!(error.to_string(), "start before the fire");
        drop(tx);
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let mut h = checked(&tx, &d, "run")?;
        h.publish(&tx, begin()?, &[], epoch, 2003)?;
        commit(tx, &d.id, Some(&h))?;

        // Give the same start another time under a matching seal. Only the
        // one before the fire is damage.
        let query = "SELECT event FROM events WHERE seq=7";
        let raw: String = store.0.query_row(query, [], |r| r.get(0))?;
        let mut event: Value = serde_json::from_str(&raw)?;
        for (at, intact) in [(2004, true), (2002, false)] {
            event["observedAtUnixMs"] = json!(at);
            let record = (&claimed.chain, &event, begin()?, codec::sha(b""));
            let chain = codec::sha(&serde_json::to_vec(&record)?);
            store.0.execute(
                "UPDATE events SET observed_ms=?1,event=?2,chain=?3 WHERE seq=7",
                params![at, event.to_string(), chain],
            )?;
            store
                .0
                .execute("UPDATE projections SET chain=?1", [chain])?;
            let replay = checked(&store.0, &d, "run");
            if intact {
                assert_eq!(replay?.status(), "STARTED");
            } else {
                let error = replay.err().context("accepted an early start")?;
                assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
                assert_eq!(error.root_cause().to_string(), "start before the fire");
            }
        }
        Ok(())
    }

    #[test]
    fn a_run_that_waits_for_the_clock_does_not_hide_the_next() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        complete(&mut store, &d, active.row.epoch, &json!("ok"))?;
        fire(&mut store, &d, 2003)?;
        assert_eq!(worker::startable(&store.0, &d, &active, 2002)?, None);
        let request = d.request("other", "check", json!({"path":"/input"}))?;
        admit(&mut store, &d, "other", request)?;
        // The first run is still first in the queue.
        for (time, name) in [(2002, "other"), (2003, "run")] {
            let next = worker::startable(&store.0, &d, &active, time)?;
            assert_eq!(next.as_deref(), Some(name));
        }
        Ok(())
    }

    #[test]
    fn an_impossible_first_step_is_refused_before_admission() -> Result<()> {
        let request = activity("verify", json!({"kind":"workflow-input"}));
        for (first, input) in [
            (request, json!("x".repeat(983_040))),
            (timer("wait", codec::MAX), Value::Null),
        ] {
            let root = tempfile::tempdir()?;
            let d = planned(json!([first]))?;
            initialize(root.path(), &d.id, None)?;
            let mut store = connect(root.path(), &d)?;
            let request = d.request("run", "check", input)?;
            let error = admit(&mut store, &d, "run", request).unwrap_err();
            assert_eq!(error.to_string(), "impossible first step");
            assert!(!store.0.prepare("SELECT 1 FROM runs")?.exists([])?);
            assert_eq!(Authority::read(&store.0, &d.id)?.row.epoch, 0);
        }
        Ok(())
    }

    #[test]
    fn an_eof_decoding_retained_bytes_is_corrupt_history() -> Result<()> {
        let root = tempfile::tempdir()?;
        let (d, mut store, active) = active_store(root.path())?;
        let original = checked(&store.0, &d, "run")?;
        let (mut h, start) = start_attempt(&mut store, &d, active.row.epoch)?;
        let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
            "attemptId":start["attemptId"],"type":"completed","result":"ok"});
        settle_attempt(&mut store, &mut h, &start, &reply, 3)?;
        store.0.execute(
            "UPDATE events SET transcript=x'00' WHERE name='run' AND seq=?1",
            [h.run.seq],
        )?;
        let read = store.0.transaction()?;
        let error = confirm_admission(&read, &d, &original)
            .err()
            .context("accepted truncated transcript")?;
        let cause = error.downcast_ref::<io::Error>().context("missing EOF")?;
        assert_eq!(cause.kind(), io::ErrorKind::UnexpectedEof);
        assert_eq!(diagnostic(&error), (6, "INTEGRITY"));
        Ok(())
    }

    #[test]
    fn drain_after_start_or_settlement_still_allows_the_worker_to_release() -> Result<()> {
        for outstanding in [true, false] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let (mut h, start) = start_attempt(&mut store, &d, active.row.epoch)?;
            let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
                "attemptId":start["attemptId"],"type":"completed","result":"ok"});
            if !outstanding {
                settle_attempt(&mut store, &mut h, &start, &reply, 3)?;
            }
            let tx = store.0.transaction_with_behavior(Immediate)?;
            active.transition(&tx, "DRAINING")?;
            let draining = Authority::read(&tx, &d.id)?;
            commit_checked(tx, &d.id, None, Some(&active))?;

            let read = store.0.transaction()?;
            confirm(&read, &d.id, &active, Some(&h))?;
            if outstanding {
                require_fence(&read, &h.run, &d.id)?;
                assert_eq!(checked(&read, &d, "run")?.run.start_frame()?, start);
            }
            drop(read);
            if outstanding {
                settle_attempt(&mut store, &mut h, &start, &reply, 3)?;
            }
            let tx = store.0.transaction_with_behavior(Immediate)?;
            assert_eq!(checked(&tx, &d, "run")?.status(), "WAITING");
            stage_release(&tx, &draining)?;
            commit_checked(tx, &d.id, None, Some(&draining))?;
            let read = store.0.transaction()?;
            let idle = Authority::read(&read, &d.id)?;
            assert!(idle.row.is_idle() && active.released(&read, &idle)?);
            assert!(confirm(&read, &d.id, &active, Some(&h)).is_err());
        }
        Ok(())
    }

    #[test]
    fn retained_error_details_keep_all_their_authored_levels() -> Result<()> {
        for kind in ["failed", "protocol-failed"] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let (h, start) = start_attempt(&mut store, &d, active.row.epoch)?;
            let reply = |levels: usize| {
                let details = (1..levels).fold(json!({}), |inner, _| json!({"next":inner}));
                json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
                    "attemptId":start["attemptId"],"type":kind,
                    "error":{"code":"probe","name":"Probe","message":"failed","details":details}})
            };
            let mut over = checked(&store.0, &d, "run")?;
            let error = settle_attempt(&mut store, &mut over, &start, &reply(65), 3).unwrap_err();
            let reason = error.root_cause().to_string();
            assert_eq!(reason, "payload exceeds 64 levels of nesting");
            let mut exact = checked(&store.0, &d, "run")?;
            assert_eq!(exact.chain, h.chain);
            settle_attempt(&mut store, &mut exact, &start, &reply(64), 3)?;
            assert_eq!(checked(&store.0, &d, "run")?.chain, exact.chain);
            let output = read(&mut store, &d, "run", true)?;
            assert_eq!(output["terminal"]["type"], kind);
            assert_eq!(output["terminal"]["error"], reply(64)["error"]);
        }
        Ok(())
    }

    #[test]
    fn a_verified_protocol_failure_cannot_be_relabelled_as_application_failure() -> Result<()> {
        for (kind, disposition) in [("failed", "FAILED"), ("protocol-failed", "PROTOCOL_FAILED")] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let (mut h, start) = start_attempt(&mut store, &d, active.row.epoch)?;

            // Ledger fixture: vary only the terminal tag. The public triple
            // is identical, so verifying that triple alone loses information.
            let error = json!({"code":"probe","name":"Probe","message":"failed","details":{}});
            let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
                "attemptId":start["attemptId"],"type":kind,"error":error});
            settle_attempt(&mut store, &mut h, &start, &reply, 3)?;
            let retained = checked(&store.0, &d, "run")?;
            assert_eq!(retained.data["cursor"]["disposition"], disposition);
            let output = read(&mut store, &d, "run", true)?;
            assert_eq!(output["snapshot"]["status"], "FAILED");
            assert_eq!(output["outputs"], json!([]));
            assert_eq!(output["terminal"], json!({"type":kind,"error":error}));
            if kind == "protocol-failed" {
                store.0.execute(
                    "UPDATE projections SET data=json_set(data,'$.cursor.disposition','FAILED')",
                    [],
                )?;
                let error = read(&mut store, &d, "run", true).unwrap_err();
                let refusal = error.downcast_ref::<Refusal>();
                assert!(matches!(refusal, Some(Refusal::Integrity)));
            }
        }
        Ok(())
    }
}
