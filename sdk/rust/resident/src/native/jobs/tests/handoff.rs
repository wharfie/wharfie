//! Which jobs the next revision carries on, and how a removed key starts over.
use super::*;

/// Every test stores these names. The digest of the test program is the same
/// for all of them, so only this tells the revisions apart.
fn revision(root: &Path, id: &str, activities: &Value) -> Result<Jobs<'static>> {
    let mut jobs = declaring(root, "jobs", activities, &[])?;
    jobs.host.revision_id = id.into();
    Ok(jobs)
}

fn reader() -> Value {
    json!({"read":{"uncertainty":"read-only"}})
}

fn recurring() -> Job {
    Job::new("read", json!({"page":"private"}))
        .at(100)
        .every(1000)
        .retry(2, 20)
}

fn completed() -> Event {
    Event::Completed {
        result: json!(1),
        logs: vec![],
    }
}

impl Jobs<'_> {
    /// Admit whatever is due, as one worker, and let its attempt end.
    fn work(&self, now: u64, end: Option<Event>) -> Result<String> {
        let mut db = self.ledger()?;
        let epoch = db.acquire_worker(None)?;
        self.turn(&mut db, epoch, now)?;
        let (mut session, _) = claim(&mut db, epoch)?;
        match end {
            Some(event) => db.commit(&mut session, event, now)?,
            None => db.abandon(&mut session, now)?,
        }
        db.drain(epoch)?;
        db.release_worker(epoch)?;
        Ok(session.run.name().to_owned())
    }

    fn idle(&self, now: u64) -> Result<()> {
        let mut db = self.ledger()?;
        let epoch = db.acquire_worker(None)?;
        self.turn(&mut db, epoch, now)?;
        assert!(!db.has_ready_work(epoch)?, "nothing was due at {now}");
        db.drain(epoch)?;
        db.release_worker(epoch)
    }

    fn pause(&self, version: u64) -> Result<()> {
        self.ledger()?.pause_admission(version).map(|_| ())
    }

    fn admission(&self) -> Result<Value> {
        admission::host_status(&self.root, &self.host, &[], 1)
    }

    fn take_over(&self, from: &Self, version: u64) -> Result<Value> {
        Ledger::open_with_identity(&self.root, false, self.host.identity(), false)?.take_over(
            Some(&self.host),
            &from.host.revision_id,
            version,
            &[],
            &[],
        )
    }

    fn history(&self, name: &str) -> Result<Value> {
        Ok(load_for_app(&self.ledger()?.0, name, "jobs")?
            .context("missing run")?
            .summary())
    }
}

fn refused<T>(result: Result<T>, reasons: &[&str]) {
    let error = format!("{:#}", result.err().expect("a refusal"));
    for reason in reasons {
        assert!(error.contains(reason), "{reason}: {error}");
    }
    assert!(!error.contains("private"), "{error}");
}

