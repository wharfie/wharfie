use crate::{
    host::{Host, Runner},
    ledger::{Delivery, Event, Ledger, Session, Work},
    now_ms,
    operator::USAGE,
};
use anyhow::{Context, Result, bail, ensure};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use serde_json::{Value, json};
use std::{
    fmt,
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

/// Best effort: neither a closed stderr nor a full pipe that nobody reads may
/// stop the resident.
fn warn(message: fmt::Arguments) {
    let mut stderr = io::stderr().lock();
    // A pipe that is ready has room for this much without blocking.
    for part in format!("{message}\n").as_bytes().chunks(512) {
        let mut pipe = [PollFd::new(&stderr, PollFlags::OUT)];
        let full = poll(&mut pipe, Some(&Timespec::default())) == Ok(0);
        if full || stderr.write_all(part).is_err() {
            return;
        }
    }
}

// SQLite stays on one thread. Each occupied slot owns one physical attempt;
// pending runs, timers and signals consume no threads or child processes.
pub fn serve(host: &dyn Host, root: &Path, options: &[String]) -> Result<()> {
    let mut concurrency = None;
    let mut takeover = None;
    for pair in options.chunks(2) {
        match pair {
            [flag, n] if flag == "--concurrency" && concurrency.is_none() => {
                concurrency = Some(n.parse::<usize>().context("invalid concurrency")?);
            }
            [flag, epoch] if flag == "--takeover" && takeover.is_none() => {
                takeover = Some(epoch.parse::<i64>().context("invalid worker epoch")?);
            }
            _ => bail!("{USAGE}"),
        }
    }
    let limit = concurrency.unwrap_or(2);
    ensure!((1..=32).contains(&limit), "concurrency must be 1–32");
    let runner = host.runner(root)?;
    let mut db = Ledger::open(root, takeover.is_none())?;
    let epoch = db.acquire_worker(takeover)?;
    println!(
        "{}",
        json!({"status":"RUNNING", "epoch":epoch, "concurrency":limit})
    );
    // On loss of authority, drop all effect receivers first. The scope
    // then keeps the child deadlines and reaping alive without accepting
    // any more results from this epoch.
    thread::scope(|scope| coordinate(scope, runner.as_ref(), &mut db, epoch, limit))
}

fn coordinate<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    runner: &'scope dyn Runner,
    db: &mut Ledger,
    epoch: i64,
    limit: usize,
) -> Result<()> {
    let mut active: Vec<Active<'scope>> = Vec::with_capacity(limit);
    // When to try again after an activity could not be launched.
    let mut retry: Option<Instant> = None;
    loop {
        // At most one request per slot per turn. Draining still allows
        // already-started activities to finish their managed exchanges.
        for job in &mut active {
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
            match attempt.join() {
                Ok(Ok(event)) => {
                    db.commit(&mut session, event, now_ms()?)?;
                    if let Some(fence) = &session.run.attempt_fence {
                        runner.committed(fence);
                    }
                }
                lost => {
                    db.abandon(&mut session, now_ms()?)?;
                    if let Ok(Err(error)) = lost {
                        warn(format_args!(
                            "{}: outcome unknown: {error:#}",
                            session.run.name()
                        ));
                    }
                }
            }
        }
        let due = retry.is_none_or(|at| at <= Instant::now());
        let mut launch = None;
        if due && active.len() < limit && db.has_ready_work(epoch)? {
            match runner.launch() {
                Ok(ready) => {
                    launch = Some(ready);
                    retry = None;
                }
                Err(error) => {
                    if retry.is_none() {
                        warn(format_args!("activities paused: {error:#}"));
                    }
                    retry = Some(Instant::now() + Duration::from_secs(5));
                }
            }
        }
        // Timers, draining and in-flight attempts continue during a pause.
        let sleep_ms = match db.next_work(epoch, launch.is_some())? {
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
                    Err(_) => db.abandon(&mut session, now_ms()?)?,
                }
                continue;
            }
            Work::TimerFired => continue,
            Work::Draining if active.is_empty() => {
                db.release_worker(epoch)?;
                println!("{}", json!({"status":"IDLE", "epoch":epoch}));
                return Ok(());
            }
            Work::Draining => 50,
            Work::Idle { next_due } => {
                let now = now_ms()?;
                let poll = if active.is_empty() { 200 } else { 50 };
                next_due.map_or(poll, |due| due.saturating_sub(now).min(poll))
            }
        };
        thread::sleep(Duration::from_millis(sleep_ms));
    }
}
