use crate::ledger::{ActivityLog, Delivery, Event, Request};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Seek, Write},
    os::{
        fd::OwnedFd,
        unix::{fs::MetadataExt, net::UnixStream},
    },
    path::Path,
    process::{Command, ExitCode, ExitStatus, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

const WORKER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/worker.cjs"));
const MAX_FRAME: u64 = 1024 * 1024;
const MAX_EVIDENCE: u64 = 5 * MAX_FRAME;

#[derive(Default)]
pub struct Runner {
    archive_args: Vec<String>,
}

impl Runner {
    // Resolve symlinks and ".." once, before admission or takeover. Don't
    // let the handler's working directory change where evidence is written.
    pub fn from_env() -> Result<Self> {
        // Reject an unsafe shared cache before acquiring authority or
        // marking queued work STARTED. Each spawn still verifies the image.
        #[cfg(feature = "bundled-node")]
        if env::var_os(crate::node_image::CACHE_ENV).is_some() {
            crate::node_image::load()?;
            ready()?;
        }
        let Some(path) = env::var_os("WHARFIE_EVIDENCE_DIR") else {
            return Ok(Self::default());
        };
        let path =
            fs::canonicalize(path).context("WHARFIE_EVIDENCE_DIR must be an existing directory")?;
        let meta = path.metadata()?;
        ensure!(meta.is_dir(), "WHARFIE_EVIDENCE_DIR must be a directory");
        tempfile::Builder::new()
            .prefix(".wharfie-evidence-")
            .tempfile_in(&path)
            .context("WHARFIE_EVIDENCE_DIR is not writable")?
            .close()
            .context("could not remove WHARFIE_EVIDENCE_DIR probe")?;
        Ok(Self {
            archive_args: vec![
                path.to_str()
                    .context("WHARFIE_EVIDENCE_DIR must be UTF-8")?
                    .into(),
                format!("{}:{}", meta.dev(), meta.ino()),
            ],
        })
    }

    pub fn attempt(&self, frame: &Value) -> Result<Event> {
        outcome(frame, exchange("attempt", &self.archive_args, frame)?, &[])
    }
}

// Call this before every claim. Once work is STARTED, nobody can prove that its
// handler never ran, so a launch that is bound to fail must leave it READY.
pub fn ready() -> Result<()> {
    #[cfg(feature = "bundled-node")]
    crate::node_image::preflight()?;
    Ok(())
}

fn run_node(mode: &str, args: &[String], input: Stdio, output: Stdio) -> Result<ExitStatus> {
    #[cfg(feature = "bundled-node")]
    let image = crate::node_image::load()?;
    #[cfg(feature = "bundled-node")]
    let node = &image.path;
    #[cfg(not(feature = "bundled-node"))]
    let node = std::path::Path::new(env!("WHARFIE_DEV_NODE"));

    // A real script avoids the OS argument-size limit on larger app bundles.
    let mut script = tempfile::Builder::new().suffix(".cjs").tempfile()?;
    script.write_all(WORKER)?;
    let mut command = Command::new(node);
    if mode == "cli" {
        // Ordinary app commands inherit their environment, but the chosen
        // Node binary must still load the bundled entry point directly.
        command.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
    } else {
        command.env_clear();
    }
    let mut child = command
        .arg(script.path())
        .arg(mode)
        .args(args)
        .stdin(input)
        .stdout(output)
        .spawn()
        .context("start one-shot Node worker")?;
    if mode == "cli" {
        return Ok(child.wait()?);
    }
    let status = child.wait_timeout(Duration::from_secs(30));
    if !matches!(status, Ok(Some(_))) {
        let _ = child.kill();
        child.wait()?;
    }
    status?.with_context(|| format!("Node {mode} timed out"))
}

pub fn cli(args: &[String]) -> Result<ExitCode> {
    let status = run_node("cli", args, Stdio::inherit(), Stdio::inherit())?;
    Ok(ExitCode::from(status.code().unwrap_or(1) as u8))
}

// Private, unnamed files allow bounded waits without pipe backpressure. A
// failed, timed-out or malformed exchange never authorizes a second attempt.
fn exchange<T: DeserializeOwned>(mode: &str, args: &[String], message: &Value) -> Result<T> {
    let mut input = tempfile::tempfile()?;
    serde_json::to_writer(&input, message)?;
    let limit = if mode == "verify" {
        MAX_EVIDENCE
    } else {
        MAX_FRAME
    };
    ensure!(input.stream_position()? <= limit, "oversized request");
    input.rewind()?;
    let mut output = tempfile::tempfile()?;
    let status = run_node(mode, args, input.into(), output.try_clone()?.into())?;
    ensure!(status.success(), "Node {mode} exited with {status}");
    ensure!(output.metadata()?.len() <= MAX_FRAME, "oversized reply");
    output.rewind()?;
    Ok(serde_json::from_reader(output.take(MAX_FRAME))?)
}

pub fn prepare(name: &str, args: &[String]) -> Result<Request> {
    exchange("prepare", &[], &json!({"name": name, "args": args}))
}

pub fn prepare_workflow(name: &str, workflow: &str, input: Value) -> Result<Request> {
    exchange(
        "prepare",
        &[],
        &json!({"name": name, "workflowId": workflow, "input": input}),
    )
}

pub fn prepare_activity(name: &str, activity: &str, input: Value) -> Result<Request> {
    exchange(
        "prepare",
        &[],
        &json!({"name": name, "activityId": activity, "input": input}),
    )
}

pub fn verify_evidence(path: &Path) -> Result<Value> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= MAX_EVIDENCE,
        "expected a bounded evidence file"
    );
    let evidence = serde_json::from_reader(file.take(MAX_EVIDENCE + 1))?;
    ensure!(
        exchange::<bool>("verify", &[], &evidence)?,
        "invalid evidence"
    );
    Ok(evidence)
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
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Payload {
    Log(ActivityLog),
    Completed {
        result: Value,
    },
    #[serde(alias = "protocol-failed")]
    Failed {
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
            crate::ledger::check_depth(value)?;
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

// A manual handler must receive the committed effect result before it can
// continue. Keep the existing child deadline independent of this conversation.
impl Runner {
    pub fn manual(
        &self,
        frame: &Value,
        mut handle: impl FnMut(Delivery) -> Result<Value>,
    ) -> Result<Event> {
        let (mut host, child) = UnixStream::pair()?;
        host.set_read_timeout(Some(Duration::from_secs(30)))?;
        host.set_write_timeout(Some(Duration::from_secs(30)))?;
        let input = OwnedFd::from(child.try_clone()?);
        let output = OwnedFd::from(child);
        thread::scope(|scope| {
            let runner = thread::Builder::new().spawn_scoped(scope, move || {
                run_node("manual", &self.archive_args, input.into(), output.into())
            })?;
            let result = (|| {
                send(&mut host, frame)?;
                let mut exchanges = vec![];
                let mut prefix_bytes = 0;
                loop {
                    let mut header = [0; 4];
                    host.read_exact(&mut header)?;
                    let size = u32::from_be_bytes(header);
                    ensure!(u64::from(size) <= MAX_FRAME, "oversized worker message");
                    let mut bytes = vec![0; size as usize];
                    host.read_exact(&mut bytes)?;
                    if bytes.first() == Some(&b'[') {
                        let frames = serde_json::from_slice(&bytes)?;
                        let mut extra = [0];
                        ensure!(host.read(&mut extra)? == 0, "data after transcript");
                        return outcome(frame, frames, &exchanges);
                    }
                    let delivery: Delivery = serde_json::from_slice(&bytes)?;
                    prefix_bytes += serde_json::to_vec(&delivery.logs)?.len() as u64
                        + serde_json::to_vec(&delivery.request)?.len() as u64;
                    ensure!(prefix_bytes < MAX_FRAME, "oversized activity transcript");
                    let response = handle(delivery.clone())?;
                    prefix_bytes += serde_json::to_vec(&response)?.len() as u64;
                    send(&mut host, &response)?;
                    exchanges.push((delivery, response));
                }
            })();
            drop(host);
            let status = runner
                .join()
                .map_err(|_| anyhow::anyhow!("worker panicked"))??;
            ensure!(
                status.success(),
                "manual activity worker exited with {status}"
            );
            result
        })
    }
}

fn send(channel: &mut UnixStream, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() as u64 <= MAX_FRAME, "oversized host frame");
    channel.write_all(&(bytes.len() as u32).to_be_bytes())?;
    channel.write_all(&bytes)?;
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

fn outcome(start: &Value, frames: Vec<Value>, exchanges: &[(Delivery, Value)]) -> Result<Event> {
    let attempt_id = start["attemptId"].as_str().context("missing attempt ID")?;
    let count = frames.len();
    ensure!(
        count < 512 && serde_json::to_vec(&frames)?.len() as u64 <= MAX_FRAME,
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
                crate::ledger::check_depth(&raw["input"])?;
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
            _ => bail!("frames after terminal"),
        }
    }
    bail!("missing activity terminal")
}

#[cfg(test)]
mod tests {
    use super::*;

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
