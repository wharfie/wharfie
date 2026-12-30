//! Decides when an activity has to stop: some time after its deadline or a
//! cancellation, so that it can answer. The resident and, once that is gone,
//! the guard follow the same rules.
use super::guard::Lease;
use crate::{ledger::Requests, now_ms};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use serde_json::json;
use std::{
    fs::File,
    io::Write,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant},
};
use wharfie_app::host::encode;

pub const TICK: Duration = Duration::from_millis(100);

/// Without an answer nobody knows what the activity did, so allow more than
/// the 250 ms that a handler should need. A busy host shouldn't decide this.
pub const GRACE: Duration = Duration::from_secs(5);

/// For what the SDK does by itself: read its input, and exit after its reply.
/// These only stop a wait that would never end.
pub const PATIENCE: Duration = Duration::from_secs(60);

const CLOSED: PollFlags = PollFlags::ERR.union(PollFlags::HUP);

/// The activity's stdin, once it has the whole start frame. Whoever writes to
/// it holds the lock, so that frames can't mix. To answer a request from the
/// activity, hold it from the request to the end of the reply, so that no
/// cancellation comes in between.
pub type Input = OnceLock<Mutex<File>>;

pub struct Watch<'a> {
    input: &'a Input,
    attempt_id: String,
    deadline_ms: Option<u64>,
    requested: Box<dyn FnMut() -> bool + Send + 'a>,
    started: Instant,
    replied: Option<Instant>,
    interrupted: Option<(Instant, &'static str)>,
    unsent: Option<Vec<u8>>,
    /// The guard, which must not send the same cancellation again.
    lease: Option<&'a Lease>,
    /// Set inside the stdin lock right when a `cancel` frame is written.
    cancelled: Arc<AtomicBool>,
}

const IGNORED: &str = "it ignored a cancellation for 5 seconds";

impl<'a> Watch<'a> {
    pub fn new(
        input: &'a Input,
        attempt_id: &str,
        deadline_ms: Option<u64>,
        mut requests: Requests,
    ) -> Self {
        Self::observing(input, attempt_id, deadline_ms, move || requests.requested())
    }

    pub(super) fn observing(
        input: &'a Input,
        attempt_id: &str,
        deadline_ms: Option<u64>,
        requested: impl FnMut() -> bool + Send + 'a,
    ) -> Self {
        Self {
            input,
            attempt_id: attempt_id.to_owned(),
            deadline_ms,
            requested: Box::new(requested),
            started: Instant::now(),
            replied: None,
            interrupted: None,
            unsent: None,
            lease: None,
            cancelled: Arc::default(),
        }
    }

    /// Whether this watch wrote a `cancel` frame to the activity's stdin.
    pub fn cancelled_flag(&self) -> Arc<AtomicBool> {
        self.cancelled.clone()
    }

    /// Announce a cancellation here before it is sent.
    pub fn telling(mut self, lease: &'a Lease) -> Self {
        self.lease = Some(lease);
        self
    }

    /// The resident announced one, so only wait for the answer.
    pub fn already_cancelled(&mut self) {
        self.interrupted = Some((Instant::now(), IGNORED));
    }

    /// Return why the activity has to be stopped now, if it has to.
    pub fn look(&mut self) -> Option<&'static str> {
        let now = Instant::now();
        let Some(input) = self.input.get() else {
            let late = now - self.started >= PATIENCE;
            return late.then_some("it did not read its input for 60 seconds");
        };
        // If somebody is writing to it, look again later.
        let mut input = input.try_lock().ok();
        let pipe = input.as_deref().map_or(PollFlags::empty(), state);
        // The SDK closes its input after its reply, which nothing can change.
        if pipe.intersects(CLOSED) {
            let replied = *self.replied.get_or_insert(now);
            let late = now - replied >= PATIENCE;
            return late.then_some("it did not exit for 60 seconds after its reply");
        }
        // The first interruption counts. A cancellation that comes after the
        // deadline isn't sent, and one before it keeps its whole grace.
        if self.interrupted.is_none() {
            let expired = |at| now_ms().is_ok_and(|now| now >= at);
            if self.deadline_ms.is_some_and(expired) {
                self.interrupted = Some((now, "it went on for 5 seconds after its deadline"));
            } else if (self.requested)() {
                self.interrupted = Some((now, IGNORED));
                self.unsent = cancel(&self.attempt_id);
            }
        }
        // A writable pipe takes PIPE_BUF bytes at once, and this frame is
        // shorter. So a program that doesn't read can't hold up its own end.
        if pipe.contains(PollFlags::OUT)
            && let Some(input) = &mut input
            && let Some(frame) = self.unsent.take()
        {
            // The activity takes a second cancellation for a broken protocol.
            // If this process dies in between, it gets none and is stopped.
            if let Some(lease) = self.lease {
                lease.cancelling();
            }
            if input.write_all(&frame).is_ok() {
                self.cancelled.store(true, Ordering::Release);
            }
        }
        let (since, reason) = self.interrupted?;
        (now - since >= GRACE).then_some(reason)
    }

    /// Look regularly until the activity has exited or has to be stopped.
    pub fn wait(mut self, exited: &Receiver<()>) -> Option<String> {
        while exited.recv_timeout(TICK) == Err(RecvTimeoutError::Timeout) {
            if let Some(reason) = self.look() {
                return Some(format!("stopped, because {reason}"));
            }
        }
        None
    }
}

