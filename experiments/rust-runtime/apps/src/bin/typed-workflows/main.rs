//! Workflows for the tests and for `compare.py`. `fixed`, `elapsed` and
//! `approval` match `tests/typed-app`, which runs its activities in Node.
use std::collections::BTreeMap;
use std::env;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode, abort, exit, id};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use wharfie_app::{ActivityError, App, Context, LogLevel};

fn failed(error: io::Error) -> ActivityError {
    ActivityError::new("io", error.kind().to_string())
}

fn echo(value: Value, _: &Context) -> Result<Value, ActivityError> {
    Ok(value)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Gate {
    directory: PathBuf,
    name: String,
}

/// Record this entry, then stay open until the test creates `release`. Nothing
/// else ends it.
fn hold(gate: Gate, ctx: &Context) -> Result<String, ActivityError> {
    wait(gate, ctx, Duration::from_secs(20), || Ok(()))
}

/// Do the same, but stop when asked to, and leave a process behind.
fn patient(gate: Gate, ctx: &Context) -> Result<String, ActivityError> {
    ctx.log(LogLevel::Info, "Started", json!({"child": sleeper()?}))?;
    wait(gate, ctx, Duration::from_secs(120), || ctx.checkpoint())
}

fn wait(
    gate: Gate,
    ctx: &Context,
    limit: Duration,
    check: impl Fn() -> Result<(), ActivityError>,
) -> Result<String, ActivityError> {
    let visits = gate.directory.join("visits");
    let mut visits = OpenOptions::new()
        .append(true)
        .create(true)
        .open(visits)
        .map_err(failed)?;
    ctx.log(LogLevel::Info, "Entered", json!({"pid": id()}))?;
    writeln!(visits, "{}", gate.name).map_err(failed)?;
    let started = Instant::now();
    while !gate.directory.join("release").exists() {
        check()?;
        if started.elapsed() > limit {
            return Err(ActivityError::new("abandoned", "Nobody released the gate."));
        }
        thread::sleep(Duration::from_millis(10));
    }
    ctx.log(LogLevel::Info, "Released", ())?;
    Ok(gate.name)
}

/// Leave a process behind that only SIGKILL ends early, and return its ID.
fn sleeper() -> Result<u32, ActivityError> {
    let child = Command::new("/bin/sh")
        .args(["-c", "trap '' TERM; exec /bin/sleep 120"])
        .spawn();
    Ok(child.map_err(failed)?.id())
}

fn probe(kind: String, ctx: &Context) -> Result<Value, ActivityError> {
    if kind == "vanish" {
        // Unlike the others, without writing to anything first.
        exit(0);
    }
    println!("never part of a transcript");
    ctx.log(LogLevel::Info, "Probing", json!({"kind": kind}))?;
    match kind.as_str() {
        "panic" => panic!("secret"),
        "exit" => exit(0),
        "abort" => abort(),
        "background" => Ok(json!(sleeper()?)),
        "hang" => {
            let child = sleeper()?;
            ctx.log(
                LogLevel::Info,
                "Hanging",
                json!({"pid": id(), "child": child}),
            )?;
            loop {
                thread::sleep(Duration::from_secs(60));
            }
        }
        "slow" => {
            ctx.log(LogLevel::Info, "Working", json!({"pid": id()}))?;
            loop {
                thread::sleep(Duration::from_secs(2));
                ctx.checkpoint()?;
            }
        }
        "surroundings" => {
            let directory = env::current_dir().map_err(failed)?;
            std::fs::write("relative", "scratch").map_err(failed)?;
            let variables: BTreeMap<_, _> = env::vars().collect();
            Ok(json!({"directory": directory, "variables": variables}))
        }
        _ => Err(ActivityError::new("refused", "As asked.")),
    }
}

fn repeat(count: usize, _: &Context) -> Result<String, ActivityError> {
    Ok("x".repeat(count))
}

/// Many programs can fail before they reach `run`. A test chooses how through
/// this one's name, which an activity inherits, unlike the environment.
fn prelude() {
    let name = env::args_os().next().unwrap_or_default();
    if name == "configured" {
        env::var("CONFIGURATION").expect("CONFIGURATION is required");
    }
    let broken = PathBuf::from(&name).with_extension("broken");
    assert!(!broken.exists(), "{} exists", broken.display());
    // Fail only in the role of a guard.
    let unguarded = PathBuf::from(name).with_extension("unguarded");
    if env::var("WHARFIE_NATIVE_MODE").is_ok_and(|role| role == "guard") {
        assert!(!unguarded.exists(), "{} exists", unguarded.display());
    }
}

fn main() -> ExitCode {
    prelude();
    let app = App::new()
        .cli(|args| println!("{args:?}"))
        .activity("echo", echo)
        .activity("hold", hold)
        .activity("patient", patient)
        .activity("probe", probe)
        .activity("repeat", repeat);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
