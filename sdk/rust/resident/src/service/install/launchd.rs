//! The only interface to launchd. Never log a report: even an unrelated
//! service can have credentials in its environment.
use super::{Files, Job, WAIT};
use crate::{data_root, login};
use anyhow::{Context, Result, ensure};
use std::{path::Path, process::Command, time::Duration};

#[derive(Debug, PartialEq)]
pub(super) enum Loaded {
    Absent,
    Stopped,
    Transition,
    Running(u32),
}

pub(super) trait Launchd {
    fn inspect(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded>;
    fn bootout(&self, files: &Files) -> Result<()>;
    fn bootstrap(&self, files: &Files, job: &Job) -> Result<()>;
    fn kickstart(&self, files: &Files, job: &Job) -> Result<()>;
    fn legacy(&self, files: &Files, executable: &Path) -> Result<String>;
}

pub(super) struct Mac {
    domain: String,
}

impl Mac {
    pub fn login() -> Result<Self> {
        ensure!(
            cfg!(target_os = "macos"),
            "service install and uninstall require macOS"
        );
        login::session().context("run as the logged-in macOS GUI user")?;
        Ok(Self {
            domain: format!("gui/{}", rustix::process::geteuid().as_raw()),
        })
    }

    fn change(&self, action: &str, files: &Files) -> Result<()> {
        let path = files
            .plist
            .to_str()
            .context("expected UTF-8 LaunchAgent path")?;
        let (status, _) =
            login::system_command("/bin/launchctl", &[action, &self.domain, path], WAIT)
                .with_context(|| {
                    format!("launchctl {action} failed or timed out; inspect the job")
                })?;
        ensure!(
            status.success(),
            "launchctl {action}: {status}; inspect the job"
        );
        Ok(())
    }
}

impl Launchd for Mac {
    fn inspect(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded> {
        let target = format!("{}/{}", self.domain, files.label);
        let (status, report) = login::system_command(
            "/bin/launchctl",
            &["print", &target],
            Duration::from_secs(5),
        )
        .context("could not inspect the LaunchAgent")?;
        // launchctl's service-not-found result. Other failures, including
        // an inaccessible domain, are not evidence of absence.
        if status.code() == Some(113) {
            return Ok(Loaded::Absent);
        }
        ensure!(status.success(), "launchctl print: {status}");
        let job = expected.context("login label already in use")?;
        identify(&report, files, job)
    }

    fn bootout(&self, files: &Files) -> Result<()> {
        self.change("bootout", files)
    }

    fn bootstrap(&self, files: &Files, _: &Job) -> Result<()> {
        self.change("bootstrap", files)
    }

    fn kickstart(&self, files: &Files, _: &Job) -> Result<()> {
        // No -k: never kill a job which started between inspection and now.
        let target = format!("{}/{}", self.domain, files.label);
        let (status, _) = login::system_command("/bin/launchctl", &["kickstart", &target], WAIT)
            .context("launchctl kickstart failed or timed out")?;
        ensure!(status.success(), "launchctl kickstart: {status}");
        Ok(())
    }

    fn legacy(&self, files: &Files, executable: &Path) -> Result<String> {
        // Only the operator's explicit --adopt argument, never an executable
        // discovered in a plist. Reproduce plain settings in the caller's env.
        // That may lack a data root, and an old executable has another default
        // than this one, or none.
        let (status, definition) = login::capture(
            Command::new(executable)
                .args(["wharfie", "service", "launch-agent"])
                .env(data_root::SETTING, &files.root),
            WAIT,
        )
        .context("could not render the old LaunchAgent")?;
        ensure!(
            status.success(),
            "old service launch-agent failed; check its settings"
        );
        Ok(definition)
    }
}

fn identify(report: &str, files: &Files, job: &Job) -> Result<Loaded> {
    fn unique<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
        let mut values = text.lines().filter_map(|line| line.strip_prefix(prefix));
        let value = values.next()?;
        values.next().is_none().then_some(value)
    }
    let field = |prefix| unique(report, prefix);
    let env = report
        .split_once("\n\tenvironment = {\n")
        .and_then(|(_, rest)| rest.split_once("\n\t}"))
        .context("missing job environment")?
        .0;
    let args = format!(
        "\targuments = {{\n\t\t{}\n\t\twharfie\n\t\tservice\n\t\trun\n\t\t--revision\n\t\t{}\n\t}}\n",
        job.program.display(),
        job.revision
    );
    ensure!(
        field("\tpath = ") == files.plist.to_str()
            && report
                .lines()
                .filter_map(|line| line.strip_prefix("\tprogram = "))
                .all(|program| Some(program) == job.program.to_str())
            && field("\targuments = ") == Some("{")
            && report.contains(&args)
            && field("\tenvironment = ") == Some("{")
            && unique(env, "\t\tWHARFIE_DATA_ROOT => ") == files.root.to_str(),
        "loaded job doesn't match the expected LaunchAgent; refusing to replace it"
    );
    let state = field("\tstate = ").context("ambiguous launchd job state")?;
    if state == "running" {
        let pid = field("\tpid = ")
            .and_then(|p| p.parse().ok())
            .filter(|pid| *pid > 0)
            .context("cannot identify the running LaunchAgent")?;
        Ok(Loaded::Running(pid))
    } else if matches!(
        state,
        "not running" | "exited" | "waiting" | "spawn scheduled"
    ) {
        Ok(Loaded::Stopped)
    } else {
        Ok(Loaded::Transition)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_executable_to_adopt_gets_the_root_of_this_installation() -> Result<()> {
        use std::{
            fs::{Permissions, set_permissions, write},
            os::unix::fs::PermissionsExt,
        };
        let home = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        set_permissions(root.path(), Permissions::from_mode(0o700))?;
        let files = Files::open(home.path(), root.path(), "demo")?;
        let script = home.path().join("script");
        write(
            &script,
            "#!/bin/sh\nprintf '%s %s' \"$*\" \"$WHARFIE_DATA_ROOT\"\n",
        )?;
        set_permissions(&script, Permissions::from_mode(0o700))?;
        // Linux can't run a file that a parallel test holds open for writing.
        let old = home.path().join("old");
        let copied = Command::new("cp").arg(&script).arg(&old).status()?;
        assert!(copied.success());
        let mac = Mac {
            domain: String::new(),
        };
        let expected = format!("wharfie service launch-agent {}", files.root.display());
        assert_eq!(mac.legacy(&files, &old)?, expected);
        Ok(())
    }

    #[test]
    fn print_must_identify_the_exact_job_without_disclosing_its_environment() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700))?;
        let files = Files::open(home.path(), root.path(), "demo")?;
        let job = Job {
            program: "/private/some app".into(),
            revision: "wrv1_a".into(),
            definition: String::new(),
            digest: String::new(),
        };
        let report = format!(
            "gui/501/io.wharfie.demo = {{\n\tpath = {}\n\tstate = running\n\targuments = {{\n\t\t/private/some app\n\t\twharfie\n\t\tservice\n\t\trun\n\t\t--revision\n\t\twrv1_a\n\t}}\n\tenvironment = {{\n\t\tWHARFIE_DATA_ROOT => {}\n\t\tTOKEN => sentinel\n\t}}\n\tpid = 123\n}}",
            files.plist.display(),
            files.root.display()
        );
        assert_eq!(identify(&report, &files, &job)?, Loaded::Running(123));
        let inherited = report.replace("\tenvironment = {", "\tinherited environment = {");
        assert!(identify(&inherited, &files, &job).is_err());
        let extra = report.replace(
            "\tenvironment = {",
            "\tinherited environment = {\n\t\tWHARFIE_DATA_ROOT => other\n\t}\n\tenvironment = {",
        );
        assert_eq!(identify(&extra, &files, &job)?, Loaded::Running(123));
        assert_eq!(
            identify(&report.replace("running", "exiting"), &files, &job)?,
            Loaded::Transition
        );
        assert!(identify(&format!("{report}\n\tstate = running"), &files, &job).is_err());
        for key in [
            "path =",
            "some app",
            "wrv1_a",
            "WHARFIE_DATA_ROOT",
            "pid =",
            "state =",
        ] {
            let error = identify(&report.replace(key, "other"), &files, &job).unwrap_err();
            assert!(!format!("{error:#}").contains("sentinel"));
        }
        Ok(())
    }
}
