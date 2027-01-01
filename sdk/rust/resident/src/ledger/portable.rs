//! Explicit portable transactions on the resident ledger. This schema has
//! no migration path from (or to) an embedded app. Every work mutation
//! consumes a checked run prefix inside the authority transaction.
use super::*;
use crate::{
    Runner,
    native::guard::portable::Handoff,
    portable::{Refusal, codec, descriptor::Descriptor, stage::Stage},
};
use rusqlite::TransactionBehavior::Immediate;
use std::{path::PathBuf, sync::Arc, thread, time::Instant};

mod history;
#[cfg(all(feature = "portable-test", debug_assertions))]
pub(crate) mod observe;
pub(crate) mod root;
mod worker;
use history::{Change, History};
pub(crate) use worker::Worker;

#[cfg(not(all(feature = "portable-test", debug_assertions)))]
use crate::now_ms as now;
#[cfg(all(feature = "portable-test", debug_assertions))]
use crate::portable::control::{self, now};

#[derive(Clone, PartialEq)]
struct Authority {
    row: AuthoritySnapshot,
    session: Option<String>,
}

impl Authority {
    fn read(db: &Connection, id: &Identity) -> Result<Self> {
        root::check(db, id)?;
        let row = admission::read_authority(db)?;
        ensure!(
            row.epoch <= codec::MAX as i64 && (row.epoch != 0 || row.is_idle()),
            Refusal::Integrity
        );
        let session = db.query_row("SELECT session FROM authority WHERE slot=1", [], |r| {
            r.get(0)
        })?;
        Ok(Self { row, session })
    }

    fn public(&self) -> Value {
        if self.row.epoch == 0 {
            return Value::Null;
        }
        let state = if self.row.mode == "RUNNING" {
            "ACTIVE"
        } else {
            &self.row.mode
        };
        json!({"state":state,"epoch":self.row.epoch})
    }

    fn check_history(&self, h: &History) -> Result<()> {
        ensure!(h.run.epoch <= self.row.epoch, Refusal::Integrity);
        if h.claimed || matches!(h.run.phase, Phase::Started) {
            ensure!(
                !self.row.is_idle() && h.run.epoch == self.row.epoch,
                Refusal::Integrity
            );
        }
        let receipt = &h.data["receipt"];
        if receipt["admissionEpoch"] == self.row.epoch
            && let Some(session) = &self.session
        {
            ensure!(
                receipt["admissionSessionDigest"] == codec::sha(session.as_bytes()),
                Refusal::Integrity
            );
        }
        Ok(())
    }

    fn acquire(&self, db: &Connection) -> Result<Self> {
        ensure!(self.row.epoch < codec::MAX as i64, Refusal::Stale);
        let session = nonce(db)?;
        self.replace(db, "RUNNING", Some(&session), true)?;
        Ok(Self {
            session: Some(session),
            row: AuthoritySnapshot {
                mode: "RUNNING".into(),
                epoch: self.row.epoch + 1,
                ..self.row.clone()
            },
        })
    }

    fn transition(&self, db: &Connection, mode: &str) -> Result<()> {
        let session = if mode == "IDLE" {
            None
        } else {
            self.session.as_deref()
        };
        self.replace(db, mode, session, false)
    }

    fn release_key(&self) -> Result<(i64, String)> {
        let session = self.session.as_ref().context(Refusal::Integrity)?;
        Ok((self.row.epoch, codec::sha(session.as_bytes())))
    }

    fn released(&self, db: &Connection) -> Result<bool> {
        Ok(db
            .prepare("SELECT 1 FROM worker_releases WHERE epoch=?1 AND session_digest=?2")?
            .exists(self.release_key()?)?)
    }

    fn replace(
        &self,
        db: &Connection,
        mode: &str,
        session: Option<&str>,
        increment: bool,
    ) -> Result<()> {
        let rows = db.execute(
            "UPDATE authority SET mode=?1,epoch=epoch+?2,session=?6
            WHERE slot=1 AND revision=?3 AND mode=?4 AND epoch=?5 AND owner IS NULL AND session IS ?7",
            params![
                mode,
                increment,
                self.row.revision,
                self.row.mode,
                self.row.epoch,
                session,
                self.session
            ],
        )?;
        ensure!(rows == 1, Refusal::Stale);
        Ok(())
    }
}

// On an ambiguous COMMIT never repeat a mutation or release an application
// on the strength of an in-memory claim. End any still-open transaction,
// then compare the durable session and the exact sealed decision. Acquisition
// and drain are themselves CAS decisions on the authority row.
fn commit(tx: rusqlite::Transaction<'_>, id: &Identity, head: Option<&History>) -> Result<()> {
    commit_checked(tx, id, head, None)
}

fn commit_checked(
    tx: rusqlite::Transaction<'_>,
    id: &Identity,
    head: Option<&History>,
    draining: Option<&Authority>,
) -> Result<()> {
    let expected = Authority::read(&tx, id)?;
    if tx.execute_batch("COMMIT").is_err() {
        if !tx.is_autocommit() {
            tx.execute_batch("ROLLBACK")?;
        }
        let read = tx.unchecked_transaction()?;
        if let Some(owner) = draining {
            root::check(&read, id)?;
            if owner.released(&read)? {
                return Ok(());
            }
            ensure!(!expected.row.is_idle(), Refusal::Io);
        }
        confirm(&read, id, &expected, head)?;
    }
    Ok(())
}

