//! Runs an application's CLI, mapper and activities in bundled Node.
use anyhow::{Context, Result, ensure};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Seek, Write},
    os::{
        fd::OwnedFd,
        unix::{fs::MetadataExt, net::UnixStream, process::CommandExt},
    },
    path::Path,
    process::{Command, ExitCode, ExitStatus, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;
use wharfie_resident::{
    Effects, Host, Identity, Launch, Start,
    ledger::{Delivery, EffectCancelled, Event, Request},
    transcript::{MAX_FRAME, outcome},
};

const WORKER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/worker.cjs"));
const MAX_EVIDENCE: u64 = 5 * MAX_FRAME;

pub struct Node;

impl Host for Node {
    fn identity(&self) -> Identity {
        Identity {
            app_id: env!("WHARFIE_APP_ID").into(),
            revision_id: include_str!(concat!(env!("OUT_DIR"), "/revision")).into(),
        }
    }

    fn prepare(&self, name: &str, start: Start) -> Result<Request> {
        let request = match start {
            Start::Arguments(args) => json!({"name": name, "args": args}),
            Start::Workflow(id, input) => json!({"name": name, "workflowId": id, "input": input}),
            Start::Activity(id, input) => json!({"name": name, "activityId": id, "input": input}),
        };
        exchange("prepare", &[], &request)
    }

    fn runner(&self, _: &Path) -> Result<Box<dyn wharfie_resident::Runner>> {
        Ok(Box::new(Runner::from_env()?))
    }

    fn evidence(&self, path: &Path) -> Result<Value> {
        let file = fs::File::open(path)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.len() <= MAX_EVIDENCE,
            "expected a bounded evidence file"
        );
        let mut evidence: Value = serde_json::from_reader(file.take(MAX_EVIDENCE + 1))?;
        // The same limit as for the reply of a live attempt.
        let frames = evidence["frames"].as_array().and_then(|f| f.get(1..));
        let frames = frames.context("missing transcript")?;
        ensure!(
            serde_json::to_vec(frames)?.len() as u64 <= MAX_FRAME,
            "oversized transcript"
        );
        ensure!(
            exchange::<bool>("verify", &[], &evidence)?,
            "invalid evidence"
        );
        let start = evidence["start"].clone();
        let frames = evidence["frames"]
            .as_array_mut()
            .context("missing transcript")?;
        take_cancellation(&start, frames)?;
        Ok(evidence)
    }
}

#[derive(Default)]
pub struct Runner {
    archive_args: Vec<String>,
}

impl wharfie_resident::Runner for Runner {
    fn launch(&self) -> Result<Box<dyn Launch + '_>> {
        ready()?;
        Ok(Box::new(self))
    }
}

// Node itself starts only once the run is claimed.
impl Launch for &Runner {
    fn attempt(self: Box<Self>, frame: &Value, effects: Effects) -> Result<Event> {
        // Only a direct activity has a managed effect host.
        if frame["invocationId"] == "manual" {
            return self.manual(frame, effects);
        }
        outcome(frame, exchange("attempt", &self.archive_args, frame)?, &[])
    }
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
}

fn ready() -> Result<()> {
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
    // Only `wharfie worker` and `wharfie service run` drain on Ctrl-C.
    // Keep foreground run/resume children in their caller's terminal group.
    if matches!(mode, "attempt" | "manual")
        && matches!(env::args().nth(2).as_deref(), Some("worker" | "service"))
    {
        // The parent may be gone before Node even starts.
        command
            .process_group(0)
            .env("WHARFIE_WORKER_PID", std::process::id().to_string());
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

// A manual handler must receive the committed effect result before it can
// continue. Keep the existing child deadline independent of this conversation.
impl Runner {
    fn manual(&self, frame: &Value, handle: Effects) -> Result<Event> {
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
                let mut refused: Option<Delivery> = None;
                loop {
                    let mut header = [0; 4];
                    host.read_exact(&mut header)?;
                    let size = u32::from_be_bytes(header);
                    ensure!(u64::from(size) <= MAX_FRAME, "oversized worker message");
                    let mut bytes = vec![0; size as usize];
                    host.read_exact(&mut bytes)?;
                    if bytes.first() == Some(&b'[') {
                        let mut frames: Vec<Value> = serde_json::from_slice(&bytes)?;
                        let mut extra = [0];
                        ensure!(host.read(&mut extra)? == 0, "data after transcript");
                        ensure!(frames.len() < 512, "oversized transcript");
                        ensure!(
                            take_cancellation(frame, &mut frames)? == refused.is_some(),
                            "terminal does not match the cancellation"
                        );
                        if let Some(delivery) = &refused {
                            // Unlike the completed exchanges, this delivery
                            // has no ledger record for outcome() to compare.
                            let end = frames.len() - 2;
                            let logs = frames[..end]
                                .rsplit(|f| f["type"] == "effect-result")
                                .next()
                                .unwrap_or_default();
                            ensure!(
                                frames[end] == serde_json::to_value(&delivery.request)?
                                    && logs == delivery.logs.as_slice(),
                                "changed request or logs at cancellation"
                            );
                        }
                        return outcome(frame, frames, &exchanges);
                    }
                    ensure!(refused.is_none(), "effect request after cancellation");
                    let delivery: Delivery = serde_json::from_slice(&bytes)?;
                    prefix_bytes += serde_json::to_vec(&delivery.logs)?.len() as u64
                        + serde_json::to_vec(&delivery.request)?.len() as u64;
                    ensure!(prefix_bytes < MAX_FRAME, "oversized activity transcript");
                    let response = match handle(delivery.clone()) {
                        Ok(response) => response,
                        Err(error) if error.is::<EffectCancelled>() => {
                            // Nothing was recorded or written for this request.
                            // Only the worker's own terminal can confirm that
                            // the attempt ended there.
                            refused = Some(delivery);
                            send(&mut host, &cancellation(frame))?;
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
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

// Only a direct attempt can receive this reply. Check it before adapting
// either report to the ledger, which keeps cancellation outside the transcript.
fn take_cancellation(start: &Value, frames: &mut Vec<Value>) -> Result<bool> {
    if frames.last().is_none_or(|f| f["type"] != "cancelled") {
        return Ok(false);
    }
    let [.., request, cancel, terminal] = frames.as_slice() else {
        anyhow::bail!("missing cancelled effect");
    };
    ensure!(
        start["invocationId"] == "manual"
            && request["type"] == "effect-request"
            && *cancel == cancellation(start)
            && terminal["error"] == cancel["reason"],
        "invalid cancelled effect"
    );
    frames.remove(frames.len() - 2);
    Ok(true)
}

fn cancellation(start: &Value) -> Value {
    json!({
        "protocol": "wharfie.activity",
        "protocolVersion": 1,
        "type": "cancel",
        "attemptId": start["attemptId"],
        "reason": {
            "code": "cancel-requested",
            "name": "ActivityCancellationError",
            "message": "Activity cancelled.",
            "details": {},
        },
    })
}

fn send(channel: &mut UnixStream, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() as u64 <= MAX_FRAME, "oversized host frame");
    channel.write_all(&(bytes.len() as u32).to_be_bytes())?;
    channel.write_all(&bytes)?;
    Ok(())
}
