//! For external programs the guard is the parent, outside the application's
//! group. It owns both pipes, the immutable executable and the watchdog.
//! Unlike an SDK role, even loading the program counts as an activity start.
use super::{GRACE, Input, Watch, share};
use crate::{
    Effects, Launch, Runner,
    ledger::Event,
    native::{
        Attempts,
        program::{Program, reap_group, running},
        transcript_name,
        watch::PATIENCE,
    },
    portable::{
        Refusal, codec,
        descriptor::SETTING,
        evidence,
        stage::{self, DESCRIPTOR, PIN, Stage},
    },
};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
    process::{Pid, PidfdFlags, Signal, getpgid, kill_process, kill_process_group, pidfd_open},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::{
        fd::{AsFd, OwnedFd},
        unix::{net::UnixStream, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{Arc, Mutex, Weak},
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::MAX_BYTES;

pub(crate) const ROLE: &str = "portable-guard";
const TICK: Duration = Duration::from_millis(2);

fn adopt() -> Result<()> {
    // SAFETY: scalar-only Linux prctl; runs in the dedicated one-shot
    // mapper, single-slot worker or guard, never in an embedded process.
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

fn nonblocking(fd: &impl AsFd) -> Result<()> {
    fcntl_setfl(fd, fcntl_getfl(fd)? | OFlags::NONBLOCK)?;
    Ok(())
}

struct Pipes {
    input: Option<File>,
    output: File,
    command: Command,
    scratch: tempfile::TempDir,
}

impl Pipes {
    fn new(mut command: Command, activity: bool) -> Result<Self> {
        adopt()?;
        let scratch = tempfile::Builder::new()
            .prefix("wharfie-")
            .tempdir_in("/tmp")?;
        let (out, writer) = io::pipe()?;
        nonblocking(&out)?;
        let input = if activity {
            let (reader, input) = io::pipe()?;
            command.stdin(reader);
            nonblocking(&input)?;
            Some(File::from(OwnedFd::from(input)))
        } else {
            command.stdin(Stdio::null());
            None
        };
        command
            .process_group(0)
            .current_dir(scratch.path())
            .stderr(Stdio::null())
            .stdout(writer);
        Ok(Self {
            input,
            output: File::from(OwnedFd::from(out)),
            command,
            scratch,
        })
    }

    fn run(self, delivery: Option<Delivery<'_>>) -> Result<(Vec<u8>, Value)> {
        let Self {
            input,
            mut output,
            mut command,
            scratch,
        } = self;
        // Activity release starts the exercise even if the guard then
        // loses the CPU. A mapper instead gets five seconds from successful
        // exec: fork and child setup are not time running the mapper.
        let release = Instant::now();
        let mut child = command.spawn()?;
        let started = if delivery.is_some() {
            release
        } else {
            Instant::now()
        };
        drop(command);
        let report = match exchange(&mut child, input, &mut output, delivery, started) {
            Ok(report) => report,
            Err(error) => {
                // Scratch may still be live. Never remove it under a helper.
                let _ = scratch.keep();
                return Err(error);
            }
        };
        scratch.close()?;
        let (bytes, eof) = report.response?;
        ensure!(
            report.alone && report.status.success() && eof,
            "unclean activity exit"
        );
        let code = report.status.code();
        let exit = json!({"leaderExitCode":code,"stdoutEnded":eof,"groupExited":report.alone});
        Ok((bytes, exit))
    }
}

struct Delivery<'a> {
    channel: &'a mut UnixStream,
    frame: Vec<u8>,
    transcript: &'a mut File,
    attempt: &'a str,
}

#[derive(Default)]
struct Response {
    bytes: Vec<u8>,
    end: usize,
    traffic: evidence::Traffic,
    terminal: Option<Instant>,
}

impl Response {
    fn append(&mut self, chunk: &[u8], attempt: Option<&str>) -> Result<()> {
        ensure!(self.terminal.is_none(), "unexpected bytes");
        let limit = if attempt.is_some() {
            9 * MAX_BYTES + 257 * 4
        } else {
            MAX_BYTES + 4
        };
        ensure!(self.bytes.len() + chunk.len() <= limit, "excess output");
        self.bytes.extend_from_slice(chunk);
        while let Some((header, _)) = self.bytes[self.end..].split_first_chunk() {
            let size = u32::from_be_bytes(*header) as usize;
            ensure!((1..=MAX_BYTES).contains(&size), "bad header");
            let next = self.end + 4 + size;
            if next > self.bytes.len() {
                break;
            }
            let body = &self.bytes[self.end + 4..next];
            let terminal = match attempt {
                Some(id) => self.traffic.accept(id, body)?["type"] != "log",
                None => {
                    codec::parse(body)?;
                    true
                }
            };
            self.end = next;
            if terminal {
                self.terminal = Some(Instant::now());
                ensure!(self.bytes.len() == self.end, "trailing bytes");
                break;
            }
        }
        Ok(())
    }
}

// Keep the leader waitable. A rejected reply is not permission to kill
// an already exiting sender mid-shutdown. Bound the remaining grace, then
// reap_group will stop and account for the entire group in either case.
fn await_shutdown(child: &Child, until: Instant) {
    while Instant::now() < until && running(Pid::from_child(child)) {
        thread::sleep(TICK);
    }
}

struct Report {
    response: Result<(Vec<u8>, bool)>,
    status: ExitStatus,
    alone: bool,
}

// After shutdown begins a writer may still be finishing a write. Never parse
// any more frames or let a late terminal turn the rejection into success.
// The pipe is nonblocking; bound even the private copy of discarded output.
fn drain_output(child: &Child, output: &mut File, delivery: Option<Delivery<'_>>, until: Instant) {
    let mut evidence = delivery.and_then(|d| {
        let n = d.transcript.metadata().ok()?.len() as usize;
        Some((d.transcript, evidence::MAX_FILE.saturating_sub(n)))
    });
    let mut buffer = [0; 16384];
    let mut exited = false;
    while Instant::now() < until {
        match output.read(&mut buffer) {
            Ok(0) => {
                await_shutdown(child, until);
                break;
            }
            Ok(n) => {
                if let Some((file, left)) = &mut evidence {
                    let keep = n.min(*left);
                    if file.write_all(&buffer[..keep]).is_err() {
                        evidence = None;
                    } else {
                        *left -= keep;
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                if exited {
                    break;
                }
                if !running(Pid::from_child(child)) {
                    // A final write may race the empty read.
                    exited = true;
                    continue;
                }
                thread::sleep(TICK);
            }
            Err(_) => break,
        }
    }
}

fn exchange(
    child: &mut Child,
    input: Option<File>,
    output: &mut File,
    mut delivery: Option<Delivery<'_>>,
    started: Instant,
) -> Result<Report> {
    let limit = if delivery.is_some() { PATIENCE } else { GRACE };
    let end = started + limit;
    let mut rejected = None;
    // Returning from transfer closes *both* forms of the input writer,
    // including the one held by Watch after delivery.
    let response = transfer(child, input, output, delivery.as_mut(), end, &mut rejected);
    let detected = Instant::now();
    let deadline = rejected.unwrap_or(detected).min(end) + GRACE;
    if rejected.is_some() {
        // Reserve part of this same grace period for SIGKILL and reap.
        let until = end.min(deadline - Duration::from_secs(1));
        drain_output(child, output, delivery, until);
    } else if delivery.is_some() && response.is_err() && detected >= end {
        // The exercise expired: no response can now settle. Terminate the
        // whole group, allowing handlers to close their pipes before the
        // hard kill. Both phases spend the original cleanup budget.
        let _ = kill_process_group(Pid::from_child(child), Signal::TERM);
        drain_output(child, output, delivery, end + Duration::from_millis(250));
    }
    let (status, alone) = reap_group(child, deadline)?;
    ensure!(response.is_err() || Instant::now() < end, "late exchange");
    Ok(Report {
        response,
        status,
        alone,
    })
}

// Drain concurrently with delivery. Enforce separate bounds on stalled
// transfers, handler time, and exit after the last frame. No retransmission.
fn transfer(
    child: &Child,
    input: Option<File>,
    output: &mut File,
    mut delivery: Option<&mut Delivery<'_>>,
    end: Instant,
    rejected: &mut Option<Instant>,
) -> Result<(Vec<u8>, bool)> {
    let attempt = delivery.as_ref().map(|d| d.attempt);
    let pipe = Input::new();
    let mut input = input;
    let mut sent = 0;
    let mut response = Response::default();
    let mut eof = false;
    let mut progress = Instant::now();
    let mut leader_exited = false;
    let mut watch = if let Some(d) = &mut delivery {
        synchronize(d.channel, child)?;
        Some(Watch::observing(&pipe, d.attempt, None, || false))
    } else {
        None
    };
    let mapper = delivery
        .is_none()
        .then(|| pidfd_open(Pid::from_child(child), PidfdFlags::empty()))
        .transpose()?;
    let mut buffer = [0; 16384];
    loop {
        let incomplete = input.is_some() || response.end != response.bytes.len();
        ensure!(
            !incomplete || progress.elapsed() < GRACE,
            "stalled transfer"
        );
        ensure!(
            Instant::now() < end && response.terminal.is_none_or(|at| at.elapsed() < GRACE),
            "supervision timeout"
        );
        if let Some(watch) = &mut watch {
            ensure!(watch.look().is_none(), "watchdog expired");
        }
        if let (Some(d), Some(mut writer)) = (&mut delivery, input.take()) {
            let rest = &d.frame[sent..];
            #[cfg(all(feature = "portable-test", debug_assertions))]
            let rest = if sent < 2 { &rest[..2 - sent] } else { rest };
            match writer.write(rest) {
                Ok(0) => bail!("closed input"),
                Ok(n) => {
                    d.transcript.write_all(&rest[..n])?;
                    sent += n;
                    progress = Instant::now();
                    #[cfg(all(feature = "portable-test", debug_assertions))]
                    if sent == 2 {
                        synchronize(d.channel, child)?;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
            if sent == d.frame.len() {
                let _ = pipe.set(Mutex::new(writer));
                // Losing this notification after delivery never stops the
                // independent supervisor or initiates a second write.
                #[cfg(all(feature = "portable-test", debug_assertions))]
                let _ = d.channel.write_all(&[1]);
            } else {
                input = Some(writer);
            }
        }
        let read = match output.read(&mut buffer) {
            Ok(0) => {
                if response.terminal.is_none() {
                    *rejected = Some(Instant::now());
                    bail!("premature stdout end");
                }
                eof = true;
                0
            }
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => 0,
            Err(e) => return Err(e.into()),
        };
        if read != 0 {
            if input.is_some() {
                *rejected = Some(Instant::now());
                bail!("unexpected bytes");
            }
            if let Some(d) = &mut delivery {
                d.transcript.write_all(&buffer[..read])?;
            }
            progress = Instant::now();
            if let Err(error) = response.append(&buffer[..read], attempt) {
                *rejected = Some(response.terminal.unwrap_or(progress));
                return Err(error);
            }
            continue;
        }
        if !running(Pid::from_child(child)) {
            if eof {
                let timely = response.terminal.is_some_and(|at| at.elapsed() < GRACE);
                ensure!(Instant::now() < end && timely, "late exit");
                break;
            }
            // Drain once more after observing exit: the writer can close
            // between a WouldBlock and the check for the leader's zombie.
            ensure!(!leader_exited, "helper kept output open");
            leader_exited = true;
            continue;
        }
        if let Some(pidfd) = &mapper {
            // No host input or activity watchdog to service. Wait for
            // output or leader exit (even with a helper holding stdout).
            // Neither partial output nor EOF restarts the mapper clock.
            let mut fds = [
                PollFd::new(pidfd, PollFlags::IN),
                PollFd::new(&*output, PollFlags::IN),
            ];
            let count = if eof { 1 } else { 2 };
            let left = end.saturating_duration_since(Instant::now());
            let timeout = Timespec::try_from(left).unwrap();
            match poll(&mut fds[..count], Some(&timeout)) {
                Ok(_) | Err(rustix::io::Errno::INTR) => {}
                Err(e) => return Err(e.into()),
            }
        } else {
            thread::sleep(TICK);
        }
    }
    ensure!(
        input.is_none() && response.end == response.bytes.len() && response.terminal.is_some(),
        "incomplete exchange"
    );
    Ok((response.bytes, eof))
}

pub(crate) fn mapper(stage: &Stage, args: &[impl AsRef<std::ffi::OsStr>]) -> Result<Value> {
    let mut cmd = stage.command("mapper")?;
    cmd.args(args);
    let (raw, _) = Pipes::new(cmd, false)?.run(None).map_err(mapper_error)?;
    mapper_reply(&raw, args).context(Refusal::Mapper)
}

fn mapper_error(error: anyhow::Error) -> anyhow::Error {
    if error.is::<Refusal>() {
        error
    } else if error.is::<io::Error>() || error.is::<rustix::io::Errno>() {
        error.context(Refusal::Io)
    } else {
        error.context(Refusal::Mapper)
    }
}

fn mapper_reply(raw: &[u8], args: &[impl AsRef<std::ffi::OsStr>]) -> Result<Value> {
    let mut reader = raw;
    let reply = codec::parse(&codec::read(&mut reader, MAX_BYTES)?)?;
    let [path] = args else {
        bail!("expected one path")
    };
    let path = path.as_ref().to_str().context("non-UTF-8 path")?;
    ensure!(
        reader.is_empty()
            && Path::new(path).is_absolute()
            && path.len() <= 4096
            && reply == json!({"processVersion":1, "input":{"path":path}}),
        "wrong mapper answer"
    );
    Ok(reply["input"].clone())
}

fn synchronize(channel: &mut UnixStream, child: &Child) -> Result<()> {
    let since = Instant::now();
    channel.set_read_timeout(Some(GRACE))?;
    let result = channel
        .write_all(&[1])
        .map_err(Into::into)
        .and_then(|_| acknowledge(channel));
    if result.is_err() {
        // The owner disappeared while the delivery barrier was closed.
        // Keep it closed through shutdown: neither more input nor an EOF
        // can be mistaken for a release. A lost owner cannot disable reap.
        await_shutdown(child, since + GRACE);
    }
    ensure!(since.elapsed() < GRACE, "late release acknowledgement");
    result
}

fn acknowledge(mut channel: &UnixStream) -> Result<()> {
    read_ack(&mut channel)
}

fn read_ack(channel: &mut impl Read) -> Result<()> {
    let mut reply = [0];
    channel.read_exact(&mut reply)?;
    ensure!(reply != [2], Refusal::Integrity);
    ensure!(reply == [1], "guard refused");
    Ok(())
}

// Preserve a stage refusal even when no paths exist yet, or when a
// substituted file is put back before the owner sees the guard exit.
// Host and transport failures instead close the channel without an ACK.
fn ready<T>(channel: &mut impl Write, result: Result<T>) -> Result<T> {
    match result {
        Ok(value) => {
            channel.write_all(&[1])?;
            Ok(value)
        }
        Err(error) => {
            if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Integrity)) {
                let _ = channel.write_all(&[2]);
            }
            Err(error)
        }
    }
}

// The same absolute Linux clock is available on both sides of exec.
// Neither a new handshake nor a queued success can restart preparation.
fn monotonic() -> io::Result<Duration> {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: clock_gettime fills the supplied timespec on success.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32))
}

struct Handshake<'a> {
    channel: &'a UnixStream,
    until: Duration,
}

impl Handshake<'_> {
    fn left(&self) -> io::Result<Duration> {
        let left = self.until.saturating_sub(monotonic()?);
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(left)
    }
}

impl Read for Handshake<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.channel.set_read_timeout(Some(self.left()?))?;
        let n = self.channel.read(bytes)?;
        self.left()?;
        Ok(n)
    }
}

