//! What only systemd can get wrong: a unit that is loaded, enabled and on disk
//! independently of each other, and a manager that isn't always there.
use super::*;
use crate::service::install::systemd::Tools;
use std::{os::unix::process::ExitStatusExt, process::ExitStatus};

/// What goes wrong at the nth change since the login was new.
#[derive(Clone, Copy, Debug)]
enum Fault {
    Refused,
    /// The change happens, but its command seems to hang.
    LostReply,
    /// The user manager is gone, for questions too.
    Gone,
}

/// Answers `systemctl --user` for the same worker. Like the real manager it
/// runs what it last loaded, whatever is on disk by now.
#[derive(Default)]
pub(super) struct Login {
    fake: Rc<Fake>,
    root: PathBuf,
    unit: PathBuf,
    pub loaded: RefCell<Option<String>>,
    pub enabled: Cell<bool>,
    failed: Cell<bool>,
    /// How many reloads until the manager reads the unit directory.
    unread: Cell<usize>,
    overridden: Cell<bool>,
    lingering: Cell<Option<&'static str>>,
    changes: RefCell<Vec<String>>,
    fault: Cell<Option<(Fault, usize)>>,
}

impl Login {
    pub fn new(fake: Rc<Fake>, home: &Path, root: &Path) -> Result<Self> {
        let home = home.canonicalize()?;
        Ok(Self {
            fake,
            root: root.canonicalize()?,
            unit: home.join(".config/systemd/user/io.wharfie.demo.service"),
            ..Default::default()
        })
    }

    fn on_disk(&self) -> Option<String> {
        fs::read_to_string(&self.unit).ok()
    }

    pub fn reload(&self) {
        let unit = self.on_disk();
        assert!(
            unit.is_some() || self.fake.worker.borrow().is_none(),
            "removed the unit of a running service"
        );
        self.loaded.replace(unit);
        self.unread.set(self.unread.get().saturating_sub(1));
    }

    fn command(&self) -> Option<(String, String)> {
        let loaded = self.loaded.borrow();
        let line = loaded.as_ref()?.lines().find_map(|line| {
            line.strip_prefix("ExecStart=\"")?
                .split_once("\" wharfie service run --revision ")
        })?;
        Some((line.0.into(), line.1.into()))
    }

    fn show(&self) -> Result<String> {
        let state = match self.fake.poll()? {
            Loaded::Running(pid) => ("active", "running", pid),
            Loaded::Transition => ("activating", "auto-restart", 0),
            _ if self.failed.get() => ("failed", "failed", 0),
            _ => ("inactive", "dead", 0),
        };
        let Some((program, revision)) = self.command() else {
            return Ok(format!(
                "LoadState=not-found\nActiveState={}\nSubState={}\nMainPID=0\nFragmentPath=\nUnitFileState=\nNeedDaemonReload=no\n",
                state.0, state.1
            ));
        };
        let program = if self.overridden.get() {
            "/bin/sh".into()
        } else {
            program
        };
        Ok(format!(
            "LoadState=loaded\nActiveState={}\nSubState={}\nMainPID={}\nFragmentPath={}\nUnitFileState={}\nNeedDaemonReload={}\nExecStart={{ path={program} ; argv[]={program} wharfie service run --revision {revision} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }}\n",
            state.0,
            state.1,
            state.2,
            self.unit.display(),
            if self.enabled.get() {
                "enabled"
            } else {
                "disabled"
            },
            if *self.loaded.borrow() == self.on_disk() {
                "no"
            } else {
                "yes"
            },
        ))
    }

    fn change(&self, arguments: &[&str]) -> Result<()> {
        const UNIT: &str = "io.wharfie.demo.service";
        match arguments {
            ["daemon-reload"] => self.reload(),
            ["enable", UNIT] => {
                ensure!(self.on_disk().is_some(), "no unit to enable");
                self.enabled.set(true);
            }
            ["disable", UNIT] => self.enabled.set(false),
            ["reset-failed", UNIT] => ensure!(self.failed.replace(false), "not failed"),
            ["stop", "--no-block", UNIT] => {
                assert!(!self.enabled.get(), "a new login would start it again");
                if self.fake.worker.borrow().is_some() || self.fake.stopped.get() {
                    self.fake.stop(&self.root)?;
                }
            }
            ["start", UNIT] => {
                assert!(self.enabled.get(), "a new login would not start it");
                assert_eq!(*self.loaded.borrow(), self.on_disk(), "stale unit");
                assert!(!self.failed.get(), "earlier failures count");
                self.fake.stopped.set(false);
                self.fake
                    .start(&self.root, &self.command().context("no unit to start")?.1)?;
            }
            _ => panic!("unexpected systemctl --user {arguments:?}"),
        }
        Ok(())
    }
}

