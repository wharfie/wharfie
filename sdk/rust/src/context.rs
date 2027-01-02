use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fmt;
use std::fs::File;
use std::io::{self, Write};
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
/// Payload budget shared by logs, managed requests and their replies. The
/// terminal has its own frame; length prefixes are counted separately.
pub const MAX_NONTERMINAL_BYTES: usize = 8 * json::MAX_BYTES;
/// The write may commit before the size of the reply is known.
pub const MAX_BEFORE_REPLY_BYTES: usize = MAX_NONTERMINAL_BYTES - json::MAX_BYTES;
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
    ///
    /// Use it as a map: `error.details.insert("limit".into(), 3.into())`. The
    /// box keeps `Result<_, ActivityError>` small whichever `serde_json`
    /// features an application enables. To replace the whole map, assign
    /// `map.into()`. To take it out, use `*error.details`.
    pub details: Box<Map<String, Value>>,
}

impl ActivityError {
    /// Create a failure without details.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            name: "ActivityError".into(),
            message: message.into(),
            details: Box::default(),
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
///
/// # Name your work in another system
///
/// `invocation_id` is unique only within its run. **Every direct invocation is
/// called `manual`**, so two runs of one activity share that ID. Never use it
/// alone as an idempotency key. Combine it with `run_id`:
///
/// ```
/// use wharfie_app::Invocation;
///
/// /// The same for each attempt at one invocation, and for nothing else.
/// fn external_key(environment: &str, id: &Invocation) -> String {
///     let scope = ["my-app", environment];
///     serde_json::json!([scope, id.revision_id, id.run_id, id.invocation_id]).to_string()
/// }
/// ```
///
/// - A JSON array keeps the parts apart. IDs are opaque text of up to 512
///   bytes, so joining them with a separator can make two keys equal. Hash the
///   result if the other system limits its length or characters.
/// - Leave out `attempt_id` and `fencing_token`, which another attempt changes.
/// - A run ID comes from the application ID and the run's name. The same name
///   in another data root gives the same run ID. If installations of one
///   program share a destination, only a value that you configure, such as
///   `environment` here, can tell them apart.
/// - A run keeps its revision, so `revision_id` is stable across attempts. It
///   separates the runs of different builds in different data roots.
///
/// This key names one request to run something. A new run name, each occurrence
/// and retry of a runtime job, and each immediate MCP call is another run with
/// another key. To act once per order, use the order's own ID instead.
#[non_exhaustive]
pub struct Invocation {
    /// The exact application revision.
    pub revision_id: String,
    /// The activity ID passed to [`App::activity`](crate::App::activity).
    pub activity_id: String,
    /// The run that owns this invocation. A durable run's ID comes from the
    /// application ID and the run's name, not from the revision or data root.
    pub run_id: String,
    /// This invocation **within its run**: `manual` for every direct
    /// invocation, or an ID for one workflow step. It stays the same if the
    /// host starts another attempt. Use it only together with
    /// [`run_id`](Self::run_id), as [shown above](Self#name-your-work-in-another-system).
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
    /// Requests and replies share the 8 MiB log budget. A request must leave
    /// room for a 1 MiB reply; only the actual reply counts afterwards.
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
                details: Box::default(),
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
        // Reserve a full reply, including the evidence and escaped IDs,
        // before dispatch. The terminal still has its own frame.
        if total > MAX_BEFORE_REPLY_BYTES {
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
    portable: bool,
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
        portable: bool,
    ) -> Self {
        Self {
            invocation,
            metadata,
            controls: RefCell::new(controls),
            output,
            effects_available,
            portable,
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

    /// The outcome's whole frame.
    fn encode_outcome(&self, outcome: Outcome) -> Option<Vec<u8>> {
        if self.portable && !outcome.within_depth(protocol::MAX_PORTABLE_DEPTH) {
            return None;
        }
        let payload = self.encode(outcome.body()?)?;
        Some(wire::frame(&payload))
    }

    /// Wait until a portable host has room for the start of a frame. Look for
    /// an interruption afterwards: until then no byte of the frame is sent, and
    /// the host can cancel or the deadline can pass.
    fn wait_for_room(&self) -> io::Result<()> {
        if self.portable {
            self.controls.borrow_mut().wait_writable(&self.output)?;
        }
        Ok(())
    }

    fn send(&self, frame: &[u8]) -> io::Result<()> {
        if self.portable {
            self.controls.borrow_mut().exchange(&self.output, frame)
        } else {
            (&self.output).write_all(frame)
        }
    }

    /// Whether the SDK can send `result` as this attempt's `completed` outcome.
    /// Returning a result that doesn't fit ends the attempt as
    /// `protocol-failed`, so ask first if you can return less instead.
    ///
    /// This encodes the same frame as returning `Ok(result)` now would: exact
    /// JSON of at most 1 MiB, including the protocol's own fields, escapes and
    /// multibyte text. It sends nothing and uses up no log or other limit.
    ///
    /// ```
    /// use serde::Serialize;
    /// use wharfie_app::{ActivityError, Context};
    ///
    /// #[derive(Serialize)]
    /// struct Page {
    ///     rows: Vec<String>,
    ///     truncated: bool,
    /// }
    ///
    /// fn list(rows: Vec<String>, ctx: &Context) -> Result<Page, ActivityError> {
    ///     let mut page = Page { rows, truncated: false };
    ///     while !ctx.result_fits(&page) {
    ///         ctx.checkpoint()?;
    ///         if page.rows.is_empty() {
    ///             return Err(ActivityError::new("result-too-large", "No row fits."));
    ///         }
    ///         page.rows.truncate(page.rows.len() / 2);
    ///         page.truncated = true;
    ///     }
    ///     Ok(page)
    /// }
    /// # wharfie_app::App::new().activity("list", list);
    /// ```
    ///
    /// - `false` doesn't always mean too large. A value that isn't exact JSON,
    ///   for example with a NaN, never fits, so end a loop that shrinks it.
    /// - Ask about the value that you return, after your last log and managed
    ///   write. Each of those can lengthen the frame's sequence number.
    /// - An interruption still decides the outcome. This doesn't check for one.
    /// - A host can be stricter. The Node-free resident refuses a result with
    ///   more than 64 levels of nesting, which leaves the attempt uncertain. A
    ///   workflow step that takes this result as its input also needs room for
    ///   a larger frame around it.
    pub fn result_fits<T: Serialize + ?Sized>(&self, result: &T) -> bool {
        Outcome::completed(result)
            .and_then(|outcome| self.encode_outcome(outcome))
            .is_some()
    }

    /// [`Self::checkpoint`], except that a portable handler can still log its
    /// cleanup after a cancellation. Look only once: a second look could find a
    /// cancellation that the first one missed, and refuse the log for it.
    fn check_log(&self) -> Result<(), ActivityError> {
        match self.interruption() {
            None => Ok(()),
            Some(Interruption::Cancelled) if self.portable => Ok(()),
            Some(_) => Err(ActivityError::new("interrupted", "Attempt interrupted.")),
        }
    }

    /// Record an ordered log entry. `fields` must serialize to a JSON object;
    /// pass `()` for none.
    ///
    /// This fails after an interruption, if the entry isn't valid JSON of at
    /// most 1 MiB, or once the attempt has logged 256 entries or 8 MiB.
    /// A rejected entry isn't sent, so a handler may ignore the error.
    /// A [portable](crate::App::portable) handler can still log its cleanup
    /// after a cancellation.
    pub fn log(
        &self,
        level: LogLevel,
        message: &str,
        fields: impl Serialize,
    ) -> Result<(), ActivityError> {
        self.check_log()?;
        let fields = match json::to_value(fields) {
            Some(Value::Null) => Some(json!({})),
            fields => fields.filter(|fields| {
                fields.is_object()
                    && (!self.portable || json::within_depth(fields, protocol::MAX_PORTABLE_DEPTH))
            }),
        };
        let bytes = fields
            .and_then(|fields| {
                self.encode(json!({
                    "type": "log", "level": level, "message": message, "fields": fields
                }))
            })
            .ok_or_else(|| ActivityError::new("invalid-log", "Invalid activity log."))?;
        let total = self.transcript_bytes.get() + bytes.len();
        if self.log_count.get() >= MAX_LOGS || total > MAX_NONTERMINAL_BYTES {
            return Err(ActivityError::new("log-limit", "Too many activity logs."));
        }
        let frame = wire::frame(&bytes);
        let undelivered = |_: io::Error| {
            self.broken_output.set(true);
            self.stop.set(Some(Interruption::ProtocolFailed));
            ActivityError::new("log-undelivered", "Activity log delivery failed.")
        };
        if self.portable {
            self.wait_for_room().map_err(undelivered)?;
            self.check_log()?;
        }
        self.send(&frame).map_err(undelivered)?;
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
        let candidate = self.encode_outcome(outcome);
        // Encoding a large result and waiting for the host both take time, so
        // look only afterwards. Only a fault in what the host sent comes before
        // a passed deadline. The activity's own fault doesn't.
        self.wait_for_room()?;
        let frame = match self.interruption() {
            Some(Interruption::Cancelled) => self.encode_outcome(Outcome::Cancelled),
            Some(Interruption::ProtocolFailed) => None,
            _ if self.controls.borrow().partial() => None,
            Some(Interruption::DeadlineExceeded) => self.encode_outcome(Outcome::DeadlineExceeded),
            None => candidate,
        }
        .or_else(|| self.encode_outcome(Outcome::ProtocolFailed))
        .ok_or(io::ErrorKind::InvalidData)?;
        self.send(&frame)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::io::Read;
    use std::os::fd::OwnedFd;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    use rustix::io::ioctl_fionread;

    use super::*;

    fn invocation(deadline_unix_ms: Option<u64>) -> Invocation {
        Invocation {
            revision_id: "revision".into(),
            activity_id: "activity".into(),
            run_id: "run".into(),
            invocation_id: "manual".into(),
            // The envelope can need escapes too.
            attempt_id: "\"é\n".into(),
            fencing_token: "fence".into(),
            deadline_unix_ms,
        }
    }

    fn split_frames(mut rest: &[u8]) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        while let Some((length, tail)) = rest.split_first_chunk() {
            let (frame, tail) = tail.split_at(u32::from_be_bytes(*length) as usize);
            frames.push(frame.to_vec());
            rest = tail;
        }
        frames
    }

    /// Run a handler in an attempt without a host, and return its raw frames.
    fn attempt(handler: impl FnOnce(&Context) -> Outcome) -> Vec<Vec<u8>> {
        attempt_as(false, handler)
    }

    fn attempt_as(portable: bool, handler: impl FnOnce(&Context) -> Outcome) -> Vec<Vec<u8>> {
        let (mut reader, writer) = io::pipe().unwrap();
        let sent = thread::spawn(move || {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes).map(|_| bytes)
        });
        let output = File::from(OwnedFd::from(writer));
        let controls = wire::Controls::silent();
        let id = invocation(None);
        let ctx = Context::new(id, Map::new(), controls, output, false, portable);
        let outcome = handler(&ctx);
        ctx.finish(outcome).unwrap();
        split_frames(&sent.join().unwrap().unwrap())
    }

    /// For example "1 log, 2 cancelled".
    fn order(frames: &[Vec<u8>]) -> String {
        let one = |frame: &Vec<u8>| {
            let frame = json::decode(frame).unwrap();
            format!("{} {}", frame["sequence"], frame["type"].as_str().unwrap())
        };
        frames.iter().map(one).collect::<Vec<_>>().join(", ")
    }

    /// The host's frame that cancels the attempt.
    fn cancel(message: &str) -> Vec<u8> {
        let cancel = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "cancel",
            "attemptId": invocation(None).attempt_id,
            "reason": {"code": "stop", "name": "Stop", "message": message, "details": {}},
        });
        wire::frame(cancel.to_string().as_bytes())
    }

