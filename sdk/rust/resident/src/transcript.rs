//! Activity Protocol v1 as the ledger retains it: the ordered frames of one
//! physical attempt, from its start to its only terminal.
use crate::ledger::{ActivityLog, Delivery, Event, check_depth, is_dispatchable_effect};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use wharfie_app::host::{MAX_BYTES, MAX_NONTERMINAL_BYTES, logical_id};

pub const MAX_FRAME: u64 = MAX_BYTES as u64;
/// Including the start, which isn't part of the array checked below.
pub(crate) const MAX_FRAMES: usize = 512;
/// Nonterminal payloads, one terminal and the array brackets and commas.
pub const MAX_TRANSCRIPT: u64 = MAX_NONTERMINAL_BYTES as u64 + MAX_FRAME + MAX_FRAMES as u64;

#[derive(Clone, Copy)]
pub(crate) enum Budget {
    Embedded,
    #[cfg(all(feature = "portable", target_os = "linux"))]
    Framed {
        raw_bytes: usize,
        canonical_logs: usize,
    },
}

impl Budget {
    // The released resident counts the protocol's own wrapper, leaving 63
    // levels for details. Keep that: after a rollback an earlier build has
    // to verify the same retained evidence again to load its run. The
    // portable contract instead bounds each authored value by itself.
    fn check_error(self, error: &Value) -> Result<()> {
        match self {
            Self::Embedded => check_depth(error),
            #[cfg(all(feature = "portable", target_os = "linux"))]
            Self::Framed { .. } => match error.as_object() {
                Some(members) => members.values().try_for_each(check_depth),
                None => check_depth(error),
            },
        }
    }
}

fn check_size(frames: &[Value], budget: Budget) -> Result<()> {
    ensure!(!frames.is_empty(), "missing activity terminal");
    match budget {
        // Keep the original aggregate check for retained evidence. Older SDKs
        // could use part of an undersized terminal's space for the last reply.
        Budget::Embedded => ensure!(
            frames.len() < MAX_FRAMES && serde_json::to_vec(frames)?.len() as u64 <= MAX_TRANSCRIPT,
            "oversized transcript"
        ),
        // Wire lengths and canonical log lengths are independent. Re-encoding
        // normalized decimals as a JSON array does not measure either one.
        #[cfg(all(feature = "portable", target_os = "linux"))]
        Budget::Framed {
            raw_bytes,
            canonical_logs,
        } => ensure!(
            frames.len() <= 257 && raw_bytes <= 9 * MAX_BYTES && canonical_logs <= 8 * MAX_BYTES,
            "oversized traffic"
        ),
    }
    Ok(())
}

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

fn component(raw: Value, attempt_id: &str, sequence: usize, budget: Budget) -> Result<Payload> {
    // These values can be authored by the handler, independent of the
    // admitted input. Check them before accepting a log prefix or terminal.
    for key in ["fields", "result"] {
        if let Some(value) = raw.get(key) {
            check_depth(value)?;
        }
    }
    if let Some(error) = raw.get("error") {
        budget.check_error(error)?;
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
            component(raw.clone(), attempt_id, sequence, Budget::Embedded)?,
            Payload::Log(_)
        ),
        "expected a log before the effect request"
    );
    Ok(())
}

#[cfg(all(feature = "portable", target_os = "linux"))]
pub(crate) fn verify_component(raw: &Value, attempt_id: &str, sequence: usize) -> Result<()> {
    // The live parser keeps its own running totals.
    let budget = Budget::Framed {
        raw_bytes: 0,
        canonical_logs: 0,
    };
    component(raw.clone(), attempt_id, sequence, budget).map(drop)
}

fn check_effect_input_depth(input: &Value) -> Result<()> {
    // A `put-if-absent` input wraps the user's `value` in `{"key", "value"}`.
    // Check `value` directly so depth-64 managed writes remain reconcilable.
    if let Some(value) = input
        .as_object()
        .filter(|fields| fields.len() == 2 && fields.get("key").is_some_and(Value::is_string))
        .and_then(|fields| fields.get("value"))
    {
        check_depth(value)
    } else {
        check_depth(input)
    }
}

pub fn verify_evidence(start: &Value, frames: &[Value]) -> Result<()> {
    verify_records(start, frames, Budget::Embedded)
}

