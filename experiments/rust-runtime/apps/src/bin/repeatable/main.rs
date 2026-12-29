//! A writer that may be repeated, one that may not, and a check that runs only
//! after a write. Each visit is recorded, and says how it is going to end.
use std::{
    env,
    error::Error,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    process::{self, ExitCode},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use serde_json::{Value, json};
use wharfie_app::{ActivityError, App, Context};
use wharfie_resident::{Job, Jobs};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    name: String,
    /// What becomes of each visit by a writer. Any later one succeeds.
    #[serde(default)]
    fates: Vec<Fate>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Fate {
    Exit,
    Fail,
    Hang,
}

fn failed(error: io::Error) -> ActivityError {
    ActivityError::new("io", error.kind().to_string())
}

/// An activity starts in a private directory below the data root.
fn root() -> io::Result<PathBuf> {
    let scratch = env::current_dir()?;
    let root = scratch.ancestors().nth(3).ok_or(io::ErrorKind::NotFound)?;
    Ok(root.to_owned())
}

/// Record a visit and return how many there were before it.
fn visit(root: &Path, kind: &str, name: &str) -> io::Result<usize> {
    let visits = root.join("visits");
    let known = fs::read_to_string(&visits).unwrap_or_default();
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.map_err(io::Error::other)?.as_millis();
    let mut visits = OpenOptions::new().append(true).create(true).open(visits)?;
    let record = format!("{kind} {name} {} {now}\n", process::id());
    visits.write_all(record.as_bytes())?;
    let mine = format!("{kind} {name} ");
    Ok(known.lines().filter(|line| line.starts_with(&mine)).count())
}

fn write(kind: &str, page: &Page) -> Result<String, ActivityError> {
    if !page.name.bytes().all(|byte| byte.is_ascii_alphanumeric()) || page.name.is_empty() {
        return Err(ActivityError::new("name", "Use a simple page name."));
    }
    let root = root().map_err(failed)?;
    // The system releases this however the process ends.
    let catalog = File::create(root.join("catalog.lock")).map_err(failed)?;
    if catalog.try_lock().is_err() {
        return Err(ActivityError::new("overlap", "Another writer is active."));
    }
    let earlier = visit(&root, kind, &page.name).map_err(failed)?;
    let file = root.join(format!("{}.page", page.name));
    fs::write(&file, "incomplete").map_err(failed)?;
    match page.fates.get(earlier) {
        Some(Fate::Exit) => process::exit(1),
        Some(Fate::Fail) => return Err(ActivityError::new("offline", "As asked.")),
        Some(Fate::Hang) => loop {
            thread::sleep(Duration::from_secs(60));
        },
        None => {}
    }
    fs::write(&file, format!("page {}", page.name)).map_err(failed)?;
    Ok(page.name.clone())
}

fn verify(name: String, _: &Context) -> Result<Value, ActivityError> {
    let root = root().map_err(failed)?;
    visit(&root, "verify", &name).map_err(failed)?;
    let written = fs::read_to_string(root.join(format!("{name}.page"))).map_err(failed)?;
    Ok(json!({"name": name, "intact": written == format!("page {name}")}))
}

/// Submit a job: KEY ACTIVITY INPUT ATTEMPTS BACKOFF
fn submit(args: Vec<std::ffi::OsString>) -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = args.iter().filter_map(|arg| arg.to_str()).collect();
    let [key, activity, input, attempts, backoff] = args[..] else {
        return Err("expected KEY ACTIVITY INPUT ATTEMPTS BACKOFF".into());
    };
    let job = Job::new(activity, serde_json::from_str(input)?);
    let job = job.retry(attempts.parse()?, backoff.parse()?);
    let status = Jobs::open()?.put(key, job)?;
    println!("{}", serde_json::to_string(&status)?);
    Ok(())
}

fn main() -> ExitCode {
    let app = App::new()
        .cli(submit)
        .activity("replace", |page: Page, _: &Context| write("replace", &page))
        .activity("append", |page: Page, _: &Context| write("append", &page))
        .activity("verify", verify);
    wharfie_resident::run(app, include_str!("wharfie.app.json"))
}
