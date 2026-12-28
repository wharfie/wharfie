//! Local MCP over newline-delimited JSON-RPC. The reader stays available for
//! cancellation while tools run. Only the public tool name selects an entrypoint.
mod authority;
mod dispatch;
mod schema;
mod stdio;
#[cfg(test)]
mod tests;

use super::Native;
use crate::{Host, ledger, warning};
use anyhow::{Context, Result};
pub use authority::RunningProgram;
pub(super) use authority::{check, launched};
pub(super) use schema::{Target, Tools};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, Read},
    panic::{self, AssertUnwindSafe},
    path::{PathBuf, absolute},
    process::ExitCode,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender, sync_channel},
    },
    thread,
};
use wharfie_app::host::{MAX_BYTES, McpTools, decode};

const STATELESS: &str = "2026-07-28";
const LATEST_LEGACY: &str = "2025-11-25";
// 2025-03-26 requires receiving batches. We accept one request per line.
const SUPPORTED: &[&str] = &[
    STATELESS,
    LATEST_LEGACY,
    "2025-06-18",
    "2024-11-05",
    "2024-10-07",
];
const MAX_CALLS: usize = 8;

fn error(code: i32, message: &str) -> Value {
    json!({"error":{"code":code,"message":message}})
}

fn result(value: Value) -> Value {
    json!({"result":value})
}

// Only the legacy handshake has connection state. Modern calls can interleave
// with it, so choose the wire format before dispatch, never on completion.
#[derive(PartialEq)]
enum LegacyState {
    New,
    Initializing,
    Ready,
}

#[derive(Clone, Copy, PartialEq)]
enum Protocol {
    Legacy,
    Stateless,
}

impl Protocol {
    fn request(method: &str, params: &Value) -> Result<Self, Value> {
        const VERSION: &str = "io.modelcontextprotocol/protocolVersion";
        const CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
        const INFO: &str = "io.modelcontextprotocol/clientInfo";
        const LOG_LEVEL: &str = "io.modelcontextprotocol/logLevel";
        let meta = &params["_meta"];
        if params.get("_meta").is_some() && !meta.is_object() {
            return Err(error(-32602, "Expected a metadata object."));
        }
        // Legacy requests may also have _meta (e.g. a progressToken). Never
        // downgrade incomplete modern metadata to an initialized legacy call.
        if method != "server/discover"
            && [VERSION, CAPABILITIES, INFO, LOG_LEVEL]
                .into_iter()
                .all(|key| meta.get(key).is_none())
        {
            return Ok(Self::Legacy);
        }
        let Some(version) = meta[VERSION].as_str() else {
            return Err(error(-32602, "Expected an MCP protocol version."));
        };
        if version != STATELESS {
            let mut reply = error(-32022, "Unsupported protocol version");
            reply["error"]["data"] = json!({"supported":SUPPORTED, "requested":version});
            return Err(reply);
        }
        if !meta[CAPABILITIES].is_object()
            || meta
                .get(INFO)
                .is_some_and(|info| !info["name"].is_string() || !info["version"].is_string())
        {
            return Err(error(-32602, "Invalid MCP client metadata."));
        }
        Ok(Self::Stateless)
    }

    fn cacheable(self, mut value: Value) -> Value {
        if self == Self::Stateless {
            value["ttlMs"] = json!(0);
            value["cacheScope"] = json!("private");
        }
        result(value)
    }

    fn response(self, session: &Session<'_>, mut reply: Value) -> Value {
        if self == Self::Stateless
            && let Some(result) = reply.get_mut("result")
        {
            result["resultType"] = json!("complete");
            result["_meta"]["io.modelcontextprotocol/serverInfo"] = session.server_info();
        }
        reply
    }
}

struct Session<'a> {
    host: &'a Native,
    handlers: &'a McpTools,
    // Resolved once: a handler can change the directory of the whole server.
    root: Option<PathBuf>,
    admission: Mutex<()>,
}

// One writer owns the connection, including errors and cancellation. Bound
// read-ahead even when a client is slow to consume replies.
enum Message {
    Request(Value),
    Rejected(Option<Value>),
    Completed(Value, Value),
    Crashed,
    Closed(io::Result<()>),
}

fn request(line: &[u8]) -> Message {
    if line.len() > MAX_BYTES {
        return Message::Rejected(None);
    }
    if let Some(message) = decode(line) {
        return Message::Request(message);
    }
    // A syntactically valid request can contain arguments the host cannot
    // represent (e.g. -0). Recover only the ID for an error, never a request
    // to dispatch. A derived field rejects duplicate IDs, unlike a Value map.
    #[derive(serde::Deserialize)]
    struct Envelope {
        id: Value,
    }
    let id = std::str::from_utf8(line)
        .ok()
        .and_then(|text| serde_json::from_str::<Envelope>(text).ok())
        .map(|envelope| envelope.id)
        .filter(|id| id.is_string() || id.as_i64().is_some_and(|i| i.unsigned_abs() < 1 << 53));
    Message::Rejected(id)
}

