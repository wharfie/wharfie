//! Local MCP over newline-delimited JSON-RPC. The reader stays available for
//! cancellation while tools run. Only the public tool name selects an entrypoint.
mod dispatch;
mod schema;
mod stdio;

use super::Native;
use crate::{Host, ledger};
use anyhow::{Context, Result};
pub(super) use schema::{Target, Tools};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read},
    process::ExitCode,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    thread,
};
use stdio::Output;
use wharfie_app::host::{MAX_BYTES, decode};

const LATEST: &str = "2025-11-25";
const MAX_CALLS: usize = 8;

fn error(code: i32, message: &str) -> Value {
    json!({"error":{"code":code,"message":message}})
}

fn result(value: Value) -> Value {
    json!({"result":value})
}

#[derive(PartialEq)]
enum State {
    New,
    Initializing,
    Ready,
}

struct Session<'a> {
    host: &'a Native,
    admission: Mutex<()>,
}

// One writer owns the connection, including errors and cancellation. Bound
// read-ahead even when a client is slow to consume replies.
enum Message {
    Request(Value),
    Rejected(Option<Value>),
    Completed(Value, Value),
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

fn read_requests(tx: &SyncSender<Message>) -> io::Result<()> {
    let mut input = io::BufReader::new(stdio::Input);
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

pub(super) fn serve(host: &Native) -> Result<ExitCode> {
    let tools = host
        .manifest
        .mcp()
        .context("this app declares no MCP tools")?;
    ledger::identify(host.identity());
    let session = Session {
        host,
        admission: Mutex::new(()),
    };
    thread::scope(|scope| {
        let mut output = Output::new()?;
        let (tx, rx) = sync_channel(1);
        // Only the stdin reader can block indefinitely on a broken stdout.
        // It owns no app state. All tool threads are joined before returning.
        let reader = tx.clone();
        thread::Builder::new().spawn(move || {
            let closed = read_requests(&reader);
            let _ = reader.send(Message::Closed(closed));
        })?;
        let mut pending = Pending::default();
        let mut state = State::New;
        loop {
            let mut message = match output.recv(&rx)? {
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
                        if state == State::Initializing && params.is_object() =>
                    {
                        state = State::Ready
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
                match method {
                    "ping" => result(json!({})),
                    "initialize" if state == State::New => {
                        if let Some(reply) = session.initialize(&params) {
                            state = State::Initializing;
                            reply
                        } else {
                            error(-32602, "Invalid initialization parameters.")
                        }
                    }
                    "initialize" => error(-32600, "Already initialized."),
                    _ if state != State::Ready => error(-32600, "Initialize MCP first."),
                    "tools/list" => {
                        let list: Vec<_> = tools.tools.values().map(|tool| &tool.public).collect();
                        result(json!({"tools":list}))
                    }
                    "tools/call" => {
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
                        thread::Builder::new().spawn_scoped(scope, move || {
                            let reply = session.call(name, tool, params, &cancelled);
                            let _ = tx.send(Message::Completed(id, reply));
                        })?;
                        continue;
                    }
                    _ => error(-32601, "Method not found."),
                }
            };
            output.send(id, reply)?;
        }
        // Cancel before even a bounded drain, and unblock completing calls.
        drop(pending);
        drop(rx);
        output.finish()?;
        Ok(ExitCode::SUCCESS)
    })
}

impl Session<'_> {
    fn initialize(&self, params: &Value) -> Option<Value> {
        let version = match params["protocolVersion"].as_str()? {
            // 2025-03-26 requires receiving batches. We accept one request per line.
            v @ ("2024-10-07" | "2024-11-05" | "2025-06-18" | LATEST) => v,
            _ => LATEST,
        };
        params["capabilities"].as_object()?;
        params["clientInfo"]["name"].as_str()?;
        params["clientInfo"]["version"].as_str()?;
        Some(result(json!({
            "protocolVersion": version,
            "capabilities": {"tools": {}},
            "serverInfo": {"name":self.host.manifest.app_id(), "version":self.host.revision_id},
        })))
    }
}
