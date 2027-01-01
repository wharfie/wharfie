use crate::{
    ToolHealth,
    ledger::{Delivery, Event, Request},
    triggers::Triggers,
};
use anyhow::Result;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// An executable is exactly one revision of one application.
#[derive(Clone, Debug, PartialEq)]
pub struct Identity {
    pub app_id: String,
    pub revision_id: String,
}

/// Read-only environment checks surfaced by `doctor`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HostHealth {
    pub program_intact: Option<bool>,
    pub disk_space_ok: Option<bool>,
    pub missing_environment: Vec<String>,
}

/// What an operator asked to run.
pub enum Start {
    /// The application maps its own CLI arguments to its durable workflow.
    Arguments(Vec<String>),
    Workflow(String, Value),
    Activity(String, Value),
}

/// Commits one managed write and returns the reply for the handler.
pub type Effects<'a> = &'a mut dyn FnMut(Delivery) -> Result<Value>;

/// The half of an application that knows how to run its code.
pub trait Host {
    fn identity(&self) -> Identity;

    /// Names of settings needed by activities of this revision.
    fn environment(&self) -> &crate::Environment {
        &crate::environment::EMPTY
    }

    /// Where this application keeps its data if the operator doesn't set
    /// `WHARFIE_DATA_ROOT`. It must be absolute. Without one, commands that
    /// need a data root ask for the setting.
    fn default_data_root(&self) -> Result<Option<PathBuf>> {
        Ok(None)
    }

    /// Bind a run name to its input, steps and durable identities.
    fn prepare(&self, name: &str, start: Start) -> Result<Request>;

    /// Explicit permission to repeat an activity as a runtime job, for a
    /// reader or for a writer that declares it. Absence of a writer group
    /// alone says nothing about whether an activity can write.
    fn repeatable_job(&self, _activity: &str) -> bool {
        false
    }

    /// Check the launch configuration before anything takes ownership.
    fn runner(&self, root: &Path) -> Result<Box<dyn Runner>>;

    /// Whether anything of the attempt with this fence can still be running,
    /// even without a resident. A host that can't tell leaves that to the
    /// operator, who has to confirm it anyway.
    fn running(&self, _root: &Path, _fence: &str) -> Result<bool> {
        Ok(false)
    }

    /// Proof that nothing of that attempt is running any more. Only this lets
    /// a worker repeat a writer or a step without an operator, so a host that
    /// can't tell must not claim it.
    fn stopped(&self, _root: &Path, _fence: &str) -> Result<bool> {
        Ok(false)
    }

    /// External tools of this revision, without creating anything in `root`.
    /// With `check`, also run the status command that each one declares.
    fn tools(&self, _root: &Path, _check: bool) -> Vec<ToolHealth> {
        vec![]
    }

    /// What starts workflows while a worker owns the store.
    fn triggers(&self) -> Result<Triggers> {
        Ok(Triggers::default())
    }

    /// Additional SQLite databases, relative to the data root, that this
    /// revision requires in every offline backup and restore.
    fn backup_sqlite(&self) -> &[String] {
        &[]
    }

    /// Read one complete transcript and check it as strictly as a live one.
    fn evidence(&self, path: &Path) -> Result<Value>;

    /// Perform read-only host checks without creating files in `root`.
    fn health(&self, _root: &Path) -> HostHealth {
        HostHealth::default()
    }
}

/// Launches attempts for the resident that owns a store.
pub trait Runner: Sync {
    /// Get one attempt ready before its run is claimed. Once work is STARTED,
    /// nobody can prove that its handler never ran, so a launch that fails
    /// must leave it READY.
    fn launch(&self) -> Result<Box<dyn Launch + '_>>;

    /// The outcome of the attempt with this fence is in the ledger.
    fn committed(&self, _fence: &str) {}
}

/// A launch that has no run yet. Dropping it runs no handler.
pub trait Launch: Send {
    /// Reconfirm an external guard after a scheduling pause, while release
    /// is still forbidden. Embedded launches need no extra round trip.
    #[cfg(all(feature = "portable", target_os = "linux"))]
    fn check_ready(&mut self) -> Result<()> {
        Ok(())
    }

    /// Run the claimed attempt until its terminal. After an error nobody
    /// knows what the handler did.
    fn attempt(self: Box<Self>, start: &Value, effects: Effects) -> Result<Event>;
}
