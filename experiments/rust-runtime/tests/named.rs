#![cfg(wharfie_app = "typed-workflows")]

use anyhow::Result;
use serde_json::{Value, json};
use std::process::Command;

#[test]
fn ordinary_cli_preserves_the_app_environment_and_argv_before_import() -> Result<()> {
    let root = tempfile::tempdir()?;
    let output = Command::new(env!("CARGO_BIN_EXE_steady-file-rs"))
        .current_dir(&root)
        .env_clear()
        .env("HOME", root.path())
        .env("NODE_OPTIONS", "--require=not-part-of-the-app")
        .args(["hello", "two words"])
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let actual: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(
        actual,
        json!({
            "initialArgs":["hello","two words"],
            "argv":["node","typed-workflows","hello","two words"],
            "positionals":["hello","two words"],
            "home":root.path(),
        })
    );
    for directory in ["wharfie", "rust-demo"] {
        assert!(!root.path().join(directory).exists());
    }
    Ok(())
}

#[test]
fn named_workflows_bind_typescript_exports_and_cannot_repurpose_a_run() -> Result<()> {
    let root = tempfile::tempdir()?;
    let run = |name, workflow| {
        Command::new(env!("CARGO_BIN_EXE_steady-file-rs"))
            .current_dir(&root)
            .env_clear()
            .env("WHARFIE_DATA_ROOT", root.path())
            .args([
                "wharfie",
                "run",
                "--name",
                name,
                "--workflow",
                workflow,
                "--input",
                "{}",
            ])
            .output()
    };
    assert!(!run("a", "missing")?.status.success());
    let fixed: Value = serde_json::from_slice(&run("a", "fixed")?.stdout)?;
    assert_eq!(fixed["output"], json!(["fixed", false, null]));
    assert!(!run("a", "elapsed")?.status.success());
    let elapsed: Value = serde_json::from_slice(&run("b", "elapsed")?.stdout)?;
    assert_ne!(elapsed["planId"], fixed["planId"]);
    let output = &elapsed["output"];
    let due = output["dueAt"].as_u64().unwrap();
    assert_eq!(due - output["scheduledAt"].as_u64().unwrap(), 10);
    assert!(output["firedAt"].as_u64().unwrap() >= due);
    assert_eq!(elapsed["completedActivities"], 1);
    let replay: Value = serde_json::from_slice(&run("b", "elapsed")?.stdout)?;
    assert_eq!(replay, elapsed);
    Ok(())
}
