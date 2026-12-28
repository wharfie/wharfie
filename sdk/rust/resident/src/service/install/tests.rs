//! Real admission, schedule, presence and service locks. No launchctl, GUI,
//! subprocess, signal, system folder or actual service.
use super::*;
use crate::{
    Runner, Start, Triggers,
    calendar::Calendar,
    ledger::{Request as Run, Work},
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

#[derive(Default)]
struct Fake {
    worker: RefCell<Option<(Ledger, Service, i64)>>,
    events: RefCell<Vec<String>>,
    fail_bootstrap: Cell<bool>,
    wrong_pid: Cell<bool>,
    legacy: RefCell<String>,
}

impl Launchd for Fake {
    fn inspect(&self, _: &Files, job: Option<&Job>) -> Result<Loaded> {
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
        let (db, _lock, epoch) = self.worker.take().context("double bootout")?;
        let status = admission::admission_status(&files.root, &db.1, &[], now_ms()?)?;
        assert_eq!(status["state"], "PAUSED");
        assert_eq!(status["quiescence"]["runsQuiescent"], true);
        db.drain(epoch)?;
        db.release_worker(epoch)?;
        self.events
            .borrow_mut()
            .push(format!("stop {}", db.1.revision_id));
        Ok(())
    }
    fn bootstrap(&self, files: &Files, job: &Job) -> Result<()> {
        ensure!(!self.fail_bootstrap.get(), "bootstrap refused");
        assert!(self.worker.borrow().is_none(), "overlapping login jobs");
        files.require(Some(job))?;
        let host = if job.revision == OLD.0 { OLD } else { NEXT };
        let mut db = Ledger::open_with_identity(&files.root, false, host.identity(), true)?;
        let service = Service::claim_for(&files.root, "demo")?;
        let epoch = db.acquire(None, Some(&service))?;
        db.bind_schedules(epoch, &host.triggers()?.schedules, now_ms()?)?;
        service.ready(epoch)?;
        self.events
            .borrow_mut()
            .push(format!("start {}", job.revision));
        self.worker.replace(Some((db, service, epoch)));
        Ok(())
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
        db.enqueue(
            "work",
            serde_json::from_value(json!({
                "version": 4, "appId":"demo", "revisionId":OLD.0, "workflowId":"work",
                "planId":"plan", "runId":"run", "input":null,
                "steps":[{"kind":"activity","id":"step","activity":"run","invocationId":"inv",
                    "attemptId":"att","input":{"kind":"workflow-input"}}],
            }))?,
        )?;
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
    }
    let blocked = json!({"quiescence":{"scheduledJobs":2,"uncertain":0,"runsQuiescent":true,"readyForHandoff":false}});
    assert!(
        drainable(&blocked)
            .unwrap_err()
            .to_string()
            .contains("scheduledJobs=2")
    );
    Ok(())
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
    for committed in [false, true] {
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
                });
                i.files.save(&state)?;
                i.files.remove(state.current.as_ref().unwrap())?;
            }
            assert!(i.files.plist()?.is_none());
        }
        let selected = if committed { NEXT } else { OLD };
        s.apply(&selected, if committed { APPROVED } else { &["install"] })?;
        s.assert_running(&selected)?;
        assert_eq!(
            s.installer(&selected)?.status()?["handoffCount"],
            u64::from(committed)
        );
    }
    Ok(())
}

#[test]
fn adoption_is_explicit_and_modified_files_and_foreign_owners_are_refused() -> Result<()> {
    let s = Sandbox::new()?;
    let old = s.home.path().join(OLD.0).canonicalize()?;
    let mut db = Ledger::open_with_identity(s.root.path(), true, OLD.identity(), true)?;
    let path = s.installer(&OLD)?.files.plist;
    let legacy =
        crate::service::render(&OLD, s.root.path(), &old, crate::service::Manager::Launchd)?;
    s.launch.legacy.replace(legacy.clone());
    fs::write(&path, &legacy)?;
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
    db.drain(manual)?;
    db.release_worker(manual)?;
    s.apply(&NEXT, &args)?;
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
