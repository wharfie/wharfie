mod store;
mod timing;
mod transport;
mod wire;

#[cfg(test)]
mod tests;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Write},
    path::Path,
    thread,
    time::{Duration, Instant},
};
use store::Job;

pub const HELP: &str = "\
wharfie-builder — locked count-words (v1) and registered Marginal (v2) checks
  host import NAME --profile PATH --identity ABSOLUTE_PATH
  host describe NAME
  host probe NAME
  ssh plan check --host NAME
  ssh check --host NAME --submission ID [--plan DIGEST]
  ssh inspect --submission ID
  ssh cancel --submission ID
  ssh list
Append --json for machine output (check streams JSON lines).
Only host probe and ssh check/inspect/cancel contact a host.
Check exits: 0 verified pass, 2 verified compiler error, 3 unresolved, 1 other failure.

Offline recorder (separate plans, jobs and profiles):
  plan check|build (--host NAME | --remote) [--for-dispatch] [--seed DIGEST]
  check|build (--host NAME | --remote) --submission ID [--plan DIGEST] [--for-dispatch] [--seed DIGEST]
  inspect|cancel --submission ID
Build requires --for-dispatch. Seed is for dispatch checks only.
  --version | --help";

fn emit(value: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()?;
    Ok(())
}

fn bounded(message: &str) -> String {
    message
        .chars()
        .filter(|c| !c.is_control())
        .take(480)
        .collect()
}

fn event(job: &Job, action: &str, event: &str, attempt: Option<&str>) -> Value {
    json!({
        "kind":"wharfie.builder.ssh", "schemaVersion":1, "action":action, "event":event,
        "submission":job.record.submission, "placement":job.plan.placement,
        "digest":job.record.digest, "planDigest":job.record.plan_digest, "attempt":attempt
    })
}

fn diagnostic(job: &Job, item: &Value, location: &str, json: bool) -> Result<()> {
    if json {
        let mut value = event(job, "check", "diagnostic", item["attempt"].as_str());
        value["diagnostic"] = item.clone();
        value["location"] = json!(location);
        emit(&value)?;
    } else {
        eprintln!(
            "{}:{}:{} [{}; {}] {}",
            item["path"].as_str().unwrap(),
            item["line"],
            item["column"],
            bounded(item["code"].as_str().unwrap_or("error")),
            location,
            bounded(item["message"].as_str().unwrap())
        );
    }
    Ok(())
}

fn check_exit(row: &Value) -> i32 {
    // Called only after wire::validate and durable attempt reconciliation.
    if row.get("check").is_some() {
        if row["outcome"] == "success" { 0 } else { 2 }
    } else if wire::terminal(row) {
        1
    } else {
        3
    }
}

struct Wait {
    action: &'static str,
    json: bool,
    uncertain: bool,
    attempt: Option<String>,
}

impl Wait {
    fn drive(
        &mut self,
        job: &Job,
        new: bool,
        mut request: impl FnMut(&Job, &str, Instant, &mut bool) -> Result<Value>,
    ) -> Result<Value> {
        let checking = self.action == "check";
        let mut op = if checking {
            if new { "submit" } else { "inspect" }
        } else {
            self.action
        };
        if op == "cancel" {
            job.fence()?;
        }
        self.attempt = job.attempt()?;
        if checking {
            if self.json {
                let mut value = event(job, self.action, "recorded", self.attempt.as_deref());
                value["retry"] = json!(!new);
                emit(&value)?;
            } else {
                let mut err = io::stderr().lock();
                writeln!(
                    err,
                    "submission {} digest {}",
                    job.record.submission, job.record.digest
                )?;
                err.flush()?;
            }
        }
        let budget = u64::from(job.plan.profile.max_seconds) + 120;
        let deadline = Instant::now() + Duration::from_secs(budget);
        let mut previous = Value::Null;
        let mut seen = Vec::new();
        loop {
            let start = Instant::now();
            let reply = request(job, op, deadline, &mut self.uncertain);
            timing::exchange(op, start);
            let mut row = reply?;
            // Reject a rewritten diagnostic stream before a terminal reply
            // can settle the ID and prune the source needed for recovery.
            let diagnostics = row["diagnostics"].as_array();
            if let Some(items) = diagnostics {
                ensure!(items.starts_with(&seen), "inconsistent diagnostic history");
            }
            let remember = Instant::now();
            job.remember(&row)?;
            timing::span("remember", remember);
            if let Some(attempt) = row["attempt"].as_str() {
                self.attempt = Some(attempt.to_owned());
            }
            if !checking || row["state"] == "unknown" {
                return Ok(row);
            }
            let fresh = diagnostics.filter(|items| items.len() > seen.len());
            if let Some(items) = fresh {
                let location = if env::current_dir().is_ok_and(|root| store::current(job, &root)) {
                    "current"
                } else {
                    "stale"
                };
                for (index, item) in items[seen.len()..].iter().enumerate() {
                    let delivery = Instant::now();
                    diagnostic(job, item, location, self.json)?;
                    if seen.is_empty() && index == 0 {
                        timing::span("diagnostic", delivery);
                    }
                }
                seen.clone_from(items);
            }
            if op == "inspect" && wire::terminal(&row) {
                return Ok(row);
            }
            if row["state"] != previous {
                if self.json {
                    let mut value = event(job, self.action, "status", self.attempt.as_deref());
                    value["state"] = row["state"].clone();
                    value["releases"] = row["releases"].clone();
                    emit(&value)?;
                } else {
                    eprintln!("attempt {}: {}", row["attempt"], row["state"]);
                }
                previous = row["state"].clone();
            }
            if row["state"] == "busy" {
                // The bare submission reply already proves refusal. No
                // diagnostic or receipt can ever appear for this attempt.
                row["diagnostics"] = json!([]);
                return Ok(row);
            }
            // With an older peer, retain a floor between fast empty polls.
            // Do not add half a second after a long poll or new diagnostic.
            if op == "inspect" && (job.plan.project.is_none()
                || (fresh.is_none() && start.elapsed() < Duration::from_millis(500))) {
                let pause = Instant::now();
                for _ in 0..10 {
                    transport::active(deadline)?;
                    thread::sleep(Duration::from_millis(50));
                }
                timing::span("poll_delay", pause);
            }
            op = "inspect";
        }
    }
}

