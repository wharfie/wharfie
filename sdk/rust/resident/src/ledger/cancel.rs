//! Durable cancellation of a whole run. A request is recorded first and only
//! then sent to an activity, so no process stops without a reason on record.
//! It decides nothing about an activity that has started: how that one ended
//! still needs a verified transcript.
use super::{Event, Ledger, Phase, Run, append, load_for_app, publish};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};

/// This table was added to v4. Opening an older v4 store adds it there too.
pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS cancellations (
        run_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE REFERENCES runs(name),
        request_id TEXT NOT NULL, observed_ms INTEGER NOT NULL
    ) STRICT;";

/// The first request to cancel a run. Any later one changes nothing.
#[derive(Clone)]
pub(super) struct Cancellation {
    request_id: String,
    observed_ms: u64,
}

impl Cancellation {
    pub(super) fn find(db: &Connection, run_id: &str) -> Result<Option<Self>> {
        let result = db
            .query_row(
                "SELECT request_id, observed_ms FROM cancellations WHERE run_id=?1",
                [run_id],
                |row| {
                    Ok(Self {
                        request_id: row.get(0)?,
                        observed_ms: row.get(1)?,
                    })
                },
            )
            .optional();
        // Read-only inspection of a v4 store may precede its first open by
        // a cancellation-aware worker. Do not migrate a store to inspect it.
        match result {
            Err(_) if !db.table_exists(Some("main"), "cancellations")? => Ok(None),
            other => Ok(other?),
        }
    }

    pub(super) fn summary(&self) -> Value {
        json!({"requestId": self.request_id, "requestedAt": self.observed_ms})
    }
}

impl Run {
    /// No activity is or may be running, so a cancellation takes effect now.
    pub(super) fn idle(&self) -> bool {
        matches!(
            self.phase,
            Phase::Ready | Phase::Waiting { .. } | Phase::SignalWaiting
        )
    }
}

/// End a run that would otherwise wait or start another step. Every change
/// that leaves a run idle comes through here in the same transaction.
pub(super) fn settle(db: &Connection, run: &mut Run, now: u64) -> Result<()> {
    if run.cancellation.is_some() && run.idle() {
        append(db, run, Event::Cancelled { logs: vec![] }, now)?;
    }
    Ok(())
}

impl Ledger {
    /// Ask a run to stop, whoever owns the store now and even if nobody does.
    /// Repeating a request reports the current state.
    pub fn cancel(&mut self, name: &str, request_id: &str) -> Result<Value> {
        ensure!(
            (1..=512).contains(&request_id.len()),
            "invalid cancellation request ID"
        );
        let tx = self.0.transaction_with_behavior(Immediate)?;
        super::check_store(&tx, &self.1, true)?;
        let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("unknown run")?;
        let changed = request(&tx, &mut run, &self.1.revision_id, request_id)?;
        if changed {
            tx.commit()?;
        }
        let outcome = match run.phase {
            Phase::Cancelled => "cancelled",
            Phase::Started => "cancellation-requested",
            Phase::Uncertain | Phase::Retired { .. } => "outcome-uncertain",
            _ => "terminal-authoritative",
        };
        Ok(json!({
            "requestId": request_id, "changed": changed, "outcome": outcome, "run": run.summary(),
        }))
    }
}

/// Also used under the job removal lock. A crossing terminal still wins.
pub(super) fn request(
    db: &Connection,
    run: &mut Run,
    revision: &str,
    request_id: &str,
) -> Result<bool> {
    ensure!(
        run.request.revision_id == revision,
        "run belongs to a different application revision"
    );
    let open = run.idle() || matches!(run.phase, Phase::Started | Phase::Uncertain);
    if !open || run.cancellation.is_some() {
        return Ok(false);
    }
    let now = crate::now_ms()?;
    db.execute(
        "INSERT INTO cancellations(run_id, name, request_id, observed_ms)
         VALUES (?1, ?2, ?3, ?4)",
        params![run.request.run_id, run.name, request_id, now],
    )?;
    run.cancellation = Cancellation::find(db, &run.request.run_id)?;
    if run.idle() {
        publish(db, run, now)?;
    } else if matches!(run.phase, Phase::Uncertain) {
        super::jobs::settled(db, run, now)?;
        run.publish_retry(db)?;
    }
    Ok(true)
}

/// Looks for a cancellation of one run on behalf of its activity. It needs no
/// authority over the store, so it also works for a resident that lost it.
pub struct Requests {
    path: PathBuf,
    run_id: String,
    db: Option<Connection>,
}

impl Requests {
    pub fn new(path: PathBuf, run_id: String) -> Self {
        let db = None;
        Self { path, run_id, db }
    }

    /// Never wait for another process. Whoever asks looks again soon, and an
    /// unreadable store must not delay a deadline.
    pub fn requested(&mut self) -> bool {
        let found = self.look();
        if found.is_err() {
            self.db = None;
        }
        found.unwrap_or(false)
    }

