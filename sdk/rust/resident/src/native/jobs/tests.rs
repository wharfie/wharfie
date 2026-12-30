use super::*;
use crate::{
    Start, backup,
    ledger::{Event, Session, Work, admission, load_for_app, retries::Repeat},
};
use serde_json::{Value, json};
use std::path::Path;

mod handoff;
mod timeout;

fn client(root: &Path) -> Result<Jobs<'static>> {
    let activities = json!({
        "read":{"uncertainty":"read-only"},
        "peek":{"uncertainty":"read-only","durable":false},
        "put":{"uncertainty":{"writerGroup":"catalog"}},
            "replace":{"uncertainty":{"writerGroup":"catalog","repeatable":true}},
            "step":{"uncertainty":"read-only","direct":false},
        "managed":{"uncertainty":"read-only"}
    });
    declaring(root, "jobs", &activities, &["managed"])
}

fn declaring(
    root: &Path,
    app: &str,
    activities: &Value,
    managed: &[&str],
) -> Result<Jobs<'static>> {
    let mut manifest = json!({
        "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":app},
        "activities":activities
    });
    if activities.get("step").is_some() {
        manifest["workflows"] = json!({"check":{"steps":[
            {"id":"step","kind":"activity","activity":"step","input":{"kind":"workflow-input"}}
        ]}});
    }
    let names = activities.as_object().context("activities")?.keys();
    let host = Native::registered(
        &manifest.to_string(),
        names.map(String::as_str),
        managed.iter().copied(),
    )?;
    Ok(Jobs {
        host,
        root: root.to_owned(),
        caller: None,
        tool: None,
    })
}

impl Jobs<'_> {
    fn ledger(&self) -> Result<Ledger> {
        Ledger::open_with_identity(&self.root, true, self.host.identity(), true)
    }

    fn turn(&self, db: &mut Ledger, epoch: i64, now: u64) -> Result<()> {
        db.turn_job(&self.host, &self.root, epoch, now)
    }

    fn status(&self) -> Result<JobStatus> {
        self.get("page:42")?.context("missing job")
    }
}

#[test]
fn cli_misses_and_invalid_keys_never_create_or_pin_a_store() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("missing");
    let jobs = client(&path)?;
    for key in ["", &"x".repeat(513)] {
        assert!(jobs.get(key).is_err());
        assert!(jobs.remove(key).is_err());
        assert!(jobs.put(key, Job::new("read", Value::Null)).is_err());
    }
    assert!(jobs.get("unknown")?.is_none());
    assert!(jobs.remove("unknown")?.is_none());
    assert!(!path.exists());
    std::fs::create_dir(&path)?;
    assert!(jobs.get("unknown")?.is_none());
    assert!(jobs.remove("unknown")?.is_none());
    assert_eq!(std::fs::read_dir(&path)?.count(), 0);

    // The first real admission, from a different revision, owns the store.
    let mut other = client(&path)?;
    other.host.revision_id = "other".into();
    other.put("page:42", Job::new("read", Value::Null))?;
    assert!(jobs.get("page:42").is_err());
    assert!(jobs.remove("page:42").is_err());
    assert!(jobs.get("").unwrap_err().to_string().contains("job key"));
    assert!(jobs.remove("").unwrap_err().to_string().contains("job key"));
    assert!(!other.status()?.removed);
    Ok(())
}