fn operate(job: Job, action: &'static str, new: bool, json: bool) -> Result<i32> {
    transport::install_interrupt()?;
    let mut wait = Wait {
        action,
        json,
        // A published v2 recording needs reconciliation even if SSH
        // never starts. Only a validated terminal row settles that ID.
        uncertain: !new || job.plan.project.is_some(),
        attempt: None,
    };
    let result = wait.drive(&job, new, transport::request);
    let mut value = event(&job, action, "result", wait.attempt.as_deref());
    let code = match result {
        Ok(row) => {
            let code = if action == "check" {
                check_exit(&row)
            } else if row["state"] == "unknown" {
                3
            } else {
                0
            };
            value
                .as_object_mut()
                .unwrap()
                .extend(row.as_object().unwrap().clone());
            code
        }
        Err(error) => {
            let message = bounded(&error.to_string());
            eprintln!("{message}");
            value["error"] = json!(message);
            if wait.uncertain || transport::interrupted() {
                3
            } else {
                1
            }
        }
    };
    value["exitCode"] = json!(code);
    value["certified"] = json!(value.get("check").is_some());
    if code == 3 || value.get("error").is_some() {
        let next = if action == "cancel" {
            "cancel"
        } else {
            "inspect"
        };
        let recover = format!(
            "wharfie-builder ssh {next} --submission {}",
            job.record.submission
        );
        value["recovery"] = json!(recover);
        eprintln!("{recover}");
    }
    let delivery = Instant::now();
    emit(&value)?;
    timing::span("delivery", delivery);
    timing::job(&job, action, new, &value);
    Ok(code)
}

fn execute(args: &[String]) -> Result<i32> {
    let json = args.iter().any(|a| a == "--json");
    ensure!(
        args.iter().filter(|a| *a == "--json").count() <= 1,
        "duplicate --json"
    );
    let tokens: Vec<_> = args
        .iter()
        .map(String::as_str)
        .filter(|a| *a != "--json")
        .collect();
    let value = match tokens.as_slice() {
        ["host", "import", name, "--profile", path, "--identity", key]
        | ["host", "import", name, "--identity", key, "--profile", path] => {
            let state = store::state()?;
            let reg = store::import(&state, name, Path::new(path), Path::new(key))?;
            json!({
                "kind":"wharfie.builder.host", "schemaVersion":1, "action":"import",
                "name":name, "placement":reg.config.placement,
                "destination":reg.config.profile.destination, "sourceTransferred":false
            })
        }
        ["host", "describe", name] => {
            let reg = store::registration(&store::state()?, name)?;
            json!({
                "kind":"wharfie.builder.host", "schemaVersion":1, "action":"describe",
                "name":name, "host":reg.config, "registrationDigest":reg.digest()?,
                "sourceTransferred":false
            })
        }
        ["host", "probe", name] => {
            let state = store::state()?;
            let reg = store::registration(&state, name)?;
            let cap = transport::probe(&state, &reg)?;
            json!({
                "kind":"wharfie.builder.host", "schemaVersion":1, "action":"probe",
                "name":name, "placement":reg.config.placement, "state":"compatible",
                "destination":reg.config.profile.destination, "capabilities":cap,
                "sourceTransferred":false
            })
        }
        ["ssh", "list"] => store::outstanding(&store::state()?)?,
        ["ssh", "plan", "check", "--host", name] => {
            let state = store::state()?;
            let plan = store::preview(&state, &env::current_dir()?, name)?;
            emit(&plan)?;
            timing::plan(&state, &plan);
            return Ok(0);
        }
        ["ssh", "check", flags @ ..] => {
            let (mut name, mut id, mut plan) = (None, None, None);
            for pair in flags.chunks(2) {
                match pair {
                    ["--host", v] if name.is_none() => name = Some(*v),
                    ["--submission", v] if id.is_none() => id = Some(*v),
                    ["--plan", v] if plan.is_none() => plan = Some(*v),
                    _ => bail!("invalid SSH check arguments"),
                }
            }
            let (job, new) = store::prepare(
                &store::state()?,
                &env::current_dir()?,
                name.context("missing --host")?,
                id.context("missing --submission")?,
                plan,
            )?;
            return operate(job, "check", new, json);
        }
        ["ssh", "inspect", "--submission", id] => {
            return operate(Job::load(&store::state()?, id)?, "inspect", false, json);
        }
        ["ssh", "cancel", "--submission", id] => {
            return operate(Job::load(&store::state()?, id)?, "cancel", false, json);
        }
        _ => bail!("invalid builder arguments; see --help"),
    };
    emit(&value)?;
    Ok(0)
}

pub fn run(args: &[String]) -> i32 {
    timing::begin();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{HELP}");
        return 0;
    }
    match execute(args) {
        Ok(code) => code,
        Err(error) => {
            let message = bounded(&error.to_string());
            eprintln!("{message}");
            if args.iter().any(|a| a == "--json") {
                let _ = emit(&json!({
                    "kind":"wharfie.builder.error", "schemaVersion":1,
                    "event":"result", "exitCode":1, "error":message
                }));
            }
            1
        }
    }
}
