use crate::{
    ledger::{Delivery, Event, Ledger, Session, Work},
    now_ms, worker,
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

// SQLite stays on one thread. Each occupied slot owns one physical attempt;
// pending runs, timers and signals consume no threads or Node processes.
pub fn serve(root: &Path, options: &[String]) -> Result<()> {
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
            _ => bail!("{}", crate::USAGE),
        }
    }
    let limit = concurrency.unwrap_or(2);
    ensure!((1..=32).contains(&limit), "concurrency must be 1–32");
    let runner = worker::Runner::from_env()?;
    let mut db = Ledger::open(root, takeover.is_none())?;
    let epoch = db.acquire_worker(takeover)?;
    println!(
        "{}",
        json!({"status":"RUNNING", "epoch":epoch, "concurrency":limit})
    );
    // On loss of authority, drop all effect receivers first. The scope
    // then keeps the child deadlines and reaping alive without accepting
    // any more results from this epoch.
    thread::scope(|scope| coordinate(scope, &runner, &mut db, epoch, limit))
}

fn coordinate<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    runner: &'scope worker::Runner,
    db: &mut Ledger,
    epoch: i64,
    limit: usize,
) -> Result<()> {
    let mut active: Vec<Active<'scope>> = Vec::with_capacity(limit);
    // When to look again after finding that Node cannot launch.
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
                Ok(Ok(event)) => db.commit(&mut session, event, now_ms()?)?,
                _ => db.abandon(&mut session, now_ms()?)?,
            }
        }
        let capacity = active.len() < limit;
        if capacity && retry.is_none_or(|at| at <= Instant::now()) {
            let blocked = worker::ready().err();
            if let Some(error) = blocked.as_ref().filter(|_| retry.is_none()) {
                // Best effort: a closed stderr must not stop the resident.
                let _ = writeln!(io::stderr(), "activities paused: {error:#}");
            }
            retry = blocked.map(|_| Instant::now() + Duration::from_secs(5));
        }
        // Timers, draining and in-flight attempts continue during a pause.
        let sleep_ms = match db.next_work(epoch, capacity && retry.is_none())? {
            Work::Attempt(mut session, frame) => {
                let manual = session.run.manual();
                let (sender, calls) = mpsc::channel();
                match thread::Builder::new().spawn_scoped(scope, move || {
                    if !manual {
                        return runner.attempt(&frame);
                    }
                    runner.manual(&frame, |delivery| {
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
