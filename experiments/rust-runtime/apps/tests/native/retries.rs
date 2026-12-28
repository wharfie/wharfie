//! Attempts that end without a known outcome, and are repeated only where the
//! application allows it. Each writer refuses to run beside another one.
use super::support::{Resident, Sandbox, ended, wait};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    process::{Command, Output, Stdio},
    thread,
    time::Duration,
};

const DAY: i64 = 86_400_000;

/// One physical start of an activity.
struct Visit {
    what: String,
    pid: String,
    at: u64,
}

fn sandbox() -> Result<Sandbox> {
    Sandbox::new(env!("CARGO_BIN_EXE_repeatable"))
}

impl Sandbox {
    fn started(&self) -> Vec<Visit> {
        let visits = fs::read_to_string(self.path("visits")).unwrap_or_default();
        // The activity may still be appending the last record.
        let visits = visits.split_inclusive('\n').filter_map(|record| {
            let line = record.strip_suffix('\n')?;
            let fields: Vec<_> = line.split(' ').collect();
            Some(Visit {
                what: fields[..2].join(" "),
                pid: fields[2].into(),
                at: fields[3].parse().unwrap(),
            })
        });
        visits.collect()
    }

    fn order(&self) -> Vec<String> {
        self.started().into_iter().map(|visit| visit.what).collect()
    }

    fn entered(&self, count: usize) -> Result<String> {
        wait(|| Ok(self.started().len() >= count))?;
        Ok(self.started().swap_remove(count - 1).pid)
    }

    /// Like `until`, but an uncertain run can go on.
    fn eventually(&self, name: &str, done: impl Fn(&Value) -> bool) -> Result<Value> {
        let mut run = Value::Null;
        wait(|| {
            run = self.inspect(name)?;
            Ok(done(&run))
        })
        .with_context(|| format!("{name}: {run}"))?;
        Ok(run)
    }

    fn completed(&self, name: &str) -> Result<Value> {
        self.eventually(name, |run| run["status"] == "COMPLETED")
    }

    fn service(&self, epoch: u64) -> Result<Resident> {
        let mut command = self.command(&["service", "run"]);
        command.stdout(Stdio::null()).stderr(Stdio::inherit());
        let service = Resident(command.spawn()?);
        wait(|| {
            let status = self.command(&["worker-status"]).output()?;
            let status: Value = serde_json::from_slice(&status.stdout).unwrap_or_default();
            Ok(status["epoch"] == epoch && status["status"] == "RUNNING")
        })?;
        Ok(service)
    }

    fn put_retry(&self, key: &str, activity: &str, input: Value, attempts: u32) -> Result<Output> {
        Ok(Command::new(&self.program)
            .env_clear()
            .env("WHARFIE_DATA_ROOT", self.root.path())
            .args([key, activity, &input.to_string()])
            .args([&attempts.to_string(), "300"])
            .output()?)
    }
}

fn kill(pid: &str) -> Result<()> {
    let status = Command::new("kill").args(["-KILL", pid]).status()?;
    ensure!(status.success(), "no process {pid}");
    wait(|| ended(pid))
}

#[test]
fn a_killed_writer_is_repeated_alone_and_its_page_is_then_verified() -> Result<()> {
    let app = sandbox()?;
    app.start("page", "publish", json!({"name": "a", "fates": ["hang"]}))?;
    let mut first = app.worker(&["--concurrency", "2"])?;
    let pid = app.entered(1)?;
    app.start("other", "import", json!({"name": "b"}))?;
    first.crash()?;
    let transcript = app.transcript()?;
    let second = app.worker(&["--takeover", "1", "--concurrency", "2"])?;
    let lost = app.eventually("page", |run| run["status"] == "UNCERTAIN")?;
    assert_eq!(lost["holdsWriterGroup"], true);
    let due = lost["retryAtUnixMs"].as_u64().context("no retry")?;

    // The backoff is over, but the writer has outlived its worker.
    thread::sleep(Duration::from_millis(1500));
    assert!(!ended(&pid)?);
    assert_eq!(app.inspect("page")?, lost);
    assert_eq!(app.inspect("other")?["eventCount"], 0);
    kill(&pid)?;

    let page = app.completed("page")?;
    assert_eq!(page["interruptedAttempts"], 1);
    assert_eq!(page["completedActivities"], 2);
    assert!(page.get("retryAtUnixMs").is_none());
    let intact = json!({"name": "a", "intact": true});
    assert_eq!(app.output("page")?, intact);
    app.until("other", "COMPLETED")?;
    let order = app.order();
    assert_eq!(order[..2], ["replace a", "replace a"]);
    assert_eq!(order.len(), 4, "{order:?}");
    assert!(app.started()[1].at >= due);

    // Repeating the request reads the result, and only that.
    app.start("page", "publish", json!({"name": "a", "fates": ["hang"]}))?;
    assert_eq!(app.output("page")?, intact);
    assert_eq!(app.order(), order);
    app.drain(second, "2")?;
    // A crash can also leave its scratch directory. Only the interrupted
    // attempt should have retained a transcript.
    assert_eq!(app.transcript()?, transcript);
    Ok(())
}

