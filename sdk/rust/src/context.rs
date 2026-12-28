use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fmt;
use std::fs::File;
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::json;
use crate::protocol::{self, Outcome, component};
use crate::wire::{self, EffectWait};

/// Wharfie keeps this much for one attempt and refuses the next entry (see
/// `docs/architecture/decisions/0022-durable-activity-log-append.md`). Stop
/// first, so that the handler sees an error instead of losing its attempt.
const MAX_LOGS: u64 = 256;
const MAX_LOG_BYTES: usize = 8 * json::MAX_BYTES;
const MAX_EFFECTS: u64 = 16;
const MAX_EFFECT_INPUT_BYTES: usize = 256 * 1024;
const MAX_EFFECT_DEPTH: usize = 64;

/// An application failure. The host receives every field, so leave out secrets.
///
/// Implement `From<YourError> for ActivityError` to return your own error type
/// from a handler or mapper. Implement the reverse too, so that `?` works on
/// [`Context::checkpoint`] and [`Context::log`] there:
///
/// ```
/// use wharfie_app::{ActivityError, Context};
///
/// enum Error {
///     Io(std::io::Error),
///     Wharfie(ActivityError),
/// }
///
/// impl From<Error> for ActivityError {
///     fn from(error: Error) -> Self {
///         match error {
///             Error::Io(error) => Self::new("io", error.kind().to_string()),
///             Error::Wharfie(error) => error,
///         }
///     }
/// }
///
/// impl From<ActivityError> for Error {
///     fn from(error: ActivityError) -> Self {
///         Self::Wharfie(error)
///     }
/// }
///
/// fn size(path: String, ctx: &Context) -> Result<u64, Error> {
///     ctx.checkpoint()?;
///     Ok(std::fs::metadata(path).map_err(Error::Io)?.len())
/// }
/// # wharfie_app::App::new().activity("size", size);
/// ```
#[derive(Clone, Debug, PartialEq, Serialize)]
#[non_exhaustive]
pub struct ActivityError {
    /// Stable, lowercase and hyphenated, for example `invalid-input`. At most
    /// 63 bytes. Any other form ends the attempt as a protocol failure.
    pub code: String,
    /// `ActivityError` unless you replace it with another name of 1–512 bytes.
    /// The host keeps 256 characters.
    pub name: String,
    /// A human-readable explanation. The host keeps 16,384 characters.
    pub message: String,
    /// Optional structured data, empty by default. The host drops more than
    /// 64 KiB.
    pub details: Map<String, Value>,
}

impl ActivityError {
    /// Create a failure without details.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            name: "ActivityError".into(),
            message: message.into(),
            details: Map::new(),
        }
    }
}

impl fmt::Display for ActivityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ActivityError {}

/// Who is running. The host supplies these values; caller metadata can't
/// replace them.
#[non_exhaustive]
pub struct Invocation {
    /// The exact application revision.
    pub revision_id: String,
    /// The activity ID passed to [`App::activity`](crate::App::activity).
    pub activity_id: String,
    /// The run that owns this invocation.
    pub run_id: String,
    /// This step of the run. It stays the same if the host starts another
    /// attempt, so use it to recognize your own earlier work.
    pub invocation_id: String,
    /// This execution only.
    pub attempt_id: String,
    /// The opaque fence of this attempt. Keep it out of logs and results. The
    /// `Debug` output leaves it out.
    pub fencing_token: String,
    /// The absolute deadline in milliseconds since the Unix epoch, if any.
    pub deadline_unix_ms: Option<u64>,
}

impl fmt::Debug for Invocation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Invocation")
            .field("revision_id", &self.revision_id)
            .field("activity_id", &self.activity_id)
            .field("run_id", &self.run_id)
            .field("invocation_id", &self.invocation_id)
            .field("attempt_id", &self.attempt_id)
            .field("deadline_unix_ms", &self.deadline_unix_ms)
            .finish_non_exhaustive()
    }
}

/// The severity of an activity log.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    /// Fine-grained tracing.
    Trace,
    /// Debugging information.
    Debug,
    /// Normal progress.
    Info,
    /// Unexpected but recoverable.
    Warn,
    /// An application error.
    Error,
}

/// Why a handler should stop and return.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum Interruption {
    /// The host cancelled this attempt.
    Cancelled,
    /// The deadline has passed.
    DeadlineExceeded,
    /// The host sent something invalid, or a log could not be delivered.
    ProtocolFailed,
}

