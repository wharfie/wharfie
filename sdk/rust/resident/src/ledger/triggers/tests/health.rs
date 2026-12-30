//! What an operator learns about the outcomes of each schedule.
use super::*;
use crate::ledger::triggers::health::Limits;

fn failed(code: &str) -> Event {
    Event::Failed {
        error: json!({
            "code": code, "name": "Private", "message": "secret-message",
            "details": {"query": "secret-details"},
        }),
        logs: vec![],
    }
}

fn completed() -> Event {
    Event::Completed {
        result: json!("secret-result"),
        logs: vec![],
    }
}

fn failures(limit: usize) -> Limits {
    Limits {
        failures: Some(limit),
        ..Limits::default()
    }
}

fn success_age(limit: u64) -> Limits {
    Limits {
        success_age_ms: Some(limit),
        ..Limits::default()
    }
}

/// The code and the schedule of each issue.
fn issues(db: &mut Ledger, limits: &Limits, now: u64) -> Result<Vec<(String, String)>> {
    let (status, healthy) = db.check_triggers(limits, now)?;
    let check = &status["check"];
    assert_eq!(check["healthy"], healthy);
    let issues = check["issues"].as_array().context("issues")?;
    assert_eq!(issues.is_empty(), healthy);
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let issues = issues
        .iter()
        .map(|issue| (text(&issue["code"]), text(&issue["scheduleId"])));
    Ok(issues.collect())
}

fn issue(code: &str, id: &str) -> Vec<(String, String)> {
    vec![(code.into(), id.into())]
}

fn health(db: &mut Ledger, id: &str) -> Result<Value> {
    let status = db.trigger_status()?;
    let mut schedules = status["schedules"].as_array().context("schedules")?.iter();
    let schedule = schedules.find(|schedule| schedule["scheduleId"] == id);
    Ok(schedule.context("no such schedule")?["health"].clone())
}

impl Worker<'_> {
    /// Let one minute come and end the only run that it starts.
    fn run(&mut self, now: u64, event: Event) -> Result<()> {
        self.at(now)?;
        self.end(now, event)
    }

    fn end(&mut self, now: u64, event: Event) -> Result<()> {
        let mut session = self.claim()?;
        self.db.commit(&mut session, event, now)
    }
}

#[test]
fn a_failing_schedule_stands_out_until_its_next_success() -> Result<()> {
    let app = application(json!({
        "failing": schedule("0 * * * *", "work", "allow"),
        "steady": schedule("0 * * * *", "work", "allow"),
    }))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    let hour = |worker: &mut Worker, now, recovered: bool| -> Result<()> {
        worker.at(now)?;
        for _ in 0..2 {
            let mut session = worker.claim()?;
            let failing = session.run.name() == ids::occurrence("effects", "failing", now);
            let event = if failing && !recovered {
                failed("db-password-expired")
            } else {
                completed()
            };
            worker.db.commit(&mut session, event, now + 5)?;
        }
        Ok(())
    };
    hour(&mut worker, ONE, false)?;
    hour(&mut worker, ONE + HOUR, false)?;
    assert_eq!(issues(&mut worker.db, &failures(3), ONE + HOUR)?, []);
    drop(worker);
    let mut worker = Worker::start(root.path(), &app, ONE + HOUR + MINUTE)?;
    hour(&mut worker, ONE + 2 * HOUR, false)?;

    let now = ONE + 2 * HOUR + 5;
    let tripped = issue("consecutive-failures", "failing");
    assert_eq!(issues(&mut worker.db, &failures(3), now)?, tripped);
    let steady = Limits {
        schedule: Some("steady".into()),
        ..failures(1)
    };
    let (status, healthy) = worker.db.check_triggers(&steady, now)?;
    assert!(healthy);
    assert_eq!(status["schedules"].as_array().map(Vec::len), Some(1));
    let unknown = Limits {
        schedule: Some("other".into()),
        ..Limits::default()
    };
    assert!(worker.db.check_triggers(&unknown, now).is_err());
    // It never succeeded, which counts from its first run.
    assert_eq!(issues(&mut worker.db, &success_age(3 * HOUR), now)?, []);
    let overdue = issue("no-recent-success", "failing");
    assert_eq!(
        issues(&mut worker.db, &success_age(2 * HOUR), now)?,
        overdue
    );

    let name = ids::occurrence("effects", "failing", ONE + 2 * HOUR);
    assert_eq!(
        health(&mut worker.db, "failing")?,
        json!({
            "state": "failed", "paused": false, "lastDue": ONE + 2 * HOUR,
            "lastTerminal": {
                "name": name, "status": "FAILED", "scheduledAt": ONE + 2 * HOUR,
                "finishedAt": now, "errorCategory": "activity-failed",
            },
            "lastSuccess": null, "consecutiveFailures": 3, "running": 0,
            "recent": {
                "runs": 3, "succeeded": 0, "failed": 3, "cancelled": 0, "uncertain": 0,
                "retiredUnknown": 0, "running": 0, "skippedSlots": 0,
            },
            "coverage": {
                "status": "complete", "reasons": [], "oldestRetained": ONE,
                "lastSuccessKnown": true,
            },
        })
    );
    let (status, _) = worker.db.check_triggers(&failures(1), now)?;
    for private in ["secret", "Private", "db-password-expired"] {
        assert!(!status.to_string().contains(private), "{status}");
    }
    assert_eq!(worker.db.worker_status()?["status"], "RUNNING");

    hour(&mut worker, ONE + 3 * HOUR, true)?;
    let now = ONE + 3 * HOUR + 5;
    assert_eq!(issues(&mut worker.db, &failures(1), now)?, []);
    assert_eq!(issues(&mut worker.db, &success_age(HOUR), now)?, []);
    let recovered = health(&mut worker.db, "failing")?;
    assert_eq!(recovered["lastSuccess"], now);
    assert_eq!(recovered["consecutiveFailures"], 0);
    assert_eq!(recovered["recent"]["failed"], 3);
    Ok(())
}

