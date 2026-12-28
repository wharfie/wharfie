//! What an activity, the argument mapper and the ordinary CLI may rely on.
use crate::{
    STEADY, TYPED,
    support::{Gate, Sandbox, ended, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs, os::unix::process::CommandExt, path::Path, process::Command, thread, time::Duration,
};

impl Sandbox {
    fn probe(&self, kind: &str) -> Result<(bool, Value)> {
        let input = json!(kind).to_string();
        let output = self
            .command(&["run", "--name", kind, "--activity", "probe"])
            .args(["--input", &input])
            .output()?;
        Ok((output.status.success(), self.inspect(kind)?))
    }
}

#[test]
fn result_only_prints_one_json_value_on_completion_and_replay() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let check = |name: &str, request: &[&str], expected: &str| -> Result<()> {
        let mut run = app.command(&["run", "--name", name, "--result-only"]);
        run.args(request);
        for _ in 0..2 {
            let output = run.output()?;
            assert!(output.status.success(), "{output:?}");
            assert_eq!(output.stdout, format!("{expected}\n").as_bytes());
        }
        Ok(())
    };
    for (name, input) in [
        ("null", "null"),
        ("boolean", "false"),
        ("number", "0"),
        ("string", r#""a\n\"b""#),
        ("receipt", r#"{"output":[false,null]}"#),
    ] {
        check(name, &["--activity", "echo", "--input", input], input)?;
    }

    let gate = Gate::new()?;
    gate.release()?;
    let input = gate.input("once").to_string();
    let workflow = ["--workflow", "gated", "--input", &input];
    check("work", &workflow, r#""once""#)?;
    assert_eq!(gate.visits(), "once\n");
    Ok(())
}

#[test]
fn result_only_leaves_stdout_empty_unless_completed() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.start("cancelled", "fixed", Value::Null)?;
    app.cancel("cancelled")?;
    for (name, selector, id, input, status) in [
        ("cancelled", "--workflow", "fixed", "null", "CANCELLED"),
        ("failed", "--activity", "probe", r#""refuse""#, "FAILED"),
        ("lost", "--activity", "probe", r#""exit""#, "UNCERTAIN"),
    ] {
        let run = ["run", "--name", name, "--result-only"];
        let args = [run, [selector, id, "--input", input]].concat();
        for _ in 0..2 {
            let (stdout, stderr) = app.refused(&args)?;
            assert!(stdout.is_empty(), "{stdout}");
            assert!(stderr.contains(status), "{stderr}");
        }
        assert_eq!(app.inspect(name)?["status"], status);
    }
    Ok(())
}

#[test]
fn an_activity_sees_only_its_role_and_a_private_directory() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let (completed, _) = app.probe("surroundings")?;
    assert!(completed);
    let seen = app.output("surroundings")?;
    let variables = seen["variables"].as_object().context("variables")?;
    // macOS adds its own variable to every process.
    let mut names: Vec<_> = variables.keys().collect();
    names.retain(|name| !name.starts_with("__CF"));
    assert_eq!(names, ["WHARFIE_NATIVE_MODE"]);
    let directory = Path::new(seen["directory"].as_str().context("directory")?);
    assert_ne!(directory, app.root.path());
    assert!(!directory.exists(), "scratch was not removed");
    assert!(!app.path("relative").exists());
    assert_eq!(app.attempts()?.len(), 0, "a committed attempt left files");
    Ok(())
}

#[test]
fn a_reported_failure_is_final_but_a_lost_process_is_uncertain() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    for (kind, code) in [("refuse", "refused"), ("panic", "protocol-failed")] {
        let (completed, run) = app.probe(kind)?;
        assert!(!completed);
        assert_eq!(run["status"], "FAILED", "{kind}");
        assert_eq!(run["logCount"], 1);
        let (stdout, _) = app.refused(&["output", "--name", kind])?;
        let output: Value = serde_json::from_str(&stdout)?;
        assert_eq!(output["error"]["code"], code);
        assert!(!stdout.contains("secret"));
    }
    assert_eq!(app.attempts()?.len(), 0);
    for (count, kind) in ["exit", "abort"].into_iter().enumerate() {
        let (completed, run) = app.probe(kind)?;
        assert!(!completed);
        assert_eq!(run["status"], "UNCERTAIN", "{kind}");
        // The logs from before the crash are kept for the operator.
        let transcripts = app.attempts()?;
        assert_eq!(transcripts.len(), count + 1, "{transcripts:?}");
        for transcript in transcripts {
            assert!(fs::read(&transcript)?.windows(7).any(|t| t == b"Probing"));
            let refused = app.reconcile(kind, &transcript).output()?;
            assert!(!refused.status.success());
        }
    }
    Ok(())
}

#[test]
fn a_launch_that_fails_claims_nothing_and_resumes_once_repaired() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.start("queued", "fixed", Value::Null)?;
    // Nothing can be launched while a file has the directory's name.
    let attempts = app.path("rust-demo/attempts");
    fs::write(&attempts, "")?;
    let worker = app.worker(&[])?;
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "RUNNING"))?;
    thread::sleep(Duration::from_millis(600));
    let paused = app.call(&["worker-status"])?;
    assert_eq!(
        (&paused["ready"], &paused["started"]),
        (&json!(1), &json!(0))
    );
    fs::remove_file(&attempts)?;
    app.until("queued", "COMPLETED")?;
    app.drain(worker, "1")?;

    fs::remove_dir(&attempts)?;
    fs::write(&attempts, "")?;
    let run = ["run", "--name", "now", "--activity", "echo", "--input", "1"];
    let (_, error) = app.refused(&run)?;
    assert!(error.contains("activity not started"), "{error}");
    assert_eq!(app.inspect("now")?["status"], "READY");
    fs::remove_file(&attempts)?;
    let resumed = app.call(&["resume", "--name", "now", "--takeover", "2"])?;
    assert_eq!(resumed["output"], 1);
    Ok(())
}

