//! The live launch, durable replay and verification-only peer all use this
//! verifier. Bind to the retained start, never to a claimed attempt ID alone.
use super::codec::{canonical, digest, identifier, keys, parse, read, sha};
use crate::{
    ledger::{Event, check_depth},
    transcript,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use wharfie_app::host::MAX_BYTES;

pub const MAX_FILE: usize = 10 * MAX_BYTES + 258 * 4;

pub fn start_digest(start: &Value) -> Result<String> {
    let mut public = start.clone();
    let fields = public.as_object_mut().context("missing start")?;
    let token = fields.remove("fencingToken").context("missing fence")?;
    fields.insert(
        "fenceDigest".into(),
        json!(sha(token.as_str().context("invalid fence")?.as_bytes())),
    );
    Ok(digest(&public))
}

fn check_start(start: &Value) -> Result<()> {
    keys(
        start,
        &[
            "protocol",
            "protocolVersion",
            "type",
            "revisionId",
            "runId",
            "invocationId",
            "activityId",
            "attemptId",
            "fencingToken",
            "caller",
            "input",
        ],
    )?;
    ensure!(
        start["caller"] == json!({"metadata":{}})
            && start["activityId"].as_str().is_some_and(identifier)
            && start["fencingToken"]
                .as_str()
                .is_some_and(|s| (1..=512).contains(&s.len())),
        "invalid start"
    );
    for (key, prefix) in [
        ("revisionId", "wrv1_"),
        ("runId", "wfr_"),
        ("invocationId", "wfi_"),
        ("attemptId", "wla_"),
    ] {
        let suffix = start[key]
            .as_str()
            .and_then(|s| s.strip_prefix(prefix))
            .context("invalid ID")?;
        ensure!(
            suffix.len() == 43
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "invalid ID"
        );
    }
    check_depth(&start["input"])
}

pub fn decode(mut bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= MAX_FILE, "oversized evidence");
    let start = parse(&read(&mut bytes, MAX_BYTES)?)?;
    check_start(&start)?;
    let mut frames = vec![start.clone()];
    let (mut raw, mut logs) = (0, 0);
    while !bytes.is_empty() {
        ensure!(frames.len() <= 257, "too many frames");
        let body = read(&mut bytes, MAX_BYTES)?;
        raw += body.len();
        ensure!(raw <= 9 * MAX_BYTES, "oversized response");
        let frame = parse(&body)?;
        if frame["type"] == "log" {
            logs += canonical(&frame).len();
            ensure!(logs <= 8 * MAX_BYTES, "oversized logs");
        } else {
            ensure!(
                matches!(
                    frame["type"].as_str(),
                    Some("completed" | "failed" | "protocol-failed")
                ) && bytes.is_empty(),
                "invalid terminal"
            );
            if frame["type"] != "completed" {
                ensure!(
                    frame["error"]["code"].as_str().is_some_and(identifier),
                    "invalid code"
                );
            }
        }
        frames.push(frame);
    }
    transcript::verify_evidence(&start, &frames[1..])?;
    let terminal = frames.last().context("missing terminal")?;
    Ok(json!({"frames":frames,"terminal":terminal,"status":terminal["type"],"start":start}))
}

pub struct Verified {
    pub event: Event,
    pub settlement: Value,
    pub terminal: Value,
}

pub fn verify(start: &Value, bytes: &[u8], exit: &Value) -> Result<Option<Verified>> {
    ensure!(
        exit == &json!({"leaderExitCode":0,"stdoutEnded":true,"reporterStopped":true,"groupExited":true}),
        "unconfirmed exit"
    );
    let evidence = decode(bytes)?;
    if !transcript::matches_start(start, &evidence) {
        return Ok(None);
    }
    let event = transcript::recovered(start, &evidence, &[])?;
    let terminal = &evidence["terminal"];
    let frames = evidence["frames"].as_array().context("missing frames")?;
    let mut settlement = exit.clone();
    settlement["startDigest"] = json!(start_digest(start)?);
    settlement["framesDigest"] = json!(digest(&json!(&frames[1..])));
    settlement["terminalDigest"] = json!(digest(terminal));
    Ok(Some(Verified {
        event,
        settlement,
        terminal: terminal.clone(),
    }))
}
