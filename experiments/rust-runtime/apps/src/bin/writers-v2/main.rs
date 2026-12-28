//! The next revision of `writers`. It still has the activity `read`, now with
//! another result, and no longer has `compact`.
use serde_json::{Value, json};
use std::process::ExitCode;
use wharfie_app::{ActivityError, App, Context};
use wharfie_resident::Jobs;

fn echo(input: Value, _: &Context) -> Result<Value, ActivityError> {
    Ok(json!({"release": "v2", "input": input}))
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| -> Result<(), Box<dyn std::error::Error>> {
            let [key, job] = args.as_slice() else {
                return Err("expected KEY JOB".into());
            };
            let job = serde_json::from_str(job.to_str().ok_or("expected UTF-8")?)?;
            let key = key.to_str().ok_or("expected UTF-8")?;
            let status = Jobs::open()?.put(key, job)?;
            println!("{}", serde_json::to_string(&status)?);
            Ok(())
        })
        .activity("save", echo)
        .activity("read", echo);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
