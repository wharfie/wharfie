//! No call to Ledger::open, including on an apparent first use. That entry
//! point may recover, initialize or upgrade an embedded Cargo store.
use super::*;
use crate::portable::stage;
use rustix::{
    fs::{FlockOperation, flock},
    io::retry_on_intr,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::PathBuf,
};

const VERSION: &str = "rust-portable-1";
const WAIT: Duration = Duration::from_secs(5);
const SCHEMA_EXTENSION: &str = "
    PRAGMA user_version=101;
    PRAGMA application_id=1464881744;
    CREATE TABLE binding(
        slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL
    ) STRICT;
    ALTER TABLE authority ADD COLUMN session TEXT CHECK(
        (mode='IDLE' AND session IS NULL) OR
        (mode!='IDLE' AND session IS NOT NULL AND length(session)=32
         AND session NOT GLOB '*[^0-9a-f]*'));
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

fn initialize(root: &Path, id: &Identity, _admission: Option<&str>) -> Result<()> {
    // Build a *complete* image before its only publication. Even a kill in
    // sqlite3_initialize leaves the locked root empty. A sibling staging
    // directory is never a candidate for discovery or crash recovery.
    let parent = root.parent().context(Refusal::Store)?;
    let temp = tempfile::Builder::new()
        .prefix(".wharfie-init-")
        .tempdir_in(parent)?;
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

fn regular(path: &Path) -> Result<File> {
    let file = stage::open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1 && meta.mode() & 0o077 == 0,
        Refusal::Store
    );
    Ok(file)
}

fn probe(dir: &Path, id: &Identity) -> Result<()> {
    stage::private(dir)?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        match entry.file_name().to_str() {
            Some("ledger-journal") => {
                // A concurrent commit may have removed the rollback journal.
                if let Err(e) = regular(&entry.path())
                    && !matches!(fs::symlink_metadata(entry.path()), Err(ref err) if err.kind() == io::ErrorKind::NotFound)
                {
                    return Err(e);
                }
            }
            Some("attempts" | "binding" | "ledger") => {}
            _ => bail!(Refusal::Store),
        }
    }
    stage::private(&dir.join("attempts"))?;
    let mut marker = Vec::new();
    regular(&dir.join("binding"))?
        .take(4097)
        .read_to_end(&mut marker)?;
    let record = codec::parse(&marker)?;
    ensure!(
        record["identity"] == identity(id) && record["state"] == "ready",
        Refusal::Store
    );
    let path = dir.join("ledger");
    regular(&path)?;
    // The ownership and DDL pages are immutable for this schema. Probe
    // those *only* without journal processing, even for a hot foreign DB.
    // Never read a run this way. A normal locked connection follows.
    let mut uri = String::from("file:");
    for byte in path.as_os_str().as_encoded_bytes() {
        use std::fmt::Write;
        write!(&mut uri, "%{byte:02x}")?;
    }
    uri.push_str("?immutable=1");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NOFOLLOW
        | OpenFlags::SQLITE_OPEN_URI;
    let db = Connection::open_with_flags(uri, flags)?;
    ensure!(
        record == json!({"identity":identity(id),"schemaDigest":schema(&db)?,"state":"ready"}),
        Refusal::Store
    );
    bound(&db, id)
}

fn bound(db: &Connection, id: &Identity) -> Result<()> {
    let matches: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM binding, pragma_application_id, pragma_user_version
         WHERE application_id=1464881744 AND user_version=101 AND identity=?1 AND slot=1)",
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
    let guard = stage::private(root).context(Refusal::Store)?;
    if create {
        // Join the kernel's queue with every other first-use contender.
        // The lock covers publication only, never an admission decision.
        retry_on_intr(|| flock(&guard, FlockOperation::LockExclusive))?;
    }
    let meta = guard.metadata()?;
    let current = stage::private(root).context(Refusal::Store)?.metadata()?;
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
    probe(&dir, id).context(Refusal::Store)?;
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
        Access::Observer => {
            let db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            db.busy_timeout(WAIT)?;
            db.execute_batch("PRAGMA query_only=ON")?;
            db
        }
    };
    check(&db, id)?;
    Ok(Some(Ledger(db, id.clone(), None, Default::default())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active_store(root: &Path) -> Result<(Descriptor, Ledger, Authority)> {
        let d = Descriptor::new(include_bytes!(
            "../../../../../../conformance/v1/descriptor.json"
        ))?;
        initialize(root, &d.id, None)?;
        let db = Connection::open(directory(root).join("ledger"))?;
        db.busy_timeout(Duration::ZERO)?;
        let mut store = Ledger(db, d.id.clone(), None, Default::default());
        let request = d.request("run", "check", json!({"path":"/input"}))?;
        admit(&mut store, &d, "run", request)?;
        let tx = store.0.transaction_with_behavior(Immediate)?;
        let active = Authority::read(&tx, &d.id)?.acquire(&tx)?;
        commit(tx, &d.id, None)?;
        Ok((d, store, active))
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
        let replacement = active.acquire(&tx)?;
        commit(tx, &d.id, None)?;
        let read = peer.transaction()?;
        confirm(&read, &d.id, &replacement, None)?;
        let error = confirm(&read, &d.id, &active, Some(&winner)).unwrap_err();
        let refusal = error.downcast_ref::<Refusal>();
        assert!(matches!(refusal, Some(Refusal::Stale)));
        Ok(())
    }

    #[test]
    fn a_verified_protocol_failure_cannot_be_relabelled_as_application_failure() -> Result<()> {
        for (kind, disposition) in [("failed", "FAILED"), ("protocol-failed", "PROTOCOL_FAILED")] {
            let root = tempfile::tempdir()?;
            let (d, mut store, active) = active_store(root.path())?;
            let epoch = active.row.epoch;
            let tx = store.0.transaction_with_behavior(Immediate)?;
            let mut h = checked(&tx, &d, "run")?;
            h.publish(&tx, Change::Claim { nonce: nonce(&tx)? }, &[], epoch, 1)?;
            commit(tx, &d.id, Some(&h))?;
            let start = h.start()?;
            let tx = store.0.transaction_with_behavior(Immediate)?;
            let change = Change::Start {
                start: start.clone(),
            };
            h.publish(&tx, change, &[], epoch, 2)?;
            commit(tx, &d.id, Some(&h))?;

            // Ledger fixture: vary only the terminal tag. The public triple
            // is identical, so verifying that triple alone loses information.
            let error = json!({"code":"probe","name":"Probe","message":"failed","details":{}});
            let reply = json!({"protocol":"wharfie.activity","protocolVersion":1,"sequence":1,
                "attemptId":start["attemptId"],"type":kind,"error":error});
            let mut bytes = Vec::new();
            for frame in [&start, &reply] {
                codec::write(&mut bytes, &codec::canonical(frame))?;
            }
            let exit = json!({"leaderExitCode":0,"groupExited":true,
                "stdoutEnded":true,"reporterStopped":true});
            let tx = store.0.transaction_with_behavior(Immediate)?;
            h.publish(&tx, Change::Settle { exit }, &bytes, epoch, 3)?;
            commit(tx, &d.id, Some(&h))?;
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
