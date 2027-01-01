use super::support::Sandbox;
use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt};

fn advises_checking_writers(report: &Value) -> bool {
    report["nextSteps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|step| step["code"] == "check-writers")
}

#[test]
fn missing_fence_cannot_grant_permission_to_write_after_restart() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    app.start("lost", "import", json!("lose"))?;
    let worker = app.worker(&[])?;
    app.until("lost", "UNCERTAIN")?;
    app.drain(worker, "1")?;
    let db = rusqlite::Connection::open(app.path("wharfie/app-writers.sqlite3"))?;
    assert_eq!(db.execute("DELETE FROM writers WHERE held=1", [])?, 1);
    let (_, reason) = app.refused(&[
        "run",
        "--name",
        "later",
        "--activity",
        "save",
        "--input",
        "null",
    ])?;
    assert!(reason.contains("writer fence disagrees"), "{reason}");
    app.start("queued", "import", Value::Null)?;
    let (_, reason) = app.refused(&["worker"])?;
    assert!(reason.contains("writer fence disagrees"), "{reason}");
    assert_eq!(app.inspect("queued")?["eventCount"], 0);
    assert_eq!(app.call(&["worker-status"])?["epoch"], 1);
    // Losing the entire table must not look like a store from before
    // writer groups existed. Even the first writable open must refuse.
    db.execute_batch("DROP TABLE writers")?;
    for args in [&["status"][..], &["worker"]] {
        let (_, reason) = app.refused(args)?;
        assert!(reason.contains("writer fence table is missing"), "{reason}");
        assert!(!db.table_exists(Some("main"), "writers")?);
    }
    Ok(())
}

#[test]
fn takeover_preserves_exclusion_until_the_original_transcript_settles() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let release = app.path("release");
    app.start("first", "import", json!({"wait":release}))?;
    let mut old = app.worker(&[])?;
    app.until("first", "STARTED")?;
    app.start("second", "import", Value::Null)?;
    let new = app.worker(&["--takeover", "1"])?;
    assert_eq!(app.until("first", "UNCERTAIN")?["holdsWriterGroup"], true);
    fs::write(release, "")?;
    assert!(!old.exit()?.success());
    app.drain(new, "2")?;
    assert_eq!(app.inspect("second")?["eventCount"], 0);
    let receipt = app.reconcile("first", &app.transcript()?).output()?;
    assert!(receipt.status.success(), "{receipt:?}");
    assert_eq!(app.inspect("first")?["completedActivities"], 1);
    let worker = app.worker(&[])?;
    app.until("first", "COMPLETED")?;
    app.until("second", "COMPLETED")?;
    app.drain(worker, "3")
}

#[test]
fn a_busy_group_leaves_another_slot_for_readers() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let release = app.path("release");
    app.start("first", "import", json!({"wait":release}))?;
    let worker = app.worker(&["--concurrency", "2"])?;
    app.until("first", "STARTED")?;
    app.call(&[
        "submit",
        "--name",
        "second",
        "--activity",
        "compact",
        "--input",
        "null",
    ])?;
    app.call(&[
        "submit",
        "--name",
        "read",
        "--activity",
        "read",
        "--input",
        "null",
    ])?;
    app.until("read", "COMPLETED")?;
    assert_eq!(app.call(&["doctor"])?["healthy"], true);
    let doctor = app.call(&["doctor", "--require-worker"])?;
    assert_eq!(doctor["healthy"], true);
    assert_eq!(doctor["issues"], json!([]));
    for report in [doctor, app.call(&["status"])?] {
        assert_eq!(report["work"]["started"], 1);
        assert_eq!(report["work"]["uncertain"], 0);
        assert_eq!(report["work"]["unresolvedWriterGroups"], json!(["catalog"]));
        assert_eq!(report["work"]["blockers"][0]["writerHeld"], true);
        assert_eq!(report["handoff"]["runsQuiescent"], false);
        assert_eq!(report["handoff"]["readyForHandoff"], false);
        assert!(!advises_checking_writers(&report), "{report}");
    }

    // An unrelated unknown outcome needs attention, not writer recovery.
    app.call(&[
        "submit",
        "--name",
        "lost-read",
        "--activity",
        "read",
        "--input",
        r#""lose""#,
    ])?;
    app.until("lost-read", "UNCERTAIN")?;
    let status = app.call(&["status"])?;
    assert_eq!(status["work"]["blockers"][0]["name"], "lost-read");
    assert!(!advises_checking_writers(&status));
    assert_eq!(app.inspect("second")?["eventCount"], 0);
    fs::write(release, "")?;
    app.until("first", "COMPLETED")?;
    app.until("second", "COMPLETED")?;
    app.drain(worker, "1")
}

