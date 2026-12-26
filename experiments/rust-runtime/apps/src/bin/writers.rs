//! Test two activities writing to the same destination, and an independent reader.
use serde_json::Value;
use std::{fs, process::ExitCode, thread, time::Duration};
use wharfie_app::{ActivityError, App, Context};

fn write(input: Value, _: &Context) -> Result<Value, ActivityError> {
    if input == "lose" {
        std::process::exit(1);
    }
    if let Some(path) = input["wait"].as_str() {
        while fs::metadata(path).is_err() {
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
    wharfie_resident::run(
        app,
        r#"{
        "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"writers"},
        "activities":{
            "save":{"uncertainty":{"writerGroup":"catalog"}},
            "compact":{"uncertainty":{"writerGroup":"catalog"}},
            "read":{"uncertainty":"read-only"}
        },
        "workflows":{"import":{"steps":[
            {"id":"first","kind":"activity","activity":"save","input":{"kind":"workflow-input"}},
            {"id":"next","kind":"activity","activity":"compact","input":{"kind":"step-output","step":"first"}}
        ]}}
    }"#,
    )
}
