//! Test two activities writing to the same destination, and an independent reader.
use serde_json::Value;
use std::{fs, process::ExitCode, thread, time::Duration};
use wharfie_app::{ActivityError, App, Context};

fn write(input: Value, ctx: &Context) -> Result<Value, ActivityError> {
    if input == "lose" {
        std::process::exit(1);
    }
    if let Some(path) = input["wait"].as_str() {
        while fs::metadata(path).is_err() {
            if input["listens"] == true {
                ctx.checkpoint()?;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    Ok(input)
}

fn main() -> ExitCode {
    let app = App::new()
        .activity("save", write)
        .activity("compact", write)
        .activity("read", |input: Value, _| Ok::<_, ActivityError>(input));
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