#[test]
fn only_known_failures_count_and_only_a_success_ends_them() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "work", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    let none = health(&mut worker.db, "work")?;
    assert_eq!(none["state"], "no-history");
    assert_eq!(none["coverage"]["status"], "none");
    assert_eq!(none["lastDue"], Value::Null);
    // That isn't a failure, however long it lasts.
    let late = START + 1000 * HOUR;
    assert_eq!(issues(&mut worker.db, &success_age(HOUR), late)?, []);
    assert_eq!(issues(&mut worker.db, &failures(1), late)?, []);

    worker.run(ONE, failed("invalid-input"))?;
    let first = health(&mut worker.db, "work")?;
    assert_eq!(first["lastTerminal"]["errorCategory"], "invalid-input");
    worker.at(ONE + HOUR)?;
    let running = health(&mut worker.db, "work")?;
    assert_eq!(
        (&running["state"], &running["running"]),
        (&json!("running"), &json!(1))
    );
    // The last result is still that of the slot before.
    assert_eq!(running["lastTerminal"], first["lastTerminal"]);
    let name = ids::occurrence("effects", "work", ONE + HOUR);
    worker.db.cancel(&name, "stop")?;
    let cancelled = health(&mut worker.db, "work")?;
    assert_eq!(cancelled["state"], "cancelled");
    assert_eq!(cancelled["lastTerminal"]["status"], "CANCELLED");
    assert_eq!(cancelled["consecutiveFailures"], 1);

    worker.at(ONE + 2 * HOUR)?;
    let mut session = worker.claim()?;
    worker.db.abandon(&mut session, ONE + 2 * HOUR)?;
    let uncertain = health(&mut worker.db, "work")?;
    assert_eq!(uncertain["state"], "uncertain");
    // Nobody knows its result, so it isn't the last one.
    assert_eq!(uncertain["lastTerminal"]["status"], "CANCELLED");
    assert_eq!(
        (&uncertain["running"], &uncertain["recent"]["uncertain"]),
        (&json!(0), &json!(1))
    );

    // Two minutes were missed, and one run stands for all three.
    worker.run(ONE + 5 * HOUR, failed("private"))?;
    let now = ONE + 5 * HOUR;
    let missed = health(&mut worker.db, "work")?;
    assert_eq!(missed["recent"]["skippedSlots"], 2);
    assert_eq!(missed["consecutiveFailures"], 2);
    assert_eq!(missed["coverage"]["status"], "complete");
    let tripped = issue("consecutive-failures", "work");
    assert_eq!(issues(&mut worker.db, &failures(2), now)?, tripped);
    assert_eq!(issues(&mut worker.db, &failures(3), now)?, []);

    Ledger::open(root.path(), false)?.pause_admission(0)?;
    let paused = health(&mut worker.db, "work")?;
    assert_eq!(
        (&paused["paused"], &paused["state"]),
        (&json!(true), &json!("failed"))
    );
    Ok(())
}

#[test]
fn a_long_sequence_is_counted_beyond_the_recent_runs() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "work", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    worker.run(ONE, completed())?;
    for hours in 1..=30 {
        worker.run(ONE + hours * HOUR, failed("private"))?;
    }
    let shown = health(&mut worker.db, "work")?;
    assert_eq!(shown["consecutiveFailures"], 30);
    assert_eq!(shown["lastSuccess"], ONE);
    assert_eq!(
        (&shown["recent"]["runs"], &shown["recent"]["failed"]),
        (&json!(20), &json!(20))
    );
    Ok(())
}