#[test]
fn a_program_that_cannot_reach_its_activities_starts_nothing() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.start("queued", "fixed", Value::Null)?;
    let direct = ["run", "--name", "now", "--activity", "echo", "--input", "1"];
    // Without the check, the first would claim its run, the second never end.
    for args in [&direct[..], &["worker"]] {
        // The resident itself has what this program needs. An activity doesn't.
        let mut command = app.command(args);
        command.arg0("configured").env("CONFIGURATION", "set");
        let output = command.output()?;
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        assert!(output.stdout.is_empty());
        let error = String::from_utf8(output.stderr)?;
        assert!(error.contains("CONFIGURATION is required"), "{error}");
        assert!(error.contains("can't run an activity"), "{error}");
    }
    let status = app.call(&["worker-status"])?;
    assert_eq!((&status["epoch"], &status["ready"]), (&json!(0), &json!(1)));
    assert!(app.inspect("now").is_err());
    let left = fs::read_dir(app.root.path())?.count();
    assert_eq!(left, 2, "expected only the store and the empty PATH");
    Ok(())
}

// Only the copy process may hold the executable open for writing. Otherwise a
// parallel test can fork with that descriptor and Linux can reject our exec
// with ETXTBSY even after fs::copy has returned.
pub fn copy_program(source: &str, destination: &Path) -> Result<()> {
    let status = Command::new("cp").arg(source).arg(destination).status()?;
    ensure!(
        status.success(),
        "copy {source} to {destination:?}: {status}"
    );
    Ok(())
}

#[test]
fn a_program_that_cannot_guard_its_activities_starts_nothing() -> Result<()> {
    let mut app = Sandbox::new(TYPED)?;
    app.start("queued", "fixed", Value::Null)?;
    app.program = app.path("installed");
    copy_program(TYPED, &app.program)?;
    fs::write(app.path("installed.unguarded"), "")?;
    let (_, error) = app.refused(&["worker"])?;
    assert!(error.contains("did not end an activity"), "{error}");
    let status = app.call(&["worker-status"])?;
    assert_eq!((&status["epoch"], &status["ready"]), (&json!(0), &json!(1)));
    Ok(())
}

#[test]
fn a_changed_program_must_reach_an_activity_again() -> Result<()> {
    let mut app = Sandbox::new(TYPED)?;
    let installed = app.path("installed");
    copy_program(TYPED, &installed)?;
    app.program = installed.clone();
    let worker = app.worker(&[])?;
    app.start("first", "fixed", Value::Null)?;
    app.until("first", "COMPLETED")?;

    // The bytes stay the same, but something about the file changes. macOS
    // then sometimes refuses to run it, and here its own `main` does.
    app.program = TYPED.into();
    fs::write(app.path("installed.broken"), "")?;
    fs::hard_link(&installed, app.path("link"))?;
    app.start("second", "fixed", Value::Null)?;
    thread::sleep(Duration::from_secs(1));
    assert_eq!(app.inspect("second")?["status"], "READY");
    fs::remove_file(app.path("installed.broken"))?;
    app.until("second", "COMPLETED")?;
    app.drain(worker, "1")
}