#[test]
fn an_idle_recurring_read_goes_on_in_the_next_revision_and_after_rollback() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    let b = revision(root.path(), "b", &reader())?;
    a.put("page:42", recurring())?;
    let later = recurring().at(5_000_000_000_000);
    a.put("later", later.clone())?;
    let first = a.work(100, Some(completed()))?;
    let before = a.history(&first)?;
    a.pause(0)?;

    for status in [a.admission()?, b.admission()?] {
        let quiescence = &status["quiescence"];
        assert_eq!(quiescence["scheduledJobs"], 2);
        assert_eq!(quiescence["blockedJobs"], 0);
        assert_eq!(quiescence["readyForHandoff"], true, "{status}");
    }
    let receipt = b.take_over(&a, 1)?;
    assert_eq!(receipt["carriedJobs"], 2);
    let status = b.status()?;
    assert_eq!(status.revision_id, "b");
    assert_eq!((status.occurrence, status.attempt), (1, 1));
    assert_eq!(status.due_at_unix_ms, Some(1100));
    assert_eq!(status.last_run, Some(before.clone()));
    assert_eq!(
        b.get("later")?.unwrap().due_at_unix_ms,
        Some(5_000_000_000_000)
    );
    // The app of either revision repeats its request whenever it starts.
    assert_eq!(b.put("page:42", recurring())?.id, status.id);
    assert_eq!(b.put("later", later)?.occurrence, 0);
    assert!(b.put("page:42", recurring().every(999)).is_err());
    assert!(a.put("page:42", recurring()).is_err());
    assert!(a.remove("page:42").is_err());

    // A backup has the same job, although another revision ran it last.
    let archive = tempfile::tempdir()?;
    let (file, copy) = (archive.path().join("store"), archive.path().join("copy"));
    let identity = b.host.identity();
    let receipt = backup::backup(root.path(), &file, &identity, &[], true, true)?;
    let digest = receipt["manifestSha256"].as_str().unwrap();
    backup::restore(&copy, &file, digest, &identity, &[], true)?;
    let restored = revision(&copy, "b", &reader())?;
    assert_eq!(restored.status()?.due_at_unix_ms, Some(1100));
    assert_eq!(
        restored.work(1100, Some(completed()))?,
        format!("{}-2-1", status.id)
    );

    // Nothing was forgotten by a worker that stopped before anything was due.
    b.idle(1099)?;
    let second = b.work(9000, Some(failed()))?;
    assert_eq!(second, format!("{}-2-1", status.id));
    assert_eq!(b.history(&second)?["revisionId"], "b");
    assert_eq!(b.history(&first)?, before);

    // A retry in backoff is idle too: that attempt is over. It would never
    // drain, because a pause also holds up retries.
    assert_eq!(b.status()?.due_at_unix_ms, Some(9020));
    b.pause(2)?;
    a.take_over(&b, 3)?;
    a.idle(9019)?;
    assert_eq!(
        a.work(9020, Some(completed()))?,
        format!("{}-2-2", status.id)
    );
    assert_eq!(
        a.work(10_020, Some(completed()))?,
        format!("{}-3-1", status.id)
    );
    assert_eq!(a.history(&second)?["status"], "FAILED");
    a.pause(4)?;
    b.take_over(&a, 5)?;
    assert_eq!(b.status()?.due_at_unix_ms, Some(11_020));
    Ok(())
}

#[test]
fn a_repeatable_writer_never_crosses_a_revision_boundary() -> Result<()> {
    let writer = json!({"read":{"uncertainty":{"writerGroup":"catalog","repeatable":true}}});
    for (before, after) in [(&writer, &reader()), (&reader(), &writer)] {
        let root = tempfile::tempdir()?;
        let a = revision(root.path(), "a", before)?;
        let b = revision(root.path(), "b", after)?;
        a.put("page:42", recurring())?;
        a.pause(0)?;
        assert_eq!(b.admission()?["quiescence"]["blockedJobs"], 1);
        assert!(b.take_over(&a, 1).is_err());
        assert_eq!(a.status()?.due_at_unix_ms, Some(100));
    }
    Ok(())
}

