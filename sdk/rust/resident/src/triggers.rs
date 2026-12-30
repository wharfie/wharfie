//! Schedules and webhooks of the worker that owns a store. They run on the
//! coordinator's thread between its other turns, so an activity never delays
//! them and SQLite stays on one thread. A foreground run has neither.
use crate::{
    calendar::{Calendar, Due, MINUTE_MS, minute},
    host::{Host, Start},
    ledger::{Bind, Delivered, Ledger, Observation},
    login,
    native::ids,
    now_ms,
    power::Wake,
    warning::warn,
    webhook::{Answer, Delivery, Endpoint, Listener},
};
use anyhow::{Context, Result, anyhow, ensure};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    env::{self, VarError},
    io::ErrorKind,
    net::{SocketAddr, TcpListener},
    thread,
    time::{Duration, Instant},
};

/// What starts the workflows of one application revision without an operator.
#[derive(Default)]
pub struct Triggers {
    pub schedules: Vec<Schedule>,
    pub webhooks: Vec<Webhook>,
}

pub struct Schedule {
    pub id: String,
    /// Identifies the definition in this revision, with its workflow's plan.
    pub definition_id: String,
    /// The same in each revision that has an equal definition. Only then does
    /// a schedule keep its progress in another revision.
    pub policy_id: String,
    pub workflow: String,
    pub input: Value,
    /// Keep one unfinished run at a time, and one due minute behind it.
    pub coalesce: bool,
    /// Also start once for each macOS GUI login, unless a due minute does.
    pub run_at_login: bool,
    /// Admit and dispatch only with evidence of a full macOS wake.
    pub wait_for_full_wake: bool,
    pub calendar: Calendar,
}

pub struct Webhook {
    pub id: String,
    pub workflow: String,
    /// The field of the input with the delivery ID, or else a header has it.
    pub delivery_id_field: Option<String>,
}

const LOOK: Duration = Duration::from_secs(1);
const PAUSE: Duration = Duration::from_secs(5);
/// A live resident notices a takeover, and closes its port, well before this.
const HANDOVER: Duration = Duration::from_secs(10);

pub(crate) struct Service<'a> {
    host: &'a dyn Host,
    pub schedules: Vec<Schedule>,
    /// The login of this process, if a schedule needs it.
    login: Option<String>,
    /// The schedules that have not started anything for this login.
    waiting: BTreeSet<String>,
    webhooks: Vec<Webhook>,
    endpoint: Option<(Endpoint, Option<TcpListener>)>,
    listener: Option<Listener>,
    /// A delivery that ended the last wait.
    next: Option<Delivery>,
    /// Every schedule has decided every minute up to this one.
    decided: Option<u64>,
    /// Write diagnostics only on changes, never on each poll.
    last_wake: Option<Wake>,
    bound: bool,
    look: Instant,
    paused: bool,
}

fn variable(name: &str) -> Result<Option<String>> {
    match env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(VarError::NotPresent) => Ok(None),
        // The error itself would quote a token.
        Err(VarError::NotUnicode(_)) => Err(anyhow!("{name} is not UTF-8")),
    }
}

impl<'a> Service<'a> {
    /// Check the whole configuration before the worker owns anything. Only a
    /// takeover may find the port in use, by the resident that it replaces.
    pub fn open(host: &'a dyn Host, takeover: bool) -> Result<Self> {
        Self::open_in(host, takeover, login::session)
    }

    pub fn open_in(
        host: &'a dyn Host,
        takeover: bool,
        login: impl FnOnce() -> Result<String>,
    ) -> Result<Self> {
        let Triggers {
            schedules,
            webhooks,
        } = host.triggers()?;
        let mut logins = schedules.iter().filter(|schedule| schedule.run_at_login);
        let login = logins.next().map(|_| login()).transpose()?;
        let endpoint = Endpoint::configure(&webhooks, variable)?;
        let endpoint = endpoint.map(|endpoint| {
            let listener = match endpoint.bind() {
                Ok(listener) => Some(listener),
                Err(error) if takeover && error.kind() == ErrorKind::AddrInUse => None,
                Err(error) => {
                    let address = endpoint.address;
                    return Err(error).with_context(|| format!("listen on {address} for webhooks"));
                }
            };
            Ok((endpoint, listener))
        });
        Ok(Self {
            host,
            schedules,
            login,
            waiting: BTreeSet::new(),
            webhooks,
            endpoint: endpoint.transpose()?,
            listener: None,
            next: None,
            decided: None,
            last_wake: None,
            bound: false,
            look: Instant::now(),
            paused: false,
        })
    }