fn read_requests(stdin: stdio::Input, tx: &SyncSender<Message>) -> io::Result<()> {
    let mut input = io::BufReader::new(stdin);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut input)
            .take(MAX_BYTES as u64 + 2)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        let message = if line.pop() == Some(b'\n') {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            request(&line)
        } else {
            // Discard the whole overlong message, never parse its suffix.
            input.skip_until(b'\n')?;
            Message::Rejected(None)
        };
        if tx.send(message).is_err() {
            return Ok(());
        }
    }
}

#[derive(Default)]
struct Pending(Vec<(Value, Arc<AtomicBool>)>);

impl Pending {
    fn cancel(&self, id: &Value) {
        for (key, flag) in &self.0 {
            if key == id {
                flag.store(true, Ordering::Release);
            }
        }
    }

    fn finish(&mut self, id: &Value) -> bool {
        let Some(index) = self.0.iter().position(|(key, _)| key == id) else {
            return false;
        };
        let (_, cancelled) = self.0.swap_remove(index);
        !cancelled.load(Ordering::Acquire)
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        for (_, flag) in &self.0 {
            flag.store(true, Ordering::Release);
        }
    }
}

// A sibling might be waiting on the panicked handler. Give cooperative calls
// the normal cancellation grace to clean up, but don't hang a crashed server
// forever. Dropping the sender after scope joins disarms the watchdog.
struct Crash {
    tool: String,
    _shutdown: mpsc::Sender<()>,
}

impl Crash {
    fn record(first: &OnceLock<Self>, name: &str) {
        let (shutdown, finished) = mpsc::channel();
        // Publish the failure before starting the timer or waiting for room
        // in the message queue. Only the first panic needs a watchdog.
        let crash = Self {
            tool: name.to_owned(),
            _shutdown: shutdown,
        };
        if first.set(crash).is_err() {
            return;
        }
        let watchdog = thread::Builder::new().spawn(move || {
            if let Err(mpsc::RecvTimeoutError::Timeout) = finished.recv_timeout(super::watch::GRACE)
            {
                std::process::exit(1);
            }
        });
        if watchdog.is_err() {
            std::process::exit(1);
        }
    }
}

