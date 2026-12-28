//! Real admission, schedule, presence and service locks. No launchctl, GUI,
//! signal, system folder or actual service. The settings test re-execs only
//! this test harness so that it never mutates the shared test environment.
use super::*;
use crate::{
    Runner, Start, Triggers,
    calendar::Calendar,
    ledger::{Event, Request as Run, Work},
    native::ids,
};
use std::{
    cell::{Cell, RefCell},
    fs,
    os::unix::fs::{PermissionsExt, symlink},
};
use tempfile::TempDir;

struct Revision(&'static str);
const OLD: Revision = Revision("wrv1_old");
const NEXT: Revision = Revision("wrv1_next");

impl Host for Revision {
    fn identity(&self) -> Identity {
        Identity {
            app_id: "demo".into(),
            revision_id: self.0.into(),
        }
    }
    fn triggers(&self) -> Result<Triggers> {
        let mut triggers = Triggers::default();
        if self.0 == NEXT.0 {
            triggers.schedules.push(Schedule {
                id: "hourly".into(),
                policy_id: "policy".into(),
                definition_id: "def".into(),
                workflow: "work".into(),
                coalesce: true,
                run_at_login: false,
                calendar: Calendar::new("0 * * * *", None)?,
                input: Value::Null,
            });
        }
        Ok(triggers)
    }
    /// Both can run the read `poll`, and only the old one can run `gone`.
    fn prepare(&self, name: &str, start: Start) -> Result<Run> {
        let Start::Activity(id, input) = start else {
            unreachable!()
        };
        ensure!(id == "poll" || self.0 == OLD.0, "unknown activity {id}");
        let run_id = ids::direct_run("demo", name);
        Ok(serde_json::from_value(json!({
            "version": 4, "appId":"demo", "revisionId":self.0, "runId":run_id, "input":input,
            "steps":[{"kind":"activity","id":id,"activity":id,"invocationId":"manual",
                "attemptId":ids::attempt(&run_id, "manual"),"input":{"kind":"workflow-input"}}],
        }))?)
    }
    fn repeatable_job(&self, _: &str) -> bool {
        true
    }
    fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
        unreachable!()
    }
    fn evidence(&self, _: &Path) -> Result<Value> {
        unreachable!()
    }
}

#[derive(Default)]
struct Fake {
    worker: RefCell<Option<(Ledger, Service, i64)>>,
    events: RefCell<Vec<String>>,
    fail_bootstrap: Cell<bool>,
    wrong_pid: Cell<bool>,
    stopped: Cell<bool>,
    transitions: Cell<usize>,
    slow_stop: Cell<bool>,
    fail_bootout: Cell<bool>,
    exiting: RefCell<Option<Service>>,
    hold_lock: Cell<bool>,
    polls: Cell<usize>,
    legacy: RefCell<String>,
}

