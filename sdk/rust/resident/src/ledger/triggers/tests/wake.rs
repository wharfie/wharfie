use super::*;
use crate::power::{Sleep, Wake};

const LIMIT: u64 = 5 * MINUTE;

fn calendar(login: bool, ordinary: bool) -> Result<Application> {
    calendar_with_policy(login, ordinary, true)
}

fn calendar_with_policy(login: bool, ordinary: bool, wait: bool) -> Result<Application> {
    let mut gated = schedule("* * * * *", "write", "coalesce");
    if wait {
        gated["waitForFullWake"] = json!(true);
    }
    if login {
        gated["runAtLogin"] = json!(true);
    }
    let mut schedules = json!({"gated": gated});
    if ordinary {
        schedules["ordinary"] = schedule("* * * * *", "write", "coalesce");
    }
    let manifest = json!({
        "kind": "wharfie.native-app", "schemaVersion": 1, "app": {"id": "effects"},
        "activities": {"mark": {}},
        "workflows": {"write": {"steps": [{
            "kind": "activity", "id": "write", "activity": "mark",
            "input": {"kind": "workflow-input"}, "timeoutMs": LIMIT
        }]}},
        "schedules": schedules,
    });
    let app = Application(Manifest::parse(
        &manifest.to_string(),
        ["mark"].into_iter(),
    )?);
    identify(app.identity());
    Ok(app)
}

fn start<'a>(
    root: &Path,
    app: &'a Application,
    now: u64,
    wake: fn() -> Wake,
) -> Result<Worker<'a>> {
    let mut db = Ledger::open(root, true)?;
    db.3.wake = wake;
    let status = db.worker_status()?;
    let epoch = db.acquire_worker(
        status["epoch"]
            .as_i64()
            .filter(|_| status["status"] != "IDLE"),
    )?;
    let mut service = Service::open_in(app, false, || Ok("login".into()))?;
    service.bind(&mut db, epoch, now)?;
    service.observe(&mut db, epoch, now)?;
    Ok(Worker { db, epoch, service })
}

// Model the external write at the first opportunity to dispatch, even if
// the launch probe previously found a slot and power changed in between.
fn dispatch(worker: &mut Worker, marker: &Path, now: u64) -> Result<Option<Box<Session>>> {
    match worker
        .db
        .next_work_with_clock(worker.epoch, true, || Ok(now))?
    {
        Work::Idle { next_due: None } => Ok(None),
        Work::Attempt(session, frame) => {
            std::fs::File::create_new(marker)?;
            assert_eq!(frame["deadlineUnixMs"], now + LIMIT);
            Ok(Some(session))
        }
        _ => anyhow::bail!("expected a claim or an idle turn without a due timer"),
    }
}

#[test]
fn maintenance_then_sleep_then_full_wake_consumes_one_login_and_latest_minute() -> Result<()> {
    let root = tempfile::tempdir()?;
    let marker = root.path().join("marker");
    let app = calendar(true, false)?;
    let mut worker = start(root.path(), &app, START, || Wake::Maintenance)?;
    let changes = worker.db.0.total_changes();
    for now in [START + MINUTE, START + MINUTE + 45_000] {
        worker.at(now)?;
        assert!(!worker.db.has_ready_work(worker.epoch)?);
        assert!(dispatch(&mut worker, &marker, now)?.is_none());
    }
    let status = &worker.db.trigger_status()?["schedules"][0];
    assert_eq!(status["horizon"], START);
    assert_eq!(status["wakeGate"]["blockedReason"], "maintenance-wake");
    assert_eq!(worker.db.0.total_changes(), changes);
    assert_eq!(runs(&worker.db)?, 0);
    assert!(logins(&worker.db)?.is_empty());
    drop(worker);

    // No turns while asleep. Restart without a conclusive signal.
    let now = START + 9 * MINUTE;
    let mut worker = start(root.path(), &app, now, || Wake::Unknown)?;
    let status = &worker.db.trigger_status()?["schedules"][0];
    assert_eq!(
        status["wakeGate"]["blockedReason"],
        "wake-state-unavailable"
    );
    assert!(dispatch(&mut worker, &marker, now)?.is_none());
    assert!(!marker.exists());
    worker.db.3.wake = || Wake::Full;
    worker.at(now)?;
    let gate = &worker.db.trigger_status()?["schedules"][0]["wakeGate"];
    assert_eq!(gate["state"], "full");
    assert!(gate["blockedReason"].is_null());
    assert_eq!(
        gate["lastClosed"],
        json!({
            "epoch": worker.epoch, "atUnixMs": now, "reason": "wake-state-unavailable"
        })
    );
    assert_eq!(worker.started("gated")?, [(now, 8)]);
    assert_eq!(logins(&worker.db)?, [catch_up(now)]);
    assert!(worker.db.has_ready_work(worker.epoch)?);
    let mut session = dispatch(&mut worker, &marker, now)?.context("missing catch-up")?;
    worker.db.commit(
        &mut session,
        Event::Completed {
            result: json!("receipt"),
            logs: vec![],
        },
        now + 1,
    )?;
    drop(worker);
    let mut worker = start(root.path(), &app, now + 2, || Wake::Full)?;
    assert_eq!(
        worker.db.trigger_status()?["schedules"][0]["wakeGate"],
        *gate
    );
    assert_eq!(runs(&worker.db)?, 1);
    assert!(dispatch(&mut worker, &marker, now + 2)?.is_none());
    Ok(())
}

