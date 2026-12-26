//! Fingerprint a file and compare it with an earlier observation. The JSON is
//! the same as in the JavaScript `examples/steady-file`, so either can read a
//! fingerprint captured by the other.
mod app;

use std::fs::OpenOptions;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use wharfie_app::{ActivityError, Context, LogLevel};

pub use app::{app, manifest};

/// The largest integer that JSON carries exactly.
const MAX_BYTES: u64 = (1 << 53) - 1;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub path: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fingerprint {
    pub path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
    pub read_stable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub bytes: u64,
    pub sha256: String,
    pub read_stable: bool,
}

#[derive(Serialize)]
pub struct Comparison {
    pub path: PathBuf,
    pub stable: bool,
    pub baseline: Observation,
    pub current: Observation,
}

/// Name the kind of failure but not the path, which may be private.
fn read_error(error: io::Error) -> ActivityError {
    let message = format!("Could not read the file: {}.", error.kind());
    ActivityError::new("file-read-failed", message)
}

/// Read exactly the size first observed through one open file. `read_stable`
/// is false if the file was cut short or changed while it was being read.
/// The caller decides whether a checkpoint can interrupt the work.
pub fn fingerprint(
    path: PathBuf,
    checkpoint: impl Fn() -> Result<(), ActivityError>,
) -> Result<Fingerprint, ActivityError> {
    if !path.is_absolute() {
        let message = "Expected an absolute path.";
        return Err(ActivityError::new("invalid-path", message));
    }
    // A blocking open of a FIFO would wait for a writer.
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&path)
        .map_err(read_error)?;
    let before = file.metadata().map_err(read_error)?;
    if !before.is_file() || before.len() > MAX_BYTES {
        let message = "Expected a regular file.";
        return Err(ActivityError::new("invalid-file", message));
    }

    let mut hash = Sha256::new();
    let mut bytes = 0;
    let mut buf = [0; 64 * 1024];
    while bytes < before.len() {
        checkpoint()?;
        let count = (before.len() - bytes).min(buf.len() as u64) as usize;
        let n = file.read(&mut buf[..count]).map_err(read_error)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        bytes += n as u64;
    }
    let after = file.metadata().map_err(read_error)?;
    let modified = before.modified().map_err(read_error)?;
    Ok(Fingerprint {
        path,
        bytes,
        sha256: format!("{:x}", hash.finalize()),
        read_stable: bytes == before.len()
            && before.len() == after.len()
            && modified == after.modified().map_err(read_error)?,
    })
}

pub fn validate_digest(value: &str) -> Result<(), ActivityError> {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if value.len() == 64 && value.bytes().all(hex) {
        return Ok(());
    }
    let message = "Expected a lowercase SHA-256 digest.";
    Err(ActivityError::new("invalid-digest", message))
}

impl Fingerprint {
    fn observation(self) -> Observation {
        Observation {
            bytes: self.bytes,
            sha256: self.sha256,
            read_stable: self.read_stable,
        }
    }

    /// Observe the same path again.
    pub fn compare(
        self,
        checkpoint: impl Fn() -> Result<(), ActivityError>,
    ) -> Result<Comparison, ActivityError> {
        validate_digest(&self.sha256)?;
        let current = fingerprint(self.path.clone(), checkpoint)?;
        Ok(Comparison {
            path: self.path.clone(),
            stable: self.read_stable
                && current.read_stable
                && self.bytes == current.bytes
                && self.sha256 == current.sha256,
            baseline: self.observation(),
            current: current.observation(),
        })
    }
}

/// Take the first observation. Its result is the input of [`verify`].
pub fn capture(input: Input, ctx: &Context) -> Result<Fingerprint, ActivityError> {
    let baseline = fingerprint(input.path, || ctx.checkpoint())?;
    ctx.log(LogLevel::Info, "Captured baseline", ())?;
    Ok(baseline)
}

/// Compare a saved baseline with the file as it is now.
pub fn verify(baseline: Fingerprint, ctx: &Context) -> Result<Comparison, ActivityError> {
    let comparison = baseline.compare(|| ctx.checkpoint())?;
    ctx.log(
        LogLevel::Info,
        "Compared observations",
        json!({"stable": comparison.stable}),
    )?;
    Ok(comparison)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::time::UNIX_EPOCH;
    use std::{env, process};

    use super::*;

    /// A checkpoint runs between opening the file and reading it, so it can
    /// change the file at exactly that moment.
    fn change_while_reading(name: &str, change: impl Fn(File) -> io::Result<()>) {
        let path = env::temp_dir().join(format!("steady-file-{}-{name}", process::id()));
        fs::write(&path, "contents").unwrap();
        let baseline = fingerprint(path.clone(), || Ok(())).unwrap();
        assert!(baseline.read_stable);
        let writable = || File::options().append(true).open(&path);
        let comparison = baseline.compare(|| writable().and_then(&change).map_err(read_error));
        fs::remove_file(&path).unwrap();
        let comparison = comparison.unwrap();
        assert!(!comparison.current.read_stable, "{name}");
        assert!(!comparison.stable, "{name}");
    }

    #[test]
    fn a_change_while_reading_is_not_stable() {
        change_while_reading("longer", |file| file.set_len(9));
        change_while_reading("shorter", |file| file.set_len(7));
        change_while_reading("rewritten", |file| file.set_modified(UNIX_EPOCH));
    }
}