impl Launchd for Fake {
    fn inspect(&self, _: &Files, job: Option<&Job>) -> Result<Loaded> {
        if self.transitions.get() > 0 {
            self.transitions.set(self.transitions.get() - 1);
            return Ok(Loaded::Transition);
        }
        if self.exiting.borrow().is_some() {
            self.polls.set(self.polls.get() + 1);
            if self.polls.get() >= 2 {
                self.exiting.take();
            }
        }
        if let Some((db, _, epoch)) = self.worker.borrow().as_ref()
            && db.worker_status()?["status"] == "DRAINING"
            && !self.slow_stop.get()
        {
            db.release_worker(*epoch)?;
            self.events
                .borrow_mut()
                .push(format!("stop {}", db.1.revision_id));
            self.stopped.set(true);
        }
        if self.stopped.get() {
            self.worker.take();
            return Ok(Loaded::Stopped);
        }
        let worker = self.worker.borrow();
        let Some((db, _, _)) = worker.as_ref() else {
            return Ok(Loaded::Absent);
        };
        ensure!(
            job.is_some_and(|j| j.revision == db.1.revision_id),
            "foreign job"
        );
        Ok(Loaded::Running(
            std::process::id() + u32::from(self.wrong_pid.get()),
        ))
    }
    fn bootout(&self, files: &Files) -> Result<()> {
        if self.stopped.replace(false) {
            return Ok(());
        }
        let (db, _lock, epoch) = self.worker.take().context("double bootout")?;
        let status = admission::admission_status(&files.root, &db.1, &[], now_ms()?)?;
        assert_eq!(status["state"], "PAUSED");
        assert_eq!(status["quiescence"]["runsQuiescent"], true);
        db.drain(epoch)?;
        db.release_worker(epoch)?;
        self.events
            .borrow_mut()
            .push(format!("stop {}", db.1.revision_id));
        if self.hold_lock.get() {
            self.exiting.replace(Some(_lock));
        }
        ensure!(!self.fail_bootout.get(), "lost bootout response");
        Ok(())
    }
    fn bootstrap(&self, files: &Files, job: &Job) -> Result<()> {
        assert!(!self.stopped.get(), "can't bootstrap a loaded job");
        ensure!(!self.fail_bootstrap.get(), "bootstrap refused");
        assert!(self.worker.borrow().is_none(), "overlapping login jobs");
        files.require(Some(job))?;
        let host = if job.revision == OLD.0 { OLD } else { NEXT };
        let mut db = Ledger::open_with_identity(&files.root, false, host.identity(), true)?;
        let service = Service::claim_for(&files.root, "demo")?;
        let epoch = db.acquire(None, Some(&service))?;
        // Like scheduler::run, finish a durable stop without starting
        // triggers or publishing readiness. SuccessfulExit means no respawn.
        if db.worker_status()?["status"] == "DRAINING" {
            assert!(matches!(db.next_work(epoch, true)?, Work::Draining));
            db.release_worker(epoch)?;
            self.events
                .borrow_mut()
                .push(format!("drain {}", job.revision));
            self.stopped.set(true);
            return Ok(());
        }
        db.bind_schedules(epoch, &host.triggers()?.schedules, now_ms()?)?;
        service.ready(epoch)?;
        self.events
            .borrow_mut()
            .push(format!("start {}", job.revision));
        self.worker.replace(Some((db, service, epoch)));
        Ok(())
    }
    fn kickstart(&self, files: &Files, job: &Job) -> Result<()> {
        assert!(self.stopped.replace(false));
        self.bootstrap(files, job)
    }
    fn legacy(&self, _: &Path) -> Result<String> {
        Ok(self.legacy.borrow().clone())
    }
}

struct Sandbox {
    home: TempDir,
    root: TempDir,
    launch: Fake,
}

impl Sandbox {
    fn new() -> Result<Self> {
        let home = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700))?;
        for rev in [OLD, NEXT] {
            fs::write(home.path().join(rev.0), rev.0)?;
        }
        Ok(Self {
            home,
            root,
            launch: Fake::default(),
        })
    }
    fn installer<'a>(&'a self, rev: &'a Revision) -> Result<Installer<'a>> {
        let mut i = Installer::open(rev, self.home.path(), self.root.path(), &self.launch)?;
        i.wait = Duration::ZERO;
        Ok(i)
    }
    fn apply(&self, rev: &Revision, args: &[&str]) -> Result<Value> {
        let options: Vec<_> = args[1..].iter().map(|s| s.to_string()).collect();
        self.installer(rev)?.apply(
            &self.home.path().join(rev.0),
            Request::parse(args[0], &options)?,
        )
    }
    fn db(&self, rev: &Revision) -> Result<Ledger> {
        Ledger::open_with_identity(self.root.path(), false, rev.identity(), true)
    }
    fn assert_running(&self, rev: &Revision) -> Result<()> {
        let i = self.installer(rev)?;
        let state = i.files.load()?;
        let job = state.current.as_ref().unwrap();
        assert_eq!(job.revision, rev.0);
        i.files.require(Some(job))?;
        i.health(job)
    }
}

const APPROVED: &[&str] = &["install", "--reset-schedule", "hourly"];

#[test]
fn install_upgrade_rollback_and_uninstall_preserve_data_and_require_exact_resets() -> Result<()> {
    let s = Sandbox::new()?;
    let first = s.apply(&OLD, &["install"])?;
    assert_eq!(s.apply(&OLD, &["install"])?, first);
    for args in [
        &["install"][..],
        &["install", "--reset-schedule", "other"],
        &["install", "--reset-schedule", "hourly", "hourly"],
    ] {
        let error = s.apply(&NEXT, args).unwrap_err();
        assert!(format!("{error:#}").contains("--reset-schedule hourly"));
    }
    assert_eq!(s.installer(&OLD)?.status()?["version"], 0);
    let second = s.apply(&NEXT, APPROVED)?;
    assert_eq!(second["previousExecutable"], first["executable"]);
    let saved = Path::new(second["previousExecutable"].as_str().unwrap());
    assert_eq!(fs::read_to_string(saved)?, OLD.0);
    s.assert_running(&NEXT)?;
    assert!(s.apply(&OLD, &["install"]).is_err());
    let args = ["--reset-schedule".into(), "hourly".into()];
    let back = s
        .installer(&OLD)?
        .apply(saved, Request::parse("install", &args)?)?;
    assert_eq!(back["previousExecutable"], second["executable"]);
    assert_eq!(s.apply(&OLD, &["uninstall"])?["installed"], false);
    assert_eq!(s.apply(&OLD, &["uninstall"])?["installed"], false);
    assert!(saved.exists());
    let i = s.installer(&OLD)?;
    assert!(i.files.plist()?.is_none());
    let status = i.status()?;
    assert_eq!(status["handoffCount"], 2);
    assert_eq!(status["selectedRevisionId"], OLD.0);
    assert_eq!(status["recorded"]["mode"], "IDLE");
    assert_eq!(
        *s.launch.events.borrow(),
        [
            "start wrv1_old",
            "stop wrv1_old",
            "start wrv1_next",
            "stop wrv1_next",
            "start wrv1_old",
            "stop wrv1_old"
        ]
    );
    Ok(())
}

