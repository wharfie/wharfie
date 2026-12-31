//! Stores that an earlier build left in `rust-demo/`.
use crate::{
    TYPED,
    support::{Gate, Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, process::Output};

impl Sandbox {
    /// Put the store where it would have been created before.
    fn age(&self) -> Result<()> {
        Ok(fs::rename(self.path("wharfie"), self.path("rust-demo"))?)
    }

    fn put(&self, name: &str, key: &str) -> Result<Value> {
        let input = json!([{"key": key, "value": name}]).to_string();
        let run = [
            "run",
            "--name",
            name,
            "--activity",
            "save",
            "--input",
            &input,
        ];
        Ok(self.call(&run)?["output"].clone())
    }
}

/// Every file with its contents.
fn files(root: &Path) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut files = BTreeMap::new();
    let mut directories = vec![root.to_owned()];
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.is_dir() {
                directories.push(path);
            } else {
                let bytes = fs::read(&path)?;
                files.insert(path.strip_prefix(root)?.display().to_string(), bytes);
            }
        }
    }
    Ok(files)
}

#[test]
fn an_earlier_store_is_used_in_place_by_everything_that_needs_it() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    assert_eq!(app.put("first", "key")?, json!([true]));
    app.age()?;

    // The retained result, its receipts and new managed writes.
    assert_eq!(app.put("first", "key")?, json!([true]));
    assert_eq!(app.put("second", "key")?, json!([false]));
    let status = app.call(&["status"])?;
    assert_eq!(status["work"]["completed"], 2);
    assert_eq!(status["recorded"]["destinationStatus"], "verified");

    // Lose an outcome, then settle it with the transcript beside the store.
    let probe = ["run", "--name", "lost", "--activity", "probe"];
    let lost = app
        .command(&probe)
        .args(["--input", r#""exit""#])
        .output()?;
    assert!(!lost.status.success());
    let transcripts: Vec<_> = fs::read_dir(app.path("rust-demo/attempts"))?
        .map(|entry| Ok(entry?.path()))
        .collect::<Result<_>>()?;
    let [transcript] = &transcripts[..] else {
        anyhow::bail!("transcripts: {transcripts:?}");
    };
    let doctor: Value = serde_json::from_slice(&app.command(&["doctor"]).output()?.stdout)?;
    assert_eq!(doctor["storage"]["attemptTranscriptFiles"], 1);
    let refused = app.reconcile("lost", transcript).output()?;
    let error = String::from_utf8(refused.stderr)?;
    assert!(error.contains("terminal"), "{error}");

    // A service with its locks beside the store too.
    app.start("queued", "fixed", Value::Null)?;
    let mut service = Resident(app.command(&["service", "run"]).spawn()?);
    app.until("queued", "COMPLETED")?;
    assert!(
        app.path("rust-demo/app-typed-workflows.service.lock")
            .exists()
    );
    let epoch = app.call(&["worker-status"])?["epoch"].to_string();
    app.call(&["worker-stop", "--epoch", &epoch])?;
    ensure!(service.exit()?.success(), "service did not drain");
    assert!(!app.path("wharfie").exists(), "the store was split");
    Ok(())
}

#[test]
fn an_earlier_store_survives_backup_and_restore_under_its_name() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.put("first", "key")?;
    app.age()?;
    let elsewhere = tempfile::tempdir()?;
    let archive = elsewhere.path().join("archive");
    let archive = archive.to_str().context("UTF-8")?;
    let receipt = app.call(&[
        "backup",
        "--file",
        archive,
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    let restored = elsewhere.path().join("restored");
    let command = |args: &[&str]| -> Result<Value> {
        let mut command = app.command(args);
        let output = command.env("WHARFIE_DATA_ROOT", &restored).output()?;
        ensure!(output.status.success(), "{args:?}: {output:?}");
        Ok(serde_json::from_slice(&output.stdout)?)
    };
    command(&[
        "restore",
        "--file",
        archive,
        "--manifest-sha256",
        receipt["manifestSha256"].as_str().context("digest")?,
        "--confirm-source-fenced",
    ])?;
    let output = command(&["output", "--name", "first"])?;
    assert_eq!(output["output"], json!([true]));
    let names: Vec<_> = files(&restored)?.into_keys().collect();
    let store = ["app", "state"].map(|kind| format!("rust-demo/{kind}-typed-workflows.sqlite3"));
    assert_eq!(names, store);
    Ok(())
}

#[test]
fn an_activity_queues_its_job_in_the_earlier_store_that_runs_it() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let input = r#"{"schedule":"from-handler","value":42}"#;
    let save = |command: &str, name: &str| {
        let args = [command, "--name", name, "--activity", "save"];
        app.command(&args).args(["--input", input]).output()
    };
    ensure!(save("submit", "before")?.status.success());
    app.age()?;
    let worker = app.worker(&[])?;
    app.until("before", "COMPLETED")?;
    let id = app.output("before")?;
    let child = format!("{}-1-1", id.as_str().context("job")?);
    app.until(&child, "COMPLETED")?;
    assert_eq!(app.output(&child)?, 42);
    app.drain(worker, "1")?;
    assert!(!app.path("wharfie").exists(), "the store was split");
    Ok(())
}

#[test]
fn two_stores_stop_every_command_and_change_neither() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    app.put("first", "key")?;
    app.age()?;
    // What an executable that knows only one of the names would leave behind.
    fs::create_dir(app.path("wharfie"))?;
    for name in ["app", "state"] {
        let file = format!("{name}-typed-workflows.sqlite3");
        fs::copy(
            app.path("rust-demo").join(&file),
            app.path("wharfie").join(&file),
        )?;
    }
    let before = files(app.root.path())?;
    let archive = tempfile::tempdir()?;
    let archive = archive.path().join("archive");
    for args in [
        &["status"][..],
        &["doctor"],
        &["list"],
        &["inspect", "--name", "first"],
        &["output", "--name", "first"],
        &[
            "start",
            "--name",
            "new",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ],
        &[
            "run",
            "--name",
            "new",
            "--workflow",
            "fixed",
            "--input",
            "null",
        ],
        &["cancel", "--name", "first", "--request-id", "stop"],
        &["prune", "--older-than", "1d"],
        &["admission", "status"],
        &["worker"],
        &["service", "run"],
        &[
            "backup",
            "--file",
            archive.to_str().context("UTF-8")?,
            "--confirm-stopped",
            "--confirm-sensitive-output",
        ],
    ] {
        let Output {
            status,
            stdout,
            stderr,
        } = app.command(args).output()?;
        assert_eq!(status.code(), Some(1), "{args:?}");
        assert!(stdout.is_empty(), "{args:?}");
        let error = String::from_utf8(stderr)?;
        for part in ["rust-demo", "wharfie", "hold stores of typed-workflows"] {
            assert!(error.contains(part), "{args:?}: {error}");
        }
    }
    assert!(files(app.root.path())? == before, "a store was changed");
    assert!(!archive.exists());

    // Moving either one away settles it.
    fs::rename(app.path("wharfie"), app.path("aside"))?;
    assert_eq!(app.put("first", "key")?, json!([true]));
    Ok(())
}

#[test]
fn a_running_worker_starts_nothing_while_its_store_is_ambiguous() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "relay", gate.input("once"))?;
    let worker = app.worker(&[])?;
    gate.entered(1)?;
    // An earlier executable was started on the same root by mistake.
    fs::create_dir(app.path("rust-demo"))?;
    let stray = app.path("rust-demo/app-typed-workflows.sqlite3");
    fs::write(&stray, "")?;
    assert!(app.inspect("work").is_err());

    // The attempt that already runs is committed, and the next one waits.
    gate.release()?;
    let store = rusqlite::Connection::open(app.path("wharfie/app-typed-workflows.sqlite3"))?;
    let next = || -> Result<(usize, String)> {
        Ok(store.query_row(
            "SELECT step, phase FROM pending JOIN events USING (name, seq)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    };
    let committed = |(step, phase): (usize, String)| step == 0 && phase == "READY";
    wait(|| Ok(committed(next()?)))?;
    std::thread::sleep(std::time::Duration::from_millis(600));
    assert!(committed(next()?), "an activity was started");
    assert_eq!(app.attempts()?.len(), 0, "a committed attempt left files");

    fs::remove_file(&stray)?;
    app.until("work", "COMPLETED")?;
    app.drain(worker, "1")
}
