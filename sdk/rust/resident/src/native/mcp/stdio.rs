//! Keep one ordered stream of replies. A full pipe must never hold up the
//! message that cancels a call or tells us the client has gone away.
use super::{MAX_CALLS, Message};
use anyhow::{Result, ensure};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
    io::{Errno, read, retry_on_intr, write},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{self, Stdout},
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant},
};
use wharfie_app::host::MAX_BYTES;

// Allow a burst of large concurrent calls (ID, structured result and its
// quoted text). Beyond that, fail the connection rather than block on space.
const MAX_BACKLOG: usize = 4 * MAX_BYTES * (MAX_CALLS + 1);

// stdin and stdout can share an open file description (a terminal or a
// duplex stream). Turning on NONBLOCK for replies then affects reads too.
pub(super) struct Input;

impl io::Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let stdin = io::stdin();
        loop {
            match read(&stdin, &mut *buf) {
                Err(Errno::AGAIN) => {
                    poll(&mut [PollFd::new(&stdin, PollFlags::IN)], None)?;
                }
                result => return Ok(result?),
            }
        }
    }
}

pub(super) struct Output {
    stdout: Stdout,
    flags: OFlags,
    bytes: VecDeque<u8>,
}

impl Output {
    pub fn new() -> io::Result<Self> {
        let stdout = io::stdout();
        let flags = fcntl_getfl(&stdout)?;
        fcntl_setfl(&stdout, flags | OFlags::NONBLOCK)?;
        Ok(Self {
            stdout,
            flags,
            bytes: VecDeque::new(),
        })
    }

    pub fn send(&mut self, id: &Value, mut reply: Value) -> Result<()> {
        reply["jsonrpc"] = json!("2.0");
        reply["id"] = id.clone();
        let line = serde_json::to_vec(&reply)?;
        ensure!(
            self.bytes.len() + line.len() < MAX_BACKLOG,
            "MCP output backlog exceeded"
        );
        self.bytes.extend(line);
        self.bytes.push_back(b'\n');
        Ok(())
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

    pub fn recv(&mut self, rx: &Receiver<Message>) -> Result<Message> {
        let mut retry = Duration::from_millis(1);
        while !self.bytes.is_empty() {
            if self.write()? {
                retry = Duration::from_millis(1);
                if let Ok(message) = rx.try_recv() {
                    return Ok(message);
                }
            } else {
                // Wait on *input*, so even a completely stalled client can
                // interrupt the wait immediately with cancellation or EOF.
                match rx.recv_timeout(retry) {
                    Ok(message) => return Ok(message),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(e) => return Err(e.into()),
                }
                retry = (retry * 2).min(Duration::from_millis(50));
            }
        }
        Ok(rx.recv()?)
    }

    // A client may close its input and still read an earlier reply. Give it
    // a bounded chance to do so, only after signalling all outstanding calls.
    pub fn finish(mut self) -> io::Result<()> {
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
