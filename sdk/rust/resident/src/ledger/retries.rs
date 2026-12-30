//! Repeat an attempt whose outcome is unknown, only with express permission.
//!
//! The old attempt keeps its writer group until one transaction both settles
//! it and starts the next one, so the group is never free in between. Neither
//! a result nor a failure of the old attempt is ever inferred.
use super::{
    Event, Ledger, MAX_DELAY_MS, Phase, Request, Run, Session, Step, admission, append, jobs,
    load_for_app, nonce, publish, started,
};
use crate::{Host, Start};
use anyhow::{Context, Result, ensure};
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior::Immediate, params,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

/// How often one step may be attempted, and how long to wait after an attempt
/// that ended without a known outcome. It says nothing about known failures.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryPolicy {
    attempts: u32,
    backoff_ms: u64,
}

impl RetryPolicy {
    pub(crate) fn new(attempts: u32, backoff_ms: u64) -> Self {
        Self {
            attempts,
            backoff_ms,
        }
    }

    pub(crate) fn check(&self) -> Result<()> {
        ensure!(
            (2..=32).contains(&self.attempts) && (1..=MAX_DELAY_MS).contains(&self.backoff_ms),
            "expected 2 to 32 attempts and a backoffMs from 1 to {MAX_DELAY_MS}"
        );
        Ok(())
    }
}

