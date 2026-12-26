//! The reserved pipes. There is no reader thread: a checkpoint polls for a
//! cancellation, keeps an incomplete frame, and never waits for the rest.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::io::retry_on_intr;
use rustix::stdio::{dup2_stdin, dup2_stdout};

use crate::{json::MAX_BYTES, protocol};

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
        while self.ready()? {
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
            let Some((header, payload)) = self.pending.split_first_chunk() else {
                continue;
            };
            let len = length(*header)?;
            if payload.len() < len {
                continue;
            }
            if payload.len() != len || !protocol::cancel(payload, attempt) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.cancelled = true;
            self.pending.clear();
        }
        Ok(self.cancelled)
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