#[test]
fn uncertainty_fences_until_the_exact_operator_decision() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    app.start("lost", "import", json!("lose"))?;
    let worker = app.worker(&[])?;
    let lost = app.until("lost", "UNCERTAIN")?;
    assert_eq!(lost["holdsWriterGroup"], true);
    let output = app.command(&["doctor", "--require-worker"]).output()?;
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    let doctor: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(doctor["recorded"]["workerAlive"], true);
    assert_eq!(doctor["healthy"], false);
    let issues = doctor["issues"].as_array().unwrap();
    assert!(issues.contains(&json!("blocked-work")));
    assert!(issues.contains(&json!("unresolved-writers")));
    assert!(advises_checking_writers(&doctor));
    assert!(advises_checking_writers(&app.call(&["status"])?));
    app.drain(worker, "1")?;
    let status = app.call(&["admission", "status"])?;
    assert_eq!(status["quiescence"]["unresolvedWriters"], 1);
    assert_eq!(
        status["quiescence"]["unresolvedWriterGroups"],
        json!(["catalog"])
    );
    assert_eq!(status["quiescence"]["readyForHandoff"], false);
    let (_, reason) = app.refused(&[
        "run",
        "--name",
        "offline",
        "--activity",
        "compact",
        "--input",
        "null",
    ])?;
    assert!(
        reason.contains("writer group catalog is fenced"),
        "{reason}"
    );
    assert!(app.inspect("offline").is_err());
    app.call(&[
        "run",
        "--name",
        "check",
        "--activity",
        "read",
        "--input",
        "null",
    ])?;
    app.start("queued", "import", Value::Null)?;
    let worker = app.worker(&[])?;
    let file = app.path("decision.json");
    let args = [
        "retire-unknown",
        "--name",
        "lost",
        "--decision-file",
        file.to_str().unwrap(),
        "--confirm-runner-stopped",
        "--confirm-helpers-stopped",
        "--confirm-no-transcript",
    ];
    let decision = json!({
        "runId":lost["runId"], "expectedVersion":lost["eventCount"],
        "attemptId":lost["attemptId"],"uncertaintyEventId":lost["uncertaintyEventId"],
        "requestId":"review","effectCheckRef":"private-check","reason":"private-reason"
    });
    fs::write(&file, decision.to_string())?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
    app.call(&[
        "submit",
        "--name",
        "reader",
        "--activity",
        "read",
        "--input",
        "null",
    ])?;
    app.until("reader", "COMPLETED")?;
    app.refused(&args)?;
    app.drain(worker, "3")?;
    assert_eq!(app.inspect("queued")?["eventCount"], 0);
    let mut wrong = decision.clone();
    wrong["uncertaintyEventId"] = json!("other-store");
    fs::write(&file, wrong.to_string())?;
    app.refused(&args)?;
    assert_eq!(app.inspect("lost")?, lost);
    fs::write(&file, decision.to_string())?;
    let reply = app.call(&args)?;
    assert_eq!(reply["applied"], true);
    assert_eq!(reply["view"]["status"], "RETIRED_UNKNOWN");
    assert!(!reply.to_string().contains("private-"));
    assert_eq!(app.call(&args)?["applied"], false);
    let worker = app.worker(&[])?;
    app.until("queued", "COMPLETED")?;
    app.drain(worker, "4")?;
    assert_eq!(app.inspect("lost")?["completedActivities"], 0);
    let status = app.call(&["status"])?;
    assert_eq!(status["work"]["retiredUnknown"], 1);
    assert_eq!(status["work"]["unresolvedWriters"], 0);
    Ok(())
}

#[test]
fn a_stopped_writer_keeps_its_group_unless_it_says_how_it_ended() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let never = app.path("never");
    app.start("polite", "import", json!({"wait":never, "listens":true}))?;
    app.start("rude", "import", json!({"wait":never}))?;
    app.start("third", "import", Value::Null)?;
    let worker = app.worker(&["--concurrency", "2"])?;
    app.until("polite", "STARTED")?;

    // Cancelling one that only waits for the group changes nothing for others.
    app.start("queued", "import", Value::Null)?;
    assert_eq!(app.cancel("queued")?["run"]["status"], "CANCELLED");
    let asked = app.cancel("polite")?;
    assert_eq!(asked["run"]["holdsWriterGroup"], true, "it still runs");

    // A verified answer releases the group to the next writer.
    let polite = app.until("polite", "CANCELLED")?;
    assert!(polite.get("holdsWriterGroup").is_none());
    app.until("rude", "STARTED")?;
    app.cancel("rude")?;
    let rude = app.until("rude", "UNCERTAIN")?;
    assert_eq!(rude["holdsWriterGroup"], true);
    assert_eq!(rude["cancellationRequest"]["requestId"], "stop");

    // Nothing gets past it, also not after a restart or in the foreground.
    app.drain(worker, "1")?;
    let worker = app.worker(&[])?;
    let read = ["submit", "--name", "read", "--activity", "read"];
    app.call(&[&read[..], &["--input", "null"]].concat())?;
    app.until("read", "COMPLETED")?;
    assert_eq!(app.inspect("third")?["eventCount"], 0);
    app.drain(worker, "2")?;
    let save = ["run", "--name", "now", "--activity", "save", "--input", "1"];
    assert!(app.refused(&save)?.1.contains("is fenced"));
    Ok(())
}