#[test]
fn changing_wake_policy_requires_reset_and_status_follows_the_selected_revision() -> Result<()> {
    let root = tempfile::tempdir()?;
    let app = calendar(false, false)?;
    let worker = start(root.path(), &app, START, || Wake::Maintenance)?;
    let mut db = worker.stop()?;
    db.pause_admission(0)?;
    let next = Identity {
        app_id: "effects".into(),
        revision_id: "next".into(),
    };
    let mut candidate = Ledger::open_with_identity(root.path(), false, next, false)?;
    let schedules = app.0.triggers("next")?.schedules;
    let report = candidate.trigger_status()?;
    assert_eq!(
        report["schedules"][0]["wakeGate"]["lastClosed"]["reason"],
        "maintenance-wake"
    );
    assert!(handoff::review(&candidate.0, "effects", "revision", &schedules)?.is_empty());
    let ordinary = calendar_with_policy(false, false, false)?;
    let changed = ordinary.0.triggers("next")?.schedules;
    assert!(
        candidate
            .handoff_revision("revision", 1, &changed, &[])
            .is_err()
    );
    candidate.handoff_revision("revision", 1, &changed, &["gated".into()])?;
    assert!(
        candidate.trigger_status()?["schedules"][0]
            .get("wakeGate")
            .is_none()
    );
    Ok(())
}

#[test]
fn deadline_evidence_distinguishes_ordinary_unknown_and_partial_overlap() -> Result<()> {
    let root = tempfile::tempdir()?;
    let app = calendar(false, false)?;
    let mut worker = start(root.path(), &app, START, || Wake::Full)?;
    let missing: fn() -> Option<Sleep> = || None;
    let cases = [
        (missing, "unknown"),
        (
            || {
                Some(Sleep {
                    start: START,
                    end: ONE + HOUR,
                })
            },
            "none",
        ),
        (
            || {
                Some(Sleep {
                    start: ONE + 2 * HOUR,
                    end: ONE + 2 * HOUR + 1,
                })
            },
            "overlap",
        ),
        (
            || {
                Some(Sleep {
                    start: ONE,
                    end: ONE + 4 * HOUR,
                })
            },
            "unknown",
        ),
        (
            || {
                Some(Sleep {
                    start: ONE + 4 * HOUR + LIMIT,
                    end: ONE + 4 * HOUR + LIMIT + 1,
                })
            },
            "unknown",
        ),
    ];
    for (i, (sleep, expected)) in cases.into_iter().enumerate() {
        let at = ONE + i as u64 * HOUR;
        worker.at(at)?;
        let mut session = dispatch(&mut worker, &root.path().join(i.to_string()), at)?
            .context("missing claim")?;
        worker.db.3.last_sleep = sleep;
        worker.db.commit(
            &mut session,
            Event::DeadlineExceeded {
                error: json!({}),
                logs: vec![],
            },
            at + LIMIT + 1,
        )?;
        let report = Ledger::inspect(root.path(), session.run.name())?.summary();
        assert_eq!(report["deadlineSleep"]["status"], expected);
        if expected == "overlap" {
            assert_eq!(report["deadlineSleep"]["coveredDeadline"], false);
            assert_eq!(report["deadlineSleep"]["overlapMs"], 1);
        }
    }
    Ok(())
}

