use super::support::{Resident, Sandbox, wait};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::process::{Command, Output};

impl Sandbox {
    /// Run the application's own CLI, not the operator.
    fn cli(&self, args: &[&str]) -> Result<Output> {
        Ok(Command::new(&self.program)
            .env_clear()
            .env("WHARFIE_DATA_ROOT", self.root.path())
            .args(args)
            .output()?)
    }

    pub(super) fn submit(&self, args: &[&str]) -> Result<Value> {
        let reply = self.cli(args)?;
        ensure!(reply.status.success(), "{args:?}: {reply:?}");
        Ok(serde_json::from_slice(&reply.stdout)?)
    }

    fn job(&self, id: &str) -> Result<Value> {
        let page = self.call(&["jobs"])?;
        let items = page["items"].as_array().context("items")?;
        let job = items.iter().find(|job| job["id"] == id);
        Ok(job.context("missing job")?.clone())
    }

    /// Wait until a worker admits this run of a job and brings it there.
    fn ran(&self, id: &str, run: &str, status: &str) -> Result<Value> {
        let name = format!("{id}-{run}");
        wait(|| Ok(self.job(id)?["lastRun"]["name"] == name.as_str()))?;
        self.until(&name, status)
    }

    fn stop(&self, worker: Resident) -> Result<()> {
        let epoch = self.call(&["worker-status"])?["epoch"].to_string();
        self.drain(worker, &epoch)
    }

    fn hand_off(&self, version: &str, from: &str) -> Result<Value> {
        let args = ["admission", "handoff", "--from-revision", from];
        self.call(&[&args[..], &["--if-version", version]].concat())
    }
}

#[test]
fn cli_and_fenced_activity_admit_jobs_without_spawning_an_operator() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let put = || app.submit(&["private-page"]);
    let accepted = put()?;
    assert_eq!(put()?, accepted);
    let id = accepted["id"].as_str().unwrap();
    let producer = |activity: &str| {
        app.command(&[
            "run",
            "--name",
            activity,
            "--activity",
            activity,
            "--input",
            r#"{"schedule":"from-handler","value":42}"#,
        ])
        .output()
    };
    let refused = producer("read")?;
    assert!(!refused.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&refused.stdout)?["error"]["code"],
        "schedule"
    );
    let receipt = producer("save")?;
    ensure!(receipt.status.success(), "{receipt:?}");
    let output = serde_json::from_slice::<Value>(&receipt.stdout)?;
    let child = format!("{}-1-1", output["output"].as_str().unwrap());
    let worker = app.worker(&[])?;
    wait(|| Ok(put()?["attempt"] == 2))?;
    let second = format!("{id}-1-2");
    app.until(&second, "UNCERTAIN")?;
    assert_eq!(
        app.inspect(&format!("{id}-1-1"))?["status"],
        "RETIRED_UNKNOWN"
    );
    app.until(&child, "COMPLETED")?;
    assert_eq!(app.output(&child)?, 42);
    app.drain(worker, "3")?;
    let page = app.call(&["jobs"])?;
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    assert!(!page.to_string().contains("private-page"));
    let removed = app.call(&["remove-job", "--id", id])?;
    assert_eq!(removed["removed"], true);
    let refused = app.cli(&["private-page"])?;
    assert!(!refused.status.success());
    let reason = String::from_utf8(refused.stderr)?;
    assert!(reason.contains("Jobs::replace"), "{reason}");
    let job = r#"{"activity":"read","input":42}"#;
    // Its last attempt was lost, and nobody has settled that.
    assert!(!app.cli(&["private-page", job, "1"])?.status.success());

    // The other one completed. A lost reply starts nothing twice.
    let id = output["output"].as_str().unwrap();
    app.call(&["remove-job", "--id", id])?;
    let next = app.submit(&["from-handler", job, "1"])?;
    assert_eq!(next["generation"], 2);
    assert_eq!(app.submit(&["from-handler", job, "1"])?, next);
    let worker = app.worker(&["--concurrency", "1"])?;
    app.ran(next["id"].as_str().unwrap(), "1-1", "COMPLETED")?;
    assert_eq!(app.output(&child)?, 42);
    app.stop(worker)
}

