//! A read-only activity for an application whose CLI and other activities are
//! JavaScript. It accepts any earlier step that returns `path` and `sha256`,
//! such as `capture` in `examples/steady-file`, and ignores other fields.
use std::path::PathBuf;
use std::process::ExitCode;

use serde::{Deserialize, Serialize};
use steady_file_example::{fingerprint, validate_digest};
use wharfie_app::{ActivityError, App, Context};

#[derive(Deserialize)]
struct Expected {
    path: PathBuf,
    sha256: String,
}

#[derive(Serialize)]
struct Verification {
    matches: bool,
    bytes: u64,
}

fn verify_digest(expected: Expected, ctx: &Context) -> Result<Verification, ActivityError> {
    validate_digest(&expected.sha256)?;
    let observed = fingerprint(expected.path, || ctx.checkpoint())?;
    Ok(Verification {
        matches: observed.read_stable && observed.sha256 == expected.sha256,
        bytes: observed.bytes,
    })
}

fn main() -> ExitCode {
    App::new().activity("verify-digest", verify_digest).run()
}
