//! Bind the application's own job client to the same manifest, registered
//! handlers and executable as the operator. Keep ordinary CLI startup lazy.
use super::{Native, attempts_directory};
use crate::{
    Host, Job, JobStatus, data_root,
    ledger::{Ledger, inspect, jobs},
};
use anyhow::{Context, Result, ensure};
use std::{
    env,
    path::{PathBuf, absolute},
    sync::OnceLock,
};
use wharfie_app::{
    App,
    host::{ACTIVITY_EFFECTS_MODE, MODE},
};

#[cfg(test)]
mod tests;

struct Registration {
    manifest: String,
    activities: Vec<String>,
    managed: Vec<String>,
    activity: bool,
    default_data_root: Option<data_root::Default>,
}

static REGISTRATION: OnceLock<Registration> = OnceLock::new();

pub(super) fn register(app: &App, manifest: &str, default_data_root: Option<data_root::Default>) {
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
        default_data_root,
    });
}

fn registration() -> Result<&'static Registration> {
    let app = REGISTRATION.get();
    app.context("expected a resident CLI or activity")
}

/// A client for this executable's runtime jobs. Use [`Jobs::open`] in the
/// ordinary CLI or [`Jobs::for_activity`] in a durable writer activity.
pub struct Jobs<'a> {
    host: Native,
    root: PathBuf,
    caller: Option<jobs::Producer<'a>>,
}

impl Jobs<'static> {
    /// Use the CLI's `WHARFIE_DATA_ROOT`, or else the
    /// [application's default](crate::Resident::default_data_root), like every
    /// operator command. Requires [`crate::run`] or [`crate::Resident`].
    pub fn open() -> Result<Self> {
        let app = registration()?;
        // An activity has no such setting, and a default could be another root.
        ensure!(!app.activity, "wrong runtime job client");
        let default = app.default_data_root.as_ref();
        let root = data_root::resolve(|| default.map(|default| default()).transpose())?;
        Self::bind(absolute(root)?, None)
    }
}

impl<'a> Jobs<'a> {
    /// Open from a resident activity before changing its working directory.
    /// Every operation rechecks the caller's writer declaration, live attempt
    /// fence, cancellation and deadline under the store lock.
    pub fn for_activity(ctx: &'a wharfie_app::Context) -> Result<Self> {
        // The resident launches the child in STORE/attempts/scratch-*. No extra
        // environment variables, command arguments or wire fields are needed.
        let scratch = env::current_dir()?;
        let root = scratch
            .ancestors()
            .nth(3)
            .context("not a resident activity")?;
        let invocation = ctx.invocation();
        let caller = jobs::Producer {
            revision_id: &invocation.revision_id,
            run_id: &invocation.run_id,
            fencing_token: &invocation.fencing_token,
        };
        let jobs = Self::bind(root.to_owned(), Some(caller))?;
        let attempts = attempts_directory(root, jobs.host.manifest.app_id())?;
        ensure!(
            scratch.parent() == Some(attempts.as_path()),
            "not a resident activity"
        );
        Ok(jobs)
    }

    fn bind(root: PathBuf, caller: Option<jobs::Producer<'a>>) -> Result<Self> {
        let app = registration()?;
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

    fn lookup(&self, identity: &crate::Identity, id: &str) -> Result<Option<JobStatus>> {
        let Some(mut db) = inspect::open_read_only_app_for(&self.root, identity)? else {
            // A durable caller must always be able to prove its live fence.
            ensure!(self.caller.is_none(), "missing job producer store");
            return Ok(None);
        };
        db.get_job_id(self.caller, id)
    }

    /// Retain a keyed job. Repeating the same request returns current progress
    /// without moving its due time, resetting attempts or reviving a removal.
    pub fn put(&self, key: &str, mut job: Job) -> Result<JobStatus> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        job.validate(&self.host, &id)?;
        let mut db = Ledger::open_with_identity(&self.root, self.caller.is_none(), identity, true)?;
        db.put_job(self.caller, &id, job)
    }

    /// Inspect progress, including the last run's name and redacted status.
    /// A missing CLI store returns `None` without creating it.
    pub fn get(&self, key: &str) -> Result<Option<JobStatus>> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        self.lookup(&identity, &id)
    }

    /// Stop future occurrences and request durable cancellation of any
    /// outstanding attempt. Retains history and the key's idempotency binding.
    /// A missing CLI store returns `None` without creating it.
    pub fn remove(&self, key: &str) -> Result<Option<JobStatus>> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        // Avoid even migrating an older store on a miss. For a hit, reload
        // the current attempt and recheck authority under the write lock.
        if self.lookup(&identity, &id)?.is_none() {
            return Ok(None);
        }
        Ledger::open_with_identity(&self.root, false, identity, true)?
            .remove_job_id(self.caller, &id)
    }
}
