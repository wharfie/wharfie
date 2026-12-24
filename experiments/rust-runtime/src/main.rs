mod ledger;
#[cfg(feature = "bundled-node")]
mod node_image;
mod scheduler;
#[cfg(all(test, wharfie_app = "steady-file-demo"))]
mod tests;
mod worker;

use anyhow::{Context, Result, bail, ensure};
use ledger::{Event, Ledger, Phase, Resolution, Run, Session, Step};
use serde_json::{Value, json};
use std::{
    env,
    path::PathBuf,
    process::ExitCode,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const USAGE: &str = "\
<app> [ARG...]
<app> wharfie run --name NAME -- [ARG...]
<app> wharfie run --name NAME --workflow ID --input JSON
<app> wharfie run --name NAME --activity ID --input JSON
<app> wharfie submit --name NAME --activity ID --input JSON
<app> wharfie start --name NAME (-- [ARG...] | --workflow ID --input JSON)
<app> wharfie worker [--concurrency N] [--takeover EPOCH]
<app> wharfie worker-status
<app> wharfie worker-stop --epoch EPOCH
<app> wharfie signal --name NAME --signal ID --delivery-id ID --payload JSON
<app> wharfie inspect --name NAME
<app> wharfie output --name NAME
<app> wharfie resume --name NAME --takeover EPOCH
<app> wharfie reconcile --name NAME --reconciliation-id ID --evidence-file PATH --confirm-runner-stopped
<app> wharfie reconcile-effect --name NAME --effect-id ID --reconciliation-id ID --confirm-runner-stopped

Set WHARFIE_DATA_ROOT to a private directory for durable commands.";

fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn drive(db: &mut Ledger, session: &mut Session, runner: &worker::Runner) -> Result<()> {
    // Only a recovery can enter the driver with an already-started attempt.
    // Even if the old process is dead, its external outcome is unknown.
    if matches!(session.run.phase, Phase::Started) {
        db.abandon(session, now_ms()?)?;
    }
    loop {
        match session.run.phase {
            Phase::Ready => {
                worker::ready().context("activity not started; repair, then resume")?;
                let frame = db.begin_attempt(session, now_ms()?)?;
                let result = if session.run.manual() {
                    runner.manual(&frame, |delivery| db.effect(session, delivery))
                } else {
                    runner.attempt(&frame)
                };
                let terminal = match result {
                    Ok(terminal) => terminal,
                    Err(error) => {
                        db.abandon(session, now_ms()?)?;
                        return Err(error.context("no trusted terminal; run blocked as UNCERTAIN"));
                    }
                };
                db.commit(session, terminal, now_ms()?)?;
            }
            Phase::Waiting { due_ms } => {
                // No Node process, SQLite transaction or mutable clock offset
                // is needed while waiting. Recheck wall time after each sleep.
                let now = now_ms()?;
                if now < due_ms {
                    thread::sleep(Duration::from_millis((due_ms - now).min(1000)));
                } else {
                    db.commit(session, Event::Fired, now)?;
                }
            }
            Phase::SignalWaiting => {
                thread::sleep(Duration::from_millis(200));
                db.refresh(session)?;
            }
            Phase::Completed | Phase::Failed { .. } | Phase::Uncertain => return Ok(()),
            Phase::Started => unreachable!("dispatch must settle or leave the driver"),
        }
    }
}

fn report(run: &Run, show_output: bool) -> Result<ExitCode> {
    let mut summary = run.summary();
    if show_output {
        match &run.phase {
            Phase::Completed => summary["output"] = run.output()?.clone(),
            Phase::Failed { error } => summary["error"] = error.clone(),
            _ => {}
        }
    }
    println!("{summary}");
    Ok(if !show_output || matches!(run.phase, Phase::Completed) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

fn main() -> Result<ExitCode> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("wharfie") {
        return worker::cli(&args);
    }
    let root = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context(USAGE)?);
    ensure!(!root.as_os_str().is_empty(), "{USAGE}");
    match &args[1..] {
        [cmd, options @ ..] if cmd == "worker" => {
            scheduler::serve(&root, options)?;
            return Ok(ExitCode::SUCCESS);
        }
        [cmd] if cmd == "worker-status" => {
            println!("{}", Ledger::read_only(&root)?.worker_status()?);
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, flag, epoch] if cmd == "worker-stop" && flag == "--epoch" => {
            let epoch = epoch.parse().context("expected worker epoch")?;
            Ledger::open(&root, false)?.request_stop(epoch)?;
            println!("{}", json!({"status":"DRAINING", "epoch":epoch}));
            return Ok(ExitCode::SUCCESS);
        }
        _ => {}
    }
    let [command, flag, name, rest @ ..] = &args[1..] else {
        bail!("{USAGE}");
    };
    ensure!(
        flag == "--name" && (1..=512).contains(&name.len()),
        "{USAGE}"
    );
    let mut db;
    let runner;
    let mut session = match (command.as_str(), rest) {
        ("inspect", []) => return report(&Ledger::inspect(&root, name)?, false),
        ("output", []) => return report(&Ledger::inspect(&root, name)?, true),
        ("signal", [flag, id, delivery_flag, delivery, payload_flag, payload])
            if flag == "--signal"
                && delivery_flag == "--delivery-id"
                && payload_flag == "--payload" =>
        {
            let receipt = Ledger::open(&root, false)?.signal(
                name,
                id,
                delivery,
                serde_json::from_str(payload).context("invalid --payload JSON")?,
            )?;
            println!("{receipt}");
            return Ok(if receipt["outcome"] == "accepted" {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            });
        }
        ("reconcile" | "reconcile-effect", [flag, first, other, second, confirm])
            if confirm == "--confirm-runner-stopped" =>
        {
            let (id, resolution) = match (command.as_str(), flag.as_str(), other.as_str()) {
                ("reconcile", "--reconciliation-id", "--evidence-file") => (
                    first,
                    Resolution::Evidence(worker::verify_evidence(second.as_ref())?),
                ),
                ("reconcile-effect", "--effect-id", "--reconciliation-id") => {
                    (second, Resolution::Effect(first.clone()))
                }
                _ => bail!("{USAGE}"),
            };
            let receipt = Ledger::open(&root, false)?.reconcile(name, id, resolution)?;
            println!("{receipt}");
            return Ok(ExitCode::SUCCESS);
        }
        ("run" | "start" | "submit", options) => {
            let request = match options {
                [separator, argv @ ..] if command != "submit" && separator == "--" => {
                    worker::prepare(name, argv)?
                }
                [kind, id, input_flag, input] if input_flag == "--input" => {
                    let mut input = serde_json::from_str(input).context("invalid --input JSON")?;
                    // Reject unsafe integers before JSON.parse can round them.
                    ledger::normalize_payload(&mut input)?;
                    match kind.as_str() {
                        "--workflow" if command != "submit" => {
                            worker::prepare_workflow(name, id, input)?
                        }
                        "--activity" if command != "start" => {
                            worker::prepare_activity(name, id, input)?
                        }
                        _ => bail!("{USAGE}"),
                    }
                }
                _ => bail!("{USAGE}"),
            };
            if command != "run" {
                return report(&Ledger::open(&root, true)?.enqueue(name, request)?, false);
            }
            runner = worker::Runner::from_env()?;
            db = Ledger::open(&root, true)?;
            db.start(name, request)?
        }
        ("resume", [confirm, epoch]) if confirm == "--takeover" => {
            runner = worker::Runner::from_env()?;
            db = Ledger::open(&root, false)?;
            db.takeover(name, epoch.parse().context("expected an inspected epoch")?)?
        }
        _ => bail!("{USAGE}"),
    };
    drive(&mut db, &mut session, &runner)?;
    report(&session.run, true)
}

impl Run {
    fn start_frame(&self) -> Result<Value> {
        let request = &self.request;
        let Some(Step::Activity {
            activity,
            invocation_id,
            attempt_id,
            input,
            ..
        }) = self.step()
        else {
            bail!("expected an activity")
        };
        ensure!(
            matches!(self.phase, Phase::Started | Phase::Uncertain),
            "attempt has not started"
        );
        let fence = self
            .attempt_fence
            .as_ref()
            .context("missing original attempt fence")?;
        Ok(json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "start",
            "runId": request.run_id,
            "revisionId": request.revision_id,
            "activityId": activity,
            "invocationId": invocation_id,
            "attemptId": attempt_id,
            "fencingToken": fence,
            "caller": {"metadata": {}},
            "input": self.resolve(input)?,
        }))
    }
}
