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

/// Check the exact same boundaries on arrival and on retained readback.
/// In particular, a complete malformed log is not silence while computing.
#[derive(Default)]
pub(crate) struct Traffic {
    sequence: usize,
    raw: usize,
    logs: usize,
    terminal: bool,
}

impl Traffic {
    /// Check the announced body as soon as its header is complete. Spare
    /// framing bytes in the transcript buffer cannot pay for raw output.
    pub(crate) fn check_length(&self, size: usize) -> Result<()> {
        ensure!(size <= 9 * MAX_BYTES - self.raw, "excess traffic");
        Ok(())
    }

    pub fn accept(&mut self, attempt: &str, body: &[u8]) -> Result<Value> {
        self.check_length(body.len())?;
        self.raw += body.len();
        self.sequence += 1;
        ensure!(!self.terminal && self.sequence <= 257, "excess traffic");
        let frame = parse(body)?;
        transcript::verify_component(&frame, attempt, self.sequence)?;
        if frame["type"] == "log" {
            // A completed frame with a one-byte result is the shortest
            // possible terminal. Count the real attempt and next sequence.
            let shortest = canonical(&json!({"protocol":"wharfie.activity",
                "protocolVersion":1,"attemptId":attempt,"sequence":self.sequence + 1,
                "type":"completed","result":0}));
            ensure!(
                shortest.len() <= 9 * MAX_BYTES - self.raw,
                "no space for terminal"
            );
            // An externally tagged unit variant can otherwise deserialize
            // from an object such as {"info":null}. The wire requires text.
            self.logs += canonical(&frame).len();
            ensure!(
                frame["level"].is_string() && self.sequence <= 256 && self.logs <= 8 * MAX_BYTES,
                "invalid log"
            );
        } else {
            ensure!(
                frame["type"] == "completed"
                    || (matches!(frame["type"].as_str(), Some("failed" | "protocol-failed"))
                        && frame["error"]["code"].as_str().is_some_and(identifier)),
                "invalid terminal"
            );
            self.terminal = true;
        }
        Ok(frame)
    }
}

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

pub fn decode(bytes: &[u8]) -> Result<Value> {
    Ok(records(bytes)?.0)
}

fn records(mut bytes: &[u8]) -> Result<(Value, transcript::Budget)> {
    ensure!(bytes.len() <= MAX_FILE, "oversized evidence");
    let start = parse(&read(&mut bytes, MAX_BYTES)?)?;
    check_start(&start)?;
    let mut frames = vec![start.clone()];
    let mut traffic = Traffic::default();
    let attempt = start["attemptId"].as_str().context("missing attempt")?;
    while !bytes.is_empty() {
        let body = read(&mut bytes, MAX_BYTES)?;
        frames.push(traffic.accept(attempt, &body)?);
    }
    let budget = transcript::Budget::Framed {
        raw_bytes: traffic.raw,
        canonical_logs: traffic.logs,
    };
    transcript::verify_records(&start, &frames[1..], budget)?;
    let terminal = frames.last().context("missing terminal")?;
    Ok((
        json!({"frames":frames,"terminal":terminal,"status":terminal["type"],"start":start}),
        budget,
    ))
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
    let (evidence, budget) = records(bytes)?;
    if !transcript::matches_start(start, &evidence) {
        return Ok(None);
    }
    let event = transcript::recover(start, &evidence, &[], budget)?;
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