    fn unix_ms() -> u64 {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        now.as_millis() as u64
    }

    /// The attempt must be ready for its deadline before that passes.
    fn sleep_past(deadline: u64) {
        let left = deadline.checked_sub(unix_ms());
        let left = left.expect("the deadline passed too soon");
        thread::sleep(Duration::from_millis(left + 10));
    }

    fn finish(ctx: Context) {
        let outcome = Outcome::completed("finished").unwrap();
        ctx.finish(outcome).unwrap();
    }

    const PATIENCE: Duration = Duration::from_secs(10);

    /// A portable attempt that waits for room in stdout.
    struct Blocked {
        stdout: File,
        /// How much of what is in stdout isn't from the attempt.
        filled: usize,
        stat: PathBuf,
        handler: JoinHandle<()>,
    }

    impl Blocked {
        /// Run `handler` until it waits. With `full`, stdout has no room at all.
        fn new(
            input: File,
            full: bool,
            deadline: Option<u64>,
            handler: impl FnOnce(Context) + Send + 'static,
        ) -> Self {
            let (stdout, output) = wire::pipe();
            let filled = if full { wire::fill(&output) } else { 0 };
            let (started, stat) = mpsc::channel();
            let handler = thread::spawn(move || {
                let task = fs::read_link("/proc/thread-self").unwrap_or_default();
                let stat = Path::new("/proc").join(task).join("stat");
                started.send(stat).unwrap();
                let id = invocation(deadline);
                let controls = wire::Controls::portable(input);
                let ctx = Context::new(id, Map::new(), controls, output, false, true);
                handler(ctx);
            });
            let stat = stat.recv().unwrap();
            let blocked = Self {
                stdout,
                filled,
                stat,
                handler,
            };
            blocked.wait();
            blocked
        }