fn enqueue(db: &mut Ledger) -> Result<()> {
    db.enqueue(
        "work",
        serde_json::from_value(json!({
            "version": 4, "appId":"demo", "revisionId":OLD.0, "workflowId":"work",
            "planId":"plan", "runId":"run", "input":null,
            "steps":[{"kind":"activity","id":"step","activity":"run","invocationId":"inv",
                "attemptId":"att","input":{"kind":"workflow-input"}}],
        }))?,
    )?;
    Ok(())
}

#[test]
fn a_loaded_but_stopped_job_can_restart_to_process_queued_work() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    {
        let (mut db, _lock, epoch) = s.launch.worker.take().unwrap();
        db.drain(epoch)?;
        db.release_worker(epoch)?;
        enqueue(&mut db)?;
    }
    s.launch.stopped.set(true);
    s.apply(&OLD, &["install"])?;
    s.assert_running(&OLD)?;
    assert_eq!(s.installer(&OLD)?.status()?["version"], 0);
    s.apply(&OLD, &["uninstall"])?;
    assert_eq!(s.db(&OLD)?.worker_status()?["ready"], 1);
    Ok(())
}

#[test]
fn transition_to_stopped_is_kickstarted() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    {
        let (db, _lock, epoch) = s.launch.worker.take().unwrap();
        db.drain(epoch)?;
        db.release_worker(epoch)?;
    }
    s.launch.stopped.set(true);
    s.launch.transitions.set(2); // preflight and first start probe
    {
        let mut i = s.installer(&OLD)?;
        i.wait = Duration::from_secs(2);
        i.apply(&s.home.path().join(OLD.0), Request::parse("install", &[])?)?;
    }
    s.assert_running(&OLD)?;
    assert_eq!(s.launch.events.borrow().len(), 2);
    Ok(())
}

#[test]
fn an_interrupted_stop_runs_only_the_revision_needed_to_make_progress() -> Result<()> {
    for (upgrade, queued) in [(false, false), (true, false), (true, true)] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        {
            let (mut db, _lock, epoch) = s.launch.worker.take().unwrap();
            if queued {
                enqueue(&mut db)?;
            }
            db.request_stop(epoch)?;
        }
        if queued {
            // The fake never executes activities. The bounded upgrade must
            // leave the old worker available to finish the queued run.
            let error = s.apply(&NEXT, APPROVED).unwrap_err();
            assert!(format!("{error:#}").contains("did not drain"), "{error:#}");
            s.assert_running(&OLD)?;
        } else if upgrade {
            s.apply(&NEXT, APPROVED)?;
            s.assert_running(&NEXT)?;
        } else {
            s.apply(&OLD, &["install"])?;
            s.assert_running(&OLD)?;
        }
        let expected = if upgrade && !queued {
            "start wrv1_next"
        } else {
            "start wrv1_old"
        };
        assert_eq!(
            *s.launch.events.borrow(),
            ["start wrv1_old", "drain wrv1_old", expected]
        );
    }
    Ok(())
}

#[test]
fn uninstall_fences_a_dead_epoch_before_it_can_dispatch_queued_work() -> Result<()> {
    for mode in ["running", "self-drain", "operator-stop"] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        {
            let (mut db, _lock, epoch) = s.launch.worker.take().unwrap();
            enqueue(&mut db)?;
            match mode {
                "self-drain" => db.drain(epoch)?,
                "operator-stop" => db.request_stop(epoch)?,
                _ => {}
            }
        }
        s.launch.stopped.set(true);
        s.apply(&OLD, &["uninstall"])?;
        assert_eq!(
            *s.launch.events.borrow(),
            ["start wrv1_old", "drain wrv1_old"]
        );
        let status = s.db(&OLD)?.worker_status()?;
        assert_eq!(status["status"], "IDLE");
        assert_eq!(status["ready"], 1);
    }
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    let (db, _still_held, _) = s.launch.worker.take().unwrap();
    drop(db);
    assert!(s.apply(&OLD, &["uninstall"]).is_err());
    assert_eq!(s.db(&OLD)?.worker_status()?["status"], "RUNNING");
    Ok(())
}

