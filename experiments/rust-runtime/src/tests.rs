use crate::worker::{self, Node};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{fs, path::Path};
use tempfile::tempdir;
use wharfie_resident::{
    Host, Runner, Start,
    ledger::{self, Event, Ledger, Phase, Session, Work},
    now_ms,
};

fn open(root: &Path) -> Result<Ledger> {
    ledger::identify(Node.identity());
    Ledger::open(root, true)
}

fn prepare(name: &str, file: &str) -> Result<ledger::Request> {
    Node.prepare(name, Start::Arguments(vec![file.to_owned()]))
}

fn attempt(frame: &Value) -> Result<Event> {
    let runner = worker::Runner::default();
    let launch = runner.launch()?;
    launch.attempt(frame, &mut |_| bail!("unexpected effect"))
}

fn drive(db: &mut Ledger, session: &mut Session) -> Result<()> {
    wharfie_resident::drive(db, session, &worker::Runner::default())
}

#[test]
fn original_timer_and_baseline_survive_takeover_without_repeating_work() -> Result<()> {
    let root = tempdir()?;
    let file = root.path().join("sample.txt");
    let path = file.to_str().unwrap();
    fs::write(&file, b"before")?;
    let mut first = open(root.path())?;
    let mut old = first.start("demo", prepare("demo", path)?)?;
    let frame = first.begin_attempt(&mut old, 100)?;
    first.commit(&mut old, attempt(&frame)?, 200)?;
    let before = Ledger::inspect(root.path(), "demo")?.summary();
    assert_eq!(before["dueAtUnixMs"], 60_200);
    assert_eq!(before["eventCount"], 3);
    assert!(!before.to_string().contains(path));

    let mut second = Ledger::open(root.path(), false)?;
    assert!(second.start("demo", prepare("demo", path)?).is_err());
    let mut new = second.takeover("demo", old.run.epoch)?;
    assert!(first.takeover("demo", old.run.epoch).is_err());
    assert!(first.commit(&mut old, Event::Fired, 60_200).is_err());
    assert!(second.commit(&mut new, Event::Fired, 60_199).is_err());
    assert_eq!(new.run.summary()["timerId"], before["timerId"]);
    assert_eq!(new.run.summary()["dueAtUnixMs"], before["dueAtUnixMs"]);
    fs::write(&file, b"changed")?;
    second.commit(&mut new, Event::Fired, 60_200)?;
    drive(&mut second, &mut new)?;
    let output = new.run.output()?;
    assert_eq!(output["stable"], false);
    assert_eq!(output["baseline"]["bytes"], 6);
    assert_eq!(output["current"]["bytes"], 7);

    fs::remove_file(&file)?;
    let mut replay = first.start("demo", prepare("demo", path)?)?;
    drive(&mut first, &mut replay)?;
    assert_eq!(replay.run.output()?, output);
    assert_eq!(replay.run.summary()["eventCount"], 6);
    assert!(first.start("demo", prepare("demo", "different")?).is_err());
    Ok(())
}

#[test]
fn lost_started_attempt_blocks_even_if_the_old_worker_returns() -> Result<()> {
    let root = tempdir()?;
    let mut first = open(root.path())?;
    let mut old = first.start("demo", prepare("demo", "absent")?)?;
    first.begin_attempt(&mut old, 100)?;
    let mut second = Ledger::open(root.path(), false)?;
    let mut new = second.takeover("demo", old.run.epoch)?;
    let late = Event::Completed {
        result: json!({}),
        logs: vec![],
    };
    assert!(first.commit(&mut old, late, 101).is_err());
    drive(&mut second, &mut new)?;
    let retained = Ledger::inspect(root.path(), "demo")?;
    assert!(matches!(retained.phase, Phase::Uncertain));
    assert_eq!(retained.summary()["eventCount"], 2);
    assert!(first.takeover("demo", new.run.epoch).is_err());
    let mut replay = first.start("demo", prepare("demo", "absent")?)?;
    drive(&mut first, &mut replay)?;
    assert_eq!(replay.run.summary(), retained.summary());
    Ok(())
}

#[test]
fn timer_write_failure_rolls_back_capture_and_blocks_redispatch() -> Result<()> {
    let root = tempdir()?;
    let mut db = open(root.path())?;
    let mut session = db.start("demo", prepare("demo", "input")?)?;
    db.begin_attempt(&mut session, 100)?;
    let fault = rusqlite::Connection::open(ledger::database_path(root.path())?)?;
    fault.execute_batch(
        "CREATE TRIGGER reject_timer BEFORE INSERT ON events
         WHEN json_extract(NEW.event, '$.type') = 'waiting'
         BEGIN SELECT RAISE(ABORT, 'timer write failed'); END;",
    )?;
    let outcome = Event::Completed {
        result: json!({"bytes": 7}),
        logs: vec![],
    };
    assert!(db.commit(&mut session, outcome, 200).is_err());
    let retained = Ledger::inspect(root.path(), "demo")?;
    assert_eq!(retained.summary(), session.run.summary());
    assert_eq!(retained.summary()["completedActivities"], 0);
    assert!(matches!(retained.phase, Phase::Started));
    let mut recovered = db.takeover("demo", retained.epoch)?;
    drive(&mut db, &mut recovered)?;
    assert!(matches!(recovered.run.phase, Phase::Uncertain));
    Ok(())
}

