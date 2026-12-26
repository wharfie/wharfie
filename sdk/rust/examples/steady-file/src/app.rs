//! The ordinary CLI, its durable argument mapper and both activities.
use std::ffi::OsString;
use std::path::absolute;
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use wharfie_app::{ActivityError, App};

use crate::{Input, capture, fingerprint, verify};

const USAGE: &str = "Usage: steady-file-rs <file>";
const STABILITY_WINDOW: Duration = Duration::from_millis(250);

fn is_help(args: &[OsString]) -> bool {
    matches!(args, [arg] if arg == "--help" || arg == "-h")
}

/// Turn the CLI's arguments into workflow input. A durable run has another
/// working directory, so make the path absolute here.
fn parse(args: Vec<OsString>) -> Result<Input, ActivityError> {
    let invalid = |message: &str| ActivityError::new("invalid-arguments", message);
    let [file] = args.as_slice() else {
        return Err(invalid(USAGE));
    };
    if file.is_empty() || is_help(&args) {
        return Err(invalid(USAGE));
    }
    let path = absolute(file).map_err(|_| invalid("Could not resolve the path."))?;
    if path.to_str().is_none() {
        return Err(invalid("The path must be UTF-8."));
    }
    Ok(Input { path })
}

/// Answer the question now, without any durable state.
fn check(args: Vec<OsString>) -> Result<ExitCode, ActivityError> {
    let baseline = fingerprint(parse(args)?.path, || Ok(()))?;
    thread::sleep(STABILITY_WINDOW);
    let comparison = baseline.compare(|| Ok(()))?;
    let text = serde_json::to_string_pretty(&comparison).expect("the path is UTF-8");
    println!("{text}");
    Ok(if comparison.stable {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    })
}

fn cli(args: Vec<OsString>) -> ExitCode {
    if is_help(&args) {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    check(args).unwrap_or_else(|error| {
        eprintln!("{error}");
        ExitCode::FAILURE
    })
}

/// Every role of this program. A host decides which one a process takes.
pub fn app() -> App {
    App::new()
        .cli(cli)
        .mapper(parse)
        .activity("capture", capture)
        .activity("verify", verify)
}

fn target() -> Option<Value> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return Some(json!({"platform": "darwin", "architecture": "arm64"}));
    }
    if !cfg!(all(target_os = "linux", target_env = "gnu")) {
        return None;
    }
    let architecture = if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        return None;
    };
    Some(json!({"platform": "linux", "architecture": architecture, "libc": "glibc"}))
}

/// `wharfie.app.json` for this program. It has no `target` if Wharfie can't
/// package a native application for the platform this was built for.
pub fn manifest() -> Value {
    let program = json!({"kind": "native", "path": "./program"});
    let mut manifest = json!({
        "kind": "wharfie.native-app",
        "schemaVersion": 1,
        "app": {"id": "steady-file-rs"},
        "cli": {
            "entrypoint": program,
            "durable": {"workflow": "verify-stable"}
        },
        "activities": {
            "capture": {"entrypoint": program},
            "verify": {"entrypoint": program}
        },
        "workflows": {
            "verify-stable": {
                "steps": [
                    {
                        "id": "baseline",
                        "kind": "activity",
                        "activity": "capture",
                        "input": {"kind": "workflow-input"}
                    },
                    {
                        "id": "stability-window",
                        "kind": "timer",
                        "delayMs": 60_000
                    },
                    {
                        "id": "comparison",
                        "kind": "activity",
                        "activity": "verify",
                        "input": {"kind": "step-output", "step": "baseline"}
                    }
                ]
            }
        }
    });
    if let Some(target) = target() {
        manifest["target"] = target;
    }
    manifest
}