#[test]
fn a_handoff_names_what_it_cant_carry_and_changes_nothing() -> Result<()> {
    let writer = json!({"read":{"uncertainty":{"writerGroup":"catalog"}}});
    let undeclared = json!({"read":{}});
    let immediate = json!({"read":{"uncertainty":"read-only","durable":false}});
    let other = json!({"other":{"uncertainty":"read-only"}});
    let once = Job::new("read", json!("private"));
    for (job, next, managed, reason) in [
        (recurring(), &other, false, "unknown activity read"),
        (recurring(), &writer, false, "read-only activity"),
        (recurring(), &undeclared, false, "read-only activity"),
        (recurring(), &reader(), true, "read-only activity"),
        (recurring(), &immediate, false, "durable execution"),
        (once.clone().at(100), &reader(), false, "one-shot"),
        (
            once.clone().at(1).retry(2, 99),
            &reader(),
            false,
            "one-shot",
        ),
    ] {
        let root = tempfile::tempdir()?;
        let a = revision(root.path(), "a", &reader())?;
        let mut b = revision(root.path(), "b", next)?;
        if managed {
            b.host.managed_effects.insert("read".into());
        }
        let id = a.put("page:42", job.clone())?.id;
        if job == once.clone().at(1).retry(2, 99) {
            a.work(1, Some(failed()))?;
        }
        let due = a.status()?.due_at_unix_ms;
        assert_eq!(due, Some(100));
        a.pause(0)?;
        let quiescence = b.admission()?["quiescence"].take();
        assert_eq!(quiescence["blockedJobs"], 1);
        assert_eq!(quiescence["readyForHandoff"], false);
        assert_eq!(quiescence["runsQuiescent"], false);
        let blocker = &quiescence["jobBlockers"][0];
        assert_eq!(blocker["id"], id);
        assert_eq!(blocker["dueAtUnixMs"], 100);
        assert!(blocker["reason"].as_str().unwrap().contains(reason));
        assert!(!quiescence.to_string().contains("private"));
        // Every report of the same executable agrees.
        let (next, host) = (b.host.identity(), Some(&b.host as &dyn Host));
        let status = inspect::operator_status(root.path(), &next, host, 1)?;
        let health = crate::HostHealth::default();
        let (doctor, _) = inspect::doctor(root.path(), &next, host, health, 1, false)?;
        for report in [status, doctor] {
            assert_eq!(report["handoff"]["readyForHandoff"], false);
            assert_eq!(report["work"]["jobBlockers"], quiescence["jobBlockers"]);
            assert_eq!(report["nextSteps"][1]["code"], "remove-runtime-jobs");
        }
        refused(b.take_over(&a, 1), &[&id, reason, "remove-job --id"]);
        assert_eq!(a.status()?.due_at_unix_ms, due);
        assert_eq!(a.admission()?["state"], "PAUSED");

        a.ledger()?.remove_job_id(&id)?;
        assert_eq!(b.take_over(&a, 1)?["carriedJobs"], 0);
    }
    Ok(())
}

#[test]
fn work_in_flight_blocks_a_handoff_until_it_settles() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    let b = revision(root.path(), "b", &reader())?;
    a.put("page:42", recurring())?;
    let mut db = a.ledger()?;
    let epoch = db.acquire_worker(None)?;
    a.turn(&mut db, epoch, 100)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    a.pause(0)?;
    assert_eq!(b.admission()?["quiescence"]["readyForHandoff"], false);
    refused(b.take_over(&a, 1), &["stop the worker"]);
    db.abandon(&mut session, 200)?;
    db.drain(epoch)?;
    db.release_worker(epoch)?;
    let quiescence = b.admission()?["quiescence"].take();
    assert_eq!(quiescence["uncertain"], 1);
    assert_eq!(quiescence["blockedJobs"], 1);
    refused(
        b.take_over(&a, 1),
        &["outcome of its last attempt", "resume"],
    );

    // As that reason says, its own revision may still repeat the read.
    db.resume_admission(1)?;
    a.work(220, Some(completed()))?;
    a.pause(2)?;
    b.take_over(&a, 3)?;
    assert_eq!(b.status()?.due_at_unix_ms, Some(1220));
    Ok(())
}

#[test]
fn an_interrupted_handoff_keeps_each_due_time_and_the_guard() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    let b = revision(root.path(), "b", &reader())?;
    a.put("page:42", recurring())?;
    a.pause(0)?;
    let db = a.ledger()?;
    db.0.execute_batch(
        "CREATE TRIGGER lose BEFORE INSERT ON revision_handoffs
         BEGIN SELECT RAISE(ABORT, 'lost handoff'); END;",
    )?;
    refused(b.take_over(&a, 1), &["lost handoff"]);
    assert_eq!(a.status()?.due_at_unix_ms, Some(100));
    assert_eq!(a.status()?.revision_id, "a");
    db.0.execute_batch("DROP TRIGGER lose")?;

    // Whoever can't check the jobs still takes nothing over.
    let mut unchecked = Ledger::open_with_identity(root.path(), false, b.host.identity(), false)?;
    refused(
        unchecked.handoff_revision("a", 1, &[], &[]),
        &["has not checked"],
    );
    b.take_over(&a, 1)?;
    assert!(
        db.0.execute("UPDATE authority SET revision='old-binary'", [])
            .is_err()
    );
    // Only a later handoff explains a last run of another revision.
    b.work(100, Some(completed()))?;
    b.pause(2)?;
    a.take_over(&b, 3)?;
    assert_eq!(a.status()?.occurrence, 1);
    db.0.execute(
        "UPDATE revision_handoffs SET epoch=0 WHERE from_revision='b'",
        [],
    )?;
    assert!(a.status().is_err());
    db.0.execute("DELETE FROM revision_handoffs WHERE from_revision='b'", [])?;
    assert!(a.status().is_err());
    Ok(())
}

