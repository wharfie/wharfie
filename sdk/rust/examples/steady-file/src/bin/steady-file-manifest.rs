//! Print `wharfie.app.json` for the platform this was built for.
use std::process::ExitCode;

use serde_json::{Value, json};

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

fn main() -> ExitCode {
    let Some(target) = target() else {
        eprintln!("Build on macOS arm64, or on glibc Linux x64 or arm64.");
        return ExitCode::FAILURE;
    };
    let program = json!({"kind": "native", "path": "./program"});
    let manifest = json!({
        "kind": "wharfie.native-app",
        "schemaVersion": 1,
        "app": {"id": "steady-file-rs"},
        "target": target,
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
    println!("{manifest:#}");
    ExitCode::SUCCESS
}