#[test]
fn activity_lookups_require_a_store_and_a_live_writer_even_on_a_miss() -> Result<()> {
    let root = tempfile::tempdir()?;
    let cli = client(root.path())?;
    cli.put("writer", Job::new("put", Value::Null).at(0))?;
    let mut db = cli.ledger()?;
    let epoch = db.acquire_worker(None)?;
    cli.turn(&mut db, epoch, 1)?;
    let (session, frame) = claim(&mut db, epoch)?;
    let caller = jobs::Producer {
        revision_id: frame["revisionId"].as_str().unwrap(),
        run_id: frame["runId"].as_str().unwrap(),
        fencing_token: frame["fencingToken"].as_str().unwrap(),
    };
    let mut writer = Jobs {
        caller: Some(caller),
        ..client(&root.path().join("missing"))?
    };
    assert!(writer.get("unknown").is_err());
    assert!(writer.remove("unknown").is_err());
    assert!(
        writer
            .put("unknown", Job::new("read", Value::Null))
            .is_err()
    );
    assert!(!writer.root.exists());

    writer.root = root.path().to_owned();
    assert!(writer.get("unknown")?.is_none());
    assert!(writer.remove("unknown")?.is_none());
    let read = || Job::new("read", Value::Null);
    writer.put("page:42", read())?;
    assert!(!writer.status()?.removed);
    writer.put("again", read())?;
    writer.remove("again")?;
    assert_eq!(writer.replace("again", 1, read())?.generation, 2);
    writer.caller = Some(jobs::Producer {
        fencing_token: "stale",
        ..caller
    });
    assert!(writer.get("page:42").is_err());
    assert!(writer.remove("page:42").is_err());
    assert!(writer.replace("again", 1, read()).is_err());
    writer.caller = Some(caller);
    db.cancel(session.run.name(), "stop")?;
    assert!(writer.get("unknown").is_err());
    assert!(writer.remove("page:42").is_err());
    assert!(!cli.status()?.removed);
    Ok(())
}

#[test]
fn lookup_neither_migrates_a_v4_store_nor_requires_a_writer_lock() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let db = jobs.ledger()?;
    db.0.execute_batch("DROP TABLE cancellations; DROP TABLE writers;")?;
    assert!(jobs.get("unknown")?.is_none());
    assert!(jobs.remove("unknown")?.is_none());
    for table in ["writers", "cancellations", "runtime_jobs"] {
        assert!(!db.0.table_exists(Some("main"), table)?);
    }
    jobs.put("page:42", Job::new("read", Value::Null).at(42))?;
    db.0.execute_batch("BEGIN IMMEDIATE; UPDATE runtime_jobs SET removed=1, due_ms=NULL;")?;
    let status = jobs.status()?;
    assert!(!status.removed);
    assert_eq!(status.due_at_unix_ms, Some(42));
    db.0.execute_batch("ROLLBACK")?;
    Ok(())
}

#[test]
fn immediate_only_job_rejection_precedes_any_durable_binding() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("peek", json!("private-input"));
    for spec in [job.clone(), job.every(10).retry(2, 10)] {
        let error = jobs.put("private-key", spec).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("does not allow durable execution")
        );
        assert!(!format!("{error:#}").contains("private"));
    }
    assert_eq!(std::fs::read_dir(root.path())?.count(), 0);
    Ok(())
}

#[test]
fn a_step_only_activity_binds_no_job_or_direct_run_but_runs_in_its_workflow() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("step", json!("private-input"));
    for spec in [job.clone(), job.every(10).retry(2, 10)] {
        let error = jobs.put("private-key", spec).unwrap_err();
        assert_eq!(
            format!("{error:#}"),
            "activity step runs only as a step of a workflow"
        );
    }
    let start = Start::Activity("step".into(), json!("private-input"));
    assert!(jobs.host.prepare("private-name", start).is_err());
    assert!(!root.path().join("wharfie").exists());
    let request = || {
        let start = Start::Workflow("check".into(), Value::Null);
        jobs.host.prepare("run", start)
    };
    let mut db = jobs.ledger()?;
    db.enqueue("run", request()?)?;
    let epoch = db.acquire_worker(None)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    let done = Event::Completed {
        result: json!("checked"),
        logs: vec![],
    };
    db.commit(&mut session, done, 1)?;
    assert_eq!(db.enqueue("run", request()?)?.output()?, "checked");
    Ok(())
}

