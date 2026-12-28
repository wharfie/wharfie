use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

/// One data root. Every command starts with an empty environment and a `PATH`
/// that holds no programs.
pub struct Sandbox {
    pub root: tempfile::TempDir,
    pub program: PathBuf,
}

impl Sandbox {
    pub fn new(program: &str) -> Result<Self> {
        let root = tempfile::tempdir()?;
        fs::create_dir(root.path().join("empty"))?;
        Ok(Self {
            root,
            program: program.into(),
        })
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .env("PATH", self.path("empty"))
            .env("WHARFIE_DATA_ROOT", self.root.path())
            .current_dir(self.root.path())
            .arg("wharfie")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    /// Run a command that must succeed and return its JSON.
    pub fn call(&self, args: &[&str]) -> Result<Value> {
        let output = self.command(args).output()?;
        ensure!(output.status.success(), "{args:?}: {output:?}");
        Ok(serde_json::from_slice(&output.stdout)?)
    }

    /// Run a command that must fail and return what it printed.
    pub fn refused(&self, args: &[&str]) -> Result<(String, String)> {
        let Output {
            status,
            stdout,
            stderr,
        } = self.command(args).output()?;
        ensure!(status.code() == Some(1), "{args:?} ended with {status}");
        Ok((String::from_utf8(stdout)?, String::from_utf8(stderr)?))
    }

    pub fn start(&self, name: &str, workflow: &str, input: Value) -> Result<Value> {
        let input = input.to_string();
        self.call(&[
            "start",
            "--name",
            name,
            "--workflow",
            workflow,
            "--input",
            &input,
        ])
    }

    pub fn inspect(&self, name: &str) -> Result<Value> {
        self.call(&["inspect", "--name", name])
    }

    pub fn output(&self, name: &str) -> Result<Value> {
        Ok(self.call(&["output", "--name", name])?["output"].clone())
    }

    pub fn worker(&self, options: &[&str]) -> Result<Resident> {
        let mut command = self.command(&["worker"]);
        command.args(options).stdout(Stdio::null());
        Ok(Resident(command.stderr(Stdio::inherit()).spawn()?))
    }

    pub fn until(&self, name: &str, status: &str) -> Result<Value> {
        let started = Instant::now();
        loop {
            let run = self.inspect(name)?;
            if run["status"] == status {
                return Ok(run);
            }
            let stopped = ["COMPLETED", "FAILED", "CANCELLED", "UNCERTAIN"]
                .contains(&run["status"].as_str().context("missing status")?);
            if stopped || started.elapsed() > Duration::from_secs(20) {
                bail!("expected {name} to reach {status}, not {run}");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn drain(&self, mut worker: Resident, epoch: &str) -> Result<()> {
        self.call(&["worker-stop", "--epoch", epoch])?;
        ensure!(worker.exit()?.success(), "worker did not drain");
        Ok(())
    }

    pub fn cancel(&self, name: &str) -> Result<Value> {
        self.call(&["cancel", "--name", name, "--request-id", "stop"])
    }

    pub fn reconcile(&self, name: &str, transcript: &Path) -> Command {
        let mut command = self.command(&["reconcile", "--name", name]);
        command
            .args(["--reconciliation-id", "checked", "--evidence-file"])
            .arg(transcript)
            .arg("--confirm-runner-stopped");
        command
    }

    /// What is left of attempts whose outcome was never committed.
    pub fn attempts(&self) -> Result<Vec<PathBuf>> {
        let entries = fs::read_dir(self.path("rust-demo/attempts"))?;
        Ok(entries
            .map(|entry| entry.map(|entry| entry.path()))
            .collect::<Result<_, _>>()?)
    }

    pub fn transcript(&self) -> Result<PathBuf> {
        let mut transcripts = self.attempts()?;
        transcripts.retain(|path| path.extension().is_some_and(|kind| kind == "frames"));
        ensure!(transcripts.len() == 1, "transcripts: {transcripts:?}");
        Ok(transcripts.remove(0))
    }
}

/// A number from the first log that has this field.
pub fn logged(transcript: &Path, field: &str) -> Result<String> {
    let bytes = fs::read(transcript)?;
    let text = String::from_utf8_lossy(&bytes);
    let value = text.split(&format!("\"{field}\":")).nth(1);
    let digits = value.context("not logged")?.chars();
    Ok(digits.take_while(char::is_ascii_digit).collect())
}

/// A zombie has ended, although its new parent hasn't noticed yet.
pub fn ended(pid: &str) -> Result<bool> {
    let ps = Command::new("ps")
        .args(["-o", "stat=", "-p", pid])
        .output()?;
    let state = String::from_utf8(ps.stdout)?;
    Ok(state.trim().is_empty() || state.starts_with('Z'))
}

/// Input for the `hold` activity, which waits for [`Gate::release`].
pub struct Gate(tempfile::TempDir);

impl Gate {
    pub fn new() -> Result<Self> {
        Ok(Self(tempfile::tempdir()?))
    }

    pub fn input(&self, name: &str) -> Value {
        json!({"directory": self.0.path(), "name": name})
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    pub fn visits(&self) -> String {
        fs::read_to_string(self.0.path().join("visits")).unwrap_or_default()
    }

    pub fn entered(&self, count: usize) -> Result<()> {
        wait(|| Ok(self.visits().lines().count() == count))
    }

    pub fn release(&self) -> Result<()> {
        Ok(fs::write(self.0.path().join("release"), "")?)
    }
}

pub fn wait(mut done: impl FnMut() -> Result<bool>) -> Result<()> {
    let started = Instant::now();
    while !done()? {
        ensure!(started.elapsed() < Duration::from_secs(20), "timed out");
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

pub struct Resident(pub Child);

impl Drop for Resident {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Resident {
    pub fn crash(&mut self) -> Result<()> {
        self.0.kill()?;
        ensure!(!self.0.wait()?.success(), "resident survived SIGKILL");
        Ok(())
    }

    pub fn exit(&mut self) -> Result<std::process::ExitStatus> {
        self.0
            .wait_timeout(Duration::from_secs(20))?
            .context("resident did not exit")
    }

    /// Resident memory in KiB, once it has no children.
    pub fn idle_kib(&self) -> Result<u64> {
        let ps = Command::new("ps")
            .args(["-axo", "pid=,ppid=,rss="])
            .output()?;
        ensure!(ps.status.success(), "ps failed");
        let pid = self.0.id().to_string();
        let mut rss = None;
        for row in std::str::from_utf8(&ps.stdout)?.lines() {
            let fields: Vec<_> = row.split_whitespace().collect();
            ensure!(fields[1] != pid, "live child while idle");
            if fields[0] == pid {
                rss = Some(fields[2].parse()?);
            }
        }
        rss.context("resident not found")
    }
}
