//! Operational safety across two actual Node-free binaries of the same app:
//! quiescent upgrade and rollback handoff, immutable original run history,
//! strict fencing of old writers, redacted `status`/`list`/`doctor`, and safe
//! offline `backup`/`restore`.
use crate::{
    TYPED, TYPED_V2,
    support::{Gate, Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    thread,
    time::Duration,
};

struct Bin<'a> {
    root: &'a Path,
    empty_path: &'a Path,
    program: PathBuf,
}

impl<'a> Bin<'a> {
    fn new(sandbox: &'a Sandbox, program: impl Into<PathBuf>) -> Self {
        Self {
            root: sandbox.root.path(),
            empty_path: sandbox.root.path(),
            program: program.into(),
        }
    }

    fn on_root(root: &'a Path, empty_path: &'a Path, program: impl Into<PathBuf>) -> Self {
        Self {
            root,
            empty_path,
            program: program.into(),
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .env("PATH", self.empty_path.join("empty"))
            .env("WHARFIE_DATA_ROOT", self.root)
            .current_dir(self.empty_path)
            .arg("wharfie")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn output(&self, args: &[&str]) -> Result<Output> {
        Ok(self.command(args).output()?)
    }

    fn call(&self, args: &[&str]) -> Result<Value> {
        let out = self.output(args)?;
        ensure!(out.status.success(), "{args:?}: {out:?}");
        Ok(serde_json::from_slice(&out.stdout)?)
    }

    fn refused(&self, args: &[&str]) -> Result<(String, String)> {
        let Output {
            status,
            stdout,
            stderr,
        } = self.output(args)?;
        ensure!(status.code() == Some(1), "{args:?} ended with {status}");
        Ok((String::from_utf8(stdout)?, String::from_utf8(stderr)?))
    }

    fn doctor(&self, extra: &[&str]) -> Result<(Option<i32>, Value)> {
        let mut args = vec!["doctor"];
        args.extend_from_slice(extra);
        let Output {
            status,
            stdout,
            stderr,
        } = self.output(&args)?;
        let code = status.code();
        ensure!(
            matches!(code, Some(0) | Some(2)),
            "doctor {args:?} failed with {status}: {}",
            String::from_utf8_lossy(&stderr)
        );
        Ok((code, serde_json::from_slice(&stdout)?))
    }
}

fn copy_program(source: &str, destination: &Path) -> Result<()> {
    let status = Command::new("cp").arg(source).arg(destination).status()?;
    ensure!(
        status.success(),
        "copy {source} to {destination:?}: {status}"
    );
    Ok(())
}

fn db_user_version(root: &Path) -> Result<i64> {
    let db = rusqlite::Connection::open(root.join("rust-demo/app-typed-workflows.sqlite3"))?;
    Ok(db.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

#[test]
fn prune_previews_then_removes_an_old_revision_without_reopening_its_name() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);
    let preview = ["prune", "--dry-run", "--older-than", "30d", "--json"];
    let apply = ["prune", "--older-than", "30d"];
    v1.refused(&preview)?;
    assert!(!app.path("rust-demo").exists());
    let request = [
        "run",
        "--name",
        "old",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ];
    let first = v1.call(&request)?;
    assert_eq!(v1.call(&preview)?["eligible"], 0);
    rusqlite::Connection::open(app.path("rust-demo/app-typed-workflows.sqlite3"))?
        .execute("UPDATE events SET observed_ms=1 WHERE name='old'", [])?;
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        first["revisionId"].as_str().context("missing revision")?,
        "--if-version",
        "1",
    ])?;
    v1.refused(&apply)?;
    let plan = v2.call(&preview)?;
    assert_eq!(plan["names"], json!(["old"]));
    assert_eq!(plan["removed"], 0);
    assert_eq!(
        v2.call(&["output", "--name", "old"])?["output"],
        first["output"]
    );
    assert_eq!(v2.call(&apply)?["removed"], 1);
    assert_eq!(v2.call(&apply)?["removed"], 0);
    v2.refused(&["inspect", "--name", "old"])?;
    let (_, error) = v2.refused(&request)?;
    assert!(error.contains("pruned"), "{error}");
    Ok(())
}