#[test]
fn retry_after_a_slow_stop_preserves_intent_until_exit_or_crash() -> Result<()> {
    for (crash, uninstall) in [(false, false), (true, false), (true, true)] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        enqueue(&mut s.db(&OLD)?)?;
        s.launch.slow_stop.set(true);
        let error = s.apply(&OLD, &["uninstall"]).unwrap_err();
        assert!(format!("{error:#}").contains("still draining"), "{error:#}");
        {
            let i = s.installer(&OLD)?;
            assert_eq!(i.status()?["state"], "OPEN");
            assert!(i.files.load()?.pending.unwrap().restart);
        }
        if crash {
            s.launch.worker.take();
        }
        s.launch.slow_stop.set(false);
        if uninstall {
            s.apply(&OLD, &["uninstall"])?;
            assert_eq!(
                *s.launch.events.borrow(),
                ["start wrv1_old", "drain wrv1_old"]
            );
        } else {
            s.apply(&OLD, &["install"])?;
            s.assert_running(&OLD)?;
        }
        assert_eq!(s.db(&OLD)?.worker_status()?["ready"], 1);
        assert!(s.installer(&OLD)?.files.load()?.pending.is_none());
    }
    Ok(())
}

#[test]
fn asynchronous_unlock_lost_bootout_and_dead_managed_epoch() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    s.launch.fail_bootout.set(true);
    let error = s.apply(&NEXT, APPROVED).unwrap_err();
    assert!(
        format!("{error:#}").contains("lost bootout response"),
        "{error:#}"
    );
    s.assert_running(&OLD)?;
    s.launch.fail_bootout.set(false);
    // No release_worker: the previous managed epoch is dead, not IDLE.
    s.launch.worker.take();
    assert!(dead_service(&s.installer(&OLD)?.status()?));
    s.apply(&OLD, &["install"])?;
    s.assert_running(&OLD)?;
    s.launch.hold_lock.set(true);
    {
        let mut i = s.installer(&NEXT)?;
        i.wait = Duration::from_secs(3);
        let args = ["--reset-schedule".into(), "hourly".into()];
        i.apply(
            &s.home.path().join(NEXT.0),
            Request::parse("install", &args)?,
        )?;
    }
    assert_eq!(s.launch.polls.get(), 2);
    s.assert_running(&NEXT)
}

#[test]
fn blocked_work_aborts_before_bootout_and_never_resumes_an_operator_pause() -> Result<()> {
    for uncertain in [false, true] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        let mut db = s.db(&OLD)?;
        db.pause_admission(0)?;
        assert!(s.apply(&NEXT, APPROVED).is_err());
        assert_eq!(s.installer(&OLD)?.status()?["state"], "PAUSED");
        db.resume_admission(1)?;
        enqueue(&mut db)?;
        if uncertain {
            let Work::Attempt(mut session, _) = db.next_work(1, true)? else {
                unreachable!()
            };
            db.abandon(&mut session, now_ms()?)?;
        }
        let error = s.apply(&NEXT, APPROVED).unwrap_err();
        assert!(
            format!("{error:#}").contains(if uncertain {
                "UNCERTAIN"
            } else {
                "did not drain"
            }),
            "{error:#}"
        );
        let status = s.installer(&OLD)?.status()?;
        assert_eq!(status["selectedRevisionId"], OLD.0);
        assert_eq!(status["recorded"]["managedWorkerActive"], true);
        assert_eq!(s.launch.events.borrow().len(), 1);
        s.apply(&OLD, &["uninstall"])?;
        let retained = s.installer(&OLD)?.status()?;
        assert_eq!(retained["quiescence"]["openOrUncertain"], 1);
        assert_eq!(retained["recorded"]["mode"], "IDLE");
    }
    Ok(())
}

const HOUR: u64 = 3_600_000;

fn poll() -> crate::Job {
    crate::Job::new("poll", Value::Null).at(100).every(HOUR)
}

impl Sandbox {
    fn put(&self, rev: &Revision, key: &str, job: crate::Job) -> Result<String> {
        let id = ids::job("demo", key);
        Ok(self.db(rev)?.put_job(None, &id, job)?.id)
    }

