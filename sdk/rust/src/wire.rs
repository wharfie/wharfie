//! The reserved pipes. There is no reader thread: a checkpoint polls for a
//! cancellation, keeps an incomplete frame, and never waits for the rest. A
//! synchronous managed effect blocks on stdin until the host answers, cancels
//! or closes the pipe, or the deadline passes. A portable host can wait for
//! its cancellation to be read while it isn't reading, so in that mode a
//! blocked write keeps taking in stdin.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::time::{SystemTime, UNIX_EPOCH};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::{read, retry_on_intr, write};
use rustix::stdio::{dup2_stdin, dup2_stdout};

use crate::{ActivityError, json::MAX_BYTES, protocol};

/// Once `poll` says that a pipe is ready, its only writer can add this much
/// without blocking. Linux then has a free page, and macOS at least 512 bytes.
/// macOS counts on growing the pipe, so a write there can still block when all
/// the system's pipes together have used up their memory.
const PIPE_BUF: usize = 512;

pub(crate) enum EffectWait {
    Applied { inserted: bool, bytes: usize },
    Rejected { error: ActivityError, bytes: usize },
    Cancelled,
    DeadlineExceeded,
    Disconnected,
    ProtocolFailed,
}

/// Keep stdout for the SDK alone. Afterwards descriptor 1 is stderr, so
/// `println!`, C libraries and child processes can't write into a reply. The
/// private descriptor is close-on-exec, so a child can't hold it open either.
pub(crate) fn take_stdout() -> io::Result<File> {
    let output = io::stdout().as_fd().try_clone_to_owned()?;
    dup2_stdout(io::stderr())?;
    Ok(output.into())
}

/// Keep stdin for the SDK alone, so a child can't consume a cancellation.
fn take_stdin() -> io::Result<File> {
    let input = io::stdin().as_fd().try_clone_to_owned()?;
    dup2_stdin(File::open("/dev/null")?)?;
    Ok(input.into())
}

fn length(header: [u8; 4]) -> io::Result<usize> {
    let len = u32::from_be_bytes(header) as usize;
    if !(1..=MAX_BYTES).contains(&len) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(len)
}

pub(crate) struct Controls {
    input: File,
    pending: Vec<u8>,
    cancelled: bool,
    portable: bool,
    /// Whether a blocked write still takes in stdin.
    reading: bool,
    /// Whether a blocked write couldn't read stdin or keep what it read.
    failed: bool,
}

impl Controls {
    /// Take stdin and wait for the first frame.
    pub(crate) fn start(portable: bool) -> io::Result<(Self, Vec<u8>)> {
        let mut input = take_stdin()?;
        let mut header = [0; 4];
        input.read_exact(&mut header)?;
        let mut bytes = vec![0; length(header)?];
        input.read_exact(&mut bytes)?;
        let controls = Self {
            input,
            pending: Vec::new(),
            cancelled: false,
            portable,
            reading: true,
            failed: false,
        };
        Ok((controls, bytes))
    }

    /// A host that sends nothing more.
    #[cfg(test)]
    pub(crate) fn silent() -> Self {
        Self {
            input: File::open("/dev/null").unwrap(),
            pending: Vec::new(),
            cancelled: false,
            portable: false,
            reading: true,
            failed: false,
        }
    }

    /// A portable host that has already sent a valid start.
    #[cfg(test)]
    pub(crate) fn portable(input: File) -> Self {
        Self {
            input,
            portable: true,
            ..Self::silent()
        }
    }

    /// Whether the host has begun a frame that has not fully arrived.
    pub(crate) fn partial(&self) -> bool {
        !self.pending.is_empty()
    }

    fn ready(&self) -> io::Result<bool> {
        let mut input = [PollFd::new(&self.input, PollFlags::IN)];
        let ready = retry_on_intr(|| poll(&mut input, Some(&Timespec::default())))?;
        Ok(ready != 0)
    }

