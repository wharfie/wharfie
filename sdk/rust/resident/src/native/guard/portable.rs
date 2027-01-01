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
        codec,
        descriptor::SETTING,
        evidence,
        stage::{self, DESCRIPTOR, PIN, Stage},
    },
};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
    process::Pid,
};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::{
        fd::{AsFd, OwnedFd},
        unix::{net::UnixStream, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::MAX_BYTES;

pub(crate) const ROLE: &str = "portable-guard";
const TICK: Duration = Duration::from_millis(2);

fn adopt() -> Result<()> {
    // SAFETY: scalar-only Linux prctl; runs in the dedicated one-shot
    // mapper host or guard, never in an embedding application's process.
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
        let mut child = command.spawn()?;
        drop(command);
        let result = exchange(&child, input, &mut output, delivery);
        let (status, alone) = match reap_group(&mut child, GRACE) {
            Ok(group) => group,
            Err(error) => {
                // Scratch may still be live. Never remove it under a helper.
                let _ = scratch.keep();
                return Err(error);
            }
        };
        scratch.close()?;
        let (bytes, eof) = result?;
        ensure!(alone && status.success() && eof, "unclean activity exit");
        Ok((
            bytes,
            json!({"leaderExitCode":status.code(),"stdoutEnded":eof,"groupExited":alone}),
        ))
    }
}

struct Delivery<'a> {
    channel: &'a mut UnixStream,
    frame: Vec<u8>,
    transcript: &'a mut File,
    attempt: &'a str,
}

// Drain concurrently with delivery. Enforce separate bounds on stalled
// transfers, handler time, and exit after the last frame. End input on
// *any* delivery error. No reconnect or retransmission.
fn exchange(
    child: &Child,
    input: Option<File>,
    output: &mut File,
    mut delivery: Option<Delivery<'_>>,
) -> Result<(Vec<u8>, bool)> {
    let started = Instant::now();
    let activity = delivery.is_some();
    let limit = if activity { PATIENCE } else { GRACE };
    let pipe = Input::new();
    let mut input = input;
    let mut sent = 0;
    let mut received = Vec::new();
    let mut end = 0;
    let mut frames = 0;
    let mut terminal = None;
    let mut eof = false;
    let mut progress = started;
    let mut leader_exited = false;
    let mut watch = if let Some(d) = &mut delivery {
        synchronize(d.channel)?;
        Some(Watch::observing(&pipe, d.attempt, None, || false))
    } else {
        None
    };
    let mut buffer = [0; 16384];
    loop {
        ensure!(
            started.elapsed() < limit && terminal.is_none_or(|at: Instant| at.elapsed() < GRACE),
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
                        synchronize(d.channel)?;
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
                ensure!(terminal.is_some(), "premature stdout end");
                eof = true;
                0
            }
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => 0,
            Err(e) => return Err(e.into()),
        };
        if read != 0 {
            ensure!(input.is_none() && terminal.is_none(), "unexpected bytes");
            if let Some(d) = &mut delivery {
                d.transcript.write_all(&buffer[..read])?;
            }
            progress = Instant::now();
            received.extend_from_slice(&buffer[..read]);
            ensure!(
                received.len()
                    <= if activity {
                        9 * MAX_BYTES + 257 * 4
                    } else {
                        MAX_BYTES + 4
                    },
                "excess output"
            );
            while let Some((header, _)) = received[end..].split_first_chunk() {
                let size = u32::from_be_bytes(*header) as usize;
                ensure!((1..=MAX_BYTES).contains(&size), "bad header");
                let next = end + 4 + size;
                if next > received.len() {
                    break;
                }
                frames += 1;
                ensure!(frames <= 257 && next - 4 * frames <= 9 * MAX_BYTES, "excess traffic");
                let frame = codec::parse(&received[end + 4..next])?;
                end = next;
                if !activity || frame["type"] != "log" {
                    terminal = Some(Instant::now());
                    ensure!(received.len() == end, "trailing bytes");
                    break;
                }
            }
            continue;
        }
        if !running(Pid::from_child(child)) {
            if eof {
                break;
            }
            // Drain once more after observing exit: the writer can close
            // between a WouldBlock and the check for the leader's zombie.
            ensure!(!leader_exited, "helper kept output open");
            leader_exited = true;
            continue;
        }
        ensure!(
            (input.is_none() && end == received.len()) || progress.elapsed() < GRACE,
            "stalled transfer"
        );
        thread::sleep(TICK);
    }
    ensure!(
        input.is_none() && end == received.len() && terminal.is_some(),
        "incomplete exchange"
    );
    Ok((received, eof))
}

