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
use schema::Tool;
pub(super) use schema::{Target, Tools};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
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

struct Call<'a> {
    id: Value,
    protocol: Protocol,
    name: &'a str,
    tool: &'a Tool,
    params: Value,
}

// Every admitted call, so that no ID can name two of them. Only an active call
// has a thread. Even if cancelled, it keeps its slot until the handler returns.
struct Calls<'a> {
    limits: &'a Tools,
    active: Vec<(Value, Arc<AtomicBool>)>,
    queued: VecDeque<Call<'a>>,
}

impl<'a> Calls<'a> {
    fn contains(&self, id: &Value) -> bool {
        self.active.iter().any(|(key, _)| key == id) || self.queued.iter().any(|c| c.id == *id)
    }

    /// Admit a call to the queue, unless it and all active slots are full.
    fn push(&mut self, call: Call<'a>) -> bool {
        let room = self.limits.concurrency + self.limits.queue;
        let admitted = self.active.len() + self.queued.len() < room;
        if admitted {
            self.queued.push_back(call);
        }
        admitted
    }

    fn ready(&self) -> bool {
        !self.queued.is_empty() && self.active.len() < self.limits.concurrency
    }

    /// Give the oldest queued call a free slot.
    fn next(&mut self) -> Option<(Call<'a>, Arc<AtomicBool>)> {
        if !self.ready() {
            return None;
        }
        let call = self.queued.pop_front()?;
        let cancelled = Arc::<AtomicBool>::default();
        self.active.push((call.id.clone(), cancelled.clone()));
        Some((call, cancelled))
    }

    /// Forget a queued call, which has had no effects, or signal an active one.
    fn cancel(&mut self, id: &Value) {
        self.queued.retain(|call| call.id != *id);
        for (key, flag) in &self.active {
            if key == id {
                flag.store(true, Ordering::Release);
            }
        }
    }

    fn finish(&mut self, id: &Value) -> bool {
        let Some(index) = self.active.iter().position(|(key, _)| key == id) else {
            return false;
        };
        let (_, cancelled) = self.active.swap_remove(index);
        !cancelled.load(Ordering::Acquire)
    }
}

impl Drop for Calls<'_> {
    fn drop(&mut self) {
        for (_, flag) in &self.active {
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
    // Resolve once, before any handler can change the working directory.
    // A missing root only disables calls that actually need a store.
    let needs_root = !host.tools.is_empty()
        || tools
            .tools
            .values()
            .any(|tool| tool.jobs || matches!(tool.target, Target::Workflow(_)));
    let root = if needs_root && host.default_data_root.is_some() {
        match crate::data_root::resolve(|| host.default_data_root()) {
            Ok(root) => Some(root),
            Err(error) => {
                warning::warn(format_args!("MCP data root: {error:#}"));
                None
            }
        }
    } else {
        crate::data_root::setting()
    };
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
    let (stdin, mut output) = stdio::take(tools.concurrency)?;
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
        let mut calls = Calls {
            limits: tools,
            active: Vec::new(),
            queued: VecDeque::new(),
        };
        let mut state = LegacyState::New;
        loop {
            // Start calls only here, after any message that could free a slot.
            while output.has_room()
                && let Some((call, cancelled)) = calls.next()
            {
                let (session, crashed, tx) = (&session, &crashed, tx.clone());
                thread::Builder::new().spawn_scoped(scope, move || {
                    if crashed.get().is_some() {
                        return;
                    }
                    // Never silently lose a slot or keep serving with
                    // possibly corrupted state after a handler panic.
                    let message = panic::catch_unwind(AssertUnwindSafe(|| {
                        let reply = session.call(call.name, call.tool, call.params, &cancelled);
                        Message::Completed(call.id, call.protocol.response(session, reply))
                    }))
                    .unwrap_or_else(|_| {
                        Crash::record(crashed, call.name);
                        Message::Crashed
                    });
                    let _ = tx.send(message);
                })?;
            }
            let Some(message) = output.recv(&rx, calls.ready())? else {
                continue;
            };
            let mut message = match message {
                Message::Crashed => break,
                // A request or reply may already have been queued when a
                // sibling panicked. Discard it along with all pending calls.
                _ if crashed.get().is_some() => break,
                Message::Closed(result) => {
                    result?;
                    break;
                }
                Message::Completed(id, reply) => {
                    if calls.finish(&id) {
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
                    "notifications/cancelled" => calls.cancel(&params["requestId"]),
                    _ => {}
                }
                continue;
            };
            let reply = if calls.contains(id) {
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
                    (Protocol::Stateless, "server/discover") => {
                        protocol.cacheable(session.describe(json!({
                            "supportedVersions": SUPPORTED,
                            "capabilities": {"tools": {}},
                        })))
                    }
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
                        let call = Call {
                            id: id.clone(),
                            protocol,
                            name,
                            tool,
                            params,
                        };
                        if !calls.push(call) {
                            output.send(id, error(-32000, "Too many active and queued calls."))?;
                        }
                        continue;
                    }
                    _ => error(-32601, "Method not found."),
                };
                protocol.response(&session, reply)
            };
            output.send(id, reply)?;
        }
        // Cancel before even a bounded drain, and unblock completing calls.
        // Queued calls never start.
        drop(calls);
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

    fn describe(&self, mut server: Value) -> Value {
        if let Some(text) = self
            .host
            .manifest
            .mcp()
            .and_then(|mcp| mcp.instructions.as_ref())
        {
            server["instructions"] = json!(text);
        }
        server
    }

    fn initialize(&self, params: &Value) -> Option<Value> {
        let version = match params["protocolVersion"].as_str()? {
            v if v != STATELESS && SUPPORTED.contains(&v) => v,
            _ => LATEST_LEGACY,
        };
        params["capabilities"].as_object()?;
        params["clientInfo"]["name"].as_str()?;
        params["clientInfo"]["version"].as_str()?;
        Some(result(self.describe(json!({
            "protocolVersion": version,
            "capabilities": {"tools": {}},
            "serverInfo": self.server_info(),
        }))))
    }
}
