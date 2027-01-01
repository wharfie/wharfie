//! One authenticated, non-multiplexed system SSH process per exchange.
//! Nonblocking pipes bound both directions, including a peer that stops
//! reading mid-packet, never closes stdout, or hangs after closing it.
use super::{
    store::{self, Job},
    timing,
    wire::{self, Config, Registration},
};
use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

const PROBE: &str = "wharfie-builder-host capabilities --json";
const EXCHANGE: &str = "wharfie-builder-host exchange";
const MAX_PROBE: usize = 4096;
const MAX_GREETING: usize = 8192;
const MAX_REPLY: usize = 256 * 1024;
static INTERRUPTED: AtomicBool = AtomicBool::new(false);

extern "C" fn interrupt(_: libc::c_int) {
    INTERRUPTED.store(true, Ordering::Relaxed);
}

pub fn install_interrupt() -> Result<()> {
    // SAFETY: process-wide installation in this single-threaded CLI. The
    // handler only sets a lock-free flag; cleanup and reporting stay in Rust.
    let old = unsafe { libc::signal(libc::SIGINT, interrupt as *const () as libc::sighandler_t) };
    ensure!(old != libc::SIG_ERR, "cannot install interrupt handler");
    Ok(())
}

pub fn interrupted() -> bool {
    INTERRUPTED.load(Ordering::Relaxed)
}

pub fn active(until: Instant) -> Result<()> {
    ensure!(!interrupted(), "interrupted");
    ensure!(Instant::now() < until, "timed out");
    Ok(())
}

fn ready<T>(until: Instant, mut f: impl FnMut() -> io::Result<T>) -> Result<T> {
    loop {
        active(until)?;
        match f() {
            Ok(v) => return Ok(v),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(2));
            }
            Err(e) => return Err(e.into()),
        }
    }
}

fn message(reader: &mut impl Read, limit: usize, until: Instant) -> Result<Value> {
    let mut line = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let n = ready(until, || reader.read(&mut buf))?;
        timing::bytes(0, n);
        ensure!(
            n != 0 && line.len() + n <= limit,
            "missing, truncated or oversized SSH message"
        );
        line.extend_from_slice(&buf[..n]);
        if let Some(end) = buf[..n].iter().position(|&b| b == b'\n') {
            ensure!(end + 1 == n, "unexpected bytes after SSH message");
            return wire::decode(&line);
        }
    }
}

fn write(writer: &mut impl Write, mut bytes: &[u8], until: Instant) -> Result<()> {
    while !bytes.is_empty() {
        let n = ready(until, || writer.write(bytes))?;
        timing::bytes(n, 0);
        ensure!(n > 0, "short SSH write");
        bytes = &bytes[n..];
    }
    Ok(())
}

fn command(reg: &Registration, known: &Path, probe: bool) -> Result<Command> {
    store::identity(&reg.identity)?;
    let known = known
        .to_str()
        .context("expected UTF-8 private state path")?;
    ensure!(
        known.starts_with('/')
            && !known.chars().any(|c| {
                c.is_whitespace() || c.is_control() || matches!(c, '%' | '\'' | '"' | '\\' | '$')
            }),
        "unsafe known_hosts path"
    );
    let cfg = &reg.config;
    let mut ssh = Command::new("/usr/bin/ssh");
    ssh.env_clear()
        .current_dir("/")
        .args(["-F", "/dev/null", "-T", "-i"])
        .arg(&reg.identity);
    for option in [
        "BatchMode=yes",
        "IdentitiesOnly=yes",
        "IdentityAgent=none",
        "PreferredAuthentications=publickey",
        "ForwardAgent=no",
        "ClearAllForwardings=yes",
        "StrictHostKeyChecking=yes",
        "GlobalKnownHostsFile=/dev/null",
        "UpdateHostKeys=no",
        "HostKeyAlgorithms=ssh-ed25519",
        "ConnectTimeout=10",
        "ControlMaster=no",
        "ControlPath=none",
        "VerifyHostKeyDNS=no",
    ] {
        ssh.args(["-o", option]);
    }
    ssh.arg("-o")
        .arg(format!("UserKnownHostsFile={known}"))
        .arg("-p")
        .arg(cfg.port.to_string())
        .arg("-l")
        .arg(&cfg.user)
        .arg(&cfg.host)
        .arg(if probe { PROBE } else { EXCHANGE });
    Ok(ssh)
}

