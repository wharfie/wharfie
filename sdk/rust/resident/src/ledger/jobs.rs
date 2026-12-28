//! Runtime jobs are a source of ordinary v4 runs, like a schedule. Committing
//! an outcome also sets the next due time. Admitting that occurrence clears
//! it and advances the cursor in the same transaction as publishing READY.
use super::{
    Ledger, MAX_DELAY_MS, Phase, Request, Run, Step, admission, cancel, check_store, create,
    load_for_app, normalize_payload, publish,
};
use crate::{Host, Identity, Start, native::ids, now_ms};
use anyhow::{Context, Result, ensure};
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior::Immediate, params,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS runtime_jobs (
        id TEXT PRIMARY KEY, revision TEXT NOT NULL, handoffs INTEGER NOT NULL,
        definition TEXT NOT NULL, created_ms INTEGER NOT NULL,
        occurrence INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
        last_name TEXT UNIQUE REFERENCES runs(name), due_ms INTEGER,
        poll_ms INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
        CHECK ((last_name IS NULL) = (occurrence = 0 AND attempt = 0)),
        CHECK (removed = 0 OR due_ms IS NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS runtime_jobs_due ON runtime_jobs(due_ms)
        WHERE due_ms IS NOT NULL;
    -- Older v4 candidates do not count scheduled jobs in their handoff scan.
    CREATE TRIGGER IF NOT EXISTS protect_runtime_jobs BEFORE UPDATE OF revision ON authority
        WHEN OLD.revision <> NEW.revision AND EXISTS(SELECT 1 FROM runtime_jobs WHERE due_ms IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'remove scheduled runtime jobs before revision handoff'); END;";

/// One activity and its schedule. Times and delays are in milliseconds.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    activity: String,
    input: Value,
    at: Option<u64>,
    every: Option<u64>,
    retry: Option<(u32, u64)>,
}

impl Job {
    /// Run once, as soon as a worker is available.
    pub fn new(activity: impl Into<String>, input: Value) -> Self {
        Self {
            activity: activity.into(),
            input,
            at: None,
            every: None,
            retry: None,
        }
    }

    /// First due time as milliseconds since the Unix epoch.
    #[must_use]
    pub fn at(mut self, unix_ms: u64) -> Self {
        self.at = Some(unix_ms);
        self
    }

    /// Repeat after each settled occurrence, without accumulating a backlog.
    /// Requires an expressly read-only activity without managed writes.
    #[must_use]
    pub fn every(mut self, interval_ms: u64) -> Self {
        self.every = Some(interval_ms);
        self
    }

    /// Opt into 2–32 total attempts per occurrence with fixed positive
    /// backoff. Only for explicitly read-only activities without managed writes.
    #[must_use]
    pub fn retry(mut self, attempts: u32, backoff_ms: u64) -> Self {
        self.retry = Some((attempts, backoff_ms));
        self
    }

    pub(crate) fn validate(&mut self, host: &dyn Host, id: &str) -> Result<()> {
        normalize_payload(&mut self.input)?;
        self.check()?;
        self.prepare(host, &name(id, 1, 1))?;
        Ok(())
    }

    fn check(&self) -> Result<()> {
        let delay = |n| (1..=MAX_DELAY_MS).contains(&n);
        ensure!(self.at.is_none_or(|n| n < 1 << 53), "invalid job due time");
        ensure!(self.every.is_none_or(delay), "invalid job interval");
        if let Some((attempts, backoff)) = self.retry {
            ensure!(
                (2..=32).contains(&attempts) && delay(backoff),
                "invalid job retry policy"
            );
        }
        Ok(())
    }

    fn prepare(&self, host: &dyn Host, name: &str) -> Result<Request> {
        // Exactly the operator's durable admission path, at put AND dispatch.
        let start = Start::Activity(self.activity.clone(), self.input.clone());
        let request = host.prepare(name, start)?;
        if self.every.is_some() || self.retry.is_some() {
            ensure!(
                host.repeatable_job(&self.activity)
                    && matches!(
                        request.steps.as_slice(),
                        [Step::Activity {
                            writer_group: None,
                            ..
                        }]
                    ),
                "repetition requires a read-only activity without managed writes"
            );
        }
        Ok(request)
    }

    // Never infer safety from an empty writer projection. The host checks
    // the declaration again before each dispatch. Even a settled effect
    // disqualifies the entire occurrence.
    fn next(&self, run: &Run, attempt: u32) -> Option<(u64, bool)> {
        if run.cancellation.is_some()
            || !run.effects.is_empty()
            || !matches!(
                run.request.steps.as_slice(),
                [Step::Activity {
                    writer_group: None,
                    ..
                }]
            )
        {
            return None;
        }
        if let Some((limit, backoff)) = self.retry
            && attempt < limit
            && matches!(run.phase, Phase::Failed { .. } | Phase::Uncertain)
        {
            return Some((backoff, true));
        }
        match run.phase {
            Phase::Completed | Phase::Failed { .. } => self.every.map(|delay| (delay, false)),
            _ => None,
        }
    }
}

/// The key and input are omitted. `occurrence` and `attempt` count admitted
/// runs, starting at one. Both are zero before the first dispatch.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub id: String,
    pub activity_id: String,
    pub revision_id: String,
    pub occurrence: u64,
    pub attempt: u32,
    pub due_at_unix_ms: Option<u64>,
    pub removed: bool,
    pub last_run: Option<Value>,
}