pub(super) fn serve(host: &Native, handlers: &McpTools) -> Result<ExitCode> {
    let tools = host
        .manifest
        .mcp()
        .context("this app declares no MCP tools")?;
    ledger::identify(host.identity());
    if handlers.names().next().is_some() {
        // A handler or its serde implementation may panic with private input.
        // Install once for this server role, never swap hooks across calls.
        panic::set_hook(Box::new(|info| {
            if let Some(place) = info.location() {
                warning::warn(format_args!("MCP server thread panicked at {place}"));
            }
        }));
    }
    let root = env::var_os("WHARFIE_DATA_ROOT").filter(|root| !root.is_empty());
    let session = Session {
        host,
        handlers,
        root: root
            .map(absolute)
            .transpose()
            .context("resolve WHARFIE_DATA_ROOT")?,
        admission: Mutex::new(()),
    };
    // Keep the reply pipe open until all outstanding calls have stopped.
    let (stdin, mut output) = stdio::take()?;
    let crashed = OnceLock::new();
    let status = thread::scope(|scope| {
        let (tx, rx) = sync_channel(1);
        // The reader owns no app state. Join tool threads before returning;
        // in-process handlers must cooperate when cancelled.
        let reader = tx.clone();
        thread::Builder::new().spawn(move || {
            let closed = read_requests(stdin, &reader);
            let _ = reader.send(Message::Closed(closed));
        })?;
        let mut pending = Pending::default();
        let mut state = LegacyState::New;
        loop {
            let mut message = match output.recv(&rx)? {
                Message::Crashed => break,
                // A request or reply may already have been queued when a
                // sibling panicked. Discard it along with all pending calls.
                _ if crashed.get().is_some() => break,
                Message::Closed(result) => {
                    result?;
                    break;
                }
                Message::Completed(id, reply) => {
                    if pending.finish(&id) {
                        output.send(&id, reply)?;
                    }
                    continue;
                }
                Message::Rejected(Some(id)) => {
                    output.send(&id, error(-32602, "Invalid parameters."))?;
                    continue;
                }
                Message::Rejected(None) => {
                    output.send(&Value::Null, error(-32700, "Invalid or oversized JSON."))?;
                    continue;
                }
                Message::Request(message) => message,
            };
            if message["jsonrpc"] != "2.0"
                || !message["method"].is_string()
                || message
                    .get("id")
                    .is_some_and(|id| !id.is_string() && !id.is_i64())
                || message.get("result").is_some()
                || message.get("error").is_some()
            {
                output.send(&Value::Null, error(-32600, "Invalid request."))?;
                continue;
            }
            let params = message
                .get_mut("params")
                .map(Value::take)
                .unwrap_or_else(|| json!({}));
            let method = message["method"].as_str().unwrap();
            let Some(id) = message.get("id") else {
                match method {
                    "notifications/initialized"
                        if state == LegacyState::Initializing
                            && params.is_object()
                            && matches!(
                                Protocol::request(method, &params),
                                Ok(Protocol::Legacy)
                            ) =>
                    {
                        state = LegacyState::Ready
                    }
                    "notifications/cancelled" => pending.cancel(&params["requestId"]),
                    _ => {}
                }
                continue;
            };
            let reply = if pending.0.iter().any(|(key, _)| key == id) {
                error(-32600, "Duplicate request ID.")
            } else if !params.is_object() {
                error(-32602, "Expected an object.")
            } else {
                let protocol = match Protocol::request(method, &params) {
                    Ok(protocol) => protocol,
                    Err(reply) => {
                        output.send(id, reply)?;
                        continue;
                    }
                };
                let reply = match (protocol, method) {
                    (Protocol::Legacy, "ping") => result(json!({})),
                    (Protocol::Legacy, "initialize") if state == LegacyState::New => {
                        if let Some(reply) = session.initialize(&params) {
                            state = LegacyState::Initializing;
                            reply
                        } else {
                            error(-32602, "Invalid initialization parameters.")
                        }
                    }
                    (Protocol::Legacy, "initialize") => error(-32600, "Already initialized."),
                    (Protocol::Legacy, _) if state != LegacyState::Ready => {
                        error(-32600, "Initialize MCP first.")
                    }
                    (Protocol::Stateless, "server/discover") => protocol.cacheable(json!({
                        "supportedVersions": SUPPORTED,
                        "capabilities": {"tools": {}},
                    })),
                    (_, "tools/list") => {
                        let list: Vec<_> = tools.tools.values().map(|tool| &tool.public).collect();
                        protocol.cacheable(json!({"tools":list}))
                    }
                    (_, "tools/call") => {
                        let Some(name) = params["name"].as_str() else {
                            output.send(id, error(-32602, "Expected a tool name."))?;
                            continue;
                        };
                        let Some((name, tool)) = tools.tools.get_key_value(name) else {
                            output.send(id, error(-32602, "Unknown MCP tool."))?;
                            continue;
                        };
                        if pending.0.len() >= MAX_CALLS {
                            output.send(id, error(-32000, "Too many active calls."))?;
                            continue;
                        }
                        let id = id.clone();
                        let cancelled = Arc::new(AtomicBool::new(false));
                        pending.0.push((id.clone(), cancelled.clone()));
                        let session = &session;
                        let tx = tx.clone();
                        let crashed = &crashed;
                        thread::Builder::new().spawn_scoped(scope, move || {
                            if crashed.get().is_some() {
                                return;
                            }
                            // Never silently lose a slot or keep serving with
                            // possibly corrupted state after a handler panic.
                            let message = panic::catch_unwind(AssertUnwindSafe(|| {
                                let reply = session.call(name, tool, params, &cancelled);
                                Message::Completed(id, protocol.response(session, reply))
                            }))
                            .unwrap_or_else(|_| {
                                Crash::record(crashed, name);
                                Message::Crashed
                            });
                            let _ = tx.send(message);
                        })?;
                        continue;
                    }
                    _ => error(-32601, "Method not found."),
                };
                protocol.response(&session, reply)
            };
            output.send(id, reply)?;
        }
        // Cancel before even a bounded drain, and unblock completing calls.
        drop(pending);
        drop(rx);
        if crashed.get().is_none() {
            output.finish()?;
        }
        Ok(ExitCode::SUCCESS)
    });
    if let Some(crash) = crashed.get() {
        anyhow::bail!("MCP tool {} panicked", crash.tool);
    }
    status
}

impl Session<'_> {
    fn server_info(&self) -> Value {
        json!({"name":self.host.manifest.app_id(), "version":self.host.revision_id})
    }

    fn initialize(&self, params: &Value) -> Option<Value> {
        let version = match params["protocolVersion"].as_str()? {
            v if v != STATELESS && SUPPORTED.contains(&v) => v,
            _ => LATEST_LEGACY,
        };
        params["capabilities"].as_object()?;
        params["clientInfo"]["name"].as_str()?;
        params["clientInfo"]["version"].as_str()?;
        Some(result(json!({
            "protocolVersion": version,
            "capabilities": {"tools": {}},
            "serverInfo": self.server_info(),
        })))
    }
}
