//! Deadlines, cancellation and the end of an activity whose resident is gone.
use crate::{
    TYPED,
    support::{Gate, Resident, Sandbox, ended, logged, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

fn now_ms() -> Result<u64> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?;
    Ok(now.as_millis().try_into()?)
}

/// Whether the transcript already ends with this kind of reply.
fn replied(transcript: &Path, kind: &str) -> Result<bool> {
    let text = fs::read(transcript)?;
    let kind = format!("\"type\":\"{kind}\"");
    Ok(text.windows(kind.len()).any(|text| text == kind.as_bytes()))
}

impl Sandbox {
    /// Processes with this data root in their arguments, which only a guard has.
    fn guards(&self) -> Result<usize> {
        let root = self.root.path().canonicalize()?;
        let root = root.to_str().context("UTF-8")?;
        let ps = Command::new("ps").args(["-axww", "-o", "args="]).output()?;
        let text = String::from_utf8_lossy(&ps.stdout).into_owned();
        Ok(text.lines().filter(|line| line.contains(root)).count())
    }

    fn settled_by_transcript(&self, name: &str) -> Result<Value> {
        let decision = self.reconcile(name, &self.transcript()?).output()?;
        ensure!(decision.status.success(), "{decision:?}");
        Ok(serde_json::from_slice::<Value>(&decision.stdout)?["run"].take())
    }

    /// The transcript once the activity has logged this field.
    fn logs(&self, field: &str) -> Result<std::path::PathBuf> {
        wait(|| {
            Ok(self
                .transcript()
                .is_ok_and(|path| logged(&path, field).is_ok()))
        })?;
        self.transcript()
    }
}

#[test]
fn a_run_that_waits_is_cancelled_at_once_and_only_once() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    for (name, workflow) in [
        ("ready", "fixed"),
        ("timer", "later"),
        ("signal", "approval"),
    ] {
        let before = app.start(name, workflow, Value::Null)?;
        // Nobody has to be running for this.
        let receipt = app.cancel(name)?;
        assert_eq!(receipt["outcome"], "cancelled");
        assert_eq!(receipt["changed"], true);
        assert_eq!(receipt["run"]["status"], "CANCELLED");
        assert_eq!(receipt["run"]["cancellationRequest"]["requestId"], "stop");
        let retained = app.inspect(name)?;
        assert_eq!(retained, receipt["run"]);

        let again = app.cancel(name)?;
        assert_eq!(again["changed"], false);
        assert_eq!(again["run"], retained);
        let other = app.call(&["cancel", "--name", name, "--request-id", "other"])?;
        assert_eq!(other["run"], retained, "the first request counts");
        let replay = app.start(name, workflow, Value::Null)?;
        assert_eq!(
            (&replay["status"], &replay["runId"]),
            (&json!("CANCELLED"), &before["runId"])
        );
        app.refused(&["output", "--name", name])?;
    }
    let late = ["signal", "--name", "signal", "--signal", "approve"];
    let late = [&late[..], &["--delivery-id", "late", "--payload", "1"]].concat();
    let (receipt, _) = app.refused(&late)?;
    assert!(receipt.contains("late-signal"), "{receipt}");
    assert!(
        app.refused(&["cancel", "--name", "missing", "--request-id", "x"])?
            .1
            .contains("unknown run")
    );

    let worker = app.worker(&[])?;
    app.start("next", "fixed", Value::Null)?;
    app.until("next", "COMPLETED")?;
    let finished = app.cancel("next")?;
    assert_eq!(finished["outcome"], "terminal-authoritative");
    assert_eq!(finished["changed"], false);
    app.drain(worker, "1")?;
    for name in ["ready", "timer", "signal"] {
        assert_eq!(app.inspect(name)?["completedActivities"], 0);
    }
    Ok(())
}

