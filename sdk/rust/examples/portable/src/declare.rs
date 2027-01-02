//! A test-only program that compiles this example's declarations. It contains
//! none of the handler's code.
//!
//! The SDK kit runs `declare m1` or `declare local`, and sends the contract
//! fields to replace on stdin.
use std::env;
use std::error::Error;
use std::io;
use std::process::ExitCode;

use serde_json::{Map, Value, json};
use wharfie_app::portable::{self, Application, Input, Step, Workflow};

/// The kit's status for a refused declaration.
const REFUSED: u8 = 64;
/// The kit's limit for everything that this program prints.
const MAX_BYTES: usize = 1024 * 1024;

fn application(app_id: &str, activities: &[&str], plans: Vec<(&str, Vec<Step>)>) -> Application {
    Application {
        app_id: app_id.into(),
        activities: activities.iter().map(|&id| id.into()).collect(),
        workflows: plans
            .into_iter()
            .map(|(id, steps)| (id.into(), Workflow { steps }))
            .collect(),
    }
}

fn steady_file() -> Application {
    let check = vec![
        Step::activity("capture", "capture", Input::WorkflowInput),
        Step::timer("wait", 2_000),
        Step::activity("verify", "verify", Input::output_of("capture")),
    ];
    application(
        "steady-file",
        &["capture", "verify"],
        vec![("check", check)],
    )
}

/// Steps and capabilities that no profile has yet. This is test data, not a
/// proposal for their names.
fn example() -> (Application, Map<String, Value>) {
    let literal = |value| Input::Literal { value };
    let flow = vec![
        Step::activity("first", "echo", Input::WorkflowInput),
        Step::activity("copy", "echo", Input::output_of("first")),
        Step::timer("wait", 2_000),
        Step::activity("clock", "echo", Input::output_of("wait")),
        Step::Signal {
            id: "approved".into(),
        },
        Step::activity("review", "note", Input::output_of("approved")),
        Step::activity("done", "echo", literal(json!(["ready", null]))),
    ];
    let failure = vec![Step::activity("stop", "fail", literal(Value::Null))];
    let publish = vec![Step::activity("append", "write", literal("post".into()))];
    let interrupt = vec![Step::Activity {
        id: "pause".into(),
        activity: "pause".into(),
        input: Input::WorkflowInput,
        timeout_ms: Some(1_500),
    }];
    let app = application(
        "sdk-example",
        &[
            "burst",
            "canonical",
            "echo",
            "fail",
            "note",
            "pause",
            "write",
        ],
        vec![
            ("flow", flow),
            ("failure", failure),
            ("interrupt", interrupt),
            ("publish", publish),
        ],
    );
    let mut fixed = portable::m1_timer();
    for m1_only in ["profile", "operatorVersion", "interpreterPrefix"] {
        fixed.remove(m1_only);
    }
    fixed["capabilities"] = json!([
        "cancel",
        "deadline",
        "linear",
        "logs",
        "signal",
        "timer",
        "unsafe-activity"
    ]);
    (app, fixed)
}

/// Replace whole fields, and leave every check to the SDK. The text stays as
/// it was written, because reading a number here could round it.
fn replace(contract: Value, changes: &str) -> Result<String, serde_json::Error> {
    // Only the names matter here. The SDK reads the values from the text.
    let replaced: Map<String, Value> = serde_json::from_str(changes)?;
    let mut kept: Map<String, Value> = serde_json::from_value(contract)?;
    kept.retain(|name, _| !replaced.contains_key(name));
    let comma = if kept.is_empty() || replaced.is_empty() {
        ""
    } else {
        ","
    };
    // Both are objects. Join their members inside one pair of braces.
    let kept = Value::from(kept).to_string();
    let changes = changes.trim();
    Ok(format!(
        "{}{comma}{}",
        &kept[..kept.len() - 1],
        &changes[1..]
    ))
}

fn declare() -> Result<String, Box<dyn Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let m1 = match args.as_slice() {
        [profile] if profile == "m1" => true,
        [profile] if profile == "local" => false,
        _ => return Err("expected only m1 or local".into()),
    };
    let (app, fixed) = if m1 {
        (steady_file(), portable::m1_timer())
    } else {
        example()
    };
    let changes = io::read_to_string(io::stdin())?;
    let contract = replace(app.contract(&fixed)?, &changes)?;
    let app = Application::from_contract(contract.as_bytes(), &fixed)?;
    if m1 {
        return Ok(app.descriptor()?.to_string());
    }
    let example = json!({
        "kind": "wharfie.sdk.example",
        "exampleVersion": 1,
        "contract": app.contract(&fixed)?,
    });
    let text = example.to_string();
    if text.len() > MAX_BYTES {
        return Err("the example exceeds 1 MiB".into());
    }
    Ok(text)
}

fn main() -> ExitCode {
    match declare() {
        Ok(declaration) => {
            // A newline would count towards the limit.
            print!("{declaration}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(REFUSED)
        }
    }
}
