//! Runs that no operator starts. A schedule's progress or a webhook's delivery
//! changes in the transaction that also admits its run, and only while the
//! epoch of this worker is RUNNING. So there is no selected but unstarted work
//! that a crash, a drain or a takeover could lose or repeat.
use super::{Ledger, Phase, Request, Run, admission, check_store, create, load_for_app, publish};
use crate::{
    calendar::{Due, minute},
    triggers::Schedule,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};

// Tables that a v4 store gets when the first worker with triggers starts.
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS schedule_binding (
        slot INTEGER PRIMARY KEY CHECK (slot=1), revision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schedule_cursors (
        schedule_id TEXT PRIMARY KEY, revision TEXT NOT NULL,
        definition_id TEXT NOT NULL, policy_id TEXT NOT NULL,
        boundary_ms INTEGER NOT NULL, horizon_ms INTEGER NOT NULL,
        observed_ms INTEGER NOT NULL, epoch INTEGER NOT NULL,
        CHECK (boundary_ms % 60000 = 0 AND horizon_ms % 60000 = 0),
        CHECK (boundary_ms BETWEEN 0 AND horizon_ms)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schedule_occurrences (
        name TEXT PRIMARY KEY REFERENCES runs(name),
        schedule_id TEXT NOT NULL, definition_id TEXT NOT NULL,
        scheduled_ms INTEGER NOT NULL,
        after_ms INTEGER NOT NULL, through_ms INTEGER NOT NULL,
        skipped INTEGER NOT NULL, first_skipped_ms INTEGER, last_skipped_ms INTEGER,
        epoch INTEGER NOT NULL, created_ms INTEGER NOT NULL,
        UNIQUE (schedule_id, scheduled_ms),
        CHECK (after_ms < scheduled_ms AND scheduled_ms <= through_ms),
        CHECK ((skipped = 0) = (first_skipped_ms IS NULL)),
        CHECK ((skipped = 0) = (last_skipped_ms IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS webhook_starts (
        name TEXT PRIMARY KEY REFERENCES runs(name),
        webhook_id TEXT NOT NULL, epoch INTEGER NOT NULL, created_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS webhook_starts_by_id ON webhook_starts(webhook_id, created_ms);";

/// Occurrences and deliveries derive their run's name. If an operator could
/// use one first, that work would never start.
pub(super) fn check_name(name: &str) -> Result<()> {
    ensure!(
        !["wso_", "whd1_"]
            .iter()
            .any(|prefix| name.starts_with(prefix)),
        "run names that begin with wso_ or whd1_ are reserved for schedules and webhooks"
    );
    Ok(())
}

/// Whether this worker may admit new work. Another epoch is an error.
fn running(db: &Connection, epoch: i64, revision: &str) -> Result<bool> {
    let mode: String = db
        .query_row(
            "SELECT mode FROM authority WHERE epoch=?1 AND revision=?2 AND mode IN ('RUNNING','DRAINING')",
            params![epoch, revision],
            |row| row.get(0),
        )
        .optional()?
        .context("worker lost coordinator authority")?;
    Ok(mode == "RUNNING")
}

fn has_tables(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='schedule_binding')",
        [],
        |row| row.get(0),
    )?)
}

/// How far one schedule has come.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cursor {
    /// Nothing at or before this minute was ever due.
    pub boundary: u64,
    /// Every minute up to this one has been decided.
    pub horizon: u64,
    /// The clock at the last decision.
    pub observed: u64,
}

fn cursor(db: &Connection, schedule: &Schedule, revision: &str) -> Result<Cursor> {
    db.query_row(
        "SELECT boundary_ms, horizon_ms, observed_ms FROM schedule_cursors
         WHERE schedule_id=?1 AND definition_id=?2 AND revision=?3",
        params![schedule.id, schedule.definition_id, revision],
        |row| {
            Ok(Cursor {
                boundary: row.get(0)?,
                horizon: row.get(1)?,
                observed: row.get(2)?,
            })
        },
    )
    .optional()?
    .with_context(|| {
        format!(
            "schedule {}: its progress is missing or belongs to another definition",
            schedule.id
        )
    })
}

/// The latest occurrence of a schedule, whatever revision admitted it.
fn latest(db: &Connection, id: &str) -> Result<Option<(String, u64)>> {
    Ok(db
        .query_row(
            "SELECT name, scheduled_ms FROM schedule_occurrences
             WHERE schedule_id=?1 ORDER BY scheduled_ms DESC LIMIT 1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Whether the latest run of a coalesced schedule still needs its worker or its
/// operator. Replay also recognizes cancellation and audited retirement.
fn ensure_finished(db: &Connection, schedule: &Schedule, app_id: &str) -> Result<()> {
    let Some((name, _)) = latest(db, &schedule.id)?.filter(|_| schedule.coalesce) else {
        return Ok(());
    };
    let run = load_for_app(db, &name, app_id)?.context("missing scheduled run")?;
    ensure!(
        run.settled(),
        "schedule {}: {name} must finish or be reconciled first",
        schedule.id
    );
    Ok(())
}

/// What one look at the clock decided for one schedule.
pub struct Observation<'a> {
    pub schedule: &'a Schedule,
    /// The cursor that this decision is based on.
    pub from: Cursor,
    /// Every minute up to this one is now decided.
    pub horizon: u64,
    /// The last minute that was looked at.
    pub through: u64,
    pub due: Due,
    /// The run of the newest due minute, under its occurrence ID.
    pub start: Option<(String, Request)>,
}

pub enum Delivered {
    Started(String),
    /// This delivery already started a run from something else.
    Conflict,
    /// This worker no longer admits anything.
    Draining,
}

impl Run {
    /// Whether nothing more can happen to this run. An uncertain one still
    /// needs its operator.
    pub fn settled(&self) -> bool {
        self.stopped() && !matches!(self.phase, Phase::Uncertain)
    }
}

impl Ledger {
    /// Give each declared schedule its progress, and return the IDs of those
    /// that start afresh because their definition changed.
    ///
    /// A new schedule begins now. The first worker of another revision keeps
    /// the progress of each definition that is the same as before. After that,
    /// progress that is missing is an error: beginning again would silently
    /// skip every minute since.
    pub fn bind_schedules(
        &mut self,
        epoch: i64,
        schedules: &[Schedule],
        now: u64,
    ) -> Result<Vec<String>> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let revision = &self.1.revision_id;
        if !running(&tx, epoch, revision)? {
            return Ok(vec![]);
        }
        tx.execute_batch(SCHEMA)?;
        let bound: Option<String> = tx
            .query_row("SELECT revision FROM schedule_binding", [], |row| {
                row.get(0)
            })
            .optional()?;
        if bound.as_ref() == Some(revision) {
            for schedule in schedules {
                cursor(&tx, schedule, revision)?;
            }
            return Ok(vec![]);
        }
        let mut changed = Vec::new();
        for schedule in schedules {
            let previous: Option<(String, u64, u64)> = tx
                .query_row(
                    "SELECT policy_id, horizon_ms, observed_ms
                     FROM schedule_cursors WHERE schedule_id=?1",
                    [&schedule.id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;
            ensure_finished(&tx, schedule, &self.1.app_id)?;
            let (horizon, observed) = match previous {
                Some((policy, horizon, observed)) if policy == schedule.policy_id => {
                    (horizon, observed)
                }
                previous => {
                    if previous.is_some() {
                        changed.push(schedule.id.clone());
                    }
                    // Even a clock that went back can't repeat an occurrence.
                    let (_, horizon, observed) = previous.unwrap_or_default();
                    let last = latest(&tx, &schedule.id)?.map_or(0, |(_, minute)| minute);
                    (minute(now).max(horizon).max(last), now.max(observed))
                }
            };
            tx.execute(
                "INSERT OR REPLACE INTO schedule_cursors(schedule_id, revision, definition_id,
                     policy_id, boundary_ms, horizon_ms, observed_ms, epoch)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)",
                params![
                    schedule.id,
                    revision,
                    schedule.definition_id,
                    schedule.policy_id,
                    horizon,
                    observed,
                    epoch
                ],
            )?;
        }
        // If a later revision declares one of these again, it is a new one.
        tx.execute(
            "DELETE FROM schedule_cursors WHERE revision!=?1",
            [revision],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO schedule_binding VALUES (1, ?1)",
            [revision],
        )?;
        tx.commit()?;
        Ok(changed)
    }

    /// Whether a worker of any revision has bound schedules in this store.
    pub fn has_schedules(&self) -> Result<bool> {
        has_tables(&self.0)
    }

    pub fn cursor(&self, schedule: &Schedule) -> Result<Cursor> {
        cursor(&self.0, schedule, &self.1.revision_id)
    }

    /// The run of the occurrence at one minute.
    pub fn occurrence(&mut self, schedule: &Schedule, scheduled: u64) -> Result<Option<Run>> {
        let tx = self.0.transaction()?;
        let name: Option<String> = tx
            .query_row(
                "SELECT name FROM schedule_occurrences WHERE schedule_id=?1 AND scheduled_ms=?2",
                params![schedule.id, scheduled],
                |row| row.get(0),
            )
            .optional()?;
        name.map(|name| load_for_app(&tx, &name, &self.1.app_id)?.context("missing scheduled run"))
            .transpose()
    }

    /// Commit every decision of one look at the clock, or none of them. Return
    /// false, without a change, if this worker is draining.
    pub fn observe(
        &mut self,
        epoch: i64,
        now: u64,
        observations: Vec<Observation>,
    ) -> Result<bool> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        if !running(&tx, epoch, &self.1.revision_id)? || admission::is_paused(&tx)? {
            return Ok(false);
        }
        for observation in observations {
            let Observation {
                schedule,
                from,
                horizon,
                through,
                due,
                start,
            } = observation;
            let moved = tx.execute(
                "UPDATE schedule_cursors SET horizon_ms=?1, observed_ms=?2, epoch=?3
                 WHERE schedule_id=?4 AND definition_id=?5 AND revision=?6
                   AND horizon_ms=?7 AND observed_ms=?8 AND horizon_ms<?1 AND observed_ms<=?2",
                params![
                    horizon,
                    now,
                    epoch,
                    schedule.id,
                    schedule.definition_id,
                    self.1.revision_id,
                    from.horizon,
                    from.observed
                ],
            )?;
            ensure!(moved == 1, "schedule {}: its progress changed", schedule.id);
            let Some((name, request)) = start else {
                continue;
            };
            // The name is new, or this whole transaction fails.
            let mut run = create(&tx, &name, request, &self.1)?;
            run.epoch = epoch;
            publish(&tx, &mut run, now)?;
            tx.execute(
                "INSERT INTO schedule_occurrences(name, schedule_id, definition_id, scheduled_ms,
                     after_ms, through_ms, skipped, first_skipped_ms, last_skipped_ms,
                     epoch, created_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    name,
                    schedule.id,
                    schedule.definition_id,
                    due.latest,
                    from.horizon,
                    through,
                    due.skipped,
                    due.between.map(|(first, _)| first),
                    due.between.map(|(_, last)| last),
                    epoch,
                    now
                ],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// Forget every minute until now, which none of them will catch up.
    pub fn reset_schedule(&mut self, schedule: &Schedule, now: u64) -> Result<Value> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        check_store(&tx, &self.1, true)?;
        let idle: bool = tx.query_row("SELECT mode='IDLE' FROM authority", [], |row| row.get(0))?;
        ensure!(idle, "stop the worker before resetting a schedule");
        ensure!(
            has_tables(&tx)?,
            "no worker has observed this schedule, so it has no progress"
        );
        let from = cursor(&tx, schedule, &self.1.revision_id)?;
        ensure_finished(&tx, schedule, &self.1.app_id)?;
        let horizon = minute(now).max(from.horizon);
        tx.execute(
            "UPDATE schedule_cursors SET boundary_ms=?1, horizon_ms=?1, observed_ms=?2
             WHERE schedule_id=?3",
            params![horizon, now.max(from.observed), schedule.id],
        )?;
        tx.commit()?;
        Ok(json!({
            "scheduleId": schedule.id, "previousHorizon": from.horizon, "horizon": horizon,
        }))
    }

    /// Start the run of one webhook delivery, or find the run that the same
    /// delivery already started.
    pub fn deliver(
        &mut self,
        epoch: i64,
        webhook: &str,
        name: &str,
        request: Request,
        now: u64,
    ) -> Result<Delivered> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        if !running(&tx, epoch, &self.1.revision_id)? {
            return Ok(Delivered::Draining);
        }
        let retained: Option<String> = tx
            .query_row("SELECT request FROM runs WHERE name=?1", [name], |row| {
                row.get(0)
            })
            .optional()?;
        let run_id = request.run_id.clone();
        if let Some(retained) = retained {
            // Replaying the exact request is safe even while paused.
            let retained: Request = serde_json::from_str(&retained)?;
            return Ok(if retained == request {
                Delivered::Started(run_id)
            } else {
                Delivered::Conflict
            });
        }
        if admission::is_paused(&tx)? {
            return Ok(Delivered::Draining);
        }
        let mut run = create(&tx, name, request, &self.1)?;
        run.epoch = epoch;
        publish(&tx, &mut run, now)?;
        tx.execute(
            "INSERT INTO webhook_starts(name, webhook_id, epoch, created_ms)
             VALUES (?1, ?2, ?3, ?4)",
            params![name, webhook, epoch, now],
        )?;
        tx.commit()?;
        Ok(Delivered::Started(run_id))
    }

    /// The progress of each schedule and the latest run of each trigger.
    pub fn trigger_status(&mut self) -> Result<Value> {
        let tx = self.0.transaction()?;
        if !has_tables(&tx)? {
            return Ok(json!({"schedules": [], "webhooks": []}));
        }
        let mut schedules = tx.prepare(
            "SELECT c.schedule_id, c.definition_id, c.boundary_ms, c.horizon_ms, c.observed_ms,
                 o.name, o.scheduled_ms, o.skipped, o.first_skipped_ms, o.last_skipped_ms
             FROM schedule_cursors c LEFT JOIN schedule_occurrences o
                 ON o.schedule_id=c.schedule_id AND o.scheduled_ms=(
                     SELECT max(scheduled_ms) FROM schedule_occurrences
                     WHERE schedule_id=c.schedule_id)
             ORDER BY c.schedule_id",
        )?;
        let schedules = schedules.query_map([], |row| {
            let latest = row.get::<_, Option<String>>(5)?.map(|name| {
                Ok::<_, rusqlite::Error>(json!({
                    "name": name,
                    "scheduledAt": row.get::<_, u64>(6)?,
                    "skipped": row.get::<_, u64>(7)?,
                    "firstSkippedAt": row.get::<_, Option<u64>>(8)?,
                    "lastSkippedAt": row.get::<_, Option<u64>>(9)?,
                }))
            });
            Ok(json!({
                "scheduleId": row.get::<_, String>(0)?,
                "definitionId": row.get::<_, String>(1)?,
                "activationBoundary": row.get::<_, u64>(2)?,
                "horizon": row.get::<_, u64>(3)?,
                "observedAt": row.get::<_, u64>(4)?,
                "latest": latest.transpose()?,
            }))
        })?;
        // SQLite takes `name` from the row that has the maximum.
        let mut webhooks = tx.prepare(
            "SELECT webhook_id, count(*), max(created_ms), name FROM webhook_starts
             GROUP BY webhook_id ORDER BY webhook_id",
        )?;
        let webhooks = webhooks.query_map([], |row| {
            Ok(json!({
                "webhookId": row.get::<_, String>(0)?,
                "started": row.get::<_, u64>(1)?,
                "latest": {
                    "name": row.get::<_, String>(3)?,
                    "receivedAt": row.get::<_, u64>(2)?,
                },
            }))
        })?;
        Ok(json!({
            "schedules": schedules.collect::<rusqlite::Result<Vec<_>>>()?,
            "webhooks": webhooks.collect::<rusqlite::Result<Vec<_>>>()?,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Identity, Runner, Start, Triggers,
        host::Host,
        ledger::{Event, Session, Work, identify},
        native::{ids, manifest::Manifest},
        triggers::{Service, is_full},
    };
    use std::path::Path;

    const MINUTE: u64 = 60_000;
    const HOUR: u64 = 60 * MINUTE;
    /// 2026-05-01T12:30Z
    const START: u64 = 1_777_638_600_000;
    const ONE: u64 = START + 30 * MINUTE;

    /// Declares the schedules of a test. Every test shares one identity.
    struct Application(Manifest);

    impl Host for Application {
        fn identity(&self) -> Identity {
            Identity {
                app_id: "effects".into(),
                revision_id: "revision".into(),
            }
        }

        fn prepare(&self, name: &str, start: Start) -> Result<Request> {
            let Start::Workflow(id, input) = start else {
                anyhow::bail!("expected a workflow");
            };
            self.0.start_workflow("revision", name, &id, input)
        }

        fn triggers(&self) -> Result<Triggers> {
            self.0.triggers("revision")
        }

        fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
            unreachable!()
        }

        fn evidence(&self, _: &Path) -> Result<Value> {
            unreachable!()
        }
    }

    fn schedule(cron: &str, workflow: &str, overlap: &str) -> Value {
        json!({
            "cron": cron, "workflow": workflow, "input": {"from": "schedule"},
            "missed": "latest", "overlap": overlap,
        })
    }

    fn application(schedules: Value) -> Result<Application> {
        let step = json!({
            "id": "one", "kind": "activity", "activity": "a", "input": {"kind": "workflow-input"},
        });
        let mut manifest = json!({
            "kind": "wharfie.native-app", "schemaVersion": 1,
            "app": {"id": "effects"}, "activities": {"a": {}},
            "workflows": {
                "work": {"steps": [step]},
                "approval": {"steps": [{"id": "approve", "kind": "signal"}]},
            },
        });
        if !schedules.is_null() {
            manifest["schedules"] = schedules;
        }
        let application = Application(Manifest::parse(&manifest.to_string(), ["a"].into_iter())?);
        identify(application.identity());
        Ok(application)
    }

    struct Worker<'a> {
        db: Ledger,
        epoch: i64,
        service: Service<'a>,
    }

    impl<'a> Worker<'a> {
        /// Start a worker, as a takeover if the last one was not released.
        fn start(root: &Path, app: &'a Application, now: u64) -> Result<Self> {
            let mut db = Ledger::open(root, true)?;
            let status = db.worker_status()?;
            let expected = status["epoch"].as_i64();
            let epoch = db.acquire_worker(expected.filter(|_| status["status"] != "IDLE"))?;
            let mut service = Service::open(app, false)?;
            db.bind_schedules(epoch, &service.schedules, now)?;
            service.observe(&mut db, epoch, now)?;
            Ok(Self { db, epoch, service })
        }

        fn at(&mut self, now: u64) -> Result<()> {
            self.service.observe(&mut self.db, self.epoch, now)
        }

        fn stop(self) -> Result<Ledger> {
            self.db.request_stop(self.epoch)?;
            self.db.release_worker(self.epoch)?;
            Ok(self.db)
        }

        /// The minutes that started a run, and how many earlier ones each of
        /// those stands for.
        fn started(&self, id: &str) -> Result<Vec<(u64, u64)>> {
            started(&self.db, id)
        }

        fn claim(&mut self) -> Result<Box<Session>> {
            let Work::Attempt(session, _) = self.db.next_work(self.epoch, true)? else {
                anyhow::bail!("expected a ready activity");
            };
            Ok(session)
        }
    }

    fn started(db: &Ledger, id: &str) -> Result<Vec<(u64, u64)>> {
        let mut rows = db.0.prepare(
            "SELECT scheduled_ms, skipped FROM schedule_occurrences JOIN runs USING (name)
             WHERE schedule_id=?1 ORDER BY scheduled_ms",
        )?;
        let rows = rows.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[test]
    fn each_due_minute_is_decided_once_across_restarts() -> Result<()> {
        let app = application(json!({"hourly": schedule("0 * * * *", "work", "allow")}))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        for now in [START, ONE - 1] {
            worker.at(now)?;
        }
        assert_eq!(worker.started("hourly")?, []);
        worker.at(ONE + 1234)?;
        worker.at(ONE + 5678)?;
        assert_eq!(worker.started("hourly")?, [(ONE, 0)]);

        // It is an ordinary run, under a name that anyone can derive.
        let name = ids::occurrence("effects", "hourly", ONE);
        let run = Ledger::inspect(root.path(), &name)?;
        assert_eq!(run.request.run_id, ids::workflow_run("effects", &name));
        assert_eq!(run.request.input, json!({"from": "schedule"}));
        assert_eq!(run.summary()["status"], "READY");

        // Nothing runs while the process is gone. The next one starts only the
        // latest minute, and records the others.
        drop(worker);
        let late = ONE + 4 * HOUR + 7 * MINUTE;
        let mut worker = Worker::start(root.path(), &app, late)?;
        assert_eq!(worker.epoch, 2);
        assert_eq!(worker.started("hourly")?, [(ONE, 0), (ONE + 4 * HOUR, 3)]);
        let status = worker.db.trigger_status()?;
        assert_eq!(status["schedules"][0]["horizon"], minute(late));
        let latest = &status["schedules"][0]["latest"];
        assert_eq!(latest["firstSkippedAt"], ONE + HOUR);
        assert_eq!(latest["lastSkippedAt"], ONE + 3 * HOUR);

        // A clock that goes back repeats nothing, before or after a crash.
        worker.at(ONE + HOUR)?;
        drop(worker);
        let mut worker = Worker::start(root.path(), &app, ONE)?;
        worker.at(late)?;
        assert_eq!(worker.started("hourly")?.len(), 2);
        worker.at(ONE + 5 * HOUR)?;
        assert_eq!(worker.started("hourly")?.len(), 3);
        Ok(())
    }

    #[test]
    fn a_coalesced_run_holds_one_later_minute_until_it_settles() -> Result<()> {
        let app = application(json!({
            "approvals": schedule("0 * * * *", "approval", "coalesce"),
            "others": schedule("0 * * * *", "approval", "allow"),
        }))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        worker.at(ONE)?;
        for hours in 1..4 {
            worker.at(ONE + hours * HOUR)?;
        }
        assert_eq!(worker.started("approvals")?, [(ONE, 0)]);
        assert_eq!(worker.started("others")?.len(), 4);
        // The wait survives a crash, because only the cursor remembers it.
        drop(worker);
        let mut worker = Worker::start(root.path(), &app, ONE + 4 * HOUR)?;
        assert_eq!(worker.started("approvals")?, [(ONE, 0)]);

        let first = ids::occurrence("effects", "approvals", ONE);
        worker.db.signal(&first, "approve", "go", Value::Null)?;
        let late = ONE + 4 * HOUR + 10 * MINUTE;
        worker.at(late)?;
        assert_eq!(
            worker.started("approvals")?,
            [(ONE, 0), (ONE + 4 * HOUR, 3)]
        );
        // Once that has settled as well, the empty minutes are used up.
        let second = ids::occurrence("effects", "approvals", ONE + 4 * HOUR);
        worker.db.signal(&second, "approve", "go-2", Value::Null)?;
        worker.at(late)?;
        assert_eq!(worker.started("approvals")?.len(), 2);
        let status = worker.db.trigger_status()?;
        assert_eq!(status["schedules"][0]["horizon"], minute(late));
        Ok(())
    }

    #[test]
    fn an_uncertain_run_holds_its_schedule_but_a_failed_one_does_not() -> Result<()> {
        let app = application(json!({"work": schedule("0 * * * *", "work", "coalesce")}))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        worker.at(ONE)?;
        let mut session = worker.claim()?;
        let failed = Event::Failed {
            error: json!({"code": "no"}),
            logs: vec![],
        };
        worker.db.commit(&mut session, failed, ONE)?;
        worker.at(ONE + HOUR)?;
        assert_eq!(worker.started("work")?.len(), 2);

        let mut session = worker.claim()?;
        worker.db.abandon(&mut session, ONE + HOUR)?;
        worker.at(ONE + 2 * HOUR)?;
        assert_eq!(worker.started("work")?.len(), 2);
        // Nor can a reset start another one beside it.
        let mut db = worker.stop()?;
        let schedules = app.triggers()?.schedules;
        let error = db.reset_schedule(&schedules[0], ONE + 2 * HOUR);
        let error = error.unwrap_err().to_string();
        assert!(error.contains("must finish or be reconciled"), "{error}");
        Ok(())
    }

    #[test]
    fn pause_preserves_due_minutes_across_real_handoff_and_rollback() -> Result<()> {
        let app = application(json!({"hourly": schedule("0 * * * *", "work", "coalesce")}))?;
        let root = tempfile::tempdir()?;
        let mut old = Worker::start(root.path(), &app, START)?;
        let schedules = app.triggers()?.schedules;
        old.db.pause_admission(0)?;
        old.at(ONE)?;
        assert_eq!(old.db.cursor(&schedules[0])?.horizon, START);
        assert!(old.started("hourly")?.is_empty());
        let mut original = old.stop()?;

        let candidate = Identity {
            app_id: "effects".into(),
            revision_id: "v2".into(),
        };
        let mut new = Ledger::open_with_identity(root.path(), false, candidate, false)?;
        new.handoff_revision("revision", 1)?;
        // A stale reset must fail even before the new worker rebinds.
        assert!(original.reset_schedule(&schedules[0], ONE).is_err());
        let epoch = new.acquire_worker(None)?;
        let next = app.0.triggers("v2")?.schedules;
        new.bind_schedules(epoch, &next, ONE)?;
        assert_eq!(new.cursor(&next[0])?.horizon, START);
        new.pause_admission(2)?;
        new.request_stop(epoch)?;
        new.release_worker(epoch)?;
        original.handoff_revision("v2", 3)?;

        let mut worker = Worker::start(root.path(), &app, ONE + HOUR)?;
        assert_eq!(worker.started("hourly")?, [(ONE + HOUR, 1)]);
        let name = ids::occurrence("effects", "hourly", ONE + HOUR);
        worker.db.cancel(&name, "cancel")?;
        worker.at(ONE + 2 * HOUR)?;
        assert_eq!(
            worker.started("hourly")?,
            [(ONE + HOUR, 1), (ONE + 2 * HOUR, 0)]
        );
        Ok(())
    }

    #[test]
    fn a_draining_or_replaced_worker_admits_nothing() -> Result<()> {
        let app = application(json!({"hourly": schedule("0 * * * *", "work", "allow")}))?;
        let request = |name: &str, input| {
            let start = Start::Workflow("work".into(), input);
            app.prepare(name, start)
        };
        let name = ids::webhook_delivery("hook", "1");
        let root = tempfile::tempdir()?;
        let mut old = Worker::start(root.path(), &app, START)?;
        old.db.request_stop(old.epoch)?;
        old.at(ONE)?;
        let delivered = old
            .db
            .deliver(old.epoch, "hook", &name, request(&name, json!(1))?, ONE)?;
        assert!(matches!(delivered, Delivered::Draining));

        // The takeover commits the minute that neither of them had started.
        let new = Worker::start(root.path(), &app, ONE)?;
        assert_eq!(new.started("hourly")?, [(ONE, 0)]);
        assert!(old.at(ONE + HOUR).is_err());
        let stale = old
            .db
            .deliver(old.epoch, "hook", &name, request(&name, json!(1))?, ONE);
        assert!(stale.is_err());
        assert!(old.db.bind_schedules(old.epoch, &[], ONE).is_err());
        assert_eq!(new.started("hourly")?, [(ONE, 0)]);
        let runs: i64 = new
            .db
            .0
            .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))?;
        assert_eq!(runs, 1);
        Ok(())
    }

    #[test]
    fn a_decision_about_old_progress_changes_nothing() -> Result<()> {
        let app = application(json!({"hourly": schedule("0 * * * *", "work", "allow")}))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        let schedule = &app.triggers()?.schedules[0];
        let from = worker.db.cursor(schedule)?;
        worker.at(ONE)?;
        let decided = worker.db.cursor(schedule)?;
        let late = ONE + HOUR;
        let name = ids::occurrence("effects", "hourly", late);
        let start = Start::Workflow("work".into(), Value::Null);
        let stale = Observation {
            schedule,
            from,
            horizon: late,
            through: late,
            due: schedule.calendar.due(ONE, late)?,
            start: Some((name.clone(), app.prepare(&name, start)?)),
        };
        assert!(worker.db.observe(worker.epoch, late, vec![stale]).is_err());
        assert_eq!(worker.db.cursor(schedule)?, decided);
        assert_eq!(worker.started("hourly")?, [(ONE, 0)]);
        Ok(())
    }

    #[test]
    fn a_delivery_starts_one_run_however_often_it_arrives() -> Result<()> {
        let app = application(Value::Null)?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        let name = ids::webhook_delivery("hook", "1");
        let deliver = |worker: &mut Worker, input| -> Result<Delivered> {
            let start = Start::Workflow("work".into(), input);
            let request = app.prepare(&name, start)?;
            worker
                .db
                .deliver(worker.epoch, "hook", &name, request, START)
        };
        let run_id = ids::workflow_run("effects", &name);
        let same = |delivered| matches!(delivered, Delivered::Started(id) if id == run_id);
        assert!(same(deliver(&mut worker, json!({"a": 1}))?));
        assert!(same(deliver(&mut worker, json!({"a": 1}))?));
        assert!(matches!(
            deliver(&mut worker, json!({"a": 2}))?,
            Delivered::Conflict
        ));
        // Neither a takeover nor the end of the run changes the answer.
        drop(worker);
        let mut worker = Worker::start(root.path(), &app, START)?;
        let mut session = worker.claim()?;
        let done = Event::Completed {
            result: Value::Null,
            logs: vec![],
        };
        worker.db.commit(&mut session, done, START)?;
        assert!(same(deliver(&mut worker, json!({"a": 1}))?));
        let status = worker.db.trigger_status()?;
        assert_eq!(status["webhooks"][0]["started"], 1);
        assert_eq!(status["webhooks"][0]["latest"]["name"], name);

        // The same delivery cannot start a different revision.
        worker.db.0.execute(
            "UPDATE runs SET request=json_set(request, '$.revisionId', 'older')",
            [],
        )?;
        assert!(matches!(
            deliver(&mut worker, json!({"a": 1}))?,
            Delivered::Conflict
        ));
        Ok(())
    }

    #[test]
    fn nobody_can_take_a_generated_name() -> Result<()> {
        let app = application(Value::Null)?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        for name in ["wso_", "whd1_x", &ids::occurrence("effects", "hourly", ONE)] {
            let start = || app.prepare(name, Start::Workflow("work".into(), Value::Null));
            let error = db.enqueue(name, start()?).err().context("queued")?;
            assert!(error.to_string().contains("reserved"), "{error}");
            assert!(db.start(name, start()?).is_err());
        }
        let start = Start::Workflow("work".into(), Value::Null);
        db.enqueue("wso", app.prepare("wso", start)?)?;
        Ok(())
    }

    #[test]
    fn another_revision_keeps_only_the_progress_of_the_same_definition() -> Result<()> {
        let app = application(json!({
            "changed": schedule("0 * * * *", "work", "allow"),
            "new": schedule("0 * * * *", "work", "allow"),
            "same": schedule("0 * * * *", "approval", "coalesce"),
        }))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        worker.at(ONE)?;
        let mut db = worker.stop()?;
        // Leave what an older revision would have left. It had one more.
        db.0.execute_batch(
            "UPDATE schedule_binding SET revision='older';
             DELETE FROM schedule_cursors WHERE schedule_id='new';
             UPDATE schedule_cursors SET revision='older', definition_id='older';
             UPDATE schedule_cursors SET policy_id='other' WHERE schedule_id='changed';
             INSERT INTO schedule_cursors SELECT 'removed', revision, definition_id, policy_id,
                 boundary_ms, horizon_ms, observed_ms, epoch
                 FROM schedule_cursors WHERE schedule_id='same';",
        )?;
        let schedules = app.triggers()?.schedules;
        let now = ONE + 2 * HOUR + MINUTE;
        let epoch = db.acquire_worker(None)?;
        let error = db.bind_schedules(epoch, &schedules, now).unwrap_err();
        assert!(error.to_string().contains("must finish"), "{error}");
        // Neither schedule was bound, since all of them are or none is.
        assert!(db.cursor(&schedules[0]).is_err());

        let name = ids::occurrence("effects", "same", ONE);
        db.signal(&name, "approve", "go", Value::Null)?;
        // Handoff retains the original revision on the completed run.
        let older = "UPDATE runs SET request=json_set(request, '$.revisionId', 'older')";
        db.0.execute(older, [])?;
        assert_eq!(
            Ledger::inspect(root.path(), &name)?.request.revision_id,
            "older"
        );
        assert_eq!(db.bind_schedules(epoch, &schedules, now)?, ["changed"]);
        for schedule in &schedules {
            let expected = if schedule.id == "same" {
                ONE
            } else {
                minute(now)
            };
            assert_eq!(db.cursor(schedule)?.horizon, expected, "{}", schedule.id);
        }
        let mut service = Service::open(&app, false)?;
        service.observe(&mut db, epoch, now)?;
        let caught_up = [(ONE, 0), (ONE + 2 * HOUR, 1)];
        assert_eq!(started(&db, "same")?, caught_up);
        assert_eq!(started(&db, "changed")?, [(ONE, 0)]);
        let status = db.trigger_status()?;
        assert_eq!(status["schedules"].as_array().map(Vec::len), Some(3));

        // From now on this revision has progress that it must not lose.
        assert!(db.bind_schedules(epoch, &schedules, now)?.is_empty());
        db.0.execute("DELETE FROM schedule_cursors WHERE schedule_id='new'", [])?;
        let error = db.bind_schedules(epoch, &schedules, now).unwrap_err();
        assert!(error.to_string().contains("schedule new"), "{error}");

        // An operator can still reset a schedule whose last run is older.
        let name = ids::occurrence("effects", "same", ONE + 2 * HOUR);
        db.signal(&name, "approve", "go-2", Value::Null)?;
        db.0.execute(older, [])?;
        db.request_stop(epoch)?;
        db.release_worker(epoch)?;
        db.reset_schedule(&schedules[2], now + HOUR)?;
        assert_eq!(db.cursor(&schedules[2])?.horizon, minute(now + HOUR));
        Ok(())
    }

    #[test]
    fn too_long_an_absence_is_refused_until_the_operator_resets_it() -> Result<()> {
        let app = application(json!({"leap": schedule("0 0 29 2 *", "work", "allow")}))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        let late = START + 367 * 24 * HOUR;
        let error = format!("{:#}", worker.at(late).unwrap_err());
        assert!(error.contains("schedule leap: reset-schedule"), "{error}");
        assert!(error.contains("528480 minutes have passed"), "{error}");
        let schedules = app.triggers()?.schedules;
        let error = worker.db.reset_schedule(&schedules[0], late).unwrap_err();
        assert!(error.to_string().contains("stop the worker"), "{error}");
        let mut db = worker.stop()?;
        assert_eq!(db.cursor(&schedules[0])?.horizon, START);
        let reset = db.reset_schedule(&schedules[0], late)?;
        assert_eq!(reset["previousHorizon"], START);
        assert_eq!(reset["horizon"], late);
        let worker = Worker::start(root.path(), &app, late + MINUTE)?;
        assert_eq!(worker.started("leap")?, []);
        Ok(())
    }

    #[test]
    fn a_full_disk_delays_every_schedule_and_loses_none() -> Result<()> {
        let mut large = schedule("0 * * * *", "work", "allow");
        large["input"] = json!("x".repeat(200_000));
        let app = application(json!({
            "large": large,
            "a-small": schedule("0 * * * *", "work", "allow"),
        }))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::start(root.path(), &app, START)?;
        let pages: i64 = worker
            .db
            .0
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        let limit = |db: &Ledger, pages: i64| -> Result<()> {
            let sql = format!("PRAGMA max_page_count={pages}");
            Ok(db.0.query_row(&sql, [], |_| Ok(()))?)
        };
        limit(&worker.db, pages + 10)?;
        let error = worker.at(ONE).unwrap_err();
        assert!(is_full(&error), "{error:#}");
        assert_eq!(worker.started("a-small")?, []);
        limit(&worker.db, pages + 1000)?;
        worker.at(ONE + HOUR)?;
        assert_eq!(worker.started("a-small")?, [(ONE + HOUR, 1)]);
        assert_eq!(worker.started("large")?, [(ONE + HOUR, 1)]);
        Ok(())
    }
}
