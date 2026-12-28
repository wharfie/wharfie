//! Bind the application's own job client to the same manifest, registered
//! handlers and executable as the operator. Keep ordinary CLI startup lazy.
use super::{ATTEMPTS, Native};
use crate::{
    Host, Job, JobStatus,
    ledger::{Ledger, jobs},
};
use anyhow::{Context, Result, ensure};
use std::{
    env,
    path::{PathBuf, absolute},
    sync::OnceLock,
};
use wharfie_app::{
    App, Invocation,
    host::{ACTIVITY_EFFECTS_MODE, MODE},
};

#[cfg(test)]
mod tests;

struct Registration {
    manifest: String,
    activities: Vec<String>,
    managed: Vec<String>,
    activity: bool,
}

static REGISTRATION: OnceLock<Registration> = OnceLock::new();

pub(super) fn register(app: &App, manifest: &str) {
    let activity = match env::var_os(MODE) {
        None => false,
        Some(role) if role == "activity" || role == ACTIVITY_EFFECTS_MODE => true,
        _ => return,
    };
    let _ = REGISTRATION.set(Registration {
        manifest: manifest.into(),
        activities: app.activities().map(str::to_owned).collect(),
        managed: app.managed_activities().map(str::to_owned).collect(),
        activity,
    });
}

/// A client for this executable's runtime jobs. Use [`Jobs::open`] in the
/// ordinary CLI or [`Jobs::for_activity`] in a durable writer activity.
pub struct Jobs<'a> {
    host: Native,
    root: PathBuf,
    caller: Option<&'a Invocation>,
}

impl Jobs<'static> {
    /// Use the CLI's `WHARFIE_DATA_ROOT`. Requires [`crate::run`].
    pub fn open() -> Result<Self> {
        let root = env::var_os("WHARFIE_DATA_ROOT")
            .filter(|s| !s.is_empty())
            .context("set WHARFIE_DATA_ROOT for runtime jobs")?;
        Self::bind(absolute(root)?, None)
    }
}

impl<'a> Jobs<'a> {
    /// Open from a resident activity before changing its working directory.
    /// Every operation rechecks the caller's writer declaration, live attempt
    /// fence, cancellation and deadline under the store lock.
    pub fn for_activity(ctx: &'a wharfie_app::Context) -> Result<Self> {
        // The resident launches the child in ATTEMPTS/scratch-*. No extra
        // environment variables, command arguments or wire fields are needed.
        let scratch = env::current_dir()?;
        let root = scratch
            .ancestors()
            .nth(3)
            .context("not a resident activity")?;
        ensure!(
            scratch.parent() == Some(root.join(ATTEMPTS).as_path()),
            "not a resident activity"
        );
        Self::bind(root.to_owned(), Some(ctx.invocation()))
    }

    fn bind(root: PathBuf, caller: Option<&'a Invocation>) -> Result<Self> {
        let app = REGISTRATION
            .get()
            .context("expected a resident CLI or activity")?;
        ensure!(app.activity == caller.is_some(), "wrong runtime job client");
        let host = Native::registered(
            &app.manifest,
            app.activities.iter().map(String::as_str),
            app.managed.iter().map(String::as_str),
        )?;
        // Replay of a direct managed write verifies destination IDs against
        // this process identity, just as it does in the operator.
        crate::ledger::identify(host.identity());
        Ok(Self { host, root, caller })
    }

    fn ledger(&self) -> Result<Ledger> {
        Ledger::open_with_identity(
            &self.root,
            self.caller.is_none(),
            self.host.identity(),
            true,
        )
    }

    /// Retain a keyed job. Repeating the same request returns current progress
    /// without moving its due time, resetting attempts or reviving a removal.
    pub fn put(&self, key: &str, mut job: Job) -> Result<JobStatus> {
        let id = jobs::id(&self.host.identity(), key)?;
        job.validate(&self.host, &id)?;
        self.ledger()?.put_job(self.caller, &id, job)
    }

    /// Inspect progress, including the last run's name and redacted status.
    pub fn get(&self, key: &str) -> Result<Option<JobStatus>> {
        self.ledger()?.get_job(self.caller, key)
    }

    /// Stop future occurrences and request durable cancellation of any
    /// outstanding attempt. Retains history and the key's idempotency binding.
    pub fn remove(&self, key: &str) -> Result<Option<JobStatus>> {
        self.ledger()?.remove_job(self.caller, key)
    }
}
