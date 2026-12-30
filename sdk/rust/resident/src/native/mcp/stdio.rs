//! Keep one ordered stream of replies. A full pipe must never hold up the
//! message that cancels a call or tells us the client has gone away.
use super::Message;
use anyhow::{Result, ensure};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
    io::{Errno, read, retry_on_intr, write},
    stdio::{dup2_stdin, dup2_stdout},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs::File,
    io,
    os::fd::{AsFd, OwnedFd},
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant},
};
use wharfie_app::host::MAX_BYTES;

// The largest reply to a call: ID, structured result and its quoted text.
const MAX_REPLY: usize = 4 * MAX_BYTES;

// Only the server may read requests or write replies. Take close-on-exec
// copies before starting threads: even a handler's children or stray println!
// must not consume cancellations, inject replies or keep the pipes open.
pub(super) fn take(concurrency: usize) -> io::Result<(Input, Output)> {
    let stdin = io::stdin().as_fd().try_clone_to_owned()?;
    let stdout = io::stdout().as_fd().try_clone_to_owned()?;
    let null = File::options().read(true).write(true).open("/dev/null")?;
    dup2_stdin(&null)?;
    dup2_stdout(&null)?;
    Ok((Input(stdin), Output::new(stdout, concurrency)?))
}

// stdin and stdout can share an open file description (a terminal or a
// duplex stream). Turning on NONBLOCK for replies then affects reads too.
pub(super) struct Input(OwnedFd);

impl io::Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            match read(&self.0, &mut *buf) {
                Err(Errno::AGAIN) => {
                    poll(&mut [PollFd::new(&self.0, PollFlags::IN)], None)?;
                }
                result => return Ok(result?),
            }
        }
    }
}

pub(super) struct Output {
    stdout: OwnedFd,
    flags: OFlags,
    bytes: VecDeque<u8>,
    max: usize,
}

impl Output {
    // Allow a large reply from every active call. Beyond that, fail the
    // connection rather than block on space.
    fn new(stdout: OwnedFd, concurrency: usize) -> io::Result<Self> {
        let flags = fcntl_getfl(&stdout)?;
        fcntl_setfl(&stdout, flags | OFlags::NONBLOCK)?;
        Ok(Self {
            stdout,
            flags,
            bytes: VecDeque::new(),
            max: MAX_REPLY * (concurrency + 1),
        })
    }

    /// Whether one more call can start. If the client is this far behind on
    /// reading, let calls wait in the queue instead of buffering their results.
    pub fn has_room(&self) -> bool {
        self.bytes.len() < MAX_REPLY
    }

    pub fn send(&mut self, id: &Value, mut reply: Value) -> Result<usize> {
        reply["jsonrpc"] = json!("2.0");
        reply["id"] = id.clone();
        let line = serde_json::to_vec(&reply)?;
        ensure!(
            self.bytes.len() + line.len() < self.max,
            "MCP output backlog exceeded"
        );
        let size = line.len();
        self.bytes.extend(line);
        self.bytes.push_back(b'\n');
        Ok(size)
    }

    // Bypass the process-wide line buffer: no pending flush at process exit.
    fn write(&mut self) -> io::Result<bool> {
        let bytes = self.bytes.as_slices().0;
        match retry_on_intr(|| write(&self.stdout, bytes)) {
            Err(Errno::AGAIN) => Ok(false),
            Err(e) => Err(e.into()),
            Ok(0) => Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => {
                self.bytes.drain(..n);
                Ok(true)
            }
        }
    }

    /// Write while waiting for a message. If a call is only `waiting` for
    /// room, return without a message as soon as there is some.
    pub fn recv(&mut self, rx: &Receiver<Message>, waiting: bool) -> Result<Option<Message>> {
        let mut retry = Duration::from_millis(1);
        while !self.bytes.is_empty() {
            if self.write()? {
                retry = Duration::from_millis(1);
                if waiting && self.has_room() {
                    return Ok(None);
                }
                if let Ok(message) = rx.try_recv() {
                    return Ok(Some(message));
                }
            } else {
                // Wait on *input*, so even a completely stalled client can
                // interrupt the wait immediately with cancellation or EOF.
                match rx.recv_timeout(retry) {
                    Ok(message) => return Ok(Some(message)),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(e) => return Err(e.into()),
                }
                retry = (retry * 2).min(Duration::from_millis(50));
            }
        }
        Ok(Some(rx.recv()?))
    }

    // A client may close its input and still read an earlier reply. Give it
    // a bounded chance to do so, only after signalling all outstanding calls.
    pub fn finish(&mut self) -> io::Result<()> {
        let until = Instant::now() + Duration::from_millis(250);
        while !self.bytes.is_empty() && Instant::now() < until {
            if !self.write()? {
                let left = until.saturating_duration_since(Instant::now());
                let timeout = Timespec::try_from(left).unwrap();
                let mut fd = [PollFd::new(&self.stdout, PollFlags::OUT)];
                poll(&mut fd, Some(&timeout))?;
            }
        }
        Ok(())
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        let _ = fcntl_setfl(&self.stdout, self.flags);
    }
}