#[test]
fn an_activity_that_stops_when_asked_cancels_its_run_even_during_a_drain() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "patient", gate.input("once"))?;
    let mut worker = app.worker(&[])?;
    gate.entered(1)?;
    let child = logged(&app.logs("pid")?, "child")?;
    app.call(&["worker-stop", "--epoch", "1"])?;
    let receipt = app.cancel("work")?;
    // The request alone says nothing about the activity.
    assert_eq!(receipt["run"]["status"], "STARTED");
    assert_eq!(receipt["outcome"], "cancellation-requested");
    assert!(worker.exit()?.success());

    let run = app.inspect("work")?;
    assert_eq!(run["status"], "CANCELLED");
    assert_eq!(
        (&run["step"], &run["logCount"]),
        (&json!("first"), &json!(2))
    );
    assert_eq!(run["completedActivities"], 0);
    let logs = app.call(&["logs", "--name", "work", "--confirm-sensitive-output"])?;
    assert_eq!(logs["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        app.attempts()?.len(),
        0,
        "a known outcome leaves no evidence"
    );
    // Before the outcome was committed, everything that it started was gone.
    assert!(ended(&child)?);
    assert_eq!(app.guards()?, 0);
    assert_eq!(gate.visits(), "once\n");
    Ok(())
}

#[test]
fn an_activity_that_ignores_an_interruption_is_stopped_but_stays_uncertain() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let hang = ["submit", "--name", "asked", "--activity", "probe"];
    app.call(&[&hang[..], &["--input", r#""hang""#]].concat())?;
    let worker = app.worker(&["--concurrency", "1"])?;
    let transcript = app.logs("child")?;
    let (pid, child) = (logged(&transcript, "pid")?, logged(&transcript, "child")?);
    let asked = Instant::now();
    app.cancel("asked")?;
    let run = app.until("asked", "UNCERTAIN")?;
    assert!(
        asked.elapsed() > Duration::from_secs(4),
        "no time to answer"
    );
    assert_eq!(run["cancellationRequest"]["requestId"], "stop");
    assert!(ended(&pid)? && ended(&child)?);

    // The same for a deadline, and the slot is free again.
    app.start("late", "overrun", json!("hang"))?;
    let late = app.until("late", "UNCERTAIN")?;
    let deadline = late["deadlineUnixMs"].as_u64().context("deadline")?;
    assert!(now_ms()? >= deadline + 4000);
    assert!(late.get("terminalType").is_none());
    app.start("next", "fixed", Value::Null)?;
    app.until("next", "COMPLETED")?;
    app.drain(worker, "1")?;

    // The logs from before don't tell what it did.
    let refused = app.reconcile("asked", &transcript).output()?;
    assert!(String::from_utf8(refused.stderr)?.contains("missing activity terminal"));
    assert_eq!(app.inspect("asked")?, run);
    Ok(())
}

#[test]
fn a_deadline_ends_the_run_without_starting_the_next_step() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    let before = now_ms()?;
    let input = gate.input("limited").to_string();
    let run = ["run", "--name", "work", "--workflow", "limited", "--input"];
    let (stdout, _) = app.refused(&[&run[..], &[&input]].concat())?;
    let output: Value = serde_json::from_str(&stdout)?;
    assert_eq!(output["status"], "FAILED");
    assert_eq!(output["terminalType"], "deadline-exceeded");
    assert_eq!(output["error"]["code"], "deadline-exceeded");
    let deadline = output["deadlineUnixMs"].as_u64().context("deadline")?;
    assert!(deadline >= before + 1500 && now_ms()? >= deadline);
    assert_eq!(output["completedActivities"], 0);
    let logs = app.call(&["logs", "--name", "work", "--confirm-sensitive-output"])?;
    assert_eq!(logs["items"].as_array().unwrap().len(), 2);
    assert_eq!(app.attempts()?.len(), 0);

    // One that finishes in time leaves its successor without a deadline.
    gate.release()?;
    let input = gate.input("quick").to_string();
    let run = ["run", "--name", "quick", "--workflow", "limited", "--input"];
    let quick = app.call(&[&run[..], &[&input]].concat())?;
    assert_eq!(quick["output"], "quick");
    assert!(quick.get("deadlineUnixMs").is_none());
    Ok(())
}

#[test]
fn a_foreground_run_notices_its_cancellation_and_releases_the_store() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    let input = gate.input("once").to_string();
    for (name, workflow, input, status) in [
        ("timer", "later", "null", "WAITING"),
        ("signal", "approval", "null", "SIGNAL_WAITING"),
        ("activity", "patient", &input, "STARTED"),
    ] {
        let run = ["run", "--name", name, "--workflow", workflow];
        let mut foreground = Resident(app.command(&run).args(["--input", input]).spawn()?);
        wait(|| Ok(app.inspect(name).is_ok_and(|run| run["status"] == status)))?;
        if status == "STARTED" {
            gate.entered(1)?;
        }
        app.cancel(name)?;
        assert_eq!(foreground.exit()?.code(), Some(1));
        let mut text = String::new();
        let stdout = foreground.0.stdout.as_mut().context("stdout")?;
        stdout.read_to_string(&mut text)?;
        let summary: Value = serde_json::from_str(&text)?;
        assert_eq!(summary["status"], "CANCELLED", "{name}");
        assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
    }
    Ok(())
}

