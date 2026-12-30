//! What in-process MCP tools may do with jobs and with their own executable.
//! This one program is the server, its CLI and the test: `cargo test` starts
//! the CLI, which serves copies of itself that it can replace.
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    os::unix::{
        fs::{DirBuilderExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, ExitCode, Stdio},
    sync::mpsc::{Receiver, channel},
    thread,
    time::{Duration, Instant},
};
use wharfie_app::{ActivityError, App, Context, McpContext, McpError};
use wharfie_resident::{
    Job, Jobs, Resident, RunningProgram, Tool,
    usage::{Outcome, Recorder, Sample, Signal},
};

const RECONNECT: &str =
    "This server's program was replaced. Reconnect to this MCP server, then try again.";
const NOT_QUEUED: &str = "Could not queue that page.";
/// Only Linux can still start the file that this server runs.
const PINNED: bool = cfg!(target_os = "linux");

fn main() -> ExitCode {
    let app = App::new()
        .cli(|args| {
            if args.first().is_some_and(|arg| arg == "--echo") {
                assert!(env::var_os("WHARFIE_NATIVE_MODE").is_none());
                let args: Vec<_> = args.iter().map(|arg| arg.to_string_lossy()).collect();
                println!("{}", json!(args));
            } else if args.first().is_some_and(|arg| arg == "--custom") {
                let recorder = Recorder::open(&["search"]);
                for arg in &args[1..] {
                    let mut sample = Sample::new(Outcome::Success);
                    sample.signal = Some(Signal::Empty);
                    sample.client = Some(Duration::from_millis(42));
                    recorder.record(arg.to_str().unwrap(), sample);
                }
            } else {
                drive();
            }
        })
        .activity("read", |_: Value, _| Ok::<_, ActivityError>(()))
        .activity("claim", claim)
        .mcp_tool("peek", |_: Value, ctx| {
            Ok::<_, ActivityError>(json!({
                "client": ctx.mcp_client_metadata().is_some(),
                "jobs": Jobs::for_mcp(ctx).is_ok() || Jobs::open().is_ok(),
                "intact": RunningProgram::for_mcp(ctx)?.check().is_ok(),
            }))
        })
        .mcp_tool("watch", watch)
        .mcp_tool_with_public_errors("search", |input: Value, ctx| {
            if input["wait"] == true {
                while !ctx.is_cancelled() {
                    thread::sleep(Duration::from_millis(5));
                }
                ctx.checkpoint()?;
            }
            if input["fail"] == true {
                return Err(McpError::public("usage-error-canary"));
            }
            if input["hit"] == true {
                return Ok(json!(["usage-output-canary"]));
            }
            Ok(json!([]))
        })
        .mcp_tool("launch", launch);
    // Any difference in the manifest makes another revision.
    let about = env::var("HANDLERS_ABOUT").unwrap_or_else(|_| "Try it.".into());
    let tool = |policy: Value| {
        let mut tool = json!({"description":about, "inputSchema":{"type":"object"}});
        let policy = policy.as_object().unwrap().clone();
        tool.as_object_mut().unwrap().extend(policy);
        tool
    };
    let mut manifest = json!({
        "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"handlers"},
        "activities":{
            "read":{"uncertainty":"read-only"},
            "claim":{"uncertainty":"read-only", "durable":false}
        },
        "workflows":{"later":{"steps":[{"id":"delay", "kind":"timer", "delayMs":1000}]}},
        "mcp":{"tools":{
            "later":tool(json!({"workflow":"later"})),
            "search":tool(json!({"inProcess":true, "inputSchema":{
                "type":"object", "properties":{"hit":{"type":"boolean"}}
            }})),
            "claim":tool(json!({"activity":"claim"})),
            "peek":tool(json!({"inProcess":true, "callerMetadata":["com.example/jobs"]})),
            "watch":tool(json!({
                "inProcess":true, "jobs":true, "publicErrors":{"not-queued":NOT_QUEUED}
            })),
            "launch":tool(json!({"inProcess":true}))
        }}
    });
    if env::var_os("HANDLERS_SMALL_QUEUE").is_some() {
        manifest["mcp"]["concurrency"] = json!(1);
        manifest["mcp"]["queue"] = json!(1);
    }
    if let Ok(pin) = env::var("HANDLERS_VENDOR_SHA") {
        let source = json!({"url":"https://downloads.invalid/vendor", "sha256":pin});
        manifest["tools"] = json!({"vendor":{"version":"1", "sources":{
            "darwin-arm64":source, "darwin-x64":source, "linux-x64":source, "linux-arm64":source
        }}});
        return Resident::new(app, &manifest.to_string())
            .default_data_root(env::current_dir)
            .run();
    }
    wharfie_resident::run(app, &manifest.to_string())
}