pub(crate) fn id(identity: &Identity, key: &str) -> Result<String> {
    ensure!(
        (1..=512).contains(&key.len()),
        "expected a job key of 1–512 bytes"
    );
    Ok(ids::job(&identity.app_id, key))
}

fn name(id: &str, occurrence: u64, attempt: u32) -> String {
    format!("{id}-{occurrence}-{attempt}")
}

struct Entry {
    job: Job,
    status: JobStatus,
    last: Option<Run>,
}

fn exists(db: &Connection) -> Result<bool> {
    // The first put installs both atomically. Check in a single snapshot,
    // even on a worker whose cached schema predates that transaction.
    let (table, guard): (bool, bool) = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runtime_jobs'),
                EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger'
                       AND name='protect_runtime_jobs' AND tbl_name='authority')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(
        table == guard,
        "runtime jobs or their handoff guard are missing"
    );
    Ok(table)
}

fn load(db: &Connection, app: &str, id: &str) -> Result<Option<Entry>> {
    if !exists(db)? {
        return Ok(None);
    }
    let mut query = db.prepare(
        "SELECT revision, definition, occurrence, attempt, last_name, due_ms, removed,
                handoffs, created_ms FROM runtime_jobs WHERE id=?1",
    )?;
    let mut rows = query.query([id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let revision_id: String = row.get(0)?;
    let job: Job = serde_json::from_str(&row.get::<_, String>(1)?)?;
    job.check()?;
    let occurrence = row.get(2)?;
    let attempt = row.get(3)?;
    let due_at_unix_ms: Option<u64> = row.get(5)?;
    let removed: bool = row.get(6)?;
    let last = if let Some(last_name) = row.get::<_, Option<String>>(4)? {
        let run = load_for_app(db, &last_name, app)?.context("missing job run")?;
        ensure!(
            occurrence > 0
                && (1..=job.retry.map_or(1, |r| r.0)).contains(&attempt)
                && last_name == name(id, occurrence, attempt)
                && run.manual()
                && run.request.revision_id == revision_id
                && run.request.input == job.input
                && matches!(&run.request.steps[0], Step::Activity { activity, .. } if activity == &job.activity),
            "job cursor disagrees with retained run"
        );
        Some(run)
    } else {
        None
    };
    if !removed {
        let expected = match &last {
            None => Some(job.at.unwrap_or(row.get(8)?)),
            Some(run) => job
                .next(run, attempt)
                .and_then(|(delay, _)| run.last_observed_ms()?.checked_add(delay)),
        };
        ensure!(
            due_at_unix_ms == expected,
            "job deadline disagrees with retained progress"
        );
        if expected.is_some() || last.as_ref().is_some_and(Run::is_open_or_uncertain) {
            // An older v4 candidate may not know to block a handoff. Pin
            // also to its generation so a rollback cannot revive stale work.
            ensure!(
                revision_id == admission::read_authority(db)?.revision
                    && row.get::<_, usize>(7)? == admission::handoff_count(db)?,
                "runtime job belongs to a previous handoff"
            );
        }
    }
    let status = JobStatus {
        id: id.into(),
        activity_id: job.activity.clone(),
        revision_id,
        occurrence,
        attempt,
        due_at_unix_ms,
        removed,
        last_run: last.as_ref().map(Run::summary),
    };
    Ok(Some(Entry { job, status, last }))
}

/// The live writer identity supplied by the resident, never by job input.
#[derive(Clone, Copy)]
pub(crate) struct Producer<'a> {
    pub revision_id: &'a str,
    pub run_id: &'a str,
    pub fencing_token: &'a str,
}

// The guest has no coordinator privileges. A late, timed-out, cancelled or
// orphaned writer cannot admit or remove work after a takeover, even if its
// handler is still running. Read-only activities cannot create side effects.
fn authorize(db: &Connection, identity: &Identity, caller: Option<Producer<'_>>) -> Result<()> {
    check_store(db, identity, true)?;
    let Some(caller) = caller else { return Ok(()) };
    let name: String = db
        .query_row(
            "SELECT p.name FROM pending p JOIN runs r USING(name)
         WHERE p.phase='STARTED' AND json_extract(r.request,'$.runId')=?1",
            [caller.run_id],
            |row| row.get(0),
        )
        .context("no active job producer")?;
    let run = load_for_app(db, &name, &identity.app_id)?.context("missing job producer")?;
    let now = now_ms()?;
    ensure!(
        caller.revision_id == identity.revision_id
            && run.request.revision_id == identity.revision_id
            && matches!(run.phase, Phase::Started)
            && run.writer().is_some()
            && run.attempt_fence.as_deref() == Some(caller.fencing_token)
            && caller.fencing_token.starts_with(&format!("{}:", run.epoch))
            && run.cancellation.is_none()
            && run.deadline_ms().is_none_or(|at| at > now),
        "job producer must be a live, uncancelled writer"
    );
    Ok(())
}

impl Ledger {
    pub(crate) fn put_job(
        &mut self,
        caller: Option<Producer<'_>>,
        id: &str,
        job: Job,
    ) -> Result<JobStatus> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        Self::put_job_locked(tx, &self.1, caller, id, job)
    }

    pub(crate) fn put_job_locked(
        tx: Transaction<'_>,
        identity: &Identity,
        caller: Option<Producer<'_>>,
        id: &str,
        job: Job,
    ) -> Result<JobStatus> {
        authorize(&tx, identity, caller)?;
        if let Some(entry) = load(&tx, &identity.app_id, id)? {
            ensure!(
                entry.job == job && entry.status.revision_id == identity.revision_id,
                "job key conflicts with retained definition or revision"
            );
            return Ok(entry.status);
        }
        ensure!(!admission::is_paused(&tx)?, "admission is paused");
        let now = now_ms()?;
        tx.execute_batch(SCHEMA)?;
        tx.execute(
            "INSERT INTO runtime_jobs(id, revision, handoffs, definition, created_ms, due_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                identity.revision_id,
                admission::handoff_count(&tx)?,
                serde_json::to_string(&job)?,
                now,
                job.at.unwrap_or(now)
            ],
        )?;
        let entry = load(&tx, &identity.app_id, id)?.context("missing new job")?;
        tx.commit()?;
        Ok(entry.status)
    }

    pub(crate) fn get_job_id(
        &mut self,
        caller: Option<Producer<'_>>,
        id: &str,
    ) -> Result<Option<JobStatus>> {
        let tx = self.0.transaction()?;
        authorize(&tx, &self.1, caller)?;
        Ok(load(&tx, &self.1.app_id, id)?.map(|entry| entry.status))
    }

    pub(crate) fn remove_job_id(
        &mut self,
        caller: Option<Producer<'_>>,
        id: &str,
    ) -> Result<Option<JobStatus>> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        Self::remove_job_locked(tx, &self.1, caller, id)
    }

    pub(crate) fn remove_job_locked(
        tx: Transaction<'_>,
        identity: &Identity,
        caller: Option<Producer<'_>>,
        id: &str,
    ) -> Result<Option<JobStatus>> {
        authorize(&tx, identity, caller)?;
        let Some(entry) = load(&tx, &identity.app_id, id)? else {
            return Ok(None);
        };
        if entry.status.removed {
            return Ok(Some(entry.status));
        }
        ensure!(
            entry.status.revision_id == identity.revision_id,
            "job belongs to another revision"
        );
        tx.execute(
            "UPDATE runtime_jobs SET removed=1, due_ms=NULL WHERE id=?1",
            [id],
        )?;
        if let Some(mut run) = entry.last {
            cancel::request(
                &tx,
                &mut run,
                &identity.revision_id,
                &format!("remove-{id}"),
            )?;
        }
        let status = load(&tx, &identity.app_id, id)?
            .context("missing removed job")?
            .status;
        tx.commit()?;
        Ok(Some(status))
    }

    pub(crate) fn list_jobs(&mut self, after: &str) -> Result<Value> {
        let tx = self.0.transaction()?;
        let mut items = Vec::new();
        let mut next = None;
        if exists(&tx)? {
            let mut stmt =
                tx.prepare("SELECT id FROM runtime_jobs WHERE id>?1 ORDER BY id LIMIT 51")?;
            for row in stmt.query_map([after], |row| row.get::<_, String>(0))? {
                let id = row?;
                if items.len() == 50 {
                    next = items.last().map(|s: &JobStatus| s.id.clone());
                    break;
                }
                items.push(
                    load(&tx, &self.1.app_id, &id)?
                        .context("missing job")?
                        .status,
                );
            }
        }
        Ok(serde_json::json!({"items":items, "nextAfter":next}))
    }
}