/// The exact logical outcome of an `application-state` `put-if-absent` write.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct PutIfAbsentResult {
    /// `true` if this effect inserted the key, or `false` if another
    /// committed write already owned that key.
    pub inserted: bool,
}

/// Host-mediated managed effects for one physical attempt.
///
/// Obtain one with [`Context::effects`]. Calls fail closed without writing to
/// the wire unless the activity opted in via
/// [`App::activity_with_effects`](crate::App::activity_with_effects), the host
/// advertised managed effect support, and this is a direct (`manual`)
/// invocation.
pub struct Effects<'a> {
    ctx: &'a Context,
}

impl Effects<'_> {
    /// Whether managed effects are available for this attempt.
    ///
    /// Returns `true` only when the activity opted in, the host advertised
    /// managed effect support, and this is a direct (`manual`) invocation.
    pub fn is_available(&self) -> bool {
        self.ctx.effects_available
    }

    /// Perform one synchronous `application-state` / `put-if-absent` managed
    /// write under `effect_id`.
    ///
    /// `effect_id` and `key` must each be 1–512 UTF-8 bytes, `effect_id` must
    /// be unique within this attempt, and `value` must serialize as exact JSON
    /// within 64 levels of nesting so that `{"key": key, "value": value}` fits
    /// in 256 KiB. Up to 16 managed writes are allowed per direct attempt.
    ///
    /// When managed effects are unavailable or validation fails before sending,
    /// this returns an `ActivityError` without emitting any wire output.
    pub fn application_state_put_if_absent<V: Serialize>(
        &self,
        effect_id: &str,
        key: &str,
        value: V,
    ) -> Result<PutIfAbsentResult, ActivityError> {
        self.ctx.checkpoint()?;
        if !self.ctx.effects_available {
            return Err(ActivityError {
                code: "effect-handler-unavailable".into(),
                name: "ActivityEffectUnavailableError".into(),
                message: "Managed effects are not available in this attempt.".into(),
                details: Map::new(),
            });
        }
        if !protocol::opaque(effect_id) {
            return Err(ActivityError::new(
                "invalid-effect-request",
                "Managed effect ID must be 1–512 UTF-8 bytes.",
            ));
        }
        if !protocol::opaque(key) {
            return Err(ActivityError::new(
                "invalid-effect-request",
                "Application-state key must be 1–512 UTF-8 bytes.",
            ));
        }
        if self.ctx.seen_effect_ids.borrow().contains(effect_id) {
            return Err(ActivityError::new(
                "duplicate-effect-id",
                "Managed effect ID was already used in this attempt.",
            ));
        }
        if self.ctx.effects_sent.get() >= MAX_EFFECTS {
            return Err(ActivityError::new(
                "effect-limit",
                "Too many managed effects in one attempt.",
            ));
        }
        let value = json::to_value(value)
            .filter(|value| json::within_depth(value, MAX_EFFECT_DEPTH))
            .ok_or_else(|| {
                ActivityError::new(
                    "invalid-effect-request",
                    "Application-state value must be exact JSON within 64 levels of nesting.",
                )
            })?;
        let input = json!({"key": key, "value": value});
        let input_fits = json::encode(&input).is_some_and(|b| b.len() <= MAX_EFFECT_INPUT_BYTES)
            && serde_json::to_vec(&input).is_ok_and(|b| b.len() <= MAX_EFFECT_INPUT_BYTES);
        if !input_fits {
            return Err(ActivityError::new(
                "invalid-effect-request",
                "Application-state input exceeds 256 KiB.",
            ));
        }
        let bytes = self
            .ctx
            .encode(json!({
                "type": "effect-request",
                "effectId": effect_id,
                "capability": "application-state",
                "operation": "put-if-absent",
                "input": input,
                "requestedReplayProperties": ["idempotent", "transactional"],
            }))
            .ok_or_else(|| {
                ActivityError::new(
                    "invalid-effect-request",
                    "Managed effect request exceeds 1 MiB.",
                )
            })?;
        let total = self.ctx.transcript_bytes.get() + bytes.len();
        if total > MAX_LOG_BYTES {
            return Err(ActivityError::new(
                "effect-limit",
                "Activity transcript byte limit exceeded.",
            ));
        }
        // Re-check right before writing in case a cancellation or deadline
        // arrived during payload validation/serialization.
        self.ctx.checkpoint()?;
        if let Some(interrupted) = self.ctx.controls.borrow_mut().finish_partial_control(
            &self.ctx.invocation.attempt_id,
            self.ctx.invocation.deadline_unix_ms,
        ) {
            return match interrupted {
                EffectWait::Cancelled => {
                    self.ctx.stop.set(Some(Interruption::Cancelled));
                    Err(ActivityError::new("interrupted", "Attempt interrupted."))
                }
                _ => {
                    self.ctx.stop.set(Some(Interruption::ProtocolFailed));
                    Err(ActivityError::new(
                        "protocol-failed",
                        "Host sent an invalid control frame.",
                    ))
                }
            };
        }
        wire::send(&self.ctx.output, &bytes).map_err(|_| {
            self.ctx.broken_output.set(true);
            self.ctx.stop.set(Some(Interruption::ProtocolFailed));
            ActivityError::new("effect-undelivered", "Managed effect delivery failed.")
        })?;
        self.ctx.transcript_bytes.set(total);
        self.ctx.effects_sent.set(self.ctx.effects_sent.get() + 1);
        self.ctx.sequence.set(self.ctx.sequence.get() + 1);
        self.ctx
            .seen_effect_ids
            .borrow_mut()
            .insert(effect_id.to_owned());

        match self.ctx.controls.borrow_mut().wait_effect_result(
            &self.ctx.invocation.attempt_id,
            effect_id,
            self.ctx.invocation.deadline_unix_ms,
        ) {
            EffectWait::Applied { inserted, bytes } => {
                self.ctx
                    .transcript_bytes
                    .set(self.ctx.transcript_bytes.get().saturating_add(bytes));
                Ok(PutIfAbsentResult { inserted })
            }
            EffectWait::Rejected { error, bytes } => {
                self.ctx
                    .transcript_bytes
                    .set(self.ctx.transcript_bytes.get().saturating_add(bytes));
                Err(error)
            }
            EffectWait::Cancelled => {
                self.ctx.stop.set(Some(Interruption::Cancelled));
                Err(ActivityError::new("interrupted", "Attempt interrupted."))
            }
            EffectWait::DeadlineExceeded => {
                self.ctx.stop.set(Some(Interruption::DeadlineExceeded));
                Err(ActivityError::new("interrupted", "Attempt interrupted."))
            }
            EffectWait::Disconnected => {
                self.ctx.uncertain_effect.set(true);
                self.ctx.stop.set(Some(Interruption::ProtocolFailed));
                Err(ActivityError::new(
                    "effect-undelivered",
                    "Managed effect outcome could not be confirmed.",
                ))
            }
            EffectWait::ProtocolFailed => {
                self.ctx.stop.set(Some(Interruption::ProtocolFailed));
                Err(ActivityError::new(
                    "protocol-failed",
                    "Host returned an invalid effect result.",
                ))
            }
        }
    }
}