#[test]
fn a_new_data_root_needs_no_temporary_directory() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let mut run = app.command(&["run", "--name", "now", "--activity", "echo", "--input", "1"]);
    run.env("WHARFIE_DATA_ROOT", app.path("new/data"));
    run.env("TMPDIR", app.path("missing"));
    let output = run.output()?;
    assert!(output.status.success(), "{output:?}");
    for (directory, only) in [("new", "data"), ("new/data", "rust-demo")] {
        let mut left = Vec::new();
        for entry in fs::read_dir(app.path(directory))? {
            left.push(entry?.file_name());
        }
        assert_eq!(left, [only]);
    }
    Ok(())
}

#[test]
fn work_left_in_the_background_ends_with_the_attempt() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    assert!(app.probe("background")?.0);
    let pid = app.output("background")?.to_string();
    wait(|| ended(&pid))
}

#[test]
fn a_large_output_fails_the_next_step_instead_of_blocking_it() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let run = |name: &str, count: usize| -> Result<bool> {
        let input = count.to_string();
        let output = app
            .command(&["run", "--name", name, "--workflow", "growing"])
            .args(["--input", &input])
            .output()?;
        Ok(output.status.success())
    };
    assert!(run("fits", 1024 * 1024 - 1024)?);
    assert_eq!(app.output("fits")?.as_str().map(str::len), Some(1047552));
    // This result fits in its own frame, but not in the next start frame.
    assert!(!run("grows", 1024 * 1024 - 200)?);
    let failed = app.inspect("grows")?;
    assert_eq!(
        (&failed["status"], &failed["step"]),
        (&json!("FAILED"), &json!("second"))
    );
    Ok(())
}

#[test]
fn a_result_that_just_fits_completes_and_one_more_byte_does_not() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    assert!(app.probe("largest")?.0);
    let output = app.output("largest")?;
    let length = output.as_str().context("largest")?.len();
    // The rest of the frame holds the protocol's own fields.
    assert!((1024 * 1024 - 256..1024 * 1024).contains(&length));
    // Asking was not logged.
    assert_eq!(app.inspect("largest")?["logCount"], 1);

    let (completed, run) = app.probe("too-large")?;
    assert!(!completed);
    assert_eq!(
        (&run["status"], &run["logCount"]),
        (&json!("FAILED"), &json!(1))
    );
    let (stdout, _) = app.refused(&["output", "--name", "too-large"])?;
    let output: Value = serde_json::from_str(&stdout)?;
    assert_eq!(output["error"]["code"], "protocol-failed");
    Ok(())
}

#[test]
fn an_external_key_separates_direct_runs_and_steps_but_not_replays() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let keys = |app: &Sandbox, name: &str, target: [&str; 2]| -> Result<Vec<String>> {
        let run = ["run", "--name", name, target[0], target[1], "--input", "[]"];
        let output = app.call(&run)?["output"].clone();
        Ok(serde_json::from_value(output)?)
    };
    let direct = ["--activity", "identify"];
    let first = keys(&app, "first", direct)?;
    let second = keys(&app, "second", direct)?;
    let steps = keys(&app, "steps", ["--workflow", "identities"])?;
    assert_eq!((first.len(), second.len(), steps.len()), (1, 1, 2));

    // Alone, the invocation ID of a direct run says nothing about the run.
    let parts = |key: &str| serde_json::from_str::<[String; 4]>(key);
    let (one, two) = (parts(&first[0])?, parts(&second[0])?);
    assert_eq!((&one[3], &two[3]), (&"manual".into(), &"manual".into()));
    assert_ne!(one[2], two[2]);
    let (one, two) = (parts(&steps[0])?, parts(&steps[1])?);
    assert_eq!(one[2], two[2]);
    assert_ne!(one[3], two[3]);

    assert_eq!(keys(&app, "first", direct)?, first);
    // Another data root has the same IDs for the same name. Only the scope
    // that the application adds can tell two installations apart.
    assert_eq!(keys(&Sandbox::new(TYPED)?, "first", direct)?, first);
    Ok(())
}