    /// Consume what has arrived. Closing stdin is not a cancellation.
    pub(crate) fn poll_cancel(&mut self, attempt: &str) -> io::Result<bool> {
        if self.failed {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut buf = [0; 8192];
        loop {
            while let Some((header, payload)) = self.pending.split_first_chunk() {
                if self.cancelled {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                let len = length(*header)?;
                if payload.len() < len {
                    break;
                }
                let valid = protocol::cancel(&payload[..len], attempt, self.portable);
                self.pending.drain(..4 + len);
                if !valid {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                self.cancelled = true;
            }
            if self.cancelled && !self.pending.is_empty() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if !self.ready()? {
                break;
            }
            let n = match self.input.read(&mut buf) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                result => result?,
            };
            if n == 0 {
                if self.partial() {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                break;
            }
            if self.cancelled {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.pending.extend_from_slice(&buf[..n]);
        }
        Ok(self.cancelled)
    }

    /// Wait until `output` takes another write, and keep what the host writes
    /// meanwhile for the next check. An error is never about stdin.
    pub(crate) fn wait_writable(&mut self, output: &File) -> io::Result<()> {
        loop {
            let mut pipes = [
                PollFd::new(output, PollFlags::OUT),
                PollFd::new(&self.input, PollFlags::IN),
            ];
            let pipes = &mut pipes[..1 + usize::from(self.reading)];
            retry_on_intr(|| poll(pipes, None))?;
            let writable = !pipes[0].revents().is_empty();
            let readable = self.reading && !pipes[1].revents().is_empty();
            if readable {
                self.take_in();
            }
            if writable {
                return Ok(());
            }
        }
    }

    /// Read stdin once. One frame is all that a host may still send, so more
    /// than that fails the attempt at its next check. Discard it, but keep
    /// reading: the host may not take our frame until it has written its own.
    fn take_in(&mut self) {
        let mut buf = [0; 8192];
        let taken = retry_on_intr(|| read(&self.input, &mut buf));
        match taken {
            Ok(0) => self.reading = false,
            Ok(n) if self.pending.len() + n <= 4 + MAX_BYTES => {
                self.pending.extend_from_slice(&buf[..n]);
            }
            Ok(_) => self.failed = true,
            Err(_) => {
                self.failed = true;
                self.reading = false;
            }
        }
    }

    /// Send a whole frame after [`Self::wait_writable`] and a last check for an
    /// interruption. The first write doesn't look at stdin, so it can't take in
    /// a cancellation and then ignore it. One that arrives after that check is
    /// too late: a frame that has started must be finished.
    pub(crate) fn exchange(&mut self, output: &File, frame: &[u8]) -> io::Result<()> {
        let mut rest = frame;
        loop {
            let next = &rest[..rest.len().min(PIPE_BUF)];
            let n = retry_on_intr(|| write(output, next))?;
            if n == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            rest = &rest[n..];
            if rest.is_empty() {
                return Ok(());
            }
            self.wait_writable(output)?;
        }
    }

    fn poll_timeout(&self, deadline_unix_ms: Option<u64>) -> Result<Option<Timespec>, EffectWait> {
        let Some(deadline) = deadline_unix_ms else {
            return Ok(None);
        };
        let remaining_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|now| u128::from(deadline).checked_sub(now.as_millis()));
        match remaining_ms {
            None | Some(0) => {
                // Poll once without blocking so a cancellation or reply that
                // already arrived takes precedence over the clock.
                match self.ready() {
                    Ok(true) => Ok(Some(Timespec::default())),
                    Ok(false) if self.partial() => Err(EffectWait::ProtocolFailed),
                    Ok(false) => Err(EffectWait::DeadlineExceeded),
                    Err(_) => Err(EffectWait::Disconnected),
                }
            }
            Some(ms) => {
                let capped = ms.min(1_000) as u64;
                Ok(Some(Timespec {
                    tv_sec: (capped / 1_000) as _,
                    tv_nsec: ((capped % 1_000) * 1_000_000) as _,
                }))
            }
        }
    }

    /// Finish reading an already-started control frame before emitting an
    /// `effect-request`, so a byte-split `cancel` cannot cross it.
    pub(crate) fn finish_partial_control(
        &mut self,
        attempt: &str,
        deadline_unix_ms: Option<u64>,
    ) -> Option<EffectWait> {
        if !self.partial() {
            return None;
        }
        let mut buf = [0; 8192];
        loop {
            if let Some((header, payload)) = self.pending.split_first_chunk() {
                if self.cancelled {
                    return Some(EffectWait::ProtocolFailed);
                }
                let Ok(len) = length(*header) else {
                    return Some(EffectWait::ProtocolFailed);
                };
                if payload.len() >= len {
                    let valid = protocol::cancel(&payload[..len], attempt, self.portable);
                    self.pending.drain(..4 + len);
                    if !valid || !self.pending.is_empty() {
                        return Some(EffectWait::ProtocolFailed);
                    }
                    self.cancelled = true;
                    return Some(EffectWait::Cancelled);
                }
            }
            let timeout = match self.poll_timeout(deadline_unix_ms) {
                Ok(timeout) => timeout,
                Err(_) => return Some(EffectWait::ProtocolFailed),
            };
            let mut input = [PollFd::new(&self.input, PollFlags::IN)];
            let ready = match retry_on_intr(|| poll(&mut input, timeout.as_ref())) {
                Ok(ready) => ready,
                Err(_) => return Some(EffectWait::ProtocolFailed),
            };
            if ready == 0 {
                continue;
            }
            let n = match self.input.read(&mut buf) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) | Ok(0) => return Some(EffectWait::ProtocolFailed),
                Ok(n) => n,
            };
            self.pending.extend_from_slice(&buf[..n]);
        }
    }

    /// Wait for the matching `effect-result` (or an interruption).
    pub(crate) fn wait_effect_result(
        &mut self,
        attempt: &str,
        effect_id: &str,
        deadline_unix_ms: Option<u64>,
    ) -> EffectWait {
        let mut buf = [0; 8192];
        loop {
            if let Some((header, payload)) = self.pending.split_first_chunk() {
                if self.cancelled {
                    return EffectWait::ProtocolFailed;
                }
                let Ok(len) = length(*header) else {
                    return EffectWait::ProtocolFailed;
                };
                if payload.len() >= len {
                    let frame = self.pending[4..4 + len].to_vec();
                    self.pending.drain(..4 + len);
                    if protocol::cancel(&frame, attempt, self.portable) {
                        self.cancelled = true;
                        return EffectWait::Cancelled;
                    }
                    return match protocol::put_if_absent_result(&frame, attempt, effect_id) {
                        Some(Ok(inserted)) => EffectWait::Applied {
                            inserted,
                            bytes: frame.len(),
                        },
                        Some(Err(error)) => EffectWait::Rejected {
                            error,
                            bytes: frame.len(),
                        },
                        None => EffectWait::ProtocolFailed,
                    };
                }
            }
            let timeout = match self.poll_timeout(deadline_unix_ms) {
                Ok(timeout) => timeout,
                Err(outcome) => return outcome,
            };
            let mut input = [PollFd::new(&self.input, PollFlags::IN)];
            let ready = match retry_on_intr(|| poll(&mut input, timeout.as_ref())) {
                Ok(ready) => ready,
                Err(_) => return EffectWait::Disconnected,
            };
            if ready == 0 {
                continue;
            }
            let n = match self.input.read(&mut buf) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return EffectWait::Disconnected,
                Ok(n) => n,
            };
            if n == 0 {
                return EffectWait::Disconnected;
            }
            if self.cancelled {
                return EffectWait::ProtocolFailed;
            }
            self.pending.extend_from_slice(&buf[..n]);
        }
    }
}

