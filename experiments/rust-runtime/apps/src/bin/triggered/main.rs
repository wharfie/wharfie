//! Workflows that no operator starts, for the tests of schedules and webhooks.
//! No schedule here is due while a test runs, except `every-minute`. A test
//! turns the clock back in the store instead. The ones in time zones are
//! compared with Wharfie's own calendar.
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

use serde_json::Value;
use wharfie_app::{ActivityError, App, Context};

fn echo(value: Value, _: &Context) -> Result<Value, ActivityError> {
    Ok(value)
}

fn pause(milliseconds: u64, _: &Context) -> Result<u64, ActivityError> {
    thread::sleep(Duration::from_millis(milliseconds));
    Ok(milliseconds)
}

fn main() -> ExitCode {
    let app = App::new().activity("echo", echo).activity("pause", pause);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
