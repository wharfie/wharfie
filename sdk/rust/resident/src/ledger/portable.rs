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
use history::{Change, History, may_start};
pub(crate) use worker::Worker;

#[cfg(not(all(feature = "portable-test", debug_assertions)))]
use crate::now_ms as now;
#[cfg(all(feature = "portable-test", debug_assertions))]
use crate::portable::control::{self, now};
#[cfg(test)]
use std::cell::Cell;

#[derive(Clone, PartialEq)]
struct Authority {
    row: AuthoritySnapshot,
    session: Option<String>,
}

impl Authority {
    fn read(db: &Connection, id: &Identity) -> Result<Self> {
        // A readable row of another owner is still a foreign store. Past
        // that, this root is ours: bytes that SQLite or we cannot accept
        // are damage, unless the storage itself was unavailable.
        root::check(db, id).map_err(|error| {
            if error.is::<Refusal>() {
                error
            } else {
                history_error(error)
            }
        })?;
        let row = admission::read_authority(db).map_err(history_error)?;
        ensure!(
            row.epoch <= codec::MAX as i64 && (row.epoch != 0 || row.is_idle()),
            Refusal::Integrity
        );
        let session = db
            .query_row("SELECT session FROM authority WHERE slot=1", [], |r| {
                r.get(0)
            })
            .map_err(|error| history_error(error.into()))?;
        Ok(Self { row, session })
    }

