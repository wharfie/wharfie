//! A pinned program with its own login, played by a copy of the test
//! application. It is put in place by hand, so nothing is downloaded.
use super::support::{Resident, Sandbox, wait};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
    process::{Command, Output, Stdio},
    thread,
    time::Duration,
};

const APP: &str = env!("CARGO_BIN_EXE_external-tools");
const BASE: &str = "rust-demo/tools/external-tools/test-vendor";
const ASK: &[&str] = &[
    "run",
    "--name",
    "first",
    "--activity",
    "ask",
    "--input",
    "null",
];

struct Tools(Sandbox, String);

impl Tools {
    fn new() -> Result<Self> {
        let digest = Sha256::digest(fs::read(APP)?);
        Ok(Self(Sandbox::new(APP)?, format!("{digest:x}")))
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = self.0.command(args);
        command
            .env("TEST_VENDOR_SHA256", &self.1)
            .env("MYAPP_TOKEN", "app-sentinel")
            .env("HOME", self.0.path("operator"))
            .env("XDG_CONFIG_HOME", self.0.path("operator"))
            .env("TERM", "dumb");
        command
    }

    fn output(&self, args: &[&str]) -> Result<Output> {
        Ok(self.command(args).output()?)
    }

    fn call(&self, args: &[&str]) -> Result<Value> {
        let output = self.output(args)?;
        ensure!(output.status.success(), "{args:?}: {output:?}");
        Ok(serde_json::from_slice(&output.stdout)?)
    }

    fn refused(&self, args: &[&str], reason: &str) -> Result<()> {
        let output = self.output(args)?;
        let error = String::from_utf8_lossy(&output.stderr);
        ensure!(
            output.status.code() == Some(1) && output.stdout.is_empty() && error.contains(reason),
            "{args:?}: {output:?}"
        );
        Ok(())
    }

    /// The state of the tool, and whether nothing else is wrong.
    fn doctor(&self) -> Result<(String, Value)> {
        let output = self.output(&["doctor"])?;
        for bytes in [&output.stdout, &output.stderr] {
            ensure!(!String::from_utf8_lossy(bytes).contains("sentinel"));
        }
        let report: Value = serde_json::from_slice(&output.stdout)?;
        let healthy = report["healthy"] == true;
        ensure!(output.status.code() == Some(if healthy { 0 } else { 2 }));
        let [tool] = report["checks"]["tools"].as_array().unwrap().as_slice() else {
            anyhow::bail!("expected one tool: {report}");
        };
        assert_eq!(tool["name"], "test-vendor");
        assert_eq!(tool["version"], "1.0.0");
        let status = tool["status"].as_str().context("missing status")?;
        Ok((status.into(), report["issues"].clone()))
    }

    fn program(&self) -> PathBuf {
        self.0.path(BASE).join("versions/1.0.0/test-vendor")
    }

    fn place(&self) -> Result<()> {
        let program = self.program();
        for directory in [program.parent().unwrap(), &self.0.path(BASE).join("home")] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(directory)?;
        }
        fs::copy(APP, &program)?;
        Ok(fs::set_permissions(
            program,
            fs::Permissions::from_mode(0o500),
        )?)
    }

    fn login(&self, code: &str) -> Result<Output> {
        let mut child = self
            .command(&["tools", "login", "test-vendor"])
            .stdin(Stdio::piped())
            .spawn()?;
        child.stdin.take().unwrap().write_all(code.as_bytes())?;
        Ok(child.wait_with_output()?)
    }
}

