//! Trusted, reusable handlers for the resident's stdio server. Keep these
//! separate from the single-use activity registry and its protocol streams.
use std::any::Any;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

use crate::{ActivityError, App, json};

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

/// Whether this can be the public name of a tool. Unlike a logical ID it never
/// names an application, activity, workflow or stored object.
pub fn tool_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// What [`tool_name`] accepts, for an error message.
pub const TOOL_NAME_RULE: &str =
    "expected 1 to 128 ASCII letters, digits, underscores, dots or hyphens";

/// Whether a failure message may go to the client: literal, trimmed text of
/// 1 to 512 UTF-8 bytes on one line. This cannot tell whether it is private.
pub fn public_text(text: &str) -> bool {
    (1..=512).contains(&text.len()) && text.trim() == text && !text.contains(char::is_control)
}

/// A failure of a tool registered with [`App::mcp_tool_with_public_errors`].
///
/// Only [`McpError::public`] shows its text to the client. An
/// [`ActivityError`] converts into a private failure, so `?` works on
/// [`McpContext::checkpoint`]. Implement `From<YourError> for McpError` to
/// choose for your own error type.
///
/// ```
/// use wharfie_app::{ActivityError, App, McpError};
///
/// let app = App::new().mcp_tool_with_public_errors("find_page", |page: u32, ctx| {
///     ctx.checkpoint()?;
///     if page > 12 {
///         return Err(McpError::public(format!("Page {page} is after the last page, 12.")));
///     }
///     std::fs::read_to_string(format!("/srv/pages/{page}"))
///         .map_err(|e| ActivityError::new("unreadable", e.to_string()).into())
/// });
/// ```
#[derive(Clone, Debug, PartialEq)]
pub struct McpError(Failure);

#[derive(Clone, Debug, PartialEq)]
enum Failure {
    Private(ActivityError),
    Public(String),
}

impl McpError {
    /// Send exactly this text to the client, with `isError: true`. Never
    /// include private data: the server cannot recognize it.
    ///
    /// Use 1 to 512 UTF-8 bytes without control characters (including line
    /// breaks) or surrounding whitespace. For any other text the server warns
    /// on stderr, without quoting it, and the client sees `Tool failed.`
    pub fn public(text: impl Into<String>) -> Self {
        Self(Failure::Public(text.into()))
    }
}

impl From<ActivityError> for McpError {
    /// Keep the message and details private. The code can still select one of
    /// the constant `publicErrors` in the manifest.
    fn from(error: ActivityError) -> Self {
        Self(Failure::Private(error))
    }
}

/// Only an application error code or an explicit [`McpError::public`] may
/// select what a client reads about a failure.
pub enum McpOutcome {
    /// Exact JSON, ready for host payload checks.
    Completed(Value),
    /// An application error code without its private message or details.
    Failed(String),
    /// Text that the author chose to publish. The host must still check it
    /// with [`public_text`].
    PublicFailure(String),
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
    /// If the name is already registered, or isn't 1–128 ASCII letters, digits,
    /// underscores, dots and hyphens.
    #[track_caller]
    pub fn mcp_tool<I: DeserializeOwned, O: Serialize, E: Into<ActivityError>>(
        self,
        name: &str,
        handler: impl Fn(I, &McpContext<'_>) -> Result<O, E> + Send + Sync + 'static,
    ) -> Self {
        self.mcp_tool_with_public_errors(name, move |input, ctx| {
            handler(input, ctx).map_err(|error| McpError::from(error.into()))
        })
    }

    /// Register a handler as [`App::mcp_tool`] does, which may also describe a
    /// failure to the client in its own words with [`McpError::public`].
    ///
    /// Every other error stays private, including an [`ActivityError`].
    ///
    /// # Panics
    ///
    /// As for [`App::mcp_tool`].
    #[track_caller]
    pub fn mcp_tool_with_public_errors<I: DeserializeOwned, O: Serialize, E: Into<McpError>>(
        mut self,
        name: &str,
        handler: impl Fn(I, &McpContext<'_>) -> Result<O, E> + Send + Sync + 'static,
    ) -> Self {
        assert!(
            tool_name(name),
            "invalid MCP tool name {name:?}: {TOOL_NAME_RULE}"
        );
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
                Err(error) => match error.into().0 {
                    Failure::Private(error) => McpOutcome::Failed(error.code),
                    Failure::Public(text) => McpOutcome::PublicFailure(text),
                },
            }
        });
        assert!(
            self.mcp_tools.0.insert(name.to_owned(), dispatch).is_none(),
            "duplicate MCP tool name {name:?}"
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

    #[test]
    fn only_an_explicit_public_error_carries_text_and_never_after_cancellation() {
        enum Domain {
            Known(u8),
            Io,
        }
        impl From<Domain> for McpError {
            fn from(error: Domain) -> Self {
                match error {
                    Domain::Known(n) => Self::public(format!("No item {n}.")),
                    Domain::Io => ActivityError::new("io", "private").into(),
                }
            }
        }
        let flag = Arc::new(AtomicBool::new(false));
        let cancel = flag.clone();
        let app = App::new()
            .mcp_tool_with_public_errors("get_item", |n: u8, _| match n {
                0 => Err(Domain::Io),
                n => Err::<(), _>(Domain::Known(n)),
            })
            .mcp_tool_with_public_errors("late", move |_: Value, _| {
                cancel.store(true, Ordering::Release);
                Err::<(), _>(McpError::public("Too late."))
            });
        let call = |name, input| app.mcp_tools().call(name, input, &Map::new(), &flag, &());
        assert!(matches!(
            call("get_item", 7.into()),
            McpOutcome::PublicFailure(text) if text == "No item 7."
        ));
        for (input, expected) in [(0.into(), "io"), ("x".into(), "invalid-input")] {
            assert!(matches!(
                call("get_item", input),
                McpOutcome::Failed(code) if code == expected
            ));
        }
        assert!(matches!(call("late", Value::Null), McpOutcome::Invalid));
    }

    #[test]
    fn tool_names_follow_the_protocol_without_widening_activity_ids() {
        let longest = "a".repeat(128);
        for name in ["a", "_", "7", "get_item", "Repo.Search-v2", "--", &longest] {
            let app = App::new().mcp_tool(name, |_: Value, _| Ok::<_, ActivityError>(()));
            assert_eq!(app.mcp_tools().names().collect::<Vec<_>>(), [name]);
        }
        for name in ["", "a b", "a/b", "a:b", "é", "a\n", &"a".repeat(129)] {
            assert!(!tool_name(name), "accepted {name:?}");
        }
        for id in ["get_item", "Read", "a.b"] {
            assert!(!crate::protocol::logical_id(id), "accepted {id}");
        }
        let panic = std::panic::catch_unwind(|| {
            let _ = App::new().mcp_tool("a b", |_: Value, _| Ok::<_, ActivityError>(()));
        })
        .unwrap_err();
        assert_eq!(
            panic.downcast_ref::<String>().unwrap(),
            &format!("invalid MCP tool name \"a b\": {TOOL_NAME_RULE}")
        );
    }
}
