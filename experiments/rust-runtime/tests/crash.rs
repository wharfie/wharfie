#![cfg(any(wharfie_app = "steady-file-demo", wharfie_app = "resumable-hello"))]

mod support;

use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use support::{BIN, Resident};
use wait_timeout::ChildExt;

fn command(root: &Path, action: &str) -> Command {
    let mut cmd = support::command(root, action);
    cmd.args(["--name", "crash"]);
    cmd
}

impl Resident {
    fn waiting(&mut self, root: &Path, epoch: u64) -> Result<Value> {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            ensure!(self.0.try_wait()?.is_none(), "resident exited early");
            let output = command(root, "inspect").stderr(Stdio::null()).output()?;
            if output.status.success() {
                let state: Value = serde_json::from_slice(&output.stdout)?;
                if state["status"] == "WAITING" && state["epoch"] == epoch {
                    return Ok(state);
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
        bail!("did not observe WAITING at epoch {epoch}")
    }
}

#[test]
#[ignore = "uses the app's actual durable timer and ps"]
fn kill_during_timer_and_resume() -> Result<()> {
    let root = tempfile::tempdir()?;
    let root = root.path();
    let hello = env!("WHARFIE_APP_ID") == "resumable-hello";
    let file = root.join("input");
    let mut run = command(root, "run");
    run.arg("--");
    if !hello {
        fs::write(&file, b"before")?;
        run.arg("input");
    }
    let mut first = Resident(run.spawn()?);
    let before = first.waiting(root, 1)?;
    assert_eq!(before["eventCount"], 3);
    assert_eq!(before["completedActivities"], 1);
    assert_eq!(before["logCount"], usize::from(hello));
    #[cfg(feature = "bundled-node")]
    let cached_image = image_identity(root)?;
    let due = before["dueAtUnixMs"].as_u64().context("missing deadline")?;
    let idle = first.idle_kib()?;
    first.0.kill()?;
    assert!(!first.0.wait()?.success());
    if !hello {
        fs::write(&file, b"changed")?;
    }

    let mut resumed = Resident(command(root, "resume").args(["--takeover", "1"]).spawn()?);
    let after = resumed.waiting(root, 2)?;
    for key in [
        "runId",
        "revisionId",
        "workflowId",
        "planId",
        "timerId",
        "eventCount",
        "logCount",
        "dueAtUnixMs",
    ] {
        assert_eq!(after[key], before[key], "{key} changed after restart");
    }
    println!(
        "executable: {} bytes; waiting RSS: {idle} KiB, resumed: {} KiB; no child processes",
        fs::metadata(BIN)?.len(),
        resumed.idle_kib()?
    );
    let status = resumed
        .0
        .wait_timeout(Duration::from_secs(80))?
        .context("resume timed out")?;
    assert!(status.success());
    let finished = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    assert!(finished >= u128::from(due));
    let result: Value = serde_json::from_reader(resumed.0.stdout.take().unwrap())?;
    assert_eq!(result["status"], "COMPLETED");
    assert_eq!(result["eventCount"], 6);
    assert_eq!(result["completedActivities"], 2);
    if hello {
        assert_eq!(result["output"], "Hello, world!");
        assert_eq!(result["logCount"], 2);
        // The same semantic input via a named workflow is an exact replay.
        run = command(root, "run");
        run.args([
            "--workflow",
            "hello-after-delay",
            "--input",
            r#"{"name":"world"}"#,
        ]);
    } else {
        assert_eq!(result["output"]["stable"], false);
        assert_eq!(result["output"]["baseline"]["bytes"], 6);
        assert_eq!(result["output"]["current"]["bytes"], 7);
        fs::remove_file(&file)?;
    }
    let replay = run.output()?;
    assert!(replay.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&replay.stdout)?, result);
    #[cfg(feature = "bundled-node")]
    assert_eq!(
        image_identity(root)?,
        cached_image,
        "Node image was replaced or rewritten"
    );
    Ok(())
}

#[cfg(feature = "bundled-node")]
fn image_identity(root: &Path) -> Result<(u64, SystemTime)> {
    use std::os::unix::fs::MetadataExt;
    let path = root
        .join("rust-demo")
        .join(concat!("node-", env!("WHARFIE_NODE_DIGEST")));
    let meta = path.metadata()?;
    Ok((meta.ino(), meta.modified()?))
}
