use crate::{
    host::{Host, Runner},
    ledger::{Delivery, Event, Ledger, Session, Work, retries::Repeat},
    now_ms,
    operator::USAGE,
    service::{Service, StopSignals},
    triggers,
    warning::warn,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

struct EffectCall {
    delivery: Delivery,
    reply: mpsc::Sender<Result<Value>>,
}

struct Active<'scope> {
    session: Box<Session>,
    attempt: thread::ScopedJoinHandle<'scope, Result<Event>>,
    calls: mpsc::Receiver<EffectCall>,
}

// Share slot accounting, launch lifetime, supervision, poll and drain.
// Only the explicitly staged host selects a different transaction format.
enum Profile {
    Embedded,
    #[cfg(all(feature = "portable", target_os = "linux"))]
    Portable(Box<crate::ledger::portable::Worker>),
}

impl Profile {
    fn stop(&self, db: &mut Ledger, epoch: i64) -> Result<()> {
        match self {
            Self::Embedded => db.drain(epoch),
            #[cfg(all(feature = "portable", target_os = "linux"))]
            Self::Portable(worker) => worker.stop(db),
        }
    }

    fn has_ready_work(&self, db: &mut Ledger, epoch: i64) -> Result<bool> {
        match self {
            Self::Embedded => db.has_ready_work(epoch),
            #[cfg(all(feature = "portable", target_os = "linux"))]
            Self::Portable(worker) => Ok(worker.ready(db)?.is_some()),
        }
    }

    fn settle(
        &self,
        db: &mut Ledger,
        runner: &dyn Runner,
        session: &mut Session,
        result: thread::Result<Result<Event>>,
    ) -> Result<()> {
        #[cfg(all(feature = "portable", target_os = "linux"))]
        if let Self::Portable(worker) = self {
            return worker.finish(db, runner, session, result.ok().and_then(Result::ok));
        }
        match result {
            Ok(Ok(event)) => {
                db.commit(session, event, now_ms()?)?;
                if let Some(fence) = &session.run.attempt_fence {
                    runner.committed(fence);
                }
            }
            lost => {
                db.abandon(session, now_ms()?)?;
                if let Ok(Err(error)) = lost {
                    warn(format_args!(
                        "{}: outcome unknown: {error:#}",
                        session.run.name()
                    ));
                }
            }
        }
        Ok(())
    }
}

#[cfg(all(feature = "portable", target_os = "linux"))]
pub(crate) fn staged(
    host: &dyn Host,
    root: &Path,
    runner: &dyn Runner,
    db: &mut Ledger,
    worker: crate::ledger::portable::Worker,
) -> Result<()> {
    let epoch = worker.epoch();
    let mut signals = StopSignals::listen(false)?;
    let triggers = triggers::Service::open(host, false)?;
    thread::scope(|scope| {
        coordinate(
            scope,
            host,
            root,
            runner,
            db,
            epoch,
            1,
            &mut signals,
            triggers,
            &mut Vec::new(),
            Profile::Portable(Box::new(worker)),
        )
    })
}

