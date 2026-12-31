//! Revision 2 of the `typed-workflows` application fixture for testing real
//! two-binary quiescent upgrades, rollbacks, revision fencing, and backup/restore.
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use wharfie_app::{ActivityError, App, Context, LogLevel};

fn failed(error: io::Error) -> ActivityError {
    ActivityError::new("io", error.kind().to_string())
}

fn echo(value: Value, _: &Context) -> Result<Value, ActivityError> {
    Ok(json!({ "release": "v2", "echo": value }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Gate {
    directory: PathBuf,
    name: String,
}

fn hold(gate: Gate, ctx: &Context) -> Result<Value, ActivityError> {
    let visits = gate.directory.join("visits");
    let mut visits = OpenOptions::new()
        .append(true)
        .create(true)
        .open(visits)
        .map_err(failed)?;
    ctx.log(LogLevel::Info, "Entered v2", ())?;
    writeln!(visits, "v2:{}", gate.name).map_err(failed)?;
    let started = Instant::now();
    while !gate.directory.join("release").exists() {
        if started.elapsed() > Duration::from_secs(20) {
            return Err(ActivityError::new("abandoned", "Nobody released the gate."));
        }
        thread::sleep(Duration::from_millis(10));
    }
    ctx.log(LogLevel::Info, "Released v2", ())?;
    Ok(json!({ "release": "v2", "name": gate.name }))
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| println!("v2:{args:?}"))
        .activity("echo", echo)
        .activity("hold", hold);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
