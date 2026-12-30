//! Local, opt-in call aggregates for stdio and application-owned transports.
//! Use one [`Recorder`] per server, shared between calls. No payloads or
//! arbitrary labels cross the recorder boundary.
mod store;

use super::{Native, Target, Tools, schema};
use crate::{Host, Identity, data_root, now_ms, warning};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env,
    path::PathBuf,
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    thread,
    time::Duration,
};

pub(crate) const USAGE: &str = "<app> wharfie usage [--since Nd|Nh] [--json]
<app> wharfie usage purge";
const HOUR: u64 = 3_600_000;
const MAX_DAYS: u64 = 365;

/// The terminal server outcome of a single logical request.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Success,
    Validation,
    ToolError,
    Cancelled,
    Overload,
    Disconnected,
    ServerError,
}

/// Optional application knowledge, never inferred from a successful reply.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Signal {
    Empty,
    Nonempty,
    NextPage,
    Helpful,
    Unhelpful,
}

/// Observations for one call. Leave unmeasured quantities absent; zero means
/// measured zero. Only provide `client` for actual client-observed latency.
pub struct Sample {
    pub outcome: Outcome,
    pub signal: Option<Signal>,
    pub queue: Option<Duration>,
    pub service: Option<Duration>,
    pub client: Option<Duration>,
    pub input_bytes: Option<usize>,
    pub output_bytes: Option<usize>,
}

impl Sample {
    pub fn new(outcome: Outcome) -> Self {
        Self {
            outcome,
            signal: None,
            queue: None,
            service: None,
            client: None,
            input_bytes: None,
            output_bytes: None,
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Handler {
    InProcess,
    Supervised,
    WorkflowAdmission,
    Custom,
    Unknown,
}

#[derive(Serialize, Deserialize)]
struct Labels {
    tool: String,
    handler: Handler,
    outcome: Outcome,
    signal: Option<Signal>,
}

struct Entry {
    hour: u64,
    labels: Labels,
    bins: store::Bins,
}

struct Writer {
    tools: BTreeMap<String, Handler>,
    tx: SyncSender<Entry>,
    dropped: Arc<AtomicU64>,
    thread: thread::JoinHandle<()>,
}

/// Best effort. Enqueueing never waits on storage. Drop on normal shutdown
/// to drain the bounded queue before exiting.
#[derive(Default)]
pub struct Recorder(Option<Writer>);

impl Drop for Recorder {
    fn drop(&mut self) {
        if let Some(writer) = self.0.take() {
            drop(writer.tx);
            let _ = writer.thread.join();
        }
    }
}

pub(super) fn enabled() -> bool {
    env::var_os("WHARFIE_USAGE").is_some_and(|value| value == "1")
}

fn days(value: &str) -> Result<u64> {
    let n = value.parse()?;
    ensure!((1..=MAX_DAYS).contains(&n), "expected 1 to 365 days");
    Ok(n)
}

impl Recorder {
    pub(super) fn is_enabled(&self) -> bool {
        self.0.is_some()
    }

    /// In an ordinary [`crate::Resident`] CLI (including its own HTTP or
    /// stdio server), declare 1–64 public tool names as constants. Disabled
    /// unless `WHARFIE_USAGE=1`. Do not also record built-in stdio calls.
    pub fn open(declared: &'static [&'static str]) -> Self {
        Self::start(|| {
            ensure!((1..=64).contains(&declared.len()), "invalid tool count");
            let mut tools = BTreeMap::new();
            for &name in declared {
                ensure!(
                    wharfie_app::host::tool_name(name) && !schema::secret_name(name),
                    "invalid tool declaration"
                );
                tools.insert(name.to_owned(), Handler::Custom);
            }
            let (identity, root) = super::super::jobs::usage_identity()?;
            Ok((identity, root, tools))
        })
    }

    pub(super) fn stdio(host: &Native, root: Option<PathBuf>, tools: &Tools) -> Self {
        Self::start(|| {
            let tools = tools
                .tools
                .iter()
                .map(|(name, tool)| {
                    let kind = match tool.target {
                        Target::InProcess => Handler::InProcess,
                        Target::Activity(_) => Handler::Supervised,
                        Target::Workflow(_) => Handler::WorkflowAdmission,
                    };
                    (name.clone(), kind)
                })
                .collect();
            Ok((host.identity(), root.context("no data root")?, tools))
        })
    }

    fn start(
        config: impl FnOnce() -> Result<(Identity, PathBuf, BTreeMap<String, Handler>)>,
    ) -> Self {
        if !enabled() {
            return Self::default();
        }
        let spawn = || -> Result<Writer> {
            let (identity, root, tools) = config()?;
            let retention = match env::var("WHARFIE_USAGE_DAYS") {
                Err(env::VarError::NotPresent) => 30,
                value => days(&value?)?,
            };
            let (tx, rx) = sync_channel(1024);
            let dropped = Arc::<AtomicU64>::default();
            let losses = dropped.clone();
            let thread = thread::Builder::new().spawn(move || {
                store::write(&root, &identity, retention, rx, losses);
            })?;
            Ok(Writer {
                tools,
                tx,
                dropped,
                thread,
            })
        };
        match spawn() {
            Ok(writer) => Self(Some(writer)),
            Err(_) => {
                warning::warn(format_args!(
                    "Usage disabled: check data root, declarations and WHARFIE_USAGE_DAYS."
                ));
                Self::default()
            }
        }
    }

    /// Call exactly once at completion, including for rejected or cancelled
    /// calls. An unrecognized name becomes a single anonymous validation bin.
    pub fn record(&self, name: &str, sample: Sample) {
        let Some(writer) = &self.0 else { return };
        let Ok(now) = now_ms() else {
            writer.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        };
        let labels = match writer.tools.get_key_value(name) {
            Some((tool, &handler)) => Labels {
                tool: tool.clone(),
                handler,
                outcome: sample.outcome,
                signal: sample.signal,
            },
            None => Labels {
                tool: String::new(),
                handler: Handler::Unknown,
                outcome: Outcome::Validation,
                signal: None,
            },
        };
        let entry = Entry {
            hour: now / HOUR,
            labels,
            bins: store::Bins::new(&sample),
        };
        if writer.tx.try_send(entry).is_err() {
            writer.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn window(value: &str) -> Result<u64> {
    if let Some(n) = value.strip_suffix('d') {
        return Ok(days(n)? * 24);
    }
    let n = value.strip_suffix('h').context(USAGE)?.parse()?;
    ensure!((1..=24 * MAX_DAYS).contains(&n), USAGE);
    Ok(n)
}

pub(in crate::native) fn operate(host: &Native, args: &[String]) -> Result<ExitCode> {
    let args = args.strip_suffix(&["--json".to_owned()]).unwrap_or(args);
    let hours = match args {
        [] => Some(7 * 24),
        [since, n] if since == "--since" => Some(window(n)?),
        [cmd] if cmd == "purge" => None,
        _ => anyhow::bail!(USAGE),
    };
    let root = data_root::resolve(|| host.default_data_root())?;
    let report = store::operate(&root, host.manifest.app_id(), hours, now_ms()? / HOUR)?;
    println!("{report}");
    Ok(ExitCode::SUCCESS)
}