#[test]
fn an_older_slot_can_be_the_most_recent_success() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "work", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    worker.at(ONE)?;
    let mut slow = worker.claim()?;
    for hours in 1..=20 {
        worker.run(ONE + hours * HOUR, completed())?;
    }
    worker.run(ONE + 21 * HOUR, failed("private"))?;
    let now = ONE + 22 * HOUR;
    worker.db.commit(&mut slow, completed(), now)?;
    let shown = health(&mut worker.db, "work")?;
    assert_eq!(shown["lastSuccess"], now);
    assert_eq!(shown["consecutiveFailures"], 1);
    assert_eq!(shown["recent"]["succeeded"], 19);
    assert_eq!(issues(&mut worker.db, &success_age(HOUR), now)?, []);
    Ok(())
}

#[test]
fn pruned_history_makes_a_success_unknown_instead_of_absent() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "work", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    worker.run(ONE, completed())?;
    for hours in 1..=3 {
        worker.run(ONE + hours * HOUR, failed("private"))?;
    }
    let mut db = worker.stop()?;
    assert_eq!(health(&mut db, "work")?["lastSuccess"], ONE);
    assert_eq!(db.prune(ONE + 2 * HOUR, false)?["removed"], 2);
    let shown = health(&mut db, "work")?;
    assert_eq!(shown["lastSuccess"], Value::Null);
    assert_eq!(shown["consecutiveFailures"], 2);
    assert_eq!(
        shown["coverage"],
        json!({
            "status": "truncated", "reasons": ["pruned"], "oldestRetained": ONE + 2 * HOUR,
            "lastSuccessKnown": false,
        })
    );
    let now = ONE + 3 * HOUR;
    let tripped = issue("consecutive-failures", "work");
    assert_eq!(issues(&mut db, &failures(2), now)?, tripped);
    let unknown = issue("consecutive-failures-unknown", "work");
    assert_eq!(issues(&mut db, &failures(3), now)?, unknown);
    let overdue = issue("no-recent-success", "work");
    assert_eq!(issues(&mut db, &success_age(HOUR - 1), now)?, overdue);
    let unknown = issue("last-success-unknown", "work");
    assert_eq!(issues(&mut db, &success_age(HOUR), now)?, unknown);
    drop(db);

    // A success settles both questions, although the history stays short.
    let mut worker = Worker::start(root.path(), &app, now)?;
    worker.run(now + HOUR, completed())?;
    let shown = health(&mut worker.db, "work")?;
    assert_eq!(shown["coverage"]["lastSuccessKnown"], true);
    assert_eq!(shown["coverage"]["status"], "truncated");
    assert_eq!(issues(&mut worker.db, &failures(1), now + HOUR)?, []);
    Ok(())
}

#[test]
fn nothing_is_read_across_a_pruned_gap() -> Result<()> {
    let mut schedules = refresh("0 * * * *");
    schedules["refresh"]["workflow"] = json!("work");
    let app = application(schedules)?;
    let root = tempfile::tempdir()?;
    // Prune keeps the run of a login, whether it succeeded or not.
    for outcome in [completed(), failed("private")] {
        let root = root
            .path()
            .join(if matches!(outcome, Event::Completed { .. }) {
                "succeeded"
            } else {
                "failed"
            });
        let mut worker = Worker::login(&root, &app, START, "wls1_a")?;
        worker.end(START, outcome)?;
        worker.run(ONE, completed())?;
        worker.run(ONE + HOUR, failed("private"))?;
        worker.run(ONE + 2 * HOUR, failed("private"))?;
        let mut db = worker.stop()?;
        assert_eq!(health(&mut db, "refresh")?["lastSuccess"], ONE);
        assert_eq!(db.prune(ONE + HOUR, false)?["removed"], 1);
        let shown = health(&mut db, "refresh")?;
        assert_eq!(shown["lastSuccess"], Value::Null, "{shown}");
        assert_eq!(shown["consecutiveFailures"], 2, "{shown}");
        assert_eq!(shown["coverage"]["lastSuccessKnown"], false);
        assert_eq!(shown["coverage"]["oldestRetained"], START);
        assert_eq!(shown["recent"]["runs"], 3);
    }
    Ok(())
}