#[test]
fn a_timer_whose_deadline_could_not_be_counted_is_refused_at_admission() -> Result<()> {
    let root = tempdir()?;
    let mut db = open(root.path())?;
    let mut request = serde_json::to_value(prepare("never", "sample")?)?;
    request["steps"][1]["delayMs"] = json!(9_007_199_254_740_991_u64);
    let refused = db.enqueue("never", serde_json::from_value(request)?);
    let error = refused.err().context("accepted an endless timer")?;
    assert!(error.to_string().contains("delayMs must be"), "{error}");
    assert!(Ledger::inspect(root.path(), "never").is_err());
    Ok(())
}

#[test]
fn evidence_has_the_limit_of_a_live_transcript() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("evidence.json");
    let log = json!({"message": "x".repeat(700 * 1024)});
    fs::write(&path, json!({"frames": [{}, log, log]}).to_string())?;
    let error = Node.evidence(&path).err().context("accepted 1.4 MB")?;
    assert!(error.to_string().contains("oversized"), "{error}");
    Ok(())
}

#[test]
fn a_known_handler_failure_is_terminal_and_releases_the_resident() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("missing");
    let mut db = open(root.path())?;
    let mut run = db.start("demo", prepare("demo", path.to_str().unwrap())?)?;
    assert!(db.start("next", prepare("next", "other")?).is_err());
    assert!(Ledger::inspect(root.path(), "next").is_err());
    drive(&mut db, &mut run)?;
    assert!(matches!(run.run.phase, Phase::Failed { .. }));
    let next = db.start("next", prepare("next", "other")?)?;
    assert!(next.run.epoch > run.run.epoch);
    Ok(())
}

#[test]
fn a_timer_backlog_cannot_starve_ready_work_or_require_an_activity_slot() -> Result<()> {
    let root = tempdir()?;
    let mut db = open(root.path())?;
    for name in ["timer-1", "timer-2", "ready"] {
        db.enqueue(name, prepare(name, "sample")?)?;
    }
    let epoch = db.acquire_worker(None)?;
    // Claim both activities before publishing their overdue successors.
    let Work::Attempt(mut first, _) = db.next_work(epoch, true)? else {
        bail!("missing first run")
    };
    let Work::Attempt(mut second, _) = db.next_work(epoch, true)? else {
        bail!("missing second run")
    };
    for session in [&mut first, &mut second] {
        db.commit(
            session,
            Event::Completed {
                result: Value::Null,
                logs: vec![],
            },
            1,
        )?;
    }
    assert_eq!(db.worker_status()?["timers"], 2);
    let Work::Attempt(ready, _) = db.next_work(epoch, true)? else {
        bail!("ready work starved")
    };
    assert_eq!(ready.run.summary()["name"], "ready");
    assert_eq!(db.worker_status()?["timers"], 1);
    assert!(matches!(db.next_work(epoch, false)?, Work::TimerFired));
    let status = db.worker_status()?;
    assert_eq!(status["timers"], 0);
    assert_eq!(status["ready"], 2);
    Ok(())
}

#[test]
fn worker_takeover_fences_in_flight_attempts_and_preserves_the_queue() -> Result<()> {
    let root = tempdir()?;
    let mut old = open(root.path())?;
    for name in ["one", "two", "queued"] {
        old.enqueue(name, prepare(name, "sample")?)?;
    }
    assert!(old.start("other", prepare("other", "sample")?).is_err());
    let epoch = old.acquire_worker(None)?;
    let Work::Attempt(mut first, _) = old.next_work(epoch, true)? else {
        bail!("missing first attempt")
    };
    let Work::Attempt(_, _) = old.next_work(epoch, true)? else {
        bail!("missing second attempt")
    };
    assert_eq!(old.worker_status()?["started"], 2);
    assert!(matches!(old.next_work(epoch, false)?, Work::Idle { .. }));
    assert!(old.takeover("one", epoch).is_err());
    old.request_stop(epoch)?;
    assert!(old.release_worker(epoch).is_err());

    let mut new = Ledger::open(root.path(), false)?;
    assert!(new.acquire_worker(None).is_err());
    // An interrupted takeover must not publish either the new epoch or a
    // partial sweep of the two abandoned attempts.
    let fault = rusqlite::Connection::open(ledger::database_path(root.path())?)?;
    fault.execute_batch(
        "CREATE TRIGGER interrupt_sweep BEFORE INSERT ON events
         WHEN json_extract(NEW.event, '$.type') = 'uncertain'
           AND EXISTS(SELECT 1 FROM events WHERE json_extract(event, '$.type') = 'uncertain')
         BEGIN SELECT RAISE(ABORT, 'second write failed'); END;",
    )?;
    assert!(new.acquire_worker(Some(epoch)).is_err());
    let status = old.worker_status()?;
    assert_eq!(status["epoch"], epoch);
    assert_eq!(status["started"], 2);
    fault.execute_batch("DROP TRIGGER interrupt_sweep")?;

    let replacement = new.acquire_worker(Some(epoch))?;
    assert!(old.next_work(epoch, true).is_err());
    assert!(old.request_stop(epoch).is_err());
    assert!(old.acquire_worker(Some(epoch)).is_err());
    let late = Event::Completed {
        result: json!({}),
        logs: vec![],
    };
    assert!(old.commit(&mut first, late, now_ms()?).is_err());
    for name in ["one", "two"] {
        let retained = Ledger::inspect(root.path(), name)?;
        assert!(matches!(retained.phase, Phase::Uncertain));
        assert_eq!(retained.summary()["eventCount"], 2);
    }
    let Work::Attempt(next, _) = new.next_work(replacement, true)? else {
        bail!("queued work was lost")
    };
    assert_eq!(next.run.summary()["name"], "queued");
    Ok(())
}