#[test]
fn a_removed_key_only_starts_over_explicitly_and_once() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    refused(a.replace("page:42", 1, recurring()), &["use put"]);
    assert!(!root.path().join("wharfie").exists());
    let first = a.put("page:42", recurring())?;
    assert_eq!(first.generation, 1);
    refused(
        a.replace("page:42", 0, recurring()),
        &["invalid job generation"],
    );
    assert_eq!(json!(a.status()?), json!(first));
    refused(a.replace("page:42", 1, recurring()), &["remove this job"]);
    let old = a.work(100, Some(completed()))?;
    a.remove("page:42")?;
    refused(
        a.put("page:42", recurring()),
        &["removed", "Jobs::replace", "generation 1"],
    );
    refused(a.replace("page:42", 2, recurring()), &["at generation 1"]);

    // The definition may be the same or not. A repeated call changes nothing.
    let job = recurring().every(500);
    let next = a.replace("page:42", 1, job.clone())?;
    assert_eq!((next.generation, next.occurrence), (2, 0));
    assert_ne!(next.id, first.id);
    assert_eq!(a.replace("page:42", 1, job.clone())?.id, next.id);
    assert_eq!(a.put("page:42", job.clone())?.id, next.id);
    refused(a.replace("page:42", 1, recurring()), &["definition"]);
    let new = a.work(100, Some(completed()))?;
    assert_eq!(new, format!("{}-1-1", next.id));
    assert_ne!(new, old);
    assert_ne!(a.history(&new)?["runId"], a.history(&old)?["runId"]);
    assert_eq!(a.status()?.due_at_unix_ms, Some(600));

    // An ID names one generation, so a late removal can't hit its successor.
    let mut db = a.ledger()?;
    assert!(db.remove_job_id(&first.id)?.unwrap().removed);
    assert!(!a.status()?.removed);
    let listed = db.list_jobs("")?;
    assert_eq!(listed["items"].as_array().unwrap().len(), 2);

    // Nor does a late repetition of the call revive what was removed since.
    assert!(a.remove("page:42")?.unwrap().removed);
    refused(a.replace("page:42", 1, job.clone()), &["removed"]);
    // Ten sorts before two as text.
    for generation in 2..12 {
        let next = a.replace("page:42", generation, job.clone())?;
        assert_eq!(next.generation, generation + 1);
        assert_eq!(a.status()?.id, next.id);
        a.remove("page:42")?;
    }
    // Only the last run of each generation is needed.
    assert_eq!(db.prune(u64::MAX, false)?["removed"], 0);
    a.pause(0)?;
    refused(a.replace("page:42", 12, job), &["paused"]);
    Ok(())
}

#[test]
fn a_replacement_waits_for_an_attempt_that_removal_only_asked_to_stop() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = client(root.path())?;
    let job = Job::new("put", Value::Null).at(1);
    a.put("page:42", job.clone())?;
    let mut db = a.ledger()?;
    let epoch = db.acquire_worker(None)?;
    a.turn(&mut db, epoch, 1)?;
    let (mut session, _) = claim(&mut db, epoch)?;
    a.remove("page:42")?;
    refused(a.replace("page:42", 1, job.clone()), &["still STARTED"]);
    db.abandon(&mut session, 2)?;
    refused(a.replace("page:42", 1, job.clone()), &["still UNCERTAIN"]);
    assert_eq!(a.status()?.generation, 1);

    a.put("other", job.clone())?;
    a.remove("other")?;
    assert_eq!(a.replace("other", 1, job)?.generation, 2);
    Ok(())
}

