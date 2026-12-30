//! Runs that no operator starts. A schedule's progress or a webhook's delivery
//! changes in the transaction that also admits its run, and only while the
//! epoch of this worker is RUNNING. So there is no selected but unstarted work
//! that a crash, a drain or a takeover could lose or repeat.
use super::{
    Ledger, Phase, Request, Run, admission, check_store, create, load_for_app, publish, retries,
};
use crate::{
    calendar::{Due, minute},
    native::ids,
    triggers::Schedule,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};

pub(crate) mod handoff;
pub(super) mod wake;

pub(crate) mod health;
type ScheduleHealth = Vec<(String, health::Health)>;

// Tables that a v4 store gets when the first worker with triggers starts, or
// when it is handed to another revision. The binding lists each schedule of
// the selected revision with its policy.
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS schedule_binding (
        slot INTEGER PRIMARY KEY CHECK (slot=1), revision TEXT NOT NULL,
        schedules TEXT NOT NULL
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
    CREATE INDEX IF NOT EXISTS webhook_starts_by_id ON webhook_starts(webhook_id, created_ms);
    CREATE TABLE IF NOT EXISTS schedule_logins (
        name TEXT PRIMARY KEY REFERENCES runs(name),
        schedule_id TEXT NOT NULL, session_id TEXT NOT NULL,
        revision TEXT NOT NULL, definition_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('only', 'catch-up')),
        scheduled_ms INTEGER NOT NULL CHECK (scheduled_ms % 60000 = 0),
        epoch INTEGER NOT NULL, created_ms INTEGER NOT NULL,
        UNIQUE (schedule_id, session_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schedule_login_receipts (
        schedule_id TEXT NOT NULL, login_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE REFERENCES schedule_logins(name)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS login_receipts_by_schedule ON schedule_login_receipts(schedule_id);";

/// Occurrences and deliveries derive their run's name. If an operator could
/// use one first, that work would never start.
pub(super) fn check_name(name: &str) -> Result<()> {
    ensure!(
        !super::jobs::is_run(name),
        "run names that begin with wj1_ are reserved for runtime jobs"
    );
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

fn has_table(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
        [name],
        |row| row.get(0),
    )?)
}

fn has_tables(db: &Connection) -> Result<bool> {
    let bound = has_table(db, "schedule_binding")?;
    ensure!(
        has_table(db, "schedule_cursors")? == bound
            && has_table(db, "schedule_occurrences")? == bound
            && has_table(db, "webhook_starts")? == bound
            && (bound
                || (!has_table(db, "schedule_logins")?
                    && !has_table(db, "schedule_login_receipts")?
                    && admission::handoff_count(db)? == 0)),
        "the progress of the schedules is missing"
    );
    Ok(bound)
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

/// The latest run of a schedule, whatever revision admitted it. A login can
/// come after the due minute that it shares, but never before.
fn latest(db: &Connection, id: &str) -> Result<Option<(String, u64)>> {
    let minute = db
        .query_row(
            "SELECT name, scheduled_ms FROM schedule_occurrences
             WHERE schedule_id=?1 ORDER BY scheduled_ms DESC LIMIT 1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let login = last_login(db, id)?.map(|login| (login.name, login.scheduled));
    Ok(match (minute, login) {
        (Some((_, minute)), Some(login)) if login.1 >= minute => Some(login),
        (minute, login) => minute.or(login),
    })
}

/// The run that one GUI login started.
struct Login {
    name: String,
    session: String,
    revision: String,
    mode: String,
    scheduled: u64,
    created: u64,
}

impl Login {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            name: row.get(0)?,
            session: row.get(1)?,
            revision: row.get(2)?,
            mode: row.get(3)?,
            scheduled: row.get(4)?,
            created: row.get(5)?,
        })
    }
}

fn login(db: &Connection, filter: &str, values: impl rusqlite::Params) -> Result<Option<Login>> {
    let sql = format!(
        "SELECT name, session_id, revision, mode, scheduled_ms, created_ms FROM schedule_logins
         WHERE {filter} ORDER BY rowid DESC LIMIT 1"
    );
    Ok(db.query_row(&sql, values, Login::read).optional()?)
}

fn last_login(db: &Connection, id: &str) -> Result<Option<Login>> {
    // Another revision may only look at a store that has no logins yet.
    if !has_table(db, "schedule_logins")? {
        return Ok(None);
    }
    login(db, "schedule_id=?1", [id])
}

// A catch-up run's name binds the calendar minute, not the login. Keep the
// session-derived key separately, including after a later login takes over.
fn login_receipt(db: &Connection, key: &str, id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT name FROM schedule_login_receipts WHERE login_id=?1 AND schedule_id=?2",
            [key, id],
            |row| row.get(0),
        )
        .optional()?)
}

