pub(crate) mod admission;
mod cancel;
mod deadline;
pub(crate) mod destination;
mod effects;
pub(crate) mod inspect;
pub(crate) mod jobs;
pub(crate) mod layout;
pub(crate) mod logs;
pub(crate) mod mcp;
#[cfg(all(feature = "portable", target_os = "linux"))]
pub(crate) mod portable;
mod prune;
mod queue;
mod reconcile;
mod retire;
pub(crate) mod retries;
mod signals;
pub(crate) mod triggers;
mod writers;

pub use admission::{AdmissionSnapshot, AuthoritySnapshot};
pub use cancel::Requests;
pub use effects::{Delivery, EffectCancelled};
pub(crate) use effects::{RequestFrame, is_dispatchable as is_dispatchable_effect};
pub use inspect::ListQuery;
pub(crate) use mcp::McpCaller;
pub use queue::Work;
pub use reconcile::Resolution;
pub use retries::RetryPolicy;
pub use triggers::{Bind, Delivered, Observation};

use crate::{host::Identity, native::ids};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap, fs, os::unix::fs::DirBuilderExt, path::Path, sync::OnceLock,
    time::Duration,
};

// Fixed by the executable, so it holds for every store this process opens.
static IDENTITY: OnceLock<Identity> = OnceLock::new();

pub fn identify(identity: Identity) {
    let known = IDENTITY.get_or_init(|| identity.clone());
    assert_eq!(*known, identity, "one process is one application revision");
}

pub(crate) fn identity() -> &'static Identity {
    IDENTITY.get().expect("identify the application first")
}

fn app_id() -> &'static str {
    &identity().app_id
}

/// How long to wait for another process to release a store. `status`, `doctor`
/// and `admission pause` replay all of the retained history under one SQLite
/// lock. A worker that gave up sooner would exit and lose its live attempts.
pub(crate) const LOCK_WAIT: Duration = Duration::from_secs(60);

// Set the caller's busy timeout first. Even PRAGMA synchronous can read the
// schema and recover a hot journal. On macOS request F_FULLFSYNC for the
// restored database before that read. SQLite still uses plain fsync for
// the hot journal itself during replay.
fn durable_sync(db: &Connection) -> Result<()> {
    #[cfg(target_os = "macos")]
    db.execute_batch("PRAGMA fullfsync=ON;")?;
    db.execute_batch("PRAGMA synchronous=FULL;")?;
    Ok(())
}

pub(crate) fn configure_writer(db: &Connection) -> Result<()> {
    durable_sync(db)?;
    #[cfg(target_os = "macos")]
    {
        // SQLite never full-flushes a directory after unlinking the journal.
        // TRUNCATE commits by flushing the emptied journal instead. This is
        // per connection; switching out of WAL would need an exclusive lock.
        let mode: String = db.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        if mode == "delete" {
            let selected: String =
                db.query_row("PRAGMA journal_mode=TRUNCATE", [], |row| row.get(0))?;
            ensure!(
                selected == "truncate",
                "SQLite kept journal mode {selected}"
            );
        }
    }
    Ok(())
}

// Logical readers need write access for SQLite crash recovery, but must
// never create a store, migrate its schema or change its contents.
fn open_query_only(path: &Path, timeout: Duration) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(timeout)?;
    durable_sync(&db)?;
    db.execute_batch("PRAGMA query_only=ON;")?;
    Ok(db)
}

/// Half of the integers that JavaScript can count, so that a deadline is one.
pub(crate) const MAX_DELAY_MS: u64 = 1 << 52;

const SCHEMA: &str = "
    PRAGMA user_version=4;
    CREATE TABLE destination (
        slot INTEGER PRIMARY KEY CHECK (slot=1), store_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE runs (
        name TEXT PRIMARY KEY, request TEXT NOT NULL
    ) STRICT;
    CREATE TABLE authority (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        revision TEXT NOT NULL, epoch INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('IDLE', 'FOREGROUND', 'RUNNING', 'DRAINING')),
        owner TEXT REFERENCES runs(name),
        CHECK ((mode='FOREGROUND') = (owner IS NOT NULL))
    ) STRICT;
    CREATE TABLE events (
        name TEXT REFERENCES runs(name), seq INTEGER, epoch INTEGER NOT NULL,
        step INTEGER NOT NULL, observed_ms INTEGER NOT NULL,
        event TEXT NOT NULL, PRIMARY KEY(name, seq)
    ) STRICT;
    CREATE TABLE pending (
        name TEXT PRIMARY KEY REFERENCES runs(name), seq INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('READY', 'STARTED', 'WAITING', 'SIGNAL_WAITING')),
        due_ms INTEGER,
        CHECK ((phase='WAITING') = (due_ms IS NOT NULL))
    ) STRICT;
    CREATE INDEX pending_by_phase ON pending(phase, due_ms);
    CREATE TABLE deliveries (
        delivery_id TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES runs(name),
        signal_id TEXT NOT NULL, payload TEXT NOT NULL, observed_ms INTEGER NOT NULL,
        receipt TEXT NOT NULL
    ) STRICT;";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub(crate) version: u32,
    pub(crate) app_id: String,
    pub revision_id: String,
    pub(crate) workflow_id: Option<String>,
    pub(crate) plan_id: Option<String>,
    pub run_id: String,
    // Older v4 binaries reject unknown request fields when scanning runs for
    // rollback. Store caller data separately, atomically with the request.
    #[serde(skip)]
    pub(crate) mcp_caller: Option<McpCaller>,
    pub(crate) input: Value,
    pub(crate) steps: Vec<Step>,
}