    /// Catch up, then listen. The worker is only RUNNING after this. Return
    /// the address for webhooks, if there is one.
    pub fn start(&mut self, db: &mut Ledger, epoch: i64) -> Result<Option<SocketAddr>> {
        self.bind(db, epoch, now_ms()?)?;
        self.observe(db, epoch, now_ms()?)?;
        let Some((endpoint, bound)) = self.endpoint.take() else {
            return Ok(None);
        };
        let address = endpoint.address;
        let started = Instant::now();
        let listener = bound.map_or_else(
            || loop {
                match endpoint.bind() {
                    Err(error)
                        if error.kind() == ErrorKind::AddrInUse && started.elapsed() < HANDOVER =>
                    {
                        thread::sleep(Duration::from_millis(50));
                    }
                    result => return result,
                }
            },
            Ok,
        );
        let listener = listener.with_context(|| format!("listen on {address} for webhooks"))?;
        self.listener = Some(endpoint.serve(listener)?);
        Ok(Some(address))
    }

    /// Find the progress of each schedule, and whether this login is part of it.
    pub fn bind(&mut self, db: &mut Ledger, epoch: i64, now: u64) -> Result<()> {
        let used = !self.schedules.is_empty() || !self.webhooks.is_empty() || db.has_schedules()?;
        if used {
            match db.bind_schedules(epoch, &self.schedules, now)? {
                Bind::Bound => {}
                Bind::Paused => return Ok(()),
                Bind::Draining => {
                    // Somebody has already asked this worker to stop.
                    self.close();
                    return Ok(());
                }
            }
        }
        self.bound = true;
        if let Some(session) = &self.login {
            for schedule in self.schedules.iter().filter(|s| s.run_at_login) {
                if !db.has_login(schedule, session)? {
                    self.waiting.insert(schedule.id.clone());
                }
            }
        }
        Ok(())
    }

    /// Admit waiting deliveries, and look at the clock once a second.
    pub fn turn(&mut self, db: &mut Ledger, epoch: i64) -> Result<()> {
        // Leave time for timers and activities between many deliveries.
        for _ in 0..8 {
            let next = match (self.next.take(), &self.listener) {
                (None, Some(listener)) => listener.try_next()?,
                (next, _) => next,
            };
            let Some(delivery) = next else { break };
            self.deliver(db, epoch, delivery);
        }
        if self.look > Instant::now() {
            return Ok(());
        }
        self.look = Instant::now() + LOOK;
        match self.observe(db, epoch, now_ms()?) {
            Ok(()) => self.paused = false,
            // As for activities, a full disk only delays them. Nothing was
            // decided, so the next look catches up.
            Err(error) if is_full(&error) => {
                if !self.paused {
                    warn(format_args!("schedules paused: {error:#}"));
                }
                self.paused = true;
                self.look = Instant::now() + PAUSE;
            }
            Err(error) => return Err(error),
        }
        Ok(())
    }

    /// Sleep until the limit or the next delivery.
    pub fn wait(&mut self, limit: Duration) {
        match &self.listener {
            Some(listener) => self.next = listener.wait(limit),
            None => thread::sleep(limit),
        }
    }

    /// Stop listening at once, while activities finish.
    pub fn close(&mut self) {
        self.next = None;
        self.endpoint = None;
        self.schedules.clear();
        self.waiting.clear();
        self.bound = true;
        if let Some(listener) = &mut self.listener {
            listener.close();
        }
    }

