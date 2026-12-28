use super::support::{Gate, Resident, Sandbox, wait};
use anyhow::{Result, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs,
    os::unix::ffi::OsStrExt,
    path::Path,
    process::{Command, Output},
};

const APP: &str = env!("CARGO_BIN_EXE_settings");
const TOKEN: &str = "worker-test-sentinel";
const DIRECT: &[&str] = &[
    "run",
    "--name",
    "direct",
    "--activity",
    "lookup",
    "--input",
    "null",
];

fn redacted(output: &Output) {
    for bytes in [&output.stdout, &output.stderr] {
        assert!(!String::from_utf8_lossy(bytes).contains("sentinel"));
    }
}

/// With everything that the app requires, and nothing optional.
fn configured(app: &Sandbox, args: &[&str]) -> Command {
    let mut command = app.command(args);
    command
        .env("MYAPP_DB", "db-sentinel")
        .env("MYAPP_TOKEN", TOKEN);
    command
}

#[test]
fn missing_settings_are_reported_before_ownership_even_without_a_store() -> Result<()> {
    let app = Sandbox::new(APP)?;
    let absent = app.command(&["doctor"]).output()?;
    assert_eq!(absent.status.code(), Some(2));
    let report: Value = serde_json::from_slice(&absent.stdout)?;
    assert_eq!(
        report["checks"]["missingEnvironment"],
        json!(["MYAPP_DB", "MYAPP_TOKEN"])
    );
    assert!(
        report["issues"]
            .as_array()
            .unwrap()
            .contains(&json!("missing-environment"))
    );
    assert!(app.refused(DIRECT)?.1.contains("MYAPP_DB"));
    assert!(!app.path("rust-demo").exists());

    app.start("queued", "query", Value::Null)?;
    let before = app.call(&["worker-status"])?;
    for args in [&["worker"][..], &["service", "run"], DIRECT] {
        for invalid in [OsStr::new(""), OsStr::from_bytes(b"sentinel\xff")] {
            let mut child = Resident(
                app.command(args)
                    .env("MYAPP_DB", "db-sentinel")
                    .env("MYAPP_TOKEN", invalid)
                    .spawn()?,
            );
            assert_eq!(child.exit()?.code(), Some(1));
            let stderr = std::io::read_to_string(child.0.stderr.take().unwrap())?;
            assert!(!stderr.contains("sentinel") && stderr.contains("MYAPP_TOKEN"));
            assert!(std::io::read_to_string(child.0.stdout.take().unwrap())?.is_empty());
        }
    }
    assert_eq!(app.call(&["worker-status"])?, before);
    assert_eq!(app.inspect("queued")?["eventCount"], 0);
    assert!(app.inspect("direct").is_err());
    Ok(())
}

#[test]
fn only_the_executor_selects_the_database_and_supplies_the_secret() -> Result<()> {
    let app = Sandbox::new(APP)?;
    let database = app.path("worker & test.sqlite3");
    let db = Connection::open(&database)?;
    db.execute("CREATE TABLE labels(token, label)", [])?;
    db.execute("INSERT INTO labels VALUES(?, 'worker')", [TOKEN])?;
    drop(db);
    let submit = app
        .command(&[
            "submit",
            "--name",
            "queued",
            "--activity",
            "lookup",
            "--input",
            "null",
        ])
        .env("MYAPP_DB", app.path("submitter.sqlite3"))
        .env("MYAPP_TOKEN", "submitter-sentinel")
        .output()?;
    redacted(&submit);
    assert!(submit.status.success());
    app.start("workflow", "query", Value::Null)?;
    let configured = |args: &[&str]| {
        let mut cmd = app.command(args);
        cmd.env("MYAPP_DB", &database)
            .env("MYAPP_TOKEN", TOKEN)
            .env("MYAPP_OTHER", "other-sentinel")
            .env("HOME", app.root.path());
        cmd
    };
    let worker = Resident(configured(&["worker"]).spawn()?);
    for name in ["queued", "workflow"] {
        app.until(name, "COMPLETED")?;
        assert_eq!(app.output(name)?, "worker");
    }
    app.drain(worker, "1")?;
    let direct = configured(DIRECT).output()?;
    redacted(&direct);
    assert!(direct.status.success());
    assert_eq!(app.output("direct")?, "worker");
    let doctor = configured(&["doctor"]).output()?;
    redacted(&doctor);
    assert!(doctor.status.success());
    assert!(!String::from_utf8_lossy(&doctor.stdout).contains("worker & test"));
    let missing = configured(&["doctor"]).env_remove("MYAPP_TOKEN").output()?;
    redacted(&missing);
    assert_eq!(missing.status.code(), Some(2));
    let report: Value = serde_json::from_slice(&missing.stdout)?;
    assert_eq!(
        report["checks"]["missingEnvironment"],
        json!(["MYAPP_TOKEN"])
    );
    assert_eq!(report["issues"], json!(["missing-environment"]));
    let ledger = fs::read(app.path("rust-demo/app-settings.sqlite3"))?;
    let text = String::from_utf8_lossy(&ledger);
    for private in ["sentinel", "worker & test", "submitter.sqlite3"] {
        assert!(!text.contains(private));
    }
    Ok(())
}

