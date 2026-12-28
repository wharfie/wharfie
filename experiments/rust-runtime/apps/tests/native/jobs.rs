use super::support::{Sandbox, wait};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::process::Command;

#[test]
fn cli_and_fenced_activity_admit_jobs_without_spawning_an_operator() -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let put = || -> Result<Value> {
        let reply = Command::new(&app.program)
            .env_clear()
            .env("WHARFIE_DATA_ROOT", app.root.path())
            .arg("private-page")
            .output()?;
        ensure!(reply.status.success(), "{reply:?}");
        Ok(serde_json::from_slice(&reply.stdout)?)
    };
    let accepted = put()?;
    assert_eq!(put()?, accepted);
    let id = accepted["id"].as_str().unwrap();
    let producer = |activity: &str| {
        app.command(&[
            "run",
            "--name",
            activity,
            "--activity",
            activity,
            "--input",
            r#"{"schedule":"from-handler","value":42}"#,
        ])
        .output()
    };
    let refused = producer("read")?;
    assert!(!refused.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&refused.stdout)?["error"]["code"],
        "schedule"
    );
    let receipt = producer("save")?;
    ensure!(receipt.status.success(), "{receipt:?}");
    let output = serde_json::from_slice::<Value>(&receipt.stdout)?;
    let child = format!("{}-1-1", output["output"].as_str().unwrap());
    let worker = app.worker(&[])?;
    wait(|| Ok(put()?["attempt"] == 2))?;
    let second = format!("{id}-1-2");
    app.until(&second, "UNCERTAIN")?;
    assert_eq!(
        app.inspect(&format!("{id}-1-1"))?["status"],
        "RETIRED_UNKNOWN"
    );
    app.until(&child, "COMPLETED")?;
    assert_eq!(app.output(&child)?, 42);
    app.drain(worker, "3")?;
    let page = app.call(&["jobs"])?;
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    assert!(!page.to_string().contains("private-page"));
    let removed = app.call(&["remove-job", "--id", id])?;
    assert_eq!(removed["removed"], true);
    assert_eq!(put()?, removed);
    Ok(())
}