impl Write for Handshake<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let timeout = self.left()?.min(GRACE);
        self.channel.set_write_timeout(Some(timeout))?;
        let n = self.channel.write(bytes)?;
        self.left()?;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.channel.flush()
    }
}

#[cfg(all(feature = "portable-test", debug_assertions))]
fn delivered(channel: &UnixStream) -> Result<()> {
    // Only exchange can observe a stalled pipe. One large frame can keep
    // making progress for longer than GRACE before the final ACK arrives.
    channel.set_read_timeout(Some(PATIENCE))?;
    acknowledge(channel)?;
    channel.set_read_timeout(Some(GRACE))?;
    Ok(())
}

pub(crate) fn guard() -> Result<()> {
    let mut channel = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    // The owner queues the deadline before spawning this trusted process.
    let mut deadline = [0; 8];
    channel.set_read_timeout(Some(GRACE))?;
    channel.read_exact(&mut deadline)?;
    let mut preparation = Handshake {
        channel: &channel,
        until: Duration::from_nanos(u64::from_be_bytes(deadline)),
    };
    preparation.write_all(&[1])?;
    read_ack(&mut preparation)?;
    let (stage, mut cmd) = ready(
        &mut preparation,
        Stage::resolve(true).and_then(|stage| {
            let cmd = stage.command("activity")?;
            Ok((stage, cmd))
        }),
    )?;
    cmd.env(SETTING, env::var(SETTING)?);
    let pipes = Pipes::new(cmd, true)?;
    let transcript = tempfile::Builder::new()
        .prefix("unclaimed-")
        .tempfile_in(".")?;
    share(transcript.as_file());
    // Only trusted code, empty scratch and unused pipes exist at this point.
    // Give the owner cleanup names in case the guard itself dies. Release
    // still requires a separate start after both pre-commit challenges.
    let name = |path: &Path| {
        path.file_name()
            .and_then(|s| s.to_str())
            .map(str::to_owned)
            .context("invalid temporary name")
    };
    let paths = [name(pipes.scratch.path())?, name(transcript.path())?];
    codec::write(&mut preparation, &serde_json::to_vec(&paths)?)?;
    for _ in 0..2 {
        read_ack(&mut preparation)?;
        ready(&mut preparation, stage.recheck())?;
    }
    channel.set_read_timeout(Some(GRACE))?;
    channel.set_write_timeout(Some(GRACE))?;
    let body = codec::read(&mut channel, MAX_BYTES)?;
    let start = codec::parse(&body)?;
    let attempt = start["attemptId"].as_str().context("missing attempt ID")?;
    let fence = start["fencingToken"].as_str().context("missing fence")?;
    ensure!(
        fence
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_')),
        "bad fence"
    );
    let path = PathBuf::from(transcript_name(fence));
    let mut transcript = transcript.persist_noclobber(&path)?;
    let mut frame = Vec::new();
    codec::write(&mut frame, &body)?;
    let observed = Sha256::new().chain_update(&frame);
    stage.recheck()?;
    let result = pipes.run(Some(Delivery {
        channel: &mut channel,
        frame,
        transcript: &mut transcript,
        attempt,
    }));
    transcript.sync_all()?;
    let (response, exit) = result?;
    // The exchange returned only after writing the entire start, seeing
    // the last complete response and EOF, and reaping the group. Seal those
    // actual bytes, not a reread of either file in the attempts directory.
    let seal = observed
        .chain_update(response)
        .chain_update(codec::canonical(&exit))
        .finalize();
    let mut receipt = tempfile::NamedTempFile::new_in(".")?;
    serde_json::to_writer(&mut receipt, &exit)?;
    receipt.as_file().sync_all()?;
    receipt.persist_noclobber(path.with_extension("exit"))?;
    File::open(".")?.sync_all()?;
    // A dead owner cannot receive the seal. Its replacement never accepts
    // the loose copy, even with an apparently successful exit receipt.
    let _ = channel.write_all(&seal);
    Ok(())
}

