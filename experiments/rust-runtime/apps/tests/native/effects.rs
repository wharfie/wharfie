//! Direct-activity managed writes, fencing, crash recovery and transcript
//! reconciliation on the Node-free Rust resident.
use crate::{
    TYPED,
    support::{Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

fn count(db: &Connection, sql: &str) -> Result<usize> {
    Ok(db.query_row(sql, [], |r| r.get(0))?)
}

fn ended(transcript: &Path) -> Result<bool> {
    let bytes = fs::read(transcript)?;
    Ok(bytes
        .windows(18)
        .any(|text| text == br#""type":"completed""#))
}

impl Sandbox {
    fn store(&self, kind: &str) -> Result<Connection> {
        Ok(Connection::open_with_flags(
            self.path(&format!("wharfie/{kind}-typed-workflows.sqlite3")),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?)
    }

    fn save(&self, mode: &str, name: &str, input: Value) -> Command {
        let mut command = self.command(&[mode, "--name", name, "--activity", "save"]);
        command.args(["--input", &input.to_string()]);
        command
    }

    fn settle(&self, name: &str, effect_id: &str) -> Command {
        self.command(&[
            "reconcile-effect",
            "--name",
            name,
            "--effect-id",
            effect_id,
            "--reconciliation-id",
            "physical",
            "--confirm-runner-stopped",
        ])
    }

    fn warm(&self) -> Result<()> {
        let input = json!({
            "entries": [{"key": "used", "value": "first"}],
            "visitsPath": self.path("visits"),
        });
        let output = self.save("run", "warm", input).output()?;
        ensure!(output.status.success(), "{output:?}");
        let result: Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(result["output"], json!([true]));
        Ok(())
    }

    fn recover_and_drain(&self, name: &str, old: &str, next: &str) -> Result<Value> {
        let replacement = self.worker(&["--takeover", old])?;
        let state = self.until(name, "UNCERTAIN")?;
        self.drain(replacement, next)?;
        Ok(state)
    }

    fn expect_worker_failure(&self, args: &[&str]) -> Result<()> {
        let mut worker = Resident(
            self.command(args)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?,
        );
        let status = worker
            .0
            .wait_timeout(Duration::from_secs(30))?
            .context("expected worker failure")?;
        ensure!(!status.success(), "worker unexpectedly succeeded");
        Ok(())
    }
}

#[test]
fn a_new_control_store_cannot_adopt_unbound_receipts() -> Result<()> {
    let original = Sandbox::new(TYPED)?;
    original.warm()?;
    let other = Sandbox::new(TYPED)?;
    other.start("ready", "fixed", Value::Null)?;
    let path = "wharfie/state-typed-workflows.sqlite3";
    fs::copy(original.path(path), other.path(path))?;
    other
        .save("submit", "foreign", json!([{"key":"new","value":1}]))
        .output()?;
    let worker = other.worker(&[])?;
    other.until("foreign", "UNCERTAIN")?;
    other.drain(worker, "1")?;
    assert_eq!(
        count(&other.store("app")?, "SELECT count(*) FROM destination")?,
        0
    );
    assert_eq!(
        count(&other.store("state")?, "SELECT count(*) FROM entries")?,
        1
    );
    Ok(())
}

#[test]
fn foreground_and_queued_puts_race_one_key_and_replay_without_new_receipts() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let visits = app.path("visits");
    let first_input = json!({
        "entries": [
            {"key": "order-7", "value": {"amount": 1.0, "ratio": 0.1, "tiny": 1e-6, "min": 5e-324, "exact": 981.1497492526701}},
            {"key": "order-7", "value": {"amount": 2}},
        ],
        "visitsPath": visits,
    });
    let first = serde_json::from_slice::<Value>(
        &app.save("run", "one", first_input.clone()).output()?.stdout,
    )?;
    assert_eq!(first["status"], "COMPLETED");
    assert_eq!(first["output"], json!([true, false]));
    assert_eq!(
        first["effects"],
        json!([
            {"effectId": "put-0", "status": "COMPLETED"},
            {"effectId": "put-1", "status": "COMPLETED"},
        ])
    );
    // Replay returns retained output without running the handler again.
    let replay =
        serde_json::from_slice::<Value>(&app.save("run", "one", first_input).output()?.stdout)?;
    assert_eq!(replay, first);
    assert_eq!(fs::read_to_string(&visits)?, "save\n");
    assert!(app.refused(&["logs", "--name", "one"])?.0.is_empty());
    let page = app.call(&[
        "logs",
        "--name",
        "one",
        "--confirm-sensitive-output",
        "--limit",
        "1",
    ])?;
    assert_eq!(page["items"][0]["fields"]["index"], 0);
    assert!(!page.to_string().contains("order-7"));
    let cursor = page["nextCursor"].as_str().unwrap();
    let next = app.call(&[
        "logs",
        "--name",
        "one",
        "--confirm-sensitive-output",
        "--cursor",
        cursor,
    ])?;
    assert_eq!(next["items"].as_array().unwrap().len(), 1);
    assert_eq!(next["items"][0]["fields"]["index"], 1);
    assert!(next["nextCursor"].is_null());

    let input = |name: &str| {
        json!({
            "entries": [
                {"key": "shared", "value": name},
                {"key": name, "value": "private"},
            ],
            "visitsPath": visits,
        })
    };
    for name in ["a", "b"] {
        let output = app.save("submit", name, input(name)).output()?;
        ensure!(output.status.success(), "{output:?}");
    }
    let worker = app.worker(&["--concurrency", "2"])?;
    let mut winners = Vec::new();
    for name in ["a", "b"] {
        let state = app.until(name, "COMPLETED")?;
        assert_eq!(state["logCount"], 2);
        assert!(!state.to_string().contains("private"));
        let result = app.call(&["output", "--name", name])?;
        if result["output"][0] == true {
            winners.push(name);
        }
        assert_eq!(result["output"][1], true);
        let replayed =
            serde_json::from_slice::<Value>(&app.save("run", name, input(name)).output()?.stdout)?;
        assert_eq!(replayed, result);
    }
    app.drain(worker, "2")?;
    assert!(
        app.refused(&[
            "logs",
            "--name",
            "a",
            "--confirm-sensitive-output",
            "--cursor",
            cursor
        ])?
        .0
        .is_empty()
    );
    let state = app.store("state")?;
    let value: String =
        state.query_row("SELECT value FROM entries WHERE key='shared'", [], |row| {
            row.get(0)
        })?;
    assert_eq!(winners, [serde_json::from_str::<String>(&value)?]);
    assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 4);
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 6);
    assert_eq!(fs::read_to_string(&visits)?, "save\nsave\nsave\n");
    assert_eq!(app.attempts()?.len(), 0);
    Ok(())
}

#[test]
fn workflow_and_unopted_activities_fail_closed_without_creating_state_store() -> Result<()> {
    let app = Sandbox::new(TYPED)?;

    // Workflow step invoking an opted-in activity still fails closed.
    let wf = app
        .command(&["run", "--name", "plain", "--workflow", "without-effects"])
        .args(["--input", r#"[{"key":"none","value":"v"}]"#])
        .output()?;
    assert!(!wf.status.success());
    let plain: Value = serde_json::from_slice(&wf.stdout)?;
    assert_eq!(plain["status"], "FAILED");
    assert_eq!(plain["error"]["code"], "effect-handler-unavailable");
    assert!(!app.path("wharfie/state-typed-workflows.sqlite3").exists());

    // Direct activity that did NOT opt in via activity_with_effects fails closed.
    let unopted = app
        .command(&["run", "--name", "unopted", "--activity", "unopted-save"])
        .args(["--input", "null"])
        .output()?;
    assert!(!unopted.status.success());
    let unopted: Value = serde_json::from_slice(&unopted.stdout)?;
    assert_eq!(unopted["status"], "FAILED");
    assert_eq!(unopted["error"]["code"], "effect-handler-unavailable");
    assert_eq!(unopted["effects"], json!([]));
    assert!(!app.path("wharfie/state-typed-workflows.sqlite3").exists());
    Ok(())
}

#[test]
fn sdk_validation_limits_fail_cleanly_and_keep_earlier_writes_intact() -> Result<()> {
    let app = Sandbox::new(TYPED)?;

    // Empty key fails cleanly without touching or creating the destination store.
    let invalid = app
        .save("run", "invalid", json!([{"key": "", "value": "never"}]))
        .output()?;
    assert!(!invalid.status.success());
    let invalid: Value = serde_json::from_slice(&invalid.stdout)?;
    assert_eq!(invalid["status"], "FAILED");
    assert_eq!(invalid["error"]["code"], "invalid-effect-request");
    assert_eq!(invalid["effects"], json!([]));
    assert!(!app.path("wharfie/state-typed-workflows.sqlite3").exists());

    // Duplicate effect ID fails cleanly after the first write; second key is untouched.
    let dup = app
        .save(
            "run",
            "dup",
            json!([
                {"key": "first", "value": "written", "effectId": "one"},
                {"key": "second", "value": "never", "effectId": "one"},
            ]),
        )
        .output()?;
    assert!(!dup.status.success());
    let dup: Value = serde_json::from_slice(&dup.stdout)?;
    assert_eq!(dup["status"], "FAILED");
    assert_eq!(dup["error"]["code"], "duplicate-effect-id");
    assert_eq!(
        dup["effects"],
        json!([{"effectId": "one", "status": "COMPLETED"}])
    );
    let state = app.store("state")?;
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='second'")?,
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);

    // 17th put fails cleanly; first 16 writes stand and replay matches.
    let entries: Vec<_> = (0..17)
        .map(|i| json!({"key": format!("k{i}"), "value": i}))
        .collect();
    let input = Value::Array(entries);
    let over = app.save("run", "limit", input.clone()).output()?;
    assert!(!over.status.success());
    let over: Value = serde_json::from_slice(&over.stdout)?;
    assert_eq!(over["status"], "FAILED");
    assert_eq!(over["error"]["code"], "effect-limit");
    assert_eq!(over["effects"].as_array().unwrap().len(), 16);
    assert_eq!(
        serde_json::from_slice::<Value>(&app.save("run", "limit", input).output()?.stdout)?,
        over
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='k16'")?,
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 17);

    // Nesting boundary: depth 64 succeeds; depth 65 put fails cleanly; depth 65 result stays uncertain.
    let nested = |name: &str, kind: &str, depth: usize| {
        app.command(&["run", "--name", name, "--activity", "nested"])
            .args([
                "--input",
                &json!({"kind": kind, "depth": depth}).to_string(),
            ])
            .output()
    };
    let ok64 = nested("depth64", "put", 64)?;
    assert!(ok64.status.success(), "{ok64:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&ok64.stdout)?["output"],
        true
    );

    let fail65 = nested("depth65-put", "put", 65)?;
    assert!(!fail65.status.success());
    let fail65: Value = serde_json::from_slice(&fail65.stdout)?;
    assert_eq!(fail65["status"], "FAILED");
    assert_eq!(fail65["error"]["code"], "invalid-effect-request");

    assert!(!nested("depth65-result", "result", 65)?.status.success());
    assert_eq!(app.inspect("depth65-result")?["status"], "UNCERTAIN");

    assert!(!nested("depth65-log", "log", 65)?.status.success());
    assert_eq!(app.inspect("depth65-log")?["status"], "UNCERTAIN");
    Ok(())
}

// Park the destination writer until intent is visible. For a crash after
// delivery, hold a control reader so SQLite cannot commit the report.
fn interrupted_put(after_delivery: bool) -> Result<Sandbox> {
    let app = Sandbox::new(TYPED)?;
    app.warm()?;
    let input = json!({
        "entries": [{"key": "business", "value": "retained"}],
        "visitsPath": app.path("visits"),
    });
    let submitted = app.save("submit", "test", input).output()?;
    ensure!(submitted.status.success(), "{submitted:?}");
    let db = app.store("app")?;
    let state = app.store("state")?;
    state.execute_batch("BEGIN IMMEDIATE")?;
    let mut worker = Resident(
        app.command(&["worker"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let start = Instant::now();
    while count(
        &db,
        "SELECT count(*) FROM events WHERE name='test' AND json_extract(event,'$.type')='effect-started'",
    )? == 0
    {
        ensure!(
            start.elapsed() < Duration::from_secs(20),
            "intent did not commit"
        );
        thread::sleep(Duration::from_millis(10));
    }
    if !after_delivery {
        worker.crash()?;
        state.execute_batch("ROLLBACK")?;
        return Ok(app);
    }
    db.execute_batch("BEGIN; SELECT * FROM authority;")?;
    state.execute_batch("COMMIT")?;
    let start = Instant::now();
    while count(&state, "SELECT count(*) FROM decisions")? != 2 {
        ensure!(
            start.elapsed() < Duration::from_secs(4),
            "receipt did not commit"
        );
        thread::sleep(Duration::from_millis(10));
    }
    worker.crash()?;
    db.execute_batch("COMMIT")?;
    Ok(app)
}

#[test]
fn kill_between_destination_commit_and_control_commit_recovers_only_the_effect() -> Result<()> {
    let app = interrupted_put(true)?;
    let db = app.store("app")?;
    db.execute_batch(
        "CREATE TRIGGER block_recovery BEFORE INSERT ON events
         WHEN json_extract(NEW.event,'$.type')='uncertain'
         BEGIN SELECT RAISE(ABORT, 'no abandonment'); END;",
    )?;
    app.expect_worker_failure(&["worker", "--takeover", "2"])?;
    let unchanged = app.until("test", "STARTED")?;
    assert_eq!(unchanged["effects"][0]["status"], "STARTED");
    db.execute_batch("DROP TRIGGER block_recovery")?;
    let blocked = app.recover_and_drain("test", "2", "3")?;
    assert_eq!(blocked["effects"][0]["status"], "COMPLETED");
    assert_eq!(blocked["completedActivities"], 0);
    let input = json!({
        "entries": [{"key": "business", "value": "retained"}],
        "visitsPath": app.path("visits"),
    });
    let replayed = app.save("submit", "test", input).output()?;
    ensure!(replayed.status.success(), "{replayed:?}");
    assert_eq!(serde_json::from_slice::<Value>(&replayed.stdout)?, blocked);
    assert!(!app.settle("test", "put-0").output()?.status.success());
    let state = app.store("state")?;
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    assert_eq!(fs::read_to_string(app.path("visits"))?, "save\nsave\n");
    Ok(())
}

#[test]
fn stopped_before_delivery_requires_explicit_negative_finalization() -> Result<()> {
    let app = interrupted_put(false)?;
    let replacement = app.worker(&["--takeover", "2"])?;
    let blocked = app.until("test", "UNCERTAIN")?;
    assert_eq!(blocked["effects"][0]["status"], "UNCERTAIN");
    assert!(!app.settle("test", "put-0").output()?.status.success());
    app.drain(replacement, "3")?;
    let state = app.store("state")?;
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);
    let closed_out = app.settle("test", "put-0").output()?;
    ensure!(closed_out.status.success(), "{closed_out:?}");
    let closed: Value = serde_json::from_slice(&closed_out.stdout)?;
    assert_eq!(closed["run"]["effects"][0]["status"], "NOT_APPLIED");
    assert_eq!(closed["run"]["status"], "UNCERTAIN");
    let replay: Value = serde_json::from_slice(&app.settle("test", "put-0").output()?.stdout)?;
    assert_eq!(replay["changed"], false);
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 1);
    Ok(())
}

#[test]
fn unavailable_or_damaged_destination_proof_stays_uncertain_until_restored() -> Result<()> {
    let app = interrupted_put(true)?;
    let path = app.path("wharfie/state-typed-workflows.sqlite3");
    let moved = path.with_extension("saved");
    fs::rename(&path, &moved)?;
    let blocked = app.recover_and_drain("test", "2", "3")?;
    assert_eq!(blocked["effects"][0]["status"], "UNCERTAIN");
    assert!(!app.settle("test", "put-0").output()?.status.success());
    assert!(!path.exists());
    fs::rename(&moved, &path)?;
    let state = app.store("state")?;
    state.execute_batch("UPDATE entries SET value='null' WHERE key='business'")?;
    assert!(!app.settle("test", "put-0").output()?.status.success());
    state.execute_batch("UPDATE entries SET value='\"retained\"' WHERE key='business'")?;
    let resolved_out = app.settle("test", "put-0").output()?;
    ensure!(resolved_out.status.success(), "{resolved_out:?}");
    let resolved: Value = serde_json::from_slice(&resolved_out.stdout)?;
    assert_eq!(resolved["changed"], true);
    assert_eq!(resolved["run"]["effects"][0]["status"], "COMPLETED");
    assert_eq!(resolved["run"]["status"], "UNCERTAIN");
    let replay: Value = serde_json::from_slice(&app.settle("test", "put-0").output()?.stdout)?;
    assert_eq!(replay["changed"], false);
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    Ok(())
}

#[test]
fn aborted_destination_write_can_only_be_closed_not_applied() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.warm()?;
    let state = app.store("state")?;
    state.execute_batch(
        "CREATE TRIGGER no_receipt BEFORE INSERT ON decisions
         BEGIN SELECT RAISE(ABORT, 'fail after business insert'); END;",
    )?;
    let input = json!([{"key": "absent", "value": "data"}]);
    assert!(!app.save("run", "test", input).output()?.status.success());
    state.execute_batch("DROP TRIGGER no_receipt")?;
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='absent'")?,
        0
    );
    let control = app.store("app")?;
    control.execute_batch(
        "CREATE TRIGGER lose_closure BEFORE INSERT ON events
         WHEN json_extract(NEW.event,'$.type')='effect-settled'
         BEGIN SELECT RAISE(ABORT, 'lost closure report'); END;",
    )?;
    assert!(!app.settle("test", "put-0").output()?.status.success());
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    control.execute_batch("DROP TRIGGER lose_closure")?;
    let resolved: Value = serde_json::from_slice(&app.settle("test", "put-0").output()?.stdout)?;
    assert_eq!(resolved["run"]["effects"][0]["status"], "NOT_APPLIED");
    assert_eq!(resolved["run"]["status"], "UNCERTAIN");
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 1);
    Ok(())
}

#[test]
fn kill_after_effect_result_preserves_complete_transcript_for_reconciliation() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = tempfile::tempdir()?;
    let visits = app.path("visits");
    let input = json!({
        "entries": [{"key": "survived", "value": "secret"}],
        "visitsPath": visits,
        "gateDirectory": gate.path(),
    });
    ensure!(app.save("submit", "work", input).output()?.status.success());
    let mut first = app.worker(&[])?;
    wait(|| Ok(gate.path().join("after-effects").exists()))?;
    first.crash()?;

    let blocked = app.recover_and_drain("work", "1", "2")?;
    assert_eq!(
        blocked["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    let transcript = app.transcript()?;
    let early = app.reconcile("work", &transcript).output()?;
    assert!(!early.status.success());
    assert!(String::from_utf8_lossy(&early.stderr).contains("still running"));

    fs::write(gate.path().join("release"), "")?;
    wait(|| ended(&transcript))?;

    let decided = app.reconcile("work", &transcript).output()?;
    ensure!(decided.status.success(), "{decided:?}");
    let decided: Value = serde_json::from_slice(&decided.stdout)?;
    assert_eq!(decided["changed"], true);
    assert_eq!(decided["run"]["status"], "COMPLETED");
    assert_eq!(decided["run"]["logCount"], 2);
    assert!(!decided.to_string().contains("secret"));
    assert_eq!(app.output("work")?, json!([true]));
    assert_eq!(fs::read_to_string(&visits)?, "save\n");
    Ok(())
}

fn lose_effect_terminal(app: &Sandbox, name: &str) -> Result<PathBuf> {
    let input = json!({
        "entries": [{"key": "selected", "value": "secret"}],
        "visitsPath": app.path("visits"),
    });
    ensure!(app.save("submit", name, input).output()?.status.success());
    let db = app.store("app")?;
    db.execute_batch(
        "CREATE TRIGGER lose_terminal BEFORE INSERT ON events
         WHEN json_extract(NEW.event, '$.type') IN ('completed','failed')
         BEGIN SELECT RAISE(ABORT, 'lost terminal'); END;",
    )?;
    app.expect_worker_failure(&["worker"])?;
    db.execute_batch("DROP TRIGGER lose_terminal")?;
    let blocked = app.recover_and_drain(name, "1", "2")?;
    assert_eq!(
        blocked["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    app.transcript()
}

fn decode_frames(bytes: &[u8]) -> Result<Vec<Value>> {
    let mut frames = Vec::new();
    let mut rest = bytes;
    while !rest.is_empty() {
        let (header, body) = rest.split_first_chunk().context("partial length")?;
        let len = u32::from_be_bytes(*header) as usize;
        let (frame, tail) = body.split_at_checked(len).context("partial frame")?;
        frames.push(serde_json::from_slice(frame)?);
        rest = tail;
    }
    Ok(frames)
}

fn encode_frames(frames: &[Value]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    for frame in frames {
        let body = serde_json::to_vec(frame)?;
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(&body);
    }
    Ok(out)
}

#[test]
fn a_job_deadline_while_awaiting_a_managed_reply_leaves_one_settled_write() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.warm()?;
    let visits = app.path("timed-visits");
    let input = json!({
        "entries": [{"key": "timed", "value": "retained"}],
        "visitsPath": visits,
    })
    .to_string();
    let submit = || app.submit(&["timed-save", &input]);
    let job = submit()?;
    let name = format!("{}-1-1", job["id"].as_str().context("id")?);

    // The warmed destination can be read to bind the intent. Block its
    // write until the actual SDK deadline terminal, not for a guessed delay.
    let db = app.store("app")?;
    let state = app.store("state")?;
    state.execute_batch("BEGIN IMMEDIATE")?;
    let worker = app.worker(&[])?;
    wait(|| {
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM events
             WHERE name=?1 AND json_extract(event,'$.type')='effect-started')",
            [&name],
            |row| row.get(0),
        )?)
    })?;
    let transcript = app.transcript()?;
    // The child may still be appending the fourth length-prefixed frame.
    wait(|| {
        let bytes = fs::read(&transcript)?;
        Ok(decode_frames(&bytes).is_ok_and(|frames| frames.len() >= 4))
    })?;
    let frames = decode_frames(&fs::read(&transcript)?)?;
    assert_eq!(frames.len(), 4);
    let deadline = frames[0]["deadlineUnixMs"].as_u64().context("deadline")?;
    assert_eq!(frames[2]["type"], "effect-request");
    assert_eq!(frames[2]["effectId"], "put-0");
    assert_eq!(frames[3]["type"], "deadline-exceeded");
    assert_eq!(frames[3]["attemptId"], frames[0]["attemptId"]);
    assert!(wharfie_resident::now_ms()? >= deadline);
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);
    state.execute_batch("COMMIT")?;

    let blocked = app.until(&name, "UNCERTAIN")?;
    app.drain(worker, "2")?;
    assert_eq!(
        blocked["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    assert_eq!(blocked["completedActivities"], 0);
    assert_eq!(blocked["deadlineUnixMs"], deadline);
    // The deadline isn't evidence that the SDK received the settled reply.
    assert_eq!(decode_frames(&fs::read(&transcript)?)?, frames);
    assert!(!app.reconcile(&name, &transcript).output()?.status.success());
    assert_eq!(app.inspect(&name)?, blocked);
    let retained = submit()?;
    assert_eq!(retained["lastRun"]["name"], name);
    assert_eq!(retained["lastRun"]["status"], "UNCERTAIN");
    assert_eq!(retained["occurrence"], 1);
    assert_eq!(retained["attempt"], 1);
    assert_eq!(retained.get("dueAtUnixMs"), Some(&Value::Null));
    assert_eq!(fs::read_to_string(visits)?, "save\n");
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='timed'")?,
        1
    );
    Ok(())
}