// SQLite stays on one thread. Each occupied slot owns one physical attempt;
// pending runs, timers and signals consume no threads or child processes.
pub fn serve(host: &dyn Host, root: &Path, options: &[String], managed: bool) -> Result<()> {
    let mut concurrency = None;
    let mut takeover = None;
    let mut revision = None;
    for pair in options.chunks(2) {
        match pair {
            [flag, n] if flag == "--concurrency" && concurrency.is_none() => {
                concurrency = Some(n.parse::<usize>().context("invalid concurrency")?);
            }
            [flag, epoch] if flag == "--takeover" && takeover.is_none() && !managed => {
                takeover = Some(epoch.parse::<i64>().context("invalid worker epoch")?);
            }
            [flag, id] if flag == "--revision" && managed && revision.is_none() => {
                ensure!(
                    *id == host.identity().revision_id,
                    "service revision mismatch"
                );
                revision = Some(id);
            }
            _ => bail!("{USAGE}"),
        }
    }
    let limit = concurrency.unwrap_or(2);
    ensure!((1..=32).contains(&limit), "concurrency must be 1–32");
    let runner = host.runner(root)?;
    let mut triggers = triggers::Service::open(host, takeover.is_some())?;
    let mut db = Ledger::open(root, takeover.is_none())?;
    let service = managed.then(|| Service::claim(root)).transpose()?;
    let mut signals = StopSignals::listen(managed)?;
    let epoch = db.acquire(takeover, service.as_ref())?;
    if signals.take_stop() {
        db.drain(epoch)?;
    }
    let status = db.worker_status()?;
    ensure!(
        status["epoch"] == epoch,
        "worker lost coordinator authority"
    );
    let mut receipt = json!({"status":status["status"], "epoch":epoch, "concurrency":limit});
    if status["status"] == "RUNNING" {
        let started = triggers.start(&mut db, epoch).and_then(|address| {
            if let Some(service) = &service {
                service.ready(epoch)?;
            }
            Ok(address)
        });
        match started {
            Ok(None) => {}
            Ok(Some(address)) => receipt["webhooks"] = json!(address),
            Err(error) => {
                // Nothing was dispatched, so the next worker needs no takeover.
                triggers.close();
                let _ = db.drain(epoch).and_then(|()| db.release_worker(epoch));
                return Err(error);
            }
        }
    } else {
        // A restarted service must complete its previous drain first.
        triggers.close();
    }
    println!("{receipt}");
    thread::scope(|scope| {
        let mut active = Vec::with_capacity(limit);
        let result = coordinate(
            scope,
            host,
            root,
            runner.as_ref(),
            &mut db,
            epoch,
            limit,
            &mut signals,
            triggers,
            &mut active,
            Profile::Embedded,
        );
        // On loss of authority, drop all effect receivers first. The scope
        // then keeps the child deadlines and reaping alive without accepting
        // any more results from this epoch. That can take long, so say why.
        let running = active.len();
        drop(active);
        if let Err(error) = &result
            && running > 0
        {
            warn(format_args!(
                "this worker can't commit anything more and only waits for {running} running \
                 activities to end: {error:#}"
            ));
            if !managed {
                signals.terminate_on_stop()?;
            }
        }
        result
    })
}

