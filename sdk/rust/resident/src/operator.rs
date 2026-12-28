use crate::{
    host::{Host, Runner, Start},
    ledger::{self, Event, Ledger, Phase, Resolution, Run, Session, Step},
    now_ms, scheduler, warning,
};
use anyhow::{Context, Error, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};

pub(crate) const USAGE: &str = "\
<app> [ARG...]
<app> wharfie run --name NAME [--result-only] -- [ARG...]
<app> wharfie run --name NAME [--result-only] --workflow ID --input JSON
<app> wharfie run --name NAME [--result-only] --activity ID --input JSON
<app> wharfie submit --name NAME --activity ID --input JSON
<app> wharfie start --name NAME (-- [ARG...] | --workflow ID --input JSON)
<app> wharfie worker [--concurrency N] [--takeover EPOCH]
<app> wharfie worker --takeover EPOCH --recovery-only
<app> wharfie service unit
<app> wharfie service launch-agent
<app> wharfie service install [--adopt OLD_EXECUTABLE] [--reset-schedule ID...]
<app> wharfie service uninstall [--adopt OLD_EXECUTABLE]
<app> wharfie service run [--revision REVISION] [--concurrency N]
<app> wharfie worker-status
<app> wharfie worker-stop --epoch EPOCH
<app> wharfie jobs [--after ID]
<app> wharfie remove-job --id ID
<app> wharfie trigger-status
<app> wharfie reset-schedule --schedule ID
<app> wharfie signal --name NAME --signal ID --delivery-id ID --payload JSON
<app> wharfie cancel --name NAME --request-id ID
<app> wharfie inspect --name NAME
<app> wharfie logs --name NAME --confirm-sensitive-output [--attempt-id ID] [--limit N] [--cursor TOKEN] [--json]
<app> wharfie output --name NAME
<app> wharfie status [--json]
<app> wharfie list [--limit N] [--cursor TOKEN] [--status STATUS] [--revision REV] [--json]
<app> wharfie prune --older-than 30d [--dry-run] [--json]
<app> wharfie doctor [--require-worker] [--json]
<app> wharfie doctor --environment-only [--json]
<app> wharfie admission status [--json]
<app> wharfie admission pause --if-version VERSION [--json]
<app> wharfie admission resume --if-version VERSION [--json]
<app> wharfie admission handoff --from-revision REV --if-version VERSION [--reset-schedule ID...] [--json]
<app> wharfie backup --file PATH --confirm-stopped --confirm-sensitive-output [--json]
<app> wharfie restore --file PATH --manifest-sha256 SHA256 --confirm-source-fenced [--json]
<app> wharfie resume --name NAME --takeover EPOCH [--recovery-only]
<app> wharfie reconcile --name NAME --reconciliation-id ID --evidence-file PATH --confirm-runner-stopped
<app> wharfie reconcile-effect --name NAME --effect-id ID --reconciliation-id ID --confirm-runner-stopped
<app> wharfie retire-unknown --name NAME --decision-file PATH --confirm-runner-stopped --confirm-helpers-stopped --confirm-no-transcript

With --result-only, run writes one JSON value to stdout on completion and nothing on failure.
Set WHARFIE_DATA_ROOT to a private directory for durable commands.";

/// Own one foreground run until it stops.
pub fn drive(db: &mut Ledger, session: &mut Session, runner: &dyn Runner) -> Result<()> {
    // Only a recovery can enter the driver with an already-started attempt.
    // Even if the old process is dead, its external outcome is unknown.
    if matches!(session.run.phase, Phase::Started) {
        db.abandon(session, now_ms()?)?;
    }
    loop {
        match session.run.phase {
            Phase::Ready => {
                let launch = runner
                    .launch()
                    .context("activity not started; repair, then resume")?;
                let frame = match db.begin_attempt(session, now_ms()?) {
                    Ok(frame) => frame,
                    Err(error) => {
                        or_cancelled(db, session, error)?;
                        continue;
                    }
                };
                let result = launch.attempt(&frame, &mut |delivery| db.effect(session, delivery));
                let terminal = match result {
                    Ok(terminal) => terminal,
                    Err(error) => {
                        db.abandon(session, now_ms()?)?;
                        return Err(error.context("no trusted terminal; run blocked as UNCERTAIN"));
                    }
                };
                db.commit(session, terminal, now_ms()?)?;
                if let Some(fence) = &session.run.attempt_fence {
                    runner.committed(fence);
                }
            }
            Phase::Waiting { due_ms } => {
                // No child process, SQLite transaction or mutable clock offset
                // is needed while waiting. Recheck wall time after each sleep.
                let now = now_ms()?;
                if now < due_ms {
                    thread::sleep(Duration::from_millis((due_ms - now).min(1000)));
                    db.refresh(session)?;
                } else if let Err(error) = db.commit(session, Event::Fired, now) {
                    or_cancelled(db, session, error)?;
                }
            }
            Phase::SignalWaiting => {
                thread::sleep(Duration::from_millis(200));
                db.refresh(session)?;
            }
            Phase::Completed
            | Phase::Failed { .. }
            | Phase::Cancelled
            | Phase::Uncertain
            | Phase::Retired { .. } => {
                return Ok(());
            }
            Phase::Started => unreachable!("dispatch must settle or leave the driver"),
        }
    }
}