#[test]
fn a_login_stays_in_a_private_home_that_every_role_shares() -> Result<()> {
    let app = Tools::new()?;
    // Refuse before ownership, and leave nothing behind.
    assert_eq!(app.doctor()?.0, "not-installed");
    app.refused(ASK, "run `wharfie tools install`")?;
    app.refused(&["worker"], "run `wharfie tools install`")?;
    app.refused(&["tools", "login", "test-vendor"], "is not installed")?;
    app.refused(&["tools", "login", "other"], "unknown tool other")?;
    app.refused(&["tools", "remove"], "wharfie tools login NAME")?;
    assert!(!app.0.path("rust-demo").exists());
    let help = String::from_utf8(app.output(&["--help"])?.stdout)?;
    assert!(help.contains("<app> wharfie tools install\n"));

    app.place()?;
    let receipt = app.call(&["tools", "install"])?;
    assert_eq!(receipt["tools"][0]["status"], "unchanged");
    assert_eq!(
        app.doctor()?,
        (
            "check-failed".into(),
            json!(["missing-store", "tool-not-ready"])
        )
    );

    // The vendor's program owns the terminal and the exit status.
    let wrong = app.login("wrong\n")?;
    assert_eq!(wrong.status.code(), Some(42));
    assert_eq!(app.doctor()?.0, "check-failed");
    let right = app.login("right\n")?;
    assert!(right.status.success());
    assert_eq!(right.stdout, b"paste the code: login-sentinel\n");
    assert!(right.stderr.is_empty());

    let home = app.0.path(BASE).join("home").canonicalize()?;
    let path = "/usr/bin:/bin:/usr/sbin:/sbin";
    let clean = json!({"HOME": home, "PATH": path});
    let saved =
        |name: &str| -> Result<Value> { Ok(serde_json::from_slice(&fs::read(home.join(name))?)?) };
    assert_eq!(
        saved("session")?["variables"],
        json!({"HOME": home, "PATH": path, "TERM": "dumb"})
    );
    let run = app.call(ASK)?["output"].clone();
    assert_eq!(app.doctor()?, ("ready".into(), json!([])));
    assert_eq!(saved("checked")?, clean);
    assert_eq!(run["tool"], clean);
    assert_eq!(run["home"], json!(home));
    assert_eq!(run["path"], json!(app.program().canonicalize()?));
    assert_eq!(
        run["activity"],
        json!([
            "MYAPP_TOKEN",
            "WHARFIE_NATIVE_MODE",
            "WHARFIE_TOOL_HOME_TEST_VENDOR",
            "WHARFIE_TOOL_PATH_TEST_VENDOR"
        ])
    );
    assert!(!app.0.path("operator").exists());

    // Neither the store nor a backup has any of it, so neither has a copy.
    let elsewhere = tempfile::tempdir()?;
    let archive = elsewhere.path().join("backup");
    let backup = app.call(&[
        "backup",
        "--file",
        archive.to_str().unwrap(),
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    for file in [
        &archive,
        &app.0.path("rust-demo/app-external-tools.sqlite3"),
    ] {
        assert!(!String::from_utf8_lossy(&fs::read(file)?).contains("sentinel"));
    }
    let root = elsewhere.path().join("restored");
    let restored = app
        .command(&["restore", "--confirm-source-fenced", "--manifest-sha256"])
        .arg(backup["manifestSha256"].as_str().unwrap())
        .arg("--file")
        .arg(&archive)
        .env("WHARFIE_DATA_ROOT", &root)
        .output()?;
    assert!(restored.status.success(), "{restored:?}");
    assert!(root.join("rust-demo").is_dir());
    assert!(!root.join("rust-demo/tools").exists());
    Ok(())
}

#[test]
fn a_tool_that_changes_under_a_worker_starts_no_more_activities() -> Result<()> {
    let app = Tools::new()?;
    app.place()?;
    let mut worker = app.command(&["worker"]);
    let worker = Resident(worker.stdout(Stdio::null()).spawn()?);
    let submit = |name| {
        app.call(&[
            "submit",
            "--name",
            name,
            "--activity",
            "ask",
            "--input",
            "null",
        ])
    };
    let inspect = |name| app.call(&["inspect", "--name", name]);
    submit("before")?;
    wait(|| Ok(inspect("before")?["status"] == "COMPLETED"))?;

    // As a tool does that updates itself.
    let update = app.program().with_file_name("update");
    fs::copy(APP, &update)?;
    fs::File::options()
        .append(true)
        .open(&update)?
        .write_all(b"new")?;
    fs::set_permissions(&update, fs::Permissions::from_mode(0o500))?;
    fs::rename(update, app.program())?;
    submit("after")?;
    thread::sleep(Duration::from_secs(1));
    let waiting = inspect("after")?;
    assert_eq!(
        (&waiting["status"], &waiting["eventCount"]),
        (&json!("READY"), &json!(0))
    );
    assert_eq!(app.doctor()?.0, "invalid");
    app.refused(&["tools", "install"], "does not match its pinned sha256")?;
    drop(worker);
    app.refused(&["worker", "--takeover", "1"], "pinned sha256")?;

    // The run was never started, so the pinned file is all that it needs.
    fs::remove_dir_all(app.program().parent().unwrap())?;
    app.place()?;
    let mut worker = app.command(&["worker", "--takeover", "1"]);
    let _worker = Resident(worker.stdout(Stdio::null()).spawn()?);
    wait(|| Ok(inspect("after")?["status"] == "COMPLETED"))
}
