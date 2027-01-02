//! Every activity, and the journals that show when this code ran.
use std::env;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{self, Child, Command, Stdio};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use wharfie_app::{ActivityError, App, Context, LogLevel, portable};

/// Set only for the process that [`write`] starts.
pub const HELPER: &str = "PORTABLE_EXAMPLE_HELPER";

pub fn register(app: App) -> App {
    app.activity("burst", entered(burst))
        .activity("canonical", entered(canonical))
        .activity("capture", entered(capture))
        .activity("echo", entered(echo))
        .activity("fail", entered(fail))
        .activity("note", entered(note))
        .activity("pause", entered(pause))
        .activity("verify", entered(verify))
        .activity("write", entered(write))
}

/// Everything that can go wrong here. `?` turns any of it into the structured
/// error that the host receives.
enum Error {
    BadInput { at: u8 },
    Io(io::Error),
    Wharfie(ActivityError),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<ActivityError> for Error {
    fn from(error: ActivityError) -> Self {
        Self::Wharfie(error)
    }
}

impl From<Error> for ActivityError {
    fn from(error: Error) -> Self {
        match error {
            Error::BadInput { at } => {
                let mut error = Self::new("bad-input", "bad input");
                error.name = "InputError".into();
                error.details.insert("at".into(), at.into());
                error
            }
            // The kind doesn't include the path, which may be private.
            Error::Io(error) => Self::new("io", error.kind().to_string()),
            Error::Wharfie(error) => error,
        }
    }
}

/// A file in the directory that the host chose, or a visible one in the
/// working directory if this runs in a role that has no such setting.
fn witness(file: &str) -> PathBuf {
    let directory = env::var_os("WHARFIE_SETTING_WITNESS").unwrap_or_default();
    PathBuf::from(directory).join(file)
}

/// Append one line with one write, and sync it before going on.
fn mark(journal: &str, row: &Value) -> io::Result<()> {
    let mut journal = File::options()
        .append(true)
        .create(true)
        .open(witness(journal))?;
    journal.write_all(format!("{row}\n").as_bytes())?;
    journal.sync_all()
}

/// Rust modules have no initializers, so this is a native constructor. The
/// loader calls it before `main` in every role, and it has to check which.
#[used]
#[unsafe(link_section = ".init_array")]
static INITIALIZER: extern "C" fn() = {
    extern "C" fn initialize() {
        if env::var_os("WHARFIE_NATIVE_MODE").is_some_and(|mode| mode == "activity") {
            mark("init", &json!({"pid": process::id()})).expect("a writable journal");
        }
    }
    initialize
};

/// Record the entry before the handler does any work.
fn entered<I, O>(
    handler: fn(I, &Context) -> Result<O, Error>,
) -> impl FnOnce(I, &Context) -> Result<O, Error> {
    move |input, ctx| {
        let id = ctx.invocation();
        let row = json!({"activityId": id.activity_id, "attemptId": id.attempt_id});
        mark("entries", &row)?;
        handler(input, ctx)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub path: String,
}

#[derive(Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Fingerprint {
    path: String,
    bytes: usize,
    sha256: String,
}

#[derive(Serialize)]
struct Comparison {
    stable: bool,
    original: Fingerprint,
    current: Fingerprint,
}

fn capture(input: Input, _: &Context) -> Result<Fingerprint, Error> {
    let data = fs::read(&input.path)?;
    Ok(Fingerprint {
        path: input.path,
        bytes: data.len(),
        sha256: format!("{:x}", Sha256::digest(&data)),
    })
}

fn verify(original: Fingerprint, ctx: &Context) -> Result<Comparison, Error> {
    let path = original.path.clone();
    let current = capture(Input { path }, ctx)?;
    Ok(Comparison {
        stable: original == current,
        original,
        current,
    })
}

fn echo(value: Value, _: &Context) -> Result<Value, Error> {
    Ok(value)
}

fn canonical(value: Value, _: &Context) -> Result<String, Error> {
    Ok(portable::canonical(&value))
}

fn note(signal: Map<String, Value>, ctx: &Context) -> Result<Map<String, Value>, Error> {
    ctx.log(LogLevel::Info, "approved", &signal)?;
    Ok(signal)
}

fn fail((): (), _: &Context) -> Result<(), Error> {
    Err(Error::BadInput { at: 2 })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Burst {
    logs: Vec<usize>,
    tail: usize,
}

fn burst(input: Burst, ctx: &Context) -> Result<String, Error> {
    for length in input.logs {
        ctx.log(LogLevel::Info, &"x".repeat(length), ())?;
    }
    Ok("x".repeat(input.tail))
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Pause {
    /// Wait for a cancellation, then clean up.
    Stop,
    /// The same, after a log that is too large for the pipe.
    Pressure,
    /// The same, but clean up after the deadline.
    Across,
    /// Wait for the deadline.
    Expire,
    /// Ignore the deadline, and return too late.
    Return,
}

fn sleep_past_deadline(ctx: &Context) {
    let deadline = ctx.invocation().deadline_unix_ms.unwrap_or_default();
    let end = UNIX_EPOCH + Duration::from_millis(deadline + 25);
    // The clock can be set back during a sleep.
    while let Ok(left) = end.duration_since(SystemTime::now()) {
        thread::sleep(left);
    }
}

fn pause(mode: Pause, ctx: &Context) -> Result<&'static str, Error> {
    match mode {
        Pause::Return => {
            sleep_past_deadline(ctx);
            return Ok("finished");
        }
        Pause::Expire => {}
        Pause::Pressure => ctx.log(LogLevel::Info, &format!("ready{}", "x".repeat(65536)), ())?,
        Pause::Stop | Pause::Across => ctx.log(LogLevel::Info, "ready", ())?,
    }
    while ctx.interruption().is_none() {
        thread::sleep(Duration::from_millis(1));
    }
    if mode == Pause::Across {
        sleep_past_deadline(ctx);
    }
    // Only a cancellation leaves time for this. Otherwise it's an error, and
    // the SDK reports the interruption whatever this returns.
    ctx.log(LogLevel::Info, "cleanup", ())?;
    Ok("cleaned up")
}

fn held(gate: &str) -> bool {
    witness(gate).exists()
}

fn hold(gate: &str) {
    while held(gate) {
        thread::sleep(Duration::from_millis(1));
    }
}

/// Start this program again in the same process group, where it only waits.
fn start_helper() -> io::Result<Child> {
    let helper = Command::new(env::current_exe()?)
        .env_clear()
        .env(HELPER, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    mark("helper", &json!({"pid": helper.id()}))?;
    Ok(helper)
}

/// Write outside Wharfie's control. Interrupted after `before`, nobody can
/// tell from the logs whether the write happened.
fn write(value: String, ctx: &Context) -> Result<&'static str, Error> {
    ctx.log(LogLevel::Info, "before", ())?;
    hold("hold-before");
    let row = json!({"attemptId": ctx.invocation().attempt_id, "value": value});
    mark("destination", &row)?;
    let helper = held("hold-after").then(start_helper).transpose()?;
    ctx.log(LogLevel::Info, "after", ())?;
    hold("hold-after");
    if let Some(mut helper) = helper {
        helper.kill()?;
        helper.wait()?;
    }
    Ok("posted")
}