#[test]
fn a_restarted_service_completes_a_coalesced_schedule_and_moves_on() -> Result<()> {
    let app = sandbox()?;
    let mut first = app.service(1)?;
    // RUNNING is published before the service finishes binding its triggers.
    wait(|| Ok(app.call(&["trigger-status"])?["schedules"][0]["scheduleId"] == "daily"))?;
    first.crash()?;
    let store = Connection::open(app.path("wharfie/app-repeatable.sqlite3"))?;
    store.execute(
        "UPDATE schedule_cursors SET boundary_ms=boundary_ms-?1, horizon_ms=horizon_ms-?1,
             observed_ms=observed_ms-?1",
        [DAY],
    )?;
    let mut second = app.service(2)?;
    let pid = app.entered(1)?;
    second.crash()?;
    kill(&pid)?;

    // The service recovers without an operator, and so does the schedule.
    let third = app.service(3)?;
    let schedule =
        || Ok::<_, anyhow::Error>(app.call(&["trigger-status"])?["schedules"][0].clone());
    let latest = schedule()?["latest"].clone();
    let name = latest["name"].as_str().context("name")?;
    assert_eq!(app.completed(name)?["interruptedAttempts"], 1);
    assert_eq!(app.output(name)?["intact"], true);
    wait(|| Ok(schedule()?["horizon"].as_i64() > latest["scheduledAt"].as_i64()))?;
    assert_eq!(
        app.order(),
        ["replace daily", "replace daily", "verify daily"]
    );
    app.drain(third, "3")
}

#[test]
fn the_last_attempt_leaves_its_outcome_and_its_group_to_the_operator() -> Result<()> {
    let app = sandbox()?;
    let fates = json!(["exit", "exit", "exit"]);
    app.start("page", "publish", json!({"name": "a", "fates": fates}))?;
    let worker = app.worker(&[])?;
    app.entered(1)?;
    app.start("other", "import", json!({"name": "b"}))?;
    let lost = app.eventually("page", |run| {
        run["interruptedAttempts"] == 2 && run["status"] == "UNCERTAIN"
    })?;
    assert!(lost.get("retryAtUnixMs").is_none());
    thread::sleep(Duration::from_millis(1000));
    assert_eq!(app.inspect("page")?, lost);
    assert_eq!(lost["holdsWriterGroup"], true);
    assert_eq!(app.inspect("other")?["eventCount"], 0);
    let visits = app.started();
    assert_eq!(visits.len(), 3);
    for pair in visits.windows(2) {
        assert!(pair[1].at - pair[0].at >= 300, "there was no backoff");
    }
    app.drain(worker, "1")?;

    let file = app.path("decision.json");
    let decision = json!({
        "runId": lost["runId"], "expectedVersion": lost["eventCount"],
        "attemptId": lost["attemptId"], "uncertaintyEventId": lost["uncertaintyEventId"],
        "requestId": "review", "effectCheckRef": "check", "reason": "Checked the page",
    });
    fs::write(&file, decision.to_string())?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
    let retired = app.call(&[
        "retire-unknown",
        "--name",
        "page",
        "--decision-file",
        file.to_str().context("path")?,
        "--confirm-runner-stopped",
        "--confirm-helpers-stopped",
        "--confirm-no-transcript",
    ])?;
    assert_eq!(retired["view"]["status"], "RETIRED_UNKNOWN");
    let worker = app.worker(&[])?;
    app.until("other", "COMPLETED")?;
    assert_eq!(app.order().len(), 4, "a retired step was repeated");
    app.drain(worker, "2")
}

#[test]
fn nothing_repeats_a_writer_without_permission_or_after_a_cancellation() -> Result<()> {
    let app = sandbox()?;
    let exit = json!({"name": "a", "fates": ["exit"]});
    app.start("strict", "import", exit.clone())?;
    let mut worker = app.worker(&[])?;
    let strict = app.until("strict", "UNCERTAIN")?;
    assert!(strict.get("retryAtUnixMs").is_none());
    worker.crash()?;
    let worker = app.worker(&["--takeover", "1"])?;
    thread::sleep(Duration::from_millis(1000));
    assert_eq!(app.inspect("strict")?["eventCount"], strict["eventCount"]);
    assert_eq!(app.order(), ["append a"]);
    app.drain(worker, "2")?;

    let app = sandbox()?;
    app.start("later", "publish-later", exit)?;
    let worker = app.worker(&[])?;
    let later = app.until("later", "UNCERTAIN")?;
    let status = app.call(&["status"])?;
    let blocker = &status["work"]["blockers"][0];
    assert_eq!(blocker["retryAtUnixMs"], later["retryAtUnixMs"]);
    assert!(blocker["retryAtUnixMs"].is_u64());
    let cancelled = app.cancel("later")?;
    assert_eq!(cancelled["outcome"], "outcome-uncertain");
    assert!(cancelled["run"].get("retryAtUnixMs").is_none());
    assert_eq!(cancelled["run"]["holdsWriterGroup"], true);
    app.drain(worker, "1")
}