    fn job(&self, rev: &Revision, id: &str) -> Result<crate::JobStatus> {
        self.db(rev)?.get_job(None, id)?.context("missing job")
    }

    /// The fake worker only owns the store. Be its scheduler for one job.
    fn work(&self, rev: &Revision, now: u64) -> Result<String> {
        let mut worker = self.launch.worker.borrow_mut();
        let (db, _, epoch) = worker.as_mut().context("no worker")?;
        db.turn_job(rev, self.root.path(), *epoch, now)?;
        let Work::Attempt(mut session, _) = db.next_work(*epoch, true)? else {
            bail!("nothing was due");
        };
        let (result, logs) = (Value::Null, vec![]);
        db.commit(&mut session, Event::Completed { result, logs }, now)?;
        Ok(session.run.name().to_owned())
    }
}

#[test]
fn an_idle_recurring_read_survives_upgrade_and_rollback() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    let id = s.put(&OLD, "page", poll())?;
    assert_eq!(s.work(&OLD, 200)?, format!("{id}-1-1"));
    s.apply(&NEXT, APPROVED)?;
    s.assert_running(&NEXT)?;
    let carried = s.job(&NEXT, &id)?;
    assert_eq!(carried.revision_id, NEXT.0);
    assert_eq!(carried.due_at_unix_ms, Some(200 + HOUR));
    assert_eq!(carried.last_run.unwrap()["revisionId"], OLD.0);
    // Repeating the install changes nothing.
    s.apply(&NEXT, &["install"])?;
    assert!(s.work(&NEXT, 199 + HOUR).is_err());
    assert_eq!(s.work(&NEXT, 200 + HOUR)?, format!("{id}-2-1"));
    s.apply(&OLD, APPROVED)?;
    s.assert_running(&OLD)?;
    assert_eq!(s.work(&OLD, 200 + 2 * HOUR)?, format!("{id}-3-1"));
    assert_eq!(s.job(&OLD, &id)?.occurrence, 3);
    Ok(())
}

#[test]
fn a_runtime_job_that_cant_go_on_stops_an_upgrade_before_pause_or_bootout() -> Result<()> {
    let gone = crate::Job::new("gone", Value::Null).at(100).every(HOUR);
    let once = crate::Job::new("poll", Value::Null).at(100);
    for (job, reason) in [(gone, "unknown activity gone"), (once, "one-shot")] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        s.put(&OLD, "page", poll())?;
        let id = s.put(&OLD, "other", job)?;
        let error = format!("{:#}", s.apply(&NEXT, APPROVED).unwrap_err());
        for part in [reason, &id, "remove-job", OLD.0] {
            assert!(error.contains(part), "{part}: {error}");
        }
        let status = s.installer(&NEXT)?.status()?;
        assert_eq!(status["version"], 0);
        assert_eq!(status["quiescence"]["scheduledJobs"], 2);
        assert_eq!(status["quiescence"]["blockedJobs"], 1);
        assert_eq!(s.launch.events.borrow().len(), 1);
        // It doesn't concern an install of the selected revision.
        s.apply(&OLD, &["install"])?;
        s.db(&OLD)?.remove_job_id(&id)?;
        s.apply(&NEXT, APPROVED)?;
        s.assert_running(&NEXT)?;
    }
    Ok(())
}

#[test]
fn a_job_that_appears_during_an_upgrade_restores_the_old_worker() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    {
        let i = s.installer(&NEXT)?;
        let reviewed = i.status()?;
        s.put(&OLD, "other", crate::Job::new("poll", Value::Null))?;
        let args = ["--reset-schedule".into(), "hourly".into()];
        let source = s.home.path().join(NEXT.0);
        let error = i.apply_at(&source, Request::parse("install", &args)?, &reviewed);
        assert!(format!("{:#}", error.unwrap_err()).contains("one-shot"));
        let status = i.status()?;
        assert_eq!(status["state"], "OPEN");
        assert_eq!(status["selectedRevisionId"], OLD.0);
    }
    s.assert_running(&OLD)?;
    // Its worker is still there to finish that job, so a retry goes through.
    s.work(&OLD, now_ms()?)?;
    s.apply(&NEXT, APPROVED)?;
    s.assert_running(&NEXT)
}

