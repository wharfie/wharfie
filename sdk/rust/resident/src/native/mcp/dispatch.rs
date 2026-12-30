//! Short activities don't create a ledger entry. Workflows use the same
//! admission transaction as `wharfie start`, never a foreground driver.
use super::{
    super::{
        Guard, Input, Lease, Watch, activity_command, confirm_exit, exchange, manifest::MAX_INPUT,
        watch::PATIENCE,
    },
    Session, Target,
    authority::{self, Authority, PROGRAM_CHANGED},
    error, result,
    schema::{Tool, reserved},
    usage::Outcome,
};
use crate::{
    ledger::{self, Event, Ledger, McpCaller, Phase, Run, Step},
    transcript, warning,
};
use anyhow::{Context, Result, bail, ensure};
use jsonschema::error::{TypeKind, ValidationErrorKind};
use rustix::process::Pid;
use serde_json::{Value, json};
use std::{
    fs::Permissions,
    os::unix::fs::PermissionsExt,
    sync::atomic::{AtomicBool, Ordering},
};
use wharfie_app::{
    ActivityError,
    host::{McpOutcome, encode, public_text},
};

// For a tool that needed this program after its file was replaced. A tool that
// doesn't still works. Never add what the handler was doing, or a path.
const RECONNECT: &str =
    "This server's program was replaced. Reconnect to this MCP server, then try again.";

fn failure(message: &str) -> Value {
    result(json!({"isError":true, "content":[{"type":"text","text":message}]}))
}

fn call_id() -> Option<String> {
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).ok()?;
    Some(format!("mcp-{:032x}", u128::from_be_bytes(nonce)))
}

// Formatting the validator's error directly can quote private input. Use
// only the path and rules already published in tools/list.
fn invalid_arguments(error: &jsonschema::ValidationError<'_>) -> Value {
    let path = error.instance_path().to_string();
    let field = if path.is_empty() || path.len() > 256 {
        "input"
    } else {
        &path
    };
    let reason = match error.kind() {
        ValidationErrorKind::Required { property } => {
            format!("must have required property {property}")
        }
        ValidationErrorKind::Type {
            kind: TypeKind::Single(kind),
        } => format!("must be {kind}"),
        ValidationErrorKind::AdditionalProperties { .. } => {
            "must not have additional properties".into()
        }
        ValidationErrorKind::MinLength { limit } => {
            format!("must have at least {limit} characters")
        }
        ValidationErrorKind::MaxLength { limit } => format!("must have at most {limit} characters"),
        _ => format!("does not satisfy inputSchema#{}", error.schema_path()),
    };
    failure(&format!("Invalid arguments: {field} {reason}."))
}

fn success(value: Value) -> Value {
    let mut reply = json!({"content":[{"type":"text","text":value.to_string()}]});
    if value.is_object() {
        reply["structuredContent"] = value;
    }
    result(reply)
}

fn activity_reply(tool: &Tool, outcome: Result<Event>) -> Value {
    let message = match outcome {
        Ok(Event::Completed { result, .. }) => return success(result),
        Ok(Event::Failed { error, .. }) => error["code"]
            .as_str()
            .and_then(|code| tool.public_errors.get(code))
            .map(String::as_str),
        Err(error) => error
            .downcast_ref::<ActivityError>()
            .is_some_and(|error| error.code == PROGRAM_CHANGED)
            .then_some(RECONNECT),
        _ => None,
    };
    failure(message.unwrap_or("Activity failed."))
}

fn in_process_reply(tool: &Tool, outcome: McpOutcome) -> Value {
    let message = match outcome {
        McpOutcome::Completed(mut value) => {
            if ledger::normalize_payload(&mut value).is_ok() && encode(&value).is_some() {
                return success(value);
            }
            None
        }
        McpOutcome::Failed(code) => tool
            .public_errors
            .get(&code)
            .map(String::as_str)
            .or((code == PROGRAM_CHANGED).then_some(RECONNECT)),
        McpOutcome::PublicFailure(text) if public_text(&text) => return failure(&text),
        McpOutcome::PublicFailure(_) => {
            warning::warn(format_args!(
                "MCP tool {} returned a public error that is not 1 to 512 bytes of trimmed text without control characters",
                tool.public["name"]
            ));
            None
        }
        McpOutcome::Invalid => None,
    };
    failure(message.unwrap_or("Tool failed."))
}