#[test]
fn history_from_before_a_restriction_still_replays() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let mut db = jobs.ledger()?;
    let start = Start::Activity("read".into(), json!("kept"));
    let mut session = db.start("direct", jobs.host.prepare("direct", start)?)?;
    db.begin_attempt(&mut session, 1)?;
    let done = Event::Completed {
        result: json!("kept"),
        logs: vec![],
    };
    db.commit(&mut session, done, 2)?;
    db.pause_admission(0)?;

    let manifest = json!({
        "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"jobs"},
        "activities":{"read":{"uncertainty":"read-only","direct":false}}
    });
    let next = Native::registered(
        &manifest.to_string(),
        ["read"].into_iter(),
        std::iter::empty(),
    )?;
    let from = &jobs.host.identity().revision_id;
    let mut db = Ledger::open_with_identity(root.path(), false, next.identity(), false)?;
    db.handoff_revision(from, 1, &[], &[])?;
    let run = load_for_app(&db.0, "direct", "jobs")?.context("lost history")?;
    assert_eq!(run.output()?, "kept");
    let status = admission::admission_status(root.path(), &next.identity(), &[], 3)?;
    assert_eq!(status["quiescence"]["totalRuns"], 1);
    let again = Start::Activity("read".into(), json!("kept"));
    assert!(next.prepare("direct", again).is_err());
    Ok(())
}

#[test]
fn repeatability_is_never_combined_with_managed_writes() {
    let registered = |uncertainty: Value, retry: bool| {
        let mut step = json!({
            "id":"save", "kind":"activity", "activity":"save", "input":{"kind":"workflow-input"}
        });
        if retry {
            step["retryInterrupted"] = json!({"attempts":2, "backoffMs":1});
        }
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"jobs"},
            "activities":{"save":{"uncertainty":uncertainty}},
            "workflows":{"save":{"steps":[step]}}
        });
        Native::registered(
            &manifest.to_string(),
            ["save"].into_iter(),
            ["save"].into_iter(),
        )
        .is_ok()
    };
    let writer = json!({"writerGroup":"catalog", "repeatable":true});
    assert!(!registered(writer, false));
    assert!(!registered(json!("read-only"), true));
    assert!(registered(json!("read-only"), false));
    assert!(registered(json!({"writerGroup":"catalog"}), false));
}

#[test]
fn lost_table_or_handoff_guard_is_not_an_empty_job_queue() -> Result<()> {
    for damage in [
        "DROP TABLE runtime_jobs",
        "DROP TRIGGER protect_runtime_jobs",
    ] {
        let root = tempfile::tempdir()?;
        let jobs = client(root.path())?;
        let job = Job::new("read", Value::Null).at(0);
        jobs.put("page:42", job.clone())?;
        let mut db = jobs.ledger()?;
        let epoch = db.acquire_worker(None)?;
        db.0.execute_batch(damage)?;
        assert!(jobs.get("page:42").is_err());
        assert!(jobs.put("page:42", job).is_err());
        assert!(jobs.turn(&mut db, epoch, 1).is_err());
        assert!(db.pause_admission(0).is_err());
    }
    Ok(())
}

#[test]
fn a_regressed_epoch_cannot_retire_or_replace_an_unknown_attempt() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    jobs.put("page:42", Job::new("read", Value::Null).at(0).retry(2, 10))?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    db.abandon(&mut session, 2)?;
    db.0.execute("UPDATE events SET epoch=epoch+1 WHERE seq=2", [])?;
    let error = jobs.turn(&mut db, epoch, 12).unwrap_err();
    assert!(error.to_string().contains("authority behind history"));
    let status = jobs.status()?;
    assert_eq!(status.attempt, 1);
    assert_eq!(status.last_run.unwrap()["status"], "UNCERTAIN");
    assert!(!db.has_ready_work(epoch)?);
    Ok(())
}

#[test]
fn recovery_alone_admits_no_retry() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    jobs.put("page:42", Job::new("read", Value::Null).at(0).retry(2, 1))?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    claim(&mut db, epoch)?;
    drop(db);
    let mut db = jobs.ledger()?;
    let (epoch, runs) = db.recover(None, epoch)?;
    assert_eq!(runs.len(), 1);
    // The app's retry policy is due, but only a worker can act on it.
    let status = jobs.status()?;
    assert_eq!((status.occurrence, status.attempt), (1, 1));
    assert!(status.due_at_unix_ms.is_some());
    assert_eq!(status.last_run.unwrap()["status"], "UNCERTAIN");
    let status = db.worker_status()?;
    assert_eq!(
        (&status["status"], &status["ready"]),
        (&json!("IDLE"), &json!(0))
    );
    assert!(!db.has_ready_work(epoch)?);
    Ok(())
}