    // Compare the live row with the one this worker acquired. Failing to
    // read it is not evidence that somebody replaced it.
    fn require(&self, db: &Connection, id: &Identity) -> Result<Self> {
        let actual = Self::read(db, id)?;
        ensure!(
            actual.row.epoch == self.row.epoch
                && actual.session == self.session
                && matches!(actual.row.mode.as_str(), "RUNNING" | "DRAINING"),
            Refusal::Stale
        );
        Ok(actual)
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

    fn admission(&self, db: &Connection, id: &Identity) -> Result<Change> {
        ensure!(self.row.mode == "RUNNING", Refusal::Active);
        // Concurrent starts may share the entire request, session and
        // clock sample. Seal a fresh identity in event one's private bytes.
        let session = self.session.clone().context(Refusal::Integrity)?;
        let nonce = nonce(db)?;
        ensure!(nonce != session, Refusal::Io);
        Ok(Change::Admit {
            store: root::identity(id),
            session,
            nonce,
        })
    }

    fn transition(&self, db: &Connection, mode: &str) -> Result<()> {
        let session = if mode == "IDLE" {
            None
        } else {
            self.session.as_deref()
        };
        self.replace(db, mode, session, false)?;
        if mode == "DRAINING" {
            // Two drainers (or a signal and a drainer) can target the very
            // same worker. Its session identifies the release, not which
            // caller won RUNNING -> DRAINING. Seal that CAS separately.
            let (epoch, digest) = self.release_key()?;
            db.execute(
                "INSERT INTO drain_requests(epoch,session_digest,nonce) VALUES(?1,?2,?3)",
                (epoch, digest, nonce(db)?),
            )?;
        }
        Ok(())
    }

    fn release_key(&self) -> Result<(i64, String)> {
        let session = self.session.as_ref().context(Refusal::Integrity)?;
        Ok((self.row.epoch, codec::sha(session.as_bytes())))
    }

    fn drain_nonce(&self, db: &Connection) -> Result<Option<String>> {
        Ok(db
            .query_row(
                "SELECT nonce FROM drain_requests WHERE epoch=?1 AND session_digest=?2",
                self.release_key()?,
                |r| r.get(0),
            )
            .optional()?)
    }

    fn draining(&self, state: &Self) -> bool {
        state.row.epoch == self.row.epoch
            && state.row.revision == self.row.revision
            && state.session == self.session
            && state.row.mode == "DRAINING"
    }

    fn released(&self, db: &Connection, state: &Self) -> Result<bool> {
        let released = db
            .prepare("SELECT 1 FROM worker_releases WHERE epoch=?1 AND session_digest=?2")?
            .exists(self.release_key()?)?;
        if released {
            ensure!(
                state.row.epoch > self.row.epoch
                    || (state.row.epoch == self.row.epoch && state.row.is_idle()),
                Refusal::Integrity
            );
        }
        Ok(released)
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

// A worker still needs its session after an ambiguous commit. A submitter
// only needs proof that its own immutable admission won.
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
    let request = match draining {
        Some(owner) if owner.row.mode == "RUNNING" => {
            ensure!(owner.draining(&expected), Refusal::Integrity);
            Some(owner.drain_nonce(&tx)?.context(Refusal::Integrity)?)
        }
        Some(worker) => {
            ensure!(
                worker.row.mode == "DRAINING"
                    && expected.row.epoch == worker.row.epoch
                    && expected.row.is_idle()
                    && worker.released(&tx, &expected)?,
                Refusal::Integrity
            );
            None
        }
        None => None,
    };
    commit_or_confirm(tx, |read| {
        if let Some(owner) = draining {
            return confirm_drain(read, id, owner, request.as_deref());
        }
        confirm(read, id, &expected, head)
    })
}

fn commit_or_confirm(
    tx: rusqlite::Transaction<'_>,
    confirm: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    if let Err(error) = tx.execute_batch("COMMIT") {
        if !tx.is_autocommit() {
            // BUSY can leave the transaction open. Once we abort it, no
            // subsequent writer's decision can make this COMMIT succeed.
            tx.rollback().context(Refusal::Io)?;
            return Err(error).context(Refusal::Io);
        }
        let read = tx.unchecked_transaction()?;
        return confirm(&read);
    }
    Ok(())
}

fn require_seal(db: &Connection, h: &History) -> Result<()> {
    let present = db
        .prepare("SELECT 1 FROM events WHERE name=?1 AND seq=?2 AND chain=?3")
        .and_then(|mut query| query.exists(params![h.run.name(), h.run.seq, h.chain]))
        .map_err(|error| history_error(error.into()))?;
    // A different writer may have won. Absence of our own seal alone
    // cannot establish corruption of the winner's history.
    ensure!(present, Refusal::Io);
    Ok(())
}

fn confirm_admission(db: &Connection, d: &Descriptor, original: &History) -> Result<History> {
    let current = Authority::read(db, &d.id)?;
    ensure!(original.run.seq == 1, Refusal::Integrity);
    require_seal(db, original)?;
    // Replay verifies the private nonce under the original seal. Return
    // the cursor from this same snapshot even if work has advanced. A
    // sealed event without its run is incomplete history.
    load_for(db, d, original.run.name(), &current)?.context(Refusal::Integrity)
}

#[cfg(test)]
type AdmissionHook = fn(&Connection, &Descriptor, &History) -> Result<()>;

#[cfg(test)]
thread_local! {
    static AFTER_ADMISSION_COMMIT: Cell<Option<AdmissionHook>> = const { Cell::new(None) };
}

fn commit_admission(
    tx: rusqlite::Transaction<'_>,
    d: &Descriptor,
    admitted: &mut History,
) -> Result<()> {
    Authority::read(&tx, &d.id)?.check_history(admitted)?;
    // Unit tests can finish the transaction behind the handle. The normal
    // COMMIT then fails in autocommit mode, as for a lost acknowledgement.
    #[cfg(test)]
    if let Some(after) = AFTER_ADMISSION_COMMIT.take() {
        tx.execute_batch("COMMIT")?;
        after(&tx, d, admitted)?;
    }
    commit_or_confirm(tx, |read| {
        *admitted = confirm_admission(read, d, admitted)?;
        Ok(())
    })
}

// A drainer needs its own request receipt; a releasing worker needs the
// release of its exact predecessor session, since IDLE clears the session.
fn confirm_drain(
    db: &Connection,
    id: &Identity,
    owner: &Authority,
    request: Option<&str>,
) -> Result<()> {
    let state = Authority::read(db, id)?;
    if let Some(nonce) = request {
        ensure!(&state != owner, Refusal::Io);
        ensure!(
            owner.drain_nonce(db)?.as_deref() == Some(nonce),
            Refusal::Stale
        );
    }
    // A later acquisition does not undo a release. Without that fact,
    // though, takeover fenced this worker before it could release.
    if owner.released(db, &state)? {
        return Ok(());
    }
    ensure!(
        state.row.epoch == owner.row.epoch
            && (state.row.is_idle() || state.session == owner.session),
        Refusal::Stale
    );
    ensure!(request.is_some() && owner.draining(&state), Refusal::Io);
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
    // A drain can win just after COMMIT. The same worker must finish
    // an outstanding guard or abandon a claim before releasing to IDLE.
    ensure!(
        &actual == owner || (owner.row.mode == "RUNNING" && owner.draining(&actual)),
        Refusal::Io
    );
    if let Some(h) = head {
        require_seal(db, h)?;
    }
    Ok(())
}

fn history_error(error: anyhow::Error) -> anyhow::Error {
    // A truncated frame can produce UnexpectedEof while decoding a slice
    // already read from SQLite. Only a storage failure warrants IO.
    let unavailable = root::sqlite_unavailable(&error)
        || error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.raw_os_error().is_some())
        || matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io));
    error.context(if unavailable {
        Refusal::Io
    } else {
        Refusal::Integrity
    })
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
    load_for(db, d, name, owner)?.context(Refusal::NotFound)
}

