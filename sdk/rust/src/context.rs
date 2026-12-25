use std::cell::{Cell, RefCell};
use std::fmt;
use std::fs::File;
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::protocol::{Outcome, component};
use crate::{json, wire};

/// Wharfie keeps this much for one attempt and refuses the next entry (see
/// `docs/architecture/decisions/0022-durable-activity-log-append.md`). Stop
/// first, so that the handler sees an error instead of losing its attempt.
const MAX_LOGS: u64 = 256;
const MAX_LOG_BYTES: usize = 8 * json::MAX_BYTES;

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

/// What a handler may use while it runs. It belongs to the handler's thread.
pub struct Context {
    invocation: Invocation,
    metadata: Map<String, Value>,
    controls: RefCell<wire::Controls>,
    output: File,
    stop: Cell<Option<Interruption>>,
    sequence: Cell<u64>,
    log_bytes: Cell<usize>,
    broken_output: Cell<bool>,
}

impl Context {
    pub(crate) fn new(
        invocation: Invocation,
        metadata: Map<String, Value>,
        controls: wire::Controls,
        output: File,
    ) -> Self {
        Self {
            invocation,
            metadata,
            controls: RefCell::new(controls),
            output,
            stop: Cell::new(None),
            sequence: Cell::new(1),
            log_bytes: Cell::new(0),
            broken_output: Cell::new(false),
        }
    }

    /// The host's identities for this run, invocation and attempt.
    pub fn invocation(&self) -> &Invocation {
        &self.invocation
    }

    /// JSON supplied by the caller, separate from the activity's input.
    pub fn caller_metadata(&self) -> &Map<String, Value> {
        &self.metadata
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
        let total = self.log_bytes.get() + bytes.len();
        if self.sequence.get() > MAX_LOGS || total > MAX_LOG_BYTES {
            return Err(ActivityError::new("log-limit", "Too many activity logs."));
        }
        wire::send(&self.output, &bytes).map_err(|_| {
            self.broken_output.set(true);
            self.stop.set(Some(Interruption::ProtocolFailed));
            ActivityError::new("log-undelivered", "Activity log delivery failed.")
        })?;
        self.log_bytes.set(total);
        self.sequence.set(self.sequence.get() + 1);
        Ok(())
    }

    /// Send the one terminal frame.
    pub(crate) fn finish(self, outcome: Outcome) -> io::Result<()> {
        // A failed write may have delivered part of a frame. Never add to it.
        if self.broken_output.get() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let encode = |outcome: Outcome| self.encode(outcome.body()?);
        let candidate = encode(outcome);
        // Encoding a large result takes time, so look only afterwards.
        let bytes = match self.interruption() {
            Some(Interruption::Cancelled) => encode(Outcome::Cancelled),
            Some(Interruption::DeadlineExceeded) => encode(Outcome::DeadlineExceeded),
            Some(Interruption::ProtocolFailed) => None,
            None if self.controls.borrow().partial() => None,
            None => candidate,
        }
        .or_else(|| encode(Outcome::ProtocolFailed))
        .ok_or(io::ErrorKind::InvalidData)?;
        wire::send(&self.output, &bytes)
    }
}