/// Check that a login is still what was committed with its run. Without that
/// proof, the same login could start another one.
fn verify_login(db: &Connection, id: &str, login: &Login, app_id: &str) -> Result<()> {
    let key = ids::login_occurrence(app_id, id, &login.session);
    let receipt = login_receipt(db, &key, id)?;
    let name = if login.mode == "only" {
        key
    } else {
        ids::occurrence(app_id, id, login.scheduled)
    };
    let due: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM schedule_occurrences
                       WHERE name=?1 AND schedule_id=?2 AND scheduled_ms=?3)",
        params![login.name, id, login.scheduled],
        |row| row.get(0),
    )?;
    let run = load_for_app(db, &login.name, app_id)?;
    ensure!(
        name == login.name
            && receipt.as_ref() == Some(&login.name)
            && (login.mode != "only" || minute(login.created) == login.scheduled)
            && due == (login.mode == "catch-up")
            && run.is_some_and(|run| run.request.revision_id == login.revision),
        "schedule {id}: a login does not match its run"
    );
    Ok(())
}

/// Even a removed schedule can come back in a still-active login. Check every
/// session against its independent receipt, not just the most recent one.
fn verify_all_logins(db: &Connection, app_id: &str) -> Result<()> {
    let has_logins = has_table(db, "schedule_logins")?;
    let has_receipts = has_table(db, "schedule_login_receipts")?;
    if !has_logins && !has_receipts {
        // Only a store that never had a schedule can safely add both tables.
        // A calendar occurrence alone cannot tell us if it consumed a login.
        let unused: bool = db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM schedule_cursors)
                AND NOT EXISTS(SELECT 1 FROM schedule_occurrences)",
            [],
            |r| r.get(0),
        )?;
        ensure!(unused, "the login records of the schedules are missing");
        return Ok(());
    }
    ensure!(
        has_logins && has_receipts,
        "the login records of the schedules are missing"
    );
    // Each verified login has a distinct receipt (both have unique names).
    let mut receipts: usize =
        db.query_row("SELECT count(*) FROM schedule_login_receipts", [], |r| {
            r.get(0)
        })?;
    let mut stmt = db.prepare(
        "SELECT name, session_id, revision, mode, scheduled_ms, created_ms, schedule_id
         FROM schedule_logins",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(6)?;
        verify_login(db, &id, &Login::read(row)?, app_id)?;
        receipts = receipts.checked_sub(1).context("missing login receipt")?;
    }
    ensure!(receipts == 0, "a schedule's login is missing");
    Ok(())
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
    /// The GUI login that this decision satisfies, with a due minute or without.
    pub login: Option<&'a str>,
    /// The run of the newest due minute or else of the login, under its
    /// occurrence ID.
    pub start: Option<(String, Request)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bind {
    /// Schedules are bound and verified for this revision.
    Bound,
    /// Admission is paused before any worker ever bound schedules; wait to
    /// activate them until admission reopens.
    Paused,
    /// This worker is draining and must not admit anything.
    Draining,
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
    /// Find the progress of each declared schedule. Return `Bind::Draining`
    /// without a change if this worker is draining, or `Bind::Paused` without
    /// a change if admission is paused before schedules have ever been bound.
    ///
    /// Only the first revision of a store begins its schedules here, because a
    /// handoff has already given each later one its progress. If any is missing
    /// that is an error: beginning again would silently skip every minute since.
    pub fn bind_schedules(&mut self, epoch: i64, schedules: &[Schedule], now: u64) -> Result<Bind> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let revision = &self.1.revision_id;
        if !running(&tx, epoch, revision)? {
            return Ok(Bind::Draining);
        }
        let known = has_tables(&tx)?;
        if !known && admission::is_paused(&tx)? {
            return Ok(Bind::Paused);
        }
        if known {
            ensure!(
                handoff::review(&tx, &self.1.app_id, revision, schedules)?.is_empty(),
                "the progress of the schedules does not match this revision"
            );
            for schedule in schedules {
                cursor(&tx, schedule, revision)?;
            }
        }
        // Do not recreate missing tables before checking retained evidence.
        tx.execute_batch(SCHEMA)?;
        if !known {
            for schedule in schedules {
                handoff::begin(&tx, schedule, (revision, epoch), now)?;
            }
            handoff::bind(&tx, revision, schedules)?;
        } else {
            wake::bind(&tx, revision, schedules)?;
        }
        tx.commit()?;
        Ok(Bind::Bound)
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

    /// The runs that logins without a due minute started at one minute.
    pub fn login_runs(&mut self, schedule: &Schedule, scheduled: u64) -> Result<Vec<Run>> {
        let tx = self.0.transaction()?;
        let mut names = tx.prepare(
            "SELECT name FROM schedule_logins
             WHERE schedule_id=?1 AND scheduled_ms=?2 AND mode='only'",
        )?;
        let names = names.query_map(params![schedule.id, scheduled], |row| row.get(0))?;
        names
            .map(|name: rusqlite::Result<String>| {
                load_for_app(&tx, &name?, &self.1.app_id)?.context("missing login run")
            })
            .collect()
    }

    /// Whether this login has already started its run, in any revision.
    pub fn has_login(&mut self, schedule: &Schedule, session: &str) -> Result<bool> {
        let tx = self.0.transaction()?;
        let filter = "schedule_id=?1 AND session_id=?2";
        let Some(login) = login(&tx, filter, [&schedule.id, session])? else {
            let key = ids::login_occurrence(&self.1.app_id, &schedule.id, session);
            ensure!(
                login_receipt(&tx, &key, &schedule.id)?.is_none(),
                "schedule {}: its login is missing",
                schedule.id
            );
            return Ok(false);
        };
        verify_login(&tx, &schedule.id, &login, &self.1.app_id)?;
        Ok(true)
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
                login,
                start,
            } = observation;
            // Only a login without a due minute can leave the horizon there.
            let login_only = login.is_some() && due.latest.is_none();
            let moved = tx.execute(
                "UPDATE schedule_cursors SET horizon_ms=?1, observed_ms=?2, epoch=?3
                 WHERE schedule_id=?4 AND definition_id=?5 AND revision=?6
                   AND horizon_ms=?7 AND observed_ms=?8 AND horizon_ms<?1+?9 AND observed_ms<=?2",
                params![
                    horizon,
                    now,
                    epoch,
                    schedule.id,
                    schedule.definition_id,
                    self.1.revision_id,
                    from.horizon,
                    from.observed,
                    login_only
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
            if let Some(scheduled) = due.latest {
                tx.execute(
                    "INSERT INTO schedule_occurrences(name, schedule_id, definition_id,
                         scheduled_ms, after_ms, through_ms, skipped, first_skipped_ms,
                         last_skipped_ms, epoch, created_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        name,
                        schedule.id,
                        schedule.definition_id,
                        scheduled,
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
            let Some(session) = login else {
                continue;
            };
            // A login that has started a run already fails here.
            tx.execute(
                "INSERT INTO schedule_logins(name, schedule_id, session_id, revision,
                     definition_id, mode, scheduled_ms, epoch, created_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    name,
                    schedule.id,
                    session,
                    self.1.revision_id,
                    schedule.definition_id,
                    if login_only { "only" } else { "catch-up" },
                    due.latest.unwrap_or(through),
                    epoch,
                    now
                ],
            )?;
            let key = ids::login_occurrence(&self.1.app_id, &schedule.id, session);
            tx.execute(
                "INSERT INTO schedule_login_receipts(schedule_id, login_id, name) VALUES (?1, ?2, ?3)",
                params![schedule.id, key, name],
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
        handoff::progress(&tx, &self.1.app_id, &self.1.revision_id)?;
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
            let mut retained: Request = serde_json::from_str(&retained)?;
            retries::load(&tx, name, &mut retained)?;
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

    /// The progress and health of each schedule and the latest run of each
    /// trigger.
    pub fn trigger_status(&mut self) -> Result<Value> {
        Ok(self.read_triggers()?.0)
    }

    fn read_triggers(&mut self) -> Result<(Value, ScheduleHealth)> {
        let tx = self.0.transaction()?;
        if !has_tables(&tx)? {
            return Ok((json!({"schedules": [], "webhooks": []}), vec![]));
        }
        let authority = admission::read_authority(&tx)?;
        handoff::progress(&tx, &self.1.app_id, &authority.revision)?;
        let mut schedules = tx.prepare(
            "SELECT c.schedule_id, c.definition_id, c.boundary_ms, c.horizon_ms, c.observed_ms,
                 o.name, o.scheduled_ms, o.skipped, o.first_skipped_ms, o.last_skipped_ms
             FROM schedule_cursors c JOIN schedule_binding b ON b.revision=c.revision
             LEFT JOIN schedule_occurrences o
                 ON o.schedule_id=c.schedule_id AND o.scheduled_ms=(
                     SELECT max(scheduled_ms) FROM schedule_occurrences
                     WHERE schedule_id=c.schedule_id)
             ORDER BY c.schedule_id",
        )?;
        let schedules = schedules.query_map([], |row| {
            let id: String = row.get(0)?;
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
                "scheduleId": id,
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
        let mut all_health = Vec::new();
        let mut schedules = schedules.collect::<rusqlite::Result<Vec<_>>>()?;
        wake::describe(&tx, &self.3, &mut schedules)?;
        for schedule in &mut schedules {
            let id = schedule["scheduleId"].as_str().unwrap_or_default();
            let boundary = schedule["activationBoundary"].as_u64();
            let health = health::read(&tx, &self.1.app_id, id, boundary.context("boundary")?)?;
            let shown = serde_json::to_value(&health)?;
            all_health.push((id.to_owned(), health));
            let login = last_login(&tx, id)?;
            schedule["health"] = shown;
            let Some(login) = login else {
                continue;
            };
            let latest = &mut schedule["latest"];
            if login.mode == "only" && latest["scheduledAt"].as_u64() <= Some(login.scheduled) {
                *latest = json!({
                    "name": login.name, "scheduledAt": login.scheduled,
                    "skipped": 0, "firstSkippedAt": null, "lastSkippedAt": null,
                });
            }
            // Never the session itself, which identifies a person's login.
            if latest["name"] == login.name {
                latest["loginMode"] = json!(login.mode);
            }
        }
        let status = json!({
            "schedules": schedules,
            "webhooks": webhooks.collect::<rusqlite::Result<Vec<_>>>()?,
        });
        Ok((status, all_health))
    }
}

#[cfg(test)]
mod tests {
    mod wake;

    use super::*;
    use crate::{
        Identity, Runner, Start, Triggers,
        host::Host,
        ledger::{Event, Session, Work, identify},
        native::{ids, manifest::Manifest},
        triggers::{Service, is_full},
    };
    use std::path::Path;

    mod health;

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
        let mut timed = step.clone();
        timed["timeoutMs"] = json!(1000);
        let mut manifest = json!({
            "kind": "wharfie.native-app", "schemaVersion": 1,
            "app": {"id": "effects"}, "activities": {"a": {}},
            "workflows": {
                "timed": {"steps": [timed]},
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
            Self::start_in(root, app, now, || unreachable!("nothing asks for a login"))
        }

        /// Start a worker that belongs to this GUI login.
        fn login(root: &Path, app: &'a Application, now: u64, session: &str) -> Result<Self> {
            Self::start_in(root, app, now, || Ok(session.into()))
        }

        fn start_in(
            root: &Path,
            app: &'a Application,
            now: u64,
            login: impl FnOnce() -> Result<String>,
        ) -> Result<Self> {
            let mut service = Service::open_in(app, false, login)?;
            let mut db = Ledger::open(root, true)?;
            let status = db.worker_status()?;
            let expected = status["epoch"].as_i64();
            let epoch = db.acquire_worker(expected.filter(|_| status["status"] != "IDLE"))?;
            // Also without triggers, because some tests only deliver.
            if service.schedules.is_empty() {
                db.bind_schedules(epoch, &[], now)?;
            }
            service.bind(&mut db, epoch, now)?;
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
        let next = app.0.triggers("v2")?.schedules;
        new.handoff_revision("revision", 1, &next, &[])?;
        // A stale reset must fail even before the new worker rebinds.
        assert!(original.reset_schedule(&schedules[0], ONE).is_err());
        let epoch = new.acquire_worker(None)?;
        new.bind_schedules(epoch, &next, ONE)?;
        assert_eq!(new.cursor(&next[0])?.horizon, START);
        new.pause_admission(2)?;
        new.request_stop(epoch)?;
        new.release_worker(epoch)?;
        original.handoff_revision("v2", 3, &schedules, &[])?;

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
            login: None,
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

    fn refresh(cron: &str) -> Value {
        let mut refresh = schedule(cron, "approval", "coalesce");
        refresh["runAtLogin"] = json!(true);
        json!({"refresh": refresh})
    }

    /// Every login that started a run: its minute and what satisfied it.
    fn logins(db: &Ledger) -> Result<Vec<(u64, String)>> {
        let mut rows = db.0.prepare(
            "SELECT scheduled_ms, mode FROM schedule_logins JOIN runs USING (name)
             ORDER BY schedule_logins.rowid",
        )?;
        let rows = rows.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn runs(db: &Ledger) -> Result<u64> {
        Ok(db
            .0
            .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))?)
    }

    /// Finish the latest run of the schedule.
    fn approve(db: &mut Ledger) -> Result<()> {
        let (name, _) = latest(&db.0, "refresh")?.context("no run")?;
        db.signal(&name, "approve", &format!("go-{name}"), Value::Null)?;
        Ok(())
    }

    fn only(minute: u64) -> (u64, String) {
        (minute, "only".into())
    }

    fn catch_up(minute: u64) -> (u64, String) {
        (minute, "catch-up".into())
    }

    #[test]
    fn prune_keeps_trigger_progress_through_restore_handoff_and_rollback() -> Result<()> {
        let mut schedules = refresh("0 * * * *");
        schedules["refresh"]["workflow"] = json!("work");
        let app = application(schedules)?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::login(root.path(), &app, START, "first")?;
        let finish = |worker: &mut Worker, now| -> Result<()> {
            let mut session = worker.claim()?;
            let event = Event::Completed {
                result: json!(42),
                logs: vec![],
            };
            worker.db.commit(&mut session, event, now)
        };
        finish(&mut worker, START)?;
        drop(worker);
        let mut worker = Worker::login(root.path(), &app, ONE, "second")?;
        finish(&mut worker, ONE)?;
        for now in [ONE + HOUR, ONE + 2 * HOUR] {
            worker.at(now)?;
            finish(&mut worker, now)?;
        }
        let hook = ids::webhook_delivery("hook", "delivery");
        let deliver = |worker: &mut Worker| {
            let request = app.prepare(&hook, Start::Workflow("work".into(), json!(1)))?;
            worker.db.deliver(worker.epoch, "hook", &hook, request, ONE)
        };
        assert!(matches!(deliver(&mut worker)?, Delivered::Started(_)));
        finish(&mut worker, ONE)?;
        let mut db = worker.stop()?;
        // What is known about outcomes does shrink; see the tests of health.
        let progress = |db: &mut Ledger| -> Result<Value> {
            let mut status = db.trigger_status()?;
            let schedule = status["schedules"][0].as_object_mut();
            schedule.context("schedule")?.remove("health");
            Ok(status)
        };
        let status = progress(&mut db)?;
        let old = ids::occurrence("effects", "refresh", ONE + HOUR);
        let report = db.prune(ONE + 3 * HOUR, false)?;
        assert_eq!(report["names"], json!([old]));
        assert_eq!(progress(&mut db)?, status);
        assert_eq!(logins(&db)?, [only(START), catch_up(ONE)]);
        assert!(Ledger::inspect(root.path(), &old).is_err());
        db.pause_admission(0)?;
        let archive = tempfile::tempdir()?;
        let file = archive.path().join("store");
        let restored = archive.path().join("restored");
        let id = app.identity();
        let receipt = crate::backup::backup(root.path(), &file, &id, &[], true, true)?;
        crate::backup::restore(
            &restored,
            &file,
            receipt["manifestSha256"].as_str().unwrap(),
            &id,
            &[],
            true,
        )?;
        let next = Identity {
            revision_id: "v2".into(),
            ..id
        };
        let mut candidate = Ledger::open_with_identity(&restored, false, next, false)?;
        candidate.handoff_revision("revision", 1, &app.0.triggers("v2")?.schedules, &[])?;
        candidate.pause_admission(2)?;
        let mut db = Ledger::open_for_handoff(&restored)?;
        db.handoff_revision("v2", 3, &app.triggers()?.schedules, &[])?;
        // A v4 binary that predates prune just tries the insert directly.
        let error =
            db.0.execute("INSERT INTO runs VALUES (?1,'{}')", [&old])
                .unwrap_err();
        assert!(error.to_string().contains("pruned"), "{error}");
        let mut worker = Worker::login(&restored, &app, ONE + 2 * HOUR, "first")?;
        assert!(matches!(deliver(&mut worker)?, Delivered::Started(_)));
        let changed = app.prepare(&hook, Start::Workflow("work".into(), json!(2)))?;
        assert!(matches!(
            worker
                .db
                .deliver(worker.epoch, "hook", &hook, changed, ONE)?,
            Delivered::Conflict
        ));
        // Each handoff makes the last decided minute the new boundary.
        let mut status = status;
        status["schedules"][0]["activationBoundary"] = json!(ONE + 2 * HOUR);
        assert_eq!(progress(&mut worker.db)?, status);
        assert_eq!(runs(&worker.db)?, 4);
        worker.at(ONE + 3 * HOUR)?;
        assert_eq!(runs(&worker.db)?, 5);
        Ok(())
    }

    #[test]
    fn a_login_starts_one_run_whatever_restarts_or_replaces_the_worker() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        let session = "wls1_pIlxjCMLqtnMwV2pcb34LdQjXSeITBOoWV2JRcbKz-8";
        let mut worker = Worker::login(root.path(), &app, START + 5, session)?;
        assert_eq!(logins(&worker.db)?, [only(START)]);
        // The name that Wharfie derives for the same login.
        let name = "wso_0lfuARCjqou9HqsjTQn3aUfUcD2fk15P8HDZ27DR8b4";
        let run = Ledger::inspect(root.path(), name)?;
        assert_eq!(run.summary()["status"], "SIGNAL_WAITING");
        assert_eq!(run.request.input, json!({"from": "schedule"}));
        let status = worker.db.trigger_status()?;
        let latest = &status["schedules"][0]["latest"];
        assert_eq!(
            (&latest["name"], &latest["loginMode"]),
            (&json!(name), &json!("only"))
        );
        assert!(!status.to_string().contains("wls1_"), "{status}");
        assert!(!run.summary().to_string().contains("wls1_"));

        // It coalesces: later minutes wait for it, also after a crash.
        worker.at(ONE + HOUR)?;
        drop(worker);
        let worker = Worker::login(root.path(), &app, ONE + HOUR, session)?;
        assert_eq!((worker.epoch, runs(&worker.db)?), (2, 1));
        let mut db = worker.stop()?;
        approve(&mut db)?;
        let mut worker = Worker::login(root.path(), &app, ONE + HOUR + 1, session)?;
        assert_eq!(worker.started("refresh")?, [(ONE + HOUR, 1)]);
        // That was an ordinary minute, because this login had its run before.
        assert_eq!(logins(&worker.db)?, [only(START)]);
        let status = worker.db.trigger_status()?;
        assert_eq!(status["schedules"][0]["latest"]["loginMode"], Value::Null);

        // Neither an upgrade nor a reset makes it another login.
        approve(&mut worker.db)?;
        let mut db = worker.stop()?;
        db.pause_admission(0)?;
        let next = Identity {
            app_id: "effects".into(),
            revision_id: "v2".into(),
        };
        let mut candidate = Ledger::open_with_identity(root.path(), false, next, false)?;
        candidate.handoff_revision("revision", 1, &app.0.triggers("v2")?.schedules, &[])?;
        candidate.pause_admission(2)?;
        db.handoff_revision("v2", 3, &app.triggers()?.schedules, &[])?;
        let worker = Worker::login(root.path(), &app, ONE + HOUR + 2, session)?;
        assert_eq!(runs(&worker.db)?, 2);
        let mut db = worker.stop()?;
        db.reset_schedule(&app.triggers()?.schedules[0], ONE + HOUR + 3)?;
        let worker = Worker::login(root.path(), &app, ONE + HOUR + 4, session)?;
        assert_eq!(runs(&worker.db)?, 2);
        drop(worker);
        let worker = Worker::login(root.path(), &app, ONE + HOUR + 5, "wls1_b")?;
        assert_eq!(logins(&worker.db)?, [only(START), only(ONE + HOUR)]);
        Ok(())
    }

    #[test]
    fn a_missed_minute_is_the_run_of_the_login_too() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::login(root.path(), &app, START, "wls1_a")?;
        approve(&mut worker.db)?;
        drop(worker);
        let late = ONE + 2 * HOUR + MINUTE;
        let mut worker = Worker::login(root.path(), &app, late, "wls1_b")?;
        assert_eq!(worker.started("refresh")?, [(ONE + 2 * HOUR, 2)]);
        let expected = [only(START), catch_up(ONE + 2 * HOUR)];
        assert_eq!(logins(&worker.db)?, expected);
        let status = worker.db.trigger_status()?;
        let latest = &status["schedules"][0]["latest"];
        assert_eq!(
            (&latest["loginMode"], &latest["skipped"]),
            (&json!("catch-up"), &json!(2))
        );

        // Its end doesn't start a run for the login after all.
        approve(&mut worker.db)?;
        worker.at(late + 1)?;
        drop(worker);
        let mut worker = Worker::login(root.path(), &app, late + MINUTE, "wls1_b")?;
        assert_eq!(runs(&worker.db)?, 2);
        // The next minute is an ordinary one.
        worker.at(ONE + 3 * HOUR)?;
        assert_eq!(worker.started("refresh")?.len(), 2);
        assert_eq!(logins(&worker.db)?, expected);
        Ok(())
    }

    #[test]
    fn a_paused_or_blocked_login_waits_and_two_can_share_a_minute() -> Result<()> {
        // This is due at START itself, which is never a missed minute here.
        let app = application(refresh("30 12 * * *"))?;
        let root = tempfile::tempdir()?;
        let mut first = Worker::login(root.path(), &app, START, "wls1_a")?;
        let mut operator = Ledger::open(root.path(), false)?;
        operator.pause_admission(0)?;
        // The first run has not ended, and nothing is admitted either.
        first.at(START + 5)?;
        let mut second = Worker::login(root.path(), &app, START + 10, "wls1_b")?;
        assert_eq!(logins(&second.db)?, [only(START)]);
        operator.resume_admission(1)?;
        second.at(START + 20)?;
        assert_eq!(runs(&second.db)?, 1, "two runs of a coalesced schedule");
        operator.pause_admission(2)?;
        approve(&mut operator)?;
        second.at(START + 30)?;
        assert_eq!(runs(&second.db)?, 1, "a paused store admitted a login");
        operator.resume_admission(3)?;
        second.at(START + 40)?;
        assert_eq!(logins(&second.db)?, [only(START), only(START)]);

        // Both logins are over. The second run still holds the schedule back.
        second.at(START + 24 * HOUR)?;
        assert_eq!(runs(&second.db)?, 2);
        approve(&mut operator)?;
        second.at(START + 24 * HOUR)?;
        assert_eq!(second.started("refresh")?, [(START + 24 * HOUR, 0)]);
        for session in ["wls1_a", "wls1_b"] {
            Worker::login(root.path(), &app, START + 24 * HOUR, session)?;
        }
        assert_eq!(runs(&operator)?, 3);
        Ok(())
    }

    #[test]
    fn only_the_owner_of_a_running_store_admits_a_login() -> Result<()> {
        let app = application(refresh("0 0 1 1 *"))?;
        let root = tempfile::tempdir()?;
        // The run, its login and the schedule's progress commit together.
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.bind_schedules(epoch, &app.triggers()?.schedules, START)?;
        let cursor = db.cursor(&app.triggers()?.schedules[0])?;
        db.0.execute_batch(
            "CREATE TRIGGER lose_login BEFORE INSERT ON schedule_login_receipts
             BEGIN SELECT RAISE(ABORT, 'lost login'); END;",
        )?;
        assert!(Worker::login(root.path(), &app, START + MINUTE, "wls1_a").is_err());
        assert_eq!((runs(&db)?, logins(&db)?.len()), (0, 0));
        assert_eq!(db.cursor(&app.triggers()?.schedules[0])?, cursor);

        db.0.execute_batch("DROP TRIGGER lose_login")?;
        let mut old = Service::open_in(&app, false, || Ok("wls1_a".into()))?;
        let epoch = db.worker_status()?["epoch"].as_i64().context("epoch")?;
        let epoch = db.acquire_worker(Some(epoch))?;
        old.bind(&mut db, epoch, START)?;
        db.request_stop(epoch)?;
        old.observe(&mut db, epoch, START)?;
        assert_eq!(runs(&db)?, 0, "a draining worker admitted a login");
        // A worker that is asked to stop before it begins does nothing at all.
        let mut stopped = Service::open_in(&app, false, || Ok("wls1_a".into()))?;
        stopped.bind(&mut db, epoch, START)?;
        assert!(stopped.schedules.is_empty());

        let new = Worker::login(root.path(), &app, START, "wls1_a")?;
        assert_eq!(logins(&new.db)?, [only(START)]);
        // The replaced worker still believes that its login is waiting.
        approve(&mut db)?;
        let stale = old.observe(&mut db, epoch, START).unwrap_err();
        assert!(stale.to_string().contains("lost coordinator"), "{stale}");
        assert_eq!(runs(&new.db)?, 1);
        Ok(())
    }

    #[test]
    fn a_login_that_lost_its_proof_starts_nothing() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        for change in [
            // The next missed minute would have another name than this one.
            "DELETE FROM schedule_logins WHERE mode='catch-up'",
            "DELETE FROM schedule_login_receipts",
            "DROP TABLE schedule_login_receipts; DROP TABLE schedule_logins",
            "UPDATE schedule_login_receipts SET login_id='wrong' WHERE name=(
                SELECT name FROM schedule_logins WHERE session_id='wls1_a')",
            "UPDATE schedule_logins SET session_id='wls1_other' WHERE mode='catch-up'",
            "DELETE FROM schedule_logins",
            "UPDATE schedule_logins SET mode='only' WHERE mode='catch-up'",
            "UPDATE schedule_logins SET scheduled_ms=scheduled_ms+60000",
            "UPDATE schedule_logins SET revision='older'",
            "DELETE FROM schedule_occurrences",
        ] {
            let root = tempfile::tempdir()?;
            let mut worker = Worker::login(root.path(), &app, START, "wls1_a")?;
            approve(&mut worker.db)?;
            let db = worker.stop()?;
            let mut worker = Worker::login(root.path(), &app, ONE, "wls1_b")?;
            assert_eq!(logins(&db)?, [only(START), catch_up(ONE)]);
            approve(&mut worker.db)?;
            worker.stop()?;
            db.0.execute_batch("PRAGMA foreign_keys=OFF")?;
            db.0.execute_batch(change)?;
            for session in ["wls1_a", "wls1_b"] {
                let started = Worker::login(root.path(), &app, ONE + HOUR, session);
                let error = started
                    .err()
                    .with_context(|| format!("accepted {change}"))?;
                assert!(error.to_string().contains("login"), "{change}: {error}");
                assert_eq!(runs(&db)?, 2, "{change}");
            }
        }
        Ok(())
    }

    #[test]
    fn a_lost_earlier_catch_up_cannot_reopen_a_consumed_login() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        for (now, session) in [(START, "wls1_a"), (ONE, "wls1_b"), (ONE + HOUR, "wls1_c")] {
            let mut worker = Worker::login(root.path(), &app, now, session)?;
            approve(&mut worker.db)?;
            worker.stop()?;
        }
        let db = Ledger::open(root.path(), false)?;
        db.0.execute_batch("PRAGMA foreign_keys=OFF")?;
        assert_eq!(
            db.0.execute(
                "DELETE FROM schedule_logins WHERE session_id='wls1_b' AND mode='catch-up'",
                []
            )?,
            1
        );
        let error = Worker::login(root.path(), &app, ONE + 2 * HOUR, "wls1_b")
            .err()
            .context("repeated a consumed login")?;
        assert!(error.to_string().contains("login is missing"), "{error}");
        assert_eq!(runs(&db)?, 3);
        Ok(())
    }

    #[test]
    fn a_login_of_another_session_proves_nothing() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        let mut worker = Worker::login(root.path(), &app, START, "wls1_a")?;
        approve(&mut worker.db)?;
        let db = worker.stop()?;
        db.0.execute("UPDATE schedule_logins SET session_id='wls1_b'", [])?;
        for session in ["wls1_a", "wls1_b"] {
            let error = Worker::login(root.path(), &app, START + 1, session).err();
            let error = error.context("accepted a login that was moved")?;
            assert!(
                error.to_string().contains("does not match its run"),
                "{error}"
            );
        }
        assert_eq!(runs(&db)?, 1);
        Ok(())
    }

    #[test]
    fn a_schedule_without_a_verified_login_owns_nothing() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        let refused = || Err(anyhow::anyhow!("no GUI login"));
        assert!(Worker::start_in(root.path(), &app, START, refused).is_err());
        assert_eq!(std::fs::read_dir(root.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn a_store_without_logins_gets_them_with_its_next_revision() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        let old = Identity {
            app_id: "effects".into(),
            revision_id: "older".into(),
        };
        let mut previous = Ledger::open_with_identity(root.path(), true, old, false)?;
        let epoch = previous.acquire_worker(None)?;
        previous.bind_schedules(epoch, &[], START)?;
        previous.request_stop(epoch)?;
        previous.release_worker(epoch)?;
        previous
            .0
            .execute_batch("DROP TABLE schedule_login_receipts; DROP TABLE schedule_logins;")?;
        previous.pause_admission(0)?;
        let mut db = Ledger::open_with_identity(root.path(), false, app.identity(), false)?;
        let schedules = app.triggers()?.schedules;
        db.handoff_revision("older", 1, &schedules, &["refresh".into()])?;
        let now = db.cursor(&schedules[0])?.observed;
        assert_eq!(db.trigger_status()?["schedules"][0]["latest"], Value::Null);
        let worker = Worker::login(root.path(), &app, now, "wls1_a")?;
        assert_eq!(logins(&worker.db)?, [only(minute(now))]);
        Ok(())
    }

    #[test]
    fn a_paused_worker_does_not_activate_unbound_schedules_until_resumed() -> Result<()> {
        let mut login = schedule("0 * * * *", "approval", "coalesce");
        login["runAtLogin"] = json!(true);
        let app = application(json!({
            "hourly": schedule("0 * * * *", "work", "allow"),
            "refresh": login,
        }))?;
        let root = tempfile::tempdir()?;
        let mut operator = Ledger::open(root.path(), true)?;
        operator.pause_admission(0)?;

        let mut worker = Worker::login(root.path(), &app, START, "wls1_a")?;
        worker.at(ONE)?;
        assert!(
            !worker.db.has_schedules()?,
            "a paused worker must not bind schedules before admission reopens"
        );
        let next = Identity {
            app_id: "effects".into(),
            revision_id: "v2".into(),
        };
        let next_schedules = app.0.triggers("v2")?.schedules;
        let status = admission::admission_status(root.path(), &next, &next_schedules, ONE)?;
        assert_eq!(status["resetSchedules"], json!(["hourly", "refresh"]));

        operator.resume_admission(1)?;
        let reopened = ONE + HOUR + 5;
        worker.at(reopened)?;
        assert!(worker.db.has_schedules()?);
        assert!(
            worker.started("hourly")?.is_empty(),
            "minutes during an unbound pause must not catch up on resume"
        );
        assert_eq!(logins(&worker.db)?, [only(ONE + HOUR)]);
        Ok(())
    }

    #[test]
    fn lost_login_proofs_block_returning_handoff_reset_and_trigger_status() -> Result<()> {
        let app = application(refresh("0 * * * *"))?;
        let root = tempfile::tempdir()?;
        for (now, session) in [(START, "wls1_a"), (ONE, "wls1_b"), (ONE + HOUR, "wls1_c")] {
            let mut worker = Worker::login(root.path(), &app, now, session)?;
            approve(&mut worker.db)?;
            worker.stop()?;
        }

        // Remove `refresh` in v2, then corrupt its retained login rows while absent.
        let mut db = Ledger::open(root.path(), false)?;
        db.pause_admission(0)?;
        let v2 = Identity {
            app_id: "effects".into(),
            revision_id: "v2".into(),
        };
        let mut mid = Ledger::open_with_identity(root.path(), false, v2.clone(), false)?;
        mid.handoff_revision("revision", 1, &[], &["refresh".into()])?;
        mid.pause_admission(2)?;
        mid.0.execute_batch("PRAGMA foreign_keys=OFF")?;
        assert_eq!(
            mid.0.execute(
                "DELETE FROM schedule_logins WHERE session_id='wls1_b' AND mode='catch-up'",
                []
            )?,
            1
        );

        let schedules = app.triggers()?.schedules;
        let status = admission::admission_status(root.path(), &app.identity(), &schedules, ONE)?;
        assert!(status["scheduleError"].as_str().is_some());
        assert_eq!(status["quiescence"]["readyForHandoff"], false);
        assert!(mid.trigger_status().is_err());
        let err = db
            .handoff_revision("v2", 3, &schedules, &["refresh".into()])
            .expect_err("must refuse handoff with missing retained login proof");
        assert!(err.to_string().contains("login is missing"), "{err}");

        // Restore v1 directly to check `reset_schedule` also fails closed on missing login proof.
        mid.0
            .execute("UPDATE authority SET revision='revision' WHERE slot=1", [])?;
        mid.0.execute(
            "UPDATE schedule_binding SET revision='revision' WHERE slot=1",
            [],
        )?;
        assert!(db.reset_schedule(&schedules[0], ONE + 2 * HOUR).is_err());
        Ok(())
    }
}
