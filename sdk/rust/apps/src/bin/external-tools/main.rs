//! A test application whose activity runs a pinned program. A copy of this
//! executable with another name plays that program, so nothing is downloaded.
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, io, path::PathBuf, process::ExitCode};
use wharfie_app::{ActivityError, App, Context};
use wharfie_resident::Tool;

const VENDOR: &str = "test-vendor";

fn variables() -> BTreeMap<String, String> {
    env::vars().collect()
}

/// A vendor's program that keeps its login in its home and prints private
/// things wherever it can.
fn vendor(args: &[String]) -> ExitCode {
    let home = PathBuf::from(env::var("HOME").expect("a home"));
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["auth", "login"] => {
            println!("paste the code: login-sentinel");
            let code = io::read_to_string(io::stdin()).expect("a code");
            if code.trim() != "right" {
                return ExitCode::from(42);
            }
            let session = json!({"token": "session-sentinel", "variables": variables()});
            fs::write(home.join("session"), session.to_string()).expect("a private home");
        }
        ["auth", "status"] => {
            println!("signed in as status-sentinel");
            eprintln!("signed in as status-sentinel");
            let checked = json!(variables()).to_string();
            fs::write(home.join("checked"), checked).expect("a private home");
            if !home.join("session").exists() {
                return ExitCode::FAILURE;
            }
        }
        ["variables"] => println!("{}", json!(variables())),
        _ => return ExitCode::FAILURE,
    }
    ExitCode::SUCCESS
}

fn ask(_: Value, _: &Context) -> Result<Value, ActivityError> {
    let failed = |_| ActivityError::new("tool-failed", "The tool can't run.");
    let tool = Tool::open(VENDOR)
        .map_err(|_| ActivityError::new("tool-unavailable", "The tool isn't available."))?;
    let output = tool.command().arg("variables").output().map_err(failed)?;
    let own: Vec<_> = variables().into_keys().collect();
    Ok(json!({
        "path": tool.path(),
        "home": tool.home(),
        "activity": own,
        "tool": serde_json::from_slice::<Value>(&output.stdout).unwrap_or_default(),
    }))
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args().collect();
    if PathBuf::from(&args[0]).file_name() == Some(VENDOR.as_ref()) {
        return vendor(&args[1..]);
    }
    // Only an operator command reads the manifest, and the test pins a file
    // that Cargo has just built.
    let digest = env::var("TEST_VENDOR_SHA256").unwrap_or_default();
    let manifest = include_str!("wharfie.app.json").replace("TEST_VENDOR_SHA256", &digest);
    wharfie_resident::run(App::new().activity("ask", ask), &manifest)
}
