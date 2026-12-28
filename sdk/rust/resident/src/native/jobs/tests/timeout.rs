//! The limit of one attempt, as the ledger records and enforces it.
use super::*;

const LIMIT: u64 = 60_000;

fn expired() -> Event {
    Event::DeadlineExceeded {
        error: json!({"code":"deadline-exceeded"}),
        logs: vec![],
    }
}

/// When the last attempt was claimed, from its own event.
fn claimed(db: &Ledger, name: &str) -> Result<u64> {
    Ok(db.0.query_row(
        "SELECT observed_ms FROM events
         WHERE name=?1 AND json_extract(event,'$.type')='started'",
        [name],
        |row| row.get(0),
    )?)
}

#[test]
fn each_attempt_gets_the_whole_limit_from_its_own_claim() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("read", Value::Null).at(1).every(1000).retry(2, 20);
    let timed = job.clone().timeout(LIMIT);
    jobs.put("page:42", timed.clone())?;
    // The limit is part of the definition.
    for other in [job, timed.clone().timeout(LIMIT + 1)] {
        assert!(jobs.put("page:42", other).is_err());
    }
    let mut db = jobs.ledger()?;
    let mut epoch = db.acquire_worker(None)?;
    let mut deadlines = Vec::new();
    // It times out, fails and begins a new occurrence, each for a new worker.
    for attempt in ["1-1", "1-2", "2-1"] {
        let due = jobs.status()?.due_at_unix_ms.context("due")?;
        jobs.turn(&mut db, epoch, due)?;
        // Time in the queue doesn't count.
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(
            jobs.status()?.last_run.unwrap()["deadlineUnixMs"].is_null(),
            "the limit began before a worker claimed the attempt"
        );
        let (mut session, frame) = claim(&mut db, epoch)?;
        assert!(session.run.name().ends_with(attempt));
        let deadline = frame["deadlineUnixMs"].as_u64().context("deadline")?;
        assert_eq!(deadline, claimed(&db, session.run.name())? + LIMIT);
        assert_eq!(jobs.status()?.last_run.unwrap()["deadlineUnixMs"], deadline);
        assert!(deadlines.last().is_none_or(|earlier| deadline > *earlier));
        deadlines.push(deadline);
        if attempt == "1-1" {
            assert!(db.commit(&mut session, expired(), deadline - 1).is_err());
            db.commit(&mut session, expired(), deadline)?;
            let run = jobs.status()?.last_run.unwrap();
            assert_eq!(run["status"], "FAILED");
            assert_eq!(run["terminalType"], "deadline-exceeded");
            assert_eq!(jobs.status()?.due_at_unix_ms, Some(deadline + 20));
        } else {
            db.commit(&mut session, failed(), deadline)?;
        }
        epoch = db.acquire_worker(Some(epoch))?;
    }
    // A restart reads the same deadlines from the retained history.
    let status = jobs.put("page:42", timed)?;
    assert_eq!((status.occurrence, status.attempt), (2, 1));
    assert_eq!(status.last_run.unwrap()["deadlineUnixMs"], deadlines[2]);
    Ok(())
}

#[test]
fn an_interrupted_read_is_retried_with_a_fresh_limit() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("read", Value::Null).at(1).retry(2, 20);
    jobs.put("page:42", job.timeout(LIMIT))?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    // The attempt ignored its deadline and was killed. Nobody knows the rest.
    db.abandon(&mut session, 100)?;
    std::thread::sleep(std::time::Duration::from_millis(5));
    jobs.turn(&mut db, epoch, 120)?;
    let (session, frame) = claim(&mut db, epoch)?;
    let deadline = claimed(&db, session.run.name())? + LIMIT;
    assert_eq!(frame["deadlineUnixMs"], deadline);
    Ok(())
}

