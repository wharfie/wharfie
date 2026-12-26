//! Workflows for the tests and for `compare.py`. `fixed`, `elapsed` and
//! `approval` match `tests/typed-app`, which runs its activities in Node.
use std::collections::BTreeMap;
use std::env;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode, abort, exit};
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

/// Record this entry, then stay open until the test creates `release`.
fn hold(gate: Gate, ctx: &Context) -> Result<String, ActivityError> {
    let visits = gate.directory.join("visits");
    let mut visits = OpenOptions::new()
        .append(true)
        .create(true)
        .open(visits)
        .map_err(failed)?;
    ctx.log(LogLevel::Info, "Entered", ())?;
    writeln!(visits, "{}", gate.name).map_err(failed)?;
    let started = Instant::now();
    while !gate.directory.join("release").exists() {
        if started.elapsed() > Duration::from_secs(20) {
            return Err(ActivityError::new("abandoned", "Nobody released the gate."));
        }
        thread::sleep(Duration::from_millis(10));
    }
    ctx.log(LogLevel::Info, "Released", ())?;
    Ok(gate.name)
}

/// Leave a process behind and return its ID.
fn sleeper() -> Result<u32, ActivityError> {
    let child = Command::new("/bin/sleep").arg("120").spawn();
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
            ctx.log(LogLevel::Info, "Hanging", json!({"child": sleeper()?}))?;
            loop {
                thread::sleep(Duration::from_secs(60));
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
    let broken = PathBuf::from(name).with_extension("broken");
    assert!(!broken.exists(), "{} exists", broken.display());
}

fn main() -> ExitCode {
    prelude();
    let app = App::new()
        .cli(|args| println!("{args:?}"))
        .activity("echo", echo)
        .activity("hold", hold)
        .activity("probe", probe)
        .activity("repeat", repeat);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
