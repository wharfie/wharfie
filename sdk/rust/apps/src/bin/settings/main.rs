//! A test application that reads one row from a disposable database, reports
//! an optional setting and can hold an attempt open for a crash.
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::Value;
use std::{
    env,
    fs::OpenOptions,
    io::Write,
    path::PathBuf,
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};
use wharfie_app::{ActivityError, App, Context};

fn lookup(_: Value, _: &Context) -> Result<String, ActivityError> {
    for name in ["HOME", "PATH", "WHARFIE_DATA_ROOT", "MYAPP_OTHER"] {
        assert!(env::var_os(name).is_none());
    }
    let db = Connection::open_with_flags(
        env::var("MYAPP_DB").unwrap(),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let token = env::var("MYAPP_TOKEN").unwrap();
    Ok(db
        .query_row("SELECT label FROM labels WHERE token = ?", [token], |row| {
            row.get(0)
        })
        .unwrap())
}

/// `null` means that the setting is absent, not that it is empty.
fn mode(_: Value, _: &Context) -> Result<Option<String>, ActivityError> {
    Ok(env::var_os("MYAPP_MODE").map(|mode| mode.into_string().unwrap()))
}

#[derive(Deserialize)]
struct Gate {
    directory: PathBuf,
    name: String,
}

/// Record this entry, then stay open until the test creates `release`.
fn hold(gate: Gate, _: &Context) -> Result<String, ActivityError> {
    let visits = gate.directory.join("visits");
    let mut visits = OpenOptions::new()
        .append(true)
        .create(true)
        .open(visits)
        .unwrap();
    writeln!(visits, "{}", gate.name).unwrap();
    let started = Instant::now();
    while !gate.directory.join("release").exists() {
        assert!(started.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(10));
    }
    Ok(gate.name)
}

fn main() -> ExitCode {
    if env::var("WHARFIE_NATIVE_MODE").as_deref() == Ok("guard") {
        for name in ["MYAPP_DB", "MYAPP_MODE", "MYAPP_TOKEN"] {
            assert!(env::var_os(name).is_none());
        }
    }
    let app = App::new()
        .activity("lookup", lookup)
        .activity("mode", mode)
        .activity("hold", hold);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
