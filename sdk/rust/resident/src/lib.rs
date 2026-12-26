//! The durable half of a Wharfie application: a SQLite queue with timers,
//! signals and fenced takeover, and the `wharfie` operator commands. A
//! [`Host`] is the other half, which runs the application's own code.
mod backup;
mod host;
pub mod ledger;
mod native;
mod operator;
mod ops;
mod scheduler;
mod service;
pub mod transcript;
mod warning;

pub use host::{Effects, Host, HostHealth, Identity, Launch, Runner, Start};
pub use native::run;
pub use operator::{drive, operate};

use anyhow::Result;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}