impl Tools for Rc<Login> {
    fn run(&self, name: &str, arguments: &[&str], _: Duration) -> Option<(ExitStatus, String)> {
        let reply = |result: Result<String>| match result {
            Ok(report) => Some((ExitStatus::from_raw(0), report)),
            Err(_) => Some((ExitStatus::from_raw(1 << 8), String::new())),
        };
        if name == "loginctl" {
            let lingering = self.lingering.get().unwrap_or("yes");
            return reply(Ok(format!("Linger={lingering}\n")));
        }
        assert_eq!((name, arguments[0]), ("systemctl", "--user"));
        let gone = |changes| matches!(self.fault.get(), Some((Fault::Gone, at)) if at <= changes);
        if arguments[1] == "--no-pager" {
            assert_eq!(arguments[2], "show");
            assert!(!arguments.iter().any(|a| a.contains("Environment")));
            if gone(self.changes.borrow().len()) {
                return reply(Err(anyhow::anyhow!("no manager")));
            }
            return reply(match arguments[3] {
                "--property=Version" => Ok("Version=257\n".into()),
                "--property=UnitPath" if self.unread.get() > 0 => Ok("UnitPath=/etc\n".into()),
                "--property=UnitPath" => Ok(format!(
                    "UnitPath=/etc \"{}\"\n",
                    self.unit.parent().unwrap().display()
                )),
                _ => self.show(),
            });
        }
        self.changes.borrow_mut().push(arguments[2..].join(" "));
        let changes = self.changes.borrow().len();
        match self.fault.get() {
            _ if gone(changes) => reply(Err(anyhow::anyhow!("no manager"))),
            Some((Fault::Refused, at)) if at == changes => reply(Err(anyhow::anyhow!("refused"))),
            Some((Fault::LostReply, at)) if at == changes => {
                let _ = self.change(&arguments[2..]);
                None
            }
            _ => reply(self.change(&arguments[2..]).map(|()| String::new())),
        }
    }
}

/// Only the caller's own renderer is not a program of systemd.
pub(super) struct Unit(pub Systemd, pub Rc<Fake>);

impl Supervisor for Unit {
    fn manager(&self) -> Manager {
        self.0.manager()
    }
    fn prepare(&self, files: &Files) -> Result<()> {
        self.0.prepare(files)
    }
    fn advice(&self) -> Option<String> {
        self.0.advice()
    }
    fn inspect(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded> {
        self.0.inspect(files, expected)
    }
    fn published(&self, files: &Files) -> Result<()> {
        self.0.published(files)
    }
    fn removed(&self, files: &Files) -> Result<()> {
        self.0.removed(files)
    }
    fn bootout(&self, files: &Files) -> Result<()> {
        self.0.bootout(files)
    }
    fn bootstrap(&self, files: &Files, job: &Job) -> Result<()> {
        self.0.bootstrap(files, job)
    }
    fn kickstart(&self, files: &Files, job: &Job) -> Result<()> {
        self.0.kickstart(files, job)
    }
    fn legacy(&self, _: &Files, _: &Path) -> Result<String> {
        Ok(self.1.legacy.borrow().clone())
    }
}

fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn an_installation_is_private_enabled_and_within_the_users_own_directories() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    let receipt = s.apply(&OLD, &["install"])?;
    let home = s.home.path().canonicalize()?;
    let dir = home.join(".local/share/wharfie/io.wharfie.demo");
    assert_eq!(receipt["label"], "io.wharfie.demo");
    assert_eq!(receipt["executable"], dir.join(OLD.0).display().to_string());
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&dir.join(OLD.0)), 0o700);
    assert_eq!(mode(&dir.join("state.json")), 0o600);
    assert_eq!(mode(&s.login.unit), 0o600);
    assert_eq!(mode(s.login.unit.parent().unwrap()), 0o700);
    assert!(!home.join("Library").exists());
    let unit = "io.wharfie.demo.service";
    let publish = ["daemon-reload".into(), format!("enable {unit}")];
    let start = [&publish[..], &publish, &[format!("start {unit}")]].concat();
    assert_eq!(*s.login.changes.borrow(), start);

    s.login.changes.take();
    s.apply(&OLD, &["uninstall"])?;
    let stop = [
        format!("disable {unit}"),
        format!("stop --no-block {unit}"),
        "daemon-reload".into(),
    ];
    assert_eq!(*s.login.changes.borrow(), stop);
    assert!(!s.login.unit.exists() && s.login.loaded.borrow().is_none());
    assert!(dir.join(OLD.0).exists());
    Ok(())
}

