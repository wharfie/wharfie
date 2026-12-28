//! Write a Wharfie application in Rust: an ordinary command-line program whose
//! named activities can also run in a durable workflow.
//!
//! Build an [`App`]. The same executable is the CLI, the argument mapper
//! and every activity you register. To run without Node, return
//! `wharfie_resident::run(app, include_str!("app.json"))` from `main`.
//! For a native program in a Node-hosted package, use [`App::run`] as below.
//!
//! ```no_run
//! use std::process::ExitCode;
//!
//! use serde::{Deserialize, Serialize};
//! use wharfie_app::{ActivityError, App, Context, LogLevel};
//!
//! #[derive(Deserialize, Serialize)]
//! #[serde(deny_unknown_fields)]
//! struct Input {
//!     words: Vec<String>,
//! }
//!
//! fn count(input: Input, ctx: &Context) -> Result<usize, ActivityError> {
//!     ctx.checkpoint()?;
//!     ctx.log(LogLevel::Info, "Counting", ())?;
//!     Ok(input.words.len())
//! }
//!
//! fn main() -> ExitCode {
//!     App::new()
//!         .cli(|args| println!("{}", args.len()))
//!         .mapper(|args| {
//!             let words = args.into_iter().map(|word| word.into_string());
//!             let words = words.collect::<Result<_, _>>();
//!             words
//!                 .map(|words| Input { words })
//!                 .map_err(|_| ActivityError::new("invalid-arguments", "Expected UTF-8."))
//!         })
//!         .activity("count", count)
//!         .run()
//! }
//! ```
#![forbid(unsafe_code)]
#![deny(missing_docs)]

mod context;
mod finite;
mod json;
mod mcp;
mod protocol;
mod wire;

use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::fmt::Display;
use std::io::{self, Write};
use std::panic;
use std::process::{ExitCode, Termination};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

pub use context::{
    ActivityError, Context, Effects, Interruption, Invocation, LogLevel, PutIfAbsentResult,
};
pub use mcp::{McpContext, McpError};
use protocol::Outcome;

/// What a host written in Rust shares with this crate. Not a stable API.
#[doc(hidden)]
pub mod host {
    pub use crate::json::{MAX_BYTES, decode, encode};
    pub use crate::mcp::{McpOutcome, McpTools, TOOL_NAME_RULE, public_text, tool_name};
    pub use crate::protocol::logical_id;

    /// Selects a role other than the CLI.
    pub const MODE: &str = "WHARFIE_NATIVE_MODE";

    /// Activity role when the host supports managed effects for direct
    /// (`manual`) invocations on the Activity Protocol v1 streams.
    pub const ACTIVITY_EFFECTS_MODE: &str = "activity-effects";
}

type Handler = Box<dyn FnOnce(Value, &Context) -> Outcome>;
type Cli = Box<dyn FnOnce(Vec<OsString>) -> ExitCode>;
type Mapper = Box<dyn FnOnce(Vec<OsString>) -> Result<Value, ActivityError>>;

pub(crate) struct Registered {
    pub(crate) handler: Handler,
    pub(crate) effects: bool,
}

/// Tell whoever runs this program by hand. A host discards stderr, and it may
/// already be closed.
fn report(message: impl Display) {
    _ = writeln!(io::stderr(), "wharfie-app: {message}");
}

/// One native program and the roles it can take.
#[derive(Default)]
#[must_use = "return `App::run` from `main`"]
pub struct App {
    cli: Option<Cli>,
    mapper: Option<Mapper>,
    activities: HashMap<String, Registered>,
    mcp_tools: mcp::McpTools,
}

impl App {
    /// Start without any roles. Running a role that isn't registered fails.
    pub fn new() -> Self {
        Self::default()
    }

    /// Register the ordinary CLI. It receives the arguments after the program
    /// name, unchanged, and owns stdio, the working directory and the exit
    /// status. Return anything that `main` could.
    ///
    /// # Panics
    ///
    /// If a CLI is already registered.
    #[track_caller]
    pub fn cli<R: Termination>(mut self, cli: impl FnOnce(Vec<OsString>) -> R + 'static) -> Self {
        assert!(self.cli.is_none(), "duplicate CLI");
        self.cli = Some(Box::new(move |args| cli(args).report()));
        self
    }

    /// Register the mapper from the CLI's arguments to one durable workflow
    /// input. It should be quick and have no effects. An error prints its
    /// message on stderr, as a CLI would, and starts nothing.
    ///
    /// # Panics
    ///
    /// If a mapper is already registered.
    #[track_caller]
    pub fn mapper<I: Serialize, E: Into<ActivityError>>(
        mut self,
        map: impl FnOnce(Vec<OsString>) -> Result<I, E> + 'static,
    ) -> Self {
        assert!(self.mapper.is_none(), "duplicate mapper");
        self.mapper = Some(Box::new(move |args| {
            json::to_value(map(args).map_err(Into::into)?).ok_or_else(|| {
                ActivityError::new(
                    "invalid-input",
                    "Workflow input must be exact JSON of at most 1 MiB.",
                )
            })
        }));
        self
    }

    /// Register a typed handler for one activity ID in the manifest.
    ///
    /// Input that doesn't deserialize as `I` fails with the code
    /// `invalid-input` before the handler runs. Serde ignores unknown fields
    /// unless `I` has `#[serde(deny_unknown_fields)]`.
    ///
    /// Activities registered with this method do not opt into managed effects:
    /// calls on [`Context::effects`] fail closed with
    /// `effect-handler-unavailable`. Use [`App::activity_with_effects`] to opt
    /// an activity into direct managed writes.
    ///
    /// # Panics
    ///
    /// If the ID is already registered, or isn't 1–63 lowercase letters and
    /// digits in words separated by single hyphens, starting with a letter.
    #[track_caller]
    pub fn activity<I: DeserializeOwned, O: Serialize, E: Into<ActivityError>>(
        self,
        id: &str,
        handler: impl FnOnce(I, &Context) -> Result<O, E> + 'static,
    ) -> Self {
        self.register_activity(id, handler, false)
    }