// An executable from before this feature refuses unknown fields in a request,
// and scans every retained one before a rollback. So keep the policies beside
// it, and let that executable prune the run without knowing this table.
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS step_retries (
        name TEXT PRIMARY KEY REFERENCES runs(name) ON DELETE CASCADE,
        policies TEXT NOT NULL, due_ms INTEGER, poll_ms INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS step_retries_due ON step_retries(due_ms)
        WHERE due_ms IS NOT NULL;";

fn exists(db: &Connection) -> Result<bool> {
    Ok(db.table_exists(Some("main"), "step_retries")?)
}

fn policies(request: &Request) -> BTreeMap<&str, RetryPolicy> {
    let steps = request.steps.iter().filter_map(|step| match step {
        Step::Activity {
            id,
            retry: Some(retry),
            ..
        } => Some((id.as_str(), *retry)),
        _ => None,
    });
    steps.collect()
}

/// Retain the policies of a new run in the transaction that admits it.
pub(super) fn save(db: &Connection, name: &str, request: &Request) -> Result<()> {
    let policies = policies(request);
    if policies.is_empty() {
        return Ok(());
    }
    db.execute_batch(SCHEMA)?;
    db.execute(
        "INSERT INTO step_retries(name, policies) VALUES (?1, ?2)",
        params![name, serde_json::to_string(&policies)?],
    )?;
    Ok(())
}

/// Complete a request that was read from the store. A lost policy never
/// permits anything, and contradicts any attempt that it had permitted.
pub(super) fn load(db: &Connection, name: &str, request: &mut Request) -> Result<()> {
    if request.workflow_id.is_none() || !exists(db)? {
        return Ok(());
    }
    let retained: Option<String> = db
        .query_row(
            "SELECT policies FROM step_retries WHERE name=?1",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    let Some(retained) = retained else {
        return Ok(());
    };
    let mut retained: BTreeMap<String, RetryPolicy> = serde_json::from_str(&retained)?;
    for step in &mut request.steps {
        if let Step::Activity { id, retry, .. } = step {
            *retry = retained.remove(id);
        }
    }
    ensure!(retained.is_empty(), "retry policy for an unknown step");
    Ok(())
}

impl Run {
    /// When the policy of this step allows another attempt, if the outcome of
    /// the last one is unknown and it was not the last one allowed.
    pub(super) fn repeats_at(&self) -> Option<u64> {
        let Some(Step::Activity {
            retry: Some(retry), ..
        }) = self.step()
        else {
            return None;
        };
        let allowed = matches!(self.phase, Phase::Uncertain) && self.generation < retry.attempts;
        self.last_observed_ms
            .filter(|_| allowed && self.effects.is_empty())?
            .checked_add(retry.backoff_ms)
    }

    /// The same, unless somebody has cancelled this run since. Then only an
    /// operator can settle the attempt.
    pub(super) fn retry_at(&self) -> Option<u64> {
        self.repeats_at().filter(|_| self.cancellation.is_none())
    }

    pub(super) fn publish_retry(&self, db: &Connection) -> Result<()> {
        if policies(&self.request).is_empty() {
            return Ok(());
        }
        let changed = db.execute(
            "UPDATE step_retries SET due_ms=?2, poll_ms=0 WHERE name=?1",
            params![self.name, self.retry_at()],
        )?;
        ensure!(changed == 1, "the retry policy of this run is missing");
        Ok(())
    }

    pub(super) fn verify_retry(&self, db: &Connection) -> Result<()> {
        if policies(&self.request).is_empty() {
            return Ok(());
        }
        let due: Option<u64> = db.query_row(
            "SELECT due_ms FROM step_retries WHERE name=?1",
            [&self.name],
            |row| row.get(0),
        )?;
        ensure!(
            due == self.retry_at(),
            "retry deadline disagrees with retained events"
        );
        Ok(())
    }
}

/// An interrupted attempt whose permission to repeat is due.
enum Interrupted {
    Step(String),
    Job(String),
}

fn due(db: &Connection, now: u64, source: &crate::power::Source) -> Result<Option<Interrupted>> {
    if exists(db)? {
        let mut select = db.prepare(
            "SELECT name FROM step_retries WHERE due_ms<=?1 AND poll_ms<=?1
                 ORDER BY due_ms, rowid",
        )?;
        let name = super::triggers::wake::first(db, source, select.query([now])?)?;
        if let Some(name) = name {
            return Ok(Some(Interrupted::Step(name)));
        }
    }
    // Pausing holds back jobs, but not the steps of a run that has started.
    if admission::is_paused(db)? {
        return Ok(None);
    }
    Ok(jobs::due(db, now, true)?.map(Interrupted::Job))
}

/// Whether nothing of this attempt can still be running. Without proof, look
/// again later instead of letting two writers overlap.
fn is_over(host: &dyn Host, root: &Path, run: &Run) -> Result<bool> {
    let fence = run.attempt_fence.as_deref();
    host.stopped(root, fence.context("missing attempt fence")?)
}

fn commit(tx: Transaction<'_>, mut run: Run, now: u64) -> Result<Repeat> {
    let frame = run.start_frame()?;
    publish(&tx, &mut run, now)?;
    tx.commit()?;
    Ok(Repeat::Claimed(Box::new(Session { run }), frame))
}

pub(crate) enum Repeat {
    Nothing,
    /// One can start as soon as there is a launch for it.
    Ready,
    Claimed(Box<Session>, Value),
}

impl Ledger {
    /// Claim the next attempt of a step or a writer job whose last one was
    /// interrupted. Without `claim` only find out if there is one, so that a
    /// worker launches nothing for an attempt that must still wait.
    pub(crate) fn repeat(
        &mut self,
        host: &dyn Host,
        root: &Path,
        epoch: i64,
        clock: impl Fn() -> Result<u64>,
        claim: bool,
    ) -> Result<Repeat> {
        let now = clock()?;
        if due(&self.0, now, &self.3)?.is_none() {
            return Ok(Repeat::Nothing);
        }
        // Repeat the selection under the write lock. A drain, a takeover, a
        // cancellation or a pause that was committed first wins.
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let authority = admission::read_authority(&tx)?;
        ensure!(
            authority.epoch == epoch && authority.revision == self.1.revision_id,
            "worker lost coordinator authority"
        );
        if authority.mode != "RUNNING" {
            return Ok(Repeat::Nothing);
        }
        let Some(interrupted) = due(&tx, now, &self.3)? else {
            return Ok(Repeat::Nothing);
        };
        let later = |table: &str, key: &str, id: &str| -> Result<()> {
            let sql = format!("UPDATE {table} SET poll_ms=?1 WHERE {key}=?2");
            tx.execute(&sql, params![now + 1000, id])?;
            Ok(())
        };
        match interrupted {
            Interrupted::Step(name) => {
                let mut run =
                    load_for_app(&tx, &name, &self.1.app_id)?.context("missing interrupted run")?;
                ensure!(epoch >= run.epoch, "authority behind history");
                // This executable's declaration permits it, not the store.
                let workflow = run.request.workflow_id.clone();
                let start = Start::Workflow(
                    workflow.context("expected a workflow")?,
                    run.request.input.clone(),
                );
                ensure!(
                    run.request.revision_id == self.1.revision_id
                        && run.request.steps == host.prepare(&name, start)?.steps,
                    "{name}: its retry policy is not the declared one"
                );
                if !is_over(host, root, &run)? {
                    later("step_retries", "name", &name)?;
                    tx.commit()?;
                    return Ok(Repeat::Nothing);
                }
                if !claim {
                    return Ok(Repeat::Ready);
                }
                run.epoch = epoch;
                let event = Event::Retried {
                    nonce: nonce(&tx)?,
                    uncertainty_event_id: run.uncertainty_id().context("missing attempt")?,
                };
                // The eligibility check can predate a sleep, the locked wake
                // query and replay. Start the new attempt's budget only now.
                let claimed_at = clock()?;
                if claimed_at < now {
                    // Recheck backoff next turn if the wall clock went back.
                    return Ok(Repeat::Nothing);
                }
                append(&tx, &mut run, event, claimed_at)?;
                commit(tx, run, claimed_at)
            }
            Interrupted::Job(id) => {
                let entry = jobs::load(&tx, &self.1.app_id, &id)?.context("missing due job")?;
                if !is_over(host, root, entry.last.as_ref().context("missing job run")?)? {
                    later("runtime_jobs", "id", &id)?;
                    tx.commit()?;
                    return Ok(Repeat::Nothing);
                }
                if !claim {
                    return Ok(Repeat::Ready);
                }
                let mut run = jobs::admit(&tx, &self.1, host, &id, entry, epoch, now)?;
                let event = started(&tx)?;
                append(&tx, &mut run, event, now)?;
                commit(tx, run, now)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Identity, Runner, Triggers,
        ledger::{Delivered, Resolution, Work, identify, logs},
        native::{ids, manifest::Manifest},
        now_ms,
        triggers::Service,
    };
    use serde_json::json;
    use std::cell::Cell;

    /// 2026-05-01T12:30Z
    const START: u64 = 1_777_638_600_000;
    const HOUR: u64 = 60 * 60_000;

    struct App {
        manifest: Manifest,
        /// Whether the lock of an interrupted attempt is free.
        stopped: Cell<bool>,
    }

    impl App {
        fn new() -> Result<Self> {
            Self::with(
                json!({"attempts": 3, "backoffMs": 100}),
                json!({"attempts": 2, "backoffMs": 100}),
            )
        }

        fn with(write: Value, verify: Value) -> Result<Self> {
            let mut steps = json!([
                {"id": "write", "kind": "activity", "activity": "write", "timeoutMs": 1000,
                 "input": {"kind": "workflow-input"}},
                {"id": "verify", "kind": "activity", "activity": "verify",
                 "input": {"kind": "step-output", "step": "write"}},
            ]);
            for (step, policy) in [(0, write), (1, verify)] {
                if !policy.is_null() {
                    steps[step]["retryInterrupted"] = policy;
                }
            }
            let manifest = json!({
                "kind": "wharfie.native-app", "schemaVersion": 1, "app": {"id": "effects"},
                "activities": {
                    "write": {"uncertainty": {"writerGroup": "catalog", "repeatable": true}},
                    "verify": {"uncertainty": "read-only", "direct": false},
                    "strict": {"uncertainty": {"writerGroup": "catalog"}},
                },
                "workflows": {
                    "publish": {"steps": steps},
                    "once": {"steps": [{"id": "write", "kind": "activity", "activity": "strict",
                                        "input": {"kind": "workflow-input"}}]},
                },
                "schedules": {"hourly": {
                    "cron": "0 * * * *", "workflow": "publish", "input": "scheduled",
                    "missed": "latest", "overlap": "coalesce",
                }},
            });
            let app = Self {
                manifest: Manifest::parse(
                    &manifest.to_string(),
                    ["write", "verify", "strict"].into_iter(),
                )?,
                stopped: Cell::new(true),
            };
            identify(app.identity());
            Ok(app)
        }

        fn request(&self, name: &str, workflow: &str) -> Result<Request> {
            self.prepare(name, Start::Workflow(workflow.into(), json!("private")))
        }
    }

    impl Host for App {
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
            self.manifest.start_workflow("revision", name, &id, input)
        }

        fn stopped(&self, _: &Path, _: &str) -> Result<bool> {
            Ok(self.stopped.get())
        }

        fn triggers(&self) -> Result<Triggers> {
            self.manifest.triggers("revision")
        }

        fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
            unreachable!()
        }

        fn evidence(&self, _: &Path) -> Result<Value> {
            unreachable!()
        }
    }

    type Claim = (Box<Session>, Value);

    impl Ledger {
        fn first(&mut self, epoch: i64) -> Result<Claim> {
            match self.next_work(epoch, true)? {
                Work::Attempt(session, frame) => Ok((session, frame)),
                _ => anyhow::bail!("nothing to claim"),
            }
        }

        fn again(&mut self, app: &App, epoch: i64, now: u64) -> Result<Option<Claim>> {
            match self.repeat(app, Path::new(""), epoch, || Ok(now), true)? {
                Repeat::Claimed(session, frame) => Ok(Some((session, frame))),
                _ => Ok(None),
            }
        }

        fn summary(&self, name: &str) -> Result<Value> {
            let run = load_for_app(&self.0, name, "effects")?;
            Ok(run.context("unknown run")?.summary())
        }
    }

    fn completed(result: Value) -> Event {
        let log = json!({"level": "info", "message": "Done", "fields": {}});
        Event::Completed {
            result,
            logs: vec![serde_json::from_value(log).unwrap()],
        }
    }

    fn evidence(frame: &Value) -> Resolution {
        let done = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "completed",
            "attemptId": frame["attemptId"], "sequence": 1, "result": "late",
        });
        Resolution::Evidence(json!({
            "status": "completed", "start": frame, "terminal": done, "frames": [frame, done],
        }))
    }

    #[test]
    fn a_writer_keeps_its_group_through_every_attempt_and_after_the_last() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        db.enqueue("first", app.request("first", "publish")?)?;
        db.enqueue("other", app.request("other", "once")?)?;
        let epoch = db.acquire_worker(None)?;
        let (mut session, original) = db.first(epoch)?;
        let mut now = now_ms()?;
        db.abandon(&mut session, now)?;
        let waiting = db.summary("first")?;
        assert_eq!(waiting["status"], "UNCERTAIN");
        assert_eq!(waiting["holdsWriterGroup"], true);
        assert_eq!(waiting["retryAtUnixMs"], now + 100);
        assert_eq!(waiting["attemptId"], original["attemptId"]);
        assert!(waiting.get("interruptedAttempts").is_none());

        // Neither the end of the backoff nor a missing process alone is enough.
        assert!(db.again(&app, epoch, now + 99)?.is_none());
        app.stopped.set(false);
        assert!(db.again(&app, epoch, now + 100)?.is_none());
        app.stopped.set(true);
        assert!(db.again(&app, epoch, now + 1099)?.is_none(), "looked again");
        assert_eq!(db.summary("first")?, waiting);
        now += 1100;
        assert!(matches!(
            db.repeat(&app, root.path(), epoch, || Ok(now), false)?,
            Repeat::Ready
        ));
        assert_eq!(db.summary("first")?, waiting, "a look must change nothing");

        for replaced in 1..3 {
            assert!(!db.has_ready_work(epoch)?, "the group was free");
            let (mut session, frame) = db.again(&app, epoch, now)?.context("no retry")?;
            for field in ["runId", "invocationId", "activityId", "input"] {
                assert_eq!(frame[field], original[field], "{field}");
            }
            assert_ne!(frame["attemptId"], original["attemptId"]);
            assert_ne!(frame["fencingToken"], original["fencingToken"]);
            assert_eq!(frame["deadlineUnixMs"], now + 1000);
            let running = db.summary("first")?;
            assert_eq!(running["status"], "STARTED");
            assert_eq!(running["attemptId"], frame["attemptId"]);
            assert_eq!(running["interruptedAttempts"], replaced);
            assert!(running.get("retryAtUnixMs").is_none());
            assert_eq!(running["holdsWriterGroup"], true);
            db.abandon(&mut session, now + 10)?;
            now += 110;
        }

        // The budget is used up. Not even a new worker finds another attempt.
        for _ in 0..2 {
            assert!(db.again(&app, epoch, u64::MAX >> 1)?.is_none());
            assert!(!db.has_ready_work(epoch)?);
            let exhausted = db.summary("first")?;
            assert_eq!(exhausted["status"], "UNCERTAIN");
            assert_eq!(exhausted["interruptedAttempts"], 2);
            assert_eq!(exhausted["holdsWriterGroup"], true);
            assert!(exhausted.get("retryAtUnixMs").is_none());
        }
        assert_eq!(db.summary("other")?["eventCount"], 0);

        // Only evidence of the attempt that is still unknown settles it.
        db.request_stop(epoch)?;
        db.release_worker(epoch)?;
        assert!(db.reconcile("first", "old", evidence(&original)).is_err());
        let last = load_for_app(&db.0, "first", "effects")?.unwrap();
        let settled = db.reconcile("first", "last", evidence(&last.start_frame()?))?;
        assert_eq!(settled["run"]["status"], "READY");
        assert_eq!(settled["run"]["step"], "verify");
        assert_eq!(settled["run"]["interruptedAttempts"], 2);
        Ok(())
    }

    #[test]
    fn each_step_has_its_own_attempts_and_a_known_failure_is_final() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        db.enqueue("run", app.request("run", "publish")?)?;
        let epoch = db.acquire_worker(None)?;
        let (mut session, first) = db.first(epoch)?;
        let now = now_ms()?;
        db.abandon(&mut session, now)?;
        let (mut session, second) = db.again(&app, epoch, now + 100)?.context("no retry")?;
        db.commit(&mut session, completed(json!("written")), now + 200)?;
        assert!(db.again(&app, epoch, now + 9999)?.is_none());

        // The reader starts from its first attempt and has one more.
        let (mut session, verify) = db.first(epoch)?;
        assert_eq!(verify["input"], "written");
        assert_eq!(verify["attemptId"], session.run.attempt(1).unwrap());
        db.abandon(&mut session, now + 300)?;
        let (mut session, _) = db.again(&app, epoch, now + 400)?.context("no retry")?;
        let failed = Event::Failed {
            error: json!({"code": "mismatch"}),
            logs: vec![],
        };
        db.commit(&mut session, failed, now + 500)?;
        assert!(db.again(&app, epoch, now + 9999)?.is_none());
        let summary = db.summary("run")?;
        assert_eq!(summary["status"], "FAILED");
        assert_eq!(summary["interruptedAttempts"], 2);
        assert_eq!(summary["completedActivities"], 1);

        // Every attempt stays in the history. Only a verified one has logs.
        let page = |attempt: Option<&Value>| {
            let mut args = vec!["--name", "run", "--confirm-sensitive-output"];
            if let Some(attempt) = attempt {
                args.extend(["--attempt-id", attempt["attemptId"].as_str().unwrap()]);
            }
            let args: Vec<String> = args.into_iter().map(str::to_owned).collect();
            logs::read(root.path(), &app.identity(), &args)
        };
        assert_eq!(page(Some(&first))?["items"], json!([]));
        let logs = page(Some(&second))?;
        assert_eq!(logs["items"][0]["attemptId"], second["attemptId"]);
        assert_eq!(page(None)?["items"], logs["items"]);
        assert!(page(Some(&json!({"attemptId": "wla_other"}))).is_err());
        Ok(())
    }

    #[test]
    fn a_takeover_fences_the_replaced_attempt_and_its_worker() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut old = Ledger::open(root.path(), true)?;
        old.enqueue("run", app.request("run", "publish")?)?;
        let first = old.acquire_worker(None)?;
        let (mut stale, _) = old.first(first)?;
        let mut db = Ledger::open(root.path(), false)?;
        let epoch = db.acquire_worker(Some(first))?;
        let due = db.summary("run")?["retryAtUnixMs"].as_u64().unwrap();
        assert!(old.again(&app, first, due).is_err());
        let done = || completed(json!("stale"));
        assert!(old.commit(&mut stale, done(), due).is_err());
        let (mut session, _) = db.again(&app, epoch, due)?.context("no retry")?;
        assert_eq!(session.run.epoch, epoch);
        assert!(old.commit(&mut stale, done(), due).is_err());
        db.commit(&mut session, completed(json!("current")), due + 1)?;
        let run = load_for_app(&db.0, "run", "effects")?.unwrap();
        assert_eq!(run.outputs["write"], "current");
        Ok(())
    }

    #[test]
    fn cancellation_and_drain_win_but_a_pause_lets_a_started_run_finish() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.enqueue("cancelled", app.request("cancelled", "publish")?)?;
        let (mut session, _) = db.first(epoch)?;
        let now = now_ms()?;
        db.abandon(&mut session, now)?;
        let receipt = db.cancel("cancelled", "stop")?;
        assert_eq!(receipt["outcome"], "outcome-uncertain");
        assert!(receipt["run"].get("retryAtUnixMs").is_none());
        assert!(db.again(&app, epoch, now + 9999)?.is_none());
        // Nobody knows what the writer did, so the cancellation settles nothing.
        assert_eq!(db.summary("cancelled")?["status"], "UNCERTAIN");
        assert_eq!(db.summary("cancelled")?["holdsWriterGroup"], true);

        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.enqueue("run", app.request("run", "publish")?)?;
        let (mut session, _) = db.first(epoch)?;
        db.abandon(&mut session, now)?;
        db.pause_admission(0)?;
        let (mut session, _) = db.again(&app, epoch, now + 100)?.context("no retry")?;
        // A cancellation that comes later must not invalidate the history.
        db.cancel("run", "stop")?;
        assert_eq!(db.summary("run")?["interruptedAttempts"], 1);
        db.abandon(&mut session, now + 200)?;
        assert!(db.again(&app, epoch, now + 9999)?.is_none());

        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.enqueue("run", app.request("run", "publish")?)?;
        let (mut session, _) = db.first(epoch)?;
        db.abandon(&mut session, now)?;
        db.request_stop(epoch)?;
        assert!(db.again(&app, epoch, now + 9999)?.is_none());
        db.release_worker(epoch)?;
        assert_eq!(db.summary("run")?["retryAtUnixMs"], now + 100);
        Ok(())
    }

    #[test]
    fn the_store_alone_cannot_permit_a_retry() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        for name in ["once", "publish"] {
            db.enqueue(name, app.request(name, name)?)?;
        }
        let (mut session, _) = db.first(epoch)?;
        assert_eq!(session.run.name(), "once");
        let now = now_ms()?;
        db.abandon(&mut session, now)?;
        // A writer without permission stays as it is, whatever time passes.
        assert!(db.summary("once")?.get("retryAtUnixMs").is_none());
        assert!(db.again(&app, epoch, u64::MAX >> 1)?.is_none());
        db.0.execute(
            "INSERT INTO step_retries VALUES ('once', ?1, ?2, 0)",
            params![r#"{"write":{"attempts":32,"backoffMs":1}}"#, now + 1],
        )?;
        let error = db.again(&app, epoch, now + 1).err().unwrap();
        assert!(error.to_string().contains("not the declared one"));
        assert_eq!(db.summary("once")?["status"], "UNCERTAIN");
        db.0.execute("DELETE FROM step_retries WHERE name='once'", [])?;

        // A larger budget than the declared one is no permission either.
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.enqueue("run", app.request("run", "publish")?)?;
        let (mut session, _) = db.first(epoch)?;
        db.abandon(&mut session, now)?;
        let set = |db: &Ledger, policies: &str| {
            db.0.execute("UPDATE step_retries SET policies=?1", [policies])
        };
        let declared: String =
            db.0.query_row("SELECT policies FROM step_retries", [], |row| row.get(0))?;
        set(&db, &declared.replace(":3", ":32"))?;
        let error = db.again(&app, epoch, now + 100).err().unwrap();
        assert!(error.to_string().contains("not the declared one"));
        set(&db, &declared)?;
        db.0.execute("UPDATE step_retries SET due_ms=1", [])?;
        assert!(db.again(&app, epoch, now + 1).is_err(), "too early");
        db.0.execute("UPDATE step_retries SET due_ms=?1", [now + 100])?;
        db.again(&app, epoch, now + 100)?.context("no retry")?;
        // Without its policy, nothing explains the second attempt.
        db.0.execute("DELETE FROM step_retries", [])?;
        let error = db.summary("run").unwrap_err();
        assert!(error.to_string().contains("nothing permits"), "{error}");
        Ok(())
    }

    #[test]
    fn a_repeated_delivery_finds_its_run_and_older_builds_can_read_it() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        db.bind_schedules(epoch, &app.triggers()?.schedules, START)?;
        let name = ids::webhook_delivery("hook", "1");
        for _ in 0..2 {
            let request = app.request(&name, "publish")?;
            let delivered = db.deliver(epoch, "hook", &name, request, START)?;
            assert!(matches!(delivered, Delivered::Started(_)));
        }
        // The same start is a replay, also with another policy it is not.
        db.enqueue("run", app.request("run", "publish")?)?;
        db.enqueue("run", app.request("run", "publish")?)?;
        let policy = json!({"attempts": 4, "backoffMs": 100});
        let other = App::with(policy.clone(), policy)?;
        assert!(db.enqueue("run", other.request("run", "publish")?).is_err());

        // An older build refuses unknown fields, and prunes with only this.
        let plain = App::with(Value::Null, Value::Null)?.request("run", "publish")?;
        let retained: Value =
            db.0.query_row("SELECT request FROM runs WHERE name='run'", [], |row| {
                row.get(0)
            })
            .map(|text: String| serde_json::from_str(&text))??;
        let fields = |step: &Value| {
            step.as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>()
        };
        for (step, plain) in serde_json::to_value(&plain)?["steps"]
            .as_array()
            .unwrap()
            .iter()
            .zip(retained["steps"].as_array().unwrap())
        {
            assert_eq!(fields(step), fields(plain));
        }
        db.cancel("run", "stop")?;
        db.0.execute_batch(
            "BEGIN; DELETE FROM cancellations; DELETE FROM events WHERE name='run';
             DELETE FROM runs WHERE name='run'; COMMIT;",
        )?;
        let left: usize =
            db.0.query_row("SELECT count(*) FROM step_retries", [], |row| row.get(0))?;
        assert_eq!(left, 1);
        Ok(())
    }

    #[test]
    fn wake_gate_covers_interrupted_retries_and_successors() -> Result<()> {
        use crate::power::Wake;
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        let mut service = Service::open(&app, false)?;
        service.schedules[0].wait_for_full_wake = true;
        db.3.wake = || Wake::Full;
        service.bind(&mut db, epoch, START)?;
        let at = START + HOUR;
        service.observe(&mut db, epoch, at)?;
        let first = db.next_work_with_clock(epoch, true, || Ok(at))?;
        let Work::Attempt(mut attempt, original) = first else {
            anyhow::bail!("missing scheduled attempt");
        };
        db.abandon(&mut attempt, at)?;
        let now = at + 100;
        assert!(matches!(
            db.repeat(&app, root.path(), epoch, || Ok(now), false)?,
            Repeat::Ready
        ));
        db.3.wake = || Wake::Maintenance;
        assert!(db.again(&app, epoch, now)?.is_none());
        assert!(matches!(
            db.repeat(&app, root.path(), epoch, || Ok(now), false)?,
            Repeat::Nothing
        ));
        let waiting = db.summary(attempt.run.name())?;
        assert_eq!(waiting["status"], "UNCERTAIN");
        assert_eq!(waiting["deadlineUnixMs"], original["deadlineUnixMs"]);

        // A clock correction back inside the backoff cannot start a retry.
        db.3.wake = || Wake::Full;
        let time = Cell::new(now);
        let clock = || Ok(time.replace(now - 1));
        assert!(matches!(
            db.repeat(&app, root.path(), epoch, clock, true)?,
            Repeat::Nothing
        ));
        assert_eq!(db.summary(attempt.run.name())?, waiting);

        // Sleep longer than timeoutMs between the unlocked and locked
        // selections. Both see full wake, but only the latter sees the new time.
        thread_local! {
            static WAKE_CHECKS: Cell<u32> = const { Cell::new(0) };
        }
        db.3.wake = || {
            WAKE_CHECKS.set(WAKE_CHECKS.get() + 1);
            Wake::Full
        };
        let awake = now + HOUR;
        let clock = || Ok(if WAKE_CHECKS.get() >= 2 { awake } else { now });
        let claimed = db.repeat(&app, root.path(), epoch, clock, true)?;
        let Repeat::Claimed(mut retry, frame) = claimed else {
            anyhow::bail!("missing retry");
        };
        assert_eq!(frame["deadlineUnixMs"], awake + 1000);
        let running = db.summary(attempt.run.name())?;
        assert_eq!(running["deadlineUnixMs"], frame["deadlineUnixMs"]);
        assert_eq!(running["interruptedAttempts"], 1);
        assert_eq!(running["holdsWriterGroup"], true);
        db.3.wake = || Wake::Unknown;
        db.commit(&mut retry, completed(json!("written")), awake)?;
        assert!(!db.has_ready_work(epoch)?);
        assert!(matches!(
            db.next_work(epoch, true)?,
            Work::Idle { next_due: None }
        ));
        db.3.wake = || Wake::Full;
        let (_, frame) = db.first(epoch)?;
        assert_eq!(frame["input"], "written");
        Ok(())
    }

    #[test]
    fn a_coalesced_schedule_moves_on_after_a_retry_but_waits_once_exhausted() -> Result<()> {
        let app = App::new()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let epoch = db.acquire_worker(None)?;
        let mut service = Service::open(&app, false)?;
        service.bind(&mut db, epoch, START)?;
        let started = |db: &Ledger| -> Result<Vec<u64>> {
            let mut rows =
                db.0.prepare("SELECT scheduled_ms FROM schedule_occurrences ORDER BY 1")?;
            let rows = rows.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        };
        let one = START + HOUR / 2;
        service.observe(&mut db, epoch, one)?;
        let (mut session, _) = db.first(epoch)?;
        db.abandon(&mut session, one)?;
        // The next hour waits for the interrupted run instead of joining it.
        service.observe(&mut db, epoch, one + HOUR)?;
        assert_eq!(started(&db)?, [one]);

        let now = one + HOUR;
        let (mut session, frame) = db.again(&app, epoch, now)?.context("no retry")?;
        assert_eq!(frame["input"], "scheduled");
        db.commit(&mut session, completed(json!("written")), now)?;
        let (mut session, _) = db.first(epoch)?;
        db.commit(&mut session, completed(Value::Null), now)?;
        service.observe(&mut db, epoch, now)?;
        assert_eq!(started(&db)?, [one, one + HOUR]);

        // An unresolved run holds back every later hour, and hides nothing.
        let (mut session, _) = db.first(epoch)?;
        for _ in 0..2 {
            db.abandon(&mut session, now)?;
            session = db.again(&app, epoch, now + 100)?.context("no retry")?.0;
        }
        db.abandon(&mut session, now)?;
        assert!(db.again(&app, epoch, now + 9 * HOUR)?.is_none());
        service.observe(&mut db, epoch, now + 9 * HOUR)?;
        assert_eq!(started(&db)?, [one, one + HOUR]);
        assert_eq!(db.summary(session.run.name())?["status"], "UNCERTAIN");
        Ok(())
    }
}