fn claim(db: &mut Ledger, epoch: i64) -> Result<(Session, Value)> {
    let Work::Attempt(session, frame) = db.next_work(epoch, true)? else {
        anyhow::bail!("no attempt")
    };
    Ok((*session, frame))
}

fn failed() -> Event {
    Event::Failed {
        error: json!({"code":"offline"}),
        logs: vec![],
    }
}

#[test]
fn admission_is_strict_and_only_readers_can_repeat() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    for job in [
        Job::new("unknown", json!("private")),
        Job::new("read", json!(1_u64 << 53)),
        Job::new("read", json!("x".repeat(1 << 20))),
        Job::new("read", Value::Null).at(1 << 53),
        Job::new("read", Value::Null).every(0),
        Job::new("read", Value::Null).retry(2, 0),
        Job::new("read", Value::Null).retry(33, 1),
        Job::new("read", Value::Null).retry(1, 1),
        Job::new("put", Value::Null).retry(2, 1),
        Job::new("put", Value::Null).every(10),
        Job::new("managed", Value::Null).retry(2, 1),
    ] {
        let reason = jobs.put("page:42", job).unwrap_err().to_string();
        assert!(!reason.contains("private"));
    }
    let mut legacy = client(root.path())?;
    legacy.host.manifest = super::super::Manifest::parse(
        r#"{"kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"jobs"},"activities":{"read":{}}}"#,
        ["read"].into_iter(),
    )?
    .into();
    assert!(
        legacy
            .put("page:42", Job::new("read", Value::Null).retry(2, 1))
            .is_err()
    );
    assert_eq!(std::fs::read_dir(root.path())?.count(), 0);
    let job = Job::new("put", Value::Null).at(0);
    let put = jobs.put("page:42", job.clone())?;
    let mut db = jobs.ledger()?;
    let name = format!("{}-1-1", put.id);
    let request = jobs
        .host
        .prepare(&name, Start::Activity("put".into(), Value::Null))?;
    assert!(db.enqueue(&name, request).is_err());
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    db.abandon(&mut session, 5)?;
    assert_eq!(session.run.summary()["holdsWriterGroup"], true);
    jobs.turn(&mut db, epoch, 500_000)?;
    let status = jobs.put("page:42", job)?;
    assert_eq!(status.attempt, 1);
    assert_eq!(status.due_at_unix_ms, None);
    assert_eq!(status.last_run.unwrap()["status"], "UNCERTAIN");
    Ok(())
}

#[test]
fn prune_keeps_the_last_attempt_even_after_removal() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    jobs.put("page:42", Job::new("read", Value::Null).at(0).every(10))?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    for now in [1, 11] {
        jobs.turn(&mut db, epoch, now)?;
        let (mut session, _) = claim(&mut db, epoch)?;
        db.commit(&mut session, failed(), now)?;
    }
    assert_eq!(db.prune(100, true)?["eligible"], 1);
    assert!(db.prune(100, false).is_err());
    db.drain(epoch)?;
    assert!(db.prune(100, false).is_err());
    db.release_worker(epoch)?;
    assert_eq!(db.prune(100, false)?["removed"], 1);
    assert_eq!(jobs.status()?.due_at_unix_ms, Some(21));
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 21)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    db.commit(&mut session, failed(), 22)?;
    db.drain(epoch)?;
    db.release_worker(epoch)?;
    jobs.remove("page:42")?;
    assert_eq!(db.prune(100, false)?["removed"], 1);
    let status = jobs.status()?;
    assert!(status.removed);
    assert_eq!(status.occurrence, 3);
    assert_eq!(status.last_run.unwrap()["name"], session.run.name());
    Ok(())
}

