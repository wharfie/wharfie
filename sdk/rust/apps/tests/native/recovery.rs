//! Crash recovery, fencing and reconciliation of activities that are roles of
//! the resident's own executable. The ledger rules themselves have tests in
//! `experiments/rust-runtime/tests`, with the same library behind a Node host.
use crate::{
    CRASH, TYPED,
    support::{Gate, Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    process::Stdio,
    thread,
    time::Duration,
};

fn ended(transcript: &std::path::Path) -> Result<bool> {
    let bytes = fs::read(transcript)?;
    Ok(bytes
        .windows(18)
        .any(|text| text == br#""type":"completed""#))
}

#[test]
fn an_activity_that_outlives_a_killed_resident_is_settled_by_its_transcript() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "relay", gate.input("once"))?;
    let mut first = app.worker(&[])?;
    gate.entered(1)?;
    first.crash()?;

    // Nobody knows yet what the handler did, and it is still running.
    let second = app.worker(&["--takeover", "1"])?;
    let blocked = app.until("work", "UNCERTAIN")?;
    assert_eq!(blocked["completedActivities"], 0);
    app.drain(second, "2")?;
    let transcript = app.transcript()?;
    let early = app.reconcile("work", &transcript).output()?;
    assert!(!early.status.success());
    assert!(String::from_utf8_lossy(&early.stderr).contains("still running"));

    gate.release()?;
    wait(|| ended(&transcript))?;
    assert_eq!(
        app.inspect("work")?,
        blocked,
        "evidence alone changes nothing"
    );

    // A worker that owns the store must stop before an operator decides.
    let third = app.worker(&[])?;
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "RUNNING"))?;
    assert!(
        !app.reconcile("work", &transcript)
            .output()?
            .status
            .success()
    );
    app.drain(third, "3")?;

    let decide = || -> Result<Value> {
        let output = app.reconcile("work", &transcript).output()?;
        ensure!(output.status.success(), "{output:?}");
        Ok(serde_json::from_slice(&output.stdout)?)
    };
    let decision = decide()?;
    assert_eq!(decision["changed"], true);
    assert_eq!(decision["run"]["status"], "READY");
    assert_eq!(decision["run"]["step"], "second");
    assert_eq!(decision["run"]["logCount"], 2);
    let attempt = blocked["attemptId"].as_str().unwrap();
    let logs = [
        "logs",
        "--name",
        "work",
        "--confirm-sensitive-output",
        "--attempt-id",
        attempt,
    ];
    let page = app.call(&logs)?;
    assert_eq!(page["items"][0]["message"], "Entered");
    assert_eq!(page["items"][1]["message"], "Released");
    assert_eq!(page["items"][1]["attemptId"], attempt);
    let fourth = app.worker(&[])?;
    app.until("work", "COMPLETED")?;
    app.drain(fourth, "4")?;
    assert_eq!(app.output("work")?, "once");
    assert_eq!(app.call(&logs)?, page);
    assert_eq!(decide()?["changed"], false);
    assert_eq!(gate.visits(), "once\n", "the first step ran again");
    // Only the settled attempt was left. The second step cleaned up.
    assert_eq!(app.transcript()?, transcript);
    Ok(())
}

#[test]
fn a_live_takeover_turns_the_old_outcome_into_evidence_only() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "gated", gate.input("once"))?;
    let mut old = app.worker(&[])?;
    gate.entered(1)?;
    let new = app.worker(&["--takeover", "1"])?;
    let blocked = app.until("work", "UNCERTAIN")?;
    // The old resident waits for its activity but cannot commit the outcome.
    assert!(old.0.try_wait()?.is_none());
    gate.release()?;
    assert!(!old.exit()?.success());
    assert_eq!(app.inspect("work")?, blocked);
    app.drain(new, "2")?;
    let transcript = app.transcript()?;
    let decision = app.reconcile("work", &transcript).output()?;
    assert!(decision.status.success(), "{decision:?}");
    assert_eq!(app.output("work")?, "once");
    assert_eq!(gate.visits(), "once\n");
    Ok(())
}

/// Lose a terminal in the ledger, after the activity has reported it.
fn uncommitted(app: &Sandbox, gate: &Gate) -> Result<std::path::PathBuf> {
    app.start("same", "gated", gate.input("same"))?;
    let ledger = rusqlite::Connection::open(app.path("wharfie/app-typed-workflows.sqlite3"))?;
    ledger.execute_batch(
        "CREATE TRIGGER lose_terminal BEFORE INSERT ON events
         WHEN json_extract(NEW.event, '$.type') = 'completed'
         BEGIN SELECT RAISE(ABORT, 'lost terminal'); END;",
    )?;
    gate.release()?;
    assert!(!app.worker(&[])?.exit()?.success());
    ledger.execute_batch("DROP TRIGGER lose_terminal")?;
    let next = app.worker(&["--takeover", "1"])?;
    app.until("same", "UNCERTAIN")?;
    app.drain(next, "2")?;
    app.transcript()
}