#[test]
fn failed_handoff_restores_the_old_job_and_bootstrap_failure_keeps_the_new_selection() -> Result<()>
{
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    let db = s.db(&OLD)?;
    db.0.execute_batch("CREATE TRIGGER refuse BEFORE INSERT ON schedule_binding BEGIN SELECT RAISE(ABORT, 'refused handoff'); END;")?;
    let error = s.apply(&NEXT, APPROVED).unwrap_err();
    assert!(
        format!("{error:#}").contains("refused handoff"),
        "{error:#}"
    );
    s.assert_running(&OLD)?;
    db.0.execute_batch("DROP TRIGGER refuse")?;
    s.launch.fail_bootstrap.set(true);
    let error = s.apply(&NEXT, APPROVED).unwrap_err();
    assert!(
        format!("{error:#}").contains("bootstrap refused"),
        "{error:#}"
    );
    assert_eq!(s.installer(&NEXT)?.status()?["selectedRevisionId"], NEXT.0);
    s.launch.fail_bootstrap.set(false);
    s.launch.wrong_pid.set(true);
    assert!(s.apply(&NEXT, &["install"]).is_err());
    assert!(s.apply(&OLD, APPROVED).is_err());
    s.launch.wrong_pid.set(false);
    s.apply(&NEXT, &["install"])?;
    s.assert_running(&NEXT)?;
    Ok(())
}

#[test]
fn interrupted_before_or_after_commit_recovers_in_the_correct_direction() -> Result<()> {
    for (committed, manual_resume) in [(false, false), (false, true), (true, false)] {
        let s = Sandbox::new()?;
        s.apply(&OLD, &["install"])?;
        {
            let i = s.installer(&NEXT)?;
            let mut state = i.files.load()?;
            assert!(s.installer(&OLD).is_err(), "second installer");
            let next = i.files.candidate(&NEXT, &s.home.path().join(NEXT.0))?;
            if committed {
                i.change(&mut state, Some(next), &["hourly".into()], &i.status()?)?;
            } else {
                s.db(&OLD)?.pause(0, Some(&i.files.label))?;
                s.launch.bootout(&i.files)?;
                state.pending = Some(Pending {
                    version: 2,
                    next: Some(next),
                    reset: vec!["hourly".into()],
                    restart: true,
                });
                i.files.save(&state)?;
                i.files.remove(state.current.as_ref().unwrap())?;
            }
            assert!(i.files.plist()?.is_none());
        }
        if manual_resume {
            s.db(&OLD)?.resume_admission(1)?;
        }
        s.apply(&NEXT, APPROVED)?;
        s.assert_running(&NEXT)?;
        assert_eq!(s.installer(&NEXT)?.status()?["handoffCount"], 1);
        assert_eq!(
            s.launch.events.borrow().len(),
            if committed { 3 } else { 5 }
        );
    }
    Ok(())
}

#[test]
fn interruption_before_bootout_accepts_the_still_verified_worker() -> Result<()> {
    let s = Sandbox::new()?;
    s.apply(&OLD, &["install"])?;
    {
        let i = s.installer(&NEXT)?;
        let mut state = i.files.load()?;
        s.db(&OLD)?.pause(0, Some(&i.files.label))?;
        state.pending = Some(Pending {
            version: 2,
            next: Some(i.files.candidate(&NEXT, &s.home.path().join(NEXT.0))?),
            reset: vec!["hourly".into()],
            restart: true,
        });
        i.files.save(&state)?;
    }
    s.apply(&NEXT, APPROVED)?;
    s.assert_running(&NEXT)?;
    assert_eq!(
        *s.launch.events.borrow(),
        ["start wrv1_old", "stop wrv1_old", "start wrv1_next"]
    );
    Ok(())
}