impl Request {
    pub(crate) fn caller_metadata(&self) -> Value {
        match &self.mcp_caller {
            Some(caller) => caller.metadata(),
            None => json!({}),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Step {
    Activity {
        id: String,
        activity: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        writer_group: Option<String>,
        invocation_id: String,
        attempt_id: String,
        input: Binding,
        /// How long one attempt may take, from its `Started` event.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        /// Whether a worker may repeat an attempt without a known outcome.
        /// The store keeps this beside the request.
        #[serde(skip)]
        retry: Option<RetryPolicy>,
    },
    Timer {
        id: String,
        timer_id: String,
        delay_ms: u64,
    },
    Signal {
        id: String,
        signal_wait_id: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Binding {
    // Without the braces, Serde would ignore any other field.
    WorkflowInput {},
    StepOutput { step: String },
    Literal { value: Value },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Level {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActivityLog {
    level: Level,
    message: String,
    fields: serde_json::Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Event {
    Started {
        nonce: String,
    },
    EffectStarted {
        intent: Box<effects::Intent>,
    },
    EffectSettled {
        effect_id: String,
        decision: destination::Decision,
        reconciliation_id: Option<String>,
    },
    Reconciled {
        reconciliation_id: String,
        evidence_digest: String,
        evidence: Value,
    },
    Completed {
        result: Value,
        logs: Vec<ActivityLog>,
    },
    Waiting {
        due_ms: u64,
    },
    Fired,
    SignalWaiting,
    SignalAccepted {
        signal_id: String,
        delivery_id: String,
        payload: Value,
    },
    Failed {
        error: Value,
        logs: Vec<ActivityLog>,
    },
    /// The activity itself reported that its deadline had passed.
    DeadlineExceeded {
        error: Value,
        logs: Vec<ActivityLog>,
    },
    /// Either the activity reported this, or none was running.
    Cancelled {
        logs: Vec<ActivityLog>,
    },
    Uncertain {
        recovered: Option<destination::Decision>,
    },
    Retired {
        decision: Box<retire::Retirement>,
    },
    /// The step's own policy started another attempt after an interrupted
    /// one, whose outcome stays unknown.
    Retried {
        nonce: String,
        uncertainty_event_id: String,
    },
}

// Run and attempt IDs are deterministic across stores. A fresh nonce makes
// even identical runs at the same epoch distinguishable to reconciliation.
fn nonce(db: &Connection) -> Result<String> {
    Ok(db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?)
}

fn started(db: &Connection) -> Result<Event> {
    Ok(Event::Started { nonce: nonce(db)? })
}

#[derive(Clone)]
pub enum Phase {
    Ready,
    Started,
    Waiting {
        due_ms: u64,
    },
    SignalWaiting,
    Completed,
    Failed {
        error: Value,
    },
    Cancelled,
    Uncertain,
    Retired {
        decision: Box<retire::Retirement>,
        at: u64,
    },
}

#[derive(Clone)]
pub struct Run {
    name: String,
    pub request: Request,
    pub epoch: i64,
    pub attempt_fence: Option<String>,
    /// When the current attempt has to end, if its step has a limit.
    deadline_ms: Option<u64>,
    deadline_exceeded: bool,
    deadline_sleep: Option<crate::power::Sleep>,
    cancellation: Option<cancel::Cancellation>,
    seq: usize,
    cursor: usize,
    /// Counts the attempts of the current step from one.
    generation: u32,
    /// The attempts of any step that a later one replaced.
    replaced: u32,
    pub phase: Phase,
    outputs: BTreeMap<String, Value>,
    log_count: usize,
    effects: Vec<effects::Effect>,
    reconciliations: BTreeMap<String, String>,
    last_observed_ms: Option<u64>,
}

// A value that fits the wire parser can still exceed its recursion limit
// once wrapped in an intent, a log batch or a reconciliation event.
pub fn check_depth(value: &Value) -> Result<()> {
    fn fits(value: &Value, remaining: usize) -> bool {
        match value {
            Value::Array(items) => remaining > 0 && items.iter().all(|v| fits(v, remaining - 1)),
            Value::Object(fields) => {
                remaining > 0 && fields.values().all(|v| fits(v, remaining - 1))
            }
            _ => true,
        }
    }
    ensure!(fits(value, 64), "payload exceeds 64 levels of nesting");
    Ok(())
}

pub fn normalize_payload(value: &mut Value) -> Result<()> {
    check_depth(value)?;
    normalize_numbers(value)
}

// A durable input must survive the JS boundary without changing its identity.
pub(crate) fn normalize_numbers(value: &mut Value) -> Result<()> {
    match value {
        Value::Array(items) => {
            for item in items {
                normalize_numbers(item)?;
            }
        }
        Value::Object(fields) => {
            for item in fields.values_mut() {
                normalize_numbers(item)?;
            }
        }
        Value::Number(number) => {
            let n = number.as_f64().context("invalid JSON number")?;
            ensure!(
                n != 0.0 || !n.is_sign_negative(),
                "negative zero in payload"
            );
            if n.fract() == 0.0 {
                ensure!(
                    n.abs() <= 9_007_199_254_740_991.0,
                    "unsafe integer in payload"
                );
                *number = (n as i64).into();
            }
        }
        _ => {}
    }
    Ok(())
}

impl Run {
    fn from_stored(name: &str, request: Request, expected_app_id: &str) -> Result<Self> {
        Self::validated(name, request, expected_app_id, MAX_DELAY_MS)
    }

    fn validated(
        name: &str,
        mut request: Request,
        expected_app_id: &str,
        max_delay: u64,
    ) -> Result<Self> {
        // Includes input from the application's durable CLI mapper.
        normalize_payload(&mut request.input)?;
        ensure!(
            request.mcp_caller.is_none() || request.workflow_id.is_some(),
            "invalid workflow caller"
        );
        ensure!(
            request.version == 4
                && !request.revision_id.is_empty()
                && request.app_id == expected_app_id,
            "workflow version or app mismatch"
        );
        ensure!(
            (1..=64).contains(&request.steps.len()),
            "expected a workflow of 1–64 steps"
        );
        for step in &request.steps {
            match step {
                Step::Activity {
                    input: Binding::Literal { value },
                    ..
                } => check_depth(value)?,
                Step::Timer { id, delay_ms, .. } => ensure!(
                    (1..=max_delay).contains(delay_ms),
                    "step {id}: delayMs must be from 1 to {max_delay}"
                ),
                _ => {}
            }
            if let Step::Activity { id, timeout_ms, .. } = step {
                ensure!(
                    timeout_ms.is_none_or(|limit| (1..=MAX_DELAY_MS).contains(&limit)),
                    "step {id}: timeoutMs must be from 1 to {MAX_DELAY_MS}"
                );
            }
            if let Step::Activity {
                retry: Some(retry), ..
            } = step
            {
                retry.check()?;
            }
        }
        ensure!(
            request.workflow_id.is_some() == request.plan_id.is_some(),
            "invalid plan identity"
        );
        if request.workflow_id.is_none() {
            // Only a runtime job limits its attempts.
            let timed = jobs::is_run(name);
            ensure!(
                matches!(request.steps.as_slice(), [Step::Activity {
                id, activity, invocation_id, input: Binding::WorkflowInput {}, timeout_ms, retry: None, ..
            }] if id == activity && invocation_id == "manual" && (timed || timeout_ms.is_none())),
                "invalid manual activation"
            );
        }
        Ok(Self {
            name: name.into(),
            request,
            epoch: 0,
            attempt_fence: None,
            deadline_ms: None,
            deadline_exceeded: false,
            deadline_sleep: None,
            cancellation: None,
            seq: 0,
            cursor: 0,
            generation: 1,
            replaced: 0,
            phase: Phase::Ready,
            outputs: BTreeMap::new(),
            log_count: 0,
            effects: vec![],
            reconciliations: BTreeMap::new(),
            last_observed_ms: None,
        })
    }

    fn new(name: &str, request: Request, expected: &Identity) -> Result<Self> {
        ensure!(
            request.revision_id == expected.revision_id,
            "workflow version or revision mismatch"
        );
        Self::from_stored(name, request, &expected.app_id)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn manual(&self) -> bool {
        self.request.workflow_id.is_none()
    }

    pub fn step(&self) -> Option<&Step> {
        self.request.steps.get(self.cursor)
    }

    /// The ID of an attempt at the current step. A request names the first.
    fn attempt(&self, generation: u32) -> Option<String> {
        match self.step()? {
            Step::Activity { attempt_id, .. } if generation == 1 => Some(attempt_id.clone()),
            Step::Activity { invocation_id, .. } => Some(ids::repeated_attempt(
                &self.request.run_id,
                invocation_id,
                generation,
            )),
            _ => None,
        }
    }

    pub(crate) fn attempt_id(&self) -> Option<String> {
        self.attempt(self.generation)
    }

    pub fn resolve<'a>(&'a self, input: &'a Binding) -> Result<&'a Value> {
        match input {
            Binding::WorkflowInput {} => Ok(&self.request.input),
            Binding::StepOutput { step } => self.outputs.get(step).context("missing step output"),
            Binding::Literal { value } => Ok(value),
        }
    }

    pub fn output(&self) -> Result<&Value> {
        let Some(Step::Activity { id, .. } | Step::Timer { id, .. } | Step::Signal { id, .. }) =
            self.request.steps.last()
        else {
            bail!("missing final step");
        };
        self.outputs.get(id).context("missing final output")
    }

    pub(crate) fn stopped(&self) -> bool {
        matches!(
            self.phase,
            Phase::Completed
                | Phase::Failed { .. }
                | Phase::Cancelled
                | Phase::Uncertain
                | Phase::Retired { .. }
        )
    }

    pub(crate) fn is_open_or_uncertain(&self) -> bool {
        !self.stopped() || matches!(self.phase, Phase::Uncertain)
    }

    pub(crate) fn has_unsettled_effect(&self) -> bool {
        self.effects.iter().any(|effect| effect.decision.is_none())
    }

    pub(crate) fn last_observed_ms(&self) -> Option<u64> {
        self.last_observed_ms
    }

    fn finish_step(&mut self, id: String, output: Value) -> Result<Phase> {
        ensure!(
            self.outputs.insert(id, output).is_none(),
            "duplicate output"
        );
        self.cursor += 1;
        self.generation = 1;
        self.deadline_ms = None;
        Ok(if self.step().is_none() {
            Phase::Completed
        } else {
            Phase::Ready
        })
    }

    fn begin(&mut self, nonce: &str, observed_ms: u64) -> Result<Phase> {
        let attempt_id = self.attempt_id();
        let (Some(Step::Activity { timeout_ms, .. }), Some(attempt_id)) = (self.step(), attempt_id)
        else {
            bail!("expected an activity");
        };
        ensure!(
            nonce.len() == 32 && nonce.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid attempt nonce"
        );
        let deadline = timeout_ms.map(|limit| observed_ms.saturating_add(limit));
        ensure!(
            deadline.is_none_or(|at| at <= 9_007_199_254_740_991),
            "deadline overflow"
        );
        self.attempt_fence = Some(format!("{}:{attempt_id}:{nonce}", self.epoch));
        self.deadline_ms = deadline;
        Ok(Phase::Started)
    }

    // The same transition checks apply to fresh commands and retained history.
    fn apply(&mut self, event: Event, observed_ms: u64) -> Result<()> {
        self.apply_recording(event, observed_ms, None)
    }

    fn apply_recording(
        &mut self,
        event: Event,
        observed_ms: u64,
        mut page: Option<&mut logs::Page>,
    ) -> Result<()> {
        if let Some(page) = &mut page {
            page.observe(self, &event);
        }
        self.phase = match (&self.phase, self.step(), event) {
            (Phase::Ready, Some(Step::Activity { .. }), Event::Started { nonce }) => {
                self.begin(&nonce, observed_ms)?
            }
            (
                Phase::Uncertain,
                Some(Step::Activity { .. }),
                Event::Retried {
                    nonce,
                    uncertainty_event_id,
                },
            ) => {
                // A cancellation can also have come after this event.
                ensure!(
                    self.repeats_at().is_some_and(|at| observed_ms >= at)
                        && self.uncertainty_id() == Some(uncertainty_event_id),
                    "nothing permits another attempt at this step"
                );
                self.generation += 1;
                self.replaced += 1;
                self.begin(&nonce, observed_ms)?
            }
            (Phase::Started, _, Event::EffectStarted { intent }) => {
                self.begin_effect(*intent)?;
                Phase::Started
            }
            (
                Phase::Started,
                _,
                Event::EffectSettled {
                    effect_id,
                    decision,
                    reconciliation_id: None,
                },
            ) => {
                self.settle_effect(&effect_id, decision, false)?;
                Phase::Started
            }
            (
                Phase::Uncertain,
                _,
                Event::EffectSettled {
                    effect_id,
                    decision,
                    reconciliation_id: Some(id),
                },
            ) => {
                self.record_resolution(id, format!("effect:{effect_id}"))?;
                self.settle_effect(&effect_id, decision, true)?;
                Phase::Uncertain
            }
            (
                Phase::Uncertain,
                _,
                Event::Reconciled {
                    reconciliation_id,
                    evidence_digest,
                    evidence,
                },
            ) => {
                ensure!(
                    destination::digest(&evidence)? == evidence_digest,
                    "retained transcript changed"
                );
                let terminal = self.verify_recovery(&evidence)?;
                self.record_resolution(reconciliation_id, evidence_digest)?;
                // Preserve the original Started and Uncertain events; fold the
                // logical result at this new sequence without another dispatch.
                self.phase = Phase::Started;
                return self.apply_recording(terminal, observed_ms, page);
            }
            (
                Phase::Started,
                Some(Step::Activity { id, .. }),
                Event::Completed { result, logs },
            ) => {
                let id = id.clone();
                self.ensure_settled()?;
                self.log_count += logs.len();
                self.finish_step(id, result)?
            }
            (Phase::Ready, Some(Step::Timer { delay_ms, .. }), Event::Waiting { due_ms }) => {
                ensure!(
                    *delay_ms > 0
                        && due_ms <= 9_007_199_254_740_991
                        && observed_ms.checked_add(*delay_ms) == Some(due_ms),
                    "deadline does not match the declared delay"
                );
                Phase::Waiting { due_ms }
            }
            (Phase::Waiting { due_ms }, Some(Step::Timer { id, delay_ms, .. }), Event::Fired) => {
                ensure!(observed_ms >= *due_ms, "timer is not due");
                let output = json!({
                    "scheduledAt": due_ms - delay_ms,
                    "dueAt": due_ms,
                    "firedAt": observed_ms,
                });
                self.finish_step(id.clone(), output)?
            }
            (Phase::Ready, Some(Step::Signal { .. }), Event::SignalWaiting) => Phase::SignalWaiting,
            (
                Phase::SignalWaiting,
                Some(Step::Signal { id, .. }),
                Event::SignalAccepted {
                    signal_id,
                    delivery_id,
                    payload,
                },
            ) => {
                ensure!(
                    *id == signal_id && !delivery_id.is_empty(),
                    "invalid signal acceptance"
                );
                self.finish_step(signal_id, payload)?
            }
            (Phase::Started, _, Event::Failed { error, logs }) => {
                self.ensure_settled()?;
                self.log_count += logs.len();
                Phase::Failed { error }
            }
            (Phase::Started, _, Event::DeadlineExceeded { error, logs }) => {
                ensure!(
                    self.deadline_ms.is_some_and(|at| observed_ms >= at),
                    "the deadline has not passed"
                );
                self.ensure_settled()?;
                self.log_count += logs.len();
                self.deadline_exceeded = true;
                Phase::Failed { error }
            }
            (
                Phase::Started | Phase::Ready | Phase::Waiting { .. } | Phase::SignalWaiting,
                _,
                Event::Cancelled { logs },
            ) => {
                ensure!(self.cancellation.is_some(), "nobody cancelled this run");
                ensure!(
                    logs.is_empty() || matches!(self.phase, Phase::Started),
                    "logs without an activity"
                );
                self.ensure_settled()?;
                self.log_count += logs.len();
                Phase::Cancelled
            }
            (Phase::Started, _, Event::Uncertain { recovered }) => {
                if let Some(decision) = recovered {
                    let id = self
                        .effects
                        .last()
                        .context("missing interrupted effect")?
                        .intent
                        .delivery
                        .request
                        .effect_id
                        .clone();
                    self.settle_effect(&id, decision, false)?;
                }
                Phase::Uncertain
            }
            (Phase::Uncertain, _, Event::Retired { decision }) => {
                self.retire(*decision, observed_ms)?
            }
            _ => bail!("invalid workflow transition at step {}", self.cursor),
        };
        self.last_observed_ms = Some(observed_ms);
        self.seq += 1;
        Ok(())
    }

    pub(crate) fn status(&self) -> &'static str {
        match self.phase {
            Phase::Ready => "READY",
            Phase::Started => "STARTED",
            Phase::Waiting { .. } => "WAITING",
            Phase::SignalWaiting => "SIGNAL_WAITING",
            Phase::Completed => "COMPLETED",
            Phase::Failed { .. } => "FAILED",
            Phase::Cancelled => "CANCELLED",
            Phase::Uncertain => "UNCERTAIN",
            Phase::Retired { .. } => "RETIRED_UNKNOWN",
        }
    }

    pub(crate) fn deadline_ms(&self) -> Option<u64> {
        self.deadline_ms
    }

    pub(crate) fn due_ms(&self) -> Option<u64> {
        match self.phase {
            Phase::Waiting { due_ms } => Some(due_ms),
            _ => None,
        }
    }

    pub fn summary(&self) -> Value {
        let mut summary = json!({
            "name": self.name, "runId": self.request.run_id, "revisionId": self.request.revision_id,
            "appId": self.request.app_id, "workflowId": self.request.workflow_id, "planId": self.request.plan_id,
            "epoch": self.epoch, "status": self.status(), "eventCount": self.seq,
            "logCount": self.log_count,
            "completedActivities": self.request.steps[..self.cursor].iter()
                .filter(|step| matches!(step, Step::Activity { .. })).count(),
        });
        if let Some(deadline) = self.deadline_ms {
            summary["deadlineUnixMs"] = json!(deadline);
        }
        if self.replaced > 0 {
            summary["interruptedAttempts"] = json!(self.replaced);
        }
        if let Some(at) = self.retry_at() {
            summary["retryAtUnixMs"] = json!(at);
        }
        if self.deadline_exceeded {
            summary["terminalType"] = json!("deadline-exceeded");
            summary["deadlineSleep"] = self.sleep_evidence();
        }
        if let Some(cancellation) = &self.cancellation {
            summary["cancellationRequest"] = cancellation.summary();
        }
        if self.manual() {
            let Step::Activity { activity, .. } = &self.request.steps[0] else {
                unreachable!()
            };
            summary["activityId"] = json!(activity);
            summary["effects"] = self.effect_summary();
        }
        if let Some((group, held)) = self.writer() {
            summary["writerGroup"] = json!(group);
            summary["holdsWriterGroup"] = json!(held);
        }
        if let Some(step) = self.step() {
            match step {
                Step::Activity { id, .. } => {
                    summary["step"] = json!(id);
                    summary["attemptId"] = json!(self.attempt_id());
                }
                Step::Timer { id, timer_id, .. } => {
                    summary["step"] = json!(id);
                    summary["timerId"] = json!(timer_id);
                    if let Phase::Waiting { due_ms } = self.phase {
                        summary["dueAtUnixMs"] = json!(due_ms);
                    }
                }
                Step::Signal { id, signal_wait_id } => {
                    summary["step"] = json!(id);
                    summary["signalId"] = json!(id);
                    summary["signalWaitId"] = json!(signal_wait_id);
                }
            }
        }
        self.describe_retirement(&mut summary);
        summary
    }
}

pub struct Session {
    pub run: Run,
}

pub struct Ledger(
    pub(crate) Connection,
    pub(crate) Identity,
    Option<crate::service::Presence>,
    pub(crate) crate::power::Source,
);

pub(crate) fn database_path_for(root: &Path, app: &str) -> Result<std::path::PathBuf> {
    // SQLite's NOFOLLOW checks every component, including macOS's /var
    // alias. Resolve the caller's root but refuse links inside our store.
    let root = root.canonicalize()?;
    let dir = layout::Layout::find(&root, app)?.directory(&root);
    Ok(dir.join(format!("app-{app}.sqlite3")))
}

pub fn database_path(root: &Path) -> Result<std::path::PathBuf> {
    database_path_for(root, app_id())
}

pub(crate) fn load_for_app(
    db: &Connection,
    name: &str,
    expected_app_id: &str,
) -> Result<Option<Run>> {
    replay(db, name, expected_app_id, None)
}

fn replay(
    db: &Connection,
    name: &str,
    expected_app_id: &str,
    mut page: Option<&mut logs::Page>,
) -> Result<Option<Run>> {
    let request: Option<String> = db
        .query_row("SELECT request FROM runs WHERE name=?1", [name], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(request) = request else {
        return Ok(None);
    };
    let mut request: Request = serde_json::from_str(&request)?;
    request.mcp_caller = McpCaller::load(db, name)?;
    retries::load(db, name, &mut request)?;
    let mut run = Run::from_stored(name, request, expected_app_id)?;
    run.cancellation = cancel::Cancellation::find(db, &run.request.run_id)?;
    let mut statement = db.prepare(
        "SELECT seq, epoch, step, observed_ms, event FROM events WHERE name=?1 ORDER BY seq",
    )?;
    let mut rows = statement.query([name])?;
    while let Some(row) = rows.next()? {
        let epoch: i64 = row.get(1)?;
        ensure!(
            row.get::<_, usize>(0)? == run.seq + 1
                && epoch >= run.epoch
                && row.get::<_, usize>(2)? == run.cursor,
            "inconsistent event history"
        );
        run.epoch = epoch;
        run.apply_recording(
            serde_json::from_str(&row.get::<_, String>(4)?)?,
            row.get(3)?,
            page.as_deref_mut(),
        )?;
    }
    if !run.stopped() {
        let epoch: i64 = db
            .query_row(
                "SELECT epoch FROM authority WHERE owner IS NULL OR owner=?1",
                [name],
                |r| r.get(0),
            )
            .context("unfinished run without a coordinator")?;
        ensure!(epoch >= run.epoch, "authority behind history");
        run.epoch = epoch;
    }
    let pending = db
        .query_row(
            "SELECT seq, phase, due_ms FROM pending WHERE name=?1",
            [name],
            |row| {
                Ok((
                    row.get::<_, usize>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<u64>>(2)?,
                ))
            },
        )
        .optional()?;
    let expected = (!run.stopped()).then(|| (run.seq, run.status().to_owned(), run.due_ms()));
    ensure!(pending == expected, "queue disagrees with retained events");
    run.verify_writer(db)?;
    run.verify_retry(db)?;
    run.load_sleep(db)?;
    ensure!(
        run.cancellation.is_none() || !run.idle(),
        "a cancelled run is still waiting"
    );
    Ok(Some(run))
}

fn append(db: &Connection, run: &mut Run, event: Event, now: u64) -> Result<()> {
    db.execute(
        "INSERT INTO events(name, seq, epoch, step, observed_ms, event)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            run.name,
            run.seq + 1,
            run.epoch,
            run.cursor,
            now,
            serde_json::to_string(&event)?
        ],
    )?;
    run.apply(event, now)
}

/// Retain a new run. The caller gives it an epoch and publishes its first
/// step in the same transaction.
fn create(db: &Connection, name: &str, request: Request, expected: &Identity) -> Result<Run> {
    let run = Run::new(name, request, expected)?;
    save_request(db, &run)?;
    Ok(run)
}

fn save_request(db: &Connection, run: &Run) -> Result<()> {
    let name = run.name();
    db.execute(
        "INSERT INTO runs VALUES (?1, ?2)",
        params![name, serde_json::to_string(&run.request)?],
    )?;
    if let Some(caller) = &run.request.mcp_caller {
        caller.save(db, name)?;
    }
    retries::save(db, name, &run.request)
}

// The cursor, activation of a successor wait, and the indexed queue entry
// are always published together, including at admission and signal delivery.
fn publish(db: &Connection, run: &mut Run, now: u64) -> Result<()> {
    cancel::settle(db, run, now)?;
    match (&run.phase, run.step()) {
        (Phase::Ready, Some(Step::Timer { delay_ms, .. })) => {
            let due_ms = now.checked_add(*delay_ms).context("timer overflow")?;
            append(db, run, Event::Waiting { due_ms }, now)?;
        }
        (Phase::Ready, Some(Step::Signal { .. })) => append(db, run, Event::SignalWaiting, now)?,
        _ => {}
    }
    publish_pending(db, run, now, run.status())
}

fn publish_pending(db: &Connection, run: &Run, now: u64, status: &str) -> Result<()> {
    db.execute("DELETE FROM pending WHERE name=?1", [&run.name])?;
    run.publish_writer(db)?;
    run.publish_retry(db)?;
    if run.stopped() {
        jobs::settled(db, run, now)?;
        db.execute(
            "UPDATE authority SET mode='IDLE', owner=NULL WHERE owner=?1 AND epoch=?2",
            params![run.name, run.epoch],
        )?;
    } else {
        db.execute(
            "INSERT INTO pending(name, seq, phase, due_ms) VALUES (?1, ?2, ?3, ?4)",
            params![run.name, run.seq, status, run.due_ms()],
        )?;
    }
    Ok(())
}

pub(crate) fn check_schema_version(db: &Connection) -> Result<()> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    ensure!(
        version == 4,
        "incompatible store: use its original executable or a fresh WHARFIE_DATA_ROOT"
    );
    prune::verify_guard(db)
}

fn check_store(db: &Connection, expected: &Identity, require_revision: bool) -> Result<()> {
    check_schema_version(db)?;
    let revision: String =
        db.query_row("SELECT revision FROM authority WHERE slot=1", [], |r| {
            r.get(0)
        })?;
    ensure!(!revision.is_empty(), "missing authority revision");
    if require_revision {
        ensure!(
            revision == expected.revision_id,
            "data root belongs to a different application revision"
        );
    }
    Ok(())
}

impl Ledger {
    pub(crate) fn open_with_identity(
        root: &Path,
        create: bool,
        expected: Identity,
        require_revision: bool,
    ) -> Result<Self> {
        Self::open_with_timeout(root, create, expected, require_revision, LOCK_WAIT)
    }

    fn open_with_timeout(
        root: &Path,
        create: bool,
        expected: Identity,
        require_revision: bool,
        timeout: Duration,
    ) -> Result<Self> {
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let mut private = fs::DirBuilder::new();
        private.recursive(true).mode(0o700);
        if create {
            private.create(root)?;
        }
        // Look for an existing store before creating anything for a new one.
        let path = database_path_for(root, &expected.app_id)?;
        if create {
            let directory = path.parent().context("missing store directory")?;
            private
                .create(directory)
                .with_context(|| format!("create {}", directory.display()))?;
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let mut db = Connection::open_with_flags(path, flags)?;
        db.busy_timeout(timeout)?;
        configure_writer(&db)?;
        db.execute_batch("PRAGMA foreign_keys=ON;")?;
        if create {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let empty: bool = tx.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)",
                [],
                |row| row.get(0),
            )?;
            if empty {
                tx.execute_batch(SCHEMA)?;
                tx.execute_batch(writers::SCHEMA)?;
                tx.execute(
                    "INSERT INTO authority VALUES (1, ?1, 0, 'IDLE', NULL)",
                    [&expected.revision_id],
                )?;
            }
            tx.commit()?;
        }
        check_store(&db, &expected, require_revision)?;
        writers::ensure_schema(&mut db)?;
        db.execute_batch(cancel::SCHEMA)?;
        Ok(Self(db, expected, None, Default::default()))
    }

    pub fn open(root: &Path, create: bool) -> Result<Self> {
        Self::open_with_identity(root, create, identity().clone(), true)
    }

    pub(crate) fn open_for_handoff(root: &Path) -> Result<Self> {
        Self::open_with_identity(root, false, identity().clone(), false)
    }

    pub fn read_only(root: &Path) -> Result<Self> {
        let reader =
            inspect::open_read_only_app_for(root, identity())?.context("missing control store")?;
        check_store(&reader.0, &reader.1, true)?;
        Ok(reader)
    }

    pub fn inspect(root: &Path, name: &str) -> Result<Run> {
        let mut db = Self::read_only(root)?;
        let tx = db.0.transaction()?;
        load_for_app(&tx, name, &db.1.app_id)?.context("unknown run")
    }

    pub fn inspect_any_revision(root: &Path, name: &str) -> Result<Run> {
        let mut db = inspect::open_read_only_app_for(root, identity())?.context("unknown run")?;
        let tx = db.0.transaction()?;
        load_for_app(&tx, name, &db.1.app_id)?.context("unknown run")
    }

    pub fn start(&mut self, name: &str, request: Request) -> Result<Session> {
        self.admit(name, request, false)
    }

    pub fn enqueue(&mut self, name: &str, request: Request) -> Result<Run> {
        Ok(self.admit(name, request, true)?.run)
    }

    #[cfg(feature = "mcp")]
    pub(crate) fn enqueue_while(
        root: &Path,
        expected: &Identity,
        name: &str,
        request: Request,
        mut proceed: impl FnMut() -> bool,
    ) -> Result<Run> {
        triggers::check_name(name)?;
        let proceed = || {
            ensure!(proceed(), "admission cancelled");
            Ok(())
        };
        Self::write_while(root, true, expected, proceed, |tx| {
            Ok(Self::admit_locked(tx, expected, name, request, true)?.run)
        })
    }

    // Both opening the store and BEGIN IMMEDIATE can wait for a writer.
    // Give the client a chance to cancel during either wait, but never retry
    // a submission or shorten the commit timeout after taking the lock.
    // `proceed` has the last word under that lock.
    #[cfg(feature = "mcp")]
    pub(crate) fn write_while<T>(
        root: &Path,
        create: bool,
        expected: &Identity,
        mut proceed: impl FnMut() -> Result<()>,
        write: impl FnOnce(rusqlite::Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        const SLICE: Duration = Duration::from_millis(100);
        let started = std::time::Instant::now();
        let retry = |e: &rusqlite::Error| {
            e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                && started.elapsed() < LOCK_WAIT
        };
        let mut db = loop {
            proceed()?;
            match Self::open_with_timeout(root, create, expected.clone(), true, SLICE) {
                Err(e) if e.downcast_ref().is_some_and(retry) => continue,
                opened => break opened?,
            }
        };
        let tx = loop {
            proceed()?;
            match db
                .0
                .transaction_with_behavior(TransactionBehavior::Immediate)
            {
                Err(e) if retry(&e) => continue,
                locked => break locked?,
            }
        };
        tx.busy_timeout(LOCK_WAIT)?;
        proceed()?;
        write(tx)
    }

    fn admit(&mut self, name: &str, request: Request, queued: bool) -> Result<Session> {
        triggers::check_name(name)?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::admit_locked(tx, &self.1, name, request, queued)
    }

    fn admit_locked(
        tx: rusqlite::Transaction<'_>,
        expected: &Identity,
        name: &str,
        request: Request,
        queued: bool,
    ) -> Result<Session> {
        let active: String =
            tx.query_row("SELECT revision FROM authority WHERE slot=1", [], |r| {
                r.get(0)
            })?;
        ensure!(
            active == expected.revision_id,
            "data root belongs to a different application revision"
        );
        if let Some(run) = load_for_app(&tx, name, &expected.app_id)? {
            // MCP generates a fresh name per call. A collision can never
            // attest to a new start, even for identical arguments.
            ensure!(request.mcp_caller.is_none(), "MCP run name already in use");
            ensure!(
                run.request == request,
                "run name conflicts with retained input or plan"
            );
            ensure!(
                queued || run.stopped(),
                "run already active; inspect before explicit takeover"
            );
            return Ok(Session { run });
        }
        ensure!(
            !admission::is_paused(&tx)?,
            "admission is paused; resume or complete revision handoff"
        );
        if !queued {
            writers::check_foreground(&tx, &request)?;
        }
        let mut run = create(&tx, name, request, expected)?;
        run.epoch = if queued {
            tx.query_row(
                "SELECT epoch FROM authority WHERE owner IS NULL AND revision=?1",
                [&expected.revision_id],
                |r| r.get(0),
            )
            .context("a foreground run holds this store")?
        } else {
            tx.query_row(
                "UPDATE authority SET epoch=epoch+1, mode='FOREGROUND', owner=?1
                 WHERE mode='IDLE' AND revision=?2 AND NOT EXISTS(SELECT 1 FROM pending)
                 RETURNING epoch",
                params![name, &expected.revision_id],
                |r| r.get(0),
            )
            .context("store is busy; use start to enqueue work for a worker")?
        };
        publish(&tx, &mut run, crate::now_ms()?)?;
        tx.commit()?;
        Ok(Session { run })
    }

    pub fn takeover(&mut self, name: &str, expected: i64) -> Result<Session> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("unknown run")?;
        ensure!(
            run.request.revision_id == self.1.revision_id,
            "run belongs to a different application revision"
        );
        run.epoch = tx
            .query_row(
                "UPDATE authority SET epoch=epoch+1
                 WHERE owner=?1 AND epoch=?2 AND revision=?3 RETURNING epoch",
                params![name, expected, &self.1.revision_id],
                |r| r.get(0),
            )
            .context("stale or inactive coordinator; inspect again")?;
        tx.commit()?;
        Ok(Session { run })
    }

    pub fn refresh(&mut self, session: &mut Session) -> Result<()> {
        let tx = self.0.transaction()?;
        let active: String =
            tx.query_row("SELECT revision FROM authority WHERE slot=1", [], |r| {
                r.get(0)
            })?;
        ensure!(
            active == self.1.revision_id,
            "stale coordinator; data root belongs to a different application revision"
        );
        let latest =
            load_for_app(&tx, &session.run.name, &self.1.app_id)?.context("unknown run")?;
        ensure!(latest.epoch == session.run.epoch, "stale coordinator");
        session.run = latest;
        Ok(())
    }

    pub fn commit(&mut self, session: &mut Session, event: Event, now: u64) -> Result<()> {
        self.change(session, now, |_, _| Ok(event))
    }

    pub fn begin_attempt(&mut self, session: &mut Session, now: u64) -> Result<Value> {
        self.change(session, now, |db, _| started(db))?;
        session.run.start_frame()
    }

    pub fn abandon(&mut self, session: &mut Session, now: u64) -> Result<()> {
        self.change(session, now, |db, run| Ok(run.interrupted(db)))
    }

    fn change(
        &mut self,
        session: &mut Session,
        now: u64,
        create_event: impl FnOnce(&Connection, &Run) -> Result<Event>,
    ) -> Result<()> {
        // Publish the next cursor only after SQLite commits the events and queue.
        let mut run = session.run.clone();
        ensure!(
            run.request.revision_id == self.1.revision_id,
            "run belongs to a different application revision"
        );
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        // BEGIN IMMEDIATE excludes all other writers from this check until
        // commit, including a takeover concurrent with an activity response.
        require_current(&tx, &run, &self.1.revision_id)?;
        // Unlike an event, a request may arrive while an activity runs.
        run.cancellation = cancel::Cancellation::find(&tx, &run.request.run_id)?;
        let event = create_event(&tx, &run)?;
        append(&tx, &mut run, event, now)?;
        if run.deadline_exceeded {
            run.record_sleep(&tx, (self.3.last_sleep)())?;
        }
        publish(&tx, &mut run, now)?;
        tx.commit()?;
        session.run = run;
        Ok(())
    }
}

fn require_current(tx: &Connection, run: &Run, revision: &str) -> Result<()> {
    let current = is_current(tx, run, revision)?;
    ensure!(current, "stale coordinator; ledger mutation rejected");
    Ok(())
}

// Keep a failed read apart from a completed, negative comparison.
fn is_current(tx: &Connection, run: &Run, revision: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM authority, pending
             WHERE (owner=?1 OR mode IN ('RUNNING', 'DRAINING')) AND epoch=?2
               AND authority.revision=?4
               AND pending.name=?1 AND pending.seq=?3)",
        params![run.name, run.epoch, run.seq, revision],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
mod durability {
    use super::*;

    pub(super) fn check_rollback_connection(
        db: &Connection,
        timeout: Duration,
        query_only: bool,
    ) -> Result<()> {
        let pragma = |name| db.pragma_query_value(None, name, |r| r.get::<_, u64>(0));
        assert_eq!(pragma("busy_timeout")?, timeout.as_millis() as u64);
        assert_eq!(pragma("query_only")?, u64::from(query_only));
        assert_eq!(pragma("synchronous")?, 2);
        assert_eq!(pragma("fullfsync")?, u64::from(cfg!(target_os = "macos")));
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        let truncate = cfg!(target_os = "macos") && !query_only;
        assert_eq!(mode, if truncate { "truncate" } else { "delete" });
        Ok(())
    }

    // Clone a spilled, uncommitted transaction, as if the writer died.
    // Prove recovery is actually required before exercising the reader.
    pub(super) fn hot_copy(live: &Path, crashed: &Path, change: &str) -> Result<()> {
        let writer = Connection::open(live)?;
        writer.execute_batch("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE;")?;
        writer.execute_batch(change)?;
        writer.cache_flush()?;
        fs::copy(live, crashed)?;
        fs::copy(
            live.with_extension("sqlite3-journal"),
            crashed.with_extension("sqlite3-journal"),
        )?;
        writer.execute_batch("ROLLBACK;")?;
        let probe = Connection::open_with_flags(crashed, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let error = probe
            .execute_batch("SELECT * FROM sqlite_schema")
            .unwrap_err();
        assert_eq!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ReadOnly)
        );
        Ok(())
    }

    #[test]
    fn new_and_existing_ledgers_keep_durability_local_to_each_connection() -> Result<()> {
        let root = tempfile::tempdir()?;
        let id = Identity {
            app_id: "durability".into(),
            revision_id: "v1".into(),
        };
        let path = database_path_for(root.path(), &id.app_id)?;
        let ledger = Ledger::open_with_identity(root.path(), true, id.clone(), true)?;
        check_rollback_connection(&ledger.0, LOCK_WAIT, false)?;
        drop(ledger);

        // A previous build can still commit with DELETE, even after TRUNCATE.
        let old = Connection::open(&path)?;
        let mode: String = old.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        assert_eq!(mode, "delete");
        old.execute("UPDATE authority SET epoch=7", [])?;
        drop(old);

        let reader = inspect::open_read_only_app_for(root.path(), &id)?.unwrap();
        check_rollback_connection(&reader.0, LOCK_WAIT, true)?;
        assert!(reader.0.execute("DELETE FROM authority", []).is_err());
        // MCP checks for cancellation between short admission waits.
        let slice = Duration::from_millis(100);
        let reopened = Ledger::open_with_timeout(root.path(), false, id, true, slice)?;
        check_rollback_connection(&reopened.0, slice, false)?;
        let foreign_keys: bool = reopened
            .0
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
        assert!(foreign_keys);
        assert_eq!(
            reopened
                .0
                .execute("UPDATE authority SET epoch=8 WHERE epoch=7", [])?,
            1
        );
        Ok(())
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn full_flush_is_enabled_before_the_first_schema_read() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("locked.sqlite3");
        let holder = Connection::open(&path)?;
        holder.execute_batch("CREATE TABLE t(x); BEGIN EXCLUSIVE;")?;
        let db = Connection::open(&path)?;
        db.busy_timeout(Duration::ZERO)?;
        // The lock stops setup at its first recovery-capable read.
        let error = configure_writer(&db).unwrap_err();
        assert_eq!(
            error
                .downcast_ref::<rusqlite::Error>()
                .unwrap()
                .sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        let full: bool = db.query_row("PRAGMA fullfsync", [], |r| r.get(0))?;
        assert!(full);
        Ok(())
    }
}
