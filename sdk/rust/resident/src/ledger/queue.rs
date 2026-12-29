use super::{Event, Ledger, Run, Session, append, load_for_app, publish, started, writers};
use crate::host::Identity;
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};

/// The epoch of a worker that ended itself, rather than for an operator.
const OWN_DRAIN: &str = "CREATE TABLE IF NOT EXISTS own_drain (
        slot INTEGER PRIMARY KEY CHECK(slot=1), epoch INTEGER NOT NULL
    ) STRICT;";

pub enum Work {
    Attempt(Box<Session>, Value),
    TimerFired,
    Idle { next_due: Option<u64> },
    Draining,
}

/// Nobody can report these attempts after `tx` moved the epoch on. Even if
/// their processes are dead, what they did outside is unknown.
fn abandon_started(tx: &Transaction<'_>, id: &Identity) -> Result<Vec<Run>> {
    let names = tx
        .prepare("SELECT name FROM pending WHERE phase='STARTED'")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let now = crate::now_ms()?;
    let mut runs = Vec::with_capacity(names.len());
    for name in names {
        let mut run = load_for_app(tx, &name, &id.app_id)?.context("missing started run")?;
        ensure!(
            run.request.revision_id == id.revision_id,
            "started run belongs to a different application revision"
        );
        let event = run.interrupted(tx);
        append(tx, &mut run, event, now)?;
        publish(tx, &mut run, now)?;
        runs.push(run);
    }
    Ok(runs)
}

impl Ledger {
    pub fn worker_status(&self) -> Result<Value> {
        Ok(self.0.query_row(
            "SELECT mode, epoch,
                (SELECT count(*) FROM pending WHERE phase='READY'),
                (SELECT count(*) FROM pending WHERE phase='STARTED'),
                (SELECT count(*) FROM pending WHERE phase='WAITING'),
                (SELECT count(*) FROM pending WHERE phase='SIGNAL_WAITING')
             FROM authority WHERE slot=1",
            [],
            |row| {
                Ok(json!({
                    "status": row.get::<_, String>(0)?,
                    "epoch": row.get::<_, i64>(1)?,
                    "ready": row.get::<_, usize>(2)?,
                    "started": row.get::<_, usize>(3)?,
                    "timers": row.get::<_, usize>(4)?,
                    "signals": row.get::<_, usize>(5)?,
                }))
            },
        )?)
    }

    pub fn acquire_worker(&mut self, expected: Option<i64>) -> Result<i64> {
        self.acquire(expected, None)
    }