// Project a freshly committed start into the same schema-v1 receipt as
// durable-operation-receipt.js. The Rust operator calls the key a run name.
fn receipt(run: &Run) -> Result<Value> {
    let (step_id, disposition, kind, status) = match (&run.phase, run.step()) {
        (Phase::Ready, Some(Step::Activity { id, .. })) => {
            (id, "ACTIVITY_RUNNABLE", "activity", "RUNNABLE")
        }
        (Phase::Waiting { .. }, Some(Step::Timer { id, .. })) => {
            (id, "TIMER_WAITING", "timer", "WAITING")
        }
        (Phase::SignalWaiting, Some(Step::Signal { id, .. })) => {
            (id, "SIGNAL_WAITING", "signal", "WAITING")
        }
        _ => bail!("unexpected workflow start"),
    };
    Ok(json!({
        "schemaVersion": 1, "kind": "wharfie.execution-ledger.workflow-start",
        "appId": run.request.app_id, "runId": run.request.run_id,
        "revisionId": run.request.revision_id, "workflowId": run.request.workflow_id,
        "idempotencyKey": run.name(), "reused": false, "runStatus": "RUNNING",
        "cursor": {"disposition":disposition, "stepId":step_id, "stepIndex":0},
        "nextActivation": {"kind":kind, "status":status},
    }))
}

impl Session<'_> {
    #[cfg(test)]
    fn call(&self, name: &str, tool: &Tool, params: Value, cancelled: &AtomicBool) -> Value {
        self.dispatch(name, tool, params, cancelled).0
    }

    pub(super) fn dispatch(
        &self,
        name: &str,
        tool: &Tool,
        mut params: Value,
        cancelled: &AtomicBool,
    ) -> (Value, Outcome) {
        if cancelled.load(Ordering::Acquire) {
            return (failure("Tool failed."), Outcome::Cancelled);
        }
        let mut args = params
            .get_mut("arguments")
            .map(Value::take)
            .unwrap_or_else(|| json!({}));
        if reserved(&args) {
            return (
                error(-32602, "Unsupported MCP argument name: __proto__."),
                Outcome::Validation,
            );
        }
        if !args.is_object() {
            return (
                error(-32602, "Expected an arguments object."),
                Outcome::Validation,
            );
        }
        const INVALID: &str = "Invalid or oversized tool arguments.";
        if ledger::normalize_payload(&mut args).is_err() {
            return (failure(INVALID), Outcome::Validation);
        }
        let Ok(caller) = tool.caller(name, params.get("_meta")) else {
            return (
                error(-32602, "Invalid or oversized caller metadata."),
                Outcome::Validation,
            );
        };
        if matches!(tool.target, Target::Activity(_) | Target::InProcess) {
            if !encode(&args).is_some_and(|b| b.len() <= MAX_INPUT) {
                return (failure(INVALID), Outcome::Validation);
            }
            if let Err(error) = tool.validator.validate(&args) {
                return (invalid_arguments(&error), Outcome::Validation);
            }
        }
        const NO_ID: &str = "Could not allocate a call ID.";
        let reply = match &tool.target {
            Target::InProcess => {
                let metadata = caller.metadata();
                let metadata = metadata.as_object().unwrap();
                let authority = Authority {
                    host: self.host.clone(),
                    root: self.root.clone(),
                    jobs: tool.jobs,
                };
                let outcome = self
                    .handlers
                    .call(name, args, metadata, cancelled, &authority);
                in_process_reply(tool, outcome)
            }
            Target::Activity(id) => {
                let Some(key) = call_id() else {
                    return (failure(NO_ID), Outcome::ToolError);
                };
                activity_reply(tool, invoke(self, &caller, id, args, &key, cancelled))
            }
            Target::Workflow(id) => {
                let Some(key) = call_id() else {
                    return (failure(NO_ID), Outcome::ToolError);
                };
                let Ok(request) = self.host.manifest.workflow_request(
                    &self.host.revision_id,
                    &key,
                    id,
                    args,
                    Some(caller),
                ) else {
                    return (failure(INVALID), Outcome::Validation);
                };
                if let Err(error) = tool.validator.validate(&request.input) {
                    return (invalid_arguments(&error), Outcome::Validation);
                }
                let Some(root) = &self.root else {
                    return (
                        failure("Set WHARFIE_DATA_ROOT for workflow tools."),
                        Outcome::ToolError,
                    );
                };
                let _admission = self.admission.lock().unwrap_or_else(|e| e.into_inner());
                let run_id = request.run_id.clone();
                let admitted =
                    Ledger::enqueue_while(root, ledger::identity(), &key, request, || {
                        !cancelled.load(Ordering::Acquire)
                    })
                    .and_then(|run| receipt(&run));
                match admitted {
                    Ok(receipt) => success(receipt),
                    Err(_) => failure(&format!(
                        "Workflow admission could not be confirmed. Check run {run_id} with wharfie inspect --name {key} before retrying."
                    )),
                }
            }
        };
        let outcome = if reply["result"]["isError"] == true {
            Outcome::ToolError
        } else {
            Outcome::Success
        };
        (reply, outcome)
    }
}

