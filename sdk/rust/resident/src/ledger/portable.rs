//! Explicit portable transactions on the resident ledger. This schema has
//! no migration path from (or to) an embedded app. Every work mutation
//! consumes a checked run prefix inside the authority transaction.
use super::*;
use crate::{
    Runner,
    native::guard::portable::finished,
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

    fn replace(&self, db: &Connection, mode: &str, session: Option<&str>, increment: bool) -> Result<()> {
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
    let h = History::load(db, d, name)
        .context(Refusal::Integrity)?
        .context(Refusal::NotFound)?;
    let owner = Authority::read(db, &d.id)?;
    ensure!(h.run.epoch <= owner.row.epoch, Refusal::Integrity);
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
        ensure!(h.run.epoch <= prior.row.epoch, Refusal::Integrity);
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
        h.publish(&tx, Change::Admit, &[], epoch, time)?;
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
        tx.commit()?;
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
    tx.commit()?;
    let start = Instant::now();
    loop {
        let tx = db.0.transaction()?;
        let state = Authority::read(&tx, &db.1)?;
        ensure!(state.row.epoch == epoch, Refusal::Stale);
        if state.row.is_idle() {
            return Ok(());
        }
        ensure!(
            state.session == owner.session && state.row.mode == "DRAINING",
            Refusal::Stale
        );
        drop(tx);
        ensure!(start.elapsed() < Duration::from_secs(75), Refusal::Io);
        thread::sleep(Duration::from_millis(10));
    }
}