pub(super) fn pinned(
    state: &Path,
    reg: &Registration,
    probe: bool,
) -> Result<(Command, tempfile::NamedTempFile)> {
    let cfg = &reg.config;
    let alias = if cfg.port == 22 {
        cfg.host.clone()
    } else {
        format!("[{}]:{}", cfg.host, cfg.port)
    };
    let mut known = tempfile::NamedTempFile::new_in(state)?;
    writeln!(known, "{alias} {}", cfg.public_key)?;
    Ok((command(reg, known.path(), probe)?, known))
}

pub fn probe(state: &Path, reg: &Registration) -> Result<Value> {
    let until = Instant::now() + Duration::from_secs(15);
    let (mut ssh, _known) = pinned(state, reg, true)?;
    channel(&mut ssh, &reg.config, None, "probe", until, &mut false)
}

pub fn request(job: &Job, op: &str, deadline: Instant, sent: &mut bool) -> Result<Value> {
    let state = job.path.parent().context("missing job directory")?;
    let until = deadline.min(Instant::now() + Duration::from_secs(120));
    let reg = &job.record.registration;
    let (mut ssh, _known) = pinned(state, reg, false)?;
    channel(&mut ssh, &reg.config, Some(job), op, until, sent)
}

// Accept a Command here so tests can use local pipes without a production
// override of the SSH binary, command, environment, or trust policy.
pub(super) fn channel(
    command: &mut Command,
    cfg: &Config,
    job: Option<&Job>,
    op: &str,
    until: Instant,
    sent: &mut bool,
) -> Result<Value> {
    active(until)?;
    let start = Instant::now();
    let mut child = command
        .stdin(if job.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("cannot start system SSH")?;
    timing::span("ssh_spawn", start);
    let result = (|| -> Result<Value> {
        let auth = Instant::now();
        let mut output = child.stdout.take().context("missing SSH stdout")?;
        fcntl_setfl(&output, fcntl_getfl(&output)? | OFlags::NONBLOCK)?;
        let limit = if job.is_some() {
            MAX_GREETING
        } else {
            MAX_PROBE
        };
        let greeting = message(&mut output, limit, until)
            .context("SSH greeting failed; check pin, endpoint and noninteractive identity")?;
        timing::span("auth_greeting", auth);
        let verify = Instant::now();
        cfg.verify(&greeting, matches!(op, "inspect" | "cancel"))?;
        timing::span("verify_greeting", verify);
        let reply = if let Some(job) = job {
            let prepare = Instant::now();
            let data = match op {
                "submit" => wire::packet(job)?,
                "inspect" | "cancel" => serde_json::to_vec(&json!({
                    "op":op, "submission":job.record.submission,
                    "digest":job.record.digest, "attempt":null
                }))?,
                _ => bail!("unknown SSH request"),
            };
            timing::span("packet", prepare);
            let mut input = child.stdin.take().context("missing SSH stdin")?;
            fcntl_setfl(&input, fcntl_getfl(&input)? | OFlags::NONBLOCK)?;
            if op == "submit" {
                job.authorize()?;
            }
            *sent = true;
            let transfer = Instant::now();
            write(&mut input, &data, until)?;
            if op == "submit" {
                // Only a newline-terminated request can be admitted.
                job.authorize()?;
            }
            write(&mut input, b"\n", until)?;
            drop(input);
            timing::span("transfer", transfer);
            let wait = Instant::now();
            let response = message(&mut output, MAX_REPLY, until)?;
            timing::span(if op == "submit" { "ack" } else { "reply" }, wait);
            response
        } else {
            greeting.clone()
        };
        let exit = Instant::now();
        ensure!(
            ready(until, || output.read(&mut [0]))? == 0,
            "trailing SSH bytes"
        );
        let status = loop {
            active(until)?;
            if let Some(status) = child.try_wait()? {
                break status;
            }
            thread::sleep(Duration::from_millis(5));
        };
        ensure!(status.success(), "unsuccessful SSH exit");
        timing::span("ssh_exit", exit);
        if let Some(job) = job {
            let validation = Instant::now();
            wire::validate(job, op, &reply, greeting["state"] == "revoked")?;
            timing::span("validate", validation);
        }
        Ok(reply)
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}