// The scheduler releases this exact prepared guard. A weak reference cannot
// keep an unclaimed guard alive. Only the supervision thread can continue
// delivery after the scheduler has dropped its release transaction.
struct Gate {
    channel: UnixStream,
    launched: Mutex<Option<Result<Instant>>>,
}

/// One in-process slot in each direction, each consumed once.
#[derive(Default)]
pub(crate) struct Handoff {
    pending: Mutex<Weak<Gate>>,
    proof: Mutex<Option<(Vec<u8>, Value)>>,
}

impl Handoff {
    pub fn release(&self, start: &Value) -> Result<()> {
        let gate = std::mem::take(&mut *self.pending.lock().unwrap())
            .upgrade()
            .context("missing prepared guard")?;
        let mut channel = &gate.channel;
        let deadline = Instant::now() + PATIENCE + GRACE;
        // A failed or ambiguous send still goes through supervision and
        // fenced abandonment. Never retry the release.
        let sent = codec::write(&mut channel, &codec::canonical(start))
            .and_then(|()| acknowledge(channel))
            .map(|()| deadline);
        *gate.launched.lock().unwrap() = Some(sent);
        Ok(())
    }

    pub fn take(&self) -> Result<(Vec<u8>, Value)> {
        self.proof.lock().unwrap().take().context("missing proof")
    }
}