/// A supervised, immediate activity has no authority to lend or to use.
fn claim(input: Value, ctx: &Context) -> Result<Value, ActivityError> {
    if input["vendor"] == true {
        let vendor = Tool::open("vendor").unwrap();
        return Ok(json!({"path":vendor.path(), "home":vendor.home()}));
    }
    let put = |jobs: anyhow::Result<Jobs<'_>>| {
        let put = jobs.and_then(|jobs| jobs.put("claimed", Job::new("read", Value::Null)));
        put.is_ok()
    };
    Ok(json!([put(Jobs::open()), put(Jobs::for_activity(ctx))]))
}

fn watch(input: Value, ctx: &McpContext<'_>) -> Result<Value, ActivityError> {
    let act = || {
        let jobs = Jobs::for_mcp(ctx)?;
        let key = input["key"].as_str().unwrap();
        match input["do"].as_str() {
            Some("get") => jobs.get(key),
            Some("remove") => jobs.remove(key),
            Some("replace") => jobs
                .replace(
                    key,
                    input["generation"].as_u64().unwrap(),
                    Job::new("read", input["page"].clone()).at(1 << 50),
                )
                .map(Some),
            _ => jobs
                .put(key, Job::new("read", input["page"].clone()).at(1 << 50))
                .map(Some),
        }
    };
    let status = act().map_err(|error| {
        error
            .downcast()
            .unwrap_or_else(|_| ActivityError::new("not-queued", "private details"))
    })?;
    if input["hold"] == true {
        loop {
            ctx.checkpoint()?;
            thread::sleep(Duration::from_millis(5));
        }
    }
    Ok(json!(status))
}

fn launch(input: Value, ctx: &McpContext<'_>) -> Result<Value, ActivityError> {
    let args: Vec<String> = serde_json::from_value(input["args"].clone()).unwrap();
    let child = RunningProgram::for_mcp(ctx)?.spawn(args, |command| {
        command.stdout(Stdio::piped()).process_group(0);
    })?;
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    Ok(json!({"stdout":String::from_utf8(output.stdout).unwrap()}))
}

struct Server {
    child: Child,
    stdin: Option<ChildStdin>,
    replies: Receiver<Value>,
    last: u64,
}

