#![cfg(any(wharfie_app = "workflow-crash-source", wharfie_app = "typed-workflows"))]

#[path = "daemon/effects.rs"]
mod effects;
mod support;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};
use support::{Resident, command};
use wait_timeout::ChildExt;

struct App(tempfile::TempDir);

fn response(output: Output, success: bool) -> Result<Value> {
    ensure!(
        output.status.success() == success,
        "unexpected {}: {} {}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

impl App {
    fn cmd(&self, args: &[&str]) -> Command {
        let mut cmd = command(self.0.path(), args[0]);
        cmd.args(&args[1..]).stderr(Stdio::piped());
        cmd
    }

    fn call(&self, args: &[&str]) -> Result<Value> {
        response(self.cmd(args).output()?, true)
    }

    fn start(&self, name: &str, workflow: &str, input: Value) -> Result<Value> {
        self.call(&[
            "start",
            "--name",
            name,
            "--workflow",
            workflow,
            "--input",
            &input.to_string(),
        ])
    }

    fn worker(&self, options: &[&str]) -> Result<Resident> {
        Ok(Resident(
            command(self.0.path(), "worker").args(options).spawn()?,
        ))
    }

    fn until(&self, name: &str, status: &str) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let state = self.call(&["inspect", "--name", name])?;
            if state["status"] == status {
                return Ok(state);
            }
            if Instant::now() >= deadline
                || matches!(
                    state["status"].as_str(),
                    Some("COMPLETED" | "FAILED" | "UNCERTAIN")
                )
            {
                bail!("expected {name} to reach {status}, got {state}");
            }
            thread::sleep(Duration::from_millis(40));
        }
    }

    fn drain(&self, worker: &mut Resident, epoch: &str) -> Result<()> {
        self.call(&["worker-stop", "--epoch", epoch])?;
        worker.finish()?;
        assert_eq!(self.call(&["worker-status"])?["status"], "IDLE");
        Ok(())
    }
}

impl Resident {
    fn crash(&mut self) -> Result<()> {
        self.0.kill()?;
        assert!(!self.0.wait()?.success());
        Ok(())
    }

    fn finish(&mut self) -> Result<()> {
        let status = self
            .0
            .wait_timeout(Duration::from_secs(10))?
            .context("resident did not exit")?;
        ensure!(status.success(), "resident exited with {status}");
        Ok(())
    }
}