pub(crate) struct External {
    pub stage: Arc<Stage>,
    pub directory: PathBuf,
    pub setting: String,
    pub handoff: Arc<Handoff>,
}

struct Prepared<'a> {
    host: &'a External,
    child: Child,
    gate: Arc<Gate>,
    prepare_by: Duration,
    cleanup: Option<(PathBuf, PathBuf)>,
    reaped: bool,
}

// Only the staged one-slot process calls this, after reaping its sole
// guard and before starting another. If the guard died mid-spawn, the
// kernel reparents its children here even before any PID could be sent.
// Never signal a numeric PID retained from an earlier delivery.
fn reap_adopted() -> Result<bool> {
    // Start a bounded, cleanup-only sweep even if waiting for the guard
    // already exhausted the settlement budget. Adoption can happen in
    // waves as the leader and then a helper are reparented here.
    let start = Instant::now();
    let mut alone = true;
    loop {
        // SAFETY: no status pointer; this process has a single reaper.
        let pid = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        if pid < 0 {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::ECHILD) => return Ok(alone),
                Some(libc::EINTR) => continue,
                _ => return Err(error.into()),
            }
        }
        alone = false;
        ensure!(start.elapsed() < GRACE, "unreaped application");
        if pid == 0 {
            for task in fs::read_dir("/proc/self/task")? {
                let children = match fs::read_to_string(task?.path().join("children")) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    other => other?,
                };
                for child in children.split_whitespace() {
                    let pid = Pid::from_raw(child.parse()?).context("invalid child")?;
                    // We hold this child waitable throughout signalling.
                    if getpgid(Some(pid)) == Ok(pid) {
                        let _ = kill_process_group(pid, Signal::KILL);
                    }
                    let _ = kill_process(pid, Signal::KILL);
                }
            }
            thread::sleep(TICK);
        }
    }
}