/// Run a command with one fault after another until it no longer meets any.
fn sweep(
    first: &[&str],
    command: (&Revision, &[&str]),
    check: impl Fn(&Sandbox) -> Result<()>,
) -> Result<()> {
    for fault in [Fault::Refused, Fault::LostReply, Fault::Gone] {
        for step in 1.. {
            assert!(step < 30, "the command never ends");
            let s = Sandbox::new(Manager::Systemd)?;
            if !first.is_empty() {
                s.apply(&OLD, first)?;
            }
            let at = s.login.changes.borrow().len() + step;
            s.login.fault.set(Some((fault, at)));
            let result = s.apply(command.0, command.1);
            let met = s.login.changes.borrow().len() >= at;
            let case = format!("{fault:?} at {step}: {:?}", s.login.changes.borrow());
            assert!(met || result.is_ok(), "{case}: {result:?}");

            // The installer never leaves its own pause behind. Before the
            // handoff, one failure can't take the old worker away either.
            let status = s.installer(command.0)?.status()?;
            assert_eq!(status["state"], "OPEN", "{case}");
            if result.is_err() && !first.is_empty() && !matches!(fault, Fault::Gone) {
                let selected = &status["selectedRevisionId"];
                if s.installer(&OLD)?.files.published()?.is_some() && *selected == OLD.0 {
                    s.assert_running(&OLD).with_context(|| case.clone())?;
                }
            }
            s.login.fault.set(None);
            s.apply(command.0, command.1)
                .with_context(|| format!("{case}: after {result:?}"))?;
            check(&s).with_context(|| case.clone())?;
            assert!(s.installer(command.0)?.files.load()?.pending.is_none());
            if !met {
                break;
            }
        }
    }
    Ok(())
}

#[test]
fn any_failed_or_lost_command_of_an_installation_can_be_repeated() -> Result<()> {
    sweep(&[], (&OLD, &["install"]), |s| {
        assert_eq!(s.installer(&OLD)?.status()?["handoffCount"], 0);
        s.assert_running(&OLD)
    })
}

#[test]
fn any_failed_or_lost_command_of_an_upgrade_is_undone_or_finished() -> Result<()> {
    sweep(&["install"], (&NEXT, APPROVED), |s| {
        let i = s.installer(&NEXT)?;
        assert_eq!(i.status()?["handoffCount"], 1);
        assert_eq!(i.files.load()?.previous, Some(i.files.copy_path(OLD.0)?));
        drop(i);
        s.assert_running(&NEXT)
    })
}

#[test]
fn any_failed_or_lost_command_of_a_removal_can_be_repeated() -> Result<()> {
    sweep(&["install"], (&OLD, &["uninstall"]), |s| {
        assert!(!s.login.unit.exists());
        assert!(!s.login.enabled.get());
        assert!(s.login.loaded.borrow().is_none());
        assert!(s.launch.worker.borrow().is_none());
        let status = s.installer(&OLD)?.status()?;
        assert_eq!(status["selectedRevisionId"], OLD.0);
        assert_eq!(status["recorded"]["mode"], "IDLE");
        Ok(())
    })
}

#[test]
fn installing_again_enables_a_unit_without_touching_its_worker() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    s.apply(&OLD, &["install"])?;
    s.login.enabled.set(false);
    // An override can have changed since the last reload, too.
    let old = format!("{}# Changed since.\n", s.login.on_disk().unwrap());
    s.login.loaded.replace(Some(old));
    s.apply(&OLD, &["install"])?;
    s.assert_running(&OLD)?;
    assert_eq!(*s.launch.events.borrow(), ["start wrv1_old"]);
    Ok(())
}

#[test]
fn an_undone_upgrade_leaves_a_stopped_worker_stopped_but_enabled() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    s.apply(&OLD, &["install"])?;
    let (db, _lock, epoch) = s.launch.worker.take().unwrap();
    db.drain(epoch)?;
    db.release_worker(epoch)?;
    drop(_lock);
    s.launch.stopped.set(true);
    db.0.execute_batch("CREATE TRIGGER refuse BEFORE INSERT ON schedule_binding BEGIN SELECT RAISE(ABORT, 'refused handoff'); END;")?;
    assert!(s.apply(&NEXT, APPROVED).is_err());
    assert!(s.login.enabled.get());
    assert_eq!(*s.login.loaded.borrow(), s.login.on_disk());
    assert!(s.launch.worker.borrow().is_none());
    db.0.execute_batch("DROP TRIGGER refuse")?;
    s.apply(&NEXT, APPROVED)?;
    s.assert_running(&NEXT)
}

