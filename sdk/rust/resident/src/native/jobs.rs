//! Bind the application's own job client to the same manifest, registered
//! handlers and executable as the operator. Keep ordinary CLI startup lazy.
use super::{ATTEMPTS, Native};
use crate::{
    Host, Job, JobStatus,
    ledger::{Ledger, inspect, jobs},
};
use anyhow::{Context, Result, ensure};
use std::{
    env,
    path::{PathBuf, absolute},
    sync::OnceLock,
};
use wharfie_app::{
    App, McpContext,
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
/// ordinary CLI or [`Jobs::for_activity`] in a durable writer activity. With
/// the `mcp` feature, use `Jobs::for_mcp` in an in-process tool.
pub struct Jobs<'a> {
    host: Native,
    root: PathBuf,
    caller: Option<jobs::Producer<'a>>,
    /// The call that this client belongs to, in the MCP server.
    tool: Option<&'a McpContext<'a>>,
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
        let invocation = ctx.invocation();
        let caller = jobs::Producer {
            revision_id: &invocation.revision_id,
            run_id: &invocation.run_id,
            fencing_token: &invocation.fencing_token,
        };
        Self::bind(root.to_owned(), Some(caller))
    }

    fn bind(root: PathBuf, caller: Option<jobs::Producer<'a>>) -> Result<Self> {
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
        Ok(Self {
            host,
            root,
            caller,
            tool: None,
        })
    }

    #[cfg(feature = "mcp")]
    pub(super) fn for_tool(host: Native, root: PathBuf, ctx: &'a McpContext<'a>) -> Self {
        Self {
            host,
            root,
            caller: None,
            tool: Some(ctx),
        }
    }

    fn lookup(&self, identity: &crate::Identity, id: &str) -> Result<Option<JobStatus>> {
        if let Some(ctx) = self.tool {
            ctx.checkpoint()?;
        }
        let Some(mut db) = inspect::open_read_only_app_for(&self.root, identity)? else {
            // A durable caller must always be able to prove its live fence.
            ensure!(self.caller.is_none(), "missing job producer store");
            return Ok(None);
        };
        db.get_job(self.caller, id)
    }

    /// Retain a keyed job. Repeating the same request returns current progress
    /// without moving its due time or resetting attempts. A handoff keeps that
    /// binding for a job that goes on in the next revision. For a removed key
    /// this fails, because nothing would run; use [`Jobs::replace`].
    pub fn put(&self, key: &str, mut job: Job) -> Result<JobStatus> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        job.validate(&self.host, &id)?;
        #[cfg(feature = "mcp")]
        if let Some(ctx) = self.tool {
            // Only this revision can run the job, so don't bind a key to it
            // that the program in its place could never use.
            let proceed = || {
                ctx.checkpoint()?;
                super::mcp::check(&self.host.program)?;
                Ok(())
            };
            return Ledger::write_while(&self.root, true, &identity, proceed, |tx| {
                Ledger::put_job_locked(tx, &identity, None, &id, job)
            });
        }
        let mut db = Ledger::open_with_identity(&self.root, self.caller.is_none(), identity, true)?;
        db.put_job(self.caller, &id, job)
    }

    /// Start a removed key over with this job, as its next generation. Pass
    /// the [`JobStatus::generation`] that was removed. If the reply is lost,
    /// the same call returns the same successor and starts nothing else.
    /// This fails while an attempt of the removed job is still outstanding.
    pub fn replace(&self, key: &str, generation: u64, mut job: Job) -> Result<JobStatus> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        job.validate(&self.host, &id)?;
        // As in `remove`, a miss neither creates nor migrates a store.
        self.lookup(&identity, &id)?
            .context("unknown job key; use put")?;
        #[cfg(feature = "mcp")]
        if let Some(ctx) = self.tool {
            let proceed = || {
                ctx.checkpoint()?;
                super::mcp::check(&self.host.program)?;
                Ok(())
            };
            return Ledger::write_while(&self.root, false, &identity, proceed, |tx| {
                Ledger::replace_job_locked(tx, &identity, None, &id, generation, job)
            });
        }
        Ledger::open_with_identity(&self.root, false, identity, true)?.replace_job(
            self.caller,
            &id,
            generation,
            job,
        )
    }

    /// Inspect progress, including the last run's name and redacted status.
    /// A missing CLI store returns `None` without creating it.
    pub fn get(&self, key: &str) -> Result<Option<JobStatus>> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        self.lookup(&identity, &id)
    }

    /// Stop future occurrences and request durable cancellation of any
    /// outstanding attempt. Retains history. The key stays bound until
    /// [`Jobs::replace`] starts it over.
    /// A missing CLI store returns `None` without creating it.
    pub fn remove(&self, key: &str) -> Result<Option<JobStatus>> {
        let identity = self.host.identity();
        let id = jobs::id(&identity, key)?;
        // Avoid even migrating an older store on a miss. For a hit, reload
        // the current attempt and recheck authority under the write lock.
        if self.lookup(&identity, &id)?.is_none() {
            return Ok(None);
        }
        #[cfg(feature = "mcp")]
        if let Some(ctx) = self.tool {
            let proceed = || Ok(ctx.checkpoint()?);
            return Ledger::write_while(&self.root, false, &identity, proceed, |tx| {
                Ledger::remove_job_locked(tx, &identity, None, &id)
            });
        }
        Ledger::open_with_identity(&self.root, false, identity, true)?.remove_job(self.caller, &id)
    }
}