fn confirm(
    db: &Connection,
    id: &Identity,
    owner: &Authority,
    head: Option<&History>,
) -> Result<()> {
    let actual = Authority::read(db, id)?;
    if actual.row.epoch > owner.row.epoch {
        bail!(Refusal::Stale);
    }
    ensure!(&actual == owner, Refusal::Io);
    if let Some(h) = head {
        let present: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE name=?1 AND seq=?2 AND chain=?3)",
            params![h.run.name(), h.run.seq, h.chain],
            |r| r.get(0),
        )?;
        ensure!(present, Refusal::Io);
    }
    Ok(())
}

fn members(db: &Connection) -> Result<Vec<String>> {
    ensure!(
        !db.prepare("PRAGMA foreign_key_check")?.exists([])?,
        "orphan row"
    );
    let unexpected: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM writers UNION ALL SELECT 1 FROM deliveries
        UNION ALL SELECT 1 FROM cancellations UNION ALL SELECT 1 FROM destination
        UNION ALL SELECT 1 FROM events WHERE name IS NULL)",
        [],
        |r| r.get(0),
    )?;
    ensure!(!unexpected, "unrepresentable row");
    Ok(db
        .prepare("SELECT name FROM runs ORDER BY rowid")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

fn checked(db: &Connection, d: &Descriptor, name: &str) -> Result<History> {
    checked_for(db, d, name, &Authority::read(db, &d.id)?)
}

fn checked_for(db: &Connection, d: &Descriptor, name: &str, owner: &Authority) -> Result<History> {
    let h = History::load(db, d, name)
        .context(Refusal::Integrity)?
        .context(Refusal::NotFound)?;
    owner.check_history(&h)?;
    Ok(h)
}

pub(crate) fn admit(
    db: &mut Ledger,
    d: &Descriptor,
    name: &str,
    request: Request,
) -> Result<Value> {
    let tx = db.0.transaction_with_behavior(Immediate)?;
    let prior = Authority::read(&tx, &d.id)?;
    members(&tx).context(Refusal::Integrity)?;
    let existing = History::load(&tx, d, name).context(Refusal::Integrity)?;
    let replayed = existing.is_some();
    let h = if let Some(h) = existing {
        prior.check_history(&h)?;
        ensure!(h.run.request == request, Refusal::Conflict);
        h
    } else {
        let offline = prior.row.is_idle();
        let acting = if offline { prior.acquire(&tx)? } else { prior };
        ensure!(acting.row.mode == "RUNNING", Refusal::Active);
        let epoch = acting.row.epoch;
        let mut h = History::new(name, request, d)?;
        save_request(&tx, &h.run)?;
        let time = now()?;
        let admission = Change::Admit {
            store: root::identity(&d.id),
            session: acting.session.clone().context(Refusal::Integrity)?,
        };
        h.publish(&tx, admission, &[], epoch, time)?;
        if offline {
            acting.transition(&tx, "IDLE")?;
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::hit(
            "admission-before-commit",
            &h.run.request.run_id,
            None,
            epoch,
            time,
            &[],
        )?;
        commit(tx, &d.id, Some(&h))?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::hit(
            "admission-committed",
            &h.run.request.run_id,
            None,
            epoch,
            time,
            &[],
        )?;
        h
    };
    Ok(
        json!({"scope":h.data["scope"],"name":name,"workflowId":h.run.request.workflow_id,
        "replayed":replayed,"current":h.data["cursor"]["current"]}),
    )
}

pub(crate) fn read(db: &mut Ledger, d: &Descriptor, name: &str, output: bool) -> Result<Value> {
    let tx = db.0.transaction()?;
    members(&tx).context(Refusal::Integrity)?;
    let h = checked(&tx, d, name)?;
    let current = &h.data["cursor"]["current"];
    let scope = &h.data["scope"];
    if output {
        return Ok(
            json!({"scope":scope,"authority":"none","authoritative":false,
            "disclosure":"application-sensitive-unredacted","integrity":{"verified":true},
            "snapshot":{"runKind":"workflow","status":current["runStatus"],"lastSequence":h.run.seq},
            "outputs":h.data["outputs"],"terminal":h.terminal}),
        );
    }
    let timer = h
        .run
        .due_ms()
        .map(|due| json!({"timerId":h.data["timer"]["timerId"],"dueAtUnixMs":due}));
    Ok(
        json!({"scope":scope,"current":current,"timer":timer,"authority":Authority::read(&tx,&d.id)?.public()}),
    )
}

pub(crate) fn drain(db: &mut Ledger, epoch: i64) -> Result<()> {
    let tx = db.0.transaction_with_behavior(Immediate)?;
    let owner = Authority::read(&tx, &db.1)?;
    ensure!(
        owner.row.mode == "RUNNING" && owner.row.epoch == epoch,
        Refusal::Stale
    );
    owner.transition(&tx, "DRAINING")?;
    commit_checked(tx, &db.1, None, Some(&owner))?;
    let start = Instant::now();
    #[cfg(all(feature = "portable-test", debug_assertions))]
    control::process("drain-committed", epoch)?;
    loop {
        let tx = db.0.transaction()?;
        let state = Authority::read(&tx, &db.1)?;
        // The IDLE interval can be shorter than one poll. The matching
        // worker's release survives any number of subsequent acquisitions.
        if owner.released(&tx)? {
            ensure!(
                state.row.epoch > epoch || (state.row.epoch == epoch && state.row.is_idle()),
                Refusal::Integrity
            );
            return Ok(());
        }
        ensure!(
            state.row.epoch == epoch
                && state.session == owner.session
                && state.row.mode == "DRAINING",
            Refusal::Stale
        );
        drop(tx);
        ensure!(start.elapsed() < Duration::from_secs(75), Refusal::Io);
        thread::sleep(Duration::from_millis(10));
    }
}
