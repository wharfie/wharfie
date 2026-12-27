//! The Rust host's application-state destination, independent of the control
//! transaction and the Node host's LMDB storage. No authored code runs here.
use super::{app_id, effects::Intent};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior::Immediate, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;

pub(super) fn digest(value: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

fn open(control: &Connection, flags: OpenFlags) -> Result<Connection> {
    let path = Path::new(control.path().context("missing control path")?)
        .with_file_name(format!("state-{}.sqlite3", app_id()));
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(super::LOCK_WAIT)?;
    if flags.contains(OpenFlags::SQLITE_OPEN_READ_WRITE) {
        db.execute_batch("PRAGMA synchronous=FULL;")?;
    }
    Ok(db)
}

// A populated store cannot be explained by an interrupted `bind`: its history
// belongs to another ledger.
fn unused(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM entries) AND NOT EXISTS(SELECT 1 FROM decisions)",
        [],
        |row| row.get(0),
    )?)
}

fn is_empty(db: &Connection) -> Result<bool> {
    Ok(
        db.query_row("SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
            r.get(0)
        })?,
    )
}

fn identity(db: &Connection) -> Result<String> {
    Ok(db.query_row(
        "SELECT store_id FROM identity WHERE app=?1",
        [app_id()],
        |r| r.get(0),
    )?)
}

