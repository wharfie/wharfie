use super::{Event, Ledger, Session, append, load_for_app, publish, started, writers};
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
        let abandoned = tx
            .prepare("SELECT name FROM pending WHERE phase='STARTED'")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let now = crate::now_ms()?;
        for name in abandoned {
            let mut run =
                load_for_app(&tx, &name, &self.1.app_id)?.context("missing started run")?;
            ensure!(
                run.request.revision_id == self.1.revision_id,
                "started run belongs to a different application revision"
            );
            let event = run.interrupted(&tx);
            append(&tx, &mut run, event, now)?;
            publish(&tx, &mut run, now)?;
        }
        let presence = crate::service::Presence::register(&tx, epoch)?;
        tx.commit()?;
        self.2 = Some(presence);
        if let Some(previous) = expected {
            crate::service::Presence::forget_previous(&self.0, previous);
        }
        Ok(epoch)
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
        Ok(writers::ready(&self.0, epoch, &self.1.revision_id)?.is_some())
    }

    // Advance at most one due timer and claim at most one activity per turn.
    // Neither backlog can starve the other, even with a single slot.
    pub fn next_work(&mut self, epoch: i64, capacity: bool) -> Result<Work> {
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
        let now = crate::now_ms()?;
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
            let name = writers::ready(&tx, epoch, &self.1.revision_id)?;
            if let Some(name) = name {
                let mut session = Box::new(Session {
                    run: load_for_app(&tx, &name, &self.1.app_id)?.context("missing ready run")?,
                });
                ensure!(
                    session.run.request.revision_id == self.1.revision_id,
                    "nonterminal run belongs to a different application revision"
                );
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
