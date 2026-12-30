//! Runtime jobs are a source of ordinary v4 runs, like a schedule. Committing
//! an outcome also sets the next due time. Admitting that occurrence clears
//! it and advances the cursor in the same transaction as publishing READY.
//!
//! A handoff moves each idle recurring job that the next revision can still
//! run. Its row names that revision, while its last run keeps its own. Each
//! generation of a key has a row and run names of its own, so starting over
//! neither rewrites history nor reuses a name. Both leave the v4 tables alone.
use super::{
    Ledger, MAX_DELAY_MS, Phase, Request, RetryPolicy, Run, Step, admission, cancel, check_store,
    create, load_for_app, normalize_payload, publish,
};
use crate::{Host, Identity, Start, native::ids, now_ms};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior::Immediate, params,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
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
    // Absent unless used, so that every other definition stays readable by
    // executables that don't know it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    timeout: Option<u64>,
    // A writer's retry permission applies only to the admitting revision.
    // Remember it even before the first occurrence leaves a run to inspect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recurring_writer: Option<String>,
}

/// Which revision would run the scheduled jobs after a handoff.
#[derive(Clone, Copy)]
pub(crate) enum Successor<'a> {
    /// Some later one, which still has to check each job itself.
    Later,
    /// This one. Without its host nothing is known about its activities.
    This(Option<&'a dyn Host>),
}

