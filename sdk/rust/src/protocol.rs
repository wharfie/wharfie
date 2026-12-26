//! Activity Protocol v1 as seen by one attempt. The host's definition is
//! `src/core/runtime/activity-protocol.js`. This side never requests effects.
use std::collections::HashMap;
use std::io;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde_json::{Map, Value, json};

use crate::wire::{self, Controls};
use crate::{ActivityError, Context, Handler, Invocation, json, report};

const PROTOCOL: &str = "wharfie.activity";
type Object = Map<String, Value>;

/// Whether this can name an application, activity, workflow or step.
pub fn logical_id(id: &str) -> bool {
    (1..=63).contains(&id.len())
        && id.as_bytes()[0].is_ascii_lowercase()
        && !id.ends_with('-')
        && !id.contains("--")
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn revision_id(id: &str) -> bool {
    let Some(digest) = id.strip_prefix("wrv1_") else {
        return false;
    };
    // Exactly 32 bytes in unpadded base64url: final two pad bits must be zero.
    digest.len() == 43
        && digest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        && b"AEIMQUYcgkosw048".contains(&digest.as_bytes()[42])
}

fn opaque(id: &str) -> bool {
    (1..=512).contains(&id.len())
}

fn take(object: &mut Object, key: &str, validate: fn(&str) -> bool) -> Option<String> {
    match object.remove(key)? {
        Value::String(s) if validate(&s) => Some(s),
        _ => None,
    }
}

fn envelope(bytes: &[u8], kind: &str) -> Option<Object> {
    let Value::Object(mut fields) = json::decode(bytes)? else {
        return None;
    };
    if fields.remove("protocol")? != PROTOCOL
        || fields.remove("protocolVersion")? != 1
        || fields.remove("type")? != kind
    {
        return None;
    }
    Some(fields)
}

fn start(bytes: &[u8]) -> Option<(Invocation, Object, Value)> {
    let mut fields = envelope(bytes, "start")?;
    let invocation = Invocation {
        revision_id: take(&mut fields, "revisionId", revision_id)?,
        activity_id: take(&mut fields, "activityId", logical_id)?,
        run_id: take(&mut fields, "runId", opaque)?,
        invocation_id: take(&mut fields, "invocationId", opaque)?,
        attempt_id: take(&mut fields, "attemptId", opaque)?,
        fencing_token: take(&mut fields, "fencingToken", opaque)?,
        deadline_unix_ms: match fields.remove("deadlineUnixMs") {
            None => None,
            Some(ms) => Some(ms.as_u64().filter(|n| *n > 0)?),
        },
    };
    let input = fields.remove("input")?;
    let Value::Object(mut caller) = fields.remove("caller")? else {
        return None;
    };
    let Value::Object(metadata) = caller.remove("metadata")? else {
        return None;
    };
    (fields.is_empty() && caller.is_empty()).then_some((invocation, metadata, input))
}

pub(crate) fn cancel(bytes: &[u8], attempt: &str) -> bool {
    let Some(fields) = envelope(bytes, "cancel") else {
        return false;
    };
    let Some(Value::Object(reason)) = fields.get("reason") else {
        return false;
    };
    fields.len() == 2
        && fields.get("attemptId").is_some_and(|id| id == attempt)
        && reason.len() == 4
        && reason
            .get("code")
            .and_then(Value::as_str)
            .is_some_and(logical_id)
        && reason
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(opaque)
        && reason.get("message").is_some_and(Value::is_string)
        && reason.get("details").is_some_and(Value::is_object)
}

pub(crate) fn component(attempt: &str, sequence: u64, mut body: Value) -> Option<Vec<u8>> {
    body["protocol"] = PROTOCOL.into();
    body["protocolVersion"] = 1.into();
    body["attemptId"] = attempt.into();
    body["sequence"] = sequence.into();
    json::encode(&body)
}

pub(crate) enum Outcome {
    Completed(Value),
    Failed(ActivityError),
    Cancelled,
    DeadlineExceeded,
    ProtocolFailed,
}

impl Outcome {
    pub(crate) fn body(self) -> Option<Value> {
        let (kind, error) = match self {
            Self::Completed(result) => return Some(json!({"type":"completed", "result":result})),
            Self::Failed(error) => ("failed", error),
            Self::Cancelled => (
                "cancelled",
                ActivityError::new("cancelled", "Attempt cancelled."),
            ),
            Self::DeadlineExceeded => (
                "deadline-exceeded",
                ActivityError::new("deadline-exceeded", "Attempt deadline exceeded."),
            ),
            Self::ProtocolFailed => (
                "protocol-failed",
                ActivityError::new("protocol-failed", "Native activity protocol failure."),
            ),
        };
        if !logical_id(&error.code) || !opaque(&error.name) {
            report("an activity error has an invalid code or name");
            return None;
        }
        Some(json!({"type": kind, "error": json::to_value(error)?}))
    }
}

/// Serve one attempt. An error means that no terminal frame was sent.
pub(crate) fn run(mut activities: HashMap<String, Handler>) -> io::Result<()> {
    let output = wire::take_stdout()?;
    let (controls, bytes) = Controls::start()?;
    let (invocation, metadata, input) = start(&bytes).ok_or(io::ErrorKind::InvalidData)?;
    let ctx = Context::new(invocation, metadata, controls, output);
    let outcome = match activities.remove(&ctx.invocation().activity_id) {
        // An attempt that is already over must not begin any work.
        _ if ctx.interruption().is_some() => Outcome::ProtocolFailed,
        None => {
            report("this program does not register the requested activity");
            Outcome::ProtocolFailed
        }
        Some(handler) => catch_unwind(AssertUnwindSafe(|| handler(input, &ctx)))
            .unwrap_or(Outcome::ProtocolFailed),
    };
    ctx.finish(outcome)
}