/// Ask about writing to this pipe. Only then does macOS tell that nobody can
/// read from it any more, which it calls a hangup and Linux an error.
fn state(input: &File) -> PollFlags {
    probe(input).1
}

/// Also return what poll(2) answered, so that a failed test can show it.
fn probe(input: &File) -> (rustix::io::Result<usize>, PollFlags) {
    let mut pipe = [PollFd::new(input, PollFlags::OUT)];
    let answer = poll(&mut pipe, Some(&Timespec::default()));
    (answer, pipe[0].revents())
}

/// The one control frame. The operator's request stays in the ledger, and the
/// activity only learns that it was cancelled.
fn cancel(attempt_id: &str) -> Option<Vec<u8>> {
    let frame = encode(&json!({
        "protocol": "wharfie.activity",
        "protocolVersion": 1,
        "type": "cancel",
        "attemptId": attempt_id,
        "reason": {
            "code": "cancel-requested",
            "name": "ActivityCancellationError",
            "message": "Activity cancelled.",
            "details": {},
        },
    }))?;
    let length = u32::try_from(frame.len()).ok()?;
    Some([&length.to_be_bytes(), frame.as_slice()].concat())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{self, Read},
        os::fd::OwnedFd,
        path::Path,
        thread,
    };

    #[test]
    fn a_cancellation_waits_for_a_frame_that_somebody_else_is_writing() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().canonicalize()?.join("ledger");
        rusqlite::Connection::open(&path)?.execute_batch(
            "CREATE TABLE cancellations(run_id, request_id, observed_ms);
             INSERT INTO cancellations VALUES ('run', 'stop', 1);",
        )?;
        let (mut reader, writer) = io::pipe()?;
        let input = Input::from(Mutex::new(File::from(OwnedFd::from(writer))));
        let requests = |path: &Path| Requests::new(path.into(), "run".into());
        let mut watch = Watch::new(&input, "attempt", None, requests(&path));
        let reply = input.get().unwrap().lock().unwrap();
        assert_eq!(watch.look(), None);
        (&*reply).write_all(b"reply")?;
        drop(reply);
        assert_eq!(watch.look(), None);
        assert_eq!(watch.look(), None);
        drop(watch);
        drop(input);
        let mut received = Vec::new();
        reader.read_to_end(&mut received)?;
        assert_eq!(
            received,
            [&b"reply"[..], &cancel("attempt").unwrap()].concat()
        );
        Ok(())
    }

    #[test]
    fn a_cancellation_fits_in_one_write_and_a_closed_input_is_noticed() -> io::Result<()> {
        // The longest attempt ID that this resident derives has 47 bytes.
        assert!(cancel(&"w".repeat(64)).unwrap().len() <= 512);
        let (reader, writer) = io::pipe()?;
        let input = File::from(OwnedFd::from(writer));
        assert_eq!(state(&input), PollFlags::OUT);
        drop(reader);
        // A watch asks again at every tick. It has to notice within the grace,
        // or a cancellation could stop an activity that has already replied.
        // Read the clock first, so that a busy host can't skip the last probe.
        let dropped = Instant::now();
        for count in 1.. {
            let waited = dropped.elapsed();
            let (answer, flags) = probe(&input);
            if flags.intersects(CLOSED) {
                break;
            }
            assert!(
                waited < GRACE,
                "no ERR or HUP in probe {count} after {waited:?}: poll {answer:?}, {flags:?}"
            );
            thread::sleep(TICK);
        }
        // A guard puts this in place of a pipe that it had to close, which must
        // not look as if the activity had replied.
        let nowhere = File::options().write(true).open("/dev/null")?;
        assert!(!state(&nowhere).intersects(CLOSED));
        Ok(())
    }
}