/// Under the same lock as the terminal, takeover or cancellation.
pub(super) fn settled(db: &Connection, run: &Run, now: u64) -> Result<()> {
    if !run.name.starts_with("wj1_") || !exists(db)? {
        return Ok(());
    }
    let Some((definition, attempt)) = db
        .query_row(
            "SELECT definition, attempt FROM runtime_jobs WHERE last_name=?1 AND removed=0",
            [&run.name],
            |r| Ok((r.get::<_, String>(0)?, r.get(1)?)),
        )
        .optional()?
    else {
        return Ok(());
    };
    let job: Job = serde_json::from_str(&definition)?;
    let due = job
        .next(run, attempt)
        .and_then(|(delay, _)| now.checked_add(delay));
    db.execute(
        "UPDATE runtime_jobs SET due_ms=?1 WHERE last_name=?2",
        params![due, run.name],
    )?;
    Ok(())
}

pub(super) fn verify(db: &Connection, app: &str) -> Result<usize> {
    if !exists(db)? {
        return Ok(0);
    }
    let mut stmt = db.prepare("SELECT id FROM runtime_jobs")?;
    let mut scheduled = 0;
    for id in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let entry = load(db, app, &id?)?.context("missing runtime job")?;
        scheduled += usize::from(entry.status.due_at_unix_ms.is_some());
    }
    Ok(scheduled)
}

