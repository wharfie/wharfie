//! Trusted, reusable handlers for the resident's stdio server. Keep these
//! separate from the single-use activity registry and its protocol streams.
use std::any::Any;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

use crate::{ActivityError, App, json, protocol};

/// One in-process MCP call. There is no activity, run history or managed
/// effects channel. Cancellation is cooperative: check between bounded pieces
/// of work. With `wharfie-resident`, `RunningProgram::for_mcp` checks or launches
/// this executable, and `Jobs::for_mcp` queues work for a tool that declares it.
pub struct McpContext<'a> {
    metadata: &'a Map<String, Value>,
    cancelled: &'a AtomicBool,
    host: &'a (dyn Any + Send + Sync),
}

impl McpContext<'_> {
    /// The resident's `mcpTool` name and optional, untrusted `mcpClient` values.
    pub fn caller_metadata(&self) -> &Map<String, Value> {
        self.metadata
    }

    /// Only the client values selected by this tool's `callerMetadata`.
    /// These do not authenticate the caller.
    pub fn mcp_client_metadata(&self) -> Option<&Map<String, Value>> {
        self.metadata.get("mcpClient")?.as_object()
    }

    /// Whether the client cancelled this call or the server is shutting down.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// Return an error if cancelled. The server discards a cancelled reply
    /// even if the handler returns success.
    pub fn checkpoint(&self) -> Result<(), ActivityError> {
        if self.is_cancelled() {
            return Err(ActivityError::new("cancelled", "MCP call cancelled."));
        }
        Ok(())
    }

    /// What the server lends to this call. Only a host can name its type, so
    /// nothing in a request can stand in for it.
    #[doc(hidden)]
    pub fn host(&self) -> &(dyn Any + Send + Sync) {
        self.host
    }
}

/// Only an application error code may select a public message.
pub enum McpOutcome {
    /// Exact JSON, ready for host payload checks.
    Completed(Value),
    /// An application error code without its private message or details.
    Failed(String),
    /// No valid result, including an interrupted call.
    Invalid,
}

type Handler = Box<dyn Fn(Value, &McpContext<'_>) -> McpOutcome + Send + Sync>;

/// Only this part of an app can be shared among server threads.
#[derive(Default)]
pub struct McpTools(HashMap<String, Handler>);

impl McpTools {
    /// Names to check against the manifest before serving.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    /// Dispatch a declared tool after the host checks its input and caller.
    pub fn call(
        &self,
        name: &str,
        input: Value,
        metadata: &Map<String, Value>,
        cancelled: &AtomicBool,
        host: &(dyn Any + Send + Sync),
    ) -> McpOutcome {
        let ctx = McpContext {
            metadata,
            cancelled,
            host,
        };
        let Some(handler) = self.0.get(name) else {
            return McpOutcome::Invalid;
        };
        if ctx.is_cancelled() {
            return McpOutcome::Invalid;
        }
        handler(input, &ctx)
    }
}

impl App {
    /// Register a trusted, concurrent handler for a tool declared with
    /// `"inProcess": true` under the same name in the Rust resident's `mcp.tools`.
    /// Capture thread-safe state by value to reuse it across calls. Use lazy
    /// initialization for expensive resources: `main` also runs in other roles.
    ///
    /// This handler shares the server's memory, environment and privileges.
    /// The server replaces the panic hook to avoid printing private payloads.
    /// An uncaught handler panic or process crash ends the session. Use
    /// [`App::activity`] for supervised isolation. A handler that ignores
    /// [`McpContext::checkpoint`] can delay shutdown indefinitely.
    ///
    /// # Panics
    ///
    /// If the name is invalid (same rules as an activity ID) or already registered.
    #[track_caller]
    pub fn mcp_tool<I: DeserializeOwned, O: Serialize, E: Into<ActivityError>>(
        mut self,
        name: &str,
        handler: impl Fn(I, &McpContext<'_>) -> Result<O, E> + Send + Sync + 'static,
    ) -> Self {
        assert!(protocol::logical_id(name), "invalid MCP tool name");
        let dispatch: Handler = Box::new(move |input, ctx| {
            let Ok(input) = serde_json::from_value(input) else {
                return McpOutcome::Failed("invalid-input".into());
            };
            if ctx.is_cancelled() {
                return McpOutcome::Invalid;
            }
            let result = handler(input, ctx);
            if ctx.is_cancelled() {
                return McpOutcome::Invalid;
            }
            match result {
                Ok(output) => {
                    json::to_value(output).map_or(McpOutcome::Invalid, McpOutcome::Completed)
                }
                Err(error) => McpOutcome::Failed(error.into().code),
            }
        });
        assert!(
            self.mcp_tools.0.insert(name.to_owned(), dispatch).is_none(),
            "duplicate MCP tool name"
        );
        self
    }

    #[doc(hidden)]
    pub fn mcp_tools(&self) -> &McpTools {
        &self.mcp_tools
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn cancellation_skips_application_codecs() {
        struct Never;

        impl<'de> serde::Deserialize<'de> for Never {
            fn deserialize<D: serde::Deserializer<'de>>(_: D) -> Result<Self, D::Error> {
                panic!("deserialized after cancellation");
            }
        }

        impl Serialize for Never {
            fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
                panic!("serialized after cancellation");
            }
        }

        let flag = Arc::new(AtomicBool::new(false));
        let cancel = flag.clone();
        let app = App::new()
            .mcp_tool("before", |_: Never, _| -> Result<(), ActivityError> {
                unreachable!()
            })
            .mcp_tool("during", move |_: Value, ctx| {
                ctx.checkpoint()?;
                cancel.store(true, Ordering::Release);
                Ok::<_, ActivityError>(Never)
            });
        for name in ["missing", "during", "before"] {
            assert!(matches!(
                app.mcp_tools()
                    .call(name, Value::Null, &Map::new(), &flag, &()),
                McpOutcome::Invalid
            ));
        }
    }
}