impl Server {
    fn start(program: &Path, configure: impl FnOnce(&mut Command)) -> Self {
        let mut command = Command::new(program);
        command
            .args(["wharfie", "mcp"])
            .env_remove("WHARFIE_DATA_ROOT")
            .env_remove("WHARFIE_USAGE")
            .env_remove("WHARFIE_USAGE_DAYS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        configure(&mut command);
        let mut child = command.spawn().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let (tx, replies) = channel();
        thread::spawn(move || {
            for line in lines {
                let _ = tx.send(serde_json::from_str(&line.unwrap()).unwrap());
            }
        });
        Self {
            stdin: child.stdin.take(),
            child,
            replies,
            last: 0,
        }
    }

    fn with_root(program: &Path, root: &Path) -> Self {
        Self::start(program, |command| {
            command.env("WHARFIE_DATA_ROOT", root);
        })
    }

    fn send(&mut self, method: &str, id: Option<u64>, mut params: Value) {
        let meta = &mut params["_meta"];
        meta["io.modelcontextprotocol/protocolVersion"] = json!("2026-07-28");
        meta["io.modelcontextprotocol/clientCapabilities"] = json!({});
        let mut request = json!({"jsonrpc":"2.0", "method":method, "params":params});
        if let Some(id) = id {
            request["id"] = json!(id);
        }
        writeln!(self.stdin.as_mut().unwrap(), "{request}").unwrap();
    }

    fn start_call(&mut self, name: &str, arguments: Value, meta: Value) -> u64 {
        self.last += 1;
        let params = json!({"name":name, "arguments":arguments, "_meta":meta});
        self.send("tools/call", Some(self.last), params);
        self.last
    }

    /// The reply to the last request. Any other one fails the test.
    fn reply(&self) -> Value {
        let mut reply = self.replies.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(reply["id"], self.last, "{reply}");
        reply["result"].take()
    }

    fn call(&mut self, name: &str, arguments: Value) -> Result<Value, String> {
        self.start_call(name, arguments, json!({}));
        let result = self.reply();
        let text = result["content"][0]["text"].as_str().unwrap();
        if result["isError"] == true {
            return Err(text.into());
        }
        Ok(serde_json::from_str(text).unwrap())
    }

    fn put(&mut self, key: &str, page: u64) -> Result<Value, String> {
        self.call("watch", json!({"key":key, "page":page}))
    }

    fn get(&mut self, key: &str) -> Value {
        let status = self.call("watch", json!({"key":key, "do":"get"}));
        status.unwrap()
    }

    /// Cancel a call, and return once the server has read that.
    fn cancel(&mut self, id: u64) {
        self.send("notifications/cancelled", None, json!({"requestId":id}));
        self.last += 1;
        self.send("tools/list", Some(self.last), json!({}));
        assert!(self.reply()["tools"].is_array());
    }

    /// Disconnect. A cancelled call must neither reply nor hold this up.
    fn finish(mut self) {
        self.stdin = None;
        let end = Instant::now() + Duration::from_secs(10);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < end, "the server did not stop");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(self.child.wait().unwrap().success());
        assert!(self.replies.recv().is_err());
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn operate(program: &Path, root: &Path, args: &[&str]) -> Value {
    let mut command = Command::new(program);
    command.arg("wharfie").args(args);
    let output = command.env("WHARFIE_DATA_ROOT", root).output().unwrap();
    assert!(output.status.success(), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

fn job_count(program: &Path, root: &Path) -> usize {
    let jobs = operate(program, root, &["jobs"]);
    jobs["items"].as_array().unwrap().len()
}

fn drive() {
    for (name, test) in [
        ("rootless tools need no store", rootless as fn(&Path)),
        ("usage counts calls without creating runs", usage),
        ("usage observes terminal events once", lifecycle),
        ("usage is optional and shared across transports", transports),
        ("only a declared tool admits jobs", authority),
        (
            "jobs and supervised tools share the app's default store",
            shared_root,
        ),
        ("keys, cancellation and disconnection", admission),
        ("another revision's store refuses jobs", fences),
        ("replacement during a live session", replacement),
    ] {
        let directory = tempfile::tempdir().unwrap();
        // macOS puts temporary directories behind a symbolic link.
        test(&directory.path().canonicalize().unwrap());
        println!("ok: {name}");
    }
}

fn install(directory: &Path) -> PathBuf {
    let program = directory.join("program");
    fs::copy(env::current_exe().unwrap(), &program).unwrap();
    program
}

fn rootless(directory: &Path) {
    let program = install(directory);
    let mut server = Server::start(&program, |command| {
        command.current_dir(directory);
    });
    let peek = server.call("peek", json!({})).unwrap();
    assert_eq!(peek, json!({"client":false, "jobs":false, "intact":true}));
    assert_eq!(server.put("page:1", 1), Err(NOT_QUEUED.into()));
    server.finish();
    // Nothing was created beside the program either.
    assert_eq!(fs::read_dir(directory).unwrap().count(), 1);
}

fn usage(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let mut server = Server::start(&program, |command| {
        command
            .env("WHARFIE_DATA_ROOT", &root)
            .env("WHARFIE_USAGE", "1");
    });
    for name in ["peek", "claim", "peek"] {
        server
            .call(name, json!({"secret":"usage-input-canary"}))
            .unwrap();
    }
    server.finish();
    let report = operate(&program, &root, &["usage", "--since", "7d", "--json"]);
    assert_eq!(report["total"], 3, "{report}");
    assert_eq!(count(&report, "in_process", "success"), 2);
    assert_eq!(count(&report, "supervised", "success"), 1);
    assert!(!report.to_string().contains("usage-input-canary"));
    assert!(!root.join("wharfie/app-handlers.sqlite3").exists());
    check_files(&root);
}

fn count(report: &Value, handler: &str, outcome: &str) -> u64 {
    report["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["handler"] == handler && row["outcome"] == outcome)
        .map(|row| row["count"].as_u64().unwrap())
        .sum()
}

fn check_files(directory: &Path) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o077, 0);
        if path.is_dir() {
            check_files(&path);
        } else {
            let bytes = fs::read(path).unwrap();
            assert!(!bytes.windows(6).any(|b| b == b"canary"));
        }
    }
}

fn lifecycle(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let start = || {
        Server::start(&program, |command| {
            command
                .env("WHARFIE_DATA_ROOT", &root)
                .env("WHARFIE_USAGE", "1")
                .env("HANDLERS_SMALL_QUEUE", "1");
        })
    };
    let mut server = start();
    // One pipelined batch, one active slot and one queued. The third call
    // must be refused while both earlier requests are still outstanding.
    let active = server.start_call("search", json!({"wait":true}), json!({}));
    let queued = server.start_call("search", json!({}), json!({}));
    let refused = server.start_call("search", json!({}), json!({}));
    let reply = server
        .replies
        .recv_timeout(Duration::from_secs(10))
        .unwrap();
    assert_eq!(reply["id"], refused);
    assert_eq!(reply["error"]["code"], -32000);
    server.cancel(queued);
    server.cancel(active);
    server.cancel(active);
    // An explicit retry is another logical call. Empty isn't a failure.
    assert_eq!(server.call("search", json!({})), Ok(json!([])));
    assert!(server.call("search", json!({"hit":42})).is_err());
    assert_eq!(
        server.call("search", json!({"fail":true})),
        Err("usage-error-canary".into())
    );
    assert_eq!(
        server.call("search", json!({"hit":true})),
        Ok(json!(["usage-output-canary"]))
    );
    for name in ["usage-tool-canary", "other-canary"] {
        server.start_call(
            name,
            json!({}),
            json!({"com.example/jobs":"usage-meta-canary"}),
        );
        assert!(server.reply().is_null());
    }
    server.start_call(
        "peek",
        json!({}),
        json!({"com.example/jobs":"usage-meta-canary"}),
    );
    assert_eq!(server.reply()["structuredContent"]["client"], true);
    server.start_call("search", json!({"wait":true}), json!({}));
    server.start_call("search", json!({}), json!({}));
    server.finish();

    let report = operate(&program, &root, &["usage"]);
    assert_eq!(report["total"], 12, "{report}");
    for (outcome, n) in [
        ("success", 3),
        ("tool_error", 1),
        ("validation", 1),
        ("cancelled", 2),
        ("disconnected", 2),
        ("overload", 1),
    ] {
        assert_eq!(count(&report, "in_process", outcome), n, "{outcome}");
    }
    assert_eq!(count(&report, "unknown", "validation"), 2);
    assert!(!report.to_string().contains("canary"));
    assert!(report["coverage_start_ms"].is_number());
    for row in report["rows"].as_array().unwrap() {
        assert!(row["queue_ms"]["p50"].is_number());
        assert!(row["client_ms"]["p95"].is_null());
        assert!(row["signal"].is_null());
        if row["outcome"] == "success" {
            assert!(row["service_ms"]["p95"].is_number());
        }
    }
    check_files(&root);
    // Workflow input is durable by design. Only its admission is counted.
    let mut server = start();
    let receipt = server.call("later", json!({})).unwrap();
    server.finish();
    assert_eq!(receipt["workflowId"], "later");
    let report = operate(&program, &root, &["usage"]);
    assert_eq!(report["total"], 13);
    assert_eq!(count(&report, "workflow_admission", "success"), 1);
}

fn transports(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let report = || operate(&program, &root, &["usage", "--since", "7d", "--json"]);
    let mut disabled = Server::with_root(&program, &root);
    disabled.call("peek", json!({})).unwrap();
    disabled.finish();
    assert_eq!(report()["total"], 0);
    assert!(!root.exists());
    let broken = directory.join("broken");
    fs::write(&broken, "not a directory").unwrap();
    let mut blocked = Server::start(&program, |command| {
        command
            .env("WHARFIE_DATA_ROOT", &broken)
            .env("WHARFIE_USAGE", "1")
            .stderr(Stdio::piped());
    });
    let stderr = blocked.child.stderr.take().unwrap();
    let (tx, warnings) = channel();
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let _ = tx.send(line.unwrap());
        }
    });
    blocked.call("peek", json!({})).unwrap();
    assert!(
        warnings
            .recv_timeout(Duration::from_secs(10))
            .unwrap()
            .contains("dropping samples")
    );
    assert_eq!(fs::read(&broken).unwrap(), b"not a directory");
    fs::remove_file(&broken).unwrap();
    blocked.call("peek", json!({})).unwrap();
    blocked.finish();
    let recovered = operate(&program, &broken, &["usage"]);
    assert_eq!(recovered["total"], 1);
    assert_eq!(recovered["dropped"], 1);
    assert_eq!(recovered["gaps"][0]["dropped"], 1);
    let start = |about: &str| {
        Server::start(&program, |command| {
            command
                .env("WHARFIE_DATA_ROOT", &root)
                .env("WHARFIE_USAGE", "1")
                .env("WHARFIE_USAGE_DAYS", "2")
                .env("HANDLERS_ABOUT", about);
        })
    };
    let servers = [start("Try it."), start("Try it."), start("Rebuilt.")];
    thread::scope(|scope| {
        for mut server in servers {
            scope.spawn(move || {
                for _ in 0..15 {
                    server.call("peek", json!({})).unwrap();
                }
                server.finish();
            });
        }
    });
    let custom = Command::new(&program)
        .args(["--custom", "search", "search", "undeclared-canary"])
        .env("WHARFIE_DATA_ROOT", &root)
        .env("WHARFIE_USAGE", "1")
        .env("WHARFIE_USAGE_DAYS", "2")
        .output()
        .unwrap();
    assert!(custom.status.success() && custom.stdout.is_empty());
    let result = report();
    assert_eq!(result["total"], 48, "{result}");
    assert_eq!(result["retention_days"], 2);
    assert_eq!(result["dropped"], 0);
    assert_eq!(count(&result, "custom", "success"), 2);
    assert_eq!(count(&result, "unknown", "validation"), 1);
    let rows = result["rows"].as_array().unwrap();
    let revisions: std::collections::BTreeSet<_> = rows
        .iter()
        .map(|r| r["revision"].as_str().unwrap())
        .collect();
    assert_eq!(revisions.len(), 2);
    let search = rows.iter().find(|row| row["handler"] == "custom").unwrap();
    assert_eq!(search["signal"], "empty");
    assert_eq!(search["client_ms"]["p95"], 50);
    assert!(search["service_ms"]["p50"].is_null());
    check_files(&root);
    let db = root.join("usage/app-handlers.sqlite3");
    let before = fs::read(&db).unwrap();
    fs::set_permissions(&db, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(report()["rows"], result["rows"]);
    assert_eq!(fs::read(&db).unwrap(), before);
    fs::set_permissions(&db, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        operate(&program, &root, &["usage", "purge"])["purged"],
        true
    );
    assert_eq!(report()["total"], 0);
}

