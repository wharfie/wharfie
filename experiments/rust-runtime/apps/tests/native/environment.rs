use super::support::{Resident, Sandbox};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{ffi::OsStr, fs, os::unix::ffi::OsStrExt, process::Output};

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
        let injected = cmd.env("MYAPP_DB", "sentinel\nExecStart=bad").output()?;
        redacted(&injected);
        assert_eq!(injected.status.code(), Some(1));
        assert!(injected.stdout.is_empty());
    }
    assert!(!app.path("rust-demo").exists());
    Ok(())
}
