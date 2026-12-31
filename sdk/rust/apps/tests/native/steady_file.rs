//! The whole claim in one run: an ordinary Rust CLI whose durable workflow
//! survives a real kill, in one file, with nothing else to execute.
use crate::{
    STEADY,
    support::{Resident, Sandbox, wait},
};
use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};
use wait_timeout::ChildExt;

#[derive(Debug, PartialEq)]
struct Attempt {
    seq: u64,
    step: usize,
    epoch: u64,
    observed_ms: u64,
    event: String,
}

// completedActivities counts steps. Read the actual starts after each process
// exits, keeping the whole record (including the nonce) for replay comparison.
fn attempts(app: &Sandbox) -> Result<Vec<Attempt>> {
    let db = Connection::open_with_flags(
        app.path("wharfie/app-steady-file-rs.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let mut query = db.prepare(
        "SELECT seq, step, epoch, observed_ms, event FROM events
         WHERE name=?1 AND json_extract(event,'$.type') IN ('started','retried') ORDER BY seq",
    )?;
    let mut rows = query.query(["check"])?;
    let mut records = Vec::new();
    while let Some(row) = rows.next()? {
        let event: String = row.get(4)?;
        assert_eq!(serde_json::from_str::<Value>(&event)?["type"], "started");
        records.push(Attempt {
            seq: row.get(0)?,
            step: row.get(1)?,
            epoch: row.get(2)?,
            observed_ms: row.get(3)?,
            event,
        });
    }
    Ok(records)
}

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
    let capture = attempts(&app)?;
    assert_eq!(capture.len(), 1);
    assert_eq!((capture[0].step, capture[0].epoch), (0, 1));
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
    for (key, contents) in [("baseline", "before"), ("current", "changed")] {
        assert_eq!(
            result["output"][key]["sha256"],
            format!("{:x}", Sha256::digest(contents))
        );
    }
    let completed = attempts(&app)?;
    assert_eq!(completed.len(), 2);
    assert_eq!(completed[0], capture[0]);
    // Step 1 is the timer; only step 2 (verify) starts after takeover.
    assert_eq!((completed[1].step, completed[1].epoch), (2, 2));
    // A repeated command replays the result, even without the file.
    fs::remove_file(app.path("input"))?;
    let replay = run().output()?;
    assert!(replay.status.success(), "{replay:?}");
    assert_eq!(serde_json::from_slice::<Value>(&replay.stdout)?, result);
    assert_eq!(attempts(&app)?, completed);
    let size = fs::metadata(STEADY)?.len();
    println!("executable: {size} bytes; waiting RSS: {idle} KiB, resumed: {resumed} KiB");
    Ok(())
}
