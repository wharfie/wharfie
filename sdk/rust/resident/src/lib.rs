//! Embed Wharfie's Node-free runtime in a Rust application. Return [`run`]
//! from `main` with your [`wharfie_app::App`] and its embedded manifest.
//! Ordinary arguments select your CLI. The `wharfie` subcommand runs the
//! operator, including the SQLite queue, schedules, webhooks, worker and service.
//!
//! ```no_run
//! use std::process::ExitCode;
//! use wharfie_app::{ActivityError, App, Context};
//!
//! fn reserve(key: String, ctx: &Context) -> Result<bool, ActivityError> {
//!     let decision = ctx.effects()
//!         .application_state_put_if_absent("reserve-key", &key, true)?;
//!     Ok(decision.inserted)
//! }
//!
//! fn main() -> ExitCode {
//!     let app = App::new().activity_with_effects("reserve", reserve);
//!     wharfie_resident::run(app, r#"{
//!         "kind": "wharfie.native-app",
//!         "schemaVersion": 1,
//!         "app": {"id": "orders"},
//!         "activities": {"reserve": {"uncertainty": {"writerGroup": "orders"}}}
//!     }"#)
//! }
//! ```
//!
//! Set `WHARFIE_DATA_ROOT` to a private directory. Run the executable with
//! `wharfie run --name first --activity reserve --input '"order-42"'` to
//! reserve the key, or `wharfie --help` for all operator commands. Use
//! [`Resident`] instead of [`run`] to give the application a data root of its
//! own or to change the defaults of an operator command.
mod backup;
pub mod calendar;
mod data_root;
mod environment;
mod host;
pub mod ledger;
mod login;
mod native;
mod operator;
mod ops;
#[cfg(all(feature = "portable", target_os = "linux"))]
#[doc(hidden)]
pub mod portable;
mod power;
mod scheduler;
mod service;
pub mod transcript;
mod trigger_status;
mod triggers;
mod warning;
mod webhook;

pub use environment::Environment;
pub use host::{Effects, Host, HostHealth, Identity, Launch, Runner, Start};
pub use ledger::jobs::{Job, JobStatus};
pub use native::{Jobs, Resident, Tool, ToolHealth, ToolStatus, run};
#[cfg(feature = "mcp")]
pub use native::{RunningProgram, usage};
pub use operator::{drive, operate};
pub use triggers::{Schedule, Triggers, Webhook};

use anyhow::Result;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}