#[test]
fn transcript_must_match_original_fence_and_committed_effect_exchange() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let evidence = lose_effect_terminal(&app, "test")?;
    let original = decode_frames(&fs::read(&evidence)?)?;

    // Same logical IDs in another store carry a different nonce.
    let other = Sandbox::new(TYPED)?;
    let foreign = lose_effect_terminal(&other, "test")?;
    assert!(!app.reconcile("test", &foreign).output()?.status.success());
    assert_eq!(app.inspect("test")?["status"], "UNCERTAIN");

    let wrong = app.path("wrong.frames");
    for kind in [
        "fence",
        "log",
        "receipt",
        "missing-reply",
        "forged-rejection",
    ] {
        let mut frames = original.clone();
        match kind {
            "fence" => frames[0]["fencingToken"] = json!("new-owner"),
            "log" => frames[1]["message"] = json!("rewritten"),
            "receipt" => frames[3]["result"]["inserted"] = json!(false),
            "missing-reply" => {
                frames.remove(3);
            }
            _ => {
                // Replace the reply + completed with a forged pre-dispatch rejection
                // for an eligible request.
                let attempt_id = frames[0]["attemptId"].clone();
                frames.truncate(3);
                frames.push(json!({
                    "protocol": "wharfie.activity",
                    "protocolVersion": 1,
                    "type": "protocol-failed",
                    "attemptId": attempt_id,
                    "sequence": 3,
                    "error": {
                        "code": "effect-handler-failed",
                        "name": "Error",
                        "message": "forged",
                        "details": {"effectId": "put-0"},
                    }
                }));
            }
        }
        fs::write(&wrong, encode_frames(&frames)?)?;
        assert!(
            !app.reconcile("test", &wrong).output()?.status.success(),
            "accepted tampered transcript: {kind}"
        );
        assert_eq!(app.inspect("test")?["status"], "UNCERTAIN", "{kind}");
    }

    let first = app.reconcile("test", &evidence).output()?;
    ensure!(first.status.success(), "{first:?}");
    let first: Value = serde_json::from_slice(&first.stdout)?;
    assert_eq!(first["changed"], true);
    assert!(!first.to_string().contains("secret"));
    assert_eq!(app.output("test")?, json!([true]));
    let replay: Value = serde_json::from_slice(&app.reconcile("test", &evidence).output()?.stdout)?;
    assert_eq!(replay["changed"], false);

    let mut conflict = original;
    conflict.last_mut().unwrap()["result"] = json!([false]);
    fs::write(&wrong, encode_frames(&conflict)?)?;
    let rejected = app.reconcile("test", &wrong).output()?;
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("reconciliation ID conflicts"));
    assert_eq!(fs::read_to_string(app.path("visits"))?, "save\n");
    Ok(())
}