#[test]
fn a_deadline_and_a_cancellation_also_reach_an_activity_without_a_resident() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("limited", "limited", gate.input("limited"))?;
    let mut first = app.worker(&[])?;
    let transcript = app.logs("pid")?;
    let child = logged(&transcript, "child")?;
    first.crash()?;
    assert_eq!(app.guards()?, 1);
    wait(|| replied(&transcript, "deadline-exceeded"))?;
    wait(|| Ok(app.guards()? == 0 && ended(&child)?))?;
    let second = app.worker(&["--takeover", "1"])?;
    app.until("limited", "UNCERTAIN")?;
    app.drain(second, "2")?;
    let run = app.settled_by_transcript("limited")?;
    assert_eq!(run["status"], "FAILED");
    assert_eq!(run["terminalType"], "deadline-exceeded");
    fs::remove_file(transcript)?;

    // This one has no deadline. The request is made while nobody owns it.
    app.start("asked", "patient", gate.input("asked"))?;
    let mut third = app.worker(&[])?;
    let transcript = app.logs("pid")?;
    let (pid, child) = (logged(&transcript, "pid")?, logged(&transcript, "child")?);
    third.crash()?;
    thread::sleep(Duration::from_millis(500));
    assert!(!ended(&pid)? && !ended(&child)?, "it may still finish");
    assert_eq!(app.cancel("asked")?["outcome"], "cancellation-requested");
    wait(|| replied(&transcript, "cancelled"))?;
    wait(|| Ok(app.guards()? == 0 && ended(&pid)? && ended(&child)?))?;
    let fourth = app.worker(&["--takeover", "3"])?;
    app.until("asked", "UNCERTAIN")?;
    app.drain(fourth, "4")?;
    assert_eq!(app.settled_by_transcript("asked")?["status"], "CANCELLED");
    assert_eq!(gate.visits(), "limited\nasked\n");
    Ok(())
}

