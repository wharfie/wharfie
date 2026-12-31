//! The whole claim in one run: an ordinary Rust CLI whose durable workflow
//! survives a real kill, in one file, with nothing else to execute.
use crate::{
    STEADY,
    support::{Resident, Sandbox, wait},
};
use anyhow::{Context, Result};
use serde_json::Value;
use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};
use wait_timeout::ChildExt;

#[test]
#[ignore = "waits for the example's own 60-second timer"]
fn a_killed_file_check_keeps_its_deadline_and_its_first_observation() -> Result<()> {
    let app = Sandbox::new(STEADY)?;
    fs::write(app.path("input"), "before")?;
    let run = || app.command(&["run", "--name", "check", "--", "input"]);
    let mut first = Resident(run().spawn()?);
    let waiting = |resident: &mut Resident, epoch: u64| -> Result<Value> {
        let mut state = Value::Null;
        wait(|| {
            anyhow::ensure!(resident.0.try_wait()?.is_none(), "resident exited");
            let output = app.command(&["inspect", "--name", "check"]).output()?;
            state = serde_json::from_slice(&output.stdout).unwrap_or_default();
            Ok(state["status"] == "WAITING" && state["epoch"] == epoch)
        })?;
        Ok(state)
    };
    let mut before = waiting(&mut first, 1)?;
    assert_eq!(before["completedActivities"], 1);
    let idle = first.idle_kib()?;
    first.crash()?;
    fs::write(app.path("input"), "changed")?;

    let resume = ["resume", "--name", "check", "--takeover", "1"];
    let mut second = Resident(app.command(&resume).spawn()?);
    let mut after = waiting(&mut second, 2)?;
    let resumed = second.idle_kib()?;
    let due = after["dueAtUnixMs"].as_u64().context("missing deadline")?;
    for state in [&mut before, &mut after] {
        state.as_object_mut().context("state")?.remove("epoch");
    }
    assert_eq!(after, before, "the restart changed the wait");
    let status = second.0.wait_timeout(std::time::Duration::from_secs(80))?;
    assert!(status.context("resume timed out")?.success());
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    assert!(now >= u128::from(due), "the timer fired early");

    let result: Value = serde_json::from_reader(second.0.stdout.take().context("stdout")?)?;
    assert_eq!(result["completedActivities"], 2);
    assert_eq!(result["output"]["stable"], false);
    assert_eq!(result["output"]["baseline"]["bytes"], 6);
    assert_eq!(result["output"]["current"]["bytes"], 7);
    // A repeated command replays the result, even without the file.
    fs::remove_file(app.path("input"))?;
    let replay = run().output()?;
    assert_eq!(serde_json::from_slice::<Value>(&replay.stdout)?, result);
    let size = fs::metadata(STEADY)?.len();
    println!("executable: {size} bytes; waiting RSS: {idle} KiB, resumed: {resumed} KiB");
    Ok(())
}