impl Prepared<'_> {
    fn prepared(&self) -> Result<()> {
        // The guard may have died after filling the socket. Its PID is
        // still waitable; check the actual process as well as the channel.
        let fd = pidfd_open(Pid::from_child(&self.child), PidfdFlags::empty())?;
        let mut fds = [
            PollFd::new(&fd, PollFlags::IN),
            PollFd::new(&self.gate.channel, PollFlags::empty()),
        ];
        ensure!(
            !self.stopped()
                && poll(&mut fds, Some(&Timespec::default()))? == 0
                && monotonic()? < self.prepare_by,
            Refusal::Io
        );
        Ok(())
    }

    fn finish(&mut self, deadline: Instant) -> Result<()> {
        let mut forced = None;
        let status = loop {
            if let Some(status) = self.child.try_wait()? {
                break status;
            }
            if let Some(at) = forced {
                ensure!(Instant::now().duration_since(at) < GRACE, "guard stuck");
            } else if Instant::now() >= deadline || self.stopped() {
                forced = Some(Instant::now());
                self.child.kill()?;
            }
            thread::sleep(Duration::from_millis(10));
        };
        self.reaped = true;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        if forced.is_some() {
            // No barrier error can bypass orphan cleanup. This launch is
            // already ineligible for settlement.
            let _ = crate::portable::control::process("guard-before-sweep", 0);
        }
        let alone = reap_adopted()?;
        // A queued success is not timely proof after a scheduling gap,
        // even when the first try_wait finds the guard already dead.
        if forced.is_some() || !status.success() || !alone || Instant::now() >= deadline {
            if let Some((scratch, unused)) = self.cleanup.take() {
                let _ = fs::remove_dir_all(scratch);
                let _ = fs::remove_file(unused);
            }
            bail!("unconfirmed guard exit");
        }
        Ok(())
    }

    fn stopped(&self) -> bool {
        // A group stop (T) is distinct from the observer's ptrace stops (t).
        fs::read_to_string(format!("/proc/{}/stat", self.child.id())).is_ok_and(|stat| {
            stat.rsplit_once(") ")
                .is_some_and(|(_, rest)| rest.starts_with("T "))
        })
    }
}