#[test]
fn earlier_crashes_do_not_refuse_a_start() -> Result<()> {
    for args in [&["install"][..], &["uninstall"]] {
        let s = Sandbox::new(Manager::Systemd)?;
        s.apply(&OLD, &["install"])?;
        s.launch.worker.take();
        s.login.failed.set(true);
        s.apply(&OLD, args)?;
        assert!(!s.login.failed.get());
    }
    Ok(())
}

#[test]
fn a_foreign_unit_or_command_is_refused_before_any_change() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    // Loaded from another directory: there is no file where ours would be.
    let foreign = "ExecStart=\"/bin/true\" wharfie service run --revision wrv1_old";
    s.login.loaded.replace(Some(foreign.into()));
    let error = s.apply(&OLD, &["install"]).unwrap_err();
    assert!(format!("{error:#}").contains("already in use"), "{error:#}");
    assert!(s.login.changes.borrow().is_empty() && !s.login.unit.exists());

    s.login.loaded.take();
    s.apply(&OLD, &["install"])?;
    s.login.overridden.set(true);
    let before = s.login.changes.borrow().len();
    let error = s.apply(&NEXT, APPROVED).unwrap_err();
    let error = format!("{error:#}");
    assert!(error.contains("override of ExecStart"), "{error}");
    assert_eq!(s.login.changes.borrow().len(), before);
    assert_eq!(s.installer(&OLD)?.status()?["version"], 0);
    Ok(())
}

/// The next revision, with a trigger that only a macOS worker can serve.
struct AtLogin;

impl Host for AtLogin {
    fn identity(&self) -> Identity {
        NEXT.identity()
    }
    fn triggers(&self) -> Result<Triggers> {
        let mut triggers = NEXT.triggers()?;
        triggers.schedules[0].run_at_login = true;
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

#[test]
fn a_revision_that_cannot_start_on_linux_is_refused_before_a_handoff() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    s.apply(&OLD, &["install"])?;
    let source = s.home.path().join(NEXT.0);
    let reset = ["--reset-schedule".into(), "hourly".into()];
    {
        let i = Installer::open(&AtLogin, s.home.path(), s.root.path(), s.manager.as_ref())?;
        let error = i
            .apply(&source, Request::parse("install", &reset)?)
            .unwrap_err();
        assert!(error.to_string().contains("runAtLogin"), "{error:#}");
        assert_eq!(i.status()?["version"], 0);
    }
    s.assert_running(&OLD)?;
    assert_eq!(s.launch.events.borrow().len(), 1);
    Ok(())
}

#[test]
fn a_worker_of_another_unit_must_be_stopped_first() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    let mut db = Ledger::open_with_identity(s.root.path(), true, OLD.identity(), true)?;
    let lock = Service::claim_for(s.root.path(), "demo")?;
    let epoch = db.acquire(None, Some(&lock))?;
    let error = s.apply(&OLD, &["install"]).unwrap_err();
    assert!(
        format!("{error:#}").contains("stop the current worker"),
        "{error:#}"
    );
    assert!(!s.login.unit.exists());
    db.drain(epoch)?;
    db.release_worker(epoch)?;
    drop(lock);
    s.apply(&OLD, &["install"])?;
    s.assert_running(&OLD)
}

#[test]
fn the_manager_must_read_a_unit_directory_no_one_else_can_change() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    s.login.unread.set(2);
    let error = s.apply(&OLD, &["install"]).unwrap_err();
    assert!(error.to_string().contains("doesn't read"), "{error:#}");
    assert!(!s.login.unit.exists());
    // It overlooked the directory when that was new.
    s.login.unread.set(1);
    s.apply(&OLD, &["install"])?;
    let config = s.home.path().join(".config");
    fs::set_permissions(&config, fs::Permissions::from_mode(0o775))?;
    let error = s.apply(&OLD, &["install"]).unwrap_err().to_string();
    assert!(error.contains("no one else can write to"), "{error}");
    assert!(error.contains(".config"), "{error}");
    Ok(())
}

#[test]
fn missing_lingering_does_not_prevent_an_installation() -> Result<()> {
    let s = Sandbox::new(Manager::Systemd)?;
    s.login.lingering.set(Some("no"));
    assert!(s.manager.advice().is_some());
    s.apply(&OLD, &["install"])?;
    s.assert_running(&OLD)
}
