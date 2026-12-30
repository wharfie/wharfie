use super::*;
use rusqlite::Connection;
use std::path::Path;

fn expect_worker_failure(mut command: Command) -> Result<()> {
    let mut worker = Resident(command.spawn()?);
    let status = worker
        .0
        .wait_timeout(Duration::from_secs(30))?
        .context("expected worker write failure")?;
    ensure!(!status.success(), "worker unexpectedly succeeded");
    Ok(())
}

impl App {
    fn store(&self, kind: &str) -> Result<Connection> {
        Ok(Connection::open_with_flags(
            self.0
                .path()
                .join(format!("wharfie/{kind}-{}.sqlite3", env!("WHARFIE_APP_ID"))),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?)
    }

    fn reconcile(&self, name: &str, evidence: &Path) -> Command {
        self.cmd(&[
            "reconcile",
            "--name",
            name,
            "--reconciliation-id",
            "terminal",
            "--evidence-file",
            evidence.to_str().unwrap(),
            "--confirm-runner-stopped",
        ])
    }

    fn recover_and_drain(&self, name: &str, old: &str, next: &str) -> Result<Value> {
        let mut replacement = self.worker(&["--takeover", old])?;
        let state = self.until(name, "UNCERTAIN")?;
        self.drain(&mut replacement, next)?;
        Ok(state)
    }

    // Lose the report after the real Node adapter has written its complete
    // evidence. The second coordinator must retain the original attempt fence.
    fn lose_terminal(&self, name: &str) -> Result<std::path::PathBuf> {
        let db = self.store("app")?;
        db.execute_batch(
            "CREATE TRIGGER lose_terminal BEFORE INSERT ON events
             WHEN json_extract(NEW.event, '$.type') IN ('completed','failed')
             BEGIN SELECT RAISE(ABORT, 'lost terminal'); END;",
        )?;
        let mut command = self.cmd(&["worker"]);
        command.env("WHARFIE_EVIDENCE_DIR", self.0.path());
        expect_worker_failure(command)?;
        db.execute_batch("DROP TRIGGER lose_terminal")?;
        let state = self.recover_and_drain(name, "1", "2")?;
        let id = state["attemptId"]
            .as_str()
            .context("missing retained attempt")?;
        let path = self.0.path().join(format!("{id}.json"));
        ensure!(path.is_file(), "host transcript was not captured");
        Ok(path)
    }
}

#[cfg(wharfie_app = "workflow-crash-source")]
#[test]
fn competing_reconciliations_publish_one_timer_and_replay_its_deadline() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    let marker = app.0.path().join("timer");
    app.start("chain", "timer-signal-chain", json!({"markerPath":marker}))?;
    let path = app.lose_terminal("chain")?;
    let other = app.reconcile("chain", &path).spawn()?;
    let first = response(app.reconcile("chain", &path).output()?, true)?;
    let second = response(other.wait_with_output()?, true)?;
    assert_ne!(first["changed"], second["changed"]);
    assert_eq!(first["run"], second["run"]);
    assert_eq!(first["run"]["status"], "WAITING");
    assert!(first["run"]["dueAtUnixMs"].is_u64());
    assert_eq!(app.call(&["worker-status"])?["timers"], 1);
    assert_eq!(fs::read_to_string(marker)?, "enter:0\n");
    Ok(())
}

#[cfg(wharfie_app = "workflow-crash-source")]
#[test]
fn recovered_workflow_installs_one_successor_and_never_repeats_the_first_step() -> Result<()> {
    let app = App(tempfile::tempdir()?);
    let marker = app.0.path().join("entries");
    app.start("chain", "crash-chain", json!({"markerPath":marker}))?;
    let path = app.lose_terminal("chain")?;
    let db = app.store("app")?;
    db.execute_batch(
        "CREATE TRIGGER block_successor BEFORE INSERT ON pending
         WHEN NEW.phase='READY' BEGIN SELECT RAISE(ABORT, 'no work index'); END;",
    )?;
    assert!(!app.reconcile("chain", &path).output()?.status.success());
    app.until("chain", "UNCERTAIN")?;
    db.execute_batch("DROP TRIGGER block_successor")?;
    let applied = response(app.reconcile("chain", &path).output()?, true)?;
    assert_eq!(applied["run"]["status"], "READY");
    assert_eq!(applied["run"]["step"], "second");
    let mut worker = app.worker(&[])?;
    app.until("chain", "COMPLETED")?;
    app.drain(&mut worker, "3")?;
    let replay = response(app.reconcile("chain", &path).output()?, true)?;
    assert_eq!(replay["changed"], false);
    assert_eq!(replay["run"]["status"], "COMPLETED");
    assert_eq!(fs::read_to_string(marker)?, "enter:0\nenter:1\n");
    Ok(())
}