#[allow(clippy::too_many_arguments)]
fn coordinate<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    host: &dyn Host,
    root: &Path,
    runner: &'scope dyn Runner,
    db: &mut Ledger,
    epoch: i64,
    limit: usize,
    signals: &mut StopSignals,
    mut triggers: triggers::Service<'_>,
    active: &mut Vec<Active<'scope>>,
    profile: Profile,
) -> Result<()> {
    // When to try again after an activity could not be launched.
    let mut retry: Option<Instant> = None;
    let mut failure = None;
    #[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
    let mut first = matches!(profile, Profile::Portable(_));
    loop {
        #[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
        if first {
            crate::portable::control::begin_pass()?;
        }
        if signals.take_stop() {
            profile.stop(db, epoch)?;
            triggers.close();
        }
        // Whether an interrupted attempt may now be repeated in a free slot.
        let mut repeats = false;
        if failure.is_none() && matches!(profile, Profile::Embedded) {
            let turned = triggers.turn(db, epoch).and_then(|()| {
                db.turn_job(host, root, epoch, now_ms()?)?;
                let slot = active.len() < limit && retry.is_none_or(|at| at <= Instant::now());
                Ok(slot && matches!(db.repeat(host, root, epoch, now_ms, false)?, Repeat::Ready))
            });
            match turned {
                Ok(ready) => repeats = ready,
                Err(error) => {
                    // Activities that have started must still settle, so drain first.
                    if db.drain(epoch).is_err() {
                        return Err(error);
                    }
                    failure = Some(error);
                }
            }
        }
        // At most one request per slot per turn. Draining still allows
        // already-started activities to finish their managed exchanges.
        for job in active.iter_mut() {
            if let Ok(call) = job.calls.try_recv() {
                let _ = call.reply.send(db.effect(&mut job.session, call.delivery));
            }
        }
        while let Some(index) = active.iter().position(|job| job.attempt.is_finished()) {
            let Active {
                mut session,
                attempt,
                ..
            } = active.swap_remove(index);
            profile.settle(db, runner, &mut session, attempt.join())?;
        }
        let due = retry.is_none_or(|at| at <= Instant::now());
        let mut launch = None;
        if due && active.len() < limit && (repeats || profile.has_ready_work(db, epoch)?) {
            match runner.launch() {
                Ok(ready) => {
                    launch = Some(ready);
                    retry = None;
                }
                Err(error) => {
                    if !matches!(profile, Profile::Embedded) {
                        return Err(error);
                    }
                    if retry.is_none() {
                        warn(format_args!("activities paused: {error:#}"));
                    }
                    retry = Some(Instant::now() + Duration::from_secs(5));
                }
            }
        }
        // A signal may have arrived while preparing a launch. Until the
        // claim below we can still drop it without starting the activity.
        if signals.take_stop() {
            profile.stop(db, epoch)?;
        }
        // An interrupted attempt goes first, because it can hold a writer
        // group. Its number of attempts is limited, so other work follows.
        let mut work = None;
        if repeats
            && launch.is_some()
            && let Repeat::Claimed(session, frame) = db.repeat(host, root, epoch, now_ms, true)?
        {
            work = Some(Work::Attempt(session, frame));
        }
        let work = match work {
            Some(work) => work,
            None => match &profile {
                Profile::Embedded => db.next_work(epoch, launch.is_some())?,
                #[cfg(all(feature = "portable", target_os = "linux"))]
                Profile::Portable(worker) => worker.next(db, launch.as_deref())?,
            },
        };
        #[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
        if first {
            crate::portable::control::end_pass(&work)?;
            first = false;
        }
        // Timers, draining and in-flight attempts continue during a pause.
        let sleep_ms = match work {
            Work::Attempt(mut session, frame) => {
                let launch = launch.context("claimed an attempt without a launch")?;
                let (sender, calls) = mpsc::channel();
                match thread::Builder::new().spawn_scoped(scope, move || {
                    launch.attempt(&frame, &mut |delivery| {
                        let (reply, response) = mpsc::channel();
                        sender
                            .send(EffectCall { delivery, reply })
                            .context("worker stopped")?;
                        response.recv().context("effect host stopped")?
                    })
                }) {
                    Ok(attempt) => active.push(Active {
                        session,
                        attempt,
                        calls,
                    }),
                    Err(_) => match &profile {
                        Profile::Embedded => db.abandon(&mut session, now_ms()?)?,
                        #[cfg(all(feature = "portable", target_os = "linux"))]
                        Profile::Portable(worker) => worker.finish(db, runner, &session, None)?,
                    },
                }
                continue;
            }
            Work::TimerFired => continue,
            Work::Draining => {
                // Reap any prepared but unclaimed child and release the
                // listener before the next worker can take over.
                drop(launch);
                triggers.close();
                if active.is_empty() {
                    #[cfg(all(feature = "portable", target_os = "linux"))]
                    if let Profile::Portable(worker) = &profile {
                        return worker.release(db);
                    }
                    db.release_worker(epoch)?;
                    // Losing the receipt's reader cannot undo a completed drain.
                    let _ = writeln!(io::stdout(), "{}", json!({"status":"IDLE", "epoch":epoch}));
                    return failure.map_or(Ok(()), Err);
                }
                50
            }
            Work::Idle { next_due } => {
                let now = match &profile {
                    #[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
                    Profile::Portable(_) if next_due.is_some() => crate::portable::control::now()?,
                    _ => now_ms()?,
                };
                let poll = if active.is_empty() { 200 } else { 50 };
                next_due.map_or(poll, |due| due.saturating_sub(now).min(poll))
            }
        };
        triggers.wait(Duration::from_millis(sleep_ms));
    }
}