#[test]
fn pending_login_rechecks_after_launch_and_survives_takeover_without_replaying_a_write()
-> Result<()> {
    let root = tempfile::tempdir()?;
    let marker = root.path().join("marker");
    let app = calendar(true, true)?;
    let mut worker = start(root.path(), &app, START, || Wake::Full)?;
    assert_eq!(logins(&worker.db)?, [only(START)]);
    assert!(worker.db.has_ready_work(worker.epoch)?);
    worker.db.3.wake = || Wake::Maintenance;
    assert!(dispatch(&mut worker, &marker, START)?.is_none());
    drop(worker);
    let mut worker = start(root.path(), &app, ONE, || Wake::Maintenance)?;
    // Same workflow, different policy. Don't block behind the gated head.
    let mut ordinary = worker.claim()?;
    assert_eq!(
        ordinary.run.name(),
        ids::occurrence("effects", "ordinary", ONE)
    );
    worker.db.commit(
        &mut ordinary,
        Event::Completed {
            result: Value::Null,
            logs: vec![],
        },
        ONE,
    )?;
    for _ in 0..3 {
        assert!(!worker.db.has_ready_work(worker.epoch)?);
        assert!(dispatch(&mut worker, &marker, ONE)?.is_none());
    }
    let name = ids::login_occurrence("effects", "gated", "login");
    let before = Ledger::inspect(root.path(), &name)?.summary();
    assert_eq!(before["status"], "READY");
    assert_eq!(before["eventCount"], 0);
    assert!(before.get("deadlineUnixMs").is_none());
    assert!(!marker.exists());
    worker.db.3.wake = || Wake::Full;
    let session = dispatch(&mut worker, &marker, ONE)?.context("expected pending login")?;
    assert_eq!(session.run.name(), name);
    drop(worker);
    let mut worker = start(root.path(), &app, ONE, || Wake::Full)?;
    assert_eq!(
        Ledger::inspect(root.path(), &name)?.summary()["status"],
        "UNCERTAIN"
    );
    assert_eq!(worker.started("gated")?, []);
    assert!(dispatch(&mut worker, &marker, ONE)?.is_none());
    Ok(())
}

#[test]
fn an_already_running_attempt_keeps_its_deadline_and_durable_sleep_evidence() -> Result<()> {
    let root = tempfile::tempdir()?;
    let marker = root.path().join("marker");
    let app = calendar(false, false)?;
    let mut worker = start(root.path(), &app, START, || Wake::Full)?;
    worker.at(ONE)?;
    worker.db.3.wake = || Wake::Unknown;
    assert!(dispatch(&mut worker, &marker, ONE)?.is_none());
    worker.db.3.wake = || Wake::Full;
    let mut session = dispatch(&mut worker, &marker, ONE)?.context("missing run")?;
    worker.db.3.wake = || Wake::Maintenance;
    worker.db.3.last_sleep = || {
        Some(Sleep {
            start: ONE + 45_000,
            end: ONE + HOUR,
        })
    };
    let event = || Event::DeadlineExceeded {
        error: json!({"code":"deadline-exceeded"}),
        logs: vec![],
    };
    assert!(
        worker
            .db
            .commit(&mut session, event(), ONE + LIMIT - 1)
            .is_err()
    );
    worker.db.commit(&mut session, event(), ONE + HOUR)?;
    drop(worker);
    let report = Ledger::inspect(root.path(), session.run.name())?.summary();
    assert_eq!(report["status"], "FAILED");
    assert_eq!(report["terminalType"], "deadline-exceeded");
    assert_eq!(report["deadlineUnixMs"], ONE + LIMIT);
    assert_eq!(
        report["deadlineSleep"],
        json!({
            "status": "overlap", "sleepUnixMs": ONE + 45_000, "wakeUnixMs": ONE + HOUR,
            "overlapMs": LIMIT - 45_000, "coveredDeadline": true,
        })
    );
    assert_eq!(report, session.run.summary());
    Ok(())
}