    fn look(&mut self) -> Result<bool> {
        if self.db.is_none() {
            self.db = Some(super::open_query_only(&self.path, Duration::ZERO)?);
        }
        let db = self.db.as_ref().context("not connected")?;
        Ok(Cancellation::find(db, &self.run_id)?.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::{Request, Resolution, Session, Step, Work, database_path, durability};
    use anyhow::bail;
    use std::path::Path;

    fn open(root: &Path) -> Result<Ledger> {
        // One process is one application, also for the other tests.
        super::super::identify(crate::Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        Ledger::open(root, true)
    }

    /// Two activities, of which the first may take a second.
    fn request(name: &str) -> Result<Request> {
        let step = |id: &str, input: Value| {
            json!({
                "kind": "activity", "id": id, "activity": "work", "input": input,
                "invocationId": format!("{name}-{id}"), "attemptId": format!("{name}-{id}-1"),
            })
        };
        let mut first = step("first", json!({"kind": "workflow-input"}));
        first["timeoutMs"] = json!(1000);
        Ok(serde_json::from_value(json!({
            "version": 4, "appId": "effects", "revisionId": "revision",
            "workflowId": "two", "planId": "plan", "runId": format!("run-{name}"), "input": 1,
            "steps": [first, step("second", json!({"kind": "step-output", "step": "first"}))],
        }))?)
    }

    fn completed() -> Event {
        Event::Completed {
            result: json!("done"),
            logs: vec![],
        }
    }

    fn claim(db: &mut Ledger, epoch: i64) -> Result<(Session, Value)> {
        match db.next_work(epoch, true)? {
            Work::Attempt(session, frame) => Ok((*session, frame)),
            _ => bail!("nothing to claim"),
        }
    }

    #[test]
    fn cancellation_poll_recovers_a_hot_journal_but_never_waits_for_a_writer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut ledger = open(root.path())?;
        ledger.enqueue("job", request("job")?)?;
        ledger.cancel("job", "stop")?;
        drop(ledger);
        let live = database_path(root.path())?;
        let path = live.with_file_name("interrupted.sqlite3");
        durability::hot_copy(&live, &path, "DELETE FROM cancellations")?;
        let mut requests = Requests::new(path.clone(), "run-job".into());
        assert!(requests.requested());
        durability::check_rollback_connection(requests.db.as_ref().unwrap(), Duration::ZERO, true)?;

        let holder = Connection::open(path)?;
        holder.execute_batch("BEGIN EXCLUSIVE")?;
        assert!(!requests.requested());
        assert!(requests.db.is_none());
        assert!(!requests.requested());
        holder.execute_batch("ROLLBACK")?;
        assert!(requests.requested());
        Ok(())
    }

    #[test]
    fn a_result_that_crosses_a_cancellation_counts_but_starts_nothing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = open(root.path())?;
        let mut operator = open(root.path())?;
        for name in ["early", "last"] {
            db.enqueue(name, request(name)?)?;
        }
        let epoch = db.acquire_worker(None)?;
        let mut requests = Requests::new(database_path(root.path())?, "run-early".into());
        assert!(!requests.requested());

        let (mut early, _) = claim(&mut db, epoch)?;
        let asked = operator.cancel("early", "stop")?;
        assert_eq!(asked["outcome"], "cancellation-requested");
        assert_eq!(asked["run"]["status"], "STARTED");
        assert!(requests.requested());
        db.commit(&mut early, completed(), 10)?;
        assert!(matches!(early.run.phase, Phase::Cancelled));
        let summary = Ledger::inspect(root.path(), "early")?.summary();
        assert_eq!(summary["completedActivities"], 1);
        assert_eq!(summary["cancellationRequest"]["requestId"], "stop");
        assert_eq!(db.worker_status()?["ready"], 1);

        // The result of the last step is the outcome of the whole run.
        let (mut last, _) = claim(&mut db, epoch)?;
        db.commit(&mut last, completed(), 10)?;
        let (mut last, _) = claim(&mut db, epoch)?;
        operator.cancel("last", "stop")?;
        db.commit(&mut last, completed(), 20)?;
        assert!(matches!(last.run.phase, Phase::Completed));
        let late = operator.cancel("last", "again")?;
        assert_eq!(late["outcome"], "terminal-authoritative");
        assert_eq!(late["changed"], false);
        Ok(())
    }

    #[test]
    fn only_a_recorded_request_or_a_passed_deadline_can_end_an_attempt() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = open(root.path())?;
        for name in ["one", "two"] {
            db.enqueue(name, request(name)?)?;
        }
        let epoch = db.acquire_worker(None)?;
        let expired = || Event::DeadlineExceeded {
            error: json!({"code": "deadline-exceeded"}),
            logs: vec![],
        };

        let (mut one, frame) = claim(&mut db, epoch)?;
        let deadline = frame["deadlineUnixMs"].as_u64().context("deadline")?;
        assert!(
            db.commit(&mut one, Event::Cancelled { logs: vec![] }, deadline)
                .is_err()
        );
        assert!(db.commit(&mut one, expired(), deadline - 1).is_err());
        db.commit(&mut one, expired(), deadline)?;
        let summary = Ledger::inspect(root.path(), "one")?.summary();
        assert_eq!(summary["status"], "FAILED");
        assert_eq!(summary["terminalType"], "deadline-exceeded");
        assert_eq!(summary["deadlineUnixMs"], deadline);

        // The second step has no deadline, not even that of the first.
        let (mut two, _) = claim(&mut db, epoch)?;
        db.commit(&mut two, completed(), 10)?;
        let (mut two, frame) = claim(&mut db, epoch)?;
        assert!(frame.get("deadlineUnixMs").is_none());
        assert!(db.commit(&mut two, expired(), u64::MAX >> 1).is_err());
        db.cancel("two", "stop")?;
        db.commit(&mut two, Event::Cancelled { logs: vec![] }, 20)?;
        assert_eq!(db.cancel("two", "stop")?["outcome"], "cancelled");
        Ok(())
    }