#[test]
fn a_limit_never_permits_repeating_a_writer() -> Result<()> {
    let timed = Job::new("put", Value::Null).at(1).timeout(LIMIT);
    for (event, status) in [(Some(expired()), "FAILED"), (None, "UNCERTAIN")] {
        let root = tempfile::tempdir()?;
        let jobs = client(root.path())?;
        for repeated in [timed.clone().retry(2, 1), timed.clone().every(1)] {
            assert!(jobs.put("page:42", repeated).is_err());
        }
        jobs.put("page:42", timed.clone())?;
        let mut db = jobs.ledger()?;
        let epoch = db.acquire_worker(None)?;
        jobs.turn(&mut db, epoch, 1)?;
        let (mut session, frame) = claim(&mut db, epoch)?;
        let deadline = frame["deadlineUnixMs"].as_u64().context("deadline")?;
        match event {
            Some(event) => db.commit(&mut session, event, deadline)?,
            None => db.abandon(&mut session, deadline)?,
        }
        jobs.turn(&mut db, epoch, u64::MAX >> 12)?;
        assert!(!db.has_ready_work(epoch)?);
        let now = jobs.status()?;
        assert_eq!((now.attempt, now.due_at_unix_ms), (1, None));
        let run = now.last_run.unwrap();
        assert_eq!(run["status"], status);
        // An unknown write still holds its group.
        let held = (status == "UNCERTAIN").then_some(true);
        assert_eq!(run["holdsWriterGroup"].as_bool(), held);
    }
    Ok(())
}

#[test]
fn invalid_limits_are_refused_and_no_limit_changes_nothing() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("read", Value::Null).at(1);
    for limit in [0, (1 << 52) + 1, u64::MAX] {
        let error = jobs
            .put("page:42", job.clone().timeout(limit))
            .unwrap_err()
            .to_string();
        assert!(error.contains("invalid job timeout"), "{error}");
    }
    assert!(!root.path().join("rust-demo").exists());
    jobs.put("longest", job.clone().at(1 << 52).timeout(1 << 52))?;
    jobs.put("page:42", job)?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    let (session, frame) = claim(&mut db, epoch)?;
    assert!(frame.get("deadlineUnixMs").is_none());
    // Nothing that an older executable would refuse to read.
    for (query, field) in [
        ("SELECT request FROM runs WHERE name=?1", "timeout"),
        (
            "SELECT definition FROM runtime_jobs WHERE last_name=?1",
            "timeout",
        ),
    ] {
        let text: String = db.0.query_row(query, [session.run.name()], |r| r.get(0))?;
        assert!(!text.contains(field), "{text}");
    }
    // No other direct activity can have a limit.
    let start = Start::Activity("read".into(), Value::Null);
    let mut request = serde_json::to_value(jobs.host.prepare("direct", start)?)?;
    request["steps"][0]["timeoutMs"] = json!(LIMIT);
    let request = serde_json::from_value(request)?;
    assert!(db.enqueue("direct", request).is_err());
    Ok(())
}

#[test]
fn a_limit_neither_hides_nor_repeats_a_managed_write() -> Result<()> {
    // Managed writes belong to the identity of this whole process.
    let identity = crate::Identity {
        app_id: "effects".into(),
        revision_id: "revision".into(),
    };
    crate::ledger::identify(identity.clone());
    for (event, status) in [(Some(expired()), "FAILED"), (None, "UNCERTAIN")] {
        let root = tempfile::tempdir()?;
        let mut jobs = declaring(
            root.path(),
            &identity.app_id,
            &json!({"save":{}}),
            &["save"],
        )?;
        jobs.host.revision_id.clone_from(&identity.revision_id);
        jobs.put(
            "page:42",
            Job::new("save", Value::Null).at(1).timeout(LIMIT),
        )?;
        let mut db = jobs.ledger()?;
        let epoch = db.acquire_worker(None)?;
        jobs.turn(&mut db, epoch, 1)?;
        let (mut session, frame) = claim(&mut db, epoch)?;
        let text = |field: &str| frame[field].as_str().unwrap().to_owned();
        let request = serde_json::from_value(json!({
            "protocol":"wharfie.activity", "protocolVersion":1, "type":"effect-request",
            "attemptId":text("attemptId"), "sequence":1, "effectId":"save",
            "capability":"application-state", "operation":"put-if-absent",
            "requestedReplayProperties":["idempotent","transactional"],
            "input":{"key":"x","value":"v"}
        }))?;
        let write =
            crate::ledger::Delivery::new(&text("runId"), text("fencingToken"), vec![], request)?;
        assert_eq!(db.effect(&mut session, write)?["result"]["inserted"], true);
        let deadline = frame["deadlineUnixMs"].as_u64().context("deadline")?;
        match event {
            Some(event) => db.commit(&mut session, event, deadline)?,
            None => db.abandon(&mut session, deadline)?,
        }
        let now = jobs.status()?;
        assert_eq!((now.attempt, now.due_at_unix_ms), (1, None));
        let run = now.last_run.unwrap();
        assert_eq!(run["status"], status);
        assert_eq!(run["effects"][0]["status"], "COMPLETED");
    }
    Ok(())
}