        /// Wait until the handler sleeps. Only a full stdout makes it do that.
        /// Look more than once, because a busy loop can sleep for a moment.
        fn wait(&self) {
            if !cfg!(target_os = "linux") {
                thread::sleep(Duration::from_millis(200));
                return;
            }
            let limit = Instant::now() + PATIENCE;
            let mut asleep = 0;
            while asleep < 10 {
                assert!(Instant::now() < limit, "the handler never waited");
                let stat = fs::read_to_string(&self.stat).expect("the handler ended");
                let (_, state) = stat.rsplit_once(") ").unwrap();
                let sleeps = state.starts_with('S');
                asleep = if sleeps { asleep + 1 } else { 0 };
                thread::sleep(Duration::from_millis(1));
            }
        }

        /// How much the attempt has sent.
        fn sent(&self) -> usize {
            ioctl_fionread(&self.stdout).unwrap() as usize - self.filled
        }

        /// Write more than stdin may hold, so the handler has to take it in.
        fn receive(&self, host: File, bytes: Vec<u8>) -> File {
            let (written, done) = mpsc::channel();
            thread::spawn(move || {
                (&host).write_all(&bytes).unwrap();
                written.send(host)
            });
            let host = done.recv_timeout(PATIENCE).expect("both sides wait");
            self.wait();
            host
        }