pub(crate) fn verify_records(start: &Value, frames: &[Value], budget: Budget) -> Result<()> {
    ensure!(
        start["protocol"] == "wharfie.activity"
            && start["protocolVersion"] == 1
            && start["type"] == "start",
        "invalid start frame"
    );
    let attempt_id = start["attemptId"]
        .as_str()
        .filter(|id| (1..=512).contains(&id.len()))
        .context("missing attempt ID")?;
    let manual = start["invocationId"] == "manual";
    let count = frames.len();
    check_size(frames, budget)?;
    let rejection = frames
        .last()
        .filter(|terminal| {
            manual
                && terminal["type"] == "protocol-failed"
                && terminal["error"]["code"] == "effect-handler-failed"
        })
        .and_then(|terminal| terminal["error"]["details"]["effectId"].as_str())
        .map(str::to_owned);
    let cancelled_terminal = manual
        && frames
            .last()
            .is_some_and(|terminal| terminal["type"] == "cancelled");
    let mut next_sequence = 1usize;
    let mut pending: Option<String> = None;
    let mut pending_cancelled = false;
    let mut completed_effects = 0usize;
    let mut seen_effects = BTreeSet::new();
    for (index, raw) in frames.iter().enumerate() {
        if raw["type"] == "effect-result" {
            let Some(expected) = pending.take() else {
                bail!("unexpected effect result");
            };
            ensure!(
                manual
                    && raw.as_object().is_some_and(|fields| fields.len() == 9)
                    && raw["protocol"] == "wharfie.activity"
                    && raw["protocolVersion"] == 1
                    && raw["attemptId"] == attempt_id
                    && raw["effectId"] == expected
                    && raw["ok"] == true
                    && raw["result"]
                        .as_object()
                        .is_some_and(|result| result.len() == 1 && result["inserted"].is_boolean())
                    && raw["substantiatedReplayProperties"]
                        == json!(["idempotent", "transactional"])
                    && raw["evidence"].is_object(),
                "invalid effect result"
            );
            check_depth(raw)?;
            completed_effects += 1;
            continue;
        }
        let is_last = index + 1 == count;
        if raw["type"] == "effect-request" {
            ensure!(manual && pending.is_none(), "unexpected effect request");
            let effect_id = raw["effectId"]
                .as_str()
                .filter(|id| (1..=512).contains(&id.len()))
                .context("invalid effect ID")?;
            ensure!(
                raw["protocol"] == "wharfie.activity"
                    && raw["protocolVersion"] == 1
                    && raw["attemptId"] == attempt_id
                    && raw["sequence"] == next_sequence,
                "invalid effect request"
            );
            check_effect_input_depth(&raw["input"])?;
            if index + 2 == count && rejection.as_deref() == Some(effect_id) {
                ensure!(
                    !is_dispatchable_effect(raw, completed_effects, &seen_effects),
                    "missing managed effect result"
                );
            } else {
                ensure!(
                    is_dispatchable_effect(raw, completed_effects, &seen_effects),
                    "unsupported managed effect"
                );
                seen_effects.insert(effect_id.to_owned());
                if index + 2 == count && cancelled_terminal {
                    pending_cancelled = true;
                }
            }
            pending = Some(effect_id.to_owned());
            next_sequence += 1;
            continue;
        }
        let payload = component(raw.clone(), attempt_id, next_sequence, budget)?;
        next_sequence += 1;
        match payload {
            Payload::Log(_) if pending.is_none() => {}
            Payload::Completed { .. } if is_last && pending.is_none() => {
                return Ok(());
            }
            Payload::Cancelled { .. } if is_last && (pending.is_none() || pending_cancelled) => {
                return Ok(());
            }
            Payload::DeadlineExceeded { .. } if is_last && pending.is_none() => {
                ensure!(
                    start["deadlineUnixMs"].is_u64(),
                    "this attempt had no deadline"
                );
                return Ok(());
            }
            Payload::Failed { .. }
                if is_last
                    && (pending.is_none() || (pending.is_some() && pending == rejection)) =>
            {
                return Ok(());
            }
            _ => bail!("frames after terminal"),
        }
    }
    bail!("missing activity terminal")
}

pub(crate) fn matches_start(start: &Value, evidence: &Value) -> bool {
    evidence["frames"].get(0) == Some(start) && &evidence["start"] == start
}

pub fn recovered(
    start: &Value,
    evidence: &Value,
    exchanges: &[(Delivery, Value)],
) -> Result<Event> {
    recover(start, evidence, exchanges, Budget::Embedded)
}

pub(crate) fn recover(
    start: &Value,
    evidence: &Value,
    exchanges: &[(Delivery, Value)],
    budget: Budget,
) -> Result<Event> {
    let frames = evidence["frames"]
        .as_array()
        .context("missing transcript")?;
    ensure!(
        matches_start(start, evidence),
        "evidence does not match original start"
    );
    ensure!(
        frames.last() == Some(&evidence["terminal"])
            && evidence["status"] == evidence["terminal"]["type"],
        "mismatched terminal"
    );
    settle(start, frames[1..].to_vec(), exchanges, budget)
}

pub fn outcome(
    start: &Value,
    frames: Vec<Value>,
    exchanges: &[(Delivery, Value)],
) -> Result<Event> {
    settle(start, frames, exchanges, Budget::Embedded)
}