// Only a previously unbound control store may provision a new destination.
pub(super) fn bind(control: &Connection) -> Result<String> {
    let bound: Option<String> = control
        .query_row("SELECT store_id FROM destination", [], |r| r.get(0))
        .optional()?;
    if let Some(id) = bound {
        // A live put must let SQLite roll back a crashed writer before
        // checking the binding. Only the interruption probe is read-only.
        let state = open(control, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        ensure!(identity(&state)? == id, "application state was replaced");
        return Ok(id);
    }
    let mut state = open(
        control,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    let tx = state.transaction_with_behavior(Immediate)?;
    if is_empty(&tx)? {
        tx.execute_batch(
            "CREATE TABLE identity(app TEXT PRIMARY KEY, store_id TEXT NOT NULL) STRICT;
             CREATE TABLE entries(key TEXT PRIMARY KEY, value TEXT NOT NULL,
                 owner TEXT NOT NULL UNIQUE, digest TEXT NOT NULL) STRICT;
             CREATE TABLE decisions(destination_id TEXT PRIMARY KEY, decision TEXT NOT NULL) STRICT;"
        )?;
        tx.execute(
            "INSERT INTO identity VALUES (?1, lower(hex(randomblob(32))))",
            [app_id()],
        )?;
    } else {
        // A crash between initializing the destination and committing its
        // binding can leave an unused store.
        ensure!(unused(&tx)?, "refusing to adopt unbound application state");
    }
    let id = identity(&tx)?;
    tx.commit()?;
    control.execute("INSERT INTO destination VALUES (1, ?1)", [&id])?;
    Ok(id)
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    // None is a permanent not-applied closure. Some(false) is a successful
    // put-if-absent that observed another writer's immutable value.
    pub inserted: Option<bool>,
    business_digest: Option<String>,
    pub digest: String,
}

impl Decision {
    fn new(
        intent: &Intent,
        inserted: Option<bool>,
        business_digest: Option<String>,
    ) -> Result<Self> {
        let digest = digest(&(
            "rust-demo-receipt-v1",
            app_id(),
            &intent.store_id,
            &intent.run_id,
            &intent.delivery.destination_effect_id,
            &intent.delivery.request,
            inserted,
            &business_digest,
        ))?;
        Ok(Self {
            inserted,
            business_digest,
            digest,
        })
    }

    pub(super) fn verify(&self, intent: &Intent) -> Result<()> {
        let expected = Self::new(intent, self.inserted, self.business_digest.clone())?;
        ensure!(
            &expected == self && (self.inserted.is_none() || self.business_digest.is_some()),
            "invalid destination receipt"
        );
        if self.inserted == Some(true) {
            let d = &intent.delivery;
            let input = &d.request.input;
            ensure!(
                self.business_digest.as_ref()
                    == Some(&entry_digest(
                        intent,
                        &input.value,
                        &d.destination_effect_id
                    )?),
                "receipt disagrees with requested value"
            );
        }
        Ok(())
    }
}

fn entry_digest(intent: &Intent, value: &Value, owner: &str) -> Result<String> {
    digest(&(
        "rust-demo-entry-v1",
        app_id(),
        &intent.store_id,
        &intent.delivery.request.input.key,
        value,
        owner,
    ))
}

struct Observation {
    decision: Option<Decision>,
    business: Option<String>,
}

// Read the identity, immutable entry and receipt from the same snapshot,
// whether this is a live delivery, stopped-attempt probe or finalization.
fn observe(control: &Connection, tx: &Connection, intent: &Intent) -> Result<Observation> {
    let bound: String = control.query_row("SELECT store_id FROM destination", [], |r| r.get(0))?;
    ensure!(
        identity(tx)? == intent.store_id && bound == intent.store_id,
        "destination identity mismatch"
    );
    let id = &intent.delivery.destination_effect_id;
    let input = &intent.delivery.request.input;
    let entry: Option<(String, String, String)> = tx
        .query_row(
            "SELECT value, owner, digest FROM entries WHERE key=?1",
            [&input.key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let mut business = None;
    let mut ours = false;
    if let Some((value, owner, hash)) = entry {
        let value = serde_json::from_str(&value)?;
        ensure!(
            entry_digest(intent, &value, &owner)? == hash,
            "corrupt business value"
        );
        ours = owner == *id;
        business = Some(hash);
    }
    let previous: Option<String> = tx
        .query_row(
            "SELECT decision FROM decisions WHERE destination_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    let decision = if let Some(record) = previous {
        let decision: Decision = serde_json::from_str(&record)?;
        decision.verify(intent)?;
        ensure!(
            decision.inserted == Some(true) || !ours,
            "conflicting destination owner"
        );
        if let Some(inserted) = decision.inserted {
            ensure!(
                inserted == ours && business == decision.business_digest,
                "receipt disagrees with destination"
            );
        } else if decision.business_digest.is_some() {
            ensure!(
                business == decision.business_digest,
                "closure disagrees with destination"
            );
        }
        Some(decision)
    } else {
        ensure!(!ours, "missing receipt for existing destination mutation");
        None
    };
    Ok(Observation { decision, business })
}

// A missing receipt isn't proof that the operation didn't happen. Only
// explicit finalization can close a destination ID against later delivery.
pub(super) fn recover(control: &Connection, intent: &Intent) -> Result<Option<Decision>> {
    let mut state = open(control, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = state.transaction()?;
    Ok(observe(control, &tx, intent)?
        .decision
        .filter(|d| d.inserted.is_some()))
}

pub(super) enum Action {
    Deliver,
    Finalize,
}

pub(super) fn decide(control: &Connection, intent: &Intent, action: Action) -> Result<Decision> {
    let mut state = open(control, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let tx = state.transaction_with_behavior(Immediate)?;
    let Observation {
        decision,
        mut business,
    } = observe(control, &tx, intent)?;
    let finalize = matches!(action, Action::Finalize);
    if let Some(decision) = decision {
        ensure!(
            finalize || decision.inserted.is_some(),
            "destination permanently closed"
        );
        return Ok(decision);
    }
    let id = &intent.delivery.destination_effect_id;
    let input = &intent.delivery.request.input;
    let inserted = if finalize {
        None
    } else if business.is_some() {
        Some(false)
    } else {
        let hash = entry_digest(intent, &input.value, id)?;
        tx.execute(
            "INSERT INTO entries VALUES (?1,?2,?3,?4)",
            params![input.key, serde_json::to_string(&input.value)?, id, hash],
        )?;
        business = Some(hash);
        Some(true)
    };
    let decision = Decision::new(intent, inserted, business)?;
    tx.execute(
        "INSERT INTO decisions VALUES (?1,?2)",
        params![id, serde_json::to_string(&decision)?],
    )?;
    tx.commit()?;
    Ok(decision)
}

pub(crate) fn state_path_for(control: &Connection, app: &str) -> Result<std::path::PathBuf> {
    Ok(Path::new(control.path().context("missing control path")?)
        .with_file_name(format!("state-{app}.sqlite3")))
}

pub(crate) fn bound_store_id(control: &Connection) -> Result<Option<String>> {
    Ok(control
        .query_row("SELECT store_id FROM destination WHERE slot=1", [], |r| {
            r.get(0)
        })
        .optional()?)
}

/// Whether an unbound control store has no application state: either no file,
/// or the unused one that an interrupted `bind` leaves for the next to adopt.
pub(crate) fn unbound_is_unused(path: &Path, app: &str) -> Result<bool> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        found => found?,
    };
    // As in `bind`, let SQLite roll back a hot journal first and wait out
    // concurrent commits, then lock down to read-only.
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(super::LOCK_WAIT)?;
    let _: i64 = db.query_row("PRAGMA schema_version", [], |r| r.get(0))?;
    db.execute_batch("PRAGMA query_only=ON;")?;
    if is_empty(&db)? {
        return Ok(true);
    }
    let owned: bool = db.query_row(
        "SELECT count(*)=1 AND max(app)=?1 FROM identity",
        [app],
        |row| row.get(0),
    )?;
    Ok(owned && unused(&db)?)
}

pub(crate) fn verify_state_file(path: &Path, app: &str, expected_store_id: &str) -> Result<()> {
    // Let SQLite roll back any hot crash journal before locking down
    // query_only, and wait out concurrent commits up to LOCK_WAIT.
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(super::LOCK_WAIT)?;
    let _: i64 = db.query_row("PRAGMA schema_version", [], |r| r.get(0))?;
    db.execute_batch("PRAGMA query_only=ON;")?;
    let integrity: String = db.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0))?;
    ensure!(
        integrity == "ok",
        "destination database integrity check failed: {integrity}"
    );
    let mut fk = db.prepare("PRAGMA foreign_key_check")?;
    let mut rows = fk.query([])?;
    ensure!(
        rows.next()?.is_none(),
        "destination database foreign key check failed"
    );
    let actual: String =
        db.query_row("SELECT store_id FROM identity WHERE app=?1", [app], |r| {
            r.get(0)
        })?;
    ensure!(
        actual == expected_store_id,
        "destination store identity mismatch"
    );
    Ok(())
}

pub(crate) fn open_state_rw(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA synchronous=FULL;")?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn verify_state_file_recovers_a_hot_rollback_journal() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let live = root.join("live.sqlite3");
        let crashed = root.join("crashed.sqlite3");
        let store_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        {
            let db = Connection::open(&live)?;
            db.execute_batch(
                "PRAGMA journal_mode=DELETE;
                 CREATE TABLE identity(app TEXT PRIMARY KEY, store_id TEXT NOT NULL) STRICT;
                 CREATE TABLE entries(key TEXT PRIMARY KEY, value TEXT NOT NULL,
                     owner TEXT NOT NULL UNIQUE, digest TEXT NOT NULL) STRICT;
                 CREATE TABLE decisions(destination_id TEXT PRIMARY KEY, decision TEXT NOT NULL) STRICT;",
            )?;
            db.execute("INSERT INTO identity VALUES ('demo', ?1)", [store_id])?;
            db.execute(
                "INSERT INTO entries VALUES ('committed', '\"ok\"', 'o1', 'd1')",
                [],
            )?;
        }
        // Start an uncommitted transaction that spills a real rollback journal
        // to disk, then clone both files to simulate a SIGKILL mid-write.
        let writer = Connection::open(&live)?;
        writer.execute_batch(
            "PRAGMA cache_size=1;
             BEGIN IMMEDIATE;
             INSERT INTO entries VALUES ('uncommitted', hex(zeroblob(16384)), 'o2', 'd2');",
        )?;
        let live_journal = root.join("live.sqlite3-journal");
        ensure!(live_journal.exists(), "expected hot rollback journal");
        fs::copy(&live, &crashed)?;
        fs::copy(&live_journal, root.join("crashed.sqlite3-journal"))?;
        writer.execute_batch("ROLLBACK;")?;

        verify_state_file(&crashed, "demo", store_id)?;
        let checked = Connection::open(&crashed)?;
        let count: i64 = checked.query_row("SELECT count(*) FROM entries", [], |r| r.get(0))?;
        assert_eq!(count, 1, "uncommitted write must be rolled back");
        Ok(())
    }
}
