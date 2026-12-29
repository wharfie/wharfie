//! A schedule that keeps failing under a healthy worker, as an operator or a
//! monitor sees it.
use super::support::{Resident, Sandbox, wait};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const DAY: i64 = 86_400_000;

fn sandbox() -> Result<Sandbox> {
    Sandbox::new(env!("CARGO_BIN_EXE_recurring"))
}

impl Sandbox {
    fn schedules(&self) -> Result<Connection> {
        let store = Connection::open(self.path("wharfie/app-recurring.sqlite3"))?;
        store.busy_timeout(Duration::from_secs(20))?;
        Ok(store)
    }

    /// Start both calendars and let each catch up on the current minute.
    fn caught_up(&self) -> Result<Resident> {
        // That minute must not begin while the first worker is there.
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() % 60;
        if now >= 45 {
            thread::sleep(Duration::from_secs(61 - now));
        }
        let first = self.worker(&[])?;
        self.settled(|_| true)?;
        self.drain(first, "1")?;
        self.schedules()?.execute(
            "UPDATE schedule_cursors SET boundary_ms=boundary_ms-?1, horizon_ms=horizon_ms-?1,
                 observed_ms=observed_ms-?1",
            [DAY],
        )?;
        self.worker(&[])
    }

    /// Wait until no activity runs, so that a crash interrupts none.
    fn idle(&self) -> Result<()> {
        wait(|| {
            Ok(self.health("failing")?["running"] == 0 && self.health("steady")?["running"] == 0)
        })
    }

    fn health(&self, id: &str) -> Result<Value> {
        let status = self.call(&["trigger-status", "--schedule", id])?;
        Ok(status["schedules"][0]["health"].clone())
    }

    /// Wait until both schedules are there and `failing` looks like this.
    fn settled(&self, done: impl Fn(&Value) -> bool) -> Result<Value> {
        let started = Instant::now();
        loop {
            // Before the worker has bound them there may be no store at all.
            if let Ok(health) = self.health("failing")
                && done(&health)
            {
                return Ok(health);
            }
            ensure!(started.elapsed() < Duration::from_secs(150), "timed out");
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// The exit code of a check, and its issues.
    fn check(&self, options: &[&str]) -> Result<(Option<i32>, Value)> {
        let args = [&["trigger-status"], options].concat();
        let output = self.command(&args).output()?;
        let status: Value = serde_json::from_slice(&output.stdout)
            .with_context(|| format!("{args:?}: {output:?}"))?;
        Ok((output.status.code(), status["check"]["issues"].clone()))
    }

    fn doctor(&self) -> Result<Value> {
        self.call(&["doctor", "--require-worker"])
    }
}

#[test]
fn a_failing_schedule_fails_its_check_but_not_the_doctor() -> Result<()> {
    let app = sandbox()?;
    fs::write(app.path("failing.broken"), "")?;
    let worker = app.caught_up()?;
    let failing = app.settled(|health| health["consecutiveFailures"] == 1)?;
    assert_eq!(
        failing["lastTerminal"]["errorCategory"], "activity-failed",
        "{failing}"
    );
    assert_eq!(failing["lastSuccess"], Value::Null);
    app.idle()?;
    assert!(app.health("steady")?["lastSuccess"].is_number());

    let strict = ["--max-consecutive-failures", "1"];
    let (code, issues) = app.check(&strict)?;
    assert_eq!(code, Some(2));
    assert_eq!(issues[0]["code"], "consecutive-failures");
    assert_eq!(issues[0]["scheduleId"], "failing");
    assert_eq!(issues.as_array().map(Vec::len), Some(1));
    let alone = [&strict[..], &["--schedule", "steady"]].concat();
    assert_eq!(app.check(&alone)?, (Some(0), json!([])));
    assert_eq!(app.doctor()?["healthy"], true);
    // Without a threshold there is nothing to fail, and no check.
    assert!(app.call(&["trigger-status"])?.get("check").is_none());

    let human = [&strict[..], &["--human"]].concat();
    let output = app.command(&["trigger-status"]).args(&human).output()?;
    assert_eq!(output.status.code(), Some(2));
    let text = String::from_utf8(output.stdout)?;
    for line in [
        "failing: failed\n",
        "FAILED (activity-failed) at ",
        "steady: succeeded\n",
        "ISSUE failing: consecutive-failures\n",
    ] {
        assert!(text.contains(line), "{text}");
    }
    let json = app.call(&["trigger-status"])?.to_string();
    for private in ["upstream-gone", "secret-host"] {
        assert!(!text.contains(private) && !json.contains(private));
    }
    let (_, error) = app.refused(&["trigger-status", "--schedule", "other"])?;
    assert!(error.contains("no worker has observed"), "{error}");
    app.drain(worker, "2")
}

#[test]
#[ignore = "waits for three minutes to come"]
fn a_live_schedule_trips_its_threshold_until_it_recovers() -> Result<()> {
    let app = sandbox()?;
    let mut second = app.caught_up()?;
    let first = app.settled(|health| health["lastSuccess"].is_number())?;
    fs::write(app.path("failing.broken"), "")?;
    let two = ["--max-consecutive-failures", "2"];
    app.settled(|health| health["consecutiveFailures"] == 1)?;
    assert_eq!(app.check(&two)?, (Some(0), json!([])));

    // The count doesn't begin again with another worker.
    app.idle()?;
    second.crash()?;
    let third = app.worker(&["--takeover", "2"])?;
    let failing = app.settled(|health| health["consecutiveFailures"] == 2)?;
    app.idle()?;
    assert_eq!(failing["lastSuccess"], first["lastSuccess"]);
    assert!(failing["lastDue"].as_u64() > first["lastDue"].as_u64());
    let (code, issues) = app.check(&two)?;
    assert_eq!(
        (code, &issues[0]["scheduleId"]),
        (Some(2), &json!("failing"))
    );
    assert_eq!(issues.as_array().map(Vec::len), Some(1), "{issues}");
    assert_eq!(app.doctor()?["healthy"], true);
    app.drain(third, "3")?;

    // Pretend that the only success is old, and prune it.
    let name = first["lastTerminal"]["name"].as_str().context("name")?;
    app.schedules()?.execute(
        "UPDATE events SET observed_ms=observed_ms-?1 WHERE name=?2",
        rusqlite::params![2 * DAY, name],
    )?;
    assert_eq!(app.call(&["prune", "--older-than", "1d"])?["removed"], 1);
    let pruned = app.health("failing")?;
    assert_eq!(pruned["lastSuccess"], Value::Null);
    assert_eq!(pruned["coverage"]["lastSuccessKnown"], false);
    assert_eq!(app.check(&two)?.0, Some(2));
    let (code, issues) = app.check(&["--max-consecutive-failures", "9"])?;
    assert_eq!(code, Some(2));
    assert_eq!(issues[0]["code"], "consecutive-failures-unknown");

    fs::remove_file(app.path("failing.broken"))?;
    let fourth = app.worker(&[])?;
    let recovered = app.settled(|health| health["lastSuccess"].is_number())?;
    assert_eq!(recovered["consecutiveFailures"], 0);
    assert_eq!(recovered["recent"]["failed"], 2);
    let both = [&two[..], &["--max-success-age", "24h"]].concat();
    assert_eq!(app.check(&both)?, (Some(0), json!([])));
    app.drain(fourth, "4")
}