#[test]
fn only_the_whole_transcript_of_the_same_physical_attempt_is_evidence() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    let transcript = uncommitted(&app, &gate)?;
    let original = fs::read(&transcript)?;

    // The same run in another store has the same IDs but another nonce.
    let other = Sandbox::new(TYPED)?;
    let foreign = fs::read(uncommitted(&other, &gate)?)?;
    let same = |app: &Sandbox| Ok::<_, anyhow::Error>(app.inspect("same")?["attemptId"].clone());
    assert_eq!(same(&app)?, same(&other)?);

    let replace = |from: &str, to: &str| -> Result<Vec<u8>> {
        assert_eq!(from.len(), to.len(), "keep every frame length");
        let at = original
            .windows(from.len())
            .rposition(|text| text == from.as_bytes())
            .with_context(|| format!("no {from} in the transcript"))?;
        let mut bytes = original.clone();
        bytes[at..at + to.len()].copy_from_slice(to.as_bytes());
        Ok(bytes)
    };
    let last_frame = {
        let mut at = 0;
        let mut last = 0;
        while at < original.len() {
            last = at;
            at += 4 + u32::from_be_bytes(original[at..at + 4].try_into()?) as usize;
        }
        last
    };
    let candidate = app.path("candidate");
    for (reason, bytes) in [
        ("another store", foreign),
        ("cut short", original[..original.len() - 1].to_vec()),
        ("no terminal", original[..last_frame].to_vec()),
        (
            "two terminals",
            [&original[..], &original[last_frame..]].concat(),
        ),
        ("trailing bytes", [&original[..], b"\0"].concat()),
        ("a gap", replace(r#""sequence":3"#, r#""sequence":4"#)?),
        (
            "a refused type",
            replace(r#""type":"completed""#, r#""type":"cancelled""#)?,
        ),
        (
            "another attempt",
            replace(r#""attemptId":"wla_"#, r#""attemptId":"wlb_"#)?,
        ),
    ] {
        fs::write(&candidate, bytes)?;
        let refused = app.reconcile("same", &candidate).output()?;
        assert!(!refused.status.success(), "accepted {reason}");
        assert_eq!(app.inspect("same")?["status"], "UNCERTAIN", "{reason}");
    }
    assert!(
        app.reconcile("same", &transcript)
            .output()?
            .status
            .success()
    );
    assert_eq!(app.output("same")?, "same");
    Ok(())
}

#[test]
fn a_timer_and_a_signal_survive_crashes_with_one_entry_per_step() -> Result<()> {
    let app = Sandbox::new(CRASH)?;
    let marker = app.path("marker");
    app.start("chain", "timer-signal-chain", json!({"markerPath": marker}))?;
    let mut first = app.worker(&["--concurrency", "1"])?;
    let timer = app.until("chain", "WAITING")?;
    first.crash()?;
    let mut second = app.worker(&["--takeover", "1"])?;
    let waiting = app.until("chain", "SIGNAL_WAITING")?;
    assert_eq!(waiting["epoch"], 2);
    let rss = second.idle_kib()?;
    second.crash()?;

    // The signal arrives while no resident is running.
    let payload = json!({"markerPath": marker, "stepIndex": 7}).to_string();
    let signal = ["signal", "--name", "chain", "--signal", "continue"];
    let release = [&signal[..], &["--delivery-id", "go", "--payload", &payload]].concat();
    assert_eq!(app.call(&release)?["reused"], false);
    assert_eq!(app.call(&release)?["reused"], true);
    let third = app.worker(&["--takeover", "2"])?;
    let finished = app.until("chain", "COMPLETED")?;
    app.drain(third, "3")?;
    assert_eq!(finished["runId"], timer["runId"]);
    assert_eq!(app.output("chain")?["stepIndex"], 8);
    assert_eq!(fs::read_to_string(marker)?, "enter:0\nenter:7\n");
    assert_eq!(app.attempts()?.len(), 0);
    println!("signal wait: {rss} KiB RSS, no children");
    Ok(())
}

#[test]
fn draining_waits_for_started_activities_and_leaves_the_rest_queued() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    for name in ["one", "two", "three"] {
        app.start(name, "gated", gate.input(name))?;
    }
    let mut worker = app.worker(&["--concurrency", "2"])?;
    gate.entered(2)?;
    app.call(&["worker-stop", "--epoch", "1"])?;
    let status = app.call(&["worker-status"])?;
    assert_eq!(
        (&status["started"], &status["ready"]),
        (&json!(2), &json!(1))
    );
    gate.release()?;
    assert!(worker.exit()?.success());
    assert_eq!(app.inspect("three")?["status"], "READY");
    assert_eq!(gate.visits().lines().count(), 2);
    Ok(())
}

#[test]
fn a_full_stderr_delays_a_warning_but_neither_runs_nor_timers() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let (reader, stderr) = io::pipe()?;
    // This is more than a pipe can hold, so it stays full until somebody reads.
    let mut filler = stderr.try_clone()?;
    let filler = thread::spawn(move || filler.write_all(&vec![b'.'; 1 << 20]));
    wait(|| {
        let mut pipe = [PollFd::new(&stderr, PollFlags::OUT)];
        Ok(poll(&mut pipe, Some(&Timespec::default()))? == 0)
    })?;
    // macOS enlarges a pipe first.
    thread::sleep(Duration::from_millis(200));

    let mut command = app.command(&["worker"]);
    command.stdout(Stdio::null()).stderr(stderr);
    let worker = Resident(command.spawn()?);
    // It would hold the pipe open as well.
    drop(command);
    let lost = ["submit", "--name", "lost", "--activity", "probe"];
    app.call(&[&lost[..], &["--input", r#""vanish""#]].concat())?;
    // The worker has something to say about this one, but nobody to tell.
    app.until("lost", "UNCERTAIN")?;
    app.start("next", "elapsed", Value::Null)?;
    app.until("next", "COMPLETED")?;

    // Whoever looks again later still learns why.
    let text = thread::spawn(move || io::read_to_string(reader));
    app.drain(worker, "1")?;
    filler.join().expect("the filler")?;
    let text = text.join().expect("the reader")?.replace('.', "");
    assert_eq!(text, "lost: outcome unknown: missing activity terminal\n");
    Ok(())
}