        /// Read every frame that the attempt sends.
        fn drain(mut self) -> Vec<Vec<u8>> {
            let mut bytes = Vec::new();
            self.stdout.read_to_end(&mut bytes).unwrap();
            self.handler.join().unwrap();
            split_frames(&bytes[self.filled..])
        }
    }

    /// Interrupt an attempt while its first frame waits with nothing sent. That
    /// frame is a log or else the terminal.
    fn interrupt_a_waiting_frame(log: bool) {
        let whole = cancel("");
        let whole = whole.as_slice();
        let part = &whole[..whole.len() - 1];
        let invalid = wire::frame(b"{}");
        let invalid = invalid.as_slice();
        let nothing: &[u8] = &[];
        thread::scope(|scope| {
            // What the host sends, whether the deadline passes before that and
            // stdin ends after it, whether a log may still go, and the outcome.
            for (control, expires, ends, logs, outcome) in [
                (whole, false, false, true, "cancelled"),
                (whole, true, false, true, "cancelled"),
                (nothing, true, false, false, "deadline-exceeded"),
                (invalid, false, false, false, "protocol-failed"),
                (invalid, true, false, false, "protocol-failed"),
                (part, false, false, true, "protocol-failed"),
                (part, true, false, false, "protocol-failed"),
                (part, false, true, false, "protocol-failed"),
                (nothing, false, true, true, "completed"),
            ] {
                scope.spawn(move || {
                    let (input, mut host) = wire::pipe();
                    let deadline = expires.then(|| unix_ms() + 1000);
                    let blocked = Blocked::new(input, true, deadline, move |ctx| {
                        if log {
                            assert_eq!(ctx.log(LogLevel::Info, "", ()).is_ok(), logs);
                            // A log that was dropped leaves the limits alone.
                            assert_eq!(ctx.log_count.get(), u64::from(logs));
                            assert_eq!(ctx.transcript_bytes.get() > 0, logs);
                        }
                        finish(ctx);
                    });
                    if let Some(deadline) = deadline {
                        sleep_past(deadline);
                    }
                    assert_eq!(blocked.sent(), 0);
                    host.write_all(control).unwrap();
                    let _open = (!ends).then_some(host);
                    blocked.wait();
                    assert_eq!(blocked.sent(), 0);
                    let first = if log && logs { "1 log, 2" } else { "1" };
                    assert_eq!(order(&blocked.drain()), format!("{first} {outcome}"));
                });
            }
        });
    }

    #[test]
    fn a_waiting_terminal_is_chosen_once_there_is_room() {
        interrupt_a_waiting_frame(false);
    }

    #[test]
    fn a_waiting_log_is_checked_once_there_is_room() {
        interrupt_a_waiting_frame(true);
    }

