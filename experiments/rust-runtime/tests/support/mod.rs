use anyhow::{Context, Result, ensure};
use std::{
    path::Path,
    process::{Child, Command, Stdio},
};

pub const BIN: &str = env!("CARGO_BIN_EXE_steady-file-rs");

pub fn command(root: &Path, action: &str) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.current_dir(root)
        .env_clear()
        .env("PATH", root)
        .env("TMPDIR", root)
        .env("WHARFIE_DATA_ROOT", root)
        .args(["wharfie", action])
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    cmd
}

pub struct Resident(pub Child);

impl Drop for Resident {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Resident {
    pub fn idle_kib(&self) -> Result<u64> {
        let ps = Command::new("ps")
            .args(["-axo", "pid=,ppid=,rss="])
            .output()?;
        ensure!(ps.status.success(), "ps failed");
        let pid = self.0.id().to_string();
        let mut rss = None;
        for row in std::str::from_utf8(&ps.stdout)?.lines() {
            let mut fields = row.split_whitespace();
            let process = fields.next();
            ensure!(fields.next() != Some(&pid), "live child while idle");
            if process == Some(&pid) {
                rss = Some(fields.next().context("missing RSS")?.parse()?);
            }
        }
        rss.context("resident not found")
    }
}