pub(crate) fn mapper(stage: &Stage, args: &[impl AsRef<std::ffi::OsStr>]) -> Result<Value> {
    let mut cmd = stage.command("mapper")?;
    cmd.args(args);
    let (raw, _) = Pipes::new(cmd, false)?.run(None)?;
    let mut reader = raw.as_slice();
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

fn synchronize(channel: &mut UnixStream) -> Result<()> {
    channel.write_all(&[1])?;
    acknowledge(channel)
}

fn acknowledge(channel: &mut UnixStream) -> Result<()> {
    let mut reply = [0];
    channel.read_exact(&mut reply)?;
    ensure!(reply == [1], "guard refused");
    Ok(())
}

pub(crate) fn guard() -> Result<()> {
    let mut channel = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    channel.set_read_timeout(Some(PATIENCE))?;
    let stage = Stage::resolve(true)?;
    let mut cmd = stage.command("activity")?;
    cmd.env(SETTING, env::var(SETTING)?);
    let pipes = Pipes::new(cmd, true)?;
    let transcript = tempfile::Builder::new()
        .prefix("unclaimed-")
        .tempfile_in(".")?;
    share(transcript.as_file());
    // Only trusted code, empty scratch and unused pipes exist at this point.
    channel.write_all(&[1])?;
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
    stage.recheck()?;
    let result = pipes.run(Some(Delivery {
        channel: &mut channel,
        frame,
        transcript: &mut transcript,
        attempt,
    }));
    transcript.sync_all()?;
    let (_, exit) = result?;
    let mut receipt = File::create_new(path.with_extension("exit"))?;
    serde_json::to_writer(&mut receipt, &exit)?;
    receipt.sync_all()?;
    File::open(".")?.sync_all()?;
    Ok(())
}

pub(crate) struct External {
    pub stage: Arc<Stage>,
    pub directory: PathBuf,
    pub setting: String,
}

struct Prepared<'a> {
    host: &'a External,
    child: Child,
    channel: UnixStream,
}

impl Drop for Prepared<'_> {
    fn drop(&mut self) {
        let _ = self.channel.shutdown(std::net::Shutdown::Both);
        let _ = self.child.wait();
    }
}

impl Runner for External {
    fn launch(&self) -> Result<Box<dyn Launch + '_>> {
        self.stage
            .recheck()
            .context(crate::portable::Refusal::Integrity)?;
        stage::private(Path::new(&self.setting))?;
        stage::private(&self.directory)?;
        Attempts::check_space(&self.directory)?;
        let program = Program::open()?;
        let (channel, peer) = UnixStream::pair()?;
        channel.set_read_timeout(Some(PATIENCE))?;
        channel.set_write_timeout(Some(GRACE))?;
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
        let child = program.spawn(&mut guard, program.check()?)?;
        let mut launch = Prepared {
            host: self,
            child,
            channel,
        };
        acknowledge(&mut launch.channel)?;
        Ok(Box::new(launch))
    }

    fn committed(&self, fence: &str) {
        let path = self.directory.join(transcript_name(fence));
        let _ = fs::remove_file(path.with_extension("exit"));
        let _ = fs::remove_file(path);
    }
}

pub(crate) fn finished(directory: &Path, fence: &str) -> Result<(Vec<u8>, Value)> {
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
    // Only reached after a successful wait for this attempt's own guard.
    exit["reporterStopped"] = json!(true);
    Ok((bytes, exit))
}

impl Launch for Prepared<'_> {
    fn attempt(mut self: Box<Self>, start: &Value, _: Effects) -> Result<Event> {
        self.host.stage.recheck()?;
        codec::write(&mut self.channel, &codec::canonical(start))?;
        acknowledge(&mut self.channel)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        crate::portable::control::delivery("released", start)?;
        self.channel.write_all(&[1])?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        {
            acknowledge(&mut self.channel)?;
            crate::portable::control::delivery("mid-header", start)?;
            self.channel.write_all(&[1])?;
            acknowledge(&mut self.channel)?;
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let withheld = crate::portable::control::withhold(start)?;
        ensure!(self.child.wait()?.success(), "guard failed");
        #[cfg(all(feature = "portable-test", debug_assertions))]
        ensure!(!withheld, "unconfirmed exit");
        let fence = start["fencingToken"].as_str().context("missing fence")?;
        let (bytes, exit) = finished(&self.host.directory, fence)?;
        Ok(evidence::verify(start, &bytes, &exit)?
            .context("foreign evidence")?
            .event)
    }
}
