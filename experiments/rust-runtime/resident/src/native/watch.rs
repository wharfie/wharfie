//! Decides when an activity has to stop: some time after its deadline or a
//! cancellation, so that it can answer. The resident and, once that is gone,
//! the guard follow the same rules.
use crate::{ledger::Requests, now_ms};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use serde_json::json;
use std::{
    fs::File,
    io::Write,
    sync::{
        OnceLock,
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant},
};
use wharfie_app::host::encode;

pub const TICK: Duration = Duration::from_millis(100);

/// Without an answer nobody knows what the activity did, so allow more than
/// the 250 ms that a handler should need. A busy host shouldn't decide this.
const GRACE: Duration = Duration::from_secs(5);

/// For what the SDK does by itself: read its input, and exit after its reply.
/// These only stop a wait that would never end.
pub const PATIENCE: Duration = Duration::from_secs(60);

const CLOSED: PollFlags = PollFlags::ERR.union(PollFlags::HUP);

pub struct Watch<'a> {
    /// The activity's stdin, once it has the whole start frame.
    input: &'a OnceLock<File>,
    attempt_id: String,
    deadline_ms: Option<u64>,
    requests: Requests,
    started: Instant,
    replied: Option<Instant>,
    interrupted: Option<(Instant, &'static str)>,
    unsent: Option<Vec<u8>>,
    /// The guard, which must not send the same cancellation again.
    guard: Option<File>,
}

const IGNORED: &str = "it ignored a cancellation for 5 seconds";

impl<'a> Watch<'a> {
    pub fn new(
        input: &'a OnceLock<File>,
        attempt_id: &str,
        deadline_ms: Option<u64>,
        requests: Requests,
    ) -> Self {
        Self {
            input,
            attempt_id: attempt_id.to_owned(),
            deadline_ms,
            requests,
            started: Instant::now(),
            replied: None,
            interrupted: None,
            unsent: None,
            guard: None,
        }
    }

    /// Announce a cancellation here before it is sent.
    pub fn telling(mut self, guard: Option<File>) -> Self {
        self.guard = guard;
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
        let pipe = state(input);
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
            } else if self.requests.requested() {
                self.interrupted = Some((now, IGNORED));
                self.unsent = cancel(&self.attempt_id);
            }
        }
        // A writable pipe takes PIPE_BUF bytes at once, and this frame is
        // shorter. So a program that doesn't read can't hold up its own end.
        if pipe.contains(PollFlags::OUT)
            && let Some(frame) = self.unsent.take()
        {
            // The activity takes a second cancellation for a broken protocol.
            // If this process dies in between, it gets none and is stopped.
            if let Some(mut guard) = self.guard.take() {
                let _ = guard.write_all(b"cancelled\n");
            }
            let mut input = input;
            let _ = input.write_all(&frame);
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
    let mut pipe = [PollFd::new(input, PollFlags::OUT)];
    let _ = poll(&mut pipe, Some(&Timespec::default()));
    pipe[0].revents()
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
    use std::{io, os::fd::OwnedFd};

    #[test]
    fn a_cancellation_fits_in_one_write_and_a_closed_input_is_noticed() -> io::Result<()> {
        // The longest attempt ID that this resident derives has 47 bytes.
        assert!(cancel(&"w".repeat(64)).unwrap().len() <= 512);
        let (reader, writer) = io::pipe()?;
        let input = File::from(OwnedFd::from(writer));
        assert_eq!(state(&input), PollFlags::OUT);
        drop(reader);
        assert!(state(&input).intersects(CLOSED));
        Ok(())
    }
}