impl Drop for Prepared<'_> {
    fn drop(&mut self) {
        let _ = self.gate.channel.shutdown(std::net::Shutdown::Both);
        if !self.reaped {
            let _ = self.finish(Instant::now() + GRACE);
        }
    }
}

impl Runner for External {
    fn launch(&self) -> Result<Box<dyn Launch + '_>> {
        let prepare_by = monotonic()? + PATIENCE;
        self.stage.recheck()?;
        stage::private(Path::new(&self.setting))?;
        stage::private(&self.directory)?;
        Attempts::check_space(&self.directory)?;
        adopt()?;
        let program = Program::open()?;
        let (mut channel, peer) = UnixStream::pair()?;
        let nanos = u64::try_from(prepare_by.as_nanos())?;
        channel.write_all(&nanos.to_be_bytes())?;
        // The native mode belongs exclusively to application processes.
        // This is an engine re-exec with a private argv[0] and control socket.
        let mut guard = program.command();
        guard
            .arg0(ROLE)
            .env_clear()
            .env(DESCRIPTOR, &self.stage.path)
            .env(PIN, &self.stage.pin)
            .env(SETTING, &self.setting)
            .current_dir(&self.directory)
            .process_group(0)
            .stdin(OwnedFd::from(peer))
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let file = program.check()?;
        ensure!(monotonic()? < prepare_by, Refusal::Io);
        let child = program.spawn(&mut guard, file)?;
        drop(guard);
        let mut launch = Prepared {
            host: self,
            child,
            prepare_by,
            gate: Arc::new(Gate {
                channel,
                launched: Mutex::new(None),
            }),
            cleanup: None,
            reaped: false,
        };
        let mut channel = Handshake {
            channel: &launch.gate.channel,
            until: prepare_by,
        };
        read_ack(&mut channel)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::process("guard-before-paths", 0)?;
        channel.write_all(&[1])?;
        read_ack(&mut channel)?;
        let [scratch, unused]: [String; 2] =
            serde_json::from_slice(&codec::read(&mut channel, 512)?)?;
        ensure!(
            scratch.starts_with("wharfie-")
                && unused.starts_with("unclaimed-")
                && !scratch.contains('/')
                && !unused.contains('/'),
            "invalid guard paths"
        );
        launch.cleanup = Some((Path::new("/tmp").join(scratch), self.directory.join(unused)));
        launch.prepared()?;
        *self.handoff.pending.lock().unwrap() = Arc::downgrade(&launch.gate);
        Ok(Box::new(launch))
    }

    fn committed(&self, fence: &str) {
        let path = self.directory.join(transcript_name(fence));
        let _ = fs::remove_file(path.with_extension("exit"));
        let _ = fs::remove_file(path);
    }
}

fn finished(directory: &Path, fence: &str, mut channel: &UnixStream) -> Result<(Vec<u8>, Value)> {
    let mut seal = [0; 32];
    channel.read_exact(&mut seal)?;
    ensure!(channel.read(&mut [0])? == 0, "extra guard traffic");
    let path = directory.join(transcript_name(fence));
    let file = stage::open(&path)?;
    ensure!(super::is_released(&file), "busy reporter");
    let mut bytes = Vec::new();
    file.take(evidence::MAX_FILE as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= evidence::MAX_FILE, "oversized transcript");
    let mut facts = Vec::new();
    stage::open(&path.with_extension("exit"))?
        .take(1025)
        .read_to_end(&mut facts)?;
    ensure!(facts.len() <= 1024, "oversized receipt");
    let mut exit = codec::parse(&facts)?;
    codec::keys(&exit, &["leaderExitCode", "stdoutEnded", "groupExited"])?;
    let actual: [u8; 32] = Sha256::new()
        .chain_update(&bytes)
        .chain_update(codec::canonical(&exit))
        .finalize()
        .into();
    ensure!(actual == seal, "changed guard evidence");
    // Only reached after a successful wait for this attempt's own guard.
    exit["reporterStopped"] = json!(true);
    Ok((bytes, exit))
}

