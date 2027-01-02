//! Activity Protocol v1 as seen by one attempt. The host's definition is
//! `src/contracts/activity-protocol.js`.
use std::collections::HashMap;
use std::io;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::process::ExitCode;

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::wire::{self, Controls};
use crate::{ActivityError, Context, Invocation, Registered, json, report};

const PROTOCOL: &str = "wharfie.activity";
type Object = Map<String, Value>;

/// The portable contract's nesting limit for one authored value.
pub(crate) const MAX_PORTABLE_DEPTH: usize = 64;
/// A portable process that never received a valid start has no attempt to
/// answer for, so it says nothing and exits with this status.
const INVALID_START: u8 = 64;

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
    digest_id(id, "wrv1_")
}

fn digest_id(id: &str, prefix: &str) -> bool {
    let Some(digest) = id.strip_prefix(prefix) else {
        return false;
    };
    // Exactly 32 bytes in unpadded base64url: final two pad bits must be zero.
    digest.len() == 43
        && digest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        && b"AEIMQUYcgkosw048".contains(&digest.as_bytes()[42])
}

pub(crate) fn opaque(id: &str) -> bool {
    (1..=512).contains(&id.len())
}

fn take(object: &mut Object, key: &str, validate: fn(&str) -> bool) -> Option<String> {
    match object.remove(key)? {
        Value::String(s) if validate(&s) => Some(s),
        _ => None,
    }
}

