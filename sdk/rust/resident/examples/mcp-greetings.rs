//! A Node-free CLI and three kinds of local MCP tool. `find_greeting` also
//! explains a failure to the client in its own words.
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    process::ExitCode,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::Duration,
};
use wharfie_app::{ActivityError, App, Context, LogLevel, McpError};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    name: String,
    #[serde(default)]
    delay_ms: u64,
}

fn greet(input: Input, ctx: &Context) -> Result<Value, ActivityError> {
    ctx.checkpoint()?;
    ctx.log(
        LogLevel::Info,
        "Preparing a greeting",
        json!({"tool": ctx.caller_metadata().get("mcpTool")}),
    )?;
    greeting(input, ctx.mcp_client_metadata(), || ctx.checkpoint())
}

fn greeting(
    input: Input,
    client: Option<&Map<String, Value>>,
    checkpoint: impl Fn() -> Result<(), ActivityError>,
) -> Result<Value, ActivityError> {
    if input.name.trim().is_empty() {
        return Err(ActivityError::new("invalid-name", "The name is blank."));
    }
    if input.name.contains(char::is_control) {
        return Err(ActivityError::new(
            "invalid-character",
            "Control character.",
        ));
    }
    // An immediate call can be cancelled while the client is waiting.
    let mut remaining = input.delay_ms.min(30_000);
    while remaining > 0 {
        let chunk = remaining.min(50);
        thread::sleep(Duration::from_millis(chunk));
        checkpoint()?;
        remaining -= chunk;
    }
    // Client metadata is a preference, never proof of identity.
    let greeting = match client
        .and_then(|meta| meta.get("com.example/locale"))
        .and_then(Value::as_str)
    {
        Some("fr") => "Bonjour",
        _ => "Hello",
    };
    Ok(json!({"message": format!("{greeting}, {}!", input.name)}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    language: String,
}

fn find(input: Lookup) -> Result<Value, McpError> {
    match input.language.as_str() {
        "en" => Ok(json!({"greeting": "Hello"})),
        "fr" => Ok(json!({"greeting": "Bonjour"})),
        // The client sees exactly this text, so quote only its own input.
        other => Err(McpError::public(format!(
            "No greeting for {other:?}. Try en or fr."
        ))),
    }
}

fn main() -> ExitCode {
    // Keep only counts, never names, across calls to this server.
    let completed = AtomicUsize::new(0);
    let active = AtomicUsize::new(0);
    let app = App::new()
        .cli(|args| println!("Hello, {}!", args.join(" ".as_ref()).to_string_lossy()))
        .activity("greet-durably", greet)
        .activity("greet", greet)
        .mcp_tool("counted-hello", move |input: Input, ctx| {
            active.fetch_add(1, Ordering::Relaxed);
            let result = greeting(input, ctx.mcp_client_metadata(), || ctx.checkpoint());
            let others = active.fetch_sub(1, Ordering::Relaxed) - 1;
            let mut result = result?;
            result["number"] = json!(completed.fetch_add(1, Ordering::Relaxed) + 1);
            result["otherActive"] = json!(others);
            Ok::<_, ActivityError>(result)
        })
        .mcp_tool_with_public_errors("find_greeting", |input, _| find(input));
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
        "mcp": {
            "instructions": "Use hello for a greeting now.\nUse queue-hello for one that must outlive this session.",
            "tools": {
            "hello": {
                "title": "Say hello",
                "annotations": {
                    "readOnlyHint": true, "destructiveHint": false,
                    "idempotentHint": true, "openWorldHint": false
                },
                "description": "Return a greeting now.", "inputSchema": schema, "activity": "greet",
                "publicErrors": {"invalid-name": "Please provide a name with non-space characters."},
                "callerMetadata": ["com.example/locale"]
            },
            "counted-hello": {
                "description": "Greet and count calls in this server.", "inputSchema": schema,
                "inProcess": true,
                "publicErrors": {"invalid-name": "Please provide a name with non-space characters."},
                "callerMetadata": ["com.example/locale"]
            },
            "find_greeting": {
                "description": "Find the greeting for a language code.", "inProcess": true,
                "inputSchema": {
                    "type": "object", "additionalProperties": false, "required": ["language"],
                    "properties": {"language": {"type": "string", "maxLength": 20}}
                }
            },
            "queue-hello": {
                "description": "Start a durable greeting.", "inputSchema": schema, "workflow": "save-greeting",
                "callerMetadata": ["com.example/locale"]
            }
        }}
    });
    wharfie_resident::run(app, &manifest.to_string())
}