impl<'a> Successor<'a> {
    /// Whoever inspects the store of another revision could take it over.
    pub fn inspecting(selected: &str, identity: &Identity, host: Option<&'a dyn Host>) -> Self {
        if selected == identity.revision_id {
            Self::Later
        } else {
            Self::This(host)
        }
    }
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
            timeout: None,
            recurring_writer: None,
        }
    }

    /// First due time as milliseconds since the Unix epoch.
    #[must_use]
    pub fn at(mut self, unix_ms: u64) -> Self {
        self.at = Some(unix_ms);
        self
    }

    /// Repeat after each settled occurrence, without accumulating a backlog.
    /// Requires an activity without managed writes that is expressly
    /// read-only or a repeatable writer.
    #[must_use]
    pub fn every(mut self, interval_ms: u64) -> Self {
        self.every = Some(interval_ms);
        self
    }

    /// Opt into 2–32 total attempts per occurrence with fixed positive
    /// backoff, after a failure or an interruption. Has the same requirement.
    /// An interrupted writer keeps its group until the next attempt has it.
    #[must_use]
    pub fn retry(mut self, attempts: u32, backoff_ms: u64) -> Self {
        self.retry = Some((attempts, backoff_ms));
        self
    }

    /// Limit each attempt, from the moment a worker claims it. Every retry
    /// and occurrence gets the whole limit again. It works like `timeoutMs` of
    /// a workflow step, and never permits a retry by itself.
    #[must_use]
    pub fn timeout(mut self, limit_ms: u64) -> Self {
        self.timeout = Some(limit_ms);
        self
    }

    pub(crate) fn validate(&mut self, host: &dyn Host, id: &str) -> Result<()> {
        normalize_payload(&mut self.input)?;
        self.check()?;
        let request = self.prepare(host, &name(id, 1, 1))?;
        if self.every.is_some()
            && let [Step::Activity { writer_group, .. }] = request.steps.as_slice()
        {
            self.recurring_writer.clone_from(writer_group);
        }
        Ok(())
    }

    fn check(&self) -> Result<()> {
        let delay = |n| (1..=MAX_DELAY_MS).contains(&n);
        ensure!(self.at.is_none_or(|n| n < 1 << 53), "invalid job due time");
        ensure!(self.every.is_none_or(delay), "invalid job interval");
        ensure!(
            self.timeout.is_none_or(delay),
            "invalid job timeout: expected 1 to {MAX_DELAY_MS} ms"
        );
        if let Some((attempts, backoff)) = self.retry {
            RetryPolicy::new(attempts, backoff)
                .check()
                .context("invalid job retry policy")?;
        }
        Ok(())
    }

    fn prepare(&self, host: &dyn Host, name: &str) -> Result<Request> {
        // Exactly the operator's durable admission path, at put AND dispatch.
        let start = Start::Activity(self.activity.clone(), self.input.clone());
        let mut request = host.prepare(name, start)?;
        if let Some(limit) = self.timeout {
            let [Step::Activity { timeout_ms, .. }] = request.steps.as_mut_slice() else {
                bail!("expected one activity");
            };
            *timeout_ms = Some(limit);
        }
        if self.every.is_some() || self.retry.is_some() {
            ensure!(
                host.repeatable_job(&self.activity),
                "repetition requires an activity without managed writes that is read-only or a repeatable writer"
            );
        }
        Ok(request)
    }

    // Never infer safety from a writer group or its absence. The host checks
    // the declaration when it accepts a job that repeats, and again before
    // each dispatch. Even a settled effect disqualifies the entire occurrence.
    fn next(&self, run: &Run, attempt: u32) -> Option<(u64, bool)> {
        if run.cancellation.is_some() || !run.effects.is_empty() {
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

    /// Why a handoff can't carry this scheduled job on. Only a recurring read
    /// may go on with other code, and only between two attempts.
    fn carried(&self, status: &JobStatus, last: Option<&Run>, next: Successor<'_>) -> Result<()> {
        ensure!(
            !last.is_some_and(Run::is_open_or_uncertain),
            "the outcome of its last attempt is unknown; resume admission to let a worker retry it, or settle that run"
        );
        ensure!(
            self.every.is_some(),
            "a one-shot job is still pending; let it finish before pausing, or remove it"
        );
        ensure!(
            self.recurring_writer.is_none(),
            "only a recurring read-only activity can change revisions"
        );
        let host = match next {
            Successor::Later => return Ok(()),
            Successor::This(host) => host.context("the next revision has not checked it")?,
        };
        let request = self.prepare(host, &name(&status.id, status.occurrence + 1, 1))
            .context("the next revision can't run it; remove it, or keep a compatible read-only activity")?;
        ensure!(
            matches!(
                request.steps.as_slice(),
                [Step::Activity {
                    writer_group: None,
                    ..
                }]
            ),
            "the next revision must still declare a read-only activity"
        );
        Ok(())
    }
}

/// The key and input are omitted. `occurrence` and `attempt` count admitted
/// runs, starting at one. Both are zero before the first dispatch. A key
/// begins with generation 1, and each [`crate::Jobs::replace`] starts the next.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub id: String,
    pub activity_id: String,
    /// The revision that runs this job next. A removed one has the revision of
    /// its last run.
    pub revision_id: String,
    pub generation: u64,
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

/// No other run can have such a name, see `triggers::check_name`.
pub(super) fn is_run(name: &str) -> bool {
    name.starts_with("wj1_")
}

fn name(id: &str, occurrence: u64, attempt: u32) -> String {
    format!("{id}-{occurrence}-{attempt}")
}

/// The first generation has the plain ID that executables without this know.
/// A dot is in no ID, so neither rows nor run names can collide.
fn successor(base: &str, generation: u64) -> String {
    format!("{base}.{generation}")
}

fn generation(id: &str) -> Result<u64> {
    id.split_once('.').map_or(Ok(1), |(_, generation)| {
        generation.parse().context("invalid job generation")
    })
}

pub(super) struct Entry {
    job: Job,
    status: JobStatus,
    pub(super) last: Option<Run>,
}

impl Entry {
    /// Answer a repeated request with the current progress. Never report that
    /// for work that nothing is going to do.
    fn repeated(self, job: &Job, revision: &str) -> Result<JobStatus> {
        let JobStatus {
            generation,
            removed,
            revision_id,
            ..
        } = &self.status;
        ensure!(
            !removed,
            "this job key was removed and runs nothing; start over with Jobs::replace, naming generation {generation}"
        );
        ensure!(
            self.job == *job,
            "job key conflicts with its retained definition; remove it, then use Jobs::replace with generation {generation}"
        );
        ensure!(
            revision_id == revision,
            "job key belongs to revision {revision_id}, which left nothing to run; remove it, then use Jobs::replace with generation {generation}"
        );
        Ok(self.status)
    }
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

pub(super) fn load(db: &Connection, app: &str, id: &str) -> Result<Option<Entry>> {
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
                && (run.request.revision_id == revision_id
                    || !run.is_open_or_uncertain()
                        && admission::handed_over(db, &run.request.revision_id, run.epoch)?)
                && run.request.input == job.input
                && matches!(&run.request.steps[0], Step::Activity { activity, timeout_ms, .. }
                    if activity == &job.activity && *timeout_ms == job.timeout),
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
        generation: generation(id)?,
        occurrence,
        attempt,
        due_at_unix_ms,
        removed,
        last_run: last.as_ref().map(Run::summary),
    };
    Ok(Some(Entry { job, status, last }))
}

/// The latest generation of a key. All earlier ones have been removed.
fn current(db: &Connection, app: &str, base: &str) -> Result<Option<Entry>> {
    if !exists(db)? {
        return Ok(None);
    }
    // Only a successor lies between these bounds: a slash follows the dot.
    let id: Option<String> = db
        .query_row(
            "SELECT id FROM runtime_jobs WHERE id=?1 OR (id>?1||'.' AND id<?1||'/')
             ORDER BY length(id) DESC, id DESC LIMIT 1",
            [base],
            |row| row.get(0),
        )
        .optional()?;
    id.map(|id| load(db, app, &id)?.context("missing job"))
        .transpose()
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

fn insert(db: &Connection, identity: &Identity, id: &str, job: &Job) -> Result<JobStatus> {
    ensure!(!admission::is_paused(db)?, "admission is paused");
    let now = now_ms()?;
    db.execute_batch(SCHEMA)?;
    db.execute(
        "INSERT INTO runtime_jobs(id, revision, handoffs, definition, created_ms, due_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            id,
            identity.revision_id,
            admission::handoff_count(db)?,
            serde_json::to_string(job)?,
            now,
            job.at.unwrap_or(now)
        ],
    )?;
    Ok(load(db, &identity.app_id, id)?
        .context("missing new job")?
        .status)
}

// Loading it has checked that anything scheduled or outstanding belongs to
// the selected revision. What an earlier one finished only has to be marked.
fn remove(db: &Connection, identity: &Identity, entry: Entry) -> Result<JobStatus> {
    let Entry { status, last, .. } = entry;
    if status.removed {
        return Ok(status);
    }
    // Leave a removed job with the revision of its last run. An executable that
    // can't carry jobs expects that, and may take over once this is gone.
    let revision = last
        .as_ref()
        .map_or(&status.revision_id, |run| &run.request.revision_id);
    db.execute(
        "UPDATE runtime_jobs SET removed=1, due_ms=NULL, revision=?2 WHERE id=?1",
        params![status.id, revision],
    )?;
    if let Some(mut run) = last.filter(Run::is_open_or_uncertain) {
        let request = format!("remove-{}", status.id);
        cancel::request(db, &mut run, &identity.revision_id, &request)?;
    }
    Ok(load(db, &identity.app_id, &status.id)?
        .context("missing removed job")?
        .status)
}

impl Ledger {
    pub(crate) fn put_job(
        &mut self,
        caller: Option<Producer<'_>>,
        base: &str,
        job: Job,
    ) -> Result<JobStatus> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        Self::put_job_locked(tx, &self.1, caller, base, job)
    }

    pub(crate) fn put_job_locked(
        tx: Transaction<'_>,
        identity: &Identity,
        caller: Option<Producer<'_>>,
        base: &str,
        job: Job,
    ) -> Result<JobStatus> {
        authorize(&tx, identity, caller)?;
        if let Some(entry) = current(&tx, &identity.app_id, base)? {
            return entry.repeated(&job, &identity.revision_id);
        }
        let status = insert(&tx, identity, base, &job)?;
        tx.commit()?;
        Ok(status)
    }

    /// Start the generation after `removed`. Naming it makes a repeated call
    /// return that same successor, instead of starting yet another one.
    pub(crate) fn replace_job(
        &mut self,
        caller: Option<Producer<'_>>,
        base: &str,
        removed: u64,
        job: Job,
    ) -> Result<JobStatus> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        Self::replace_job_locked(tx, &self.1, caller, base, removed, job)
    }

    pub(crate) fn replace_job_locked(
        tx: Transaction<'_>,
        identity: &Identity,
        caller: Option<Producer<'_>>,
        base: &str,
        removed: u64,
        job: Job,
    ) -> Result<JobStatus> {
        authorize(&tx, identity, caller)?;
        ensure!(removed > 0, "invalid job generation: expected at least 1");
        let entry = current(&tx, &identity.app_id, base)?.context("unknown job key; use put")?;
        let next = removed.checked_add(1).context("invalid job generation")?;
        let generation = entry.status.generation;
        if generation == next {
            return entry.repeated(&job, &identity.revision_id);
        }
        ensure!(
            generation == removed,
            "job key is at generation {generation}, not {removed}; inspect it again"
        );
        ensure!(entry.status.removed, "remove this job before replacing it");
        // Removal only asks an attempt to stop. One key never has two of them.
        if let Some(run) = entry.last.filter(Run::is_open_or_uncertain) {
            bail!(
                "run {} of the removed job is still {}; let it settle first",
                run.name(),
                run.status()
            );
        }
        let status = insert(&tx, identity, &successor(base, next), &job)?;
        tx.commit()?;
        Ok(status)
    }

    pub(crate) fn get_job(
        &mut self,
        caller: Option<Producer<'_>>,
        base: &str,
    ) -> Result<Option<JobStatus>> {
        let tx = self.0.transaction()?;
        authorize(&tx, &self.1, caller)?;
        Ok(current(&tx, &self.1.app_id, base)?.map(|entry| entry.status))
    }

    /// Remove the current generation of a key.
    pub(crate) fn remove_job(
        &mut self,
        caller: Option<Producer<'_>>,
        base: &str,
    ) -> Result<Option<JobStatus>> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        Self::remove_job_locked(tx, &self.1, caller, base)
    }

    pub(crate) fn remove_job_locked(
        tx: Transaction<'_>,
        identity: &Identity,
        caller: Option<Producer<'_>>,
        base: &str,
    ) -> Result<Option<JobStatus>> {
        authorize(&tx, identity, caller)?;
        let status = current(&tx, &identity.app_id, base)?
            .map(|entry| remove(&tx, identity, entry))
            .transpose()?;
        tx.commit()?;
        Ok(status)
    }

    /// Remove exactly the generation with this ID.
    pub(crate) fn remove_job_id(&mut self, id: &str) -> Result<Option<JobStatus>> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        authorize(&tx, &self.1, None)?;
        let status = load(&tx, &self.1.app_id, id)?
            .map(|entry| remove(&tx, &self.1, entry))
            .transpose()?;
        tx.commit()?;
        Ok(status)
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
        Ok(json!({"items":items, "nextAfter":next}))
    }
}

