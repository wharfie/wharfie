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
use wharfie_resident::{Job, Jobs};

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

/// Add the key that this invocation would use in another system.
fn identify(mut keys: Vec<String>, ctx: &Context) -> Result<Vec<String>, ActivityError> {
    let id = ctx.invocation();
    let key = json!([
        "typed-workflows",
        id.revision_id,
        id.run_id,
        id.invocation_id
    ]);
    keys.push(key.to_string());
    Ok(keys)
}

/// The longest text that `fits`.
fn longest(fits: impl Fn(&str) -> bool) -> String {
    let text = "x".repeat(1 << 20);
    let (mut most, mut too_many) = (0, text.len());
    while most + 1 < too_many {
        let middle = most.midpoint(too_many);
        if fits(&text[..middle]) {
            most = middle;
        } else {
            too_many = middle;
        }
    }
    text[..most].into()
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
        "largest" => Ok(json!(longest(|text| ctx.result_fits(text)))),
        "too-large" => Ok(json!(longest(|text| ctx.result_fits(text)) + "x")),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveEntry {
    key: String,
    value: Value,
    effect_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavePlan {
    entries: Vec<SaveEntry>,
    visits_path: Option<PathBuf>,
    gate_directory: Option<PathBuf>,
    #[serde(default)]
    gate_before_index: Option<usize>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SaveInput {
    Entries(Vec<SaveEntry>),
    Plan(SavePlan),
}

fn save(input: SaveInput, ctx: &Context) -> Result<Vec<bool>, ActivityError> {
    let (entries, visits_path, gate_directory, gate_before_index) = match input {
        SaveInput::Entries(entries) => (entries, None, None, None),
        SaveInput::Plan(plan) => (
            plan.entries,
            plan.visits_path,
            plan.gate_directory,
            plan.gate_before_index,
        ),
    };
    if let Some(path) = visits_path {
        let mut visits = OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .map_err(failed)?;
        writeln!(visits, "save").map_err(failed)?;
        visits.sync_all().map_err(failed)?;
    }
    let mut results = Vec::with_capacity(entries.len());
    for (index, entry) in entries.into_iter().enumerate() {
        if gate_before_index == Some(index)
            && let Some(dir) = &gate_directory
        {
            std::fs::write(dir.join("before-put"), "").map_err(failed)?;
            let started = Instant::now();
            while !dir.join("release").exists() {
                if started.elapsed() > Duration::from_secs(20) {
                    return Err(ActivityError::new("abandoned", "Nobody released the gate."));
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
        ctx.log(LogLevel::Info, "Storing value", json!({"index": index}))?;
        let effect_id = entry.effect_id.unwrap_or_else(|| format!("put-{index}"));
        let outcome =
            ctx.effects()
                .application_state_put_if_absent(&effect_id, &entry.key, entry.value)?;
        results.push(outcome.inserted);
    }
    if gate_before_index.is_none()
        && let Some(dir) = gate_directory
    {
        std::fs::write(dir.join("after-effects"), "").map_err(failed)?;
        let started = Instant::now();
        while !dir.join("release").exists() {
            if started.elapsed() > Duration::from_secs(20) {
                return Err(ActivityError::new("abandoned", "Nobody released the gate."));
            }
            thread::sleep(Duration::from_millis(10));
        }
        ctx.log(LogLevel::Info, "Finished", ())?;
    }
    Ok(results)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nested {
    depth: usize,
    kind: String,
}

fn nested(input: Nested, ctx: &Context) -> Result<Value, ActivityError> {
    let mut value = json!(true);
    for _ in 0..input.depth {
        value = json!([value]);
    }
    match input.kind.as_str() {
        "log" => {
            ctx.log(LogLevel::Info, "Nested", json!({"value": value}))?;
            Ok(json!(true))
        }
        "put" => {
            let outcome = ctx
                .effects()
                .application_state_put_if_absent("nested", "nested", value)?;
            Ok(json!(outcome.inserted))
        }
        _ => Ok(value),
    }
}

fn unopted_save(_: Value, ctx: &Context) -> Result<bool, ActivityError> {
    Ok(ctx
        .effects()
        .application_state_put_if_absent("put-0", "k", "v")?
        .inserted)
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
    let unguarded = PathBuf::from(&name).with_extension("unguarded");
    let role = env::var("WHARFIE_NATIVE_MODE").unwrap_or_default();
    if role == "guard" {
        assert!(!unguarded.exists(), "{} exists", unguarded.display());
    }
    // An activity can also be slow to read its input.
    let stalled = PathBuf::from(name).with_extension("stalled");
    while role.starts_with("activity") && stalled.exists() {
        thread::sleep(Duration::from_millis(20));
    }
}

fn main() -> ExitCode {
    prelude();
    let app = App::new()
        .cli(|args| -> Result<(), Box<dyn std::error::Error>> {
            if let [command, input] = args.as_slice()
                && command == "timed-save"
            {
                let input = serde_json::from_str(input.to_str().ok_or("invalid input")?)?;
                let job = Job::new("save", input).timeout(5_000);
                let status = Jobs::open()?.put("timed-save", job)?;
                println!("{}", serde_json::to_string(&status)?);
            } else {
                println!("{args:?}");
            }
            Ok(())
        })
        .activity("echo", echo)
        .activity("hold", hold)
        .activity("identify", identify)
        .activity("patient", patient)
        .activity("probe", probe)
        .activity("repeat", repeat)
        .activity("unopted-save", unopted_save)
        .activity_with_effects("save", save)
        .activity_with_effects("nested", nested);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