#[test]
fn due_time_interval_pause_and_removal_survive_backup_and_gate_handoff() -> Result<()> {
    let root = tempfile::tempdir()?;
    let source = client(root.path())?;
    let job = Job::new("read", json!({"page":"private"}))
        .at(100)
        .every(50);
    let first = source.put("page:42", job.clone())?;
    assert!(source.put("page:42", job.clone().at(101)).is_err());
    let archive = tempfile::tempdir()?;
    let file = archive.path().join("store");
    let identity = source.host.identity();
    let declared = source.host.backup_sqlite();
    let receipt = backup::backup(root.path(), &file, &identity, declared, true, true)?;
    let restored = archive.path().join("restored");
    backup::restore(
        &restored,
        &file,
        receipt["manifestSha256"].as_str().unwrap(),
        &identity,
        declared,
        true,
    )?;
    let jobs = client(&restored)?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 99)?;
    assert!(!db.has_ready_work(epoch)?);
    db.pause_admission(0)?;
    assert!(jobs.put("other", job.clone()).is_err());
    jobs.turn(&mut db, epoch, 100)?;
    assert_eq!(jobs.put("page:42", job.clone())?.occurrence, 0);
    db.resume_admission(1)?;
    jobs.turn(&mut db, epoch, 101)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    jobs.turn(&mut db, epoch, 9999)?;
    assert!(!db.has_ready_work(epoch)?);
    db.commit(
        &mut session,
        Event::Completed {
            result: json!(1),
            logs: vec![],
        },
        10_000,
    )?;
    assert_eq!(jobs.status()?.due_at_unix_ms, Some(10_050));
    jobs.turn(&mut db, epoch, 10_049)?;
    assert!(!db.has_ready_work(epoch)?);
    jobs.turn(&mut db, epoch, 12_000)?;
    let status = jobs.status()?;
    assert_eq!((status.occurrence, status.attempt), (2, 1));
    assert_eq!(first.id, status.id);
    assert!(!db.list_jobs("")?.to_string().contains("private"));
    let (mut second, _) = claim(&mut db, epoch)?;
    db.commit(&mut second, failed(), 12_100)?;
    db.drain(epoch)?;
    db.release_worker(epoch)?;
    db.pause_admission(2)?;
    let other = crate::Identity {
        app_id: "jobs".into(),
        revision_id: "v2".into(),
    };
    let mut candidate = Ledger::open_with_identity(&restored, false, other.clone(), false)?;
    let paused = admission::admission_status(&restored, &other, &[], 13_000)?;
    assert_eq!(paused["quiescence"]["scheduledJobs"], 1);
    assert_eq!(paused["quiescence"]["readyForHandoff"], false);
    let from = &identity.revision_id;
    assert!(candidate.handoff_revision(from, 3, &[], &[]).is_err());
    assert!(
        db.0.execute("UPDATE authority SET revision='old-binary'", [])
            .is_err()
    );
    assert!(jobs.remove("page:42")?.unwrap().removed);
    assert!(jobs.put("page:42", job).is_err());
    candidate.handoff_revision(from, 3, &[], &[])?;
    assert!(jobs.get("page:42").is_err());
    Ok(())
}