/// Another process may cancel this run at any time. That is the only way to
/// lose the store and still know how the run ended.
fn or_cancelled(db: &mut Ledger, session: &mut Session, error: Error) -> Result<()> {
    if db.refresh(session).is_ok() && matches!(session.run.phase, Phase::Cancelled) {
        return Ok(());
    }
    Err(error)
}

/// The operator confirms that an uncertain attempt is over, but may be wrong.
/// It can't start again. Of any other run, only a repeated decision is of
/// interest, and the next step may be running by now.
fn ensure_stopped(host: &dyn Host, root: &Path, name: &str) -> Result<()> {
    let run = Ledger::inspect(root, name)?;
    if matches!(run.phase, Phase::Uncertain)
        && let Some(fence) = &run.attempt_fence
    {
        // Right after its reply an activity still has to exit, and its guard to
        // notice that.
        let asked = Instant::now();
        while host.running(root, fence)? {
            ensure!(
                asked.elapsed() < Duration::from_secs(2),
                "the activity is still running; wait for it, or stop it with `wharfie cancel`"
            );
            thread::sleep(Duration::from_millis(20));
        }
    }
    Ok(())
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

fn report_result(run: &Run) -> Result<ExitCode> {
    if !matches!(run.phase, Phase::Completed) {
        warning::warn(format_args!("run status: {}", run.status()));
        return Ok(ExitCode::FAILURE);
    }
    println!("{}", run.output()?);
    Ok(ExitCode::SUCCESS)
}

/// Serve one `<app> wharfie …` command. `args` are those after `wharfie`.
pub fn operate(host: &dyn Host, args: &[String]) -> Result<ExitCode> {
    let result = dispatch(host, args);
    warning::flush();
    result
}

fn dispatch(host: &dyn Host, args: &[String]) -> Result<ExitCode> {
    if matches!(args, [option] if matches!(option.as_str(), "--help" | "-h" | "help")) {
        println!("{USAGE}");
        return Ok(ExitCode::SUCCESS);
    }
    // The only check that needs no data root. Don't even look for one.
    if let [cmd, options @ ..] = args
        && cmd == "doctor"
        && options.iter().any(|option| option == "--environment-only")
    {
        return crate::ops::check_environment(host, options);
    }
    let root = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context(USAGE)?);
    ensure!(!root.as_os_str().is_empty(), "{USAGE}");
    ledger::identify(host.identity());
    if let Some(code) = crate::ops::try_dispatch(host, &root, args)? {
        return Ok(code);
    }
    match args {
        // Never ask the host for a runner here. That would need settings, and
        // nothing may run.
        [cmd, takeover, epoch, only]
            if cmd == "worker" && takeover == "--takeover" && only == "--recovery-only" =>
        {
            let expected = epoch.parse().context("invalid worker epoch")?;
            let (epoch, runs) = Ledger::open(&root, false)?.recover(None, expected)?;
            let names: Vec<_> = runs.iter().map(Run::name).collect();
            println!(
                "{}",
                json!({"status":"IDLE", "epoch":epoch, "uncertain":names})
            );
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, options @ ..] if cmd == "worker" => {
            scheduler::serve(host, &root, options, false)?;
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, action, options @ ..] if cmd == "service" && action == "run" => {
            scheduler::serve(host, &root, options, true)?;
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, action, options @ ..]
            if cmd == "service" && matches!(action.as_str(), "install" | "uninstall") =>
        {
            let receipt = crate::service::install::run(host, &root, action, options)?;
            println!("{receipt}");
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, action] if cmd == "service" => {
            use crate::service::Manager;
            let manager = match action.as_str() {
                "unit" => Manager::Systemd,
                "launch-agent" => Manager::Launchd,
                _ => bail!("{USAGE}"),
            };
            crate::service::unit(host, &root, manager)?;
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
        [cmd] if cmd == "trigger-status" => {
            let mut status = ledger::inspect::open_read_only_app_for(&root, ledger::identity())?
                .context("missing control store")?
                .trigger_status()?;
            // The inspector can be a candidate binary before a handoff.
            // Its rules aren't necessarily the ones that admitted past runs.
            status["inspectingRevisionId"] = json!(host.identity().revision_id);
            status["inspectingTimeZoneData"] = json!(jiff_tzdb::VERSION);
            println!("{status}");
            return Ok(ExitCode::SUCCESS);
        }
        [cmd, flag, id] if cmd == "reset-schedule" && flag == "--schedule" => {
            let schedules = host.triggers()?.schedules;
            let schedule = schedules.iter().find(|schedule| schedule.id == *id);
            let schedule = schedule.with_context(|| format!("unknown schedule {id}"))?;
            println!(
                "{}",
                Ledger::open(&root, false)?.reset_schedule(schedule, now_ms()?)?
            );
            return Ok(ExitCode::SUCCESS);
        }
        _ => {}
    }
    let [command, flag, name, rest @ ..] = args else {
        bail!("{USAGE}");
    };
    ensure!(
        flag == "--name" && (1..=512).contains(&name.len()),
        "{USAGE}"
    );
    let (rest, result_only) = match (command.as_str(), rest) {
        ("run", [flag, options @ ..]) if flag == "--result-only" => (options, true),
        _ => (rest, false),
    };
    let mut db;
    let runner;
    let mut session = match (command.as_str(), rest) {
        ("inspect", []) => return report(&Ledger::inspect_any_revision(&root, name)?, false),
        ("output", []) => return report(&Ledger::inspect(&root, name)?, true),
        ("retire-unknown", [flag, path, stopped, helpers, missing])
            if flag == "--decision-file"
                && stopped == "--confirm-runner-stopped"
                && helpers == "--confirm-helpers-stopped"
                && missing == "--confirm-no-transcript" =>
        {
            ensure_stopped(host, &root, name)?;
            let receipt = Ledger::open(&root, false)?.retire_unknown(name, path.as_ref())?;
            println!("{receipt}");
            return Ok(ExitCode::SUCCESS);
        }
        ("signal", [flag, id, delivery_flag, delivery, payload_flag, payload])
            if flag == "--signal"
                && delivery_flag == "--delivery-id"
                && payload_flag == "--payload" =>
        {
            let receipt = Ledger::open(&root, false)?.signal(
                name,
                id,
                delivery,
                wharfie_app::host::decode(payload.as_bytes()).context("invalid --payload JSON")?,
            )?;
            println!("{receipt}");
            return Ok(if receipt["outcome"] == "accepted" {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            });
        }
        ("cancel", [flag, id]) if flag == "--request-id" => {
            println!("{}", Ledger::open(&root, false)?.cancel(name, id)?);
            return Ok(ExitCode::SUCCESS);
        }
        ("reconcile" | "reconcile-effect", [flag, first, other, second, confirm])
            if confirm == "--confirm-runner-stopped" =>
        {
            ensure_stopped(host, &root, name)?;
            let (id, resolution) = match (command.as_str(), flag.as_str(), other.as_str()) {
                ("reconcile", "--reconciliation-id", "--evidence-file") => {
                    (first, Resolution::Evidence(host.evidence(second.as_ref())?))
                }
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
            let start = match options {
                [separator, argv @ ..] if command != "submit" && separator == "--" => {
                    Start::Arguments(argv.to_vec())
                }
                [kind, id, input_flag, input] if input_flag == "--input" => {
                    // Reject repeated keys and unsafe numbers before binding a
                    // durable name to data that would change on the wire.
                    let mut input = wharfie_app::host::decode(input.as_bytes())
                        .context("invalid --input JSON")?;
                    ledger::normalize_payload(&mut input)?;
                    match kind.as_str() {
                        "--workflow" if command != "submit" => Start::Workflow(id.clone(), input),
                        "--activity" if command != "start" => Start::Activity(id.clone(), input),
                        _ => bail!("{USAGE}"),
                    }
                }
                _ => bail!("{USAGE}"),
            };
            let request = host.prepare(name, start)?;
            if command != "run" {
                return report(&Ledger::open(&root, true)?.enqueue(name, request)?, false);
            }
            runner = host.runner(&root)?;
            db = Ledger::open(&root, true)?;
            db.start(name, request)?
        }
        // As for a worker above: no runner, so no settings and no execution.
        ("resume", [confirm, epoch, only])
            if confirm == "--takeover" && only == "--recovery-only" =>
        {
            let expected = epoch.parse().context("expected an inspected epoch")?;
            let (_, runs) = Ledger::open(&root, false)?.recover(Some(name), expected)?;
            let [run] = runs.as_slice() else {
                bail!("expected one foreground run");
            };
            return report(run, false);
        }
        ("resume", [confirm, epoch]) if confirm == "--takeover" => {
            runner = host.runner(&root)?;
            db = Ledger::open(&root, false)?;
            db.takeover(name, epoch.parse().context("expected an inspected epoch")?)?
        }
        _ => bail!("{USAGE}"),
    };
    drive(&mut db, &mut session, runner.as_ref())?;
    if result_only {
        report_result(&session.run)
    } else {
        report(&session.run, true)
    }
}

impl Run {
    pub(crate) fn start_frame(&self) -> Result<Value> {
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
        let mut frame = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "start",
            "runId": request.run_id,
            "revisionId": request.revision_id,
            "activityId": activity,
            "invocationId": invocation_id,
            "attemptId": attempt_id,
            "fencingToken": fence,
            "caller": {"metadata": request.caller_metadata()},
            "input": self.resolve(input)?,
        });
        if let Some(deadline) = self.deadline_ms() {
            frame["deadlineUnixMs"] = json!(deadline);
        }
        Ok(frame)
    }
}