#[cfg(wharfie_app = "workflow-crash-source")]
#[test]
fn timer_and_signal_survive_worker_crashes_without_repeating_physical_entries() -> Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let app = App(tempfile::tempdir()?);
    let marker = app.0.path().join("chain");
    let other = app.0.path().join("other");
    let input = json!({"markerPath":marker});
    let signal = |name, id, delivery, payload| {
        app.cmd(&[
            "signal",
            "--name",
            name,
            "--signal",
            id,
            "--delivery-id",
            delivery,
            "--payload",
            payload,
        ])
    };
    let early = || signal("chain", "continue", "before", "null");
    let queued = app.start("chain", "timer-signal-chain", input.clone())?;
    assert_eq!(queued["status"], "READY");
    assert_eq!(
        response(early().output()?, false)?["rejectionReason"],
        "early-signal"
    );

    let mut first = app.worker(&["--concurrency", "1"])?;
    let timer = app.until("chain", "WAITING")?;
    assert_eq!(timer["epoch"], 1);
    first.crash()?;
    assert_eq!(app.call(&["worker-status"])?["timers"], 1);
    let mut second = app.worker(&["--takeover", "1", "--concurrency", "1"])?;
    let waiting = app.until("chain", "SIGNAL_WAITING")?;
    let due = timer["dueAtUnixMs"].as_u64().context("missing deadline")?;
    assert!(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() >= u128::from(due));
    assert_eq!(waiting["epoch"], 2);
    assert_eq!(waiting["eventCount"], 5);
    assert_eq!(waiting["signalId"], "continue");
    let replay = response(early().output()?, false)?;
    assert_eq!(replay["reused"], true);
    assert_eq!(replay["rejectionReason"], "early-signal");
    let wrong = signal("chain", "wrong", "wrong", "null").output()?;
    assert_eq!(
        response(wrong, false)?["rejectionReason"],
        "unexpected-signal"
    );

    // The signal wait doesn't occupy the only activity slot.
    app.start("other", "crash-chain", json!({"markerPath":other}))?;
    app.until("other", "COMPLETED")?;
    assert_eq!(fs::read_to_string(other)?, "enter:0\nenter:1\n");
    assert_eq!(app.call(&["inspect", "--name", "chain"])?, waiting);
    assert_eq!(app.call(&["worker-status"])?["signals"], 1);
    println!("signal wait: {} KiB RSS, no children", second.idle_kib()?);
    second.crash()?;

    // Force the very last write to fail: neither the signal nor its successor
    // may be visible without the receipt, even when the worker is offline.
    let db = rusqlite::Connection::open(
        app.0
            .path()
            .join("rust-demo/app-workflow-crash-source.sqlite3"),
    )?;
    db.execute_batch(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON deliveries
         BEGIN SELECT RAISE(ABORT, 'receipt failed'); END;",
    )?;
    let payload = json!({"markerPath":marker,"stepIndex":7}).to_string();
    let delivery = || signal("chain", "continue", "go", &payload);
    assert!(!delivery().output()?.status.success());
    assert_eq!(app.call(&["inspect", "--name", "chain"])?, waiting);
    db.execute_batch("DROP TRIGGER fail_receipt")?;

    // Two senders race on the same delivery ID. Only one advances the cursor.
    let sender = delivery().spawn()?;
    let receipt = response(delivery().output()?, true)?;
    let duplicate = response(sender.wait_with_output()?, true)?;
    assert_ne!(receipt["reused"], duplicate["reused"]);
    for result in [&receipt, &duplicate] {
        assert_eq!(result["outcome"], "accepted");
        assert_eq!(result["signalWaitId"], waiting["signalWaitId"]);
        assert!(!result.to_string().contains("markerPath"));
    }
    for (target, value) in [("chain", "{}"), ("other", payload.as_str())] {
        let conflict = signal(target, "continue", "go", value).output()?;
        assert!(!conflict.status.success());
        assert!(String::from_utf8_lossy(&conflict.stderr).contains("delivery ID conflicts"));
    }
    assert_eq!(app.call(&["worker-status"])?["ready"], 1);

    let mut third = app.worker(&["--takeover", "2"])?;
    let finished = app.until("chain", "COMPLETED")?;
    assert_eq!(finished["epoch"], 3);
    assert_eq!(finished["eventCount"], 8);
    assert_eq!(
        app.call(&["output", "--name", "chain"])?["output"]["stepIndex"],
        8
    );
    assert_eq!(response(delivery().output()?, true)?["reused"], true);
    let late = signal("chain", "continue", "late", "null").output()?;
    assert_eq!(response(late, false)?["rejectionReason"], "late-signal");
    assert_eq!(app.start("chain", "timer-signal-chain", input)?, finished);
    assert!(
        !app.cmd(&["worker-stop", "--epoch", "2"])
            .output()?
            .status
            .success()
    );
    app.drain(&mut third, "3")?;
    assert_eq!(fs::read_to_string(marker)?, "enter:0\nenter:7\n");
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
fn wait_for_entries(app: &App, count: usize) -> Result<()> {
    let start = Instant::now();
    let path = app.0.path().join("visits");
    while fs::read_to_string(&path)
        .unwrap_or_default()
        .lines()
        .count()
        < count
    {
        ensure!(
            start.elapsed() < Duration::from_secs(15),
            "activities did not enter"
        );
        thread::sleep(Duration::from_millis(40));
    }
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn unsafe_input_cannot_reserve_or_alias_a_run_name() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    for (command, kind, id, invalid) in [
        ("run", "--activity", "echo", "9007199254740993"),
        (
            "submit",
            "--activity",
            "save",
            r#"[{"key":"x","value":-9007199254740992}]"#,
        ),
        (
            "start",
            "--workflow",
            "gated",
            r#"{"nested":[9007199254740992]}"#,
        ),
        ("run", "--workflow", "fixed", "[-0]"),
    ] {
        let output = app
            .cmd(&[command, "--name", "number", kind, id, "--input", invalid])
            .output()?;
        assert!(!output.status.success(), "accepted {invalid}");
        assert!(
            !app.cmd(&["inspect", "--name", "number"])
                .output()?
                .status
                .success()
        );
    }
    let run = |input| {
        app.cmd(&[
            "run",
            "--name",
            "number",
            "--activity",
            "echo",
            "--input",
            input,
        ])
    };
    let first = response(run("[9007199254740991,1.0,0.25]").output()?, true)?;
    assert_eq!(first["output"], json!([9_007_199_254_740_991_i64, 1, 0.25]));
    assert_eq!(
        response(run("[9007199254740991,1,0.25]").output()?, true)?,
        first
    );
    assert!(!run("[9007199254740993,1,0.25]").output()?.status.success());
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn full_worker_fires_timers_and_drains_only_in_flight_attempts() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    for name in ["one", "two"] {
        app.start(name, "gated", json!(name))?;
    }
    let mut worker = app.worker(&["--concurrency", "2"])?;
    wait_for_entries(&app, 2)?;
    let timer = app.start("three", "elapsed", json!(null))?;
    assert_eq!(timer["status"], "WAITING");
    let ready = app.until("three", "READY")?;
    let status = app.call(&["worker-status"])?;
    assert_eq!(status["started"], 2);
    assert_eq!(status["ready"], 1);
    assert_eq!(status["timers"], 0);
    app.call(&["worker-stop", "--epoch", "1"])?;
    assert_eq!(app.call(&["worker-status"])?["status"], "DRAINING");
    fs::write(app.0.path().join("release"), "")?;
    worker.finish()?;
    for name in ["one", "two"] {
        assert_eq!(app.call(&["output", "--name", name])?["output"], name);
    }
    assert_eq!(app.call(&["inspect", "--name", "three"])?, ready);
    let mut restarted = app.worker(&[])?;
    app.until("three", "COMPLETED")?;
    let result = app.call(&["output", "--name", "three"])?;
    assert_eq!(result["output"]["dueAt"], timer["dueAtUnixMs"]);
    println!(
        "drain and restart: {} KiB RSS, no children",
        restarted.idle_kib()?
    );
    app.drain(&mut restarted, "2")
}