fn due(db: &Connection, now: u64) -> Result<Option<String>> {
    Ok(db.query_row(
        "SELECT id FROM runtime_jobs WHERE due_ms<=?1 AND poll_ms<=?1 ORDER BY due_ms, rowid LIMIT 1",
        [now], |row| row.get(0),
    ).optional()?)
}

impl Ledger {
    /// One turn per scheduler iteration. Repeat every selection under the
    /// write lock so a pause, drain, removal or takeover wins in commit order.
    pub(crate) fn turn_job(
        &mut self,
        host: &dyn Host,
        root: &Path,
        epoch: i64,
        now: u64,
    ) -> Result<()> {
        if !exists(&self.0)? || due(&self.0, now)?.is_none() {
            return Ok(());
        }
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let authority = admission::read_authority(&tx)?;
        ensure!(
            authority.epoch == epoch && authority.revision == self.1.revision_id,
            "worker lost coordinator authority"
        );
        if authority.mode != "RUNNING" || admission::is_paused(&tx)? {
            return Ok(());
        }
        let Some(id) = due(&tx, now)? else {
            return Ok(());
        };
        let Entry { job, status, last } =
            load(&tx, &self.1.app_id, &id)?.context("missing due job")?;
        let (occurrence, attempt) = if let Some(mut run) = last {
            ensure!(epoch >= run.epoch, "authority behind history");
            ensure!(
                run.request == job.prepare(host, run.name())?,
                "job target changed"
            );
            let (_, retry) = job
                .next(&run, status.attempt)
                .context("job is not repeatable")?;
            if matches!(run.phase, Phase::Uncertain) {
                // The original guard may outlive a killed worker. Let other
                // jobs through, but never overlap a known live attempt.
                let fence = run
                    .attempt_fence
                    .as_deref()
                    .context("missing attempt fence")?;
                if host.running(root, fence)? {
                    tx.execute(
                        "UPDATE runtime_jobs SET poll_ms=?1 WHERE id=?2",
                        params![now + 1000, id],
                    )?;
                    tx.commit()?;
                    return Ok(());
                }
                ensure!(retry, "unknown outcomes require explicit retry permission");
                run.epoch = epoch;
                run.retire_read_only_job(&tx, now)?;
            }
            if retry {
                (status.occurrence, status.attempt + 1)
            } else {
                (status.occurrence + 1, 1)
            }
        } else {
            (1, 1)
        };
        let name = name(&id, occurrence, attempt);
        let request = job.prepare(host, &name)?;
        let mut run = create(&tx, &name, request, &self.1)?;
        run.epoch = epoch;
        publish(&tx, &mut run, now)?;
        tx.execute(
            "UPDATE runtime_jobs SET last_name=?1, occurrence=?2, attempt=?3, due_ms=NULL, poll_ms=0 WHERE id=?4",
            params![name, occurrence, attempt, id],
        )?;
        tx.commit()?;
        Ok(())
    }
}