#[test]
fn a_resident_killed_after_it_passed_on_a_cancellation_does_not_send_two() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let slow = ["submit", "--name", "slow", "--activity", "probe"];
    app.call(&[&slow[..], &["--input", r#""slow""#]].concat())?;
    let mut first = app.worker(&[])?;
    let transcript = app.logs("pid")?;
    app.cancel("slow")?;
    // The activity looks only every two seconds, so it hasn't answered yet.
    thread::sleep(Duration::from_millis(600));
    first.crash()?;
    wait(|| Ok(app.guards()? == 0))?;
    assert!(replied(&transcript, "cancelled")?, "it was confused");
    let second = app.worker(&["--takeover", "1"])?;
    app.until("slow", "UNCERTAIN")?;
    app.drain(second, "2")?;
    assert_eq!(app.settled_by_transcript("slow")?["status"], "CANCELLED");
    Ok(())
}

#[test]
fn a_guard_stops_what_ignores_it_and_survives_a_signal_to_the_group() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let hang = ["submit", "--name", "asked", "--activity", "probe"];
    app.call(&[&hang[..], &["--input", r#""hang""#]].concat())?;
    let mut first = app.worker(&[])?;
    let transcript = app.logs("child")?;
    let (pid, child) = (logged(&transcript, "pid")?, logged(&transcript, "child")?);
    first.crash()?;
    let second = app.worker(&["--takeover", "1"])?;
    app.until("asked", "UNCERTAIN")?;
    app.drain(second, "2")?;

    // Not even an operator who says so can settle it while it runs.
    let copy = app.path("copy");
    fs::copy(&transcript, &copy)?;
    let refused = app.reconcile("asked", &copy).output()?;
    let error = String::from_utf8(refused.stderr)?;
    assert!(error.contains("still running"), "{error}");

    let stopped = app.cancel("asked")?;
    assert_eq!(stopped["outcome"], "outcome-uncertain");
    assert_eq!(stopped["changed"], true);
    wait(|| Ok(ended(&pid)? && ended(&child)? && app.guards()? == 0))?;
    let refused = app.reconcile("asked", &copy).output()?;
    let error = String::from_utf8(refused.stderr)?;
    assert!(error.contains("missing activity terminal"), "{error}");

    // This signal ends the activity but neither its child nor its guard.
    let hang = ["submit", "--name", "signalled", "--activity", "probe"];
    app.call(&[&hang[..], &["--input", r#""hang""#]].concat())?;
    fs::remove_file(&transcript)?;
    let mut third = app.worker(&[])?;
    let transcript = app.logs("child")?;
    let (pid, child) = (logged(&transcript, "pid")?, logged(&transcript, "child")?);
    third.crash()?;
    let group = format!("-{pid}");
    let kill = Command::new("kill")
        .args(["-TERM", "--", &group])
        .status()?;
    ensure!(kill.success());
    wait(|| Ok(ended(&pid)? && ended(&child)? && app.guards()? == 0))
}

#[test]
fn a_repeated_decision_is_not_confused_by_the_next_step() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "twice", gate.input("once"))?;
    let mut first = app.worker(&[])?;
    let transcript = app.logs("pid")?;
    first.crash()?;
    gate.release()?;
    wait(|| Ok(app.guards()? == 0))?;
    fs::remove_file(gate.path("release"))?;
    let second = app.worker(&["--takeover", "1"])?;
    app.until("work", "UNCERTAIN")?;
    app.drain(second, "2")?;
    assert_eq!(app.settled_by_transcript("work")?["status"], "READY");

    // The reply was lost, and by now a worker runs the second step.
    let third = app.worker(&[])?;
    gate.entered(2)?;
    let again = app.reconcile("work", &transcript).output()?;
    assert!(again.status.success(), "{again:?}");
    let again: Value = serde_json::from_slice(&again.stdout)?;
    assert_eq!(
        (&again["changed"], &again["run"]["step"]),
        (&json!(false), &json!("second"))
    );
    gate.release()?;
    app.until("work", "COMPLETED")?;
    app.drain(third, "3")
}

#[test]
fn a_fenced_resident_still_passes_on_a_cancellation() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "patient", gate.input("once"))?;
    let mut old = Resident(app.command(&["worker"]).spawn()?);
    gate.entered(1)?;
    let new = app.worker(&["--takeover", "1"])?;
    app.until("work", "UNCERTAIN")?;
    assert_eq!(app.cancel("work")?["outcome"], "outcome-uncertain");
    assert!(!old.exit()?.success());
    let mut text = String::new();
    let stderr = old.0.stderr.as_mut().context("stderr")?;
    stderr.read_to_string(&mut text)?;
    assert!(text.contains("only waits for 1 running"), "{text}");
    // Only evidence can settle it, and the cancelled run has no next step.
    assert_eq!(app.inspect("work")?["status"], "UNCERTAIN");
    app.drain(new, "2")?;
    assert_eq!(app.settled_by_transcript("work")?["status"], "CANCELLED");
    Ok(())
}

#[test]
#[ignore = "takes longer than the 30 seconds that an activity once had"]
fn an_activity_without_a_deadline_may_take_as_long_as_it_needs() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "patient", gate.input("slow"))?;
    let worker = app.worker(&[])?;
    gate.entered(1)?;
    thread::sleep(Duration::from_secs(65));
    let run = app.inspect("work")?;
    assert_eq!(run["status"], "STARTED");
    assert!(run.get("deadlineUnixMs").is_none());
    gate.release()?;
    app.until("work", "COMPLETED")?;
    app.drain(worker, "1")
}