#[test]
fn takeover_retries_one_interrupted_read_then_stops_at_the_attempt_limit() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("read", json!(42)).at(0).retry(3, 500);
    jobs.put("page:42", job.clone())?;
    let mut old = jobs.ledger()?;
    let epoch = old.acquire_worker(None)?;
    jobs.turn(&mut old, epoch, 1)?;
    let (mut stale, original) = claim(&mut old, epoch)?;
    let mut db = jobs.ledger()?;
    let next = db.acquire_worker(Some(epoch))?;
    assert!(old.commit(&mut stale, failed(), 2).is_err());
    let due = jobs.status()?.due_at_unix_ms.unwrap();
    assert!(jobs.turn(&mut old, epoch, due).is_err());
    jobs.turn(&mut db, next, due - 1)?;
    assert!(!db.has_ready_work(next)?);
    jobs.turn(&mut db, next, due)?;
    let first = load_for_app(&db.0, stale.run.name(), "jobs")?
        .unwrap()
        .summary();
    assert_eq!(first["status"], "RETIRED_UNKNOWN");
    assert_eq!(
        first["retirement"]["requestId"],
        "automatic-read-only-job-retry"
    );
    let (mut second, frame) = claim(&mut db, next)?;
    for field in ["attemptId", "runId", "fencingToken"] {
        assert_ne!(frame[field], original[field]);
    }
    assert_eq!(frame["input"], original["input"]);
    db.commit(&mut second, failed(), due + 10)?;
    db.drain(next)?;
    db.release_worker(next)?;
    // The retired read is no longer the last attempt, but its audit stays.
    assert_eq!(db.prune(u64::MAX, false)?["removed"], 0);
    assert!(load_for_app(&db.0, stale.run.name(), "jobs")?.is_some());
    drop(db);
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    assert_eq!(
        jobs.put("page:42", job.clone())?.due_at_unix_ms,
        Some(due + 510)
    );
    jobs.turn(&mut db, epoch, due + 510)?;
    let (mut third, _) = claim(&mut db, epoch)?;
    db.abandon(&mut third, due + 520)?;
    jobs.turn(&mut db, epoch, due + 5000)?;
    assert!(!db.has_ready_work(epoch)?);
    let status = jobs.put("page:42", job)?;
    assert_eq!((status.occurrence, status.attempt), (1, 3));
    assert_eq!(status.due_at_unix_ms, None);
    assert_eq!(status.last_run.unwrap()["status"], "UNCERTAIN");
    Ok(())
}

/// Say that an attempt is still running, as its processes do.
fn hold(root: &Path, session: &Session) -> Result<std::fs::File> {
    let fence = session.run.attempt_fence.as_ref().context("fence")?;
    let directory = super::super::attempts_directory(root, "jobs")?;
    std::fs::create_dir_all(&directory)?;
    let file = std::fs::File::create(directory.join(super::super::transcript_name(fence)))?;
    super::super::guard::share(&file);
    Ok(file)
}

fn repeat(jobs: &Jobs, db: &mut Ledger, epoch: i64, now: u64) -> Result<Option<Session>> {
    Ok(
        match db.repeat(&jobs.host, &jobs.root, epoch, || Ok(now), true)? {
            Repeat::Claimed(session, _) => Some(*session),
            _ => None,
        },
    )
}

