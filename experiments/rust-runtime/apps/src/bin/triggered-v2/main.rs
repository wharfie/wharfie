//! Revision 2 of `triggered`. It keeps `one-approval`, changes `every-minute`,
//! adds `added` and drops every other schedule.
use std::process::ExitCode;

use serde_json::Value;
use wharfie_app::{ActivityError, App, Context};

fn echo(value: Value, _: &Context) -> Result<Value, ActivityError> {
    Ok(value)
}

fn main() -> ExitCode {
    let app = App::new().activity("echo", echo).activity("pause", echo);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