    #[test]
    fn a_passed_deadline_outranks_the_activitys_own_fault() {
        let long = "x".repeat(json::MAX_BYTES - 2);
        for (expired, outcome) in [(false, "protocol-failed"), (true, "deadline-exceeded")] {
            // What an undeclared activity or a panic gives, and a result that
            // leaves no room for the rest of its frame.
            let oversized = Outcome::completed(&long).unwrap();
            for fault in [Outcome::ProtocolFailed, oversized] {
                let (mut stdout, output) = wire::pipe();
                let deadline = expired.then(|| unix_ms() + 1000);
                let id = invocation(deadline);
                let controls = wire::Controls::silent();
                let ctx = Context::new(id, Map::new(), controls, output, false, true);
                assert!(ctx.log(LogLevel::Info, &long, ()).is_err());
                assert_eq!(ctx.interruption(), None);
                if let Some(deadline) = deadline {
                    sleep_past(deadline);
                }
                ctx.finish(fault).unwrap();
                let mut bytes = Vec::new();
                stdout.read_to_end(&mut bytes).unwrap();
                assert_eq!(order(&split_frames(&bytes)), format!("1 {outcome}"));
            }
        }
    }

    #[test]
    fn a_started_frame_outlives_a_cancellation() {
        let long = "x".repeat(json::MAX_BYTES / 2);
        for (log, member, expected) in [
            (true, "message", "1 log, 2 cancelled"),
            (false, "result", "1 completed"),
        ] {
            let text = long.clone();
            let (input, mut host) = wire::pipe();
            let blocked = Blocked::new(input, false, None, move |ctx| {
                if log {
                    ctx.log(LogLevel::Info, &text, ()).unwrap();
                    finish(ctx);
                } else {
                    ctx.finish(Outcome::completed(&text).unwrap()).unwrap();
                }
            });
            assert!(blocked.sent() > 0);
            host.write_all(&cancel("")).unwrap();
            let frames = blocked.drain();
            assert_eq!(order(&frames), expected);
            assert!(json::decode(&frames[0]).unwrap()[member] == long);
        }
    }

    #[test]
    fn an_oversized_control_cannot_block_a_waiting_frame() {
        let long = "x".repeat(json::MAX_BYTES / 2);
        let largest = cancel(&"x".repeat(4 + json::MAX_BYTES - cancel("").len()));
        // The log waits before its first byte, or after it has started.
        for (full, excess, expected) in [
            (true, 0, "1 log, 2 cancelled"),
            (true, json::MAX_BYTES, "1 protocol-failed"),
            (false, 0, "1 log, 2 cancelled"),
            (false, json::MAX_BYTES, "1 log, 2 protocol-failed"),
        ] {
            let text = long.clone();
            let (input, host) = wire::pipe();
            let blocked = Blocked::new(input, full, None, move |ctx| {
                let _ = ctx.log(LogLevel::Info, &text, ());
                finish(ctx);
            });
            let host = blocked.receive(host, largest.clone());
            let _open = blocked.receive(host, vec![0; excess]);
            assert_eq!(blocked.sent() == 0, full);
            assert_eq!(order(&blocked.drain()), expected);
        }
    }

    #[test]
    fn a_failed_read_is_not_a_failed_write() {
        for input in wire::unreadable() {
            let blocked = Blocked::new(input, true, None, finish);
            assert_eq!(blocked.sent(), 0);
            assert_eq!(order(&blocked.drain()), "1 protocol-failed");
        }
    }

    #[test]
    fn a_cancellation_refuses_no_portable_log() {
        let cancel = cancel("");
        // It lands at another point between two logs, or within one, each time.
        for _ in 0..500 {
            let (input, mut host) = wire::pipe();
            let (stdout, output) = wire::pipe();
            let handler = thread::spawn(move || {
                let id = invocation(None);
                let controls = wire::Controls::portable(input);
                let ctx = Context::new(id, Map::new(), controls, output, false, true);
                for _ in 0..100 {
                    ctx.log(LogLevel::Info, "", ()).unwrap();
                }
            });
            while ioctl_fionread(&stdout).unwrap() == 0 && !handler.is_finished() {
                thread::yield_now();
            }
            // The handler may have finished by now.
            let _ = host.write_all(&cancel);
            handler.join().unwrap();
        }
    }