#[test]
fn service_definitions_capture_only_plain_settings_and_preserve_literals() -> Result<()> {
    let app = Sandbox::new(APP)?;
    let value = r#"test <&> "%n" \ $HOME"#;
    for manager in ["unit", "launch-agent"] {
        let args = ["service", manager];
        assert!(app.refused(&args)?.1.contains("MYAPP_DB"));
        let mut cmd = app.command(&args);
        let output = cmd
            .env("MYAPP_DB", value)
            .env("MYAPP_OTHER", "other-sentinel")
            .output()?;
        assert!(output.status.success());
        redacted(&output);
        assert!(String::from_utf8(output.stderr)?.contains("MYAPP_TOKEN"));
        let with_secret = cmd.env("MYAPP_TOKEN", TOKEN).output()?;
        redacted(&with_secret);
        assert_eq!(with_secret.stdout, output.stdout);
        let text = String::from_utf8(output.stdout)?;
        assert!(!text.contains("MYAPP_TOKEN") && !text.contains("MYAPP_OTHER"));
        if manager == "unit" {
            assert!(
                text.lines()
                    .any(|line| line == r#"Environment="MYAPP_DB=test <&> \"%%n\" \\ $HOME""#)
            );
        } else {
            assert!(text.contains(
                r#"<key>MYAPP_DB</key><string>test &lt;&amp;&gt; "%n" \ $HOME</string>"#
            ));
        }
        assert!(!text.contains("MYAPP_MODE"));
        let optional = cmd.env("MYAPP_MODE", "a%b & c").output()?;
        redacted(&optional);
        let text = String::from_utf8(optional.stdout)?;
        assert!(text.contains(if manager == "unit" {
            r#"Environment="MYAPP_MODE=a%%b & c""#
        } else {
            "<key>MYAPP_MODE</key><string>a%b &amp; c</string>"
        }));
        // Either kind of plain value is refused as a whole, never dropped.
        for (name, bad) in [
            ("MYAPP_MODE", OsStr::new("sentinel\nExecStart=bad")),
            ("MYAPP_MODE", OsStr::new("")),
            ("MYAPP_MODE", OsStr::from_bytes(b"sentinel\xff")),
            ("MYAPP_DB", OsStr::new("sentinel\nExecStart=bad")),
        ] {
            let refused = cmd.env("MYAPP_MODE", "fast").env(name, bad).output()?;
            redacted(&refused);
            assert_eq!(refused.status.code(), Some(1));
            assert!(refused.stdout.is_empty());
            assert!(String::from_utf8(refused.stderr)?.contains(name));
        }
    }
    assert!(!app.path("rust-demo").exists());
    Ok(())
}

#[test]
fn an_optional_setting_is_passed_when_set_and_otherwise_absent() -> Result<()> {
    let app = Sandbox::new(APP)?;
    let run = |name, value: Option<&OsStr>| {
        let args = ["run", "--name", name, "--result-only", "--activity", "mode"];
        let mut command = configured(&app, &[&args[..], &["--input", "null"]].concat());
        command.envs(value.map(|value| ("MYAPP_MODE", value)));
        command.output()
    };
    for (name, value, expected) in [("unset", None, "null"), ("set", Some("fast"), "\"fast\"")] {
        let output = run(name, value.map(OsStr::new))?;
        assert!(output.status.success(), "{output:?}");
        assert_eq!(String::from_utf8(output.stdout)?.trim(), expected);
    }
    // Neither the handler nor the ledger sees a value that nobody can use.
    let before = app.call(&["worker-status"])?;
    for bad in [OsStr::new(""), OsStr::from_bytes(b"sentinel\xff")] {
        let refused = run("bad", Some(bad))?;
        redacted(&refused);
        assert_eq!(refused.status.code(), Some(1));
        assert!(refused.stdout.is_empty());
        assert!(String::from_utf8(refused.stderr)?.contains("MYAPP_MODE"));
        let doctor = configured(&app, &["doctor"])
            .env("MYAPP_MODE", bad)
            .output()?;
        redacted(&doctor);
        assert_eq!(doctor.status.code(), Some(2));
        let report: Value = serde_json::from_slice(&doctor.stdout)?;
        assert_eq!(
            report["checks"]["missingEnvironment"],
            json!(["MYAPP_MODE"])
        );
    }
    assert!(app.inspect("bad").is_err());
    assert_eq!(app.call(&["worker-status"])?, before);
    assert!(configured(&app, &["doctor"]).status()?.success());
    Ok(())
}

#[test]
fn the_environment_check_needs_no_data_root_and_reports_names_only() -> Result<()> {
    const CHECK: &[&str] = &["doctor", "--environment-only", "--json"];
    let app = Sandbox::new(APP)?;
    // The ordinary doctor would refuse each of these or look inside.
    let damaged = app.path("damaged");
    fs::create_dir_all(damaged.join("rust-demo"))?;
    fs::write(damaged.join("rust-demo/app-settings.sqlite3"), "damaged")?;
    let file = app.path("file");
    fs::write(&file, "not a directory")?;
    let absent = app.path("absent");
    let entries = || -> Result<Vec<_>> {
        let mut names = fs::read_dir(app.root.path())?
            .map(|entry| Ok(entry?.file_name()))
            .collect::<Result<Vec<_>>>()?;
        names.sort();
        Ok(names)
    };
    let before = entries()?;
    for root in [
        None,
        Some(Path::new("")),
        Some(&absent),
        Some(&file),
        Some(&damaged),
    ] {
        let check = |settings: &[(&str, &OsStr)], code| -> Result<Value> {
            let mut command = app.command(CHECK);
            command.env_remove("WHARFIE_DATA_ROOT");
            command.envs(root.map(|root| ("WHARFIE_DATA_ROOT", root)));
            let output = command.envs(settings.iter().copied()).output()?;
            redacted(&output);
            ensure!(output.status.code() == Some(code), "{root:?}: {output:?}");
            assert!(output.stderr.is_empty());
            Ok(serde_json::from_slice(&output.stdout)?)
        };
        let missing = |report: &Value| report["checks"]["missingEnvironment"].clone();
        let database = ("MYAPP_DB", OsStr::new("db-sentinel"));
        let token = ("MYAPP_TOKEN", OsStr::new(TOKEN));
        let ready = check(&[database, token], 0)?;
        assert_eq!(ready["kind"], "wharfie.resident.environment");
        assert_eq!(ready["healthy"], true);
        assert_eq!(ready["issues"], json!([]));
        assert_eq!(missing(&ready), json!([]));
        assert!(ready["revisionId"].as_str().unwrap().starts_with("wrv1_"));
        let unset = check(&[], 2)?;
        assert_eq!(unset["healthy"], false);
        assert_eq!(unset["issues"], json!(["missing-environment"]));
        assert_eq!(missing(&unset), json!(["MYAPP_DB", "MYAPP_TOKEN"]));
        for bad in [OsStr::new(""), OsStr::from_bytes(b"sentinel\xff")] {
            for name in ["MYAPP_DB", "MYAPP_MODE", "MYAPP_TOKEN"] {
                let report = check(&[database, token, (name, bad)], 2)?;
                assert_eq!(missing(&report), json!([name]));
            }
        }
    }
    assert_eq!(entries()?, before);
    assert_eq!(
        fs::read(damaged.join("rust-demo/app-settings.sqlite3"))?,
        b"damaged"
    );
    for extra in ["--require-worker", "--environment-only", "--json", "--fix"] {
        let args = [CHECK, &[extra]].concat();
        let (stdout, stderr) = app.refused(&args)?;
        assert!(stdout.is_empty() && stderr.contains("--environment-only [--json]"));
    }
    Ok(())
}

/// Neither the ledger nor a transcript may hold a setting.
fn no_values_retained(app: &Sandbox) -> Result<()> {
    for path in app
        .attempts()?
        .into_iter()
        .chain([app.path("rust-demo/app-settings.sqlite3")])
        .filter(|path| path.is_file())
    {
        let bytes = fs::read(&path)?;
        assert!(
            !String::from_utf8_lossy(&bytes).contains("sentinel"),
            "{path:?}"
        );
    }
    Ok(())
}

#[test]
fn a_dead_foreground_driver_is_recovered_without_settings_or_execution() -> Result<()> {
    let app = Sandbox::new(APP)?;
    let gate = Gate::new()?;
    let input = gate.input("once").to_string();
    let run = ["run", "--name", "work", "--workflow", "held"];
    let run = [&run[..], &["--input", &input]].concat();
    let mut driver = Resident(configured(&app, &run).spawn()?);
    gate.entered(1)?;
    driver.crash()?;
    let started = app.inspect("work")?;
    assert_eq!(started["status"], "STARTED");

    let resume = ["resume", "--name", "work", "--takeover", "1"];
    let recover = [&resume[..], &["--recovery-only"]].concat();
    // Whatever may execute still needs every setting before it takes over.
    assert!(app.refused(&resume)?.1.contains("MYAPP_DB"));
    for wrong in [
        &[
            "resume",
            "--name",
            "work",
            "--takeover",
            "2",
            "--recovery-only",
        ][..],
        &[
            "resume",
            "--name",
            "other",
            "--takeover",
            "1",
            "--recovery-only",
        ],
        &["resume", "--name", "work", "--recovery-only"],
        &["worker", "--takeover", "1", "--recovery-only"],
        &["worker", "--recovery-only"],
        &["service", "run", "--recovery-only"],
    ] {
        assert!(app.refused(wrong)?.0.is_empty(), "{wrong:?}");
    }
    assert_eq!(app.inspect("work")?, started);

    let recovered = app.call(&recover)?;
    assert_eq!(recovered["status"], "UNCERTAIN");
    assert_eq!(recovered["epoch"], 2);
    assert_eq!(recovered, app.inspect("work")?);
    assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
    app.refused(&recover)?;

    // The rest of the usual procedure needs no settings either.
    let transcript = app.transcript()?;
    let early = app.reconcile("work", &transcript).output()?;
    assert!(String::from_utf8(early.stderr)?.contains("still running"));
    gate.release()?;
    wait(|| Ok(app.reconcile("work", &transcript).status()?.success()))?;
    let ready = app.inspect("work")?;
    assert_eq!(
        (&ready["status"], &ready["step"]),
        (&json!("READY"), &json!("second"))
    );
    assert_eq!(gate.visits(), "once\n");
    no_values_retained(&app)?;

    // The next step is READY work, which recovery refuses to touch.
    for args in [
        &[
            "resume",
            "--name",
            "work",
            "--takeover",
            "2",
            "--recovery-only",
        ][..],
        &["worker", "--takeover", "2", "--recovery-only"],
        &["worker"],
    ] {
        app.refused(args)?;
    }
    assert_eq!(app.inspect("work")?, ready);
    assert_eq!(gate.visits(), "once\n");
    let mut worker = Resident(configured(&app, &["worker"]).spawn()?);
    app.until("work", "COMPLETED")?;
    app.call(&["worker-stop", "--epoch", "3"])?;
    assert!(worker.exit()?.success());
    assert_eq!(gate.visits(), "once\nonce\n");
    no_values_retained(&app)
}

#[test]
fn a_dead_worker_is_recovered_without_settings_or_execution() -> Result<()> {
    for command in [&["worker"][..], &["service", "run"]] {
        let app = Sandbox::new(APP)?;
        let gate = Gate::new()?;
        app.start("work", "held", gate.input("lost"))?;
        app.start("later", "held", gate.input("later"))?;
        let mut worker = configured(&app, command);
        let mut worker = Resident(worker.args(["--concurrency", "1"]).spawn()?);
        gate.entered(1)?;
        let recover = ["worker", "--takeover", "1", "--recovery-only"];
        let started = app.call(&["worker-status"])?;
        assert!(app.refused(&recover)?.1.contains("still running"));
        assert_eq!(app.call(&["worker-status"])?, started);
        worker.crash()?;
        for args in [
            &["worker", "--takeover", "1"][..],
            &["service", "run"],
            &["worker", "--takeover", "2", "--recovery-only"],
            &[
                "resume",
                "--name",
                "work",
                "--takeover",
                "1",
                "--recovery-only",
            ],
        ] {
            app.refused(args)?;
        }
        assert_eq!(app.call(&["worker-status"])?, started);

        assert_eq!(
            app.call(&recover)?,
            json!({"status":"IDLE", "epoch":2, "uncertain":["work"]})
        );
        assert_eq!(app.inspect("work")?["status"], "UNCERTAIN");
        let later = app.inspect("later")?;
        assert_eq!(
            (&later["status"], &later["eventCount"]),
            (&json!("READY"), &json!(0))
        );
        app.refused(&recover)?;
        app.refused(&["worker"])?;
        gate.release()?;
        no_values_retained(&app)?;

        // With settings, a worker resumes the queue but not the lost attempt.
        let mut next = Resident(configured(&app, command).spawn()?);
        app.until("later", "COMPLETED")?;
        app.call(&["worker-stop", "--epoch", "3"])?;
        assert!(next.exit()?.success());
        assert_eq!(app.inspect("work")?["status"], "UNCERTAIN");
        assert_eq!(gate.visits(), "lost\nlater\nlater\n");
    }
    Ok(())
}