    pub(crate) fn acquire(
        &mut self,
        expected: Option<i64>,
        service: Option<&crate::service::Service>,
    ) -> Result<i64> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        super::check_store(&tx, &self.1, true)?;
        writers::verify_holders(&tx, &self.1.app_id)?;
        let mut draining = false;
        let expected = if service.is_some() {
            // Only an earlier service can authorize automatic recovery. A
            // manual worker or foreground run always needs operator takeover.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS managed_worker (
                slot INTEGER PRIMARY KEY CHECK(slot=1), epoch INTEGER NOT NULL
            ) STRICT;",
            )?;
            tx.execute_batch(OWN_DRAIN)?;
            tx.query_row(
                "SELECT a.epoch, a.mode='DRAINING'
                    AND NOT EXISTS(SELECT 1 FROM own_drain o WHERE o.epoch=a.epoch)
                FROM authority a JOIN managed_worker m
                ON a.slot=m.slot AND a.epoch=m.epoch WHERE a.mode IN ('RUNNING','DRAINING')",
                [],
                |row| {
                    draining = row.get(1)?;
                    row.get(0)
                },
            )
            .optional()?
        } else {
            expected
        };
        let epoch = tx
            .query_row(
                "UPDATE authority SET epoch=epoch+1, mode='RUNNING'
                 WHERE revision=?2
                   AND ((mode='IDLE' AND ?1 IS NULL)
                    OR (mode IN ('RUNNING','DRAINING') AND epoch=?1))
                 RETURNING epoch",
                params![expected, &self.1.revision_id],
                |row| row.get(0),
            )
            .context("worker unavailable or stale takeover; check worker-status")?;
        if service.is_some() {
            tx.execute(
                "INSERT OR REPLACE INTO managed_worker VALUES (1,?1)",
                [epoch],
            )?;
            if draining {
                tx.execute("UPDATE authority SET mode='DRAINING' WHERE slot=1", [])?;
            }
        }
        // A racing old completion either committed before this transaction or
        // will lose the epoch check. Never dispatch a second physical attempt.
        abandon_started(&tx, &self.1)?;
        let presence = crate::service::Presence::register(&tx, epoch)?;
        tx.commit()?;
        self.2 = Some(presence);
        if let Some(previous) = expected {
            crate::service::Presence::forget_previous(&self.0, previous);
        }
        Ok(epoch)
    }

    /// Fence a dead driver, record that the outcome of each attempt it started
    /// is unknown and leave the store IDLE, or change nothing at all. `owner`
    /// is a foreground run, or `None` for a worker.
    ///
    /// This needs no [`crate::Runner`] and returns no [`Session`]. So nothing
    /// can be launched, resumed or retried from here, and no setting is read.
    pub(crate) fn recover(
        &mut self,
        owner: Option<&str>,
        expected: i64,
    ) -> Result<(i64, Vec<Run>)> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        super::check_store(&tx, &self.1, true)?;
        writers::verify_holders(&tx, &self.1.app_id)?;
        let epoch: i64 = tx
            .query_row(
                "UPDATE authority SET epoch=epoch+1
                 WHERE epoch=?1 AND revision=?2 AND mode<>'IDLE' AND owner IS ?3
                 RETURNING epoch",
                params![expected, &self.1.revision_id, owner],
                |row| row.get(0),
            )
            .context("stale or inactive coordinator; inspect again")?;
        // A replacement worker may fence one that hangs. This path has no
        // replacement, so it must not end a worker that can still finish.
        ensure!(
            !crate::service::Presence::alive(&tx, expected)?,
            "this worker is still running; stop it first"
        );
        let runs = abandon_started(&tx, &self.1)?;
        ensure!(
            !runs.is_empty(),
            "no started attempt to recover; nothing changed"
        );
        // Publishing an uncertain run already releases a foreground owner.
        tx.execute(
            "UPDATE authority SET mode='IDLE' WHERE epoch=?1 AND owner IS NULL",
            [epoch],
        )?;
        tx.commit()?;
        crate::service::Presence::forget_previous(&self.0, expected);
        Ok((epoch, runs))
    }

    /// An operator's decision to stop this worker. It outlasts a crash, so not
    /// even a service that restarts dispatches anything before it has drained.
    pub fn request_stop(&self, epoch: i64) -> Result<()> {
        self.stop(epoch, false)
    }

    /// This worker ends itself, because its service manager asked or it can't
    /// go on. That lasts as long as its process. If it is killed before it has
    /// drained, as at the end of a shutdown, then the next start of the service
    /// means to run. It must not only drain and report success.
    pub fn drain(&self, epoch: i64) -> Result<()> {
        self.stop(epoch, true)
    }

    fn stop(&self, epoch: i64, own: bool) -> Result<()> {
        let tx = Transaction::new_unchecked(&self.0, Immediate)?;
        tx.execute_batch(OWN_DRAIN)?;
        // An operator may already have decided this. That still counts.
        let running = tx.execute(
            "UPDATE authority SET mode='DRAINING'
             WHERE epoch=?1 AND mode='RUNNING' AND revision=?2",
            params![epoch, &self.1.revision_id],
        )? == 1;
        if running && own {
            tx.execute("INSERT OR REPLACE INTO own_drain VALUES (1,?1)", [epoch])?;
        } else {
            let draining: bool = tx.query_row(
                "SELECT mode='DRAINING' AND epoch=?1 AND revision=?2 FROM authority",
                params![epoch, &self.1.revision_id],
                |row| row.get(0),
            )?;
            ensure!(draining, "stale or inactive worker");
            if !own {
                tx.execute("DELETE FROM own_drain", [])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn release_worker(&self, epoch: i64) -> Result<()> {
        let changed = self.0.execute(
            "UPDATE authority SET mode='IDLE'
             WHERE epoch=?1 AND mode='DRAINING' AND revision=?2
               AND NOT EXISTS(SELECT 1 FROM pending WHERE phase='STARTED')",
            params![epoch, &self.1.revision_id],
        )?;
        ensure!(changed == 1, "stale worker or outstanding attempts");
        Ok(())
    }

    /// Whether this worker may claim an activity now.
    pub fn has_ready_work(&self, epoch: i64) -> Result<bool> {
        Ok(writers::ready(&self.0, epoch, &self.1.revision_id, &self.3)?.is_some())
    }

    // Advance at most one due timer and claim at most one activity per turn.
    // Neither backlog can starve the other, even with a single slot.
    pub fn next_work(&mut self, epoch: i64, capacity: bool) -> Result<Work> {
        self.next_work_with_clock(epoch, capacity, crate::now_ms)
    }

    pub(super) fn next_work_with_clock(
        &mut self,
        epoch: i64,
        capacity: bool,
        clock: impl Fn() -> Result<u64>,
    ) -> Result<Work> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let mode: String = tx
            .query_row(
                "SELECT mode FROM authority
                 WHERE epoch=?1 AND revision=?2 AND mode IN ('RUNNING','DRAINING')",
                params![epoch, &self.1.revision_id],
                |r| r.get(0),
            )
            .context("worker lost coordinator authority")?;
        if mode == "DRAINING" {
            return Ok(Work::Draining);
        }
        let now = clock()?;
        let timer: Option<(String, u64)> = tx
            .query_row(
                "SELECT name, due_ms FROM pending
                 WHERE phase='WAITING' ORDER BY due_ms, rowid LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let due = timer.as_ref().filter(|(_, due)| *due <= now);
        if let Some((name, _)) = due {
            let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("missing timed run")?;
            ensure!(
                run.request.revision_id == self.1.revision_id,
                "nonterminal run belongs to a different application revision"
            );
            append(&tx, &mut run, Event::Fired, now)?;
            publish(&tx, &mut run, now)?;
        }
        if capacity {
            // Each successor goes to the back of the ready queue.
            let name = writers::ready(&tx, epoch, &self.1.revision_id, &self.3)?;
            if let Some(name) = name {
                let mut session = Box::new(Session {
                    run: load_for_app(&tx, &name, &self.1.app_id)?.context("missing ready run")?,
                });
                ensure!(
                    session.run.request.revision_id == self.1.revision_id,
                    "nonterminal run belongs to a different application revision"
                );
                // The timer check can predate a wake or a long replay.
                // Charge only from the claim, after the power check.
                let now = clock()?;
                append(&tx, &mut session.run, started(&tx)?, now)?;
                let frame = session.run.start_frame()?;
                publish(&tx, &mut session.run, now)?;
                tx.commit()?;
                return Ok(Work::Attempt(session, frame));
            }
        }
        if due.is_some() {
            tx.commit()?;
            return Ok(Work::TimerFired);
        }
        Ok(Work::Idle {
            next_due: timer.map(|(_, due)| due),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::{Phase, Request};
    use anyhow::bail;
    use std::path::Path;

    fn open(root: &Path) -> Result<Ledger> {
        // One process is one application, also for the other tests.
        crate::ledger::identify(Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        Ledger::open(root, true)
    }

    /// A first step of this kind, then an activity.
    fn request(name: &str, kind: &str) -> Result<Request> {
        let activity = |id: &str| {
            json!({
                "kind": "activity", "id": id, "activity": "work",
                "invocationId": format!("{name}-{id}"), "attemptId": format!("{name}-{id}-1"),
                "input": {"kind": "workflow-input"},
            })
        };
        let first = match kind {
            "timer" => {
                json!({"kind": kind, "id": "first", "timerId": name, "delayMs": 1_u64 << 40})
            }
            "signal" => json!({"kind": kind, "id": "first", "signalWaitId": name}),
            _ => activity("first"),
        };
        Ok(serde_json::from_value(json!({
            "version": 4, "appId": "effects", "revisionId": "revision",
            "workflowId": "two", "planId": "plan", "runId": format!("run-{name}"),
            "input": 1, "steps": [first, activity("second")],
        }))?)
    }

    fn completed() -> Event {
        Event::Completed {
            result: json!("late"),
            logs: vec![],
        }
    }

    fn refusal<T>(result: Result<T>) -> String {
        result.err().expect("recovery must be refused").to_string()
    }

    #[test]
    fn worker_recovery_settles_started_attempts_and_moves_nothing_else() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut old = open(root.path())?;
        for (name, kind) in [
            ("lost", "activity"),
            ("ready", "activity"),
            ("timer", "timer"),
            ("signal", "signal"),
        ] {
            old.enqueue(name, request(name, kind)?)?;
        }
        let mut db = open(root.path())?;
        assert!(db.recover(None, 0).is_err(), "nobody owns an idle store");
        let epoch = old.acquire_worker(None)?;
        let Work::Attempt(mut session, _) = old.next_work(epoch, true)? else {
            bail!("nothing to claim")
        };

        let unchanged = db.worker_status()?;
        let error = refusal(db.recover(None, epoch));
        assert!(error.contains("still running"), "{error}");
        assert_eq!(db.worker_status()?, unchanged);
        // Its process is gone now, and with it the witness of this epoch.
        drop(old);
        for (owner, expected) in [
            (None, epoch - 1),
            (None, epoch + 1),
            (Some("lost"), epoch),
            (Some("ready"), epoch),
        ] {
            assert!(db.recover(owner, expected).is_err(), "{owner:?} {expected}");
        }
        let other = Identity {
            app_id: "effects".into(),
            revision_id: "other".into(),
        };
        let mut foreign = Ledger::open_with_identity(root.path(), false, other, false)?;
        let error = refusal(foreign.recover(None, epoch));
        assert!(error.contains("different application revision"), "{error}");
        // The new epoch, the event and the release are one transaction.
        db.0.execute_batch(
            "CREATE TRIGGER lose_event BEFORE INSERT ON events
             BEGIN SELECT RAISE(ABORT, 'lost event'); END;",
        )?;
        assert!(db.recover(None, epoch).is_err());
        db.0.execute_batch("DROP TRIGGER lose_event")?;
        assert_eq!(db.worker_status()?, unchanged);

        let (next, runs) = db.recover(None, epoch)?;
        assert_eq!(next, epoch + 1);
        assert_eq!(runs.iter().map(Run::name).collect::<Vec<_>>(), ["lost"]);
        assert!(matches!(runs[0].phase, Phase::Uncertain));
        assert_eq!(
            db.worker_status()?,
            json!({"status":"IDLE", "epoch":next, "ready":1, "started":0, "timers":1, "signals":1})
        );
        let events = |name| Ledger::inspect(root.path(), name).map(|run| run.summary());
        assert_eq!(events("lost")?["eventCount"], 2);
        assert_eq!(events("ready")?["eventCount"], 0);
        assert!(db.commit(&mut session, completed(), 10).is_err());
        for expected in [epoch, next] {
            assert!(db.recover(None, expected).is_err());
        }

        // A later worker takes the queued work, but never the lost attempt.
        let epoch = db.acquire_worker(None)?;
        let Work::Attempt(ready, _) = db.next_work(epoch, true)? else {
            bail!("nothing to claim")
        };
        assert_eq!(ready.run.name(), "ready");
        assert!(!db.has_ready_work(epoch)?);
        assert_eq!(events("lost")?["status"], "UNCERTAIN");
        Ok(())
    }

    #[test]
    fn foreground_recovery_needs_the_owner_its_epoch_and_a_started_attempt() -> Result<()> {
        for kind in ["activity", "timer", "signal"] {
            let root = tempfile::tempdir()?;
            let mut old = open(root.path())?;
            let mut session = old.start("run", request("run", kind)?)?;
            let mut db = open(root.path())?;
            let unchanged = db.worker_status()?;
            assert_eq!(unchanged["status"], "FOREGROUND");
            let error = refusal(db.recover(Some("run"), 1));
            assert!(error.contains("nothing changed"), "{kind}: {error}");
            assert_eq!(db.worker_status()?, unchanged);
            // The driver still owns its run, with the epoch it had.
            old.refresh(&mut session)?;
            if kind != "activity" {
                continue;
            }

            old.begin_attempt(&mut session, 1)?;
            for (owner, expected) in [(None, 1), (Some("other"), 1), (Some("run"), 2)] {
                assert!(db.recover(owner, expected).is_err(), "{owner:?} {expected}");
            }
            let (epoch, runs) = db.recover(Some("run"), 1)?;
            assert_eq!((epoch, runs.len()), (2, 1));
            let summary = Ledger::inspect(root.path(), "run")?.summary();
            assert_eq!(runs[0].summary(), summary);
            assert_eq!(summary["status"], "UNCERTAIN");
            assert_eq!(summary["completedActivities"], 0);
            let status = db.worker_status()?;
            assert_eq!(
                (&status["status"], &status["ready"]),
                (&json!("IDLE"), &json!(0))
            );
            assert!(old.commit(&mut session, completed(), 10).is_err());
            assert!(old.abandon(&mut session, 10).is_err());
            assert!(db.takeover("run", 2).is_err());
            assert!(db.recover(Some("run"), 2).is_err());
        }
        Ok(())
    }
}