    fn deliver(&mut self, db: &mut Ledger, epoch: i64, delivery: Delivery) {
        let Delivery {
            webhook,
            id,
            input,
            reply,
        } = delivery;
        let webhook_id = self.webhooks[webhook].id.clone();
        let workflow = self.webhooks[webhook].workflow.clone();
        let name = ids::webhook_delivery(&webhook_id, &id);
        let outcome = now_ms().and_then(|now| {
            if !self.bound {
                self.bind(db, epoch, now)?;
                if !self.bound {
                    return Ok(Delivered::Draining);
                }
            }
            let request = self.host.prepare(&name, Start::Workflow(workflow, input))?;
            db.deliver(epoch, &webhook_id, &name, request, now)
        });
        // If the sender has gone, it can repeat this delivery.
        let _ = match outcome {
            Ok(Delivered::Started(run_id)) => reply.send(Answer::Started { name, run_id }),
            Ok(Delivered::Conflict) => reply.send(Answer::Conflict),
            Ok(Delivered::Draining) => Ok(()),
            // If this worker lost its authority, the coordinator ends it.
            Err(error) => {
                warn(format_args!(
                    "webhook {}: not admitted: {error:#}",
                    webhook_id
                ));
                Ok(())
            }
        };
    }

    /// Decide every minute until `now` for each schedule.
    pub fn observe(&mut self, db: &mut Ledger, epoch: i64, now: u64) -> Result<()> {
        if !self.bound {
            self.bind(db, epoch, now)?;
            if !self.bound {
                return Ok(());
            }
        }
        let through = minute(now);
        let wake = self
            .schedules
            .iter()
            .any(|s| s.wait_for_full_wake)
            .then(db.3.wake);
        if wake != self.last_wake {
            if let Some(state @ (Wake::Maintenance | Wake::Unknown)) = wake {
                db.record_closed_gate(epoch, now, state)?;
            }
            self.last_wake = wake;
        }
        let decided = self.decided.is_some_and(|minute| minute >= through);
        if self.schedules.is_empty() || (decided && self.waiting.is_empty()) {
            return Ok(());
        }
        let mut decided = true;
        let mut observations = Vec::new();
        // Search outside of the write transaction. Only the owner of the store
        // moves a cursor, and `observe` checks that it is still where it was.
        for schedule in &self.schedules {
            if schedule.wait_for_full_wake && wake != Some(Wake::Full) {
                // Neither consume a login nor advance the horizon. The normal
                // one-second look will reconsider even within this minute.
                decided = false;
                continue;
            }
            let observation = self
                .decide(db, schedule, now)
                .with_context(|| format!("schedule {}", schedule.id))?;
            let horizon = match &observation {
                Some(observation) => observation.horizon,
                None => db.cursor(schedule)?.horizon,
            };
            decided &= horizon >= through;
            observations.extend(observation);
        }
        let started: Vec<_> = observations
            .iter()
            .filter(|observation| observation.login.is_some())
            .map(|observation| observation.schedule.id.clone())
            .collect();
        // A drain or a pause leaves the login waiting as well.
        if observations.is_empty() || db.observe(epoch, now, observations)? {
            for id in &started {
                self.waiting.remove(id);
            }
            if decided {
                self.decided = Some(through);
            }
        }
        Ok(())
    }

    fn decide<'s>(
        &'s self,
        db: &mut Ledger,
        schedule: &'s Schedule,
        now: u64,
    ) -> Result<Option<Observation<'s>>> {
        let from = db.cursor(schedule)?;
        let through = minute(now);
        let login = self.login.as_deref();
        let login = login.filter(|_| self.waiting.contains(&schedule.id));
        // A login needs no new minute, but it can't be before the last one.
        let nothing_new = through == from.horizon && login.is_none();
        if through < from.horizon || nothing_new || now < from.observed {
            return Ok(None);
        }
        // More than one login, and a due minute too, can share a horizon.
        let logins = db.login_runs(schedule, from.horizon)?;
        if logins.iter().any(|run| !run.settled()) {
            return Ok(None);
        }
        if schedule.coalesce && from.horizon > from.boundary {
            // The horizon stays at the minute of a run until that has settled.
            // So the minutes after it are its only queue, even after a crash.
            match db.occurrence(schedule, from.horizon)? {
                Some(run) if !run.settled() => return Ok(None),
                Some(_) => {}
                None => {
                    let calendar = &schedule.calendar;
                    let due = calendar.due(from.horizon - MINUTE_MS, from.horizon)?;
                    ensure!(due == Due::default(), "its last run is missing");
                }
            }
        }
        let due = schedule
            .calendar
            .due(from.horizon, through)
            .context("reset-schedule would skip every minute until now")?;
        let app_id = self.host.identity().app_id;
        // A due minute is the run of this login as well.
        let name = match (due.latest, login) {
            (Some(scheduled), _) => Some(ids::occurrence(&app_id, &schedule.id, scheduled)),
            (None, Some(login)) => Some(ids::login_occurrence(&app_id, &schedule.id, login)),
            (None, None) => None,
        };
        let start = name.map(|name| {
            let start = Start::Workflow(schedule.workflow.clone(), schedule.input.clone());
            let request = self.host.prepare(&name, start)?;
            Ok::<_, anyhow::Error>((name, request))
        });
        Ok(Some(Observation {
            schedule,
            from,
            horizon: due.latest.filter(|_| schedule.coalesce).unwrap_or(through),
            through,
            due,
            login,
            start: start.transpose()?,
        }))
    }
}

