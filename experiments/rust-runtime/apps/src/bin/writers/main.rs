//! Test two activities writing to the same destination, and an independent reader.
use serde_json::Value;
use std::{fs, process::ExitCode, thread, time::Duration};
use wharfie_app::{ActivityError, App, Context};
use wharfie_resident::{Job, Jobs};

fn write(input: Value, ctx: &Context) -> Result<Value, ActivityError> {
    if let Some(key) = input["schedule"].as_str() {
        return Jobs::for_activity(ctx)
            .and_then(|jobs| jobs.put(key, Job::new("read", input["value"].clone())))
            .map(|status| Value::String(status.id))
            .map_err(|_| ActivityError::new("schedule", "Job refused"));
    }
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
        .cli(|args| -> Result<(), Box<dyn std::error::Error>> {
            let jobs = Jobs::open()?;
            let key = args
                .first()
                .and_then(|arg| arg.to_str())
                .ok_or("missing key")?;
            // KEY [JOB [REMOVED_GENERATION]]
            let job = match args.get(1).and_then(|arg| arg.to_str()) {
                Some(job) => serde_json::from_str(job)?,
                None => Job::new("read", Value::String("lose".into())).retry(2, 50),
            };
            let status = match args.get(2).and_then(|arg| arg.to_str()) {
                Some(generation) => jobs.replace(key, generation.parse()?, job)?,
                None => jobs.put(key, job)?,
            };
            println!("{}", serde_json::to_string(&status)?);
            Ok(())
        })
        .activity("save", write)
        .activity("compact", write)
        .activity("read", write);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
