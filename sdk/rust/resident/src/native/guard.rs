//! A second process beside every activity, for when the resident is killed.
//!
//! It sleeps for as long as the resident lives. After that, the activity may
//! carry on, because its transcript is the only evidence of what it did. The
//! guard then enforces its deadline, passes on a cancellation, and ends
//! whatever the activity leaves running.
//!
//! It belongs to the activity's process group and kills that group, with
//! itself, from inside. While it is a member, the group's ID can't come to
//! mean anything else, and no other process has to remember it.
use super::{
    program::{FileId, Program, running},
    watch::{GRACE, Input, TICK, Watch},
};
use crate::{ledger::Requests, transcript::MAX_FRAME};
use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{FlockOperation, flock},
    io::Errno,
    process::{Pid, Signal, getpgid, getpgrp, getpid, getppid, kill_process_group},
    stdio::dup2_stdout,
};
use serde_json::{Value, json};
use signal_hook::consts::{SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2};
use std::{
    env,
    fs::File,
    io::{self, BufRead, Read, Write},
    mem::ManuallyDrop,
    os::{
        fd::AsFd,
        unix::{fs::FileExt, process::CommandExt},
    },
    path::Path,
    process::{Child, ExitCode, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::Instant,
};
use wharfie_app::host::MODE;

#[cfg(all(feature = "portable", target_os = "linux"))]
pub(crate) mod portable;

/// This role is the resident's own, and the SDK doesn't know it.
pub const ROLE: &str = "guard";

const SENDING: &str = "sending";
const SENT: &str = "sent";
const CANCELLED: &str = "cancelled";

/// What the resident tells its guard about the activity's input, for the case
/// that it dies before the next word. Each word is written at once.
#[derive(Default)]
pub struct Lease(Option<File>);

impl Lease {
    #[cfg(test)]
    pub fn to(guard: impl Into<std::os::fd::OwnedFd>) -> Self {
        Self(Some(File::from(guard.into())))
    }

    fn tell(&self, word: &str) {
        // Without a guard nobody has to know.
        if let Some(mut lease) = self.0.as_ref() {
            let _ = lease.write_all(format!("{word}\n").as_bytes());
        }
    }

    /// Say this before anything shows that there is a frame to send.
    pub fn sending(&self) {
        self.tell(SENDING);
    }

    /// The activity can read the whole start frame, or everything after it.
    pub fn sent(&self) {
        self.tell(SENT);
    }

    /// Say this before a cancellation, which must not be sent twice.
    pub fn cancelling(&self) {
        self.tell(CANCELLED);
    }
}

/// The resident's side. Its end of the guard's stdin closes with it, however
/// the resident ends.
pub struct Guard(Child);

impl Guard {
    pub fn start(
        program: &Program,
        file: FileId,
        activity: &Child,
        ledger: &Path,
        transcripts: &Path,
    ) -> Result<Self> {
        let input = activity.stdin.as_ref().context("missing stdin")?;
        let mut guard = program.role(ROLE);
        guard
            .env_clear()
            .env(MODE, ROLE)
            .arg(ledger)
            .current_dir(transcripts)
            .process_group(activity.id().try_into()?)
            .stdin(Stdio::piped())
            .stdout(input.as_fd().try_clone_to_owned()?)
            .stderr(Stdio::null());
        Ok(Self(program.spawn(&mut guard, file)?))
    }

    /// The activity is about to get this start frame. Until now it would have
    /// ended with the resident.
    pub fn arm(&mut self, start: &Value, transcript: &str) -> Result<Lease> {
        let attempt = json!({
            "transcript": transcript,
            "runId": start["runId"],
            "attemptId": start["attemptId"],
            "deadlineUnixMs": start["deadlineUnixMs"],
        });
        let lease = self.0.stdin.as_mut().context("missing lease")?;
        lease.write_all(format!("{attempt}\n").as_bytes())?;
        Ok(Lease(Some(lease.as_fd().try_clone_to_owned()?.into())))
    }

    /// Do to the guard what the death of the resident would.
    pub fn abandon(&mut self) {
        self.0.stdin = None;
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        // Usually it has already ended with the activity's group.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Every process that can add to a transcript or outlive its activity shares
/// a lock on it. A filesystem without locks leaves this to the operator.
pub fn share(transcript: &File) {
    let _ = flock(transcript, FlockOperation::NonBlockingLockShared);
}

/// Whether any of those processes is left.
pub fn is_shared(transcript: &File) -> bool {
    flock(transcript, FlockOperation::NonBlockingLockExclusive) == Err(Errno::WOULDBLOCK)
}

/// Whether this lock proves that none is left. A filesystem without locks
/// proves nothing.
pub fn is_released(transcript: &File) -> bool {
    flock(transcript, FlockOperation::NonBlockingLockExclusive).is_ok()
}

/// The guard's side.
pub fn run() -> ExitCode {
    let group = getpgrp();
    let parent = getppid().and_then(|parent| getpgid(Some(parent)).ok());
    // Somebody started this by hand, so it is not an activity's group.
    if group == getpid() || parent == Some(group) {
        return ExitCode::FAILURE;
    }
    // An activity may signal its own group, or somebody every process of a
    // service. Without the resident, only this process would know what to do.
    for signal in [SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2] {
        let _ = signal_hook::flag::register(signal, Arc::default());
    }
    let _ = hold(group);
    let _ = kill_process_group(group, Signal::KILL);
    ExitCode::FAILURE
}

/// Return once nothing in the group may go on.
fn hold(activity: Pid) -> Result<()> {
    let ledger = env::args_os().nth(1).context("missing ledger")?;
    let mut lease = io::stdin().lock();
    let mut line = String::new();
    lease.read_line(&mut line)?;
    // If the resident ended before this, the activity has nothing to do yet.
    ensure!(line.ends_with('\n'), "nothing was started");
    // Until the resident ends, the activity is its business. So no error may
    // return from here before that.
    let attempt: Value = serde_json::from_str(&line).unwrap_or_default();
    let transcript = attempt["transcript"].as_str().map(File::open);
    let mut frames = transcript.and_then(Result::ok).map(|transcript| {
        share(&transcript);
        // Keep the lock until this process has killed itself with the group.
        ManuallyDrop::new(Frames::new(transcript))
    });
    let mut told = String::new();
    let _ = lease.read_to_string(&mut told);
    let cancelled = told.lines().any(|word| word == CANCELLED);
    let frames_sent = told.lines().rfind(|word| *word != CANCELLED) == Some(SENT);

    // Hold the only copy, so that replacing it ends the activity's input.
    let input = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let nowhere = File::options().write(true).open("/dev/null")?;
    dup2_stdout(&nowhere)?;
    let input = Input::from(Mutex::new(input));
    let mut nowhere = Some(nowhere);
    let mut end_input = || {
        if let (Some(nowhere), Some(input)) = (nowhere.take(), input.get()) {
            *input.lock().unwrap_or_else(|error| error.into_inner()) = nowhere;
        }
    };
    let run_id = attempt["runId"].as_str().context("missing run ID")?;
    let mut watch = Watch::new(
        &input,
        attempt["attemptId"].as_str().context("missing attempt")?,
        attempt["deadlineUnixMs"].as_u64(),
        Requests::new(ledger.into(), run_id.to_owned()),
    );
    if cancelled {
        watch.already_cancelled();
    }
    // The start frame or a reply may be missing or cut off, and an activity that
    // waits for the rest would never end. Nobody may send it again, because all
    // of it may have arrived. Then the end of the input changes nothing, except
    // that this activity can only be stopped by force. So give it all its time.
    if !frames_sent {
        end_input();
    }
    let mut unanswered = None;
    while running(activity) {
        // Only the resident could commit a managed write and answer it. The
        // end of its input tells the activity that nobody will, and after that
        // it never reports an outcome.
        let stop = if frames.as_mut().is_some_and(|frames| frames.unanswered()) {
            end_input();
            unanswered.get_or_insert_with(Instant::now).elapsed() >= GRACE
        } else {
            watch.look().is_some()
        };
        if stop {
            break;
        }
        thread::sleep(TICK);
    }
    Ok(())
}

/// Reads the transcript as it grows, to see what the activity waits for.
struct Frames {
    transcript: File,
    next: u64,
    waiting: bool,
}

impl Frames {
    fn new(transcript: File) -> Self {
        Self {
            transcript,
            next: 0,
            waiting: false,
        }
    }

    /// Whether the last complete frame is a request for a managed write.
    fn unanswered(&mut self) -> bool {
        while let Ok(frame) = self.read() {
            self.next += 4 + frame.len() as u64;
            self.waiting = serde_json::from_slice::<Value>(&frame)
                .is_ok_and(|frame| frame["type"] == "effect-request");
        }
        self.waiting
    }

    fn read(&self) -> io::Result<Vec<u8>> {
        let mut length = [0; 4];
        self.transcript.read_exact_at(&mut length, self.next)?;
        let length = u32::from_be_bytes(length);
        if u64::from(length) > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut frame = vec![0; length as usize];
        self.transcript.read_exact_at(&mut frame, self.next + 4)?;
        Ok(frame)
    }
}
