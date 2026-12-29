//! The only interface to systemd. It asks the manager of this user, never the
//! system's, and lingering stays the operator's decision. Never ask for the
//! environment of a unit: an override can put credentials there.
use super::{Files, Job, Loaded, Supervisor, WAIT};
use crate::{login, service::Manager};
use anyhow::{Context, Result, ensure};
use std::{
    env,
    ffi::OsString,
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::ExitStatus,
    time::Duration,
};

const NO_MANAGER: &str = "no systemd user manager for this account; log in directly instead of with su or sudo, or have an administrator run `loginctl enable-linger` for it";

/// Programs of systemd, by name. `None` if one can't start, hangs or floods.
pub(super) trait Tools {
    fn run(&self, name: &str, arguments: &[&str], limit: Duration) -> Option<(ExitStatus, String)>;
}

struct Installed {
    runtime: PathBuf,
}

/// Not from PATH, which nothing else here depends on either.
fn find(name: &str) -> Option<PathBuf> {
    ["/usr/bin", "/bin", "/run/current-system/sw/bin"]
        .iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|path| path.is_file())
}

impl Tools for Installed {
    fn run(&self, name: &str, arguments: &[&str], limit: Duration) -> Option<(ExitStatus, String)> {
        login::capture(
            login::clean(find(name)?)
                .args(arguments)
                .env("XDG_RUNTIME_DIR", &self.runtime),
            limit,
        )
    }
}

/// Where the user manager listens. After `su` the variable can still be that
/// of another user, and in a cron job or container it can be missing.
fn runtime_dir(variable: Option<OsString>, default: PathBuf, uid: u32) -> Option<PathBuf> {
    variable
        .map(PathBuf::from)
        .into_iter()
        .chain([default])
        .find(|path| {
            path.is_absolute()
                && fs::metadata(path).is_ok_and(|meta| meta.is_dir() && meta.uid() == uid)
        })
}

pub(super) struct Systemd {
    tools: Box<dyn Tools>,
}

impl Systemd {
    pub fn login() -> Result<Self> {
        ensure!(
            cfg!(target_os = "linux"),
            "service install and uninstall require macOS or Linux with systemd"
        );
        let uid = rustix::process::geteuid().as_raw();
        ensure!(
            uid != 0,
            "run as the user who will own the service, not root"
        );
        ensure!(
            find("systemctl").is_some(),
            "systemd not found; run `service run` under your own supervisor instead"
        );
        let default = Path::new("/run/user").join(uid.to_string());
        let runtime =
            runtime_dir(env::var_os("XDG_RUNTIME_DIR"), default, uid).context(NO_MANAGER)?;
        Self::connect(Box::new(Installed { runtime }))
    }

    pub fn connect(tools: Box<dyn Tools>) -> Result<Self> {
        let systemd = Self { tools };
        systemd
            .ask(&["show", "--property=Version"])
            .context(NO_MANAGER)?;
        Ok(systemd)
    }

    fn ask(&self, arguments: &[&str]) -> Result<String> {
        let arguments = [&["--user", "--no-pager"], arguments].concat();
        let (status, report) = self
            .tools
            .run("systemctl", &arguments, Duration::from_secs(5))
            .context("could not ask the systemd user manager")?;
        ensure!(status.success(), "systemctl --user show: {status}");
        Ok(report)
    }

    fn change(&self, arguments: &[&str]) -> Result<()> {
        let command = arguments.join(" ");
        let arguments = [&["--user", "--no-ask-password"], arguments].concat();
        let (status, _) = self
            .tools
            .run("systemctl", &arguments, WAIT)
            .with_context(|| format!("systemctl --user {command} failed or timed out"))?;
        ensure!(
            status.success(),
            "systemctl --user {command}: {status}; check `systemctl --user status` and `journalctl --user`"
        );
        Ok(())
    }

    fn show(&self, files: &Files) -> Result<Unit> {
        let name = name(files);
        Unit::parse(&self.ask(&[
            "show",
            "--property=LoadState",
            "--property=ActiveState",
            "--property=SubState",
            "--property=UnitFileState",
            "--property=FragmentPath",
            "--property=NeedDaemonReload",
            "--property=MainPID",
            "--property=ExecStart",
            &name,
        ])?)
    }