#[test]
fn unusual_literals_reach_the_handler_unchanged() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.start("literal", "unusual-keys", Value::Null)?;
    let worker = app.worker(&[])?;
    app.until("literal", "COMPLETED")?;
    app.drain(worker, "1")?;
    let manifest: Value = serde_json::from_str(include_str!(
        "../../src/bin/typed-workflows/wharfie.app.json"
    ))?;
    let mut value = manifest["workflows"]["unusual-keys"]["steps"][0]["input"]["value"].clone();
    value["b"][0] = json!(1);
    assert_eq!(app.output("literal")?, value);
    Ok(())
}

#[test]
fn the_mapper_owns_usage_errors_and_the_cli_needs_no_data_root() -> Result<()> {
    let app = Sandbox::new(STEADY)?;
    fs::write(app.path("file"), "contents")?;
    let (stdout, stderr) = app.refused(&["run", "--name", "usage", "--"])?;
    assert_eq!(stdout, "");
    assert!(
        stderr.starts_with("Usage: steady-file-rs <file>\n"),
        "{stderr}"
    );
    assert!(
        !app.path("rust-demo").exists(),
        "a refused run left a store"
    );

    let queued = app.call(&["start", "--name", "check", "--", "file"])?;
    assert_eq!(queued["workflowId"], "verify-stable");
    // The same absolute input, whatever the caller's spelling of it was.
    let input = json!({"path": app.root.path().canonicalize()?.join("file")});
    app.call(&["start", "--name", "check", "--", "./file"])?;
    app.start("check", "verify-stable", input)?;
    let changed = app
        .command(&["start", "--name", "check", "--", "other"])
        .output()?;
    assert!(String::from_utf8(changed.stderr)?.contains("conflicts"));

    let cli = |args: &[&str]| {
        let mut command = Command::new(STEADY);
        command
            .env_clear()
            .current_dir(app.root.path())
            .args(args)
            .output()
    };
    let output = cli(&["file"])?;
    assert!(output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(report["stable"], true);
    // Only the first word is reserved.
    assert_eq!(cli(&["file", "wharfie"])?.status.code(), Some(1));
    let unset = cli(&["wharfie", "worker-status"])?;
    assert!(String::from_utf8(unset.stderr)?.contains("WHARFIE_DATA_ROOT"));
    Ok(())
}

#[test]
fn a_store_belongs_to_the_bytes_of_one_program() -> Result<()> {
    let mut app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    let installed = app.path("installed");
    copy_program(TYPED, &installed)?;
    app.program = installed.clone();
    let first = app.start("first", "gated", gate.input("first"))?;
    let worker = app.worker(&["--concurrency", "1"])?;
    gate.entered(1)?;

    // Install another program over a running one, as an upgrade would.
    let upgrade = app.path("upgrade");
    copy_program(STEADY, &upgrade)?;
    fs::rename(&upgrade, &installed)?;
    app.program = TYPED.into();
    let second = app.start("second", "gated", gate.input("second"))?;
    assert_eq!(
        first["revisionId"], second["revisionId"],
        "a copy is the same revision"
    );
    gate.release()?;
    app.until("first", "COMPLETED")?;
    if cfg!(target_os = "linux") {
        // The resident still holds its own file.
        app.until("second", "COMPLETED")?;
    } else {
        // It has no way to name that file, so it starts nothing.
        thread::sleep(Duration::from_secs(1));
        assert_eq!(app.inspect("second")?["status"], "READY");
        copy_program(TYPED, &upgrade)?;
        fs::rename(&upgrade, &installed)?;
        app.until("second", "COMPLETED")?;
    }
    app.drain(worker, "1")?;
    assert_eq!(gate.visits(), "first\nsecond\n");
    Ok(())
}
#[test]
fn duplicate_json_keys_cannot_reserve_a_name_or_a_signal_delivery() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let duplicate = r#"{"x":1,"\u0078":2}"#;
    app.refused(&[
        "start",
        "--name",
        "job",
        "--workflow",
        "approval",
        "--input",
        duplicate,
    ])?;
    app.start("job", "approval", Value::Null)?;
    let signal = |payload: &'static str| {
        [
            "signal",
            "--name",
            "job",
            "--signal",
            "approve",
            "--delivery-id",
            "once",
            "--payload",
            payload,
        ]
    };
    app.refused(&signal(duplicate))?;
    assert_eq!(app.call(&signal("true"))?["reused"], false);
    assert_eq!(app.output("job")?, true);
    Ok(())
}
