#![cfg(wharfie_app = "typed-workflows")]

use anyhow::Result;
use serde_json::{Value, json};
use std::process::Command;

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