#[test]
fn a_key_that_an_earlier_revision_finished_or_removed_can_start_over() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    let b = revision(root.path(), "b", &reader())?;
    let once = Job::new("read", Value::Null).at(100);
    a.put("page:42", once.clone())?;
    a.work(100, Some(completed()))?;
    a.put("removed", recurring())?;
    a.remove("removed")?;
    a.put("carried", recurring())?;
    let run = a.work(100, Some(completed()))?;
    a.pause(0)?;
    b.take_over(&a, 1)?;

    refused(b.put("removed", recurring()), &["removed"]);
    assert_eq!(b.replace("removed", 1, recurring())?.revision_id, "b");
    // It did its work in another revision, so neither answer would be right.
    refused(b.put("page:42", once.clone()), &["revision a"]);
    refused(b.replace("page:42", 1, once.clone()), &["remove this job"]);
    assert!(b.remove("page:42")?.unwrap().removed);
    assert_eq!(b.replace("page:42", 1, once)?.due_at_unix_ms, Some(100));

    // The last attempt of a carried job is over, whatever revision it had.
    let removed = b.remove("carried")?.unwrap();
    assert_eq!(removed.last_run.unwrap()["name"], run.as_str());
    assert!(b.history(&run)?.get("cancellationRequest").is_none());
    // 0.0.19 finds a removed job damaged unless both have the same revision.
    let strange: usize = b.ledger()?.0.query_row(
        "SELECT count(*) FROM runtime_jobs j JOIN runs r ON r.name=j.last_name
         WHERE j.removed AND j.revision <> json_extract(r.request,'$.revisionId')",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(strange, 0);
    Ok(())
}

#[test]
fn a_store_from_before_all_of_this_needs_no_migration() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = revision(root.path(), "a", &reader())?;
    let b = revision(root.path(), "b", &reader())?;
    // Exactly what 0.0.19 creates and writes.
    let db = a.ledger()?;
    db.0.execute_batch(
        "CREATE TABLE runtime_jobs (
            id TEXT PRIMARY KEY, revision TEXT NOT NULL, handoffs INTEGER NOT NULL,
            definition TEXT NOT NULL, created_ms INTEGER NOT NULL,
            occurrence INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
            last_name TEXT UNIQUE REFERENCES runs(name), due_ms INTEGER,
            poll_ms INTEGER NOT NULL DEFAULT 0,
            removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
            CHECK ((last_name IS NULL) = (occurrence = 0 AND attempt = 0)),
            CHECK (removed = 0 OR due_ms IS NULL)
        ) STRICT;
        CREATE TRIGGER protect_runtime_jobs BEFORE UPDATE OF revision ON authority
            WHEN OLD.revision <> NEW.revision AND EXISTS(SELECT 1 FROM runtime_jobs WHERE due_ms IS NOT NULL)
            BEGIN SELECT RAISE(ABORT, 'remove scheduled runtime jobs before revision handoff'); END;",
    )?;
    let definition = r#"{"activity":"read","input":null,"at":100,"every":1000,"retry":null}"#;
    for (key, removed) in [("page:42", false), ("removed", true)] {
        db.0.execute(
            "INSERT INTO runtime_jobs(id, revision, handoffs, definition, created_ms, due_ms, removed)
             VALUES (?1, 'a', 0, ?2, 1, ?3, ?4)",
            rusqlite::params![
                jobs::id(&a.host.identity(), key)?,
                definition,
                (!removed).then_some(100),
                removed
            ],
        )?;
    }
    let job = Job::new("read", Value::Null).at(100).every(1000);
    assert_eq!(serde_json::to_string(&job)?, definition);
    assert_eq!(a.put("page:42", job.clone())?.generation, 1);
    refused(a.put("removed", job.clone()), &["Jobs::replace"]);
    a.pause(0)?;
    assert_eq!(b.take_over(&a, 1)?["carriedJobs"], 1);
    b.work(100, Some(completed()))?;
    b.replace("removed", 1, job)?;
    assert_eq!(b.status()?.due_at_unix_ms, Some(1100));
    Ok(())
}