#[test]
fn a_recurring_read_goes_on_in_the_next_release_and_after_rollback() -> Result<()> {
    let (v1, v2) = (
        env!("CARGO_BIN_EXE_writers"),
        env!("CARGO_BIN_EXE_writers-v2"),
    );
    let mut app = Sandbox::new(v1)?;
    let job = json!({"activity":"read", "input":7, "every":3_600_000}).to_string();
    let id = app.submit(&["page", &job])?["id"].clone();
    let id = id.as_str().context("id")?;
    let worker = app.worker(&[])?;
    app.ran(id, "1-1", "COMPLETED")?;
    let later = json!({"activity":"save", "input":1, "at":4_000_000_000_000_u64});
    let pending = app.submit(&["later", &later.to_string()])?["id"].clone();
    let pending = pending.as_str().context("id")?;
    app.call(&["admission", "pause", "--if-version", "0"])?;
    app.stop(worker)?;

    // Both releases report the pending write, and only its removal helps.
    let kept = app.job(id)?;
    let old = app.call(&["admission", "status"])?;
    let old = old["revisionId"].as_str().context("revision")?;
    for program in [v1, v2] {
        app.program = program.into();
        let quiescence = app.call(&["admission", "status"])?["quiescence"].clone();
        assert_eq!(quiescence["readyForHandoff"], false);
        assert_eq!(quiescence["scheduledJobs"], 2);
        assert_eq!(quiescence["blockedJobs"], 1);
        assert_eq!(quiescence["jobBlockers"][0]["id"], pending);
    }
    let handoff = ["admission", "handoff", "--from-revision", old];
    let (_, error) = app.refused(&[&handoff[..], &["--if-version", "1"]].concat())?;
    assert!(
        error.contains(pending) && error.contains("one-shot"),
        "{error}"
    );
    app.program = v1.into();
    app.call(&["remove-job", "--id", pending])?;

    app.program = v2.into();
    assert_eq!(app.hand_off("1", old)?["carriedJobs"], 1);
    let carried = app.job(id)?;
    assert_ne!(carried["revisionId"], old);
    for field in [
        "generation",
        "occurrence",
        "attempt",
        "dueAtUnixMs",
        "lastRun",
    ] {
        assert_eq!(carried[field], kept[field], "{field}");
    }
    assert_eq!(app.submit(&["page", &job])?, carried);

    // Let the hour pass. The next worker catches up once, with its own code.
    let run = |app: &Sandbox, occurrence: u32| -> Result<Value> {
        let store = rusqlite::Connection::open(app.path("wharfie/app-writers.sqlite3"))?;
        for (table, column) in [("events", "observed_ms"), ("runtime_jobs", "due_ms")] {
            store.execute(
                &format!("UPDATE {table} SET {column}={column}-3600000 WHERE {column} IS NOT NULL"),
                [],
            )?;
        }
        let worker = app.worker(&[])?;
        let name = app.ran(id, &format!("{occurrence}-1"), "COMPLETED")?["name"].clone();
        app.stop(worker)?;
        app.output(name.as_str().context("name")?)
    };
    assert_eq!(run(&app, 2)?, json!({"release":"v2", "input":7}));
    let new = app.call(&["admission", "pause", "--if-version", "2"])?["revisionId"].clone();
    app.program = v1.into();
    assert_eq!(
        app.hand_off("3", new.as_str().context("revision")?)?["carriedJobs"],
        1
    );
    assert_eq!(run(&app, 3)?, 7);
    assert_eq!(app.inspect(&format!("{id}-2-1"))?["revisionId"], new);
    Ok(())
}

#[test]
fn a_job_limit_interrupts_every_attempt_but_repeats_only_reads() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let submit = |activity: &str, listens: bool, retry: Value| -> Result<String> {
        let input = json!({"wait":app.path("never"), "listens":listens});
        let job = json!({"activity":activity, "input":input, "retry":retry, "timeout":300});
        let status = app.submit(&[activity, &job.to_string()])?;
        Ok(status["id"].as_str().context("id")?.to_owned())
    };
    let read = submit("read", true, json!([2, 50]))?;
    let write = submit("save", true, Value::Null)?;
    // This one doesn't listen, so it is killed and its outcome is unknown.
    let deaf = submit("compact", false, Value::Null)?;
    let worker = app.worker(&[])?;
    wait(|| Ok(app.job(&read)?["attempt"] == 2))?;
    let mut deadlines = Vec::new();
    for name in [
        format!("{read}-1-1"),
        format!("{read}-1-2"),
        format!("{write}-1-1"),
    ] {
        let run = app.until(&name, "FAILED")?;
        assert_eq!(run["terminalType"], "deadline-exceeded");
        deadlines.push(run["deadlineUnixMs"].as_u64().context("deadline")?);
    }
    // The first one ended after its deadline. Then came the backoff.
    assert!(deadlines[1] >= deadlines[0] + 50 + 300, "{deadlines:?}");
    app.ran(&deaf, "1-1", "UNCERTAIN")?;
    app.stop(worker)?;
    for id in [&write, &deaf] {
        let job = app.job(id)?;
        assert_eq!(
            (&job["attempt"], &job["dueAtUnixMs"]),
            (&json!(1), &Value::Null)
        );
    }
    assert_eq!(app.job(&deaf)?["lastRun"]["holdsWriterGroup"], true);
    Ok(())
}
