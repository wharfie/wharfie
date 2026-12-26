//! Activity Protocol v1 as the ledger retains it: the ordered frames of one
//! physical attempt, from its start to its only terminal.
use crate::ledger::{ActivityLog, Delivery, Event, check_depth};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wharfie_app::host::logical_id;

pub const MAX_FRAME: u64 = 1024 * 1024;
/// The Rust SDK lets an attempt send 8 MiB of logs and one terminal. Here they
/// are items of one array. A host may allow less.
pub const MAX_TRANSCRIPT: u64 = 9 * MAX_FRAME + 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComponentFrame {
    protocol: String,
    protocol_version: u32,
    attempt_id: String,
    sequence: usize,
    #[serde(flatten)]
    payload: Payload,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Payload {
    Log(ActivityLog),
    Completed {
        result: Value,
    },
    #[serde(alias = "protocol-failed")]
    Failed {
        error: ActivityError,
    },
    Cancelled {
        error: ActivityError,
    },
    DeadlineExceeded {
        error: ActivityError,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ActivityError {
    code: String,
    name: String,
    message: String,
    details: serde_json::Map<String, Value>,
}

fn component(raw: Value, attempt_id: &str, sequence: usize) -> Result<Payload> {
    // These values can be authored by the handler, independent of the
    // admitted input. Check them before accepting a log prefix or terminal.
    for key in ["fields", "result", "error"] {
        if let Some(value) = raw.get(key) {
            check_depth(value)?;
        }
    }
    let frame: ComponentFrame = serde_json::from_value(raw)?;
    ensure!(
        frame.protocol == "wharfie.activity"
            && frame.protocol_version == 1
            && frame.sequence == sequence
            && frame.attempt_id == attempt_id,
        "mismatched activity frame"
    );
    if let Payload::Failed { error }
    | Payload::Cancelled { error }
    | Payload::DeadlineExceeded { error } = &frame.payload
    {
        ensure!(
            logical_id(&error.code) && (1..=512).contains(&error.name.len()),
            "invalid activity error"
        );
    }
    Ok(frame.payload)
}

pub fn verify_log(raw: &Value, attempt_id: &str, sequence: usize) -> Result<()> {
    ensure!(
        matches!(
            component(raw.clone(), attempt_id, sequence)?,
            Payload::Log(_)
        ),
        "expected a log before the effect request"
    );
    Ok(())
}

pub fn recovered(
    start: &Value,
    evidence: &Value,
    exchanges: &[(Delivery, Value)],
) -> Result<Event> {
    let frames = evidence["frames"]
        .as_array()
        .context("missing transcript")?;
    ensure!(
        frames.first() == Some(start) && &evidence["start"] == start,
        "evidence does not match original start"
    );
    ensure!(
        frames.last() == Some(&evidence["terminal"])
            && evidence["status"] == evidence["terminal"]["type"],
        "mismatched terminal"
    );
    outcome(start, frames[1..].to_vec(), exchanges)
}

pub fn outcome(
    start: &Value,
    frames: Vec<Value>,
    exchanges: &[(Delivery, Value)],
) -> Result<Event> {
    let attempt_id = start["attemptId"].as_str().context("missing attempt ID")?;
    let count = frames.len();
    ensure!(
        count < 512 && serde_json::to_vec(&frames)?.len() as u64 <= MAX_TRANSCRIPT,
        "oversized transcript"
    );
    // The JS adapter checks the catalog and cap on both live and archived
    // transcripts. A refused request has no host exchange. It may explain
    // only the immediately following, correlated protocol failure.
    let rejection = frames
        .last()
        .filter(|terminal| {
            start["invocationId"] == "manual"
                && terminal["type"] == "protocol-failed"
                && terminal["error"]["code"] == "effect-handler-failed"
        })
        .and_then(|terminal| terminal["error"]["details"]["effectId"].as_str())
        .map(str::to_owned);
    let mut logs = Vec::new();
    let (mut requested, mut answered, mut prefix_logs) = (0, 0, 0);
    for (index, raw) in frames.into_iter().enumerate() {
        if raw["type"] == "effect-result" {
            ensure!(
                answered < requested && raw == exchanges[answered].1,
                "unverified effect result"
            );
            answered += 1;
            continue;
        }
        let sequence = index + 1 - answered;
        if raw["type"] == "effect-request" {
            let Some((delivery, _)) = exchanges.get(requested) else {
                ensure!(
                    index + 2 == count
                        && answered == requested
                        && raw["protocol"] == "wharfie.activity"
                        && raw["protocolVersion"] == 1
                        && raw["attemptId"] == attempt_id
                        && raw["sequence"] == sequence
                        && rejection.as_deref().is_some_and(|id| raw["effectId"] == id),
                    "unexpected effect request"
                );
                check_depth(&raw["input"])?;
                continue;
            };
            ensure!(
                prefix_logs == delivery.logs.len()
                    && raw == serde_json::to_value(&delivery.request)?
                    && raw["sequence"] == sequence
                    && raw["attemptId"] == attempt_id,
                "unverified effect request"
            );
            prefix_logs = 0;
            requested += 1;
            continue;
        }
        if let Some((delivery, _)) = exchanges.get(requested) {
            ensure!(
                delivery.logs.get(prefix_logs) == Some(&raw),
                "changed component frame before effect"
            );
            prefix_logs += 1;
        }
        let terminal = index + 1 == count && answered == exchanges.len();
        match component(raw, attempt_id, sequence)? {
            Payload::Log(log) => logs.push(log),
            Payload::Completed { result } if terminal => {
                return Ok(Event::Completed { result, logs });
            }
            Payload::Failed { error } if terminal => {
                return Ok(Event::Failed {
                    error: serde_json::to_value(error)?,
                    logs,
                });
            }
            // The ledger also requires a request that it recorded itself.
            Payload::Cancelled { .. } if terminal => return Ok(Event::Cancelled { logs }),
            Payload::DeadlineExceeded { error } if terminal => {
                ensure!(
                    start["deadlineUnixMs"].is_u64(),
                    "this attempt had no deadline"
                );
                return Ok(Event::DeadlineExceeded {
                    error: serde_json::to_value(error)?,
                    logs,
                });
            }
            _ => bail!("frames after terminal"),
        }
    }
    bail!("missing activity terminal")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_accept_an_ordered_transcript_for_one_attempt() -> Result<()> {
        let log = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "attemptId": "a",
            "sequence": 1, "type": "log", "level": "info", "message": "hello", "fields": {}
        });
        let done = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "attemptId": "a",
            "sequence": 2, "type": "completed", "result": null
        });
        let parse = |value| {
            outcome(
                &json!({"attemptId":"a"}),
                serde_json::from_value(value)?,
                &[],
            )
        };
        let Event::Completed { result, logs } = parse(json!([log, done]))? else {
            bail!("expected completion")
        };
        assert_eq!(logs.len(), 1);
        assert_eq!(result, Value::Null);
        assert!(parse(json!([log])).is_err());
        assert!(parse(json!([done])).is_err());
        assert!(parse(json!([log, done, done])).is_err());
        let failed = |code: &str, name: &str| {
            let mut frame = done.clone();
            let fields = frame.as_object_mut().unwrap();
            fields.remove("result");
            fields.insert("type".into(), json!("failed"));
            let error = json!({"code": code, "name": name, "message": "", "details": {}});
            fields.insert("error".into(), error);
            parse(json!([log, frame]))
        };
        assert!(matches!(failed("no-quota", "E")?, Event::Failed { .. }));
        let stopped = |kind: &str, start: Value| {
            let error = json!({"code": kind, "name": "E", "message": "", "details": {}});
            let mut frame = json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "attemptId": "a",
                "sequence": 1, "type": kind, "error": error,
            });
            let accepted = outcome(&start, vec![frame.clone()], &[]);
            frame["result"] = Value::Null;
            assert!(outcome(&start, vec![frame], &[]).is_err());
            accepted
        };
        let timed = || json!({"attemptId": "a", "deadlineUnixMs": 1});
        assert!(matches!(
            stopped("cancelled", timed())?,
            Event::Cancelled { .. }
        ));
        assert!(matches!(
            stopped("deadline-exceeded", timed())?,
            Event::DeadlineExceeded { .. }
        ));
        assert!(stopped("deadline-exceeded", json!({"attemptId": "a"})).is_err());
        assert!(failed("No quota", "E").is_err());
        assert!(failed("no-quota", "").is_err());
        for (key, value) in [
            ("attemptId", json!("b")),
            ("protocolVersion", json!(2)),
            ("type", json!("effect-request")),
            ("error", Value::Null),
        ] {
            let mut invalid = done.clone();
            invalid[key] = value;
            assert!(
                parse(json!([log, invalid])).is_err(),
                "accepted invalid {key}"
            );
        }
        Ok(())
    }
}