/// Put its length before a payload.
pub(crate) fn frame(payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

pub(crate) fn send(mut output: &File, payload: &[u8]) -> io::Result<()> {
    output.write_all(&frame(payload))
}

/// A pipe's reader and writer.
#[cfg(test)]
pub(crate) fn pipe() -> (File, File) {
    use std::os::fd::OwnedFd;
    let (reader, writer) = io::pipe().unwrap();
    (OwnedFd::from(reader).into(), OwnedFd::from(writer).into())
}

/// Stdin that can't be read: a socket whose peer closed without reading, which
/// gives one error and then ends, and a directory, which gives one every time.
#[cfg(test)]
pub(crate) fn unreadable() -> [File; 2] {
    use std::os::{fd::OwnedFd, unix::net::UnixStream};
    let (mut input, host) = UnixStream::pair().unwrap();
    input.write_all(b"unread").unwrap();
    drop(host);
    [OwnedFd::from(input).into(), File::open("/").unwrap()]
}

/// Leave no room in an empty pipe, and count the bytes that it took. Whole
/// pages leave none to add to the last one either.
#[cfg(test)]
pub(crate) fn fill(mut output: &File) -> usize {
    let mut filled = 0;
    loop {
        let mut pipe = [PollFd::new(output, PollFlags::OUT)];
        if retry_on_intr(|| poll(&mut pipe, Some(&Timespec::default()))).unwrap() == 0 {
            return filled;
        }
        filled += output.write(&[0; 4096]).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;

    #[test]
    fn length_is_unsigned_big_endian_and_bounded() {
        assert_eq!(length([0, 0, 0, 1]).unwrap(), 1);
        assert_eq!(length([0, 16, 0, 0]).unwrap(), MAX_BYTES);
        assert!(length([0; 4]).is_err());
        assert!(length([0, 16, 0, 1]).is_err());
        assert!(length([255; 4]).is_err());
    }

    #[test]
    fn a_frame_starts_without_reading_stdin() {
        let (_stdout, output) = pipe();
        let (input, mut host) = pipe();
        host.write_all(b"control").unwrap();
        let mut controls = Controls::portable(input);
        controls.exchange(&output, &frame(b"{}")).unwrap();
        assert!(!controls.partial());
    }

    #[test]
    fn a_started_frame_outlives_a_failed_read() {
        for input in unreadable() {
            let (mut stdout, output) = pipe();
            let received = thread::spawn(move || {
                let mut bytes = Vec::new();
                stdout.read_to_end(&mut bytes).map(|_| bytes)
            });
            let sent = frame(&b" ".repeat(MAX_BYTES));
            let mut controls = Controls::portable(input);
            controls.exchange(&output, &sent).unwrap();
            drop(output);
            assert!(received.join().unwrap().unwrap() == sent);
            assert!(controls.poll_cancel("attempt").is_err());
        }
    }
}