#[cfg(wharfie_app = "typed-workflows")]
mod manual {
    use super::*;

    impl App {
        fn save(&self, mode: &str, name: &str, input: Value) -> Command {
            self.cmd(&[
                mode,
                "--name",
                name,
                "--activity",
                "save",
                "--input",
                &input.to_string(),
            ])
        }

        /// Queue a held save, cancel it once it runs, and only then let it
        /// request its write.
        fn cancel_held_save(&self) -> Result<Resident> {
            response(
                self.cmd(&[
                    "submit",
                    "--name",
                    "test",
                    "--activity",
                    "held-save",
                    "--input",
                    r#"[{"key":"never","value":"written"}]"#,
                ])
                .output()?,
                true,
            )?;
            let worker = Resident(
                self.cmd(&["worker"])
                    .env("WHARFIE_EVIDENCE_DIR", self.0.path())
                    .spawn()?,
            );
            wait_for_entries(self, 1)?;
            let asked = self.call(&["cancel", "--name", "test", "--request-id", "stop"])?;
            assert_eq!(asked["outcome"], "cancellation-requested");
            Ok(worker)
        }

        fn release(&self) -> Result<()> {
            Ok(fs::write(self.0.path().join("release"), "")?)
        }

        fn settle(&self) -> Command {
            self.cmd(&[
                "reconcile-effect",
                "--name",
                "test",
                "--effect-id",
                "put-0",
                "--reconciliation-id",
                "physical",
                "--confirm-runner-stopped",
            ])
        }

        fn warm() -> Result<Self> {
            let app = App(tempfile::tempdir()?);
            let result = response(
                app.save("run", "warm", json!([{"key":"used","value":"first"}]))
                    .output()?,
                true,
            )?;
            assert_eq!(result["output"], json!([true]));
            Ok(app)
        }
    }

    fn count(db: &Connection, sql: &str) -> Result<usize> {
        Ok(db.query_row(sql, [], |r| r.get(0))?)
    }