#[test]
fn quiescent_upgrade_and_rollback_across_two_binaries_fences_old_writers_and_preserves_history()
-> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);

    // 1. Run completed and failed runs on v1, plus a gated run via v1 worker.
    let v1_done = v1.call(&[
        "run",
        "--name",
        "v1-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let r1 = v1_done["revisionId"]
        .as_str()
        .context("missing v1 revision")?
        .to_owned();
    assert_eq!(v1_done["output"], json!(["fixed", false, null]));

    let (fail_stdout, _) = v1.refused(&[
        "run",
        "--name",
        "v1-failed",
        "--activity",
        "probe",
        "--input",
        r#""refuse""#,
    ])?;
    let v1_failed: Value = serde_json::from_str(&fail_stdout)?;
    assert_eq!(v1_failed["status"], "FAILED");

    let gate = Gate::new()?;
    let gate_input = gate.input("drain-me").to_string();
    v1.call(&[
        "start",
        "--name",
        "v1-drain",
        "--workflow",
        "gated",
        "--input",
        &gate_input,
    ])?;
    let worker = app.worker(&["--concurrency", "1"])?;
    gate.entered(1)?;

    // Check v2 has a distinct revision and is fenced on every write command before handoff.
    let v2_pre_status = v2.call(&["admission", "status"])?;
    let r2 = v2_pre_status["revisionId"]
        .as_str()
        .context("missing v2 revision")?
        .to_owned();
    assert_ne!(r1, r2, "two actual binaries must have distinct revisions");
    assert_eq!(v2_pre_status["recorded"]["revisionId"], r1);
    assert_eq!(v2_pre_status["recorded"]["revisionMatches"], false);
    assert_eq!(v2.call(&["trigger-status"])?["inspectingRevisionId"], r2);
    for write_args in [
        &[
            "start",
            "--name",
            "nope",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ][..],
        &[
            "run",
            "--name",
            "nope",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ],
        &[
            "submit",
            "--name",
            "nope",
            "--activity",
            "echo",
            "--input",
            "1",
        ],
        &["worker"],
        &["worker-stop", "--epoch", "3"],
        &["admission", "pause", "--if-version", "0"],
        &["admission", "resume", "--if-version", "0"],
    ] {
        let (_, err) = v2.refused(write_args)?;
        assert!(
            err.contains("different application revision"),
            "{write_args:?}: {err}"
        );
    }

    // 2. Pause admission on v1 while worker is active.
    let paused = v1.call(&["admission", "pause", "--if-version", "0"])?;
    assert_eq!(paused["state"], "PAUSED");
    assert_eq!(paused["version"], 1);
    assert_eq!(paused["pausedRevisionId"], r1);
    assert_eq!(paused["quiescence"]["quiescent"], false);

    // Fresh admissions on v1 are refused while paused, but exact replay of existing run succeeds.
    for blocked in [
        &[
            "start",
            "--name",
            "new-during-pause",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ][..],
        &[
            "run",
            "--name",
            "new-during-pause",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ],
        &[
            "submit",
            "--name",
            "new-during-pause",
            "--activity",
            "echo",
            "--input",
            "1",
        ],
    ] {
        let (_, err) = v1.refused(blocked)?;
        assert!(err.contains("admission is paused"), "{blocked:?}: {err}");
    }
    let replayed = v1.call(&[
        "start",
        "--name",
        "v1-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert_eq!(replayed["status"], "COMPLETED");
    assert_eq!(replayed["revisionId"], r1);

    // Release gate so v1 worker drains v1-drain cleanly while paused.
    gate.release()?;
    app.until("v1-drain", "COMPLETED")?;

    // Even with 0 pending runs, handoff MUST fail while v1 worker still holds RUNNING authority.
    let (_, err) = v2.refused(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;
    assert!(err.contains("stop the worker"), "{err}");

    let status_before_stop = v1.call(&["worker-status"])?;
    let worker_epoch = status_before_stop["epoch"].to_string();
    app.drain(worker, &worker_epoch)?;

    // Candidate inspects admission status before handoff.
    let ready = v2.call(&["admission", "status"])?;
    assert_eq!(ready["state"], "PAUSED");
    assert_eq!(ready["version"], 1);
    assert_eq!(ready["pausedRevisionId"], r1);
    assert_eq!(ready["quiescence"]["quiescent"], true);
    assert_eq!(ready["quiescence"]["readyForHandoff"], true);

    // 3. Commit quiescent upgrade handoff v1 -> v2.
    let handed_off = v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;
    assert_eq!(handed_off["action"], "handoff");
    assert_eq!(handed_off["state"], "OPEN");
    assert_eq!(handed_off["version"], 2);
    assert_eq!(handed_off["fromRevisionId"], r1);
    assert_eq!(handed_off["selectedRevisionId"], r2);
    assert_eq!(handed_off["previousRevisionId"], r1);
    assert_eq!(db_user_version(app.root.path())?, 4);

    // 4. Old v1 binary is now strictly fenced on every write command.
    for fenced in [
        &[
            "start",
            "--name",
            "stale-v1",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ][..],
        &[
            "run",
            "--name",
            "stale-v1",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ],
        &[
            "submit",
            "--name",
            "stale-v1",
            "--activity",
            "echo",
            "--input",
            "1",
        ],
        &["worker"],
        &["admission", "pause", "--if-version", "2"],
        &["admission", "resume", "--if-version", "2"],
        &[
            "signal",
            "--name",
            "v1-done",
            "--signal",
            "approve",
            "--delivery-id",
            "late-1",
            "--payload",
            "true",
        ],
    ] {
        let (_, err) = v1.refused(fenced)?;
        assert!(
            err.contains("different application revision"),
            "{fenced:?}: {err}"
        );
    }

    // 5. Original v1 run history is immutable and readable from v2, and conflicts with new v2 starts.
    let v1_inspected_by_v2 = v2.call(&["inspect", "--name", "v1-done"])?;
    assert_eq!(v1_inspected_by_v2["revisionId"], r1);
    assert_eq!(v1_inspected_by_v2["runId"], v1_done["runId"]);
    assert_eq!(v1_inspected_by_v2["planId"], v1_done["planId"]);
    assert_eq!(v1_inspected_by_v2["eventCount"], v1_done["eventCount"]);
    let v1_output_by_v2 = v2.call(&["output", "--name", "v1-done"])?;
    assert_eq!(v1_output_by_v2["output"], json!(["fixed", false, null]));
    assert_eq!(v1_output_by_v2["revisionId"], r1);
    assert_eq!(
        v2.call(&["inspect", "--name", "v1-failed"])?["revisionId"],
        r1
    );
    let (_, conflict) = v2.refused(&[
        "start",
        "--name",
        "v1-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert!(conflict.contains("conflicts"), "{conflict}");

    // 6. Execute new workflows on v2 and prove v2 binary actually ran them.
    let v2_done = v2.call(&[
        "run",
        "--name",
        "v2-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert_eq!(v2_done["revisionId"], r2);
    assert_eq!(
        v2_done["output"],
        json!({"release": "v2", "echo": ["fixed", false, null]})
    );

    let v2_exclusive = v2.call(&[
        "run",
        "--name",
        "v2-exclusive",
        "--workflow",
        "v2-only",
        "--input",
        r#"{"hello":"world"}"#,
    ])?;
    assert_eq!(v2_exclusive["revisionId"], r2);
    assert_eq!(
        v2_exclusive["output"],
        json!({"release": "v2", "echo": {"hello": "world"}})
    );

    // 7. Test pause + resume abort path on v2.
    let v2_paused = v2.call(&["admission", "pause", "--if-version", "2"])?;
    assert_eq!(v2_paused["version"], 3);
    assert!(
        v2.refused(&[
            "start",
            "--name",
            "blocked-v2",
            "--workflow",
            "fixed",
            "--input",
            "null"
        ])?
        .1
        .contains("admission is paused")
    );
    let v2_resumed = v2.call(&["admission", "resume", "--if-version", "3"])?;
    assert_eq!(v2_resumed["state"], "OPEN");
    assert_eq!(v2_resumed["version"], 4);
    let v2_after_resume = v2.call(&[
        "run",
        "--name",
        "v2-after-resume",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert_eq!(v2_after_resume["revisionId"], r2);

    // 8. Roll back v2 -> v1 via quiescent handoff.
    let pause_for_rollback = v2.call(&["admission", "pause", "--if-version", "4"])?;
    assert_eq!(pause_for_rollback["version"], 5);
    let rolled_back = v1.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r2,
        "--if-version",
        "5",
    ])?;
    assert_eq!(rolled_back["state"], "OPEN");
    assert_eq!(rolled_back["version"], 6);
    assert_eq!(rolled_back["selectedRevisionId"], r1);
    assert_eq!(rolled_back["previousRevisionId"], r2);
    assert_eq!(rolled_back["handoffCount"], 2);

    // v2 is now fenced.
    assert!(
        v2.refused(&[
            "start",
            "--name",
            "stale-v2",
            "--workflow",
            "fixed",
            "--input",
            "null"
        ])?
        .1
        .contains("different application revision")
    );

    // Original v2 runs remain immutable and readable on v1; original v1 runs replay idempotently.
    let v2_inspected_by_v1 = v1.call(&["output", "--name", "v2-exclusive"])?;
    assert_eq!(v2_inspected_by_v1["revisionId"], r2);
    assert_eq!(
        v2_inspected_by_v1["output"],
        json!({"release": "v2", "echo": {"hello": "world"}})
    );
    let v1_replay = v1.call(&[
        "run",
        "--name",
        "v1-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert_eq!(v1_replay["output"], json!(["fixed", false, null]));
    assert_eq!(v1_replay["eventCount"], v1_done["eventCount"]);

    let v1_fresh = v1.call(&[
        "run",
        "--name",
        "v1-after-rollback",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    assert_eq!(v1_fresh["revisionId"], r1);
    assert_eq!(v1_fresh["output"], json!(["fixed", false, null]));

    let final_status = v1.call(&["status"])?;
    assert_eq!(final_status["admission"]["handoffCount"], 2);
    assert_eq!(final_status["admission"]["previousRevisionId"], r2);
    assert_eq!(final_status["work"]["byRevision"][&r1], 4);
    assert_eq!(final_status["work"]["byRevision"][&r2], 3);
    assert_eq!(db_user_version(app.root.path())?, 4);
    Ok(())
}

#[test]
fn handoff_refuses_every_open_and_uncertain_work_state_and_bad_preconditions() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);

    // Seed the store with one completed run so authority exists.
    let seed = v1.call(&[
        "run",
        "--name",
        "seed",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let r1 = seed["revisionId"].as_str().unwrap().to_owned();

    // Handoff without pause -> refused.
    assert!(
        v2.refused(&[
            "admission",
            "handoff",
            "--from-revision",
            &r1,
            "--if-version",
            "0"
        ])?
        .1
        .contains("pause admission")
    );

    // Pause with wrong version -> refused.
    assert!(
        v1.refused(&["admission", "pause", "--if-version", "9"])?
            .1
            .contains("version mismatch")
    );

    // 1. READY run blocks handoff.
    v1.call(&[
        "start",
        "--name",
        "open-ready",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    // Bad preconditions while paused: wrong version, wrong from-revision, self-handoff.
    assert!(
        v2.refused(&[
            "admission",
            "handoff",
            "--from-revision",
            &r1,
            "--if-version",
            "0"
        ])?
        .1
        .contains("version mismatch")
    );
    assert!(
        v2.refused(&[
            "admission",
            "handoff",
            "--from-revision",
            "wrv1_wrong",
            "--if-version",
            "1"
        ])?
        .1
        .contains("does not match --from-revision")
    );
    assert!(
        v1.refused(&[
            "admission",
            "handoff",
            "--from-revision",
            &r1,
            "--if-version",
            "1"
        ])?
        .1
        .contains("use admission resume")
    );
    // READY blocker refused.
    let (_, err) = v2.refused(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;
    assert!(err.contains("ready=1"), "{err}");

    // Resume so we can enqueue SIGNAL_WAITING and WAITING and UNCERTAIN blockers.
    v1.call(&["admission", "resume", "--if-version", "1"])?;

    // Drain open-ready first.
    let w = app.worker(&["--concurrency", "1"])?;
    app.until("open-ready", "COMPLETED")?;
    let ep = v1.call(&["worker-status"])?["epoch"].to_string();
    app.drain(w, &ep)?;

    // 2. SIGNAL_WAITING run blocks handoff (even while authority is IDLE).
    v1.call(&[
        "start",
        "--name",
        "open-signal",
        "--workflow",
        "approval",
        "--input",
        "null",
    ])?;
    assert_eq!(app.inspect("open-signal")?["status"], "SIGNAL_WAITING");
    v1.call(&["admission", "pause", "--if-version", "2"])?;
    let (_, err) = v2.refused(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "3",
    ])?;
    assert!(err.contains("signals=1"), "{err}");

    // Deliver signal while paused to clear open-signal!
    v1.call(&[
        "signal",
        "--name",
        "open-signal",
        "--signal",
        "approve",
        "--delivery-id",
        "sig-1",
        "--payload",
        "true",
    ])?;
    assert_eq!(app.inspect("open-signal")?["status"], "COMPLETED");
    v1.call(&["admission", "resume", "--if-version", "3"])?;

    // 3. WAITING timer run blocks handoff (even while authority is IDLE).
    v1.call(&[
        "start",
        "--name",
        "open-timer",
        "--workflow",
        "elapsed",
        "--input",
        "null",
    ])?;
    assert_eq!(app.inspect("open-timer")?["status"], "WAITING");
    v1.call(&["admission", "pause", "--if-version", "4"])?;
    let (_, err) = v2.refused(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "5",
    ])?;
    assert!(err.contains("timers=1"), "{err}");

    let w = app.worker(&["--concurrency", "1"])?;
    app.until("open-timer", "COMPLETED")?;
    let ep = v1.call(&["worker-status"])?["epoch"].to_string();
    app.drain(w, &ep)?;
    v1.call(&["admission", "resume", "--if-version", "5"])?;

    // 4. UNCERTAIN run (with EMPTY pending table and IDLE authority) MUST block handoff!
    let gate = Gate::new()?;
    let gate_input = gate.input("crash-me").to_string();
    v1.call(&[
        "start",
        "--name",
        "uncertain-run",
        "--workflow",
        "gated",
        "--input",
        &gate_input,
    ])?;
    let mut crashed = app.worker(&["--concurrency", "1"])?;
    gate.entered(1)?;
    let crashed_epoch = v1.call(&["worker-status"])?["epoch"].to_string();
    crashed.crash()?;

    let replacement = app.worker(&["--takeover", &crashed_epoch])?;
    app.until("uncertain-run", "UNCERTAIN")?;
    let repl_epoch = v1.call(&["worker-status"])?["epoch"].to_string();
    app.drain(replacement, &repl_epoch)?;

    // Release the orphaned activity so its transcript completes.
    gate.release()?;
    let transcript = app.transcript()?;
    wait(|| {
        let bytes = fs::read(&transcript)?;
        Ok(bytes
            .windows(18)
            .any(|text| text == br#""type":"completed""#))
    })?;

    v1.call(&["admission", "pause", "--if-version", "6"])?;
    let adm = v2.call(&["admission", "status"])?;
    assert_eq!(adm["quiescence"]["quiescent"], false);
    assert_eq!(adm["quiescence"]["readyForHandoff"], false);
    assert_eq!(adm["quiescence"]["uncertain"], 1);
    assert_eq!(adm["quiescence"]["blockers"][0]["name"], "uncertain-run");
    assert_eq!(adm["quiescence"]["blockers"][0]["status"], "UNCERTAIN");

    let (_, err) = v2.refused(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "7",
    ])?;
    assert!(err.contains("uncertain=1"), "{err}");

    // Reconcile the uncertain run with v1 while still paused; now handoff succeeds!
    let reconciled = app.reconcile("uncertain-run", &transcript).output()?;
    ensure!(reconciled.status.success(), "{reconciled:?}");
    assert_eq!(app.inspect("uncertain-run")?["status"], "COMPLETED");

    let ok = v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "7",
    ])?;
    assert_eq!(ok["action"], "handoff");
    assert_eq!(ok["state"], "OPEN");
    assert_eq!(ok["version"], 8);
    Ok(())
}

#[test]
fn redacted_status_list_and_doctor_cover_pagination_filtering_health_and_redaction() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);

    // 1. Absent store: status/list/admission-status succeed cleanly without creating files; doctor exits 2.
    let absent_status = v1.call(&["status", "--json"])?;
    assert_eq!(absent_status["controlStore"], "absent");
    assert_eq!(absent_status["authority"], "none");
    let absent_list = v1.call(&["list", "--json"])?;
    assert_eq!(absent_list["storePresent"], false);
    assert_eq!(absent_list["items"], json!([]));
    let absent_adm = v1.call(&["admission", "status", "--json"])?;
    assert_eq!(absent_adm["controlStore"], "absent");
    let (code, absent_doc) = v1.doctor(&["--json"])?;
    assert_eq!(code, Some(2));
    assert_eq!(absent_doc["healthy"], false);
    assert_eq!(absent_doc["issues"], json!(["missing-store"]));
    assert!(
        !app.path("rust-demo").exists(),
        "read-only commands must never create a store"
    );

    // 2. Seed sensitive inputs, outputs, signal payloads, and error details across v1 and v2.
    let secret_in = "TOP_SECRET_INPUT_98765";
    let secret_sig = "TOP_SECRET_SIGNAL_54321";
    let input_json = json!({"secret": secret_in}).to_string();
    let r1_run = v1.call(&[
        "run",
        "--name",
        "alpha",
        "--activity",
        "echo",
        "--input",
        &input_json,
    ])?;
    let r1 = r1_run["revisionId"].as_str().unwrap().to_owned();
    let _ = v1.refused(&[
        "run",
        "--name",
        "beta",
        "--activity",
        "probe",
        "--input",
        r#""panic""#,
    ])?;
    v1.call(&[
        "start",
        "--name",
        "gamma",
        "--workflow",
        "approval",
        "--input",
        &input_json,
    ])?;
    let sig_payload = json!({"token": secret_sig}).to_string();
    v1.call(&[
        "signal",
        "--name",
        "gamma",
        "--signal",
        "approve",
        "--delivery-id",
        "sig-secret",
        "--payload",
        &sig_payload,
    ])?;

    // Healthy IDLE store -> doctor exits 0; with --require-worker -> exits 2.
    let (code, doc) = v1.doctor(&[])?;
    assert_eq!(code, Some(0));
    assert_eq!(doc["healthy"], true);
    assert_eq!(doc["issues"], json!([]));
    assert_eq!(doc["storage"]["integrityOk"], true);
    assert_eq!(doc["storage"]["foreignKeysOk"], true);
    let (code, req_doc) = v1.doctor(&["--require-worker"])?;
    assert_eq!(code, Some(2));
    assert_eq!(req_doc["issues"], json!(["worker-not-running"]));

    // v2 doctor on v1 store -> exit 2 with revision-mismatch.
    let (code, mismatch_doc) = v2.doctor(&[])?;
    assert_eq!(code, Some(2));
    assert!(
        mismatch_doc["issues"]
            .as_array()
            .unwrap()
            .contains(&json!("revision-mismatch"))
    );

    // Upgrade to v2 and add two more runs (total 5: alpha, beta, gamma on r1; delta, epsilon on r2).
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    let (code, paused_doc) = v1.doctor(&[])?;
    assert_eq!(code, Some(2));
    assert!(
        paused_doc["issues"]
            .as_array()
            .unwrap()
            .contains(&json!("admission-paused"))
    );
    v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;
    let v2_run = v2.call(&[
        "run",
        "--name",
        "delta",
        "--workflow",
        "v2-only",
        "--input",
        &input_json,
    ])?;
    let r2 = v2_run["revisionId"].as_str().unwrap().to_owned();
    v2.call(&[
        "start",
        "--name",
        "epsilon",
        "--workflow",
        "approval",
        "--input",
        &input_json,
    ])?;

    // 3. Verify strict redaction across status, doctor, admission status, list, and inspect.
    let root_str = app.root.path().to_str().unwrap();
    for report in [
        v2.call(&["status"])?,
        v2.doctor(&[])?.1,
        v2.call(&["admission", "status"])?,
        v2.call(&["list"])?,
        v2.call(&["inspect", "--name", "alpha"])?,
        v2.call(&["inspect", "--name", "beta"])?,
        v2.call(&["inspect", "--name", "gamma"])?,
    ] {
        let serialized = report.to_string();
        assert!(
            !serialized.contains(secret_in),
            "leaked input: {serialized}"
        );
        assert!(
            !serialized.contains(secret_sig),
            "leaked signal: {serialized}"
        );
        assert!(
            !serialized.contains("fencingToken"),
            "leaked fence: {serialized}"
        );
        assert!(
            !serialized.contains(root_str),
            "leaked data root path: {serialized}"
        );
    }

    // 4. Paginate deterministically through all 5 runs with --limit 2.
    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = match &cursor {
            Some(c) => v2.call(&["list", "--limit", "2", "--cursor", c])?,
            None => v2.call(&["list", "--limit", "2"])?,
        };
        for item in page["items"].as_array().unwrap() {
            seen.push(item["name"].as_str().unwrap().to_owned());
        }
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen, vec!["alpha", "beta", "delta", "epsilon", "gamma"]);

    // Filter by --status and --revision.
    let failed_only = v2.call(&["list", "--status", "FAILED"])?;
    assert_eq!(failed_only["items"].as_array().unwrap().len(), 1);
    assert_eq!(failed_only["items"][0]["name"], "beta");
    let r1_only = v2.call(&["list", "--revision", &r1])?;
    assert_eq!(r1_only["items"].as_array().unwrap().len(), 3);
    let r2_only = v2.call(&["list", "--revision", &r2])?;
    assert_eq!(r2_only["items"].as_array().unwrap().len(), 2);

    // Invalid list filters fail closed.
    assert!(v2.refused(&["list", "--limit", "0"]).is_ok());
    assert!(v2.refused(&["list", "--limit", "101"]).is_ok());
    assert!(v2.refused(&["list", "--status", "BOGUS"]).is_ok());
    assert!(
        v2.refused(&["list", "--cursor", "!!!not-base64!!!"])
            .is_ok()
    );

    // 5. Running worker passes doctor --require-worker with exit 0.
    let mut worker_cmd = v2.command(&["worker", "--concurrency", "1"]);
    worker_cmd.stdout(Stdio::null());
    let mut v2_worker = crate::support::Resident(worker_cmd.stderr(Stdio::inherit()).spawn()?);
    wait(|| Ok(v2.call(&["worker-status"])?["status"] == "RUNNING"))?;
    let (code, running_doc) = v2.doctor(&["--require-worker"])?;
    assert_eq!(code, Some(0), "{running_doc}");
    assert_eq!(running_doc["healthy"], true);
    let ep = v2.call(&["worker-status"])?["epoch"].to_string();
    v2.call(&["worker-stop", "--epoch", &ep])?;
    ensure!(v2_worker.exit()?.success(), "v2 worker did not drain");

    // 6. Verify doctor flags `idle-with-pending-work` and `blocked-work`.
    v2.call(&[
        "start",
        "--name",
        "queued-idle",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let (code, idle_pending_doc) = v2.doctor(&[])?;
    assert_eq!(code, Some(2));
    assert!(
        idle_pending_doc["issues"]
            .as_array()
            .unwrap()
            .contains(&json!("idle-with-pending-work"))
    );

    // 7. Doctor exits 1 (with empty stdout) on corrupt SQLite database.
    let db_path = app.path("rust-demo/app-typed-workflows.sqlite3");
    let mut bytes = fs::read(&db_path)?;
    for byte in bytes.iter_mut().take(100) {
        *byte ^= 0xaa;
    }
    fs::write(&db_path, bytes)?;
    let (corrupt_out, corrupt_err) = v2.refused(&["doctor"])?;
    assert!(
        corrupt_out.is_empty(),
        "corrupt DB must emit no partial JSON: {corrupt_out}"
    );
    assert!(!corrupt_err.is_empty());

    // 8. Doctor detects `blocked-work` and `destination-error` in a separate sandbox.
    let diag_box = Sandbox::new(TYPED)?;
    let diag_v1 = Bin::new(&diag_box, TYPED);
    let gate = Gate::new()?;
    let gate_input = gate.input("diag").to_string();
    diag_v1.call(&[
        "start",
        "--name",
        "diag-lost",
        "--workflow",
        "gated",
        "--input",
        &gate_input,
    ])?;
    let mut w = diag_box.worker(&["--concurrency", "1"])?;
    gate.entered(1)?;
    let ep = diag_v1.call(&["worker-status"])?["epoch"].to_string();
    w.crash()?;
    let repl = diag_box.worker(&["--takeover", &ep])?;
    diag_box.until("diag-lost", "UNCERTAIN")?;
    let repl_ep = diag_v1.call(&["worker-status"])?["epoch"].to_string();
    diag_box.drain(repl, &repl_ep)?;
    gate.release()?;
    // Bind a missing destination DB row to verify `destination-error` detection.
    {
        let conn =
            rusqlite::Connection::open(diag_box.path("rust-demo/app-typed-workflows.sqlite3"))?;
        conn.execute("INSERT INTO destination VALUES (1, 'deadbeef')", [])?;
    }
    let (code, diag_doc) = diag_v1.doctor(&[])?;
    assert_eq!(code, Some(2));
    let issues = diag_doc["issues"].as_array().unwrap();
    assert!(issues.contains(&json!("blocked-work")), "{diag_doc}");
    assert!(issues.contains(&json!("destination-error")), "{diag_doc}");
    assert_eq!(diag_doc["storage"]["destinationStatus"], "error");
    assert_eq!(diag_doc["storage"]["attemptTranscriptFiles"], 1);

    // 9. Doctor succeeds on a freshly copied executable.
    let changed_box = Sandbox::new(TYPED)?;
    let copied = changed_box.path("copied-app");
    copy_program(TYPED, &copied)?;
    let copied_bin = Bin::new(&changed_box, &copied);
    copied_bin.call(&[
        "run",
        "--name",
        "ok",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let (code, clean_doc) = copied_bin.doctor(&[])?;
    assert_eq!(code, Some(0), "{clean_doc}");
    Ok(())
}

#[test]
fn offline_backup_and_restore_preserve_multi_revision_history_timers_signals_and_reject_tampering()
-> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);

    // Build a multi-revision store: v1 completed run, upgrade -> v2, v2 completed + ready + timer + signal.
    let r1_done = v1.call(&[
        "run",
        "--name",
        "r1-done",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let r1 = r1_done["revisionId"].as_str().unwrap().to_owned();
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;

    let r2_done = v2.call(&[
        "run",
        "--name",
        "r2-done",
        "--workflow",
        "v2-only",
        "--input",
        r#""before-backup""#,
    ])?;
    let r2 = r2_done["revisionId"].as_str().unwrap().to_owned();
    v2.call(&[
        "start",
        "--name",
        "r2-ready",
        "--workflow",
        "v2-only",
        "--input",
        r#""queued-across-backup""#,
    ])?;
    let timer_before = v2.call(&[
        "start",
        "--name",
        "r2-timer",
        "--workflow",
        "slow-timer",
        "--input",
        "null",
    ])?;
    assert_eq!(timer_before["status"], "WAITING");
    let signal_before = v2.call(&[
        "start",
        "--name",
        "r2-signal",
        "--workflow",
        "approval",
        "--input",
        "null",
    ])?;
    assert_eq!(signal_before["status"], "SIGNAL_WAITING");
    v2.call(&[
        "start",
        "--name",
        "cancelled",
        "--workflow",
        "approval",
        "--input",
        "null",
    ])?;
    v2.call(&["cancel", "--name", "cancelled", "--request-id", "stop-1"])?;

    let out_dir = tempfile::tempdir()?;
    let archive = out_dir.path().join("checkpoint.wharfie");
    let archive_str = archive.to_str().unwrap();

    // Negative backup paths: missing confirmations, wrong revision, inside data root, running worker.
    assert!(
        v2.refused(&["backup", "--file", archive_str, "--confirm-stopped"])?
            .1
            .contains("--confirm-sensitive-output")
    );
    assert!(
        v2.refused(&[
            "backup",
            "--file",
            archive_str,
            "--confirm-sensitive-output"
        ])?
        .1
        .contains("--confirm-stopped")
    );
    assert!(
        v1.refused(&[
            "backup",
            "--file",
            archive_str,
            "--confirm-stopped",
            "--confirm-sensitive-output",
        ])?
        .1
        .contains("different application revision")
    );
    let inside = app.path("inside.wharfie");
    assert!(
        v2.refused(&[
            "backup",
            "--file",
            inside.to_str().unwrap(),
            "--confirm-stopped",
            "--confirm-sensitive-output",
        ])?
        .1
        .contains("outside WHARFIE_DATA_ROOT")
    );

    // Valid offline backup.
    let backup_receipt = v2.call(&[
        "backup",
        "--file",
        archive_str,
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    let sha = backup_receipt["manifestSha256"]
        .as_str()
        .context("missing manifestSha256")?
        .to_owned();
    assert_eq!(sha.len(), 64);
    assert_eq!(backup_receipt["revisionId"], r2);
    assert_eq!(backup_receipt["admission"]["previousRevisionId"], r1);
    assert_eq!(backup_receipt["admission"]["handoffCount"], 1);
    assert_eq!(backup_receipt["runs"]["total"], 6);
    assert_eq!(backup_receipt["runs"]["cancelled"], 1);
    assert_eq!(backup_receipt["runs"]["completed"], 2);
    assert_eq!(backup_receipt["runs"]["ready"], 1);
    assert_eq!(backup_receipt["runs"]["timers"], 1);
    assert_eq!(backup_receipt["runs"]["signals"], 1);
    assert_eq!(fs::metadata(&archive)?.permissions().mode() & 0o777, 0o600);

    // Never clobber an existing backup file.
    assert!(
        v2.refused(&[
            "backup",
            "--file",
            archive_str,
            "--confirm-stopped",
            "--confirm-sensitive-output",
        ])?
        .1
        .contains("already exists")
    );

    // Negative restore paths.
    let restore_parent = tempfile::tempdir()?;
    let empty_existing = restore_parent.path().join("existing-empty");
    fs::create_dir(&empty_existing)?;
    let v2_existing = Bin::on_root(&empty_existing, app.root.path(), TYPED_V2);
    assert!(
        v2_existing
            .refused(&[
                "restore",
                "--file",
                archive_str,
                "--manifest-sha256",
                &sha,
                "--confirm-source-fenced",
            ])?
            .1
            .contains("already exists")
    );

    let bad_root = restore_parent.path().join("never-created");
    let v2_bad = Bin::on_root(&bad_root, app.root.path(), TYPED_V2);
    let v1_bad = Bin::on_root(&bad_root, app.root.path(), TYPED);

    // Missing --confirm-source-fenced.
    assert!(
        v2_bad
            .refused(&["restore", "--file", archive_str, "--manifest-sha256", &sha])?
            .1
            .contains("--confirm-source-fenced")
    );
    // Wrong manifest digest.
    let wrong_sha = "0".repeat(64);
    assert!(
        v2_bad
            .refused(&[
                "restore",
                "--file",
                archive_str,
                "--manifest-sha256",
                &wrong_sha,
                "--confirm-source-fenced",
            ])?
            .1
            .contains("SHA-256 mismatch")
    );
    // Wrong executable revision (v1 binary trying to restore v2 backup).
    assert!(
        v1_bad
            .refused(&[
                "restore",
                "--file",
                archive_str,
                "--manifest-sha256",
                &sha,
                "--confirm-source-fenced",
            ])?
            .1
            .contains("different application revision")
    );
    // Symlinked archive rejected.
    let link_archive = out_dir.path().join("link.wharfie");
    symlink(&archive, &link_archive)?;
    assert!(
        v2_bad
            .refused(&[
                "restore",
                "--file",
                link_archive.to_str().unwrap(),
                "--manifest-sha256",
                &sha,
                "--confirm-source-fenced",
            ])
            .is_ok()
    );
    // Tampered DB byte, trailing byte, and truncated archive all refused.
    let orig = fs::read(&archive)?;
    for (label, bytes) in [
        ("tampered-db", {
            let mut b = orig.clone();
            *b.last_mut().unwrap() ^= 0x01;
            b
        }),
        ("trailing-byte", [&orig[..], &[0u8]].concat()),
        ("truncated", orig[..orig.len() - 10].to_vec()),
    ] {
        let p = out_dir.path().join(label);
        fs::write(&p, bytes)?;
        assert!(
            v2_bad
                .refused(&[
                    "restore",
                    "--file",
                    p.to_str().unwrap(),
                    "--manifest-sha256",
                    &sha,
                    "--confirm-source-fenced",
                ])
                .is_ok(),
            "accepted {label}"
        );
    }
    assert!(
        !bad_root.exists(),
        "failed restores must never leave target root behind"
    );

    // Valid restore into an absent WHARFIE_DATA_ROOT.
    let restored_root = restore_parent.path().join("recovered");
    let v2_restored = Bin::on_root(&restored_root, app.root.path(), TYPED_V2);
    let restore_receipt = v2_restored.call(&[
        "restore",
        "--file",
        archive_str,
        "--manifest-sha256",
        &sha,
        "--confirm-source-fenced",
    ])?;
    assert_eq!(restore_receipt["kind"], "wharfie.resident.restore");
    assert_eq!(restore_receipt["manifestSha256"], sha);
    assert_eq!(restore_receipt["runs"]["total"], 6);
    assert_eq!(restore_receipt["runs"]["cancelled"], 1);
    let cancelled = v2_restored.call(&["inspect", "--name", "cancelled"])?;
    assert_eq!(cancelled["status"], "CANCELLED");
    assert_eq!(cancelled["cancellationRequest"]["requestId"], "stop-1");

    // Verify restored store state before starting any worker.
    let restored_status = v2_restored.call(&["status"])?;
    assert_eq!(restored_status["recorded"]["mode"], "IDLE");
    assert_eq!(restored_status["admission"]["previousRevisionId"], r1);
    assert_eq!(restored_status["admission"]["handoffCount"], 1);
    assert_eq!(db_user_version(&restored_root)?, 4);

    // Historical v1 and v2 runs are completely intact.
    let r1_after = v2_restored.call(&["output", "--name", "r1-done"])?;
    assert_eq!(r1_after["revisionId"], r1);
    assert_eq!(r1_after["output"], json!(["fixed", false, null]));
    let r2_after = v2_restored.call(&["output", "--name", "r2-done"])?;
    assert_eq!(r2_after["revisionId"], r2);
    assert_eq!(
        r2_after["output"],
        json!({"release": "v2", "echo": "before-backup"})
    );

    // Timer and signal waits preserved exact durable IDs and deadline.
    let timer_after = v2_restored.call(&["inspect", "--name", "r2-timer"])?;
    assert_eq!(timer_after["timerId"], timer_before["timerId"]);
    assert_eq!(timer_after["dueAtUnixMs"], timer_before["dueAtUnixMs"]);
    let signal_after = v2_restored.call(&["inspect", "--name", "r2-signal"])?;
    assert_eq!(signal_after["signalWaitId"], signal_before["signalWaitId"]);

    // Deliver signal and start v2 worker on the restored store to finish all pending work!
    v2_restored.call(&[
        "signal",
        "--name",
        "r2-signal",
        "--signal",
        "approve",
        "--delivery-id",
        "restored-sig-1",
        "--payload",
        r#"{"restored":true}"#,
    ])?;
    let mut worker_cmd = v2_restored.command(&["worker", "--concurrency", "2"]);
    worker_cmd.stdout(Stdio::null());
    let mut worker = crate::support::Resident(worker_cmd.stderr(Stdio::inherit()).spawn()?);
    for name in ["r2-ready", "r2-timer", "r2-signal"] {
        wait(|| Ok(v2_restored.call(&["inspect", "--name", name])?["status"] == "COMPLETED"))?;
    }
    let ep = v2_restored.call(&["worker-status"])?["epoch"].to_string();
    v2_restored.call(&["worker-stop", "--epoch", &ep])?;
    ensure!(worker.exit()?.success(), "restored worker did not drain");

    assert_eq!(
        v2_restored.call(&["output", "--name", "r2-ready"])?["output"],
        json!({"release": "v2", "echo": "queued-across-backup"})
    );
    let timer_out = v2_restored.call(&["output", "--name", "r2-timer"])?["output"].clone();
    assert_eq!(timer_out["release"], "v2");
    assert_eq!(timer_out["echo"]["dueAt"], timer_before["dueAtUnixMs"]);
    assert!(
        timer_out["echo"]["firedAt"].as_u64().unwrap()
            >= timer_before["dueAtUnixMs"].as_u64().unwrap()
    );
    assert_eq!(
        v2_restored.call(&["output", "--name", "r2-signal"])?["output"],
        json!({"restored": true})
    );

    // Pause admission on the restored store, back up while PAUSED, and verify
    // a second restore preserves the PAUSED admission state until resumed.
    let paused = v2_restored.call(&["admission", "pause", "--if-version", "2"])?;
    assert_eq!(paused["state"], "PAUSED");
    assert_eq!(paused["version"], 3);
    let paused_archive = out_dir.path().join("paused-checkpoint.wharfie");
    let paused_backup = v2_restored.call(&[
        "backup",
        "--file",
        paused_archive.to_str().unwrap(),
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert_eq!(paused_backup["admission"]["state"], "PAUSED");
    let paused_sha = paused_backup["manifestSha256"].as_str().unwrap();
    let paused_root = restore_parent.path().join("recovered-paused");
    let v2_paused_restored = Bin::on_root(&paused_root, app.root.path(), TYPED_V2);
    v2_paused_restored.call(&[
        "restore",
        "--file",
        paused_archive.to_str().unwrap(),
        "--manifest-sha256",
        paused_sha,
        "--confirm-source-fenced",
    ])?;
    assert_eq!(
        v2_paused_restored.call(&["admission", "status"])?["state"],
        "PAUSED"
    );
    assert!(
        v2_paused_restored
            .refused(&[
                "start",
                "--name",
                "blocked-after-restore",
                "--workflow",
                "fixed",
                "--input",
                "null",
            ])?
            .1
            .contains("admission is paused")
    );
    v2_paused_restored.call(&["admission", "resume", "--if-version", "3"])?;
    assert_eq!(
        v2_paused_restored.call(&[
            "run",
            "--name",
            "allowed-after-resume",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ])?["status"],
        "COMPLETED"
    );
    Ok(())
}

#[test]
fn offline_backup_refuses_running_worker_and_uncertain_runs() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let gate = Gate::new()?;
    let gate_input = gate.input("held").to_string();
    v1.call(&[
        "start",
        "--name",
        "held",
        "--workflow",
        "gated",
        "--input",
        &gate_input,
    ])?;
    let mut worker = app.worker(&["--concurrency", "1"])?;
    gate.entered(1)?;

    let out_dir = tempfile::tempdir()?;
    let archive = out_dir.path().join("nope.wharfie");
    let archive_str = archive.to_str().unwrap();

    // Backup refused while worker is RUNNING.
    let (_, err) = v1.refused(&[
        "backup",
        "--file",
        archive_str,
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert!(err.contains("stop the worker"), "{err}");
    assert!(!archive.exists());

    // Crash worker, take over -> run becomes UNCERTAIN; drain to IDLE -> backup STILL refused!
    let ep = v1.call(&["worker-status"])?["epoch"].to_string();
    worker.crash()?;
    let repl = app.worker(&["--takeover", &ep])?;
    app.until("held", "UNCERTAIN")?;
    let repl_ep = v1.call(&["worker-status"])?["epoch"].to_string();
    app.drain(repl, &repl_ep)?;

    let (_, err) = v1.refused(&[
        "backup",
        "--file",
        archive_str,
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert!(err.contains("uncertain"), "{err}");
    assert!(!archive.exists());
    gate.release()?;
    Ok(())
}

#[test]
fn revision_handoff_and_backup_preserve_service_epoch_and_managed_writes() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);

    v1.call(&[
        "submit",
        "--name",
        "writer-run",
        "--activity",
        "save",
        "--input",
        r#"{"entries":[{"key":"invoice-42","value":{"paid":true}}]}"#,
    ])?;
    let service = Resident(app.command(&["service", "run"]).spawn()?);
    let r1_done = app.until("writer-run", "COMPLETED")?;
    let r1 = r1_done["revisionId"].as_str().unwrap().to_owned();
    let r1_epoch = r1_done["epoch"].as_i64().unwrap();
    app.drain(service, &r1_epoch.to_string())?;
    let state_path = app.path("rust-demo/state-typed-workflows.sqlite3");
    let original: (String, String) = rusqlite::Connection::open(&state_path)?.query_row(
        "SELECT destination_id, decision FROM decisions",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    let adm = v2.call(&["admission", "status"])?;
    assert_eq!(adm["quiescence"]["readyForHandoff"], true);
    assert_eq!(adm["recorded"]["managedWorkerEpoch"], r1_epoch);
    let out_dir = tempfile::tempdir()?;
    let handed_off = v2.call(&[
        "admission",
        "handoff",
        "--from-revision",
        &r1,
        "--if-version",
        "1",
    ])?;
    let new_epoch = handed_off["epoch"].as_i64().unwrap();
    assert!(new_epoch > r1_epoch);

    // Run a v2 workflow and back up BOTH control and state stores via v2 CLI.
    v2.call(&[
        "run",
        "--name",
        "v2-run",
        "--workflow",
        "v2-only",
        "--input",
        r#""after-handoff""#,
    ])?;
    let archive = out_dir.path().join("two-stores.wharfie");
    let backup_receipt = v2.call(&[
        "backup",
        "--file",
        archive.to_str().unwrap(),
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert_eq!(backup_receipt["destinationIncluded"], true);
    let sha = backup_receipt["manifestSha256"].as_str().unwrap();

    // Restore into a fresh absent WHARFIE_DATA_ROOT and verify BOTH stores + auxiliary tables.
    let restore_parent = tempfile::tempdir()?;
    let restored_root = restore_parent.path().join("restored-two-stores");
    let v2_restored = Bin::on_root(&restored_root, app.root.path(), TYPED_V2);
    let restore_receipt = v2_restored.call(&[
        "restore",
        "--file",
        archive.to_str().unwrap(),
        "--manifest-sha256",
        sha,
        "--confirm-source-fenced",
    ])?;
    assert_eq!(restore_receipt["destinationRestored"], true);

    let (code, restored_doc) = v2_restored.doctor(&[])?;
    assert_eq!(code, Some(0), "{restored_doc}");
    assert_eq!(restored_doc["storage"]["destinationStatus"], "verified");
    assert_eq!(restored_doc["recorded"]["managedWorkerEpoch"], r1_epoch);
    assert_eq!(restored_doc["recorded"]["managedWorkerActive"], false);
    assert_eq!(
        v2_restored.call(&["output", "--name", "writer-run"])?["revisionId"],
        r1
    );
    assert_eq!(
        v2_restored.call(&["output", "--name", "v2-run"])?["output"],
        json!({"release": "v2", "echo": "after-handoff"})
    );

    // Confirm restored state-typed-workflows.sqlite3 contains exact entries and decisions.
    let restored_state =
        rusqlite::Connection::open(restored_root.join("rust-demo/state-typed-workflows.sqlite3"))?;
    let entry_val: String = restored_state.query_row(
        "SELECT value FROM entries WHERE key='invoice-42'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(entry_val, r#"{"paid":true}"#);
    let decision_val: String = restored_state.query_row(
        "SELECT decision FROM decisions WHERE destination_id=?1",
        [&original.0],
        |r| r.get(0),
    )?;
    assert_eq!(decision_val, original.1);

    // Negative check: unbound stray state DB on a store without destination row refuses backup & alerts doctor.
    let stray_box = Sandbox::new(TYPED)?;
    let stray_v1 = Bin::new(&stray_box, TYPED);
    stray_v1.call(&[
        "run",
        "--name",
        "only",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    fs::write(
        stray_box.path("rust-demo/state-typed-workflows.sqlite3"),
        b"orphan",
    )?;
    let (code, stray_doc) = stray_v1.doctor(&[])?;
    assert_eq!(code, Some(2));
    assert!(
        stray_doc["issues"]
            .as_array()
            .unwrap()
            .contains(&json!("unbound-destination")),
        "{stray_doc}"
    );
    let stray_archive = out_dir.path().join("stray.wharfie");
    let (_, stray_err) = stray_v1.refused(&[
        "backup",
        "--file",
        stray_archive.to_str().unwrap(),
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert!(stray_err.contains("unbound destination"), "{stray_err}");
    Ok(())
}

/// `status`, `doctor` and `admission pause` replay the whole retained history
/// under one SQLite lock, for longer than SQLite's usual five seconds if it is
/// long enough. That may delay a live worker, but never cost it an attempt.
#[test]
fn a_long_inspection_delays_a_live_worker_without_losing_its_attempt() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "gated", gate.input("once"))?;
    let mut worker = app.worker(&[])?;
    gate.entered(1)?;
    let reader = rusqlite::Connection::open(app.path("rust-demo/app-typed-workflows.sqlite3"))?;
    reader.execute_batch("BEGIN; SELECT * FROM authority;")?;
    gate.release()?;
    thread::sleep(Duration::from_secs(7));
    assert!(worker.0.try_wait()?.is_none(), "the worker gave up");
    reader.execute_batch("COMMIT")?;
    assert_eq!(app.until("work", "COMPLETED")?["epoch"], 1);
    assert_eq!(gate.visits(), "once\n");
    app.drain(worker, "1")
}

/// A crash between creating the application state and committing its binding
/// leaves an unused store, which the next managed write adopts. It must not
/// block an upgrade or a backup until then.
#[test]
fn an_interrupted_binding_blocks_neither_handoff_nor_backup() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let v1 = Bin::new(&app, TYPED);
    let v2 = Bin::new(&app, TYPED_V2);
    v1.call(&[
        "start",
        "--name",
        "seed",
        "--workflow",
        "fixed",
        "--input",
        "null",
    ])?;
    let control = rusqlite::Connection::open(app.path("rust-demo/app-typed-workflows.sqlite3"))?;
    control.execute_batch(
        "CREATE TRIGGER lose_binding BEFORE INSERT ON destination
         BEGIN SELECT RAISE(ABORT, 'lost binding'); END;",
    )?;
    let save = |name| ["submit", "--name", name, "--activity", "save", "--input"];
    let input = r#"[{"key":"k","value":1}]"#;
    v1.call(&[&save("lost")[..], &[input]].concat())?;
    let worker = app.worker(&[])?;
    let lost = app.until("lost", "UNCERTAIN")?;
    app.until("seed", "COMPLETED")?;
    app.drain(worker, "1")?;
    control.execute_batch("DROP TRIGGER lose_binding")?;
    let state = app.path("rust-demo/state-typed-workflows.sqlite3");
    assert!(state.exists(), "the interruption left no store behind");

    let file = app.path("decision.json");
    let decision = json!({
        "runId": lost["runId"], "expectedVersion": lost["eventCount"],
        "attemptId": lost["attemptId"], "uncertaintyEventId": lost["uncertaintyEventId"],
        "requestId": "review", "effectCheckRef": "none", "reason": "interrupted",
    });
    fs::write(&file, decision.to_string())?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
    v1.call(&[
        "retire-unknown",
        "--name",
        "lost",
        "--decision-file",
        file.to_str().unwrap(),
        "--confirm-runner-stopped",
        "--confirm-helpers-stopped",
        "--confirm-no-transcript",
    ])?;

    let (code, report) = v1.doctor(&[])?;
    assert_eq!(code, Some(0), "{report}");
    let archives = tempfile::tempdir()?;
    let archive = archives.path().join("unused.wharfie");
    let backup = [
        "backup",
        "--file",
        archive.to_str().unwrap(),
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ];
    assert_eq!(v1.call(&backup)?["destinationIncluded"], false);
    v1.call(&["admission", "pause", "--if-version", "0"])?;
    let from = lost["revisionId"].as_str().context("missing revision")?;
    let handoff = |version| {
        [
            "admission",
            "handoff",
            "--from-revision",
            from,
            "--if-version",
            version,
        ]
    };

    // One retained value makes it another ledger's state again.
    let db = rusqlite::Connection::open(&state)?;
    db.execute(
        "INSERT INTO entries VALUES ('k', '2', 'other', 'digest')",
        [],
    )?;
    let (_, refusal) = v2.refused(&handoff("1"))?;
    assert!(refusal.contains("unbound destination"), "{refusal}");
    db.execute("DELETE FROM entries", [])?;
    drop(db);

    v2.call(&handoff("1"))?;
    let (code, report) = v2.doctor(&[])?;
    assert_eq!(code, Some(0), "{report}");
    Ok(())
}