/// Under the same lock as the terminal, takeover or cancellation.
pub(super) fn settled(db: &Connection, run: &Run, now: u64) -> Result<()> {
    if !is_run(&run.name) || !exists(db)? {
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

/// How many blockers a report describes.
const SAMPLE: usize = 20;

/// The jobs with a due time, and those of them that hold up a handoff.
#[derive(Debug, Default)]
pub(crate) struct Scheduled {
    pub total: usize,
    pub blocked: usize,
    pub blockers: Vec<Value>,
}

impl Scheduled {
    pub fn report(&self, report: &mut Value) {
        report["scheduledJobs"] = json!(self.total);
        report["blockedJobs"] = json!(self.blocked);
        report["jobBlockers"] = json!(self.blockers);
        report["jobBlockersTruncated"] = json!(self.blocked > self.blockers.len());
    }
}

/// Describe the first of the `jobBlockers` in a report, and the way out.
pub(crate) fn refusal(report: &Value) -> Option<String> {
    let first = report["jobBlockers"].get(0)?;
    let text = |field: &str| first[field].as_str().unwrap_or("unknown").to_owned();
    Some(format!(
        "{} scheduled runtime job(s) can't be handed over, first {id} ({}): {}. \
         `wharfie remove-job --id {id}` removes it, with the executable of revision {}",
        report["blockedJobs"],
        text("activityId"),
        text("reason"),
        text("revisionId"),
        id = text("id"),
    ))
}

/// Check every job, and which of them `next` could carry on.
pub(super) fn verify(db: &Connection, app: &str, next: Successor<'_>) -> Result<Scheduled> {
    let mut scheduled = Scheduled::default();
    if !exists(db)? {
        return Ok(scheduled);
    }
    let mut stmt = db.prepare("SELECT id FROM runtime_jobs ORDER BY id")?;
    for id in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let Entry { job, status, last } = load(db, app, &id?)?.context("missing runtime job")?;
        if status.due_at_unix_ms.is_none() {
            continue;
        }
        scheduled.total += 1;
        if let Err(reason) = job.carried(&status, last.as_ref(), next) {
            scheduled.blocked += 1;
            if scheduled.blockers.len() < SAMPLE {
                scheduled.blockers.push(json!({
                    "id": status.id, "activityId": status.activity_id,
                    "revisionId": status.revision_id, "occurrence": status.occurrence,
                    "attempt": status.attempt, "dueAtUnixMs": status.due_at_unix_ms,
                    "reason": format!("{reason:#}"),
                }));
            }
        }
    }
    Ok(scheduled)
}

/// The due times that a handoff carries over.
pub(super) struct Carried(Vec<(String, u64)>);

/// Take out all due times for the moment in which the store changes hands. The
/// guard then lets this handoff through, and still stops that of an executable
/// that knows nothing about these jobs.
pub(super) fn detach(db: &Connection) -> Result<Carried> {
    if !exists(db)? {
        return Ok(Carried(vec![]));
    }
    let due = db
        .prepare("SELECT id, due_ms FROM runtime_jobs WHERE due_ms IS NOT NULL")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    db.execute("UPDATE runtime_jobs SET due_ms=NULL", [])?;
    Ok(Carried(due))
}

impl Carried {
    /// Put them back for the revision that is selected now, in the same
    /// transaction and after its handoff was recorded.
    pub(super) fn attach(self, db: &Connection, identity: &Identity) -> Result<usize> {
        let handoffs = admission::handoff_count(db)?;
        for (id, due) in &self.0 {
            db.execute(
                "UPDATE runtime_jobs SET revision=?2, handoffs=?3, due_ms=?4 WHERE id=?1",
                params![id, identity.revision_id, handoffs, due],
            )?;
            let entry = load(db, &identity.app_id, id)?.context("missing carried job")?;
            ensure!(
                entry.status.due_at_unix_ms == Some(*due),
                "job lost its due time"
            );
        }
        Ok(self.0.len())
    }
}

/// An interrupted writer still holds its group. Select it on its own, because
/// only a claim may settle it: that passes the group on instead of freeing it.
pub(super) fn due(db: &Connection, now: u64, holds_group: bool) -> Result<Option<String>> {
    if !exists(db)? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            "SELECT j.id FROM runtime_jobs j WHERE j.due_ms<=?1 AND j.poll_ms<=?1
                 AND ?2=EXISTS(SELECT 1 FROM writers w WHERE w.name=j.last_name AND w.held=1)
             ORDER BY j.due_ms, j.rowid LIMIT 1",
            params![now, holds_group],
            |row| row.get(0),
        )
        .optional()?)
}

