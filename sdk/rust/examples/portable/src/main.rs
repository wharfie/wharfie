//! The handler: one program that is the CLI, the mapper and every activity.
mod activities;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::process::ExitCode;
use std::thread;

use rustix::process::{Signal, getpid, kill_process};
use wharfie_app::{ActivityError, App};

/// An ordinary CLI. It owns its streams and its exit status.
fn cli(args: Vec<OsString>) -> io::Result<ExitCode> {
    let mut out = io::stdout().lock();
    let mut status = ExitCode::SUCCESS;
    match args.as_slice() {
        [flag] if flag == "--cwd" => {
            out.write_all(&fs::read("message")?)?;
            writeln!(out, ":{}", env::var("SDK_CLI_LABEL").unwrap_or_default())?;
        }
        [flag] if flag == "--terminate" => kill_process(getpid(), Signal::TERM)?,
        [flag, raw] if flag == "--raw" => out.write_all(raw.as_bytes())?,
        _ => {
            let args: Vec<_> = args.iter().map(|arg| arg.to_string_lossy()).collect();
            writeln!(out, "{}", serde_json::to_string(&args)?)?;
            io::copy(&mut io::stdin(), &mut out)?;
            eprintln!("cli");
            status = ExitCode::from(7);
        }
    }
    out.flush()?;
    Ok(status)
}

/// Turn the CLI's arguments into workflow input. The path is only data here:
/// the file might not exist, or might change before an activity reads it.
fn map(args: Vec<OsString>) -> Result<activities::Input, ActivityError> {
    let path = match args.as_slice() {
        [path] => path.to_str(),
        _ => None,
    };
    match path {
        Some(path) if path.starts_with('/') && path.len() <= 4096 => {
            Ok(activities::Input { path: path.into() })
        }
        _ => {
            let message = "Expected one absolute UTF-8 path of at most 4,096 bytes.";
            Err(ActivityError::new("invalid-arguments", message))
        }
    }
}

fn main() -> ExitCode {
    if env::var_os(activities::HELPER).is_some() {
        loop {
            thread::park();
        }
    }
    let app = App::new().cli(cli).mapper(map);
    activities::register(app).portable().run()
}