    #[test]
    fn a_takeover_keeps_the_request_and_fences_the_old_answer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut old = open(root.path())?;
        old.enqueue("lost", request("lost")?)?;
        let epoch = old.acquire_worker(None)?;
        let (mut session, frame) = claim(&mut old, epoch)?;
        old.cancel("lost", "stop")?;

        let mut new = open(root.path())?;
        let epoch = new.acquire_worker(Some(epoch))?;
        let answer = || Event::Cancelled { logs: vec![] };
        assert!(old.commit(&mut session, answer(), 10).is_err());
        let again = new.cancel("lost", "another")?;
        assert_eq!(again["outcome"], "outcome-uncertain");
        assert_eq!(again["changed"], false);
        assert_eq!(again["run"]["cancellationRequest"]["requestId"], "stop");

        // Evidence of a completed step is still accepted, without a successor.
        new.request_stop(epoch)?;
        new.release_worker(epoch)?;
        let done = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "completed",
            "attemptId": frame["attemptId"], "sequence": 1, "result": 1,
        });
        let evidence = json!({
            "status": "completed", "start": frame, "terminal": done, "frames": [frame, done],
        });
        let receipt = new.reconcile("lost", "report", Resolution::Evidence(evidence))?;
        assert_eq!(receipt["run"]["status"], "CANCELLED");
        assert_eq!(receipt["run"]["completedActivities"], 1);
        Ok(())
    }

    #[test]
    fn a_cancelled_run_never_disagrees_with_its_request() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = open(root.path())?;
        db.enqueue("gone", request("gone")?)?;
        db.0.execute_batch(
            "CREATE TRIGGER lose_event BEFORE INSERT ON events
             BEGIN SELECT RAISE(ABORT, 'lost event'); END;",
        )?;
        assert!(db.cancel("gone", "stop").is_err());
        db.0.execute_batch("DROP TRIGGER lose_event")?;
        let retained = Ledger::inspect(root.path(), "gone")?.summary();
        assert_eq!(retained["status"], "READY");
        assert!(retained.get("cancellationRequest").is_none());

        assert_eq!(db.cancel("gone", "stop")?["changed"], true);
        assert_eq!(db.cancel("gone", "stop")?["changed"], false);
        db.0.execute_batch("DELETE FROM cancellations")?;
        assert!(Ledger::inspect(root.path(), "gone").is_err());
        Ok(())
    }

    #[test]
    fn an_older_store_gains_the_table_and_a_plan_without_limits_stays_the_same() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = open(root.path())?;
        db.enqueue("old", request("old")?)?;
        db.0.execute_batch(
            "DROP TABLE cancellations; DROP TABLE writers; DROP INDEX uncertain_attempts;",
        )?;
        assert_eq!(
            Ledger::inspect_any_revision(root.path(), "old")?.status(),
            "READY"
        );
        assert_eq!(Ledger::inspect(root.path(), "old")?.status(), "READY");
        assert_eq!(Ledger::read_only(root.path())?.worker_status()?["ready"], 1);
        assert_eq!(
            Ledger::read_only(root.path())?.trigger_status()?["schedules"],
            json!([])
        );
        assert!(!db.0.table_exists(Some("main"), "cancellations")?);
        assert!(!db.0.table_exists(Some("main"), "writers")?);
        let mut db = open(root.path())?;
        assert!(db.0.table_exists(Some("main"), "writers")?);
        assert_eq!(db.cancel("old", "stop")?["run"]["status"], "CANCELLED");

        let untimed = &request("old")?.steps[1];
        assert!(matches!(
            untimed,
            Step::Activity {
                timeout_ms: None,
                ..
            }
        ));
        assert!(
            serde_json::to_value(untimed)?.get("timeoutMs").is_none(),
            "a retained request must not change"
        );
        Ok(())
    }
}
