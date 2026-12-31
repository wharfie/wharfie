//! `test/fixtures/apps/workflow-crash` in Rust. It records each physical entry,
//! so a test can see whether any step ran twice.
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde::{Deserialize, Serialize};
use wharfie_app::{ActivityError, App, Context};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Step {
    marker_path: PathBuf,
    #[serde(default)]
    step_index: u32,
}

fn append(path: &Path, line: &str) -> io::Result<()> {
    let existed = path.exists();
    let mut marker = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    writeln!(marker, "{line}")?;
    marker.sync_all()?;
    if let Some(parent) = path.parent().filter(|_| !existed) {
        fs::File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn crash_step(step: Step, _: &Context) -> Result<Step, ActivityError> {
    append(&step.marker_path, &format!("enter:{}", step.step_index))
        .map_err(|error| ActivityError::new("marker-failed", error.kind().to_string()))?;
    Ok(Step {
        step_index: step.step_index + 1,
        ..step
    })
}

fn main() -> ExitCode {
    wharfie_resident::run(
        App::new().activity("crash-step", crash_step),
        include_str!("wharfie.app.json"),
    )
}