    /// Register a typed handler that opts into host-mediated managed effects
    /// when invoked directly (`manual`) on a host that advertises support.
    ///
    /// Inside a workflow step or on a host that does not advertise managed
    /// effect support (such as the Node native-activity host), calls on
    /// [`Context::effects`] still fail closed with
    /// `effect-handler-unavailable` without emitting any wire output.
    ///
    /// # Panics
    ///
    /// If the ID is already registered, or isn't 1–63 lowercase letters and
    /// digits in words separated by single hyphens, starting with a letter.
    #[track_caller]
    pub fn activity_with_effects<I: DeserializeOwned, O: Serialize, E: Into<ActivityError>>(
        self,
        id: &str,
        handler: impl FnOnce(I, &Context) -> Result<O, E> + 'static,
    ) -> Self {
        self.register_activity(id, handler, true)
    }

    #[track_caller]
    fn register_activity<I: DeserializeOwned, O: Serialize, E: Into<ActivityError>>(
        mut self,
        id: &str,
        handler: impl FnOnce(I, &Context) -> Result<O, E> + 'static,
        effects: bool,
    ) -> Self {
        assert!(protocol::logical_id(id), "invalid activity ID");
        let dispatch: Handler = Box::new(move |input, ctx| {
            let Ok(input) = serde_json::from_value(input) else {
                return Outcome::Failed(ActivityError::new(
                    "invalid-input",
                    "Input does not match the activity's type.",
                ));
            };
            match handler(input, ctx) {
                Ok(result) => json::to_value(result).map_or_else(
                    || {
                        report("the activity result is not exact JSON of at most 1 MiB");
                        Outcome::ProtocolFailed
                    },
                    Outcome::Completed,
                ),
                Err(error) => Outcome::Failed(error.into()),
            }
        });
        assert!(
            self.activities
                .insert(
                    id.to_owned(),
                    Registered {
                        handler: dispatch,
                        effects,
                    },
                )
                .is_none(),
            "duplicate activity ID"
        );
        self
    }

    /// The registered activity IDs, in no particular order.
    pub fn activities(&self) -> impl Iterator<Item = &str> {
        self.activities.keys().map(String::as_str)
    }

    /// Whether any registered activity opted into managed effects.
    #[doc(hidden)]
    pub fn has_managed_effects(&self) -> bool {
        self.activities.values().any(|entry| entry.effects)
    }

    /// The handlers that can ask a resident for a managed write.
    #[doc(hidden)]
    pub fn managed_activities(&self) -> impl Iterator<Item = &str> {
        self.activities
            .iter()
            .filter(|(_, entry)| entry.effects)
            .map(|(id, _)| id.as_str())
    }

    /// Take the role that the host selected, or run the CLI. Return the result
    /// from `main` without printing anything first.
    ///
    /// While mapping or running an activity, stdout is reserved for the reply:
    /// the SDK keeps a private descriptor and points the usual one at stderr.
    /// It also replaces the panic hook, because a panic message may contain
    /// application data.
    pub fn run(self) -> ExitCode {
        self.run_with(env::args_os().skip(1).collect())
    }

    /// [`App::run`] for a host that received the arguments some other way.
    #[doc(hidden)]
    pub fn run_with(self, args: Vec<OsString>) -> ExitCode {
        let Some(mode) = env::var_os(host::MODE) else {
            return match self.cli {
                Some(cli) => cli(args),
                None => {
                    report("this program has no command-line interface");
                    ExitCode::FAILURE
                }
            };
        };
        panic::set_hook(Box::new(|info| match info.location() {
            Some(place) => report(format_args!("panicked at {place}")),
            None => report("panicked"),
        }));
        let result = match mode.to_str() {
            Some("map") => map(self.mapper, args),
            Some(kind)
                if (kind == "activity" || kind == host::ACTIVITY_EFFECTS_MODE)
                    && args.is_empty() =>
            {
                protocol::run(self.activities, kind == host::ACTIVITY_EFFECTS_MODE)
                    .map(|()| ExitCode::SUCCESS)
                    .map_err(|error| error.to_string())
            }
            Some(kind) if kind == "activity" || kind == host::ACTIVITY_EFFECTS_MODE => {
                Err("an activity takes no arguments".into())
            }
            _ => Err(format!("unknown {}", host::MODE)),
        };
        result.unwrap_or_else(|message| {
            report(message);
            ExitCode::FAILURE
        })
    }
}

fn map(mapper: Option<Mapper>, args: Vec<OsString>) -> Result<ExitCode, String> {
    let mapper = mapper.ok_or("this program has no argument mapper")?;
    let mut output = wire::take_stdout().map_err(|error| error.to_string())?;
    let input = match mapper(args) {
        Ok(input) => input,
        Err(error) => {
            // The person who typed these arguments reads this.
            _ = writeln!(io::stderr(), "{error}");
            return Ok(ExitCode::FAILURE);
        }
    };
    let bytes = json::encode(&input).ok_or("workflow input exceeds 1 MiB")?;
    output
        .write_all(&bytes)
        .map(|()| ExitCode::SUCCESS)
        .map_err(|error| error.to_string())
}