fn load_for(
    db: &Connection,
    d: &Descriptor,
    name: &str,
    owner: &Authority,
) -> Result<Option<History>> {
    let history = History::load(db, d, name).map_err(history_error)?;
    if let Some(h) = &history {
        owner.check_history(h)?;
    }
    Ok(history)
}

// Only a completed comparison can show that this run was superseded.
fn require_fence(db: &Connection, run: &Run, id: &Identity) -> Result<()> {
    let current = is_current(db, run, &id.revision_id).map_err(history_error)?;
    ensure!(current, Refusal::Stale);
    Ok(())
}

pub(crate) fn admit(
    db: &mut Ledger,
    d: &Descriptor,
    name: &str,
    request: Request,
) -> Result<Value> {
    let tx = db.0.transaction_with_behavior(Immediate)?;
    let prior = Authority::read(&tx, &d.id)?;
    members(&tx).map_err(history_error)?;
    let existing = load_for(&tx, d, name, &prior)?;
    let replayed = existing.is_some();
    let h = if let Some(h) = existing {
        ensure!(h.run.request == request, Refusal::Conflict);
        h
    } else {
        let offline = prior.row.is_idle();
        // Start supplies no expected epoch. Failure to reserve or close
        // its offline epoch under the writer lock is a storage failure.
        let acting = if offline {
            prior.acquire(&tx).context(Refusal::Io)?
        } else {
            prior
        };
        let admission = acting.admission(&tx, &d.id)?;
        let epoch = acting.row.epoch;
        let mut h = History::new(name, request, d)?;
        save_request(&tx, &h.run)?;
        let time = now()?;
        h.publish(&tx, admission, &[], epoch, time)?;
        if offline {
            acting.transition(&tx, "IDLE").context(Refusal::Io)?;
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
        commit_admission(tx, d, &mut h)?;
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
    members(&tx).map_err(history_error)?;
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
        if owner.released(&tx, &state)? {
            return Ok(());
        }
        ensure!(owner.draining(&state), Refusal::Stale);
        drop(tx);
        ensure!(start.elapsed() < Duration::from_secs(75), Refusal::Io);
        thread::sleep(Duration::from_millis(10));
    }
}
