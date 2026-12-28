//! A test application that reads one row from a disposable database.
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{env, process::ExitCode};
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

fn main() -> ExitCode {
    if env::var("WHARFIE_NATIVE_MODE").as_deref() == Ok("guard") {
        assert!(env::var_os("MYAPP_DB").is_none() && env::var_os("MYAPP_TOKEN").is_none());
    }
    let app = App::new().activity("lookup", lookup);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