#[test]
fn a_foreground_run_leaves_its_retry_to_the_next_worker() -> Result<()> {
    let app = sandbox()?;
    let input = json!({"name": "a", "fates": ["exit"]}).to_string();
    let run = ["run", "--name", "page", "--workflow", "publish"];
    let (_, error) = app.refused(&[&run[..], &["--input", &input]].concat())?;
    assert!(error.contains("UNCERTAIN"), "{error}");
    assert!(app.inspect("page")?["retryAtUnixMs"].is_u64());
    let worker = app.worker(&[])?;
    app.completed("page")?;
    assert_eq!(app.order(), ["replace a", "replace a", "verify a"]);
    app.drain(worker, "2")
}

#[test]
fn a_writer_job_repeats_crashes_and_failures_within_its_limit() -> Result<()> {
    let app = sandbox()?;
    let put = |key: &str, input: Value, attempts| -> Result<Value> {
        let output = app.put_retry(key, "replace", input, attempts)?;
        ensure!(output.status.success(), "{output:?}");
        Ok(serde_json::from_slice(&output.stdout)?)
    };
    let mixed = || json!({"name": "a", "fates": ["hang", "fail"]});
    let job = put("mixed", mixed(), 3)?;
    let id = job["id"].as_str().context("ID")?;
    let mut first = app.worker(&[])?;
    let pid = app.entered(1)?;
    app.start("other", "import", json!({"name": "b", "fates": ["exit"]}))?;
    first.crash()?;
    let second = app.worker(&["--takeover", "1"])?;
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(app.inspect(&format!("{id}-1-1"))?["status"], "UNCERTAIN");
    assert_eq!(app.order(), ["replace a"]);
    kill(&pid)?;
    app.eventually(&format!("{id}-1-1"), |run| {
        run["status"] == "RETIRED_UNKNOWN"
    })?;
    // A failure is known, so the group is free until the third attempt. The
    // other writer takes it, and keeps it once its own outcome is lost.
    app.until(&format!("{id}-1-2"), "FAILED")?;
    app.until("other", "UNCERTAIN")?;
    // The next attempt doesn't exist until its backoff expires.
    let third = format!("{id}-1-3");
    wait(|| {
        let output = app.command(&["inspect", "--name", &third]).output()?;
        Ok(output.status.success())
    })?;
    assert_eq!(app.inspect(&third)?["status"], "READY");
    assert_eq!(app.order(), ["replace a", "replace a", "append b"]);
    app.drain(second, "2")?;

    let app = sandbox()?;
    let lost = json!({"name": "a", "fates": ["exit", "exit", "exit"]});
    let output = app.put_retry("lost", "replace", lost, 2)?;
    ensure!(output.status.success(), "{output:?}");
    let job: Value = serde_json::from_slice(&output.stdout)?;
    let last = format!("{}-1-2", job["id"].as_str().context("ID")?);
    let worker = app.worker(&[])?;
    wait(|| {
        let run = app.command(&["inspect", "--name", &last]).output()?;
        let run: Value = serde_json::from_slice(&run.stdout).unwrap_or_default();
        Ok(run["status"] == "UNCERTAIN")
    })?;
    thread::sleep(Duration::from_millis(1000));
    assert_eq!(app.started().len(), 2);
    assert_eq!(app.inspect(&last)?["holdsWriterGroup"], true);
    let jobs = app.call(&["jobs"])?;
    assert_eq!(jobs["items"][0]["dueAtUnixMs"], Value::Null);
    app.drain(worker, "1")
}

#[test]
fn a_refused_direct_start_retains_nothing() -> Result<()> {
    let app = sandbox()?;
    let request = ["--name", "private-name", "--activity", "verify"];
    let request = [&request[..], &["--input", "\"private-input\""]].concat();
    for command in ["run", "submit"] {
        let (stdout, stderr) = app.refused(&[&[command][..], &request].concat())?;
        assert!(stdout.is_empty());
        assert!(stderr.contains("activity verify runs only as a step of a workflow"));
        assert!(!stderr.contains("private"));
    }
    for (activity, reason) in [
        ("verify", "runs only as a step of a workflow"),
        ("append", "read-only or a repeatable writer"),
    ] {
        let input = json!({"name": "private-input"});
        let refused = app.put_retry("private-key", activity, input, 2)?;
        assert!(!refused.status.success());
        let stderr = String::from_utf8(refused.stderr)?;
        assert!(stderr.contains(reason), "{stderr}");
    }
    assert!(!app.path("wharfie").exists());

    let input = json!({"name": "a"}).to_string();
    let run = ["run", "--name", "page", "--workflow", "publish"];
    let run = [&run[..], &["--input", &input]].concat();
    let done = app.call(&run)?;
    assert_eq!(done["output"], json!({"name": "a", "intact": true}));
    assert_eq!(app.call(&run)?, done);
    assert_eq!(app.order(), ["replace a", "verify a"]);
    Ok(())
}