    fn searches(&self, dir: &Path) -> Result<bool> {
        let report = self.ask(&["show", "--property=UnitPath"])?;
        let list = report
            .strip_prefix("UnitPath=")
            .context("unexpected systemd unit path")?;
        // Either side can go through a link, such as /home on some systems.
        Ok(words(list.trim_end())
            .iter()
            .any(|path| Path::new(path).canonicalize().is_ok_and(|path| path == dir)))
    }

    /// A failed unit stays listed without its file, and many failures in a row
    /// can refuse a start. Neither is worth failing for.
    fn forget_failure(&self, files: &Files) {
        if self.show(files).is_ok_and(|unit| unit.active == "failed") {
            let _ = self.change(&["reset-failed", &name(files)]);
        }
    }
}

fn name(files: &Files) -> String {
    format!("{}.service", files.label)
}

/// Split a list from systemctl, which quotes what a shell would have to.
fn words(list: &str) -> Vec<String> {
    let mut words = vec![];
    let mut word: Option<String> = None;
    let (mut quoted, mut escaped) = (false, false);
    for c in list.chars() {
        match c {
            _ if escaped => {
                word.get_or_insert_default().push(c);
                escaped = false;
            }
            '\\' => escaped = true,
            '"' => {
                word.get_or_insert_default();
                quoted = !quoted;
            }
            ' ' if !quoted => words.extend(word.take()),
            _ => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    words
}

impl Supervisor for Systemd {
    fn manager(&self) -> Manager {
        Manager::Systemd
    }

    fn prepare(&self, files: &Files) -> Result<()> {
        let dir = files.path.parent().context("missing unit directory")?;
        // A manager can overlook a directory that didn't exist when it started.
        if !self.searches(dir)? {
            self.change(&["daemon-reload"])?;
            ensure!(
                self.searches(dir)?,
                "the systemd user manager doesn't read {}; unset XDG_CONFIG_HOME in its environment",
                dir.display()
            );
        }
        Ok(())
    }

    fn advice(&self) -> Option<String> {
        let uid = rustix::process::geteuid().as_raw().to_string();
        let lingering = self.tools.run(
            "loginctl",
            &["--no-pager", "show-user", &uid, "--property=Linger"],
            Duration::from_secs(5),
        );
        match lingering {
            Some((status, report)) if status.success() && report.trim() == "Linger=yes" => None,
            Some((status, report)) if status.success() && report.trim() == "Linger=no" => Some(
                "Lingering is off: the service stops after your last logout and doesn't start at boot. To change that, run `loginctl enable-linger` (this can need an administrator).".into(),
            ),
            _ => Some(
                "Could not check lingering, without which the service stops after your last logout and doesn't start at boot. See `loginctl show-user`.".into(),
            ),
        }
    }

    fn inspect(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded> {
        let mut unit = self.show(files)?;
        // The caller has checked the file. Overrides are the operator's.
        if expected.is_some() && unit.stale {
            self.change(&["daemon-reload"])?;
            unit = self.show(files)?;
        }
        unit.identify(files, expected)
    }

    fn published(&self, files: &Files) -> Result<()> {
        self.change(&["daemon-reload"])?;
        self.change(&["enable", &name(files)])
    }

    fn removed(&self, files: &Files) -> Result<()> {
        self.change(&["daemon-reload"])?;
        self.forget_failure(files);
        Ok(())
    }

    fn bootout(&self, files: &Files) -> Result<()> {
        let name = name(files);
        self.change(&["disable", &name])?;
        // Draining can take longer than any command. The caller waits for it.
        self.change(&["stop", "--no-block", &name])
    }

    fn bootstrap(&self, files: &Files, _: &Job) -> Result<()> {
        self.forget_failure(files);
        // Never restart: a job can have started since it was inspected.
        self.change(&["start", &name(files)])
    }

    fn kickstart(&self, files: &Files, job: &Job) -> Result<()> {
        self.bootstrap(files, job)
    }
}

/// What the manager has loaded, which isn't necessarily what is on disk.
struct Unit {
    load: String,
    active: String,
    sub: String,
    enabled: bool,
    fragment: PathBuf,
    stale: bool,
    pid: u32,
    commands: Vec<String>,
}

impl Unit {
    fn parse(report: &str) -> Result<Self> {
        let all = |key: &str| -> Vec<&str> {
            report
                .lines()
                .filter_map(|line| line.strip_prefix(key)?.strip_prefix('='))
                .collect()
        };
        let one = |key| match all(key)[..] {
            [value] => Ok(value),
            _ => anyhow::bail!("ambiguous {key} of the systemd unit"),
        };
        Ok(Self {
            load: one("LoadState")?.into(),
            active: one("ActiveState")?.into(),
            sub: one("SubState")?.into(),
            enabled: one("UnitFileState")? == "enabled",
            fragment: one("FragmentPath")?.into(),
            stale: one("NeedDaemonReload")? != "no",
            pid: one("MainPID")?.parse().context("invalid MainPID")?,
            commands: all("ExecStart").into_iter().map(Into::into).collect(),
        })
    }

    fn identify(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded> {
        let dead = matches!(self.active.as_str(), "inactive" | "failed");
        if self.load == "not-found" {
            ensure!(dead, "the unit file of a running service is missing");
            return Ok(Loaded::Absent);
        }
        let job = expected
            .with_context(|| format!("unit name already in use by {}", self.fragment.display()))?;
        ensure!(
            self.load == "loaded",
            "systemd can't load the unit ({}); check `systemctl --user status`",
            self.load
        );
        ensure!(
            !self.stale && self.comes_from(&files.path) && self.runs(job),
            "loaded unit doesn't match the expected one; refusing to replace it. Check `systemctl --user cat` for another file or an override of ExecStart"
        );
        Ok(match (self.active.as_str(), self.sub.as_str()) {
            ("active", "running") if self.pid > 0 => Loaded::Running(self.pid),
            _ if dead && self.enabled => Loaded::Stopped,
            _ if dead => Loaded::Absent,
            // This includes the pause before systemd restarts a crashed worker.
            _ => Loaded::Transition,
        })
    }

    fn comes_from(&self, path: &Path) -> bool {
        self.fragment.file_name() == path.file_name()
            && self
                .fragment
                .parent()
                .and_then(|dir| dir.canonicalize().ok())
                .as_deref()
                == path.parent()
    }

    fn runs(&self, job: &Job) -> bool {
        let program = job.program.display().to_string();
        let [command] = &self.commands[..] else {
            return false;
        };
        command
            .strip_prefix(&format!("{{ path={program} ; argv[]="))
            .and_then(|rest| rest.split_once(" ; ignore_errors=no ;"))
            .and_then(|(arguments, _)| {
                arguments.strip_suffix(&format!(" wharfie service run --revision {}", job.revision))
            })
            .is_some_and(|name| name.trim_matches('"') == program)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Identity, service};
    use std::os::unix::{fs::PermissionsExt, process::ExitStatusExt};

    fn files(home: &Path, root: &Path) -> Result<Files> {
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
        Files::open(home, root, "demo", Manager::Systemd)
    }

    fn job(program: &str) -> Job {
        Job {
            program: program.into(),
            revision: "wrv1_a".into(),
            definition: String::new(),
            digest: String::new(),
        }
    }

    #[test]
    fn a_report_must_identify_the_exact_unit() -> Result<()> {
        let (home, root) = (tempfile::tempdir()?, tempfile::tempdir()?);
        let files = files(home.path(), root.path())?;
        let job = job("/home/some user/app");
        let report = format!(
            "MainPID=123\nExecStart={{ path=/home/some user/app ; argv[]=/home/some user/app wharfie service run --revision wrv1_a ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }}\nLoadState=loaded\nActiveState=active\nSubState=running\nFragmentPath={}\nUnitFileState=enabled\nNeedDaemonReload=no\n",
            files.path.display()
        );
        let inspect = |report: &str| Unit::parse(report)?.identify(&files, Some(&job));
        assert_eq!(inspect(&report)?, Loaded::Running(123));
        assert!(Unit::parse(&report)?.identify(&files, None).is_err());
        let quoted = report.replace(
            "argv[]=/home/some user/app",
            "argv[]=\"/home/some user/app\"",
        );
        assert_eq!(inspect(&quoted)?, Loaded::Running(123));

        let state = |active, sub, enabled| {
            let report = report
                .replace("State=active", &format!("State={active}"))
                .replace("SubState=running", &format!("SubState={sub}"))
                .replace("State=enabled", &format!("State={enabled}"));
            inspect(&report)
        };
        assert_eq!(state("inactive", "dead", "enabled")?, Loaded::Stopped);
        assert_eq!(state("failed", "failed", "enabled")?, Loaded::Stopped);
        assert_eq!(state("inactive", "dead", "disabled")?, Loaded::Absent);
        assert_eq!(state("failed", "failed", "disabled")?, Loaded::Absent);
        // Still to be stopped, even if the next login wouldn't start it.
        assert_eq!(
            state("active", "running", "disabled")?,
            Loaded::Running(123)
        );
        for (active, sub) in [
            ("activating", "auto-restart"),
            ("activating", "start"),
            ("deactivating", "stop-sigterm"),
            ("active", "exited"),
        ] {
            assert_eq!(state(active, sub, "enabled")?, Loaded::Transition);
        }

        for (from, to) in [
            ("path=/home/some user/app ;", "path=/bin/sh ;"),
            ("argv[]=/home/some user/app", "argv[]=/bin/sh"),
            ("wrv1_a", "wrv1_b"),
            ("wrv1_a ;", "wrv1_a --concurrency 9 ;"),
            (
                "\nExecStart=",
                "\nExecStart={ path=/bin/true ; }\nExecStart=",
            ),
            ("\nExecStart=", "\nOther="),
            ("io.wharfie.demo.service", "other.service"),
            ("FragmentPath=", "FragmentPath=/etc"),
            ("LoadState=loaded", "LoadState=masked"),
            ("LoadState=loaded", "LoadState=not-found"),
            ("NeedDaemonReload=no", "NeedDaemonReload=yes"),
            ("MainPID=123", "MainPID=none"),
            ("SubState=running", "SubState=running\nSubState=running"),
            ("ActiveState=active\n", ""),
        ] {
            let changed = report.replace(from, to);
            assert_ne!(changed, report, "{from}");
            assert!(inspect(&changed).is_err(), "{from} -> {to}");
        }
        let gone = "LoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\nFragmentPath=\nNeedDaemonReload=no\nMainPID=0\n";
        assert_eq!(Unit::parse(gone)?.identify(&files, None)?, Loaded::Absent);
        assert_eq!(inspect(gone)?, Loaded::Absent);
        Ok(())
    }

    #[test]
    fn a_definition_must_run_the_exact_revision_and_keep_settings_literal() -> Result<()> {
        struct App(crate::Environment);
        impl crate::Host for App {
            fn identity(&self) -> Identity {
                Identity {
                    app_id: "demo".into(),
                    revision_id: "wrv1_a".into(),
                }
            }
            fn environment(&self) -> &crate::Environment {
                &self.0
            }
            fn prepare(&self, _: &str, _: crate::Start) -> Result<crate::ledger::Request> {
                unreachable!()
            }
            fn runner(&self, _: &Path) -> Result<Box<dyn crate::Runner>> {
                unreachable!()
            }
            fn evidence(&self, _: &Path) -> Result<serde_json::Value> {
                unreachable!()
            }
        }
        let (home, root) = (tempfile::tempdir()?, tempfile::tempdir()?);
        let spaced = root.path().join("a 'data' root");
        fs::create_dir(&spaced)?;
        let files = files(home.path(), &spaced)?;
        let program = home.path().canonicalize()?.join("some app");
        fs::write(&program, "")?;
        let app = App(crate::Environment::default());
        let definition = service::render(&app, &files.root, &program, Manager::Systemd)?;
        // Adoption compares this with what an older executable printed.
        let expected = format!(
            r#"[Unit]
Description=Wharfie worker for demo

[Service]
Type=exec
Environment="WHARFIE_DATA_ROOT={}"
ExecStart="{}" wharfie service run --revision wrv1_a
UMask=0077
KillMode=mixed
TimeoutStopSec=120
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"#,
            files.root.display(),
            program.display()
        );
        assert_eq!(definition, expected);
        let mut job = job(program.to_str().unwrap());
        job.definition = definition.clone();
        files.check_definition(&job)?;
        // A setting may look like a directive, but it can't become one.
        job.definition = definition.replace(
            "ExecStart=",
            "Environment=\"DEMO_ONE=ExecStart=\\\"/bin/sh\\\" %%n\"\nExecStart=",
        );
        files.check_definition(&job)?;
        for (from, to) in [
            ("some app", "other app"),
            ("wrv1_a", "wrv1_b"),
            ("'data'", "data"),
            ("worker for demo", "worker for other"),
            ("ExecStart=", "ExecStart=\nExecStart="),
            ("[Install]", "ExecStart=/bin/sh\n[Install]"),
            ("UMask", "Environment=\"WHARFIE_DATA_ROOT=/\"\nUMask"),
        ] {
            job.definition = definition.replace(from, to);
            assert_ne!(job.definition, definition, "{from}");
            assert!(files.check_definition(&job).is_err(), "{from} -> {to}");
        }
        for name in ["a%n", "a$HOME", "a\"b", "a\\b"] {
            let program = home.path().join(name);
            fs::write(&program, "")?;
            assert!(service::render(&app, &files.root, &program, Manager::Systemd).is_err());
        }
        Ok(())
    }

    struct Replies(Vec<(&'static str, i32, &'static str)>);

    impl Tools for Replies {
        fn run(&self, name: &str, arguments: &[&str], _: Duration) -> Option<(ExitStatus, String)> {
            let command = format!("{name} {}", arguments.join(" "));
            let (_, code, report) = self.0.iter().find(|(part, ..)| command.contains(part))?;
            Some((ExitStatus::from_raw(code << 8), report.to_string()))
        }
    }

    #[test]
    fn a_missing_manager_is_an_error_and_missing_lingering_a_warning() -> Result<()> {
        for replies in [vec![], vec![("--property=Version", 1, "")]] {
            let error = Systemd::connect(Box::new(Replies(replies))).err().unwrap();
            let error = format!("{error:#}");
            assert!(error.contains("no systemd user manager"), "{error}");
            assert!(error.contains("loginctl enable-linger"), "{error}");
        }
        for (reply, expected) in [
            (Some((0, "Linger=yes\n")), None),
            (Some((0, "Linger=no\n")), Some("Lingering is off")),
            (Some((1, "")), Some("Could not check lingering")),
            (Some((0, "")), Some("Could not check lingering")),
            (None, Some("Could not check lingering")),
        ] {
            let mut replies = vec![("--property=Version", 0, "Version=257\n")];
            replies.extend(reply.map(|(code, report)| ("loginctl", code, report)));
            let advice = Systemd::connect(Box::new(Replies(replies)))?.advice();
            assert_eq!(advice.is_some(), expected.is_some(), "{reply:?}");
            assert!(advice.unwrap_or_default().contains(expected.unwrap_or("")));
        }
        Ok(())
    }

    #[test]
    fn a_runtime_directory_belongs_to_this_user() -> Result<()> {
        let own = tempfile::tempdir()?;
        let uid = rustix::process::geteuid().as_raw();
        let dir = |variable: &str, default: &str, uid| {
            runtime_dir(Some(variable.into()), default.into(), uid)
        };
        let path = own.path().to_str().unwrap();
        assert_eq!(dir(path, "/nonexistent", uid).as_deref(), Some(own.path()));
        // Another user's, a relative or an empty one: use the usual place.
        assert_eq!(dir("/", path, uid).as_deref(), Some(own.path()));
        assert_eq!(dir("", path, uid).as_deref(), Some(own.path()));
        assert_eq!(dir(path, path, uid + 1), None);
        assert_eq!(runtime_dir(None, "/nonexistent".into(), uid), None);
        Ok(())
    }

    #[test]
    fn unit_paths_are_unquoted() {
        assert_eq!(
            words(r#"/etc/a "/home/some user/b" "/home/\"x\"/c"  /d"#),
            ["/etc/a", "/home/some user/b", "/home/\"x\"/c", "/d"]
        );
        assert!(words("").is_empty());
    }
}