fn shared_root(directory: &Path) {
    let program = install(directory);
    let pin = format!("{:x}", Sha256::digest(fs::read(&program).unwrap()));
    let start = || {
        Server::start(&program, |command| {
            command
                .current_dir(directory)
                .env("HANDLERS_VENDOR_SHA", &pin);
        })
    };
    // A copy of this test program stands in for an already installed vendor.
    let base = directory.join("wharfie/tools/handlers/vendor");
    let vendor = base.join("versions/1/vendor");
    let mut private = fs::DirBuilder::new();
    private.recursive(true).mode(0o700);
    private.create(vendor.parent().unwrap()).unwrap();
    private.create(base.join("home")).unwrap();
    fs::copy(&program, &vendor).unwrap();
    fs::set_permissions(&vendor, fs::Permissions::from_mode(0o500)).unwrap();

    let mut server = start();
    let job = server.put("page:1", 1).unwrap();
    server.finish();
    // Simulate a store created by an older release. A new session must find
    // the existing job and the same private home without creating a new store.
    fs::rename(directory.join("wharfie"), directory.join("rust-demo")).unwrap();
    let mut server = start();
    assert_eq!(server.get("page:1"), job);
    let base = directory.join("rust-demo/tools/handlers/vendor");
    assert_eq!(
        server.call("claim", json!({"vendor":true})),
        Ok(json!({"path":base.join("versions/1/vendor"), "home":base.join("home")}))
    );
    server.finish();
    assert!(!directory.join("wharfie").exists());
}