    #[test]
    fn handler_generated_payloads_cannot_make_retained_history_unreadable() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let run = |name, kind, depth| {
            app.cmd(&[
                "run",
                "--name",
                name,
                "--activity",
                "nested",
                "--input",
                &json!({"kind":kind,"depth":depth}).to_string(),
            ])
        };
        // These depths fit on the wire but can overflow the ledger decoder.
        for (kind, depth) in [("put", 123), ("log", 124), ("result", 65)] {
            assert!(!run(kind, kind, depth).output()?.status.success());
            let state = app.call(&["inspect", "--name", kind])?;
            assert_eq!(state["status"], "UNCERTAIN");
            assert_eq!(state["effects"], json!([]));
        }
        assert!(app.store("state").is_err());
        let good = response(run("boundary", "put", 64).output()?, true)?;
        assert_eq!(good["output"], true);
        assert_eq!(app.call(&["output", "--name", "boundary"])?, good);
        Ok(())
    }

    #[test]
    fn inspection_and_live_writes_recover_interrupted_sqlite_transactions() -> Result<()> {
        use rusqlite::{OpenFlags, ffi};
        use std::{env, process};

        // Run the writer in a separate process so SQLite cannot clean up
        // the rollback journal when the connection goes out of scope.
        if let Some(path) = env::var_os("WHARFIE_TEST_SPILL_DB") {
            let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            db.execute_batch(
                "PRAGMA cache_size=1; BEGIN IMMEDIATE;
                 CREATE TABLE uncommitted(value BLOB);
                 INSERT INTO uncommitted VALUES (zeroblob(131072));",
            )?;
            process::exit(0);
        }
        let app = App::warm()?;
        let interrupt = |kind| -> Result<()> {
            let path = app.store(kind)?.path().unwrap().to_owned();
            let status = Command::new(env::current_exe()?)
                .args([
                    "--exact",
                    thread::current().name().context("missing test name")?,
                ])
                .env("WHARFIE_TEST_SPILL_DB", &path)
                .stdout(Stdio::null())
                .status()?;
            assert!(status.success());
            let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let err = reader
                .execute_batch("SELECT * FROM sqlite_schema")
                .unwrap_err();
            assert_eq!(
                err.sqlite_error().unwrap().extended_code,
                ffi::SQLITE_READONLY_ROLLBACK
            );
            Ok(())
        };

        let before = app.call(&["inspect", "--name", "warm"])?;
        interrupt("app")?;
        assert_eq!(app.call(&["worker-status"])?["epoch"], before["epoch"]);
        interrupt("app")?;
        assert_eq!(app.call(&["inspect", "--name", "warm"])?, before);
        interrupt("state")?;
        let input = json!([{"key":"new","value":"second"}]);
        let next = response(app.save("run", "next", input).output()?, true)?;
        assert_eq!(next["output"], json!([true]));
        interrupt("state")?;
        let queued = json!([{"key":"queued","value":"third"}]);
        response(app.save("submit", "queued", queued).output()?, true)?;
        let mut worker = app.worker(&[])?;
        app.until("queued", "COMPLETED")?;
        app.drain(&mut worker, "3")?;
        assert_eq!(
            app.call(&["output", "--name", "queued"])?["output"],
            json!([true])
        );
        for kind in ["app", "state"] {
            assert_eq!(
                count(
                    &app.store(kind)?,
                    "SELECT count(*) FROM sqlite_schema WHERE name='uncommitted'"
                )?,
                0
            );
        }
        assert_eq!(
            count(&app.store("state")?, "SELECT count(*) FROM decisions")?,
            3
        );
        Ok(())
    }

    #[test]
    fn invalid_archive_configuration_precedes_admission_and_worker_claims() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let missing = app.0.path().join("missing");
        let input = json!([{"key":"sample","value":"saved"}]);
        let failed = app
            .save("run", "test", input.clone())
            .env("WHARFIE_EVIDENCE_DIR", &missing)
            .output()?;
        assert!(!failed.status.success());
        assert!(String::from_utf8_lossy(&failed.stderr).contains("WHARFIE_EVIDENCE_DIR"));
        assert!(
            !app.cmd(&["inspect", "--name", "test"])
                .output()?
                .status
                .success()
        );

        let queued = response(app.save("submit", "test", input).output()?, true)?;
        let mut worker = app.cmd(&["worker"]);
        worker.env("WHARFIE_EVIDENCE_DIR", missing);
        expect_worker_failure(worker)?;
        assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
        assert_eq!(app.until("test", "READY")?, queued);
        assert!(!app.0.path().join("visits").exists());
        assert!(app.store("state").is_err());
        Ok(())
    }

    #[test]
    fn an_unread_warning_cannot_block_the_terminal_when_the_archive_disappears() -> Result<()> {
        use std::{
            io::{ErrorKind, Write},
            os::{fd::OwnedFd, unix::net::UnixStream},
        };
        let app = App(tempfile::tempdir()?);
        let dir = app.0.path().join("archive");
        fs::create_dir(&dir)?;
        // Saturate stderr before launching the child and never drain it.
        let (_reader, mut writer) = UnixStream::pair()?;
        writer.set_nonblocking(true)?;
        loop {
            match writer.write(&[0; 4096]) {
                Ok(0) => bail!("diagnostic socket closed"),
                Ok(_) => continue,
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(e) => return Err(e.into()),
            }
        }
        writer.set_nonblocking(false)?;
        let mut run = Resident(
            app.cmd(&[
                "run",
                "--name",
                "gate",
                "--activity",
                "hold",
                "--input",
                r#""ok""#,
            ])
            .env("WHARFIE_EVIDENCE_DIR", &dir)
            .stderr(OwnedFd::from(writer))
            .spawn()?,
        );
        wait_for_entries(&app, 1)?;
        fs::remove_dir(&dir)?;
        fs::write(app.0.path().join("release"), "")?;
        run.finish()?;
        assert_eq!(app.call(&["output", "--name", "gate"])?["output"], "ok");
        Ok(())
    }

    #[test]
    fn archive_uses_the_checked_directory_and_rejects_replacement() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let app = App(tempfile::tempdir()?);
        let root = app.0.path();
        let dir = root.join("checked/archive");
        let other = root.join("archive");
        fs::create_dir_all(&dir)?;
        fs::create_dir(root.join("checked/child"))?;
        fs::create_dir(&other)?;
        symlink("checked/child", root.join("link"))?;
        let mut worker = Resident(
            app.cmd(&["worker"])
                .env("WHARFIE_EVIDENCE_DIR", "link/../archive")
                .spawn()?,
        );
        let first = app.start("first", "fixed", Value::Null)?;
        app.until("first", "COMPLETED")?;
        let id = first["attemptId"].as_str().context("missing attempt")?;
        let path = dir.join(format!("{id}.json"));
        assert_eq!(path.metadata()?.permissions().mode() & 0o777, 0o600);
        let evidence: Value = serde_json::from_slice(&fs::read(path)?)?;
        assert_eq!(evidence["terminal"]["attemptId"], id);
        fs::rename(&dir, root.join("saved"))?;
        symlink(&other, &dir)?;
        app.start("second", "fixed", Value::Null)?;
        app.until("second", "COMPLETED")?;
        app.drain(&mut worker, "1")?;
        assert_eq!(fs::read_dir(other)?.count(), 0);
        assert_eq!(fs::read_dir(root.join("saved"))?.count(), 1);
        Ok(())
    }

    #[test]
    fn archive_collision_preserves_the_file_and_the_committed_activity() -> Result<()> {
        use std::io::Read;

        let app = App(tempfile::tempdir()?);
        let input = json!([{"key":"sample","value":"private"}]);
        let queued = response(app.save("submit", "test", input.clone()).output()?, true)?;
        let attempt = queued["attemptId"].as_str().context("missing attempt")?;
        let path = app.0.path().join(format!("{attempt}.json"));
        fs::write(&path, "prior evidence")?;
        let mut worker = Resident(
            app.cmd(&["worker"])
                .env("WHARFIE_EVIDENCE_DIR", app.0.path())
                .spawn()?,
        );
        let result = app.until("test", "COMPLETED")?;
        app.drain(&mut worker, "1")?;
        let mut warning = String::new();
        worker
            .0
            .stderr
            .take()
            .context("missing worker stderr")?
            .read_to_string(&mut warning)?;
        assert!(warning.contains("Could not archive evidence") && warning.contains(attempt));
        assert!(!warning.contains("private"));
        assert_eq!(fs::read_to_string(path)?, "prior evidence");
        assert_eq!(result["effects"][0]["status"], "COMPLETED");
        let replay = response(app.save("run", "test", input).output()?, true)?;
        assert_eq!(replay["output"], json!([true]));
        assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "save\n");
        assert_eq!(
            count(&app.store("state")?, "SELECT count(*) FROM decisions")?,
            1
        );
        Ok(())
    }

    #[test]
    fn two_activities_race_one_key_and_replay_without_new_receipts() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let input = |name| json!([{"key":"shared","value":name}, {"key":name,"value":"private"}]);
        for name in ["a", "b"] {
            response(app.save("submit", name, input(name)).output()?, true)?;
        }
        let mut worker = app.worker(&["--concurrency", "2"])?;
        let mut winners = vec![];
        for name in ["a", "b"] {
            let state = app.until(name, "COMPLETED")?;
            assert_eq!(state["logCount"], 2);
            assert!(!state.to_string().contains("private"));
            let result = app.call(&["output", "--name", name])?;
            if result["output"][0] == true {
                winners.push(name);
            }
            assert_eq!(result["output"][1], true);
            assert_eq!(
                response(app.save("run", name, input(name)).output()?, true)?,
                result
            );
        }
        app.drain(&mut worker, "1")?;
        let state = app.store("state")?;
        let value: String =
            state.query_row("SELECT value FROM entries WHERE key='shared'", [], |row| {
                row.get(0)
            })?;
        assert_eq!(winners, [serde_json::from_str::<String>(&value)?]);
        assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 3);
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 4);
        assert_eq!(
            fs::read_to_string(app.0.path().join("visits"))?,
            "save\nsave\n"
        );
        Ok(())
    }

    #[test]
    fn a_write_requested_after_a_cancellation_never_starts_and_ends_the_run() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let mut worker = app.cancel_held_save()?;
        app.release()?;
        let state = app.until("test", "CANCELLED")?;
        assert_eq!(state["effects"], json!([]));
        assert_eq!(state["logCount"], 1);
        assert_eq!(state["cancellationRequest"]["requestId"], "stop");
        app.drain(&mut worker, "1")?;
        assert!(app.store("state").is_err());
        assert_eq!(
            fs::read_to_string(app.0.path().join("visits"))?,
            "held\nsave\n"
        );
        Ok(())
    }

    #[test]
    fn a_refusal_needs_a_complete_bounded_report() -> Result<()> {
        // Even a clean exit after the abort is not a terminal. With 508
        // extra logs, start + 509 logs + request + cancel + terminal is 513.
        for mode in ["exit-on-cancel", "extra-logs"] {
            let app = App(tempfile::tempdir()?);
            let mut worker = app.cancel_held_save()?;
            fs::write(app.0.path().join(mode), "")?;
            app.release()?;
            let state = app.until("test", "UNCERTAIN")?;
            app.drain(&mut worker, "1")?;
            assert_eq!(state["effects"], json!([]));
            assert!(app.store("state").is_err());
            let id = state["attemptId"].as_str().context("missing attempt")?;
            assert!(!app.0.path().join(format!("{id}.json")).exists());
            if mode == "exit-on-cancel" {
                assert_eq!(
                    fs::read_to_string(app.0.path().join("visits"))?,
                    "held\nsave\naborted\n"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn a_cancelled_attempt_without_a_terminal_stays_uncertain_until_reconciled() -> Result<()> {
        // The worker dies before the attempt requests its write.
        let app = App(tempfile::tempdir()?);
        app.cancel_held_save()?.crash()?;
        app.release()?;
        let state = app.recover_and_drain("test", "1", "2")?;
        assert_eq!(state["effects"], json!([]));

        // Only the report of the refused write is lost, but not its evidence.
        let app = App(tempfile::tempdir()?);
        let mut worker = app.cancel_held_save()?;
        let db = app.store("app")?;
        db.execute_batch(
            "CREATE TRIGGER lose_cancelled BEFORE INSERT ON events
             WHEN json_extract(NEW.event, '$.type')='cancelled'
             BEGIN SELECT RAISE(ABORT, 'lost terminal'); END;",
        )?;
        app.release()?;
        let status = worker.0.wait_timeout(Duration::from_secs(30))?;
        assert!(!status.context("worker did not stop")?.success());
        db.execute_batch("DROP TRIGGER lose_cancelled")?;
        let state = app.recover_and_drain("test", "1", "2")?;
        let id = state["attemptId"].as_str().context("missing attempt")?;
        let evidence = app.0.path().join(format!("{id}.json"));
        let original: Value = serde_json::from_slice(&fs::read(&evidence)?)?;
        assert_eq!(original["status"], "cancelled");

        // A protocol-valid cancellation still has to be the reply this
        // bridge sends to an eligible request, with the same terminal error.
        let wrong = app.0.path().join("wrong.json");
        for change in ["lost reply", "no request", "changed reason", "other cancel"] {
            let mut candidate = original.clone();
            let frames = candidate["frames"].as_array_mut().unwrap();
            assert_eq!(frames[2]["type"], "effect-request");
            assert_eq!(frames[3]["type"], "cancel");
            match change {
                "lost reply" => frames.retain(|frame| frame["type"] != "cancel"),
                "no request" => {
                    frames[2] = frames[1].clone();
                    frames[2]["sequence"] = json!(2);
                }
                "changed reason" => frames[3]["reason"]["message"] = json!("different"),
                _ => {
                    frames[3]["reason"]["message"] = json!("different");
                    frames[4]["error"] = frames[3]["reason"].clone();
                    candidate["terminal"] = frames[4].clone();
                }
            }
            fs::write(&wrong, serde_json::to_vec(&candidate)?)?;
            assert!(
                !app.reconcile("test", &wrong).output()?.status.success(),
                "accepted {change}"
            );
            app.until("test", "UNCERTAIN")?;
        }

        let receipt = response(app.reconcile("test", &evidence).output()?, true)?;
        assert_eq!(receipt["run"]["status"], "CANCELLED");
        assert_eq!(receipt["run"]["effects"], json!([]));
        assert_eq!(receipt["run"]["logCount"], 1);
        assert!(app.store("state").is_err());
        Ok(())
    }

    #[test]
    fn looking_for_a_terminal_cannot_lose_the_reply_to_a_committed_write() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let input = json!([{"key":"first","value":"a"},{"key":"second","value":"b"}]);
        let result = response(
            app.cmd(&[
                "run",
                "--name",
                "styled",
                "--activity",
                "styled-save",
                "--input",
                &input.to_string(),
            ])
            .output()?,
            true,
        )?;
        assert_eq!(result["status"], "COMPLETED");
        assert_eq!(result["output"], json!([true, true]));
        assert_eq!(result["logCount"], 3);
        assert_eq!(
            count(&app.store("state")?, "SELECT count(*) FROM decisions")?,
            2
        );
        assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "save\n");
        Ok(())
    }

    #[test]
    fn an_error_message_cut_inside_a_character_is_still_a_known_failure() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        for (kind, id) in [("--activity", "fail-loudly"), ("--workflow", "failing")] {
            let failed = response(
                app.cmd(&["run", "--name", id, kind, id, "--input", "null"])
                    .output()?,
                false,
            )?;
            assert_eq!(failed["status"], "FAILED", "{kind}");
            assert_eq!(failed["error"]["code"], "activity-failed");
            assert_eq!(failed["error"]["message"], "x".repeat(16_383));
        }
        Ok(())
    }

    #[test]
    fn a_rejected_put_fails_the_activity_without_starting_another_write() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let invalid = json!([{"key":"","value":"never"}]);
        let failed = response(app.save("run", "invalid", invalid).output()?, false)?;
        assert_eq!(failed["status"], "FAILED");
        assert_eq!(failed["error"]["code"], "effect-handler-failed");
        assert_eq!(failed["effects"], json!([]));
        assert!(app.store("state").is_err());

        let inputs: Vec<_> = (0..17)
            .map(|i| json!({"key":format!("k{i}"),"value":i}))
            .collect();
        let input = Value::Array(inputs);
        let run = || app.save("run", "limit", input.clone()).output();
        let failed = response(run()?, false)?;
        assert_eq!(failed["status"], "FAILED");
        assert_eq!(failed["error"]["details"]["effectId"], "put-16");
        let effects = failed["effects"].as_array().unwrap();
        assert_eq!(effects.len(), 16);
        assert!(effects.iter().all(|effect| effect["status"] == "COMPLETED"));
        assert_eq!(response(run()?, false)?, failed);
        let state = app.store("state")?;
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 16);
        assert_eq!(
            count(&state, "SELECT count(*) FROM entries WHERE key='k16'")?,
            0
        );
        assert_eq!(
            fs::read_to_string(app.0.path().join("visits"))?,
            "save\nsave\n"
        );
        Ok(())
    }

    #[test]
    fn recovery_distinguishes_a_rejected_request_from_a_missing_receipt() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let input = json!([{"key":"first","value":"ok"},{"key":"","value":"rejected"}]);
        response(app.save("submit", "partial", input).output()?, true)?;
        let path = app.lose_terminal("partial")?;
        let original: Value = serde_json::from_slice(&fs::read(&path)?)?;
        assert_eq!(original["status"], "protocol-failed");
        let wrong = app.0.path().join("wrong.json");
        for change in ["eligible", "id", "ordinary-failure"] {
            let mut candidate = original.clone();
            let frames = candidate["frames"].as_array_mut().unwrap();
            let last = frames.len() - 1;
            match change {
                "eligible" => frames[last - 1]["input"]["key"] = json!("unverified"),
                "id" => frames[last - 1]["effectId"] = json!("other"),
                _ => {
                    frames[last]["type"] = json!("failed");
                    candidate["terminal"] = frames[last].clone();
                    candidate["status"] = json!("failed");
                    candidate["transcript"]["terminalType"] = json!("failed");
                }
            }
            fs::write(&wrong, serde_json::to_vec(&candidate)?)?;
            assert!(
                !app.reconcile("partial", &wrong).output()?.status.success(),
                "accepted {change}"
            );
            app.until("partial", "UNCERTAIN")?;
        }
        let receipt = response(app.reconcile("partial", &path).output()?, true)?;
        assert_eq!(receipt["run"]["status"], "FAILED");
        assert_eq!(
            receipt["run"]["effects"],
            json!([{"effectId":"put-0","status":"COMPLETED"}])
        );
        assert_eq!(
            count(&app.store("state")?, "SELECT count(*) FROM decisions")?,
            1
        );
        assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "save\n");
        Ok(())
    }

    #[test]
    fn duplicate_effect_id_cannot_mutate_a_second_key() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let input = json!([
            {"key":"first","value":"written","effectId":"one"},
            {"key":"second","value":"never","effectId":"one"}
        ]);
        let result = response(app.save("run", "test", input).output()?, false)?;
        assert_eq!(result["status"], "FAILED");
        assert_eq!(
            result["effects"],
            json!([{"effectId":"one","status":"COMPLETED"}])
        );
        let state = app.store("state")?;
        assert_eq!(
            count(&state, "SELECT count(*) FROM entries WHERE key='second'")?,
            0
        );
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);
        Ok(())
    }

    // Park the destination writer until intent is visible. For a crash after
    // delivery, hold a control reader so SQLite cannot commit the report.
    // Neither crash window depends on guessed delays or runtime failpoints.
    fn interrupted_put(after_delivery: bool) -> Result<App> {
        let app = App::warm()?;
        let input = json!([{"key":"business","value":"retained"}]);
        response(app.save("submit", "test", input).output()?, true)?;
        let db = app.store("app")?;
        let state = app.store("state")?;
        state.execute_batch("BEGIN IMMEDIATE")?;
        let mut worker = Resident(app.cmd(&["worker"]).stderr(Stdio::null()).spawn()?);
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
        // The receipt and the abandonment must become visible together.
        db.execute_batch(
            "CREATE TRIGGER block_recovery BEFORE INSERT ON events
             WHEN json_extract(NEW.event,'$.type')='uncertain'
             BEGIN SELECT RAISE(ABORT, 'no abandonment'); END;",
        )?;
        expect_worker_failure(app.cmd(&["worker", "--takeover", "2"]))?;
        let unchanged = app.until("test", "STARTED")?;
        assert_eq!(unchanged["effects"][0]["status"], "STARTED");
        db.execute_batch("DROP TRIGGER block_recovery")?;
        let blocked = app.recover_and_drain("test", "2", "3")?;
        assert_eq!(blocked["effects"][0]["status"], "COMPLETED");
        assert_eq!(blocked["completedActivities"], 0);
        let input = json!([{"key":"business","value":"retained"}]);
        assert_eq!(
            response(app.save("submit", "test", input).output()?, true)?,
            blocked
        );
        assert!(!app.settle().output()?.status.success());
        let state = app.store("state")?;
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
        assert_eq!(
            fs::read_to_string(app.0.path().join("visits"))?,
            "save\nsave\n"
        );
        Ok(())
    }

    #[test]
    fn stopped_before_delivery_requires_explicit_negative_finalization() -> Result<()> {
        let app = interrupted_put(false)?;
        let mut replacement = app.worker(&["--takeover", "2"])?;
        let blocked = app.until("test", "UNCERTAIN")?;
        assert_eq!(blocked["effects"][0]["status"], "UNCERTAIN");
        assert!(!app.settle().output()?.status.success());
        app.drain(&mut replacement, "3")?;
        let state = app.store("state")?;
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 1);
        let closed = response(app.settle().output()?, true)?;
        assert_eq!(closed["run"]["effects"][0]["status"], "NOT_APPLIED");
        assert_eq!(closed["run"]["status"], "UNCERTAIN");
        assert_eq!(response(app.settle().output()?, true)?["changed"], false);
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
        assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 1);
        Ok(())
    }

    #[test]
    fn unavailable_proof_stays_uncertain_until_the_original_store_is_verified() -> Result<()> {
        let app = interrupted_put(true)?;
        // Missing and damaged physical proof cannot justify a new decision.
        let path = app.0.path().join("wharfie/state-typed-workflows.sqlite3");
        let moved = path.with_extension("saved");
        fs::rename(&path, &moved)?;
        let blocked = app.recover_and_drain("test", "2", "3")?;
        assert_eq!(blocked["effects"][0]["status"], "UNCERTAIN");
        assert!(!app.settle().output()?.status.success());
        assert!(!path.exists());
        fs::rename(&moved, &path)?;
        let state = app.store("state")?;
        state.execute_batch("UPDATE entries SET value='null' WHERE key='business'")?;
        assert!(!app.settle().output()?.status.success());
        state.execute_batch("UPDATE entries SET value='\"retained\"' WHERE key='business'")?;
        let resolved = response(app.settle().output()?, true)?;
        assert_eq!(resolved["changed"], true);
        assert_eq!(resolved["run"]["effects"][0]["status"], "COMPLETED");
        assert_eq!(resolved["run"]["status"], "UNCERTAIN");
        assert_eq!(response(app.settle().output()?, true)?["changed"], false);
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
        assert_eq!(
            fs::read_to_string(app.0.path().join("visits"))?,
            "save\nsave\n"
        );
        Ok(())
    }

    #[test]
    fn aborted_destination_write_can_only_be_closed_not_applied() -> Result<()> {
        let app = App::warm()?;
        let state = app.store("state")?;
        state.execute_batch(
            "CREATE TRIGGER no_receipt BEFORE INSERT ON decisions
             BEGIN SELECT RAISE(ABORT, 'fail after business insert'); END;",
        )?;
        let input = json!([{"key":"absent","value":"data"}]);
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
        assert!(!app.settle().output()?.status.success());
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
        control.execute_batch("DROP TRIGGER lose_closure")?;
        let resolved = response(app.settle().output()?, true)?;
        assert_eq!(resolved["run"]["effects"][0]["status"], "NOT_APPLIED");
        assert_eq!(resolved["run"]["status"], "UNCERTAIN");
        assert_eq!(count(&state, "SELECT count(*) FROM decisions")?, 2);
        assert_eq!(count(&state, "SELECT count(*) FROM entries")?, 1);
        Ok(())
    }

    #[test]
    fn transcript_must_match_original_fence_and_committed_effect_exchange() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let input = json!([{"key":"selected","value":"secret"}]);
        response(app.save("submit", "test", input).output()?, true)?;
        let evidence = app.lose_terminal("test")?;
        let original: Value = serde_json::from_slice(&fs::read(&evidence)?)?;
        let wrong = app.0.path().join("wrong.json");
        for key in ["fence", "log", "receipt", "snapshot"] {
            let mut candidate = original.clone();
            match key {
                "fence" => {
                    candidate["start"]["fencingToken"] = json!("new-owner");
                    candidate["frames"][0] = candidate["start"].clone();
                }
                "log" => candidate["frames"][1]["message"] = json!("rewritten"),
                "receipt" => candidate["frames"][3]["result"]["inserted"] = json!(false),
                _ => candidate["transcript"]["nextComponentSequence"] = json!(5),
            }
            fs::write(&wrong, serde_json::to_vec(&candidate)?)?;
            assert!(
                !app.reconcile("test", &wrong).output()?.status.success(),
                "accepted {key}"
            );
            app.until("test", "UNCERTAIN")?;
        }
        let result = response(app.reconcile("test", &evidence).output()?, true)?;
        assert_eq!(result["changed"], true);
        assert!(!result.to_string().contains("secret"));
        assert_eq!(
            app.call(&["output", "--name", "test"])?["output"],
            json!([true])
        );
        assert_eq!(
            response(app.reconcile("test", &evidence).output()?, true)?["changed"],
            false
        );
        let mut conflict = original;
        conflict["terminal"]["result"] = json!("another outcome");
        conflict["frames"][4] = conflict["terminal"].clone();
        fs::write(&wrong, serde_json::to_vec(&conflict)?)?;
        let rejected = app.reconcile("test", &wrong).output()?;
        assert!(!rejected.status.success());
        assert!(String::from_utf8_lossy(&rejected.stderr).contains("reconciliation ID conflicts"));
        assert_eq!(fs::read_to_string(app.0.path().join("visits"))?, "save\n");
        Ok(())
    }

    #[test]
    fn matching_logical_ids_in_another_store_are_not_physical_evidence() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        let other = App(tempfile::tempdir()?);
        let first = app.start("same", "fixed", Value::Null)?;
        let second = other.start("same", "fixed", Value::Null)?;
        assert_eq!(first["attemptId"], second["attemptId"]);
        let correct = app.lose_terminal("same")?;
        let foreign = other.lose_terminal("same")?;
        assert!(!app.reconcile("same", &foreign).output()?.status.success());
        app.until("same", "UNCERTAIN")?;
        let result = response(app.reconcile("same", &correct).output()?, true)?;
        assert_eq!(result["run"]["status"], "COMPLETED");
        Ok(())
    }

    #[test]
    fn workflow_effects_stay_unavailable_and_recovered_failure_is_terminal() -> Result<()> {
        let app = App(tempfile::tempdir()?);
        app.start(
            "plain",
            "without-effects",
            json!([{"key":"none","value":"v"}]),
        )?;
        let evidence = app.lose_terminal("plain")?;
        let result = response(app.reconcile("plain", &evidence).output()?, true)?;
        assert_eq!(result["run"]["status"], "FAILED");
        assert_eq!(app.call(&["worker-status"])?["ready"], 0);
        assert!(
            !app.0
                .path()
                .join("wharfie/state-typed-workflows.sqlite3")
                .exists()
        );
        Ok(())
    }
}