    #[test]
    fn result_fits_agrees_with_the_frame_that_is_sent() {
        let unit = "x\"\\\n\u{1}\u{7f}\u{2028}é😀";
        let encoded = serde_json::to_string(unit).unwrap().len() - 2;
        let empty = attempt(|_| Outcome::completed("").unwrap());
        let room = json::MAX_BYTES - empty[0].len();
        let largest = unit.repeat(room / encoded) + &"x".repeat(room % encoded);
        for (result, fits) in [(largest.clone(), true), (largest + "x", false)] {
            let frames = attempt(|ctx| {
                assert_eq!(ctx.result_fits(&result), fits);
                assert_eq!(ctx.result_fits(result.as_str()), fits, "asking changed it");
                Outcome::completed(&result).unwrap()
            });
            assert_eq!(frames.len(), 1, "asking sent a frame");
            let terminal = json::decode(&frames[0]).unwrap();
            assert_eq!(terminal["sequence"], 1);
            if fits {
                assert_eq!(frames[0].len(), json::MAX_BYTES);
                assert_eq!(terminal["result"], result);
            } else {
                assert_eq!(terminal["type"], "protocol-failed");
            }
        }
    }

    #[test]
    fn result_fits_refuses_what_is_not_exact_json() {
        #[derive(Serialize)]
        struct Flattened {
            id: u8,
            #[serde(flatten)]
            rest: BTreeMap<&'static str, u8>,
        }
        let nested = |depth| (0..depth).fold(json!(true), |value, _| json!([value]));
        let rest = BTreeMap::from([("id", 2)]);
        let frames = attempt(|ctx| {
            assert!(!ctx.result_fits(&[Some(f32::NAN)]));
            assert!(!ctx.result_fits(&-0.0));
            assert!(!ctx.result_fits(&(1_u64 << 53)));
            assert!(!ctx.result_fits(&Flattened { id: 1, rest }));
            assert!(!ctx.result_fits(&nested(128)));
            // Short enough as serde_json writes it, but not as JavaScript does.
            assert!(!ctx.result_fits(&vec![1e-6; 200_000]));
            assert!(ctx.result_fits(&nested(127)));
            assert!(ctx.result_fits(&()));
            Outcome::completed(()).unwrap()
        });
        assert_eq!(frames.len(), 1);
        assert_eq!(json::decode(&frames[0]).unwrap()["type"], "completed");
    }

    #[test]
    fn only_a_portable_attempt_stops_at_64_levels() {
        let nested = |depth: usize| (1..depth).fold(json!({}), |value, _| json!({"a": value}));
        let kind = |frame: &Vec<u8>| json::decode(frame).unwrap()["type"].clone();
        for (portable, depth, fits) in [(true, 64, true), (true, 65, false), (false, 65, true)] {
            let mut frames = attempt_as(portable, |ctx| {
                let value = nested(depth);
                assert_eq!(ctx.result_fits(&value), fits);
                assert_eq!(ctx.log(LogLevel::Info, "", &value).is_ok(), fits);
                Outcome::completed(value).unwrap()
            });
            frames.extend(attempt_as(portable, |_| {
                let mut error = ActivityError::new("nested", "Too deep.");
                error.details = serde_json::from_value(nested(depth)).unwrap();
                Outcome::Failed(error)
            }));
            let sent: Vec<_> = frames.iter().map(kind).collect();
            if fits {
                assert_eq!(sent, ["log", "completed", "failed"]);
            } else {
                assert_eq!(sent, ["protocol-failed", "protocol-failed"]);
            }
        }
    }

    #[test]
    fn an_error_is_small_enough_to_return() {
        // A map takes 24 bytes, or 72 once any dependency enables serde_json's
        // `preserve_order`. Clippy's `result_large_err` starts at 128 in all.
        let size = size_of::<ActivityError>();
        assert_eq!(size, 3 * size_of::<String>() + size_of::<usize>());
        assert!(size < 128, "{size}");
    }

    #[test]
    fn boxed_details_are_still_a_map_on_the_wire() {
        let mut error = ActivityError::new("quota-exceeded", "Too many.");
        let expected = |details| {
            json!({
                "code": "quota-exceeded",
                "name": "ActivityError",
                "message": "Too many.",
                "details": details,
            })
        };
        assert_eq!(json::to_value(&error), Some(expected(json!({}))));
        error.details.insert("limit".into(), 3.into());
        assert_eq!(error.details["limit"], 3);
        assert_eq!(json::to_value(&error), Some(expected(json!({"limit": 3}))));

        let map: Map<String, Value> = *error.clone().details;
        let mut copy = ActivityError::new("quota-exceeded", "Too many.");
        copy.details = map.into();
        assert_eq!(copy, error);
    }
}