fn authority(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    // Even an activity that runs where durable attempts do is not one.
    let attempts = root.join("wharfie/attempts");
    let mut private = fs::DirBuilder::new();
    private.recursive(true).mode(0o700);
    private.create(&attempts).unwrap();
    let mut server = Server::start(&program, |command| {
        command
            .env("WHARFIE_DATA_ROOT", &root)
            .env("TMPDIR", &attempts);
    });
    for committed in [false, true] {
        assert_eq!(server.call("claim", json!({})), Ok(json!([false, false])));
        let forged = json!({
            "jobs":true, "inProcess":true, "mcpTool":"watch", "mcpClient":{"jobs":true},
            "com.example/jobs":true
        });
        server.start_call("peek", json!({"jobs":true}), forged);
        let peek = &server.reply()["structuredContent"];
        assert_eq!(peek["client"], true);
        assert_eq!(peek["jobs"], false);
        assert_eq!(
            root.join("wharfie/app-handlers.sqlite3").exists(),
            committed
        );
        server.put("page:1", 1).unwrap();
    }
    server.finish();
    assert_eq!(job_count(&program, &root), 1);
}

fn admission(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let mut server = Server::with_root(&program, &root);
    let first = server.put("page:1", 1).unwrap();
    assert_eq!(first["activityId"], "read");
    assert_eq!(server.put("page:1", 1), Ok(first.clone()));
    assert_eq!(server.put("page:1", 2), Err(NOT_QUEUED.into()));
    assert_eq!(server.get("page:1"), first);
    assert_eq!(job_count(&program, &root), 1);

    let version = operate(&program, &root, &["admission", "status"])["version"].to_string();
    let paused = operate(
        &program,
        &root,
        &["admission", "pause", "--if-version", &version],
    );
    assert_eq!(server.put("page:2", 2), Err(NOT_QUEUED.into()));
    assert_eq!(server.put("page:1", 1), Ok(first.clone()));
    let version = paused["version"].to_string();
    operate(
        &program,
        &root,
        &["admission", "resume", "--if-version", &version],
    );

    // While another writer holds the store, a call can still be cancelled,
    // or lose its client, without a late admission afterwards.
    let store = Connection::open(root.join("wharfie/app-handlers.sqlite3")).unwrap();
    store.execute_batch("BEGIN IMMEDIATE").unwrap();
    let blocked = json!({"key":"cancelled", "page":3});
    let id = server.start_call("watch", blocked, json!({}));
    thread::sleep(Duration::from_millis(300));
    server.cancel(id);
    store.execute_batch("COMMIT").unwrap();
    assert_eq!(server.get("cancelled"), Value::Null);
    store.execute_batch("BEGIN IMMEDIATE").unwrap();
    server.start_call("watch", json!({"key":"gone", "page":4}), json!({}));
    thread::sleep(Duration::from_millis(300));
    server.finish();
    store.execute_batch("COMMIT").unwrap();
    assert_eq!(job_count(&program, &root), 1);

    // Once committed, a job survives a client that never saw the reply.
    let mut server = Server::with_root(&program, &root);
    let held = json!({"key":"kept", "page":5, "hold":true});
    server.start_call("watch", held, json!({}));
    let end = Instant::now() + Duration::from_secs(30);
    while job_count(&program, &root) != 2 {
        assert!(Instant::now() < end, "the job was not admitted");
    }
    server.finish();
    let mut server = Server::with_root(&program, &root);
    let kept = server.get("kept");
    assert_eq!(kept["removed"], false);
    assert_eq!(server.put("kept", 5), Ok(kept));
    let removed = server.call("watch", json!({"key":"kept", "do":"remove"}));
    assert_eq!(removed.unwrap()["removed"], true);
    server.finish();
    assert_eq!(job_count(&program, &root), 2);
}