pub(crate) fn is_full(error: &anyhow::Error) -> bool {
    error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<rusqlite::Error>())
        .any(|cause| cause.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Identity, Runner,
        ledger::{Request, identify},
        native::manifest::Manifest,
    };
    use serde_json::json;
    use std::{path::Path, sync::mpsc};

    struct HookApp(Manifest);

    impl Host for HookApp {
        fn identity(&self) -> Identity {
            Identity {
                app_id: "effects".into(),
                revision_id: "revision".into(),
            }
        }

        fn prepare(&self, name: &str, start: Start) -> Result<Request> {
            let Start::Workflow(id, input) = start else {
                anyhow::bail!("expected a workflow");
            };
            self.0.start_workflow("revision", name, &id, input)
        }

        fn triggers(&self) -> Result<Triggers> {
            self.0.triggers("revision")
        }

        fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
            unreachable!()
        }

        fn evidence(&self, _: &Path) -> Result<Value> {
            unreachable!()
        }
    }

    #[test]
    fn a_webhook_delivery_binds_only_after_an_unbound_pause_resumes() -> Result<()> {
        let manifest = json!({
            "kind": "wharfie.native-app",
            "schemaVersion": 1,
            "app": {"id": "effects"},
            "activities": {"a": {}},
            "workflows": {"work": {"steps": [{"id": "approve", "kind": "signal"}]}},
            "webhooks": {"alerts": {"workflow": "work"}},
        });
        let app = HookApp(Manifest::parse(&manifest.to_string(), ["a"].into_iter())?);
        identify(app.identity());
        let root = tempfile::tempdir()?;
        let mut operator = Ledger::open(root.path(), true)?;
        operator.pause_admission(0)?;

        let mut db = Ledger::open(root.path(), false)?;
        let epoch = db.acquire_worker(None)?;
        let mut service = Service::open(&app, false)?;
        service.bind(&mut db, epoch, now_ms()?)?;
        assert!(!db.has_schedules()?);

        // While paused and unbound, a delivery gets 503 (dropped reply) and creates no trigger tables.
        let send = |service: &mut Service<'_>, db: &mut Ledger, id: &str, input: Value| {
            let (reply, rx) = mpsc::channel();
            service.deliver(
                db,
                epoch,
                Delivery {
                    webhook: 0,
                    id: id.into(),
                    input,
                    reply,
                },
            );
            rx.recv().ok()
        };
        assert!(send(&mut service, &mut db, "d1", json!(1)).is_none());
        assert!(!db.has_schedules()?);

        // Immediately on resume (before any observe tick), a delivery binds and commits.
        operator.resume_admission(1)?;
        let Some(Answer::Started { name, .. }) = send(&mut service, &mut db, "d1", json!(1)) else {
            anyhow::bail!("expected accepted delivery after resume");
        };
        assert!(db.has_schedules()?);
        assert!(matches!(
            send(&mut service, &mut db, "d1", json!(1)),
            Some(Answer::Started { name: same, .. }) if same == name
        ));
        assert!(matches!(
            send(&mut service, &mut db, "d1", json!(2)),
            Some(Answer::Conflict)
        ));
        assert_eq!(db.trigger_status()?["webhooks"][0]["started"], 1);
        Ok(())
    }
}