/// What a handler may use while it runs. It belongs to the handler's thread.
pub struct Context {
    invocation: Invocation,
    metadata: Map<String, Value>,
    controls: RefCell<wire::Controls>,
    output: File,
    effects_available: bool,
    stop: Cell<Option<Interruption>>,
    sequence: Cell<u64>,
    log_count: Cell<u64>,
    effects_sent: Cell<u64>,
    transcript_bytes: Cell<usize>,
    seen_effect_ids: RefCell<HashSet<String>>,
    broken_output: Cell<bool>,
    uncertain_effect: Cell<bool>,
}

impl Context {
    pub(crate) fn new(
        invocation: Invocation,
        metadata: Map<String, Value>,
        controls: wire::Controls,
        output: File,
        effects_available: bool,
    ) -> Self {
        Self {
            invocation,
            metadata,
            controls: RefCell::new(controls),
            output,
            effects_available,
            stop: Cell::new(None),
            sequence: Cell::new(1),
            log_count: Cell::new(0),
            effects_sent: Cell::new(0),
            transcript_bytes: Cell::new(0),
            seen_effect_ids: RefCell::new(HashSet::new()),
            broken_output: Cell::new(false),
            uncertain_effect: Cell::new(false),
        }
    }

    /// Host-mediated managed effects for this attempt.
    pub fn effects(&self) -> Effects<'_> {
        Effects { ctx: self }
    }

    /// The host's identities for this run, invocation and attempt.
    pub fn invocation(&self) -> &Invocation {
        &self.invocation
    }

    /// JSON supplied by the caller, separate from the activity's input.
    pub fn caller_metadata(&self) -> &Map<String, Value> {
        &self.metadata
    }

    /// Untrusted client values selected by a Rust MCP tool's `callerMetadata`
    /// declaration, if any. The client chooses these values; they do not
    /// authenticate the caller. The resident sets `mcpTool` separately in
    /// [`Self::caller_metadata`].
    pub fn mcp_client_metadata(&self) -> Option<&Map<String, Value>> {
        self.metadata.get("mcpClient")?.as_object()
    }

    /// Check for a cancellation or an expired deadline without waiting.
    ///
    /// A host sends a cancellation only before the deadline, so one that has
    /// arrived takes precedence even if this is the first check after it.
    pub fn interruption(&self) -> Option<Interruption> {
        let prior = self.stop.get();
        if prior == Some(Interruption::ProtocolFailed) {
            return prior;
        }
        let cancelled = self
            .controls
            .borrow_mut()
            .poll_cancel(&self.invocation.attempt_id);
        let stop = match cancelled {
            Err(_) => Some(Interruption::ProtocolFailed),
            Ok(true) => Some(Interruption::Cancelled),
            Ok(false) if self.expired() => Some(Interruption::DeadlineExceeded),
            // Stay interrupted even if the clock is set back.
            Ok(false) => prior,
        };
        self.stop.set(stop);
        stop
    }

    fn expired(&self) -> bool {
        self.invocation.deadline_unix_ms.is_some_and(|deadline| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .is_ok_and(|now| now.as_millis() >= u128::from(deadline))
        })
    }

    /// Return an error if this attempt was interrupted. Call
    /// `ctx.checkpoint()?` before work and between bounded pieces of it.
    ///
    /// After an interruption the SDK reports it as the outcome, whatever the
    /// handler returns.
    pub fn checkpoint(&self) -> Result<(), ActivityError> {
        match self.interruption() {
            None => Ok(()),
            Some(_) => Err(ActivityError::new("interrupted", "Attempt interrupted.")),
        }
    }

    fn encode(&self, body: Value) -> Option<Vec<u8>> {
        component(&self.invocation.attempt_id, self.sequence.get(), body)
    }

    /// Record an ordered log entry. `fields` must serialize to a JSON object;
    /// pass `()` for none.
    ///
    /// This fails after an interruption, if the entry isn't valid JSON of at
    /// most 1 MiB, or once the attempt has logged 256 entries or 8 MiB.
    /// A rejected entry isn't sent, so a handler may ignore the error.
    pub fn log(
        &self,
        level: LogLevel,
        message: &str,
        fields: impl Serialize,
    ) -> Result<(), ActivityError> {
        self.checkpoint()?;
        let fields = match json::to_value(fields) {
            Some(Value::Null) => Some(json!({})),
            fields => fields.filter(Value::is_object),
        };
        let bytes = fields
            .and_then(|fields| {
                self.encode(json!({
                    "type": "log", "level": level, "message": message, "fields": fields
                }))
            })
            .ok_or_else(|| ActivityError::new("invalid-log", "Invalid activity log."))?;
        let total = self.transcript_bytes.get() + bytes.len();
        if self.log_count.get() >= MAX_LOGS || total > MAX_LOG_BYTES {
            return Err(ActivityError::new("log-limit", "Too many activity logs."));
        }
        wire::send(&self.output, &bytes).map_err(|_| {
            self.broken_output.set(true);
            self.stop.set(Some(Interruption::ProtocolFailed));
            ActivityError::new("log-undelivered", "Activity log delivery failed.")
        })?;
        self.transcript_bytes.set(total);
        self.log_count.set(self.log_count.get() + 1);
        self.sequence.set(self.sequence.get() + 1);
        Ok(())
    }

    /// Send the one terminal frame.
    pub(crate) fn finish(self, outcome: Outcome) -> io::Result<()> {
        // A failed write may have delivered part of a frame, and a lost
        // effect reply leaves the physical write uncertain. Never emit a terminal.
        if self.broken_output.get() || self.uncertain_effect.get() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let encode = |outcome: Outcome| self.encode(outcome.body()?);
        let candidate = encode(outcome);
        // Encoding a large result takes time, so look only afterwards.
        let bytes = match self.interruption() {
            Some(Interruption::Cancelled) => encode(Outcome::Cancelled),
            Some(Interruption::ProtocolFailed) => None,
            _ if self.controls.borrow().partial() => None,
            Some(Interruption::DeadlineExceeded) => encode(Outcome::DeadlineExceeded),
            None => candidate,
        }
        .or_else(|| encode(Outcome::ProtocolFailed))
        .ok_or(io::ErrorKind::InvalidData)?;
        wire::send(&self.output, &bytes)
    }
}
