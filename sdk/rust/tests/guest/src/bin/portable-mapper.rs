//! A portable mapper for `sdk/rust/tests/portable.test.mjs`. It returns a value
//! of the requested size, whether or not the SDK can send it.
use std::ffi::OsString;
use std::process::ExitCode;

use serde_json::{Value, json};
use wharfie_app::{ActivityError, App};

fn map(args: Vec<OsString>) -> Result<Value, ActivityError> {
    let size: usize = args[1].to_str().unwrap().parse().unwrap();
    Ok(match args[0].to_str() {
        Some("integer") => size.into(),
        Some("levels") => (0..size).fold(Value::Null, |value, _| json!([value])),
        Some("bytes") => "x".repeat(size).into(),
        _ => panic!("unknown kind"),
    })
}

fn main() -> ExitCode {
    App::new().mapper(map).portable().run()
}