fn settle(
    start: &Value,
    frames: Vec<Value>,
    exchanges: &[(Delivery, Value)],
    budget: Budget,
) -> Result<Event> {
    let attempt_id = start["attemptId"].as_str().context("missing attempt ID")?;
    let count = frames.len();
    check_size(&frames, budget)?;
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
    let cancelled_terminal = start["invocationId"] == "manual"
        && frames
            .last()
            .is_some_and(|terminal| terminal["type"] == "cancelled");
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
                        && raw["sequence"] == sequence,
                    "unexpected effect request"
                );
                let seen_effects: BTreeSet<String> = exchanges[..requested]
                    .iter()
                    .map(|(delivery, _)| delivery.request.effect_id.clone())
                    .collect();
                if cancelled_terminal {
                    ensure!(
                        is_dispatchable_effect(&raw, requested, &seen_effects),
                        "unsupported managed effect"
                    );
                    check_effect_input_depth(&raw["input"])?;
                    continue;
                }
                ensure!(
                    rejection.as_deref().is_some_and(|id| raw["effectId"] == id),
                    "unexpected effect request"
                );
                ensure!(
                    !is_dispatchable_effect(&raw, requested, &seen_effects),
                    "missing managed effect result"
                );
                check_effect_input_depth(&raw["input"])?;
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
        match component(raw, attempt_id, sequence, budget)? {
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

    // An object nested to exactly this many levels, itself included.
    fn nested(levels: usize) -> Value {
        (1..levels).fold(json!({}), |inner, _| json!({"next": inner}))
    }

    fn depth_probe(kind: &str, levels: usize) -> Value {
        let mut frame = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "attemptId": "a",
            "sequence": 1, "type": kind,
        });
        match kind {
            "log" => {
                frame["level"] = json!("info");
                frame["message"] = json!("");
                frame["fields"] = nested(levels);
            }
            "completed" => {
                frame["result"] = nested(levels);
            }
            _ => {
                frame["error"] = json!({"code": "probe", "name": "Probe", "message": "failed"});
                frame["error"]["details"] = nested(levels);
            }
        }
        frame
    }

    const ERRORS: [&str; 4] = [
        "failed",
        "protocol-failed",
        "cancelled",
        "deadline-exceeded",
    ];

    #[test]
    fn the_released_resident_still_counts_the_error_wrapper() -> Result<()> {
        let start = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "start",
            "attemptId": "a", "invocationId": "wfi_step", "deadlineUnixMs": 1,
        });
        // Live settlement, a loose transcript and retained evidence agree.
        let accepted = |frame: Value| {
            let evidence = json!({"start": start, "frames": [start, frame], "terminal": frame,
                "status": frame["type"]});
            let results = [
                outcome(&start, vec![frame.clone()], &[]).is_ok(),
                verify_evidence(&start, &[frame]).is_ok(),
                recovered(&start, &evidence, &[]).is_ok(),
            ];
            assert!(results.iter().all(|ok| *ok == results[0]));
            results[0]
        };
        for kind in ERRORS {
            assert!(accepted(depth_probe(kind, 63)), "{kind}");
            assert!(!accepted(depth_probe(kind, 64)), "{kind}");
        }
        assert!(accepted(depth_probe("completed", 64)));
        assert!(!accepted(depth_probe("completed", 65)));
        verify_log(&depth_probe("log", 64), "a", 1)?;
        assert!(verify_log(&depth_probe("log", 65), "a", 1).is_err());
        Ok(())
    }

    #[cfg(all(feature = "portable", target_os = "linux"))]
    #[test]
    fn portable_error_details_have_the_whole_authored_depth() -> Result<()> {
        for kind in ["log", "completed"].into_iter().chain(ERRORS) {
            verify_component(&depth_probe(kind, 64), "a", 1)?;
            let error = verify_component(&depth_probe(kind, 65), "a", 1).unwrap_err();
            let reason = error.to_string();
            assert_eq!(reason, "payload exceeds 64 levels of nesting", "{kind}");
        }
        // Only the accepted depth of details changes, not the error's shape.
        for (key, value) in [
            ("code", json!(["probe"])),
            ("message", nested(64)),
            ("extra", nested(1)),
            ("details", json!([])),
        ] {
            let mut frame = depth_probe("failed", 64);
            frame["error"][key] = value;
            assert!(verify_component(&frame, "a", 1).is_err(), "{key}");
        }
        Ok(())
    }

    #[test]
    fn verify_evidence_checks_effect_exchanges_and_rejects_eligible_unanswered_puts() -> Result<()>
    {
        let start = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "start",
            "attemptId": "a", "invocationId": "manual"
        });
        let req = |seq: usize, id: &str, key: &str| {
            json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "type": "effect-request",
                "attemptId": "a", "sequence": seq, "effectId": id,
                "capability": "application-state", "operation": "put-if-absent",
                "input": {"key": key, "value": "v"},
                "requestedReplayProperties": ["idempotent", "transactional"]
            })
        };
        let reply = |id: &str| {
            json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "type": "effect-result",
                "attemptId": "a", "effectId": id, "ok": true, "result": {"inserted": true},
                "substantiatedReplayProperties": ["idempotent", "transactional"],
                "evidence": {"kind": "rust-demo-put-if-absent", "version": 1,
                             "destinationEffectId": "wfx_1", "receiptDigest": "0"}
            })
        };
        let done = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "completed",
            "attemptId": "a", "sequence": 2, "result": [true]
        });
        verify_evidence(
            &start,
            &[req(1, "put-0", "k"), reply("put-0"), done.clone()],
        )?;

        // Workflow invocations cannot carry managed effects.
        let mut workflow_start = start.clone();
        workflow_start["invocationId"] = json!("wfi_step");
        assert!(
            verify_evidence(
                &workflow_start,
                &[req(1, "put-0", "k"), reply("put-0"), done.clone()]
            )
            .is_err()
        );

        // Missing effect-result is rejected, even with protocol-failed if eligible.
        let rejected = |id: &str| {
            json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "type": "protocol-failed",
                "attemptId": "a", "sequence": 2,
                "error": {"code": "effect-handler-failed", "name": "Error",
                          "message": "rejected", "details": {"effectId": id}}
            })
        };
        assert!(verify_evidence(&start, &[req(1, "put-0", "k"), done.clone()]).is_err());
        assert!(verify_evidence(&start, &[req(1, "put-0", "k"), rejected("put-0")]).is_err());
        // An ineligible request (empty key) followed by its correlated rejection is allowed.
        verify_evidence(&start, &[req(1, "put-0", ""), rejected("put-0")])?;

        // A valid depth-64 managed write must remain reconcilable; depth 65 is rejected.
        let mut depth64 = json!(true);
        for _ in 0..64 {
            depth64 = json!([depth64]);
        }
        let depth65 = json!([depth64.clone()]);
        let mut req64 = req(1, "put-64", "k");
        req64["input"]["value"] = depth64;
        verify_evidence(&start, &[req64, reply("put-64"), done.clone()])?;
        let mut req65 = req(1, "put-65", "k");
        req65["input"]["value"] = depth65;
        assert!(verify_evidence(&start, &[req65, reply("put-65"), done]).is_err());

        // An eligible effect-request interrupted by cancellation before execution
        // may terminate immediately with `cancelled`, but never with `completed`
        // or intervening logs, and never if the ledger recorded an exchange for it.
        let cancelled = |seq: usize| {
            json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "type": "cancelled",
                "attemptId": "a", "sequence": seq,
                "error": {"code": "cancelled", "name": "ActivityError",
                          "message": "Attempt cancelled.", "details": {}}
            })
        };
        let log = |seq: usize| {
            json!({
                "protocol": "wharfie.activity", "protocolVersion": 1, "type": "log",
                "attemptId": "a", "sequence": seq, "level": "info", "message": "hi", "fields": {}
            })
        };
        verify_evidence(&start, &[log(1), req(2, "put-0", "k"), cancelled(3)])?;
        assert!(verify_evidence(&workflow_start, &[req(1, "put-0", "k"), cancelled(2)]).is_err());
        assert!(verify_evidence(&start, &[req(1, "put-0", "k"), log(2), cancelled(3)]).is_err());
        assert!(verify_evidence(&start, &[req(1, "put-0", ""), cancelled(2)]).is_err());

        // In `outcome`, unstarted effect-request + cancelled succeeds with logs preserved,
        // while omitting a committed exchange's effect-result is rejected.
        let Event::Cancelled { logs } = outcome(
            &start,
            vec![log(1), req(2, "put-0", "k"), cancelled(3)],
            &[],
        )?
        else {
            bail!("expected cancelled");
        };
        assert_eq!(logs.len(), 1);
        let delivery = serde_json::from_value(json!({
            "logs": [log(1)],
            "request": req(2, "put-0", "k"),
            "destinationEffectId": "wfx_1",
            "fencingToken": "fence",
        }))?;
        let committed = vec![(delivery, reply("put-0"))];
        assert!(
            outcome(
                &start,
                vec![log(1), req(2, "put-0", "k"), cancelled(3)],
                &committed,
            )
            .is_err()
        );
        let Event::Cancelled { logs } = outcome(
            &start,
            vec![
                log(1),
                req(2, "put-0", "k"),
                reply("put-0"),
                log(3),
                req(4, "put-1", "k2"),
                cancelled(5),
            ],
            &committed,
        )?
        else {
            bail!("expected cancelled after committed put-0");
        };
        assert_eq!(logs.len(), 2);
        Ok(())
    }
}