#[test]
fn a_reset_and_a_handoff_keep_outcomes_but_not_full_coverage() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "work", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    worker.run(ONE, completed())?;
    worker.run(ONE + HOUR, failed("private"))?;
    let mut db = worker.stop()?;
    let before = health(&mut db, "work")?;
    assert_eq!(before["coverage"]["status"], "complete");
    db.reset_schedule(&app.triggers()?.schedules[0], ONE + 5 * HOUR)?;
    let mut truncated = before.clone();
    truncated["coverage"]["status"] = json!("truncated");
    truncated["coverage"]["reasons"] = json!(["reset-or-handoff"]);
    assert_eq!(health(&mut db, "work")?, truncated);

    db.pause_admission(0)?;
    let next = Identity {
        app_id: "effects".into(),
        revision_id: "v2".into(),
    };
    let mut candidate = Ledger::open_with_identity(root.path(), false, next, false)?;
    // A candidate sees the same before it takes over.
    truncated["paused"] = json!(true);
    assert_eq!(health(&mut candidate, "work")?, truncated);
    let schedules = app.0.triggers("v2")?.schedules;
    candidate.handoff_revision("revision", 1, &schedules, &[])?;
    truncated["paused"] = json!(false);
    assert_eq!(health(&mut candidate, "work")?, truncated);
    let tripped = issue("consecutive-failures", "work");
    let now = ONE + 5 * HOUR;
    assert_eq!(issues(&mut candidate, &failures(1), now)?, tripped);
    Ok(())
}

#[test]
fn an_unknown_outcome_stays_unknown_after_retirement() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let app = application(json!({"work": schedule("0 * * * *", "work", "coalesce")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    worker.run(ONE, failed("private"))?;
    worker.at(ONE + HOUR)?;
    let mut session = worker.claim()?;
    worker.db.abandon(&mut session, ONE + HOUR)?;
    // It holds its schedule, so the slot that is due stays the last one.
    worker.at(ONE + 3 * HOUR)?;
    let held = health(&mut worker.db, "work")?;
    assert_eq!(
        (&held["state"], &held["lastDue"]),
        (&json!("uncertain"), &json!(ONE + HOUR))
    );
    let mut db = worker.stop()?;

    let run = Ledger::inspect(root.path(), session.run.name())?.summary();
    let file = root.path().join("decision.json");
    let decision = json!({
        "runId": run["runId"], "expectedVersion": run["eventCount"],
        "attemptId": run["attemptId"], "uncertaintyEventId": run["uncertaintyEventId"],
        "requestId": "review", "effectCheckRef": "check", "reason": "secret-reason",
    });
    std::fs::write(&file, decision.to_string())?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))?;
    db.retire_unknown(session.run.name(), &file)?;
    let retired = health(&mut db, "work")?;
    assert_eq!(retired["state"], "retired-unknown");
    assert_eq!(retired["lastTerminal"]["status"], "RETIRED_UNKNOWN");
    assert_eq!(retired["consecutiveFailures"], 1);
    assert!(!retired.to_string().contains("secret"));
    drop(db);

    let mut worker = Worker::start(root.path(), &app, ONE + 3 * HOUR)?;
    worker.end(ONE + 3 * HOUR, failed("private"))?;
    let shown = health(&mut worker.db, "work")?;
    assert_eq!(shown["consecutiveFailures"], 2);
    assert_eq!(
        (
            &shown["recent"]["retiredUnknown"],
            &shown["recent"]["skippedSlots"]
        ),
        (&json!(1), &json!(1))
    );
    Ok(())
}

#[test]
fn wharfies_own_failures_have_a_category() -> Result<()> {
    let app = application(json!({"work": schedule("0 * * * *", "timed", "allow")}))?;
    let root = tempfile::tempdir()?;
    let mut worker = Worker::start(root.path(), &app, START)?;
    let named = |code: &str, name: &str| Event::Failed {
        error: json!({"code": code, "name": name, "message": "secret", "details": {}}),
        logs: vec![],
    };
    let late = Event::DeadlineExceeded {
        error: json!({"code": "deadline-exceeded"}),
        logs: vec![],
    };
    for (hours, event, category) in [
        (0, late, "deadline-exceeded"),
        // An application can use the same code without a deadline.
        (
            1,
            named("deadline-exceeded", "ActivityError"),
            "activity-failed",
        ),
        (
            2,
            named("activity-not-started", "ActivityLaunchError"),
            "activity-not-started",
        ),
        (
            3,
            named("activity-not-started", "ActivityError"),
            "activity-failed",
        ),
        (
            4,
            named("protocol-failed", "ActivityError"),
            "protocol-failed",
        ),
    ] {
        let now = ONE + hours * HOUR;
        worker.at(now)?;
        let mut session = worker.claim()?;
        // `claim` uses the real clock, which is far ahead of this one.
        let end = crate::now_ms()? + 2000;
        worker.db.commit(&mut session, event, end)?;
        let shown = health(&mut worker.db, "work")?;
        assert_eq!(shown["lastTerminal"]["errorCategory"], category);
    }
    Ok(())
}