/// Settle what is left of the last attempt and queue the next one.
pub(super) fn admit(
    tx: &Connection,
    identity: &Identity,
    host: &dyn Host,
    id: &str,
    Entry { job, status, last }: Entry,
    epoch: i64,
    now: u64,
) -> Result<Run> {
    let (occurrence, attempt) = if let Some(mut run) = last {
        ensure!(epoch >= run.epoch, "authority behind history");
        // A compatible recurring read can follow a handoff. Its last run
        // retains the revision that performed it.
        let mut expected = job.prepare(host, run.name())?;
        expected.revision_id.clone_from(&run.request.revision_id);
        ensure!(run.request == expected, "job target changed");
        let (_, retry) = job
            .next(&run, status.attempt)
            .context("job is not repeatable")?;
        if matches!(run.phase, Phase::Uncertain) {
            ensure!(retry, "unknown outcomes require explicit retry permission");
            run.epoch = epoch;
            run.retire_repeatable_job(tx, now)?;
        }
        if retry {
            (status.occurrence, status.attempt + 1)
        } else {
            (status.occurrence + 1, 1)
        }
    } else {
        (1, 1)
    };
    let name = name(id, occurrence, attempt);
    let request = job.prepare(host, &name)?;
    let mut run = create(tx, &name, request, identity)?;
    run.epoch = epoch;
    publish(tx, &mut run, now)?;
    tx.execute(
        "UPDATE runtime_jobs SET last_name=?1, occurrence=?2, attempt=?3, due_ms=NULL, poll_ms=0 WHERE id=?4",
        params![name, occurrence, attempt, id],
    )?;
    Ok(run)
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
        if due(&self.0, now, false)?.is_none() {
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
        let Some(id) = due(&tx, now, false)? else {
            return Ok(());
        };
        let entry = load(&tx, &self.1.app_id, &id)?.context("missing due job")?;
        if let Some(run) = &entry.last
            && matches!(run.phase, Phase::Uncertain)
        {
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
        }
        admit(&tx, &self.1, host, &id, entry, epoch, now)?;
        tx.commit()?;
        Ok(())
    }
}
