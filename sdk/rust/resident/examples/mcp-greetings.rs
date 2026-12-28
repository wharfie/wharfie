//! A Node-free CLI and two opt-in local MCP tools.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{process::ExitCode, thread, time::Duration};
use wharfie_app::{ActivityError, App, Context, LogLevel};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    name: String,
    #[serde(default)]
    delay_ms: u64,
}

fn greet(input: Input, ctx: &Context) -> Result<Value, ActivityError> {
    ctx.checkpoint()?;
    if input.name.trim().is_empty() {
        return Err(ActivityError::new("invalid-name", "The name is blank."));
    }
    ctx.log(
        LogLevel::Info,
        "Preparing a greeting",
        json!({"tool": ctx.caller_metadata().get("mcpTool")}),
    )?;
    // An immediate call can be cancelled while the client is waiting.
    let mut remaining = input.delay_ms.min(30_000);
    while remaining > 0 {
        let chunk = remaining.min(50);
        thread::sleep(Duration::from_millis(chunk));
        ctx.checkpoint()?;
        remaining -= chunk;
    }
    Ok(json!({"message": format!("Hello, {}!", input.name)}))
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| println!("Hello, {}!", args.join(" ".as_ref()).to_string_lossy()))
        .activity("greet-durably", greet)
        .activity("greet", greet);
    let schema = json!({
        "type": "object", "additionalProperties": false, "required": ["name"],
        "properties": {
            "name": {"type": "string", "minLength": 1, "maxLength": 80},
            "delayMs": {"type": "integer", "minimum": 0, "maximum": 30000}
        }
    });
    let manifest = json!({
        "kind": "wharfie.native-app", "schemaVersion": 1, "app": {"id": "mcp-greetings"},
        "activities": {
            "greet": {"uncertainty": "read-only", "durable": false},
            "greet-durably": {"uncertainty": "read-only"}
        },
        "workflows": {"save-greeting": {"steps": [{
            "id": "greeting", "kind": "activity", "activity": "greet-durably",
            "input": {"kind": "workflow-input"}
        }]}},
        "mcp": {"tools": {
            "hello": {"description": "Return a greeting now.", "inputSchema": schema, "activity": "greet"},
            "queue-hello": {"description": "Start a durable greeting.", "inputSchema": schema, "workflow": "save-greeting"}
        }}
    });
    wharfie_resident::run(app, &manifest.to_string())
}