fn invoke(
    session: &Session<'_>,
    caller: &McpCaller,
    id: &str,
    args: Value,
    key: &str,
    cancelled: &AtomicBool,
) -> Result<Event> {
    let host = session.host;
    let start = json!({
        "protocol":"wharfie.activity", "protocolVersion":1, "type":"start",
        "revisionId":host.revision_id, "activityId":id, "runId":key,
        "invocationId":key, "attemptId":key, "fencingToken":key,
        "caller":{"metadata":caller.metadata()}, "input":args,
    });
    let frame = encode(&start).context("oversized start")?;
    // Unlike durable attempts, these directories can be directly under a
    // shared TMPDIR. Keep any files written by the handler private from birth.
    let scratch = tempfile::Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .tempdir()?;
    let transcript = tempfile::tempfile_in(scratch.path())?;
    let file = authority::check(&host.program)?;
    ensure!(!cancelled.load(Ordering::Acquire), "cancelled");
    let mut command = activity_command(
        &host.program,
        scratch.path(),
        &transcript,
        "activity",
        &host.manifest.environment().settings()?,
        host.tools.server_environment(session.root.as_deref())?,
    )?;
    command.stderr(std::process::Stdio::null());
    let mut child = host.program.spawn(&mut command, file)?;
    // Never arm a durable lease: the guard should stop this group immediately
    // if the server dies, rather than trying to recover it from a store.
    let guard = Guard::start(&host.program, file, &child, scratch.path(), scratch.path()).and_then(
        |guard| {
            // Both children can take time to spawn. If cancelled meanwhile,
            // stop here before the handler ever receives its start frame.
            ensure!(!cancelled.load(Ordering::Acquire), "cancelled");
            Ok(guard)
        },
    );
    let guard = match guard {
        Ok(guard) => guard,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
    };
    let input = Input::new();
    let watch = Watch::observing(&input, key, None, || cancelled.load(Ordering::Acquire));
    let frames = exchange(
        &mut child,
        transcript,
        &frame,
        &input,
        &Lease::default(),
        |exited| watch.wait(exited),
    )?;
    drop(guard);
    confirm_exit(Pid::from_child(&child), PATIENCE)?;
    activity_outcome(&start, frames)
}