impl Launch for Prepared<'_> {
    fn check_ready(&self) -> Result<()> {
        self.host.stage.recheck()?;
        stage::private(Path::new(&self.host.setting))?;
        self.prepared()?;
        let mut challenge = Handshake {
            channel: &self.gate.channel,
            until: self.prepare_by.min(monotonic()? + GRACE),
        };
        challenge.write_all(&[1])?;
        read_ack(&mut challenge)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::process("guard-acknowledged", 0)?;
        challenge.left()?;
        self.gate.channel.set_read_timeout(Some(GRACE))?;
        self.gate.channel.set_write_timeout(Some(GRACE))?;
        self.prepared()
    }

    fn attempt(mut self: Box<Self>, start: &Value, _: Effects) -> Result<Event> {
        let deadline = self
            .gate
            .launched
            .lock()
            .unwrap()
            .take()
            .context("guard not released")??;
        let mut channel = &self.gate.channel;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::delivery("released", start)?;
        channel.write_all(&[1])?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        {
            acknowledge(channel)?;
            crate::portable::control::delivery("mid-header", start)?;
            channel.write_all(&[1])?;
            delivered(channel)?;
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let withheld = crate::portable::control::withhold(start)?;
        self.finish(deadline)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        ensure!(!withheld, "unconfirmed exit");
        let fence = start["fencingToken"].as_str().context("missing fence")?;
        let (bytes, exit) = finished(&self.host.directory, fence, &self.gate.channel)?;
        ensure!(Instant::now() < deadline, "late guard proof");
        let event = evidence::verify(start, &bytes, &exit)?
            .context("foreign evidence")?
            .event;
        let mut slot = self.host.handoff.proof.lock().unwrap();
        ensure!(slot.is_none(), "unconsumed guard proof");
        *slot = Some((bytes, exit));
        Ok(event)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn queued_paths_and_challenges_do_not_renew_preparation() -> Result<()> {
        let (channel, mut guard) = UnixStream::pair()?;
        guard.write_all(&[1])?;
        codec::write(&mut guard, b"paths")?;
        guard.write_all(&[1])?;
        let mut handshake = Handshake {
            channel: &channel,
            until: monotonic()? + Duration::from_millis(100),
        };
        read_ack(&mut handshake)?;
        thread::sleep(handshake.left()?);
        ensure!(codec::read(&mut handshake, 512).is_err());
        ensure!(codec::read(&mut &channel, 512)? == b"paths");
        ensure!(read_ack(&mut handshake).is_err());
        acknowledge(&channel)?;
        Ok(())
    }

    #[test]
    fn a_silent_mapper_gets_its_full_deadline_after_slow_child_setup() -> Result<()> {
        let (out, writer) = io::pipe()?;
        nonblocking(&out)?;
        let mut command = Command::new("/bin/sleep");
        command.arg("30").stdout(writer).process_group(0);
        // SAFETY: poll with zero descriptors is an async-signal-safe
        // delay in the child, entirely before exec.
        unsafe {
            command.pre_exec(|| {
                if libc::poll(std::ptr::null_mut(), 0, 500) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let pipes = Pipes {
            input: None,
            output: File::from(OwnedFd::from(out)),
            command,
            scratch: tempfile::tempdir()?,
        };
        let start = Instant::now();
        let error = pipes.run(None).unwrap_err();
        let elapsed = start.elapsed();
        ensure!(error.to_string() == "supervision timeout");
        ensure!(elapsed >= GRACE + Duration::from_millis(500));
        ensure!(elapsed < GRACE + Duration::from_secs(2));
        Ok(())
    }

    pub(crate) enum Sender {
        Orderly,
        HoldOpen,
        AfterEof(usize),
    }

    /// Give a sender time to finish its own shutdown after writing a
    /// forbidden component. Observe the exit, not just a rejected decoder.
    pub(crate) fn rejected_exchange(start: &Value, traffic: &[u8], sender: Sender) -> Result<()> {
        use std::{io::Seek, os::unix::process::ExitStatusExt};

        let tail = match sender {
            Sender::AfterEof(n) => n,
            _ => 0,
        };
        let held = matches!(sender, Sender::HoldOpen);
        let mut reply = tempfile::NamedTempFile::new()?;
        reply.write_all(traffic)?;
        let mut frame = Vec::new();
        codec::write(&mut frame, &codec::canonical(start))?;
        let (mut controller, mut channel) = UnixStream::pair()?;
        controller.write_all(&[1, 1])?;
        let (reader, input) = io::pipe()?;
        let mut remaining = reader.try_clone()?;
        let (out, writer) = io::pipe()?;
        nonblocking(&input)?;
        nonblocking(&out)?;
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-ec")
            .arg(
                r#"dd bs="$1" count=1 iflag=fullblock of=/dev/null status=none
                   dd if="$2" bs=4096 count=1 status=none
                   if test "$4" = hold; then exec sleep 30; fi
                   if test "$3" -gt 0; then
                       test "$(wc -c)" -eq 0
                       head -c "$3" /dev/zero
                   fi
                   sleep 0.1"#,
            )
            .arg("orderly-sender")
            .arg(frame.len().to_string())
            .arg(reply.path())
            .arg(tail.to_string())
            .arg(if held { "hold" } else { "exit" })
            .stdin(reader)
            .stdout(writer)
            .process_group(0);
        let mut transcript = tempfile::tempfile()?;
        let started = Instant::now();
        let mut child = cmd.spawn()?;
        drop(cmd);
        let report = exchange(
            &mut child,
            Some(File::from(OwnedFd::from(input))),
            &mut File::from(OwnedFd::from(out)),
            Some(Delivery {
                channel: &mut channel,
                frame,
                transcript: &mut transcript,
                attempt: start["attemptId"].as_str().unwrap(),
            }),
            started,
        )?;
        ensure!(report.response.is_err() && report.alone);
        if held {
            ensure!(report.status.signal() == Some(libc::SIGKILL));
        } else {
            ensure!(report.status.code() == Some(0));
        }
        ensure!(started.elapsed() < GRACE && remaining.read(&mut [0])? == 0);
        transcript.rewind()?;
        let mut observed = Vec::new();
        transcript.read_to_end(&mut observed)?;
        let mut raw = observed.as_slice();
        ensure!(codec::read(&mut raw, MAX_BYTES)? == codec::canonical(start));
        ensure!(raw.strip_prefix(traffic) == Some(vec![0; tail].as_slice()));
        Ok(())
    }

    #[cfg(all(feature = "portable-test", debug_assertions))]
    #[test]
    fn the_final_delivery_ack_allows_slow_progress_but_not_a_stall() -> Result<()> {
        let mut reply = tempfile::NamedTempFile::new()?;
        let body = json!({"protocol":"wharfie.activity","protocolVersion":1,
            "attemptId":"a","type":"completed","sequence":1,"result":null});
        codec::write(&mut reply, &codec::canonical(&body))?;
        for stall in [false, true] {
            let (mut owner, mut channel) = UnixStream::pair()?;
            owner.set_read_timeout(Some(GRACE))?;
            let (reader, input) = io::pipe()?;
            let (out, writer) = io::pipe()?;
            nonblocking(&input)?;
            nonblocking(&out)?;
            let mut cmd = if stall {
                let mut cmd = Command::new("/bin/sleep");
                cmd.arg("30");
                cmd
            } else {
                // Drain 64 KiB at a time, faster than the inactivity bound
                // but much slower than a single five-second ACK deadline.
                let mut cmd = Command::new("/bin/sh");
                cmd.arg("-ec")
                    .arg(
                        r#"for i in 1 2 3 4 5 6 7 8; do
                            sleep 1
                            dd bs=65536 count=1 iflag=fullblock of=/dev/null status=none
                        done
                        exec cat "$1""#,
                    )
                    .arg("slow-reader")
                    .arg(reply.path());
                cmd
            };
            let mut child = cmd.stdin(reader).stdout(writer).process_group(0).spawn()?;
            drop(cmd);
            let ack = thread::spawn(move || -> Result<Duration> {
                for _ in 0..2 {
                    acknowledge(&owner)?;
                    owner.write_all(&[1])?;
                }
                let start = Instant::now();
                delivered(&owner)?;
                Ok(start.elapsed())
            });
            let start = Instant::now();
            let report = exchange(
                &mut child,
                Some(File::from(OwnedFd::from(input))),
                &mut File::from(OwnedFd::from(out)),
                Some(Delivery {
                    channel: &mut channel,
                    frame: vec![0; 8 * 65536],
                    transcript: &mut tempfile::tempfile()?,
                    attempt: "a",
                }),
                start,
            )?;
            drop(channel);
            let elapsed = ack.join().unwrap();
            ensure!(report.alone);
            if stall {
                ensure!(report.response.unwrap_err().to_string() == "stalled transfer");
                ensure!(!report.status.success() && elapsed.is_err());
                ensure!((GRACE..GRACE + Duration::from_secs(2)).contains(&start.elapsed()));
            } else {
                ensure!(report.status.success() && elapsed? > GRACE);
                ensure!(report.response? == (fs::read(reply.path())?, true));
            }
        }
        Ok(())
    }

    #[test]
    fn invalid_log_or_early_eof_cannot_buy_a_silent_handler_another_minute() -> Result<()> {
        for eof in [true, false] {
            let (mut controller, mut channel) = UnixStream::pair()?;
            controller.write_all(&[1, 1])?;
            let (reader, input) = io::pipe()?;
            let (out, mut writer) = io::pipe()?;
            nonblocking(&out)?;
            if !eof {
                codec::write(
                    &mut writer,
                    &codec::canonical(&json!({"type":"log","level":"info","message":"",
                        "fields":{},"protocol":"wharfie.activity","protocolVersion":1,
                        "attemptId":"a","sequence":2})),
                )?;
            }
            let mut cmd = Command::new("/bin/sleep");
            cmd.arg("30").stdin(reader).process_group(0);
            if eof {
                drop(writer);
            } else {
                cmd.stdout(writer);
            }
            let mut transcript = tempfile::tempfile()?;
            let mut child = cmd.spawn()?;
            drop(cmd);
            let start = Instant::now();
            let report = exchange(
                &mut child,
                Some(File::from(OwnedFd::from(input))),
                &mut File::from(OwnedFd::from(out)),
                Some(Delivery {
                    channel: &mut channel,
                    frame: vec![0, 0],
                    transcript: &mut transcript,
                    attempt: "a",
                }),
                start,
            )?;
            ensure!(report.alone && !report.status.success() && report.response.is_err());
            ensure!(start.elapsed() < GRACE);
        }
        Ok(())
    }
}
