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
use signal_hook::consts::{SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::{
        fd::{AsFd, AsRawFd, OwnedFd},
        unix::{
            fs::{MetadataExt, PermissionsExt},
            net::UnixStream,
            process::CommandExt,
        },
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

// Somebody may signal every process of a service, or press Ctrl-C. Only this
// one can finish supervising the activity, so stay, like the embedded guard.
fn outlast_signals() -> io::Result<()> {
    for signal in [SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2] {
        signal_hook::flag::register(signal, Arc::default())?;
    }
    Ok(())
}

// Exec keeps ignored signals and the mask, and so does Command. Undo both,
// wherever they come from. Call this only between fork and exec.
fn default_signals() -> io::Result<()> {
    // SAFETY: these calls are async-signal-safe and use only this frame.
    unsafe {
        for signal in 1..=64 {
            // This fails only for signals that nobody can ignore.
            libc::signal(signal, libc::SIG_DFL);
        }
        let mut none: libc::sigset_t = std::mem::zeroed();
        if libc::sigemptyset(&mut none) != 0
            || libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut()) != 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

// Use a process lock, not an open-file-description lock. Only the child's
// reference matters: exec releases it even if the launcher is descheduled
// inside spawn and still holds all its descriptors.
fn exec_lock(fd: i32, op: i32) -> bool {
    let lock = libc::flock {
        l_type: libc::F_WRLCK as _,
        l_whence: libc::SEEK_SET as _,
        l_start: 0,
        l_len: 0,
        l_pid: 0,
    };
    // SAFETY: both operations take a pointer to this initialized flock.
    unsafe { libc::fcntl(fd, op, &lock) == 0 }
}

// This one-shot clock is independent of the operator (including SIGSTOP).
// Arm before spawning; sleep in the kernel across exec. It cannot run app
// code, signal a PID, interpret a response or acquire a store lock.
fn exec_clock(fd: i32, peer: i32, owner: i32) -> ! {
    let mut byte = 1u8;
    let mut stamp = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: after fork only async-signal-safe calls, stack scalars and
    // inherited descriptors. Exit without running any Rust destructors.
    unsafe {
        libc::close(owner);
        if libc::write(peer, (&raw const byte).cast(), 1) != 1
            || libc::read(peer, (&raw mut byte).cast(), 1) != 1
            || !exec_lock(fd, libc::F_SETLKW)
            || libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut stamp) != 0
        {
            libc::_exit(1);
        }
        let nanos = (stamp.tv_sec as u64)
            .wrapping_mul(1_000_000_000)
            .wrapping_add(stamp.tv_nsec as u64);
        let sent = libc::write(peer, (&raw const nanos).cast(), 8);
        libc::_exit(i32::from(sent != 8));
    }
}

fn mapper_launch(mut command: Command) -> Result<(Child, Result<Duration>)> {
    use rustix::fs::{MemfdFlags, memfd_create};

    let lock = memfd_create("mapper-exec", MemfdFlags::CLOEXEC)?;
    let fd = lock.as_raw_fd();
    let (mut channel, peer) = UnixStream::pair()?;
    channel.set_read_timeout(Some(GRACE))?;
    let owner = channel.as_raw_fd();
    // SAFETY: the clock child goes straight to exec_clock and _exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error().into());
    }
    if pid == 0 {
        exec_clock(fd, peer.as_raw_fd(), owner);
    }
    drop(peer);
    // SAFETY: both descriptors remain open through spawn. The final
    // pre-exec action uses only fcntl and write. No extra handler fds.
    unsafe {
        command.pre_exec(move || {
            let armed = exec_lock(fd, libc::F_SETLK);
            if !armed || libc::write(owner, [1u8].as_ptr().cast(), 1) != 1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = acknowledge(&channel).and_then(|()| command.spawn().map_err(Into::into));
    let returned = monotonic();
    drop(command);
    // Even on a failed spawn, wake and reap the clock. Only a successful
    // spawn can turn its observation into a mapper deadline.
    let _ = channel.shutdown(std::net::Shutdown::Write);
    let clock = wait_clock(pid);
    let child = child?;
    let observed = clock.and_then(|()| {
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::process("mapper-spawned", 0)?;
        let mut bytes = [0; 8];
        channel.read_exact(&mut bytes)?;
        let stamp = Duration::from_nanos(u64::from_ne_bytes(bytes));
        // Either observer can lose the CPU. Both observations require
        // exec, so the later one never gets to extend the budget.
        Ok(stamp.min(returned?))
    });
    Ok((child, observed))
}

fn wait_clock(pid: i32) -> Result<()> {
    let until = Instant::now() + GRACE;
    let mut forced = false;
    let mut status = 0;
    loop {
        // SAFETY: only the launcher waits for this specific clock process.
        let waited = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if waited == pid {
            ensure!(!forced && status == 0, Refusal::Io);
            return Ok(());
        }
        if waited < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error.into());
        }
        if !forced && Instant::now() >= until {
            forced = true;
            kill_process(Pid::from_raw(pid).context(Refusal::Io)?, Signal::KILL)?;
        }
        ensure!(Instant::now() < until + GRACE, Refusal::Io);
        thread::sleep(TICK);
    }
}

// A prepared guard can wait across several commits. Keep the original
// directory open across that wait and through cleanup. A replacement at
// the same name is neither our working directory nor ours to remove.
struct Scratch {
    path: PathBuf,
    dir: File,
    remove_on_drop: bool,
}

impl Scratch {
    fn new() -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("wharfie-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        let mut scratch = Self::pin(temp.path().to_owned())?;
        let _ = temp.keep();
        scratch.remove_on_drop = true;
        Ok(scratch)
    }

    fn pin(path: PathBuf) -> Result<Self> {
        let dir = stage::private(&path)?;
        Ok(Self {
            path,
            dir,
            remove_on_drop: false,
        })
    }

    fn check_name(&self) -> Result<()> {
        let pinned = self.dir.metadata()?;
        let named = fs::symlink_metadata(&self.path)?;
        ensure!(
            (pinned.dev(), pinned.ino()) == (named.dev(), named.ino()),
            Refusal::Integrity
        );
        Ok(())
    }

    fn ready(&self) -> Result<()> {
        self.check_name()?;
        let meta = self.dir.metadata()?;
        ensure!(
            meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o7777 == 0o700
                && fs::read_dir(&self.path)?.next().is_none(),
            Refusal::Integrity
        );
        self.check_name()
    }

    fn remove(&mut self) -> Result<()> {
        self.remove_on_drop = false;
        self.check_name()?;
        // An empty scratch must still be removable with no free descriptors.
        if fs::remove_dir(&self.path).is_err() {
            self.check_name()?;
            fs::remove_dir_all(&self.path)?;
        }
        ensure!(self.dir.metadata()?.nlink() == 0, Refusal::Integrity);
        Ok(())
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if self.remove_on_drop {
            let _ = self.remove();
        }
    }
}

struct Pipes {
    input: Option<File>,
    output: File,
    command: Command,
    scratch: Scratch,
}

impl Pipes {
    fn new(mut command: Command, activity: bool) -> Result<Self> {
        adopt()?;
        let scratch = Scratch::new()?;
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
            .stderr(Stdio::null())
            .stdout(writer);
        let cwd = scratch.dir.as_raw_fd();
        // SAFETY: the pinned descriptor stays open through spawn and is
        // CLOEXEC. The child only makes async-signal-safe calls here.
        unsafe {
            command.pre_exec(move || {
                if libc::fchdir(cwd) != 0 {
                    return Err(io::Error::last_os_error());
                }
                default_signals()
            });
        }
        Ok(Self {
            input,
            output: File::from(OwnedFd::from(out)),
            command,
            scratch,
        })
    }

    fn run(
        self,
        launch: Option<(Duration, Delivery<'_>)>,
        reply: Option<&Value>,
    ) -> Result<(Vec<u8>, Value)> {
        let Self {
            input,
            mut output,
            mut command,
            scratch,
        } = self;
        scratch.ready()?;
        let (mut child, started, delivery) = if let Some((release, delivery)) = launch {
            let now = monotonic()?;
            // The owner's reader excludes a takeover only until it gives
            // up on our launch ACK. A guard paused after receipt must not
            // load the activity once a replacement may have committed.
            ensure!(
                release <= delivery.received
                    && delivery.received - release <= Duration::from_millis(250)
                    && now < release + GRACE,
                "expired grant"
            );
            let child = command.spawn()?;
            drop(command);
            (child, Ok(release), Some(delivery))
        } else {
            let (child, started) = mapper_launch(command)?;
            (child, started, None)
        };
        let result = match started {
            Ok(at) => exchange(&mut child, input, &mut output, delivery, reply, at),
            Err(error) => reap_group(&mut child, Instant::now() + GRACE).map(|group| Report {
                response: Err(error.context(Refusal::Io)),
                status: group.status,
                alone: group.alone,
            }),
        };
        Self::complete(scratch, result)
    }

    fn complete(mut scratch: Scratch, result: Result<Report>) -> Result<(Vec<u8>, Value)> {
        let report = match result {
            Ok(report) => report,
            Err(error) => {
                // Scratch may still be live. Never remove it under a helper.
                scratch.remove_on_drop = false;
                return Err(error.context(Refusal::Io));
            }
        };
        scratch.remove()?;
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
    received: Duration,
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
    // The only body a mapper may send. None refuses them all.
    reply: Option<Value>,
    terminal: Option<Instant>,
}

impl Response {
    fn append(&mut self, chunk: &[u8], attempt: Option<&str>, read_at: Instant) -> Result<()> {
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
            if attempt.is_some() {
                self.traffic.check_length(size)?;
            }
            let next = self.end + 4 + size;
            if next > self.bytes.len() {
                break;
            }
            let body = &self.bytes[self.end + 4..next];
            let terminal = match attempt {
                Some(id) => self.traffic.accept(id, body)?["type"] != "log",
                None => {
                    // A complete wrong answer is invalid traffic already,
                    // not a terminal that still has five seconds to exit.
                    let answer = codec::parse(body)?;
                    ensure!(self.reply == Some(answer), "wrong mapper answer");
                    true
                }
            };
            self.end = next;
            if terminal {
                self.terminal = Some(read_at);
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

struct Rejection {
    at: Instant,
    // Losing the owner at a delivery barrier must not send even EOF.
    // Keep that writer until the group has been accounted for.
    _held_input: Option<File>,
}

impl Rejection {
    fn traffic(at: Instant) -> Self {
        Self {
            at,
            _held_input: None,
        }
    }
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
    reply: Option<&Value>,
    started: Duration,
) -> Result<Report> {
    let limit = if delivery.is_some() { PATIENCE } else { GRACE };
    let end = started + limit;
    let mut rejected = None;
    // Returning from transfer closes the writer (including Watch's copy)
    // except when the delivery barrier must remain closed through reap.
    let response = transfer(
        child,
        input,
        output,
        delivery.as_mut(),
        reply,
        end,
        &mut rejected,
    );
    let detected = Instant::now();
    // Keep the cross-process deadline in CLOCK_MONOTONIC throughout.
    // Even a clock failure must reach reap, without a timely outcome.
    let now = monotonic().unwrap_or(Duration::MAX);
    let latest = detected + (end + GRACE).saturating_sub(now);
    let since = rejected.as_ref().map_or(detected, |r| r.at);
    let deadline = (since + GRACE).min(latest);
    if rejected.is_some() {
        // Reserve part of this same grace period for SIGKILL and reap.
        let until = (detected + end.saturating_sub(now)).min(deadline - Duration::from_secs(1));
        drain_output(child, output, delivery, until);
    } else if let Some(d) = &delivery
        && response.is_err()
        && now >= end
    {
        // The exercise expired: no response can now settle. Terminate the
        // whole group, allowing handlers to close their pipes before the
        // hard kill. Both phases spend the original cleanup budget.
        // A clock sample can precede the actual write. Never credit that
        // gap as live exercise. Receipt precedes spawn and cannot extend
        // either settlement eligibility or the original cleanup cap.
        let wait = (d.received + PATIENCE).saturating_sub(now);
        if !wait.is_zero() {
            thread::sleep(wait);
        }
        let _ = kill_process_group(Pid::from_child(child), Signal::TERM);
        let until = (Instant::now() + Duration::from_millis(250)).min(deadline);
        drain_output(child, output, delivery, until);
    }
    account(child, response, end, deadline)
}

fn account(
    child: &mut Child,
    response: Result<(Vec<u8>, bool)>,
    end: Duration,
    deadline: Instant,
) -> Result<Report> {
    let group = reap_group(child, deadline)?;
    // Return accounted failures in the report: the scratch directory can
    // now be removed, even though late evidence can never settle.
    let response = if !group.timely {
        Err(Refusal::Io.into())
    } else {
        response.and_then(|value| {
            ensure!(monotonic()? < end, "late exchange");
            Ok(value)
        })
    };
    Ok(Report {
        response,
        status: group.status,
        alone: group.alone,
    })
}

// Drain concurrently with delivery. Enforce separate bounds on stalled
// transfers, handler time, and exit after the last frame. No retransmission.
fn transfer(
    child: &Child,
    input: Option<File>,
    output: &mut (impl Read + AsFd),
    mut delivery: Option<&mut Delivery<'_>>,
    reply: Option<&Value>,
    end: Duration,
    rejected: &mut Option<Rejection>,
) -> Result<(Vec<u8>, bool)> {
    let attempt = delivery.as_ref().map(|d| d.attempt);
    let pipe = Input::new();
    let mut input = input;
    let mut sent = 0;
    let mut response = Response {
        reply: reply.cloned(),
        ..Response::default()
    };
    let mut eof = false;
    let mut leader_exited = false;
    let mut watch = if let Some(d) = &mut delivery {
        synchronize(d.channel, end, &mut input, rejected)?;
        Some(Watch::observing(&pipe, d.attempt, None, || false))
    } else {
        None
    };
    // The pipe can stall only while we have permission to write it.
    let mut progress = Instant::now();
    let mapper = delivery
        .is_none()
        .then(|| pidfd_open(Pid::from_child(child), PidfdFlags::empty()))
        .transpose()?;
    #[cfg(all(feature = "portable-test", debug_assertions))]
    if mapper.is_some() {
        crate::portable::control::process("mapper-pidfd", 0)?;
    }
    let mut mapper_exited = false;
    let mut buffer = [0; 16384];
    loop {
        let incomplete = input.is_some() || response.end != response.bytes.len();
        ensure!(
            !incomplete || progress.elapsed() < GRACE,
            "stalled transfer"
        );
        ensure!(
            monotonic()? < end && response.terminal.is_none_or(|at| at.elapsed() < GRACE),
            "supervision timeout"
        );
        if let Some(watch) = &mut watch {
            ensure!(watch.look().is_none(), "watchdog expired");
        }
        // Check for already queued output before writing more input. A
        // final successful write must not legitimize a premature response.
        // These pipes are nonblocking. A descheduled guard cannot move a
        // terminal's exit deadline past a read that has already succeeded.
        let read_at = Instant::now();
        let read = match output.read(&mut buffer) {
            Ok(0) => {
                if response.terminal.is_none() {
                    *rejected = Some(Rejection::traffic(Instant::now()));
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
            let observed = Instant::now();
            // Retain the physical prefix before deciding what the bytes
            // mean. Even the first premature chunk precedes the shutdown
            // drain and must count against the same evidence bound.
            if let Some(d) = &mut delivery {
                let left = evidence::MAX_FILE.saturating_sub(sent + response.bytes.len());
                d.transcript.write_all(&buffer[..read.min(left)])?;
            }
            if input.is_some() {
                *rejected = Some(Rejection::traffic(observed));
                bail!("unexpected bytes");
            }
            if incomplete && progress.elapsed() >= GRACE {
                *rejected = Some(Rejection::traffic(progress + GRACE));
                bail!("stalled transfer");
            }
            progress = read_at;
            if let Err(error) = response.append(&buffer[..read], attempt, read_at) {
                *rejected = Some(Rejection::traffic(response.terminal.unwrap_or(progress)));
                return Err(error);
            }
            continue;
        }
        if let (Some(d), Some(writer)) = (&mut delivery, input.as_mut()) {
            let rest = &d.frame[sent..];
            #[cfg(all(feature = "portable-test", debug_assertions))]
            let rest = if sent < 2 { &rest[..2 - sent] } else { rest };
            let write_at = Instant::now();
            match writer.write(rest) {
                Ok(0) => bail!("closed input"),
                Ok(n) => {
                    d.transcript.write_all(&rest[..n])?;
                    sent += n;
                    ensure!(progress.elapsed() < GRACE, "stalled transfer");
                    progress = write_at;
                    #[cfg(all(feature = "portable-test", debug_assertions))]
                    if sent == 2 {
                        synchronize(d.channel, end, &mut input, rejected)?;
                        progress = Instant::now();
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
            if sent == d.frame.len() {
                let writer = input.take().context("missing input")?;
                let _ = pipe.set(Mutex::new(writer));
                // Losing this notification after delivery never stops the
                // independent supervisor or initiates a second write.
                #[cfg(all(feature = "portable-test", debug_assertions))]
                let _ = Handshake {
                    channel: d.channel,
                    until: end,
                }
                .write_all(&[1]);
            }
        }
        let exited = if mapper.is_some() {
            mapper_exited
        } else {
            !running(Pid::from_child(child))
        };
        if exited {
            if eof {
                let timely = response.terminal.is_some_and(|at| at.elapsed() < GRACE);
                ensure!(monotonic()? < end && timely, "late exit");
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
            let left = end.saturating_sub(monotonic()?);
            let timeout = Timespec::try_from(left).unwrap();
            match poll(&mut fds[..count], Some(&timeout)) {
                Ok(_) => {
                    for fd in &fds[..count] {
                        let invalid = PollFlags::ERR | PollFlags::NVAL;
                        ensure!(!fd.revents().intersects(invalid), Refusal::Io);
                    }
                    mapper_exited = fds[0].revents().contains(PollFlags::IN);
                }
                Err(rustix::io::Errno::INTR) => {}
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
    #[cfg(all(feature = "portable-test", debug_assertions))]
    crate::portable::control::process("mapper-before-command", 0)?;
    let mut cmd = stage.command("mapper")?;
    cmd.args(args);
    let reply = mapper_answer(args);
    Pipes::new(cmd, false)?
        .run(None, reply.as_ref())
        .map_err(mapper_error)?;
    // The exchange accepted exactly this reply, and nothing else.
    Ok(reply.context(Refusal::Mapper)?["input"].clone())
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

// One absolute UTF-8 path has one valid answer. The mapper also runs for
// any other suffix, but then no reply at all can be accepted.
fn mapper_answer(args: &[impl AsRef<std::ffi::OsStr>]) -> Option<Value> {
    let [path] = args else { return None };
    let path = path.as_ref().to_str()?;
    let valid = Path::new(path).is_absolute() && path.len() <= 4096;
    valid.then(|| json!({"processVersion":1, "input":{"path":path}}))
}

fn synchronize(
    channel: &UnixStream,
    end: Duration,
    input: &mut Option<File>,
    rejected: &mut Option<Rejection>,
) -> Result<()> {
    // Only the owner knows when a control exchange actually starts.
    // Permission, like spawn, spends the original exercise budget.
    let mut barrier = Handshake {
        channel,
        until: end,
    };
    let result = barrier
        .write_all(&[1])
        .map_err(Into::into)
        .and_then(|_| read_ack(&mut barrier));
    if result.is_err() && monotonic()? < end {
        // Start the one shutdown window at loss of permission. At expiry
        // leave termination to the exercise watchdog in exchange instead.
        *rejected = Some(Rejection {
            at: Instant::now(),
            _held_input: input.take(),
        });
    }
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

pub(crate) fn guard() -> Result<()> {
    // The owner claims nothing before our first byte, which follows this.
    outlast_signals()?;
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
    let setting = env::var(SETTING)?;
    cmd.env(SETTING, &setting);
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
    let paths = [name(&pipes.scratch.path)?, name(transcript.path())?];
    codec::write(&mut preparation, &serde_json::to_vec(&paths)?)?;
    let check = || -> Result<()> {
        stage.recheck()?;
        stage::private(Path::new(&setting))?;
        pipes.scratch.ready()
    };
    for _ in 0..2 {
        read_ack(&mut preparation)?;
        ready(&mut preparation, check())?;
    }
    // STARTED must still commit and the owner must re-acquire a reader.
    // The second challenge did not end preparation or start the exercise.
    let body = codec::read(&mut preparation, MAX_BYTES)?;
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
    // Merely receiving a start cannot release code. The last check of the
    // stage, settings and scratch precedes a distinct, single-use grant
    // from the fenced owner. Without it STARTED blocks, but never runs.
    ready(&mut preparation, check())?;
    let mut grant = [0; 8];
    preparation.read_exact(&mut grant)?;
    let release = Duration::from_nanos(u64::from_be_bytes(grant));
    let delivery = Delivery {
        received: monotonic()?,
        channel: &mut channel,
        frame,
        transcript: &mut transcript,
        attempt,
    };
    let result = pipes.run(Some((release, delivery)), None);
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
    let _ = Handshake {
        channel: &channel,
        until: release + PATIENCE + GRACE,
    }
    .write_all(&seal);
    Ok(())
}

// The scheduler releases this exact prepared guard. A weak reference cannot
// keep an unclaimed guard alive. Only the supervision thread can continue
// delivery after the scheduler has dropped its release transaction.
struct Gate {
    channel: UnixStream,
    prepare_by: Duration,
    launched: Mutex<Option<Result<Duration>>>,
}

impl Gate {
    fn preparation(&self) -> Handshake<'_> {
        Handshake {
            channel: &self.channel,
            until: self.prepare_by,
        }
    }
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
        let mut channel = gate.preparation();
        // A failed or ambiguous send still goes through supervision and
        // fenced abandonment. Never retry the release.
        let sent = (|| -> Result<Duration> {
            // The caller's reader excludes every writer until the launch
            // ACK. Never hold it for the rest of preparation or exercise:
            // a live guard has five seconds to answer each of the two.
            channel.until = channel.until.min(monotonic()? + GRACE);
            codec::write(&mut channel, &codec::canonical(start))?;
            read_ack(&mut channel)?;
            // The caller checked its fence. A takeover must still wait.
            #[cfg(all(feature = "portable-test", debug_assertions))]
            crate::portable::control::delivery("before-grant", start)?;
            let release = monotonic()?;
            let grant = u64::try_from(release.as_nanos())?.to_be_bytes();
            ensure!(channel.write(&grant)? == grant.len(), "partial release");
            // Only the grant changes clocks. Spawn, delivery permissions
            // and the final delivery ACK all spend this same minute.
            channel.until = release + GRACE;
            read_ack(&mut channel)?;
            Ok(release + PATIENCE)
        })();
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
    cleanup_by: Option<Instant>,
    cleanup: Option<(Scratch, PathBuf)>,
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
                && monotonic()? < self.gate.prepare_by,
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
            if let Some((mut scratch, unused)) = self.cleanup.take() {
                let _ = scratch.remove();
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
            let until = Instant::now() + GRACE;
            let _ = self.finish(self.cleanup_by.unwrap_or(until).min(until));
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
            gate: Arc::new(Gate {
                channel,
                prepare_by,
                launched: Mutex::new(None),
            }),
            cleanup_by: None,
            cleanup: None,
            reaped: false,
        };
        let mut channel = launch.gate.preparation();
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
        let scratch = Scratch::pin(Path::new("/tmp").join(scratch))?;
        launch.cleanup = Some((scratch, self.directory.join(unused)));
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

fn finished(directory: &Path, fence: &str, channel: &mut impl Read) -> Result<(Vec<u8>, Value)> {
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
        let mut challenge = self.gate.preparation();
        // Bound the live challenge under the writer lock. Once the ACK
        // arrives, the original preparation deadline still governs commit.
        challenge.until = challenge.until.min(monotonic()? + GRACE);
        challenge.write_all(&[1])?;
        read_ack(&mut challenge)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::process("guard-acknowledged", 0)?;
        // An ACK describes the past. Look again at the commit boundary,
        // at the live guard last of all.
        stage::private(Path::new(&self.host.setting))?;
        self.prepared()
    }

    fn attempt(mut self: Box<Self>, start: &Value, _: Effects) -> Result<Event> {
        let end = self
            .gate
            .launched
            .lock()
            .unwrap()
            .take()
            .context("guard not released")??;
        let deadline = Instant::now() + (end + GRACE).saturating_sub(monotonic()?);
        self.cleanup_by = Some(deadline);
        let mut channel = Handshake {
            channel: &self.gate.channel,
            until: end,
        };
        channel.left()?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::delivery("released", start)?;
        channel.write_all(&[1])?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        {
            read_ack(&mut channel)?;
            crate::portable::control::delivery("mid-header", start)?;
            channel.write_all(&[1])?;
            // Only the guard can observe a stall. A large frame can keep
            // making progress for longer than GRACE before its final ACK.
            read_ack(&mut channel)?;
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let withheld = crate::portable::control::withhold(start)?;
        self.finish(deadline)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        ensure!(!withheld, "unconfirmed exit");
        let fence = start["fencingToken"].as_str().context("missing fence")?;
        let mut proof = Handshake {
            channel: &self.gate.channel,
            until: end + GRACE,
        };
        let (bytes, exit) = finished(&self.host.directory, fence, &mut proof)?;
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
    use std::os::fd::BorrowedFd;

    #[test]
    fn prepared_scratch_must_stay_private_empty_and_linked() -> Result<()> {
        let mut scratch = Scratch::new()?;
        scratch.ready()?;
        fs::set_permissions(&scratch.path, fs::Permissions::from_mode(0o755))?;
        assert!(scratch.ready().is_err());
        fs::set_permissions(&scratch.path, fs::Permissions::from_mode(0o700))?;
        fs::write(scratch.path.join("old"), b"stale")?;
        assert!(scratch.ready().is_err());
        fs::remove_file(scratch.path.join("old"))?;
        scratch.ready()?;
        let moved = tempfile::tempdir_in("/tmp")?;
        let original = moved.path().join("original");
        fs::rename(&scratch.path, &original)?;
        fs::create_dir(&scratch.path)?;
        fs::set_permissions(&scratch.path, fs::Permissions::from_mode(0o700))?;
        assert!(scratch.ready().is_err() && scratch.remove().is_err());
        assert!(original.is_dir() && scratch.path.is_dir());
        fs::remove_dir(&scratch.path)?;
        Ok(())
    }

    #[test]
    fn a_name_exchange_after_the_last_check_cannot_redirect_child_cwd() -> Result<()> {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-ec").arg("printf worked > child");
        let pipes = Pipes::new(cmd, false)?;
        let original = tempfile::tempdir_in("/tmp")?;
        let moved = original.path().join("moved");
        let mut scratch = pipes.scratch;
        scratch.ready()?;
        fs::rename(&scratch.path, &moved)?;
        fs::create_dir(&scratch.path)?;
        let mut cmd = pipes.command;
        assert!(cmd.status()?.success());
        assert_eq!(fs::read(moved.join("child"))?, b"worked");
        assert!(fs::read_dir(&scratch.path)?.next().is_none());
        assert!(scratch.remove().is_err());
        fs::remove_dir(&scratch.path)?;
        Ok(())
    }

    #[test]
    fn an_activity_starts_with_default_signals() -> Result<()> {
        const PROBE: &str = "WHARFIE_TEST_GUARD_SIGNALS";
        if env::var_os(PROBE).is_some() {
            outlast_signals()?;
            // Only builtins: another program could change its own signals.
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-ec")
                .arg(r#"while read -r line; do echo "$line"; done < "/proc/$$/status""#);
            let mut pipes = Pipes::new(cmd, true)?;
            ensure!(pipes.command.status()?.success());
            drop(pipes.command);
            let mut status = String::new();
            pipes.output.read_to_string(&mut status)?;
            for set in ["SigBlk", "SigIgn"] {
                let empty = format!("{set}:\t{:016x}", 0);
                ensure!(status.lines().any(|line| line == empty), "{status}");
            }
            return Ok(());
        }
        let mut guard = Command::new(env::current_exe()?);
        guard
            .arg("an_activity_starts_with_default_signals")
            .env(PROBE, "1");
        // The worker could have inherited either from whoever started it.
        // SAFETY: these calls are async-signal-safe and use only this frame.
        unsafe {
            guard.pre_exec(|| {
                let mut blocked: libc::sigset_t = std::mem::zeroed();
                if libc::sigemptyset(&mut blocked) != 0
                    || libc::sigaddset(&mut blocked, SIGTERM) != 0
                    || libc::sigprocmask(libc::SIG_BLOCK, &blocked, std::ptr::null_mut()) != 0
                    || libc::signal(libc::SIGTSTP, libc::SIG_IGN) == libc::SIG_ERR
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        ensure!(guard.status()?.success());
        Ok(())
    }

    #[test]
    fn a_late_grant_or_launch_never_loads_the_activity() -> Result<()> {
        // A grant that was already old on receipt, then one that arrived
        // at once at a guard paused until its owner stopped waiting.
        let late = Duration::from_millis(251);
        for (age, transit) in [(late, late), (GRACE, Duration::ZERO)] {
            let dir = tempfile::tempdir()?;
            let marker = dir.path().join("loaded");
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-ec")
                .arg(r#": > "$1""#)
                .arg("late-activity")
                .arg(&marker);
            let pipes = Pipes::new(cmd, true)?;
            let path = pipes.scratch.path.clone();
            let (owner, mut channel) = UnixStream::pair()?;
            drop(owner);
            let mut transcript = tempfile::tempfile()?;
            let release = monotonic()? - age;
            let delivery = Delivery {
                received: release + transit,
                channel: &mut channel,
                frame: vec![1, 2],
                transcript: &mut transcript,
                attempt: "a",
            };
            let error = pipes.run(Some((release, delivery)), None).unwrap_err();
            ensure!(error.to_string() == "expired grant", "{error:#}");
            ensure!(!marker.try_exists()? && !path.try_exists()?);
        }
        Ok(())
    }

    fn response_with_512_body_bytes_left() -> Result<Response> {
        let mut response = Response::default();
        let mut send = |bytes: &[u8]| response.append(bytes, Some("a"), Instant::now());
        for sequence in 1..=9 {
            let mut body = codec::canonical(&json!({"protocol":"wharfie.activity",
                "protocolVersion":1,"attemptId":"a","type":"log","sequence":sequence,
                "level":"info","message":"","fields":{}}));
            body.resize(MAX_BYTES - if sequence == 9 { 512 } else { 0 }, b' ');
            send(&(body.len() as u32).to_be_bytes())?;
            send(&body)?;
        }
        Ok(response)
    }

    #[test]
    fn the_last_header_byte_must_fit_the_remaining_raw_budget() -> Result<()> {
        let mut response = response_with_512_body_bytes_left()?;
        let mut send = |bytes: &[u8]| response.append(bytes, Some("a"), Instant::now());
        // A partial prefix is inconclusive. Once the length is known, even
        // a sender that withholds the entire body must start shutdown.
        let prefix = 513_u32.to_be_bytes();
        send(&prefix[..3])?;
        let error = send(&prefix[3..]).unwrap_err();
        assert_eq!(error.to_string(), "excess traffic");
        Ok(())
    }

    #[test]
    fn a_split_terminal_can_use_every_remaining_body_byte() -> Result<()> {
        let mut response = response_with_512_body_bytes_left()?;
        let mut body = codec::canonical(&json!({"protocol":"wharfie.activity",
            "protocolVersion":1,"attemptId":"a","type":"completed","sequence":10,"result":0}));
        body.resize(512, b' ');
        let prefix = 512_u32.to_be_bytes();
        for chunk in [&prefix[..3], &prefix[3..], &body[..511]] {
            response.append(chunk, Some("a"), Instant::now())?;
            assert!(response.terminal.is_none());
        }
        let last = Instant::now();
        response.append(&body[511..], Some("a"), last)?;
        assert_eq!(response.terminal, Some(last));
        assert_eq!(response.end, 9 * MAX_BYTES + 10 * 4);
        Ok(())
    }

    // The guard loses the CPU as soon as it has taken bytes from the pipe.
    struct Descheduled(File);

    impl Read for Descheduled {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            let n = self.0.read(bytes)?;
            if n > 0 {
                thread::sleep(GRACE);
            }
            Ok(n)
        }
    }

    impl AsFd for Descheduled {
        fn as_fd(&self) -> BorrowedFd<'_> {
            self.0.as_fd()
        }
    }

    #[test]
    fn terminal_clock_includes_a_pause_after_the_read() -> Result<()> {
        let reply = json!({"processVersion":1, "input":{"path":"/input"}});
        let mut frame = tempfile::NamedTempFile::new()?;
        codec::write(&mut frame, &codec::canonical(&reply))?;
        let mut cmd = Command::new("/bin/cat");
        cmd.arg(frame.path());
        let mut pipes = Pipes::new(cmd, false)?;
        let mut child = pipes.command.spawn()?;
        drop(pipes.command);
        // The reply is right and the mapper exits at once. Only the time
        // since the read can refuse it.
        let result = transfer(
            &child,
            None,
            &mut Descheduled(pipes.output),
            None,
            Some(&reply),
            monotonic()? + PATIENCE,
            &mut None,
        );
        ensure!(child.wait()?.success());
        ensure!(result.unwrap_err().to_string() == "supervision timeout");
        Ok(())
    }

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
    fn an_expired_preparation_cannot_send_a_start_or_grant() -> Result<()> {
        let (channel, mut guard) = UnixStream::pair()?;
        let gate = Arc::new(Gate {
            channel,
            prepare_by: monotonic()?,
            launched: Mutex::new(None),
        });
        let handoff = Handoff::default();
        *handoff.pending.lock().unwrap() = Arc::downgrade(&gate);
        guard.write_all(&[1, 1])?;
        handoff.release(&json!({"attemptId":"a"}))?;
        let result = gate.launched.lock().unwrap().take().unwrap();
        let error = result.unwrap_err().downcast::<io::Error>()?;
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        guard.set_nonblocking(true)?;
        let error = guard.read(&mut [0]).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        Ok(())
    }

    #[test]
    fn a_missing_second_permission_cannot_restart_the_exercise() -> Result<()> {
        let (mut owner, channel) = UnixStream::pair()?;
        owner.write_all(&[1])?;
        let end = monotonic()? + Duration::from_millis(250);
        let mut rejected = None;
        synchronize(&channel, end, &mut None, &mut rejected)?;
        acknowledge(&owner)?;
        // Leave the socket open. Expiry must take the normal watchdog
        // path, without adding an owner-loss wait before termination.
        ensure!(synchronize(&channel, end, &mut None, &mut rejected).is_err());
        ensure!(rejected.is_none());
        ensure!((end..end + Duration::from_secs(1)).contains(&monotonic()?));
        acknowledge(&owner)?;
        Ok(())
    }

    #[test]
    fn early_output_retains_the_first_chunk_and_the_blocked_tail_in_order() -> Result<()> {
        let (mut controller, mut channel) = UnixStream::pair()?;
        controller.write_all(&[1, 1])?;
        let (reader, input) = io::pipe()?;
        let (out, writer) = io::pipe()?;
        nonblocking(&input)?;
        nonblocking(&out)?;
        // Read just two bytes, then block on more than a pipeful of
        // output before picking up the rest of the delivered prefix.
        let received = tempfile::NamedTempFile::new()?;
        let mut command = Command::new("/bin/sh");
        command
            .arg("-ec")
            .arg(
                r#"dd bs=2 count=1 iflag=fullblock of="$1" status=none
                   printf 'first:'; head -c 131072 /dev/zero; printf ':last'
                   cat >> "$1""#,
            )
            .arg("early-sender")
            .arg(received.path())
            .stdin(reader)
            .stdout(writer)
            .process_group(0);
        let mut child = command.spawn()?;
        drop(command);
        let mut transcript = tempfile::NamedTempFile::new()?;
        let report = exchange(
            &mut child,
            Some(File::from(OwnedFd::from(input))),
            &mut File::from(OwnedFd::from(out)),
            Some(Delivery {
                received: monotonic()?,
                channel: &mut channel,
                frame: vec![1; MAX_BYTES],
                transcript: transcript.as_file_mut(),
                attempt: "a",
            }),
            None,
            monotonic()?,
        )?;
        ensure!(report.response.unwrap_err().to_string() == "unexpected bytes");
        ensure!(report.status.success() && report.alone);
        let mut expected = fs::read(received.path())?;
        ensure!(!expected.is_empty() && expected.len() < MAX_BYTES);
        expected.extend_from_slice(b"first:");
        expected.extend_from_slice(&[0; 131072]);
        expected.extend_from_slice(b":last");
        ensure!(fs::read(transcript.path())? == expected);
        Ok(())
    }

    #[test]
    fn a_preloaded_terminal_never_releases_input_or_overflows_evidence() -> Result<()> {
        use std::io::Seek;

        let mut reply = Vec::new();
        let body = json!({"protocol":"wharfie.activity","protocolVersion":1,
            "attemptId":"a","type":"completed","sequence":1,"result":null});
        codec::write(&mut reply, &codec::canonical(&body))?;
        for oversized in [false, true] {
            // Already readable before even a short input could be written.
            let mut output = tempfile::tempfile()?;
            output.write_all(&reply)?;
            if oversized {
                output.set_len(evidence::MAX_FILE as u64 + 1)?;
            }
            output.rewind()?;
            let mut transcript = tempfile::NamedTempFile::new()?;
            let (mut reader, input) = io::pipe()?;
            let (mut controller, mut channel) = UnixStream::pair()?;
            controller.write_all(&[1, 1])?;
            let mut child = Command::new("/bin/true").process_group(0).spawn()?;
            let report = exchange(
                &mut child,
                Some(File::from(OwnedFd::from(input))),
                &mut output,
                Some(Delivery {
                    received: monotonic()?,
                    channel: &mut channel,
                    frame: vec![1, 2],
                    transcript: transcript.as_file_mut(),
                    attempt: "a",
                }),
                None,
                monotonic()?,
            )?;
            ensure!(report.response.unwrap_err().to_string() == "unexpected bytes");
            ensure!(report.alone && report.status.success() && reader.read(&mut [0])? == 0);
            let bytes = fs::read(transcript.path())?;
            let cap = if oversized {
                evidence::MAX_FILE
            } else {
                reply.len()
            };
            ensure!(bytes.len() == cap && bytes.starts_with(&reply));
            ensure!(bytes[reply.len()..].iter().all(|&b| b == 0));
        }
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
            scratch: Scratch::new()?,
        };
        let path = pipes.scratch.path.clone();
        let start = Instant::now();
        let error = pipes.run(None, None).unwrap_err();
        let elapsed = start.elapsed();
        ensure!(error.to_string() == "supervision timeout");
        ensure!(!path.try_exists()?);
        ensure!(elapsed >= GRACE + Duration::from_millis(500));
        ensure!(elapsed < GRACE + Duration::from_secs(2));
        Ok(())
    }

    #[test]
    fn mapper_exec_while_the_launcher_is_stopped_cannot_restart_the_clock() -> Result<()> {
        const PROBE: &str = "WHARFIE_TEST_STOP_LAUNCHER";
        if let Some(marker) = env::var_os(PROBE) {
            let (out, writer) = io::pipe()?;
            nonblocking(&out)?;
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-ec")
                .arg(r#"printf '\000\000\000\002{}'; printf done > "$1""#)
                .arg("quick-mapper")
                .arg(marker)
                .stdout(writer)
                .process_group(0);
            // SAFETY: stop just the isolated launcher before it could
            // possibly return from spawn. No Rust code runs in the child
            // apart from checking the result of the signal-safe kill.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::kill(libc::getppid(), libc::SIGSTOP) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let pipes = Pipes {
                input: None,
                output: File::from(OwnedFd::from(out)),
                command: cmd,
                scratch: Scratch::new()?,
            };
            let path = pipes.scratch.path.clone();
            let error = pipes.run(None, Some(&json!({}))).unwrap_err();
            ensure!(error.to_string() == "supervision timeout");
            ensure!(!path.try_exists()?);
            return Ok(());
        }
        let dir = tempfile::tempdir()?;
        let marker = dir.path().join("mapper-exited");
        let mut launcher = Command::new(env::current_exe()?)
            .arg("mapper_exec_while_the_launcher_is_stopped")
            .env(PROBE, &marker)
            .spawn()?;
        let pid = Pid::from_child(&launcher);
        let status = format!("/proc/{pid}/stat");
        let start = Instant::now();
        while fs::read(&marker).ok().as_deref() != Some(b"done")
            || !fs::read_to_string(&status)?.contains(") T ")
        {
            if start.elapsed() >= GRACE {
                let _ = launcher.kill();
                let _ = launcher.wait();
                bail!("missing stopped launcher or mapper output");
            }
            thread::sleep(TICK);
        }
        thread::sleep(GRACE + Duration::from_millis(100));
        kill_process(pid, Signal::CONT)?;
        ensure!(launcher.wait()?.success());
        Ok(())
    }

    #[test]
    fn a_wrong_mapper_reply_starts_shutdown_while_the_mapper_lives() -> Result<()> {
        assert!(mapper_answer(&["relative"]).is_none() && mapper_answer(&["/a", "/b"]).is_none());
        let expected = mapper_answer(&["/input"]).context("missing answer")?;
        for (wrong, reply) in [
            (json!({}), Some(&expected)),
            (
                json!({"processVersion":2, "input":{"path":"/input"}}),
                Some(&expected),
            ),
            // No answer could repair an invalid suffix.
            (expected.clone(), None),
        ] {
            let mut frame = tempfile::NamedTempFile::new()?;
            codec::write(&mut frame, &codec::canonical(&wrong))?;
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-ec")
                .arg(r#"cat "$1"; exec sleep 30"#)
                .arg("held-mapper")
                .arg(frame.path());
            let pipes = Pipes::new(cmd, false)?;
            let path = pipes.scratch.path.clone();
            let start = Instant::now();
            let error = pipes.run(None, reply).unwrap_err();
            // The sender keeps stdout open. Waiting for its exit would
            // instead end at the mapper deadline as a supervision timeout.
            ensure!(start.elapsed() < GRACE);
            ensure!(error.to_string() == "wrong mapper answer", "{error:#}");
            let error = mapper_error(error);
            let class = error.downcast_ref::<Refusal>();
            ensure!(matches!(class, Some(Refusal::Mapper)));
            ensure!(!path.try_exists()?);
        }
        Ok(())
    }

    #[test]
    fn late_mapper_reaps_cannot_admit_or_strand_scratch() -> Result<()> {
        use rustix::process::{test_kill_process, test_kill_process_group};

        for live in [false, true] {
            let scratch = Scratch::new()?;
            let path = scratch.path.clone();
            let (output, writer) = io::pipe()?;
            nonblocking(&output)?;
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-ec")
                .arg(if live {
                    "exec sleep 30"
                } else {
                    r#"printf '\000\000\000\002{}'"#
                })
                .current_dir(&path)
                .stdout(writer)
                .process_group(0);
            let (mut child, started) = mapper_launch(cmd)?;
            let pid = Pid::from_child(&child);
            let mut output = File::from(OwnedFd::from(output));
            let mut end = started? + GRACE;
            if live {
                end = monotonic()? - GRACE;
            }
            let reply = transfer(
                &child,
                None,
                &mut output,
                None,
                Some(&json!({})),
                end,
                &mut None,
            );
            ensure!(reply.is_ok() != live);
            if !live {
                thread::sleep(end.saturating_sub(monotonic()?));
            }
            let deadline = Instant::now() + (end + GRACE).saturating_sub(monotonic()?);
            let report = account(&mut child, reply, end, deadline)?;
            ensure!(report.alone && report.status.success() != live);
            ensure!(test_kill_process(pid) == Err(rustix::io::Errno::SRCH));
            ensure!(test_kill_process_group(pid) == Err(rustix::io::Errno::SRCH));
            ensure!(path.try_exists()?);
            let error = Pipes::complete(scratch, Ok(report)).unwrap_err();
            if live {
                ensure!(matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Io)));
            } else {
                ensure!(error.to_string() == "late exchange");
            }
            ensure!(!path.try_exists()?);
        }
        Ok(())
    }

    #[test]
    fn expiry_signals_both_held_processes_before_forcing_group_exit() -> Result<()> {
        use std::os::unix::process::ExitStatusExt;

        let (reader, input) = io::pipe()?;
        let (out, writer) = io::pipe()?;
        let (mut observed, notices) = io::pipe()?;
        nonblocking(&input)?;
        nonblocking(&out)?;
        let spawn = |group| -> io::Result<Child> {
            Command::new("/bin/bash")
                .arg("-c")
                .arg(
                    r#"trap 'printf T >&2; printf T' TERM
                       printf R >&2
                       while :; do read -r -t 0.05 || :; done"#,
                )
                .process_group(group)
                .stdin(reader.try_clone()?)
                .stdout(writer.try_clone()?)
                .stderr(notices.try_clone()?)
                .spawn()
        };
        let start = Instant::now();
        let released = monotonic()?;
        // The sample can precede the send. A later launch cannot renew
        // the exercise. Require TERM between receipt + 60 and grant + 60.5.
        thread::sleep(Duration::from_millis(100));
        let received = monotonic()?;
        let since = start.elapsed();
        thread::sleep(Duration::from_millis(500));
        let mut leader = spawn(0)?;
        let mut helper = spawn(leader.id().try_into()?)?;
        drop(writer);
        drop(notices);
        let mut ready = [0; 2];
        observed.read_exact(&mut ready)?;
        ensure!(&ready == b"RR");
        let mut transcript = tempfile::NamedTempFile::new()?;
        let (mut controller, mut channel) = UnixStream::pair()?;
        controller.write_all(&[1, 1])?;
        // Keep the trap readers waiting even after host input closes.
        let _hold = input.try_clone()?;
        let signal = thread::spawn(move || -> io::Result<_> {
            let mut bytes = [0; 2];
            observed.read_exact(&mut bytes)?;
            Ok((bytes, start.elapsed()))
        });
        let report = exchange(
            &mut leader,
            Some(File::from(OwnedFd::from(input))),
            &mut File::from(OwnedFd::from(out)),
            Some(Delivery {
                received,
                channel: &mut channel,
                frame: vec![1, 2],
                transcript: transcript.as_file_mut(),
                attempt: "a",
            }),
            None,
            released,
        )?;
        let reaped = start.elapsed();
        let (notices, signalled) = signal.join().unwrap()?;
        ensure!(&notices == b"TT" && signalled >= since + PATIENCE && signalled < reaped);
        ensure!(signalled < PATIENCE + Duration::from_millis(500));
        ensure!(reaped >= PATIENCE + Duration::from_millis(250) && reaped < PATIENCE + GRACE);
        ensure!(report.response.is_err() && !report.alone);
        ensure!(report.status.signal() == Some(libc::SIGKILL));
        ensure!(helper.wait().unwrap_err().raw_os_error() == Some(libc::ECHILD));
        ensure!(fs::read(transcript.path())? == b"\x01\x02TT");
        Ok(())
    }

    pub(crate) enum Sender {
        Orderly,
        HoldOpen,
        CloseOutput,
        AfterEof(usize),
    }

    /// Give a sender time to finish its own shutdown after writing a
    /// forbidden component. Observe the exit, not just a rejected decoder.
    /// It always consumes the whole start first. Return the reason.
    pub(crate) fn rejected_exchange(
        start: &Value,
        traffic: &[u8],
        sender: Sender,
    ) -> Result<String> {
        use std::{io::Seek, os::unix::process::ExitStatusExt};

        let tail = match sender {
            Sender::AfterEof(n) => n,
            _ => 0,
        };
        let mode = match sender {
            Sender::HoldOpen => "hold",
            Sender::CloseOutput => "close",
            _ => "exit",
        };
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
                   if test "$4" = close; then exec sleep 30 >&-; fi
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
            .arg(mode)
            .stdin(reader)
            .stdout(writer)
            .process_group(0);
        let mut transcript = tempfile::tempfile()?;
        let started = Instant::now();
        let released = monotonic()?;
        let mut child = cmd.spawn()?;
        drop(cmd);
        let report = exchange(
            &mut child,
            Some(File::from(OwnedFd::from(input))),
            &mut File::from(OwnedFd::from(out)),
            Some(Delivery {
                received: released,
                channel: &mut channel,
                frame,
                transcript: &mut transcript,
                attempt: start["attemptId"].as_str().unwrap(),
            }),
            None,
            released,
        )?;
        ensure!(report.response.is_err() && report.alone);
        if mode == "exit" {
            ensure!(report.status.code() == Some(0));
        } else {
            ensure!(report.status.signal() == Some(libc::SIGKILL));
        }
        ensure!(started.elapsed() < GRACE && remaining.read(&mut [0])? == 0);
        transcript.rewind()?;
        let mut observed = Vec::new();
        transcript.read_to_end(&mut observed)?;
        let mut raw = observed.as_slice();
        ensure!(codec::read(&mut raw, MAX_BYTES)? == codec::canonical(start));
        ensure!(raw.strip_prefix(traffic) == Some(vec![0; tail].as_slice()));
        Ok(report.response.unwrap_err().to_string())
    }

    #[cfg(all(feature = "portable-test", debug_assertions))]
    #[test]
    fn the_final_delivery_ack_allows_slow_progress_but_not_a_stall() -> Result<()> {
        let mut reply = tempfile::NamedTempFile::new()?;
        let body = json!({"protocol":"wharfie.activity","protocolVersion":1,
            "attemptId":"a","type":"completed","sequence":1,"result":null});
        codec::write(&mut reply, &codec::canonical(&body))?;
        for stall in [false, true] {
            let (owner, mut channel) = UnixStream::pair()?;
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
            let release = monotonic()?;
            let mut child = cmd.stdin(reader).stdout(writer).process_group(0).spawn()?;
            drop(cmd);
            let ack = thread::spawn(move || -> Result<Duration> {
                let mut permission = Handshake {
                    channel: &owner,
                    until: release + PATIENCE,
                };
                for _ in 0..2 {
                    read_ack(&mut permission)?;
                    permission.write_all(&[1])?;
                }
                let start = Instant::now();
                read_ack(&mut permission)?;
                Ok(start.elapsed())
            });
            let start = Instant::now();
            let report = exchange(
                &mut child,
                Some(File::from(OwnedFd::from(input))),
                &mut File::from(OwnedFd::from(out)),
                Some(Delivery {
                    received: release,
                    channel: &mut channel,
                    frame: vec![0; 8 * 65536],
                    transcript: &mut tempfile::tempfile()?,
                    attempt: "a",
                }),
                None,
                release,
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

    #[cfg(all(feature = "portable-test", debug_assertions))]
    #[test]
    fn losing_the_owner_at_a_long_pause_leaves_one_full_shutdown_window() -> Result<()> {
        use std::os::unix::process::ExitStatusExt;

        for permissions in [0, 1] {
            let (mut owner, mut channel) = UnixStream::pair()?;
            let (reader, input) = io::pipe()?;
            let (out, writer) = io::pipe()?;
            nonblocking(&input)?;
            nonblocking(&out)?;
            let received = tempfile::NamedTempFile::new()?;
            let mut cmd = Command::new("/bin/sh");
            // Any EOF ends this reader with status 0 before the kill.
            // Descriptor 3 keeps the supervised output pipe open.
            cmd.arg("-ec")
                .arg(r#"exec cat 3>&1 > "$1""#)
                .arg("paused-reader")
                .arg(received.path())
                .stdin(reader)
                .stdout(writer)
                .process_group(0);
            let release = monotonic()?;
            let mut child = cmd.spawn()?;
            drop(cmd);
            let lost = thread::spawn(move || -> Result<Instant> {
                acknowledge(&owner)?;
                for _ in 0..permissions {
                    owner.write_all(&[1])?;
                    acknowledge(&owner)?;
                }
                // Longer than the shutdown window, within the ten-second
                // control watchdog. None of it is charged to the guard.
                thread::sleep(GRACE + Duration::from_millis(200));
                Ok(Instant::now())
            });
            let mut transcript = tempfile::NamedTempFile::new()?;
            let report = exchange(
                &mut child,
                Some(File::from(OwnedFd::from(input))),
                &mut File::from(OwnedFd::from(out)),
                Some(Delivery {
                    received: release,
                    channel: &mut channel,
                    frame: vec![0; 64],
                    transcript: transcript.as_file_mut(),
                    attempt: "a",
                }),
                None,
                release,
            )?;
            let elapsed = lost.join().unwrap()?.elapsed();
            ensure!((GRACE - Duration::from_secs(1)..GRACE).contains(&elapsed));
            ensure!(report.response.is_err() && report.alone);
            ensure!(report.status.signal() == Some(libc::SIGKILL));
            let expected = vec![0; 2 * permissions];
            ensure!(fs::read(received.path())? == expected);
            ensure!(fs::read(transcript.path())? == expected);
        }
        Ok(())
    }

    #[test]
    fn invalid_log_or_early_eof_cannot_buy_a_silent_handler_another_minute() -> Result<()> {
        let start = json!({"attemptId":"a","type":"start"});
        let mut log = Vec::new();
        codec::write(
            &mut log,
            &codec::canonical(&json!({"type":"log","level":"info","message":"",
                "fields":{},"protocol":"wharfie.activity","protocolVersion":1,
                "attemptId":"a","sequence":2})),
        )?;
        // Each sender reads the entire start, then stays alive. Output
        // before that point would only prove the premature-bytes check.
        for (traffic, sender, reason) in [
            (b"".as_slice(), Sender::CloseOutput, "premature stdout end"),
            (&log[..], Sender::HoldOpen, "mismatched activity frame"),
        ] {
            assert_eq!(rejected_exchange(&start, traffic, sender)?, reason);
        }
        Ok(())
    }
}
