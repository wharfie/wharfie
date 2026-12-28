//! An application with a data root and operator defaults of its own.
use serde_json::{Value, json};
use std::{env, error::Error, path::PathBuf, process::ExitCode};
use wharfie_app::{ActivityError, App, Context};
use wharfie_resident::{Job, Jobs, Resident};

const ROLE: &str = "WHARFIE_NATIVE_MODE";

/// The home directory is the operator's, so nothing may ask an activity for it.
fn data_root() -> Result<PathBuf, &'static str> {
    assert!(env::var_os(ROLE).is_none(), "asked for a root in a child");
    let home = env::var_os("DEFAULTS_HOME").ok_or("DEFAULTS_HOME is not set")?;
    Ok(PathBuf::from(home).join("data"))
}

/// Mapped runs print only their result. Everything else stays as it was typed.
fn operator_args(mut args: Vec<String>) -> Vec<String> {
    assert!(
        env::var_os(ROLE).is_none(),
        "changed the arguments of a child"
    );
    if matches!(&args[..], [run, name, _, end, ..]
        if run == "run" && name == "--name" && end == "--")
    {
        args.insert(3, "--result-only".into());
    }
    args
}

fn strings(args: Vec<std::ffi::OsString>) -> Result<Vec<String>, ActivityError> {
    let args = args.into_iter().map(|arg| arg.into_string());
    args.collect::<Result<_, _>>()
        .map_err(|_| ActivityError::new("invalid-arguments", "Expected UTF-8."))
}

fn cli(args: Vec<std::ffi::OsString>) -> Result<(), Box<dyn Error>> {
    let args = strings(args).map_err(|_| "expected UTF-8")?;
    if let [command, key] = &args[..]
        && command == "job"
    {
        let job = Jobs::open()?.put(key, Job::new("echo", Value::Null))?;
        println!("{}", serde_json::to_string(&job)?);
    } else {
        println!("{}", json!(args));
    }
    Ok(())
}

fn echo(input: Value, _: &Context) -> Result<Value, ActivityError> {
    if input["args"][0] == "refuse" {
        return Err(ActivityError::new("refused", "As asked."));
    }
    Ok(input)
}

fn plan(key: String, ctx: &Context) -> Result<String, ActivityError> {
    // There is no default to fall back on here.
    assert!(Jobs::open().is_err());
    Jobs::for_activity(ctx)
        .and_then(|jobs| jobs.put(&key, Job::new("echo", Value::Null)))
        .map(|job| job.id)
        .map_err(|error| ActivityError::new("plan", format!("{error:#}")))
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(cli)
        .mapper(|args| {
            let args = strings(args)?;
            let root = env::var("WHARFIE_DATA_ROOT").ok();
            Ok::<_, ActivityError>(json!({"args": args, "root": root}))
        })
        .activity("echo", echo)
        .activity("plan", plan);
    Resident::new(app, include_str!("wharfie.app.json"))
        .default_data_root(data_root)
        .operator_args(operator_args)
        .run()
}