#[test]
fn live_takeover_after_effect_turns_old_outcome_into_reconcilable_evidence() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = tempfile::tempdir()?;
    let visits = app.path("visits");
    let input = json!({
        "entries": [{"key": "live", "value": "owned"}],
        "visitsPath": visits,
        "gateDirectory": gate.path(),
    });
    ensure!(app.save("submit", "work", input).output()?.status.success());
    let mut old = app.worker(&[])?;
    wait(|| Ok(gate.path().join("after-effects").exists()))?;
    let replacement = app.worker(&["--takeover", "1"])?;
    let blocked = app.until("work", "UNCERTAIN")?;
    assert_eq!(
        blocked["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    assert!(old.0.try_wait()?.is_none());
    fs::write(gate.path().join("release"), "")?;
    assert!(!old.exit()?.success());
    assert_eq!(app.inspect("work")?, blocked);
    app.drain(replacement, "2")?;
    let transcript = app.transcript()?;
    let decision = app.reconcile("work", &transcript).output()?;
    ensure!(decision.status.success(), "{decision:?}");
    assert_eq!(app.output("work")?, json!([true]));
    assert_eq!(fs::read_to_string(&visits)?, "save\n");
    Ok(())
}

#[test]
fn an_orphan_that_waits_for_its_effect_result_gives_up() -> Result<()> {
    // `interrupted_put` kills the resident between a request and its reply.
    let app = interrupted_put(false)?;
    let root = app.root.path().canonicalize()?;
    wait(|| {
        let ps = Command::new("ps").args(["-axww", "-o", "args="]).output()?;
        let text = String::from_utf8_lossy(&ps.stdout).into_owned();
        Ok(!text.contains(root.to_str().context("UTF-8")?))
    })?;
    let bytes = fs::read(app.transcript()?)?;
    let last = decode_frames(&bytes)?.pop().context("no frames")?;
    assert_eq!(last["type"], "effect-request", "it invented an outcome");
    Ok(())
}

#[test]
fn cancelling_a_direct_activity_before_its_next_write_settles_cancelled_without_touching_destination()
-> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = tempfile::tempdir()?;
    let visits = app.path("visits");
    let input = json!({
        "entries": [
            {"key": "first", "value": "committed"},
            {"key": "second", "value": "must-not-write"},
        ],
        "visitsPath": visits,
        "gateDirectory": gate.path(),
        "gateBeforeIndex": 1,
    });
    ensure!(app.save("submit", "work", input).output()?.status.success());
    let worker = app.worker(&[])?;
    wait(|| Ok(gate.path().join("before-put").exists()))?;

    // Cancel durably in SQLite and immediately release the activity so it races
    // directly into its second managed write (or notices cancel first).
    let asked = app.cancel("work")?;
    assert_eq!(asked["outcome"], "cancellation-requested");
    fs::write(gate.path().join("release"), "")?;

    let cancelled = app.until("work", "CANCELLED")?;
    assert_eq!(
        cancelled["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    assert_eq!(cancelled["cancellationRequest"]["requestId"], "stop");
    app.drain(worker, "1")?;

    let state = app.store("state")?;
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='first'")?,
        1
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM entries WHERE key='second'")?,
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);
    assert_eq!(app.attempts()?.len(), 0);

    // Also verify reconciliation of a transcript with an unstarted second
    // effect-request immediately followed by `cancelled` (e.g. after takeover).
    let evidence_app = Sandbox::new(TYPED)?;
    let evidence = lose_effect_terminal(&evidence_app, "reconcile-cancel")?;
    assert_eq!(
        evidence_app.cancel("reconcile-cancel")?["outcome"],
        "outcome-uncertain"
    );
    let mut frames = decode_frames(&fs::read(&evidence)?)?;
    // Original frames: [start, log(1), req(put-0, 2), reply(put-0), completed(3)].
    let attempt_id = frames[0]["attemptId"].clone();
    frames.pop(); // drop completed
    frames.push(json!({
        "protocol": "wharfie.activity",
        "protocolVersion": 1,
        "type": "effect-request",
        "attemptId": attempt_id,
        "sequence": 3,
        "effectId": "put-1",
        "capability": "application-state",
        "operation": "put-if-absent",
        "input": {"key": "never", "value": 1},
        "requestedReplayProperties": ["idempotent", "transactional"],
    }));
    frames.push(json!({
        "protocol": "wharfie.activity",
        "protocolVersion": 1,
        "type": "cancelled",
        "attemptId": attempt_id,
        "sequence": 4,
        "error": {
            "code": "cancelled",
            "name": "ActivityError",
            "message": "Attempt cancelled.",
            "details": {},
        },
    }));
    let cancelled_evidence = evidence_app.path("cancelled.frames");
    fs::write(&cancelled_evidence, encode_frames(&frames)?)?;

    // Omitting the committed put-0 reply must still be rejected even with cancelled.
    let mut missing_reply = frames.clone();
    missing_reply.remove(3);
    let bad_evidence = evidence_app.path("missing-reply-cancelled.frames");
    fs::write(&bad_evidence, encode_frames(&missing_reply)?)?;
    assert!(
        !evidence_app
            .reconcile("reconcile-cancel", &bad_evidence)
            .output()?
            .status
            .success()
    );

    let settled = evidence_app
        .reconcile("reconcile-cancel", &cancelled_evidence)
        .output()?;
    ensure!(settled.status.success(), "{settled:?}");
    let settled: Value = serde_json::from_slice(&settled.stdout)?;
    assert_eq!(settled["run"]["status"], "CANCELLED");
    assert_eq!(
        settled["run"]["effects"],
        json!([{"effectId": "put-0", "status": "COMPLETED"}])
    );
    Ok(())
}