#[test]
fn adoption_is_explicit_and_modified_files_and_foreign_owners_are_refused() -> Result<()> {
    let s = Sandbox::new()?;
    let old = manual_job(&s)?;
    let mut db = Ledger::open_with_identity(s.root.path(), true, OLD.identity(), true)?;
    let path = s.installer(&OLD)?.files.plist;
    assert!(s.apply(&NEXT, APPROVED).is_err());
    let args = [
        "install",
        "--adopt",
        old.to_str().unwrap(),
        "--reset-schedule",
        "hourly",
    ];
    let manual = db.acquire_worker(None)?;
    assert!(s.apply(&NEXT, &args).is_err());
    assert!(s.installer(&OLD)?.files.load()?.current.is_none());
    db.drain(manual)?;
    db.release_worker(manual)?;
    s.apply(&NEXT, &args)?;
    s.apply(&NEXT, &args)?;
    let alias = s.home.path().join("alias");
    symlink(&old, &alias)?;
    let mut changed = args;
    changed[2] = alias.to_str().unwrap();
    assert!(s.apply(&NEXT, &changed).is_err());
    assert!(s.apply(&NEXT, APPROVED).is_err());
    assert!(s.apply(&NEXT, &args[..3]).is_err());
    assert!(s.apply(&NEXT, &["uninstall", "--adopt", "/wrong"]).is_err());
    let foreign = tempfile::tempdir()?;
    fs::set_permissions(foreign.path(), fs::Permissions::from_mode(0o700))?;
    let other = Installer::open(&NEXT, s.home.path(), foreign.path(), &s.launch)?;
    assert!(
        other
            .apply(&old, Request::parse("uninstall", &[])?)
            .is_err()
    );
    drop(other);
    fs::write(&path, "foreign")?;
    assert!(s.apply(&NEXT, &["uninstall"]).is_err());
    assert_eq!(fs::read_to_string(&path)?, "foreign");
    fs::remove_file(&path)?;
    symlink(&old, &path)?;
    assert!(s.apply(&OLD, APPROVED).is_err());
    assert_eq!(fs::read_to_string(&old)?, OLD.0);
    assert_eq!(s.launch.events.borrow().len(), 1);
    Ok(())
}

fn manual_job(s: &Sandbox) -> Result<PathBuf> {
    let old = s.home.path().join(OLD.0).canonicalize()?;
    let i = s.installer(&OLD)?;
    let definition =
        crate::service::render(&OLD, &i.files.root, &old, crate::service::Manager::Launchd)?;
    s.launch.legacy.replace(definition.clone());
    fs::write(&i.files.plist, &definition)?;
    Ok(old)
}

#[test]
fn adoption_requires_a_held_matching_or_genuinely_empty_legacy_lock() -> Result<()> {
    for witness in ["empty", "matching", "wrong pid", "wrong epoch", "unheld"] {
        let s = Sandbox::new()?;
        let old = manual_job(&s)?;
        let mut db = Ledger::open_with_identity(s.root.path(), true, OLD.identity(), true)?;
        let lock = Service::claim_for(s.root.path(), "demo")?;
        let epoch = db.acquire(None, Some(&lock))?;
        match witness {
            "wrong epoch" => lock.ready(epoch + 1)?,
            "wrong pid" | "matching" => lock.ready(epoch)?,
            "unheld" => lock.lock.unlock()?,
            _ => {}
        }
        s.launch.wrong_pid.set(witness == "wrong pid");
        s.launch.worker.replace(Some((db, lock, epoch)));
        let args = ["uninstall", "--adopt", old.to_str().unwrap()];
        if matches!(witness, "empty" | "matching") {
            assert_eq!(s.apply(&NEXT, &args)?["installed"], false);
            assert!(s.installer(&OLD)?.files.plist()?.is_none());
            assert!(old.exists());
            assert_eq!(s.db(&OLD)?.worker_status()?["status"], "IDLE");
        } else {
            assert!(s.apply(&NEXT, &args).is_err());
            assert!(
                s.apply(&OLD, &["install", "--adopt", old.to_str().unwrap()])
                    .is_err()
            );
            let i = s.installer(&OLD)?;
            assert_eq!(i.status()?["version"], 0);
            assert!(i.files.load()?.current.is_none());
            assert!(i.files.plist()?.is_some());
            assert!(s.launch.events.borrow().is_empty());
        }
    }
    Ok(())
}

struct Config {
    environment: crate::Environment,
    health: crate::HostHealth,
}

impl Host for Config {
    fn identity(&self) -> Identity {
        OLD.identity()
    }
    fn environment(&self) -> &crate::Environment {
        &self.environment
    }
    fn health(&self, _: &Path) -> crate::HostHealth {
        self.health.clone()
    }
    fn prepare(&self, _: &str, _: Start) -> Result<Run> {
        unreachable!()
    }
    fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
        unreachable!()
    }
    fn evidence(&self, _: &Path) -> Result<Value> {
        unreachable!()
    }
}

#[test]
fn invalid_preflight_or_rebuild_cannot_occupy_a_revision_name() -> Result<()> {
    let s = Sandbox::new()?;
    let i = s.installer(&OLD)?;
    let source = s.home.path().join(OLD.0);
    let copy = i.files.copy_path(OLD.0)?;
    for health in [
        crate::HostHealth {
            program_intact: Some(false),
            ..Default::default()
        },
        crate::HostHealth {
            disk_space_ok: Some(false),
            ..Default::default()
        },
        crate::HostHealth {
            missing_environment: vec!["DEMO_TOKEN".into()],
            ..Default::default()
        },
    ] {
        let config = Config {
            health,
            environment: Default::default(),
        };
        assert!(i.files.candidate(&config, &source).is_err());
        assert!(!copy.exists());
    }
    let hash = files::digest(fs::File::open(&source)?)?;
    assert!(
        i.files
            .stage(&source, OLD.0, &hash, || bail!("rebuilt"))
            .is_err()
    );
    assert!(!copy.exists());
    Ok(())
}