fn fences(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let mut other = Server::start(&program, |command| {
        command
            .env("WHARFIE_DATA_ROOT", &root)
            .env("HANDLERS_ABOUT", "Another revision.");
    });
    other.put("page:1", 1).unwrap();
    let mut server = Server::with_root(&program, &root);
    for (key, page) in [("page:1", 1), ("page:2", 2)] {
        assert_eq!(server.put(key, page), Err(NOT_QUEUED.into()));
        for action in ["get", "remove"] {
            let refused = server.call("watch", json!({"key":key, "do":action}));
            assert_eq!(refused, Err(NOT_QUEUED.into()));
        }
    }
    assert_eq!(other.get("page:1")["removed"], false);
    assert_eq!(other.get("page:2"), Value::Null);
    server.finish();
    other.finish();
}

fn replacement(directory: &Path) {
    let program = install(directory);
    let root = directory.join("data");
    let echo = json!({"args":["--echo", "", "two words"]});
    let echoed = json!({"stdout":"[\"--echo\",\"\",\"two words\"]\n"});
    let mut server = Server::with_root(&program, &root);
    let first = server.put("page:1", 1).unwrap();
    assert_eq!(server.call("launch", echo.clone()), Ok(echoed.clone()));
    // The operator is part of the same CLI.
    let listed = server.call("launch", json!({"args":["wharfie", "jobs"]}));
    let listed = listed.unwrap()["stdout"].as_str().unwrap().to_owned();
    assert!(listed.contains(first["id"].as_str().unwrap()));

    // An upgrade renames another file into place. This one tells on itself.
    let original = directory.join("original");
    fs::copy(&program, &original).unwrap();
    let ran = directory.join("ran");
    let next = directory.join("next");
    fs::write(
        &next,
        format!("#!/bin/sh\necho \"$@\" >> '{}'\n", ran.display()),
    )
    .unwrap();
    fs::set_permissions(&next, fs::Permissions::from_mode(0o700)).unwrap();
    fs::rename(&next, &program).unwrap();

    let peek = server.call("peek", json!({})).unwrap();
    assert_eq!(peek["intact"], PINNED);
    assert_eq!(server.get("page:1"), first);
    let refused = |result: Result<Value, String>| match result {
        Err(error) => assert_eq!((error.as_str(), PINNED), (RECONNECT, false)),
        Ok(_) if PINNED => (),
        Ok(value) => panic!("unexpected success after replacement: {value}"),
    };
    refused(server.put("page:2", 2));
    refused(server.call("launch", echo.clone()));
    refused(server.call("claim", json!({})));
    assert_eq!(server.get("page:2").is_null(), !PINNED);
    let removed = server.call("watch", json!({"key":"page:1", "do":"remove"}));
    assert_eq!(removed.unwrap()["removed"], true);
    let replace = json!({"key":"page:1","do":"replace","generation":1,"page":3});
    refused(server.call("watch", replace.clone()));
    assert_eq!(server.get("page:1")["removed"], !PINNED);
    assert!(!ran.exists(), "the replacement was started");

    // The same bytes are the same revision, so the session carries on.
    fs::rename(&original, &program).unwrap();
    let next = server.call("watch", replace.clone()).unwrap();
    assert_eq!(next["generation"], 2);
    assert_eq!(server.call("watch", replace), Ok(next));
    server.put("page:2", 2).unwrap();
    assert_eq!(server.call("launch", echo), Ok(echoed));
    server.finish();
    assert_eq!(job_count(&program, &root), 3);
}
