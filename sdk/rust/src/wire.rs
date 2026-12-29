//! The reserved pipes. There is no reader thread: a checkpoint polls for a
//! cancellation, keeps an incomplete frame, and never waits for the rest. A
//! synchronous managed effect blocks on stdin until the host answers, cancels
//! or closes the pipe, or the deadline passes.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::time::{SystemTime, UNIX_EPOCH};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::retry_on_intr;
use rustix::stdio::{dup2_stdin, dup2_stdout};

use crate::{ActivityError, json::MAX_BYTES, protocol};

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
}

impl Controls {
    /// Take stdin and wait for the first frame.
    pub(crate) fn start() -> io::Result<(Self, Vec<u8>)> {
        let mut input = take_stdin()?;
        let mut header = [0; 4];
        input.read_exact(&mut header)?;
        let mut bytes = vec![0; length(header)?];
        input.read_exact(&mut bytes)?;
        let controls = Self {
            input,
            pending: Vec::new(),
            cancelled: false,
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
                let valid = protocol::cancel(&payload[..len], attempt);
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
                    let valid = protocol::cancel(&payload[..len], attempt);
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
                    if protocol::cancel(&frame, attempt) {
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

pub(crate) fn send(mut output: &File, payload: &[u8]) -> io::Result<()> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    output.write_all(&frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_is_unsigned_big_endian_and_bounded() {
        assert_eq!(length([0, 0, 0, 1]).unwrap(), 1);
        assert_eq!(length([0, 16, 0, 0]).unwrap(), MAX_BYTES);
        assert!(length([0; 4]).is_err());
        assert!(length([0, 16, 0, 1]).is_err());
        assert!(length([255; 4]).is_err());
    }
}