#[test]
fn declared_settings_are_refreshed_without_persisting_secrets() -> Result<()> {
    const CHILD: &str = "WHARFIE_INSTALL_TEST_SETTINGS";
    if env::var_os(CHILD).is_none() {
        let status = std::process::Command::new(env::current_exe()?)
            .args(["--exact", "service::install::tests::declared_settings_are_refreshed_without_persisting_secrets"])
            .env(CHILD, "1").env("DEMO_ONE", "one & two").env("DEMO_TWO", "next")
            .env("DEMO_SECRET", "sentinel").env("DEMO_MODE", "fast").env("DEMO_BROKEN", "")
            .status()?;
        ensure!(status.success(), "settings child failed");
        return Ok(());
    }
    let s = Sandbox::new()?;
    let old = manual_job(&s)?;
    Ledger::open_with_identity(s.root.path(), true, OLD.identity(), true)?;
    let adopt = ["--adopt".into(), old.to_string_lossy().into_owned()];
    for (name, expected) in [("DEMO_ONE", "one &amp; two"), ("DEMO_TWO", "next")] {
        let config = Config {
            environment: serde_json::from_value(json!({
                "pass":[name], "optional":["DEMO_MODE", "DEMO_ABSENT"], "secret":["DEMO_SECRET"],
            }))?,
            health: Default::default(),
        };
        let i = Installer::open(&config, s.home.path(), s.root.path(), &s.launch)?;
        let apply = |args: &[String]| i.apply(&old, Request::parse("install", args)?);
        let receipt = if name == "DEMO_ONE" {
            let receipt = apply(&adopt)?;
            assert_eq!(apply(&adopt)?, receipt);
            let (db, _lock, epoch) = s.launch.worker.take().unwrap();
            db.request_stop(epoch)?;
            receipt
        } else {
            assert!(apply(&adopt).is_err(), "changed settings aren't a retry");
            let receipt = apply(&[])?;
            assert!(apply(&adopt).is_err(), "refresh must retire old adoption");
            assert_eq!(
                *s.launch.events.borrow(),
                ["start wrv1_old", "drain wrv1_old", "start wrv1_old"]
            );
            receipt
        };
        let plist = i.files.plist()?.unwrap();
        assert!(plist.contains(expected));
        assert!(plist.contains("<key>DEMO_MODE</key><string>fast</string>"));
        assert!(!plist.contains("DEMO_ABSENT"));
        let state = serde_json::to_string(&i.files.load()?)?;
        for text in [plist, state, receipt.to_string()] {
            assert!(!text.contains("sentinel"));
            assert!(!text.contains("DEMO_SECRET"));
        }
    }
    assert_eq!(s.installer(&OLD)?.status()?["handoffCount"], 0);

    // An optional setting is absent or usable. Don't install a broken one,
    // and don't leave it out silently either.
    let broken = Config {
        environment: serde_json::from_value(json!({"optional":["DEMO_BROKEN"]}))?,
        health: Default::default(),
    };
    let i = Installer::open(&broken, s.home.path(), s.root.path(), &s.launch)?;
    let before = (i.files.plist()?, i.status()?["version"].clone());
    let error = i.apply(&old, Request::parse("install", &[])?).unwrap_err();
    assert!(format!("{error:#}").contains("DEMO_BROKEN"));
    assert_eq!((i.files.plist()?, i.status()?["version"].clone()), before);
    drop(i);

    s.apply(&NEXT, APPROVED)?;
    s.apply(&OLD, APPROVED)?;
    s.apply(&OLD, APPROVED)?;
    let config = Config {
        environment: serde_json::from_value(json!({"pass":["DEMO_TWO"]}))?,
        health: Default::default(),
    };
    let i = Installer::open(&config, s.home.path(), s.root.path(), &s.launch)?;
    let reset = ["--reset-schedule".into(), "hourly".into()];
    let before = i.status()?["version"].clone();
    assert!(i.apply(&old, Request::parse("install", &reset)?).is_err());
    assert_eq!(i.status()?["version"], before);
    i.apply(&old, Request::parse("install", &[])?)?;
    assert!(i.apply(&old, Request::parse("install", &reset)?).is_err());
    Ok(())
}