#[cfg(wharfie_app = "typed-workflows")]
fn blocked_node_worker(app: &App, stderr: Stdio) -> Result<Resident> {
    use std::os::unix::process::CommandExt;

    app.start("workflow", "gated", json!("first"))?;
    app.call(&[
        "submit",
        "--name",
        "direct",
        "--activity",
        "hold",
        "--input",
        r#""second""#,
    ])?;
    let worker = Resident(
        app.cmd(&["worker"])
            .process_group(0)
            .stderr(stderr)
            .spawn()?,
    );
    wait_for_entries(app, 2)?;
    Ok(worker)
}

#[cfg(wharfie_app = "typed-workflows")]
fn signal_group(worker: &Resident, signal: &str) -> Result<()> {
    let group = format!("-{}", worker.0.id());
    let status = Command::new("kill").args([signal, "--", &group]).status()?;
    ensure!(status.success(), "{status}");
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn ctrl_c_drains_both_workflow_and_direct_node_activities() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    let mut worker = blocked_node_worker(&app, Stdio::inherit())?;
    app.start("queued", "fixed", Value::Null)?;
    signal_group(&worker, "-INT")?;
    fs::write(app.0.path().join("release"), "")?;
    worker.finish()?;
    assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
    for (name, expected) in [("workflow", "first"), ("direct", "second")] {
        assert_eq!(app.call(&["output", "--name", name])?["output"], expected);
    }
    assert_eq!(app.until("queued", "READY")?["eventCount"], 0);
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn blocked_node_activities_and_helpers_end_on_double_ctrl_c_or_hangup() -> Result<()> {
    use std::{io::Read, os::fd::OwnedFd, os::unix::net::UnixStream};

    for signal in ["-INT", "-HUP"] {
        let app = App(tempfile::tempdir()?);
        // Both attempts start a bounded sleep before recording entry. EOF
        // requires the Node processes and their helpers to close stderr.
        fs::write(app.0.path().join("with-helper"), "")?;
        let (mut reader, stderr) = UnixStream::pair()?;
        reader.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut worker = blocked_node_worker(&app, OwnedFd::from(stderr).into())?;
        if signal == "-INT" {
            signal_group(&worker, "-INT")?;
            let start = Instant::now();
            while app.call(&["worker-status"])?["status"] != "DRAINING" {
                ensure!(start.elapsed() < Duration::from_secs(5), "no drain");
                thread::sleep(Duration::from_millis(20));
            }
        }
        signal_group(&worker, signal)?;
        let status = worker.0.wait_timeout(Duration::from_secs(5))?;
        assert!(!status.context("worker did not exit")?.success());
        let ended = reader.read_to_end(&mut Vec::new());
        fs::write(app.0.path().join("release"), "")?;
        ended.with_context(|| format!("Node or its helper survived {signal}"))?;
    }
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn live_takeover_keeps_the_old_runner_supervised_without_publishing_its_result() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    app.start("gate", "gated", json!("once"))?;
    let mut old = app.worker(&[])?;
    wait_for_entries(&app, 1)?;
    let mut replacement = app.worker(&["--takeover", "1"])?;
    let interrupted = app.until("gate", "UNCERTAIN")?;
    // The old coordinator must survive losing its next-work check while
    // its child is blocked; releasing the gate lets it reap the child.
    assert!(old.0.wait_timeout(Duration::from_millis(500))?.is_none());
    fs::write(app.0.path().join("release"), "")?;
    assert!(
        !old.0
            .wait_timeout(Duration::from_secs(10))?
            .context("old runner did not exit")?
            .success()
    );
    app.drain(&mut replacement, "2")?;
    assert_eq!(app.call(&["inspect", "--name", "gate"])?, interrupted);
    assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "once\n");
    for file in fs::read_dir(app.0.path())? {
        assert!(!file?.path().extension().is_some_and(|e| e == "cjs"));
    }
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn killed_attempt_is_uncertain_but_unstarted_work_is_safe_to_dispatch() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    app.start("interrupted", "gated", json!("entry"))?;
    app.start("queued", "fixed", json!(null))?;
    let mut worker = app.worker(&["--concurrency", "1"])?;
    wait_for_entries(&app, 1)?;
    worker.crash()?;
    fs::write(app.0.path().join("release"), "")?;
    let mut replacement = app.worker(&["--takeover", "1"])?;
    app.until("queued", "COMPLETED")?;
    let result = app.start("interrupted", "gated", json!("entry"))?;
    assert_eq!(result["status"], "UNCERTAIN");
    assert_eq!(result["completedActivities"], 0);
    app.drain(&mut replacement, "2")?;
    assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "entry\n");
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
#[test]
fn foreground_terminal_signal_releases_ownership_and_replays_the_payload() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    let mut run = Resident(
        app.cmd(&[
            "run",
            "--name",
            "decision",
            "--workflow",
            "approval",
            "--input",
            "null",
        ])
        .spawn()?,
    );
    let start = Instant::now();
    while !app
        .cmd(&["inspect", "--name", "decision"])
        .output()?
        .status
        .success()
    {
        ensure!(
            run.0.try_wait()?.is_none() && start.elapsed() < Duration::from_secs(20),
            "foreground run did not enter its wait"
        );
        thread::sleep(Duration::from_millis(50));
    }
    app.until("decision", "SIGNAL_WAITING")?;
    assert_eq!(app.call(&["worker-status"])?["status"], "FOREGROUND");
    let signal = |payload| {
        app.cmd(&[
            "signal",
            "--name",
            "decision",
            "--signal",
            "approve",
            "--delivery-id",
            "vote",
            "--payload",
            payload,
        ])
    };
    for invalid in ["[-0]", "9007199254740992"] {
        assert!(!signal(invalid).output()?.status.success());
    }
    let first = signal(r#"{"id": 1.0, "answer": [true, null]}"#).output()?;
    assert_eq!(response(first, true)?["reused"], false);
    run.finish()?;
    assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
    let repeated = signal(r#"{"answer":[true,null],"id":1}"#).output()?;
    assert_eq!(response(repeated, true)?["reused"], true);
    let result = app.call(&["output", "--name", "decision"])?;
    assert_eq!(result["eventCount"], 2);
    assert_eq!(result["output"], json!({"answer": [true, null], "id": 1}));
    Ok(())
}