fn activity_outcome(start: &Value, frames: Vec<Value>) -> Result<Event> {
    // The ledger folds `protocol-failed` (including SDK panics) into Failed.
    // Only an actual `failed` terminal in a valid transcript may select a message.
    ensure!(
        frames.last().is_some_and(|f| {
            f["type"] == "completed" || (f["type"] == "failed" && f["error"].is_object())
        }),
        "unexpected activity terminal"
    );
    transcript::outcome(start, frames, &[])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, Identity, native::Native, native::manifest::Manifest, native::mcp::Tools};
    use std::sync::{Arc, Mutex, atomic::AtomicUsize};
    use wharfie_app::{ActivityError, App};

    #[test]
    fn shared_calls_validate_before_entry_and_only_return_exact_results() -> Result<()> {
        #[derive(serde::Deserialize)]
        struct Input {
            n: u8,
        }
        let count = Arc::new(AtomicUsize::new(0));
        let calls = count.clone();
        let app = App::new().mcp_tool("lookup", move |input: Input, ctx| {
            calls.fetch_add(1, Ordering::Relaxed);
            ctx.checkpoint()?;
            match input.n {
                1 => Ok(Value::Object(ctx.caller_metadata().clone())),
                2 => Err(ActivityError::new("absent", "private error")),
                3 => Ok(json!({"large":"x".repeat(1024 * 1024)})),
                _ => Ok(json!({"lossy":u64::MAX})),
            }
        });
        assert_eq!(app.activities().count(), 0);
        assert!(!app.has_managed_effects());
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"shared"},
            "mcp":{"tools":{"lookup":{
                "description":"Read", "inProcess":true,
                "inputSchema":{"type":"object","properties":{"n":{"minimum":1}}},
                "callerMetadata":["com.example/locale"], "publicErrors":{"absent":"Not found."}
            }}}
        });
        let host = Native::open(&app, &manifest.to_string())?;
        let session = Session {
            host: &host,
            handlers: app.mcp_tools(),
            root: None,
            admission: Mutex::new(()),
        };
        let tool = &host.manifest.mcp().unwrap().tools["lookup"];
        let cancelled = AtomicBool::new(false);
        let mut deep = json!(1);
        for _ in 0..65 {
            deep = Value::Array(vec![deep]);
        }
        for extra in [deep.clone(), json!("x".repeat(MAX_INPUT))] {
            let params = json!({"arguments":{"n":1,"extra":extra}});
            assert_eq!(
                session.call("lookup", tool, params, &cancelled),
                failure("Invalid or oversized tool arguments.")
            );
        }
        assert_eq!(
            in_process_reply(tool, McpOutcome::Completed(deep)),
            failure("Tool failed.")
        );
        let call = |n, locale: Value| {
            let params = json!({"arguments":{"n":n},"_meta":{
                "mcpTool":"forged", "com.example/other":"private", "com.example/locale":locale
            }});
            session.call("lookup", tool, params, &cancelled)
        };
        assert_eq!(call(0, json!("fr"))["result"]["isError"], true);
        assert_eq!(call(256, json!("fr")), failure("Tool failed."));
        assert_eq!(call(1, json!("x".repeat(4096)))["error"]["code"], -32602);
        cancelled.store(true, Ordering::Release);
        assert_eq!(call(1, json!("fr")), failure("Tool failed."));
        assert_eq!(count.load(Ordering::Relaxed), 0);
        cancelled.store(false, Ordering::Release);
        assert_eq!(
            call(1, json!("fr")),
            success(json!({"mcpTool":"lookup","mcpClient":{"com.example/locale":"fr"}}))
        );
        assert_eq!(call(2, json!("fr")), failure("Not found."));
        assert_eq!(call(3, json!("fr")), failure("Tool failed."));
        assert_eq!(call(4, json!("fr")), failure("Tool failed."));
        Ok(())
    }

    // The live server test can only be refused where the platform doesn't pin
    // the running file. Name an ordinary file instead, to be refused anywhere.
    #[test]
    fn a_replaced_program_admits_nothing_but_other_calls_still_work() -> Result<()> {
        use crate::{Job, Jobs, native::Program};
        let app = App::new()
            .activity("read", |_: Value, _| Ok::<_, ActivityError>(()))
            .mcp_tool("put", |key: Value, ctx| {
                let job = Job::new("read", Value::Null);
                let put = Jobs::for_mcp(ctx).and_then(|j| j.put(key["key"].as_str().unwrap(), job));
                let status = put.map_err(|e| {
                    e.downcast()
                        .unwrap_or_else(|e| ActivityError::new("other", format!("{e:#}")))
                })?;
                Ok::<_, ActivityError>(status.id)
            })
            .mcp_tool("get", |key: Value, ctx| {
                let status = Jobs::for_mcp(ctx).and_then(|j| j.get(key["key"].as_str().unwrap()));
                Ok::<_, ActivityError>(status.unwrap().is_some())
            });
        let tool = |policy: Value| {
            let mut tool = json!({"description":"Try", "inputSchema":{"type":"object"}});
            tool.as_object_mut()
                .unwrap()
                .extend(policy.as_object().unwrap().clone());
            tool
        };
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"replaced"},
            "activities":{"read":{"uncertainty":"read-only"}},
            "mcp":{"tools":{
                "read":tool(json!({"activity":"read"})),
                "put":tool(json!({"inProcess":true, "jobs":true})),
                "get":tool(json!({"inProcess":true, "jobs":true}))
            }}
        });
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("program");
        std::fs::write(&path, "original")?;
        let host = Native {
            program: Arc::new(Program::at(path.clone())?),
            ..Native::open(&app, &manifest.to_string())?
        };
        let session = Session {
            host: &host,
            handlers: app.mcp_tools(),
            root: Some(directory.path().join("data")),
            admission: Mutex::new(()),
        };
        let cancelled = AtomicBool::new(false);
        let call = |name: &str, key: &str| {
            let tool = &host.manifest.mcp().unwrap().tools[name];
            session.call(name, tool, json!({"arguments":{"key":key}}), &cancelled)
        };
        let swap = |bytes: &str| -> Result<()> {
            let next = directory.path().join("next");
            std::fs::write(&next, bytes)?;
            Ok(std::fs::rename(next, &path)?)
        };
        let first = call("put", "first");
        assert_eq!(first["result"]["isError"], Value::Null);

        // It is replaced while an admission waits for another writer.
        let identity = crate::Host::identity(&host);
        let db = directory.path().join("data/wharfie/app-replaced.sqlite3");
        let writer = rusqlite::Connection::open(db)?;
        writer.execute_batch("BEGIN IMMEDIATE")?;
        std::thread::scope(|scope| -> Result<()> {
            let waiting = scope.spawn(|| call("put", "second"));
            std::thread::sleep(std::time::Duration::from_millis(300));
            assert!(!waiting.is_finished());
            swap("replaced")?;
            writer.execute_batch("COMMIT")?;
            assert_eq!(waiting.join().unwrap(), failure(RECONNECT));
            Ok(())
        })?;
        assert_eq!(call("put", "second"), failure(RECONNECT));
        assert_eq!(call("read", ""), failure(RECONNECT));
        assert_eq!(call("get", "first"), success(json!(true)));
        assert_eq!(call("get", "second"), success(json!(false)));

        // Only the original bytes are this revision again. The key is unspent.
        swap("original")?;
        assert_eq!(call("put", "first"), first);
        assert_eq!(call("put", "second")["result"]["isError"], Value::Null);
        assert_eq!(identity, crate::Host::identity(&host));

        // An app can choose its own words for the same refusal.
        let mut tools = json!({"tools":{"put":tool(json!({"inProcess":true}))}});
        tools["tools"]["put"]["publicErrors"] = json!({PROGRAM_CHANGED:"Restart the editor."});
        let changed = || McpOutcome::Failed(PROGRAM_CHANGED.into());
        assert_eq!(
            in_process_reply(&Tools::try_from(tools)?.tools["put"], changed()),
            failure("Restart the editor.")
        );
        Ok(())
    }

    #[test]
    fn only_a_verified_activity_failure_can_select_a_public_constant() -> Result<()> {
        let plain = json!({"description":"Read","inputSchema":{"type":"object"},"activity":"a"});
        let mut mapped = plain.clone();
        mapped["publicErrors"] =
            json!({"missing":"Build a snapshot.", "broad":"Narrow the query."});
        let tools = Tools::try_from(json!({"tools":{"plain":plain,"lookup":mapped}}))?;
        let tool = &tools.tools["lookup"];
        let start = json!({"attemptId":"one","input":{"query":"private"}});
        let failed = json!({
            "protocol":"wharfie.activity","protocolVersion":1,"type":"failed",
            "attemptId":"one","sequence":1,
            "error":{"code":"missing","name":"Private","message":"/private/path","details":{"query":"private"}}
        });
        let reply = |tool, frames| activity_reply(tool, activity_outcome(&start, frames));
        let generic = failure("Activity failed.");
        assert_eq!(
            reply(tool, vec![failed.clone()]),
            failure("Build a snapshot.")
        );
        assert_eq!(reply(&tools.tools["plain"], vec![failed.clone()]), generic);
        assert_eq!(
            activity_reply(tool, Err(anyhow::anyhow!("/private/path crash"))),
            generic
        );
        assert_eq!(reply(tool, vec![]), generic);
        assert_eq!(reply(tool, vec![failed.clone(), failed.clone()]), generic);
        for (field, value) in [
            ("type", json!("protocol-failed")),
            ("type", json!("cancelled")),
            ("attemptId", json!("two")),
            ("sequence", json!(2)),
            ("error", json!(["missing", "Private", "private", {}])),
            ("result", json!("private")),
        ] {
            let mut invalid = failed.clone();
            invalid[field] = value;
            assert_eq!(reply(tool, vec![invalid]), generic);
        }
        let mut other = failed;
        other["error"]["code"] = json!("broad");
        assert_eq!(
            reply(tool, vec![other.clone()]),
            failure("Narrow the query.")
        );
        other["error"]["code"] = json!("unknown");
        assert_eq!(reply(tool, vec![other]), generic);
        Ok(())
    }

    #[test]
    fn a_client_never_learns_which_setting_stopped_an_activity() -> Result<()> {
        let app = App::new().activity("read", |_: Value, _: &wharfie_app::Context| {
            Ok::<_, ActivityError>(())
        });
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"unset"},
            "environment":{"secret":["UNSETAPP_TOKEN"]}, "activities":{"read":{}},
            "mcp":{"tools":{"read":{
                "description":"Read", "inputSchema":{"type":"object"}, "activity":"read"
            }}}
        });
        let host = Native::open(&app, &manifest.to_string())?;
        let session = Session {
            host: &host,
            handlers: app.mcp_tools(),
            root: None,
            admission: Mutex::new(()),
        };
        let tool = &host.manifest.mcp().unwrap().tools["read"];
        let reply = session.call("read", tool, json!({}), &AtomicBool::new(false));
        assert_eq!(reply, failure("Activity failed."));
        // The operator can tell, from the same environment.
        assert_eq!(host.environment().missing(), ["UNSETAPP_TOKEN"]);
        Ok(())
    }

    #[test]
    fn a_workflow_can_start_at_a_wait_without_any_registered_activities() -> Result<()> {
        let root = tempfile::tempdir()?;
        let identity = Identity {
            app_id: "waits".into(),
            revision_id: "revision".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, identity, true)?;
        for (kind, disposition) in [("timer", "TIMER_WAITING"), ("signal", "SIGNAL_WAITING")] {
            let mut step = json!({"id":"pause", "kind":kind});
            if kind == "timer" {
                step["delayMs"] = json!(1000);
            }
            let text = json!({
                "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"waits"},
                "workflows":{"work":{"steps":[step]}},
                "mcp":{"tools":{"wait":{"description":"Wait", "inputSchema":{"type":"object"}, "workflow":"work"}}}
            }).to_string();
            let manifest = Manifest::parse(&text, std::iter::empty())?;
            let key = format!("mcp-{kind}");
            let request = manifest.workflow_request(
                "revision",
                &key,
                "work",
                json!({}),
                Some(McpCaller::new("wait", json!({}))?),
            )?;
            let reply = receipt(&db.enqueue(&key, request.clone())?)?;
            assert_eq!(reply["cursor"]["disposition"], disposition);
            assert_eq!(
                reply["nextActivation"],
                json!({"kind":kind, "status":"WAITING"})
            );
            assert!(db.enqueue(&key, request).is_err());
        }
        Ok(())
    }
}