#[test]
fn a_repeatable_writer_job_never_frees_its_group_while_its_outcome_is_unknown() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let job = Job::new("replace", json!(42))
        .at(0)
        .every(9000)
        .retry(3, 500);
    jobs.put("page:42", job)?;
    let mut old = jobs.ledger()?;
    let first = old.acquire_worker(None)?;
    jobs.turn(&mut old, first, 1)?;
    let (mut stale, _) = claim(&mut old, first)?;
    let running = hold(root.path(), &stale)?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(Some(first))?;
    let start = Start::Activity("put".into(), Value::Null);
    db.enqueue("other", jobs.host.prepare("other", start)?)?;
    let due = jobs.status()?.due_at_unix_ms.context("due")?;

    // The ordinary dispatch, an early claim and a live process change nothing.
    for now in [due - 1, due] {
        jobs.turn(&mut db, epoch, now)?;
        assert!(repeat(&jobs, &mut db, epoch, now)?.is_none());
        assert!(!db.has_ready_work(epoch)?);
        assert_eq!(
            jobs.status()?.last_run.context("run")?["status"],
            "UNCERTAIN"
        );
    }
    drop(running);
    assert!(repeat(&jobs, &mut old, first, due + 1000).is_err());
    db.pause_admission(0)?;
    assert!(repeat(&jobs, &mut db, epoch, due + 1000)?.is_none());
    db.resume_admission(1)?;
    let mut second = repeat(&jobs, &mut db, epoch, due + 1000)?.context("no retry")?;
    assert!(!db.has_ready_work(epoch)?, "the group was free");
    let retired = db.0.query_row(
        "SELECT json_extract(event,'$.decision.requestId') FROM events
         WHERE name=?1 AND json_extract(event,'$.type')='retired'",
        [stale.run.name()],
        |row| row.get::<_, String>(0),
    )?;
    assert_eq!(retired, "automatic-repeatable-writer-job-retry");
    let done = Event::Completed {
        result: Value::Null,
        logs: vec![],
    };
    assert!(old.commit(&mut stale, done, due + 1001).is_err());

    // A known failure frees the group, so its retry waits in line.
    db.commit(&mut second, failed(), due + 2000)?;
    let (mut other, _) = claim(&mut db, epoch)?;
    assert_eq!(other.run.name(), "other");
    assert!(repeat(&jobs, &mut db, epoch, due + 2500)?.is_none());
    jobs.turn(&mut db, epoch, due + 2500)?;
    assert!(!db.has_ready_work(epoch)?);
    db.commit(&mut other, failed(), due + 2600)?;
    let (mut third, _) = claim(&mut db, epoch)?;

    // The last attempt is lost, so neither a retry nor the interval follows.
    db.abandon(&mut third, due + 2700)?;
    jobs.turn(&mut db, epoch, due + 99_999)?;
    assert!(repeat(&jobs, &mut db, epoch, due + 99_999)?.is_none());
    let status = jobs.status()?;
    assert_eq!((status.occurrence, status.attempt), (1, 3));
    assert_eq!(status.due_at_unix_ms, None);
    let last = status.last_run.context("run")?;
    assert_eq!(last["status"], "UNCERTAIN");
    assert_eq!(last["holdsWriterGroup"], true);
    Ok(())
}

#[test]
fn removing_an_interrupted_writer_job_leaves_its_outcome_to_the_operator() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    jobs.put("page:42", Job::new("replace", json!(1)).at(0).retry(2, 10))?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    jobs.turn(&mut db, epoch, 1)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    db.abandon(&mut session, 2)?;
    jobs.remove("page:42")?;
    assert!(repeat(&jobs, &mut db, epoch, 5000)?.is_none());
    let last = jobs.status()?.last_run.context("run")?;
    assert_eq!(last["status"], "UNCERTAIN");
    assert_eq!(last["holdsWriterGroup"], true);
    Ok(())
}

#[test]
fn cancellation_wins_before_claim_during_dispatch_and_in_backoff() -> Result<()> {
    let root = tempfile::tempdir()?;
    let jobs = client(root.path())?;
    let mut db = jobs.ledger()?;
    let epoch = db.acquire_worker(None)?;
    let job = Job::new("read", Value::Null).at(1).every(1000).retry(3, 20);
    for key in ["queued", "active", "unknown", "backoff"] {
        jobs.put(key, job.clone())?;
        jobs.turn(&mut db, epoch, 1)?;
        if key == "queued" {
            let status = jobs.remove(key)?.unwrap();
            assert_eq!(status.last_run.unwrap()["status"], "CANCELLED");
        } else {
            let (mut session, _) = claim(&mut db, epoch)?;
            match key {
                "active" => {
                    jobs.remove(key)?;
                    db.commit(&mut session, failed(), 3)?;
                }
                "unknown" => {
                    db.abandon(&mut session, 3)?;
                    db.cancel(session.run.name(), "stop")?;
                }
                _ => {
                    db.commit(&mut session, failed(), 3)?;
                    assert_eq!(jobs.get(key)?.unwrap().due_at_unix_ms, Some(23));
                    jobs.remove(key)?;
                }
            }
        }
        jobs.turn(&mut db, epoch, 5000)?;
        let status = jobs.get(key)?.unwrap();
        assert_eq!((status.occurrence, status.attempt), (1, 1));
        assert_eq!(status.due_at_unix_ms, None);
        assert!(!db.has_ready_work(epoch)?);
    }
    Ok(())
}