fn envelope(bytes: &[u8], kind: &str, portable: bool) -> Option<Object> {
    let decode = if portable {
        json::decode_exact
    } else {
        json::decode
    };
    let Value::Object(mut fields) = decode(bytes)? else {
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

fn start(bytes: &[u8], portable: bool) -> Option<(Invocation, Object, Value)> {
    let mut fields = envelope(bytes, "start", portable)?;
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
    let valid = !portable
        || digest_id(&invocation.run_id, "wfr_")
            && digest_id(&invocation.invocation_id, "wfi_")
            && digest_id(&invocation.attempt_id, "wla_")
            && metadata.is_empty()
            && json::within_depth(&input, MAX_PORTABLE_DEPTH);
    (valid && fields.is_empty() && caller.is_empty()).then_some((invocation, metadata, input))
}

pub(crate) fn cancel(bytes: &[u8], attempt: &str, portable: bool) -> bool {
    let Some(fields) = envelope(bytes, "cancel", portable) else {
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
        && reason.get("details").is_some_and(|details| {
            details.is_object() && (!portable || json::within_depth(details, MAX_PORTABLE_DEPTH))
        })
}

fn parse_error(value: Value) -> Option<ActivityError> {
    let Value::Object(mut fields) = value else {
        return None;
    };
    let code = take(&mut fields, "code", logical_id)?;
    let name = take(&mut fields, "name", opaque)?;
    let Value::String(message) = fields.remove("message")? else {
        return None;
    };
    let Value::Object(details) = fields.remove("details")? else {
        return None;
    };
    fields.is_empty().then_some(ActivityError {
        code,
        name,
        message,
        details: details.into(),
    })
}

fn valid_replay_properties(value: &Value, required: &[&str]) -> bool {
    const ORDER: [&str; 4] = ["pure", "idempotent", "transactional", "unsafe"];
    let Some(items) = value.as_array().filter(|items| !items.is_empty()) else {
        return false;
    };
    let mut previous: Option<usize> = None;
    let mut has_unsafe = false;
    for item in items {
        let Some(name) = item.as_str() else {
            return false;
        };
        let Some(order) = ORDER.iter().position(|candidate| *candidate == name) else {
            return false;
        };
        if previous.is_some_and(|prev| order <= prev) {
            return false;
        }
        if name == "unsafe" {
            has_unsafe = true;
        }
        previous = Some(order);
    }
    if has_unsafe && items.len() != 1 {
        return false;
    }
    required
        .iter()
        .all(|needed| items.iter().any(|item| item.as_str() == Some(*needed)))
}

/// Validate one `effect-result` frame answering an `application-state`
/// `put-if-absent` request.
pub(crate) fn put_if_absent_result(
    bytes: &[u8],
    attempt: &str,
    effect_id: &str,
) -> Option<Result<bool, ActivityError>> {
    let mut fields = envelope(bytes, "effect-result", false)?;
    if fields.remove("attemptId")? != attempt || fields.remove("effectId")? != effect_id {
        return None;
    }
    if !fields.remove("evidence")?.is_object() {
        return None;
    }
    let substantiated = fields.remove("substantiatedReplayProperties")?;
    let Value::Bool(ok) = fields.remove("ok")? else {
        return None;
    };
    if ok {
        if !valid_replay_properties(&substantiated, &["idempotent", "transactional"]) {
            return None;
        }
        let Value::Object(mut result) = fields.remove("result")? else {
            return None;
        };
        let Value::Bool(inserted) = result.remove("inserted")? else {
            return None;
        };
        return (result.is_empty() && fields.is_empty()).then_some(Ok(inserted));
    }
    if !valid_replay_properties(&substantiated, &[]) {
        return None;
    }
    let error = parse_error(fields.remove("error")?)?;
    fields.is_empty().then_some(Err(error))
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
    /// Return None for a result that isn't exact JSON of at most 1 MiB. The
    /// frame around it can still make it too large.
    pub(crate) fn completed(result: impl Serialize) -> Option<Self> {
        json::to_value(result).map(Self::Completed)
    }

    /// Whether what the author supplied stays within `max_depth` levels.
    pub(crate) fn within_depth(&self, max_depth: usize) -> bool {
        match self {
            Self::Completed(result) => json::within_depth(result, max_depth),
            Self::Failed(error) => error
                .details
                .values()
                .all(|detail| json::within_depth(detail, max_depth - 1)),
            _ => true,
        }
    }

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
pub(crate) fn run(
    mut activities: HashMap<String, Registered>,
    host_supports_effects: bool,
    portable: bool,
) -> io::Result<ExitCode> {
    let output = wire::take_stdout()?;
    let started = Controls::start(portable).and_then(|(controls, bytes)| {
        let started = start(&bytes, portable).ok_or(io::ErrorKind::InvalidData)?;
        Ok((controls, started))
    });
    let (controls, (invocation, metadata, input)) = match started {
        Err(error) if portable => {
            report(error);
            return Ok(ExitCode::from(INVALID_START));
        }
        started => started?,
    };
    let activity = activities.remove(&invocation.activity_id);
    let effects_available = host_supports_effects
        && invocation.invocation_id == "manual"
        && activity.as_ref().is_some_and(|entry| entry.effects);
    let ctx = Context::new(
        invocation,
        metadata,
        controls,
        output,
        effects_available,
        portable,
    );
    let outcome = match activity {
        // An attempt that is already over must not begin any work.
        _ if ctx.interruption().is_some() => Outcome::ProtocolFailed,
        None => {
            report("this program does not register the requested activity");
            Outcome::ProtocolFailed
        }
        Some(entry) => catch_unwind(AssertUnwindSafe(|| (entry.handler)(input, &ctx)))
            .unwrap_or(Outcome::ProtocolFailed),
    };
    ctx.finish(outcome).map(|()| ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accepts(frame: &Value, portable: bool) -> bool {
        start(frame.to_string().as_bytes(), portable).is_some()
    }

    #[test]
    fn only_a_portable_start_needs_the_exact_ids_and_limits() {
        let digest = "A".repeat(43);
        let valid = json!({
            "protocol": PROTOCOL,
            "protocolVersion": 1,
            "type": "start",
            "revisionId": format!("wrv1_{digest}"),
            "activityId": "go",
            "runId": format!("wfr_{digest}"),
            "invocationId": format!("wfi_{digest}"),
            "attemptId": format!("wla_{digest}"),
            "fencingToken": "fence",
            "input": null,
            "caller": {"metadata": {}},
        });
        assert!(accepts(&valid, true));
        let nested = (0..65).fold(json!(0), |value, _| json!([value]));
        for (field, value) in [
            ("runId", json!("run-1")),
            ("invocationId", json!("manual")),
            ("attemptId", json!("attempt-1")),
            // The last character has bits that no digest sets.
            ("runId", json!(format!("wfr_{}B", "A".repeat(42)))),
            ("caller", json!({"metadata": {"key": 1}})),
            ("input", nested),
        ] {
            let mut frame = valid.clone();
            frame[field] = value;
            assert!(!accepts(&frame, true), "{field}");
            assert!(accepts(&frame, false), "{field}");
        }
    }

    #[test]
    fn only_a_portable_cancel_limits_its_details() {
        let nested = |depth: usize| (1..depth).fold(json!({}), |value, _| json!({"a": value}));
        for (portable, depth, valid) in [(true, 64, true), (true, 65, false), (false, 65, true)] {
            let details = nested(depth);
            let frame = json!({
                "protocol": PROTOCOL,
                "protocolVersion": 1,
                "type": "cancel",
                "attemptId": "attempt",
                "reason": {"code": "stop", "name": "Stop", "message": "", "details": details},
            });
            let text = frame.to_string();
            assert_eq!(cancel(text.as_bytes(), "attempt", portable), valid);
        }
    }
}
