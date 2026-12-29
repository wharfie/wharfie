use super::*;
use std::{
    env,
    io::Write,
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    time::{Duration, Instant},
};
use wharfie_app::{ActivityError, App, McpError};

// Run the real server in a disposable process: it takes over stdio and the
// panic hook. Neither the handler nor a child it launches owns the transport.
fn probe() -> Result<()> {
    let started = AtomicBool::new(false);
    let app = App::new().mcp_tool("probe", move |input: Value, ctx| {
        if input["wait"] == true {
            started.store(true, Ordering::Release);
            while !ctx.is_cancelled() {
                thread::sleep(Duration::from_millis(5));
            }
            eprintln!("sibling cancelled");
            return Ok::<_, ActivityError>(());
        }
        while !started.load(Ordering::Acquire) {
            thread::yield_now();
        }
        println!("mcp-private-handler-output");
        assert!(
            Command::new("/bin/echo")
                .arg("mcp-private-child-output")
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(io::stdin().read(&mut [0]).unwrap(), 0);
        eprintln!("stdin closed");
        panic!("mcp-private-panic-payload");
    });
    let manifest = json!({
        "kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"probe"},
        "mcp":{"tools":{"probe":{
            "description":"Probe", "inputSchema":{"type":"object"}, "inProcess":true
        }}}
    });
    let host = Native::open(&app, &manifest.to_string())?;
    let result = serve(&host, app.mcp_tools());
    warning::flush();
    result.map(|_| ())
}

#[test]
fn panic_stops_siblings_without_exposing_stdio_or_payloads() -> Result<()> {
    const CHILD: &str = "WHARFIE_MCP_PANIC_TEST";
    if env::var_os(CHILD).is_some() {
        return probe();
    }
    let mut child = Command::new(env::current_exe()?)
        .args([
            "--exact",
            "native::mcp::tests::panic_stops_siblings_without_exposing_stdio_or_payloads",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("RUST_BACKTRACE", "1")
        .env("RUST_LIB_BACKTRACE", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // Keep stdin open: the panic itself must end the session.
    let mut stdin = child.stdin.take().unwrap();
    for id in [1, 2] {
        let request = json!({
            "jsonrpc":"2.0", "method":"tools/call", "id":id,
            "params":{"name":"probe", "arguments":{"wait":id==1}, "_meta":{
                "io.modelcontextprotocol/protocolVersion":STATELESS,
                "io.modelcontextprotocol/clientCapabilities":{}
            }}
        });
        writeln!(stdin, "{request}")?;
    }
    let end = Instant::now() + Duration::from_secs(15);
    while child.try_wait()?.is_none() {
        if Instant::now() >= end {
            child.kill()?;
            child.wait()?;
            anyhow::bail!("panic did not stop the server");
        }
        thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output()?;
    assert!(!output.status.success());
    let stdout = String::from_utf8(output.stdout)?;
    let stderr = String::from_utf8(output.stderr)?;
    assert!(!stdout.contains("mcp-private-") && !stdout.contains("jsonrpc"));
    assert!(!stderr.contains("mcp-private-"));
    assert!(stderr.contains("stdin closed"));
    assert!(stderr.contains("sibling cancelled"));
    assert!(stderr.contains("MCP tool probe panicked"));
    Ok(())
}

/// One disposable server for the fixture below, with its own `mcp` limits.
struct Server {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: io::BufReader<ChildStdout>,
    legacy: bool,
    // Dropping this disarms the timer that stops a server which hangs.
    _finished: mpsc::Sender<()>,
}

impl Server {
    /// Return `None` in the child, after it has served until its input ended.
    fn start(test: &str, limits: Value, root: Option<&Path>) -> Result<Option<Self>> {
        const LIMITS: &str = "WHARFIE_MCP_TEST_LIMITS";
        if let Some(limits) = env::var_os(LIMITS) {
            fixture(serde_json::from_slice(limits.as_encoded_bytes())?)?;
            return Ok(None);
        }
        let name = format!("native::mcp::tests::{test}");
        let mut command = Command::new(env::current_exe()?);
        command
            .args(["--exact", &name, "--nocapture"])
            .env(LIMITS, limits.to_string())
            .env_remove("WHARFIE_DATA_ROOT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(root) = root {
            command.env("WHARFIE_DATA_ROOT", root);
        }
        let mut child = command.spawn()?;
        let pid = rustix::process::Pid::from_child(&child);
        let (finished, timer) = mpsc::channel();
        thread::spawn(move || {
            let limit = Duration::from_secs(60);
            if timer.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
            }
        });
        Ok(Some(Self {
            stdin: child.stdin.take(),
            stdout: io::BufReader::new(child.stdout.take().unwrap()),
            child,
            legacy: false,
            _finished: finished,
        }))
    }

    fn send(&mut self, id: Option<Value>, method: &str, mut params: Value) -> Result<()> {
        if !self.legacy {
            params["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion":STATELESS,
                "io.modelcontextprotocol/clientCapabilities":{}
            });
        }
        let mut message = json!({"jsonrpc":"2.0", "method":method, "params":params});
        if let Some(id) = id {
            message["id"] = id;
        }
        Ok(writeln!(self.stdin.as_mut().unwrap(), "{message}")?)
    }

    fn call(&mut self, id: impl Into<Value>, name: &str, arguments: Value) -> Result<()> {
        let params = json!({"name":name, "arguments":arguments});
        self.send(Some(id.into()), "tools/call", params)
    }

    fn cancel(&mut self, id: impl Into<Value>) -> Result<()> {
        let params = json!({"requestId":id.into()});
        self.send(None, "notifications/cancelled", params)
    }

    /// The next reply, or nothing once the server has closed its output.
    fn read(&mut self) -> Result<Option<Value>> {
        loop {
            let mut line = String::new();
            if self.stdout.read_line(&mut line)? == 0 {
                return Ok(None);
            }
            // The test harness may start a line before the server takes over.
            if let Some(start) = line.find('{') {
                return Ok(Some(serde_json::from_str(&line[start..])?));
            }
        }
    }

    fn reply(&mut self, id: impl Into<Value>) -> Result<Value> {
        let reply = self.read()?.context("the server stopped")?;
        assert_eq!(reply["id"], id.into(), "{reply}");
        Ok(reply)
    }

    fn initialize(&mut self) -> Result<Value> {
        self.legacy = true;
        let params = json!({
            "protocolVersion":LATEST_LEGACY, "capabilities":{},
            "clientInfo":{"name":"test","version":"1"}
        });
        self.send(Some("init".into()), "initialize", params)?;
        let mut reply = self.reply("init")?;
        self.send(None, "notifications/initialized", json!({}))?;
        Ok(reply["result"].take())
    }

    /// Disconnect, and return stderr after a clean exit without more replies.
    fn close(mut self) -> Result<String> {
        drop(self.stdin.take());
        assert_eq!(self.read()?, None);
        let mut stderr = String::new();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)?;
        assert!(self.child.wait()?.success(), "{stderr}");
        Ok(stderr)
    }
}

fn fixture(limits: Value) -> Result<()> {
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let app = App::new()
        .mcp_tool("hold", |_: Value, ctx| {
            while !ctx.is_cancelled() {
                thread::sleep(Duration::from_millis(5));
            }
            ctx.checkpoint()
        })
        .mcp_tool("Count.calls_v2", move |_: Value, _| {
            Ok::<_, ActivityError>(calls.fetch_add(1, Ordering::Relaxed) + 1)
        })
        .mcp_tool("large_result", |_: Value, _| {
            Ok::<_, ActivityError>(json!({"text":"x".repeat(900 * 1024)}))
        })
        .mcp_tool_with_public_errors("fail_with", |input: Value, _| {
            Err::<(), _>(match input["text"].as_str() {
                Some(text) => McpError::public(text),
                None => ActivityError::new(input["code"].as_str().unwrap(), "private").into(),
            })
        });
    let tool = |fields: Value| {
        let mut tool = json!({"description":"Test", "inputSchema":{"type":"object"}});
        tool.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        tool
    };
    let mut mcp = json!({
        "instructions": "Hold first.\nThen count.",
        "tools": {
            "hold": tool(json!({
                "inProcess":true, "title":"Hold a slot", "annotations":{"readOnlyHint":true}
            })),
            "Count.calls_v2": tool(json!({"inProcess":true})),
            "large_result": tool(json!({"inProcess":true})),
            "fail_with": tool(json!({"inProcess":true, "publicErrors":{"known":"Known."}})),
            "Start_work.v2": tool(json!({"workflow":"work"}))
        }
    });
    mcp.as_object_mut()
        .unwrap()
        .extend(limits.as_object().unwrap().clone());
    let manifest = json!({
        "kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"fixture"},
        "workflows":{"work":{"steps":[{"id":"pause","kind":"timer","delayMs":1000}]}},
        "mcp":mcp
    });
    let host = Native::open(&app, &manifest.to_string())?;
    host.manifest.check_mcp_tools(app.mcp_tools().names())?;
    let result = serve(&host, app.mcp_tools());
    warning::flush();
    result.map(|_| ())
}

fn queue() -> Result<()> {
    let app = App::new();
    let manifest = json!({
        "kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"queue"},
        "workflows":{"wait":{"steps":[{"id":"later","kind":"timer","delayMs":60000}]}},
        "mcp":{"tools":{"queue":{
            "description":"Queue", "inputSchema":{"type":"object"}, "workflow":"wait"
        }}}
    });
    let mut host = Native::open(&app, &manifest.to_string())?;
    host.default_data_root = Some(Arc::new(|| {
        let root = env::var_os("QUEUE_ROOT").context("private-reason")?;
        Ok(root.into())
    }));
    let result = serve(&host, app.mcp_tools());
    warning::flush();
    result.map(|_| ())
}

const COUNT: &str = "Count.calls_v2";

#[test]
fn a_bounded_queue_waits_for_slots_and_never_starts_a_cancelled_call() -> Result<()> {
    let Some(mut server) = Server::start(
        "a_bounded_queue_waits_for_slots_and_never_starts_a_cancelled_call",
        json!({"concurrency":2, "queue":2}),
        None,
    )?
    else {
        return Ok(());
    };
    server.call(1, "hold", json!({}))?;
    server.call("1", "hold", json!({}))?;
    server.call(2, COUNT, json!({}))?;
    server.call(3, COUNT, json!({}))?;
    // Every slot and queue place is taken, yet the server still answers.
    server.call(4, COUNT, json!({}))?;
    assert_eq!(server.reply(4)?["error"]["code"], -32000);
    for (active_or_queued, method) in [(1, "tools/call"), (3, "tools/call"), (3, "tools/list")] {
        let params = json!({"name":COUNT});
        server.send(Some(active_or_queued.into()), method, params)?;
        let error = &server.reply(active_or_queued)?["error"];
        assert_eq!(error["message"], "Duplicate request ID.");
    }
    server.send(Some(5.into()), "tools/list", json!({}))?;
    assert!(server.reply(5)?["result"]["tools"].is_array());

    // A cancelled call leaves the queue at once, along with its ID.
    server.cancel(2)?;
    server.call(2, COUNT, json!({"again":true}))?;
    server.cancel(1)?;
    for (id, count) in [(3, "1"), (2, "2")] {
        assert_eq!(server.reply(id)?["result"]["content"][0]["text"], count);
    }

    // Disconnecting cancels active calls and drops the one behind them.
    server.call(6, "hold", json!({}))?;
    server.call(7, COUNT, json!({}))?;
    server.close()?;
    Ok(())
}

#[test]
fn a_queue_of_large_results_waits_for_a_slow_client() -> Result<()> {
    let Some(mut server) = Server::start(
        "a_queue_of_large_results_waits_for_a_slow_client",
        json!({"concurrency":2}),
        None,
    )?
    else {
        return Ok(());
    };
    // Together these replies need several times the space for two calls.
    for id in 0..30 {
        server.call(id, "large_result", json!({}))?;
    }
    thread::sleep(Duration::from_millis(500));
    let mut replies = std::collections::BTreeSet::new();
    for _ in 0..30 {
        let reply = server.read()?.context("the server stopped")?;
        let text = reply["result"]["structuredContent"]["text"].as_str();
        assert_eq!(text.map(str::len), Some(900 * 1024));
        replies.insert(reply["id"].as_i64());
    }
    assert_eq!(replies.len(), 30);
    server.close()?;
    Ok(())
}

#[test]
fn only_explicit_public_text_within_its_limits_reaches_the_client() -> Result<()> {
    let Some(mut server) = Server::start(
        "only_explicit_public_text_within_its_limits_reaches_the_client",
        json!({}),
        None,
    )?
    else {
        return Ok(());
    };
    let longest = "é".repeat(256);
    for _ in [STATELESS, LATEST_LEGACY] {
        for (input, expected) in [
            (json!({"text":"No page 13."}), "No page 13."),
            (json!({"text":longest}), &longest),
            (json!({"text":format!("{longest}private")}), "Tool failed."),
            (json!({"text":"a\nprivate"}), "Tool failed."),
            (json!({"text":"private\u{1b}[2J"}), "Tool failed."),
            (json!({"text":" private"}), "Tool failed."),
            (json!({"text":""}), "Tool failed."),
            (json!({"code":"known"}), "Known."),
            (json!({"code":"unknown"}), "Tool failed."),
        ] {
            server.call(1, "fail_with", input)?;
            let result = server.reply(1)?["result"].take();
            assert_eq!(result["content"], json!([{"type":"text","text":expected}]));
            assert_eq!(result["isError"], true);
            assert_eq!(result.get("structuredContent"), None);
        }
        if !server.legacy {
            server.initialize()?;
        }
    }
    let stderr = server.close()?;
    assert!(stderr.contains("MCP tool \"fail_with\" returned a public error that is not"));
    assert!(!stderr.contains("private"));
    Ok(())
}

#[test]
fn both_protocols_describe_the_server_and_start_a_workflow_by_its_public_name() -> Result<()> {
    let root = tempfile::tempdir()?;
    let Some(mut server) = Server::start(
        "both_protocols_describe_the_server_and_start_a_workflow_by_its_public_name",
        json!({}),
        Some(root.path()),
    )?
    else {
        return Ok(());
    };
    server.send(Some(1.into()), "server/discover", json!({}))?;
    let discovery = server.reply(1)?["result"].take();
    for legacy in [false, true] {
        let description = if legacy {
            server.initialize()?
        } else {
            discovery.clone()
        };
        assert_eq!(description["instructions"], "Hold first.\nThen count.");
        server.send(Some(2.into()), "tools/list", json!({}))?;
        let list = server.reply(2)?["result"]["tools"].take();
        let hold = list
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "hold");
        assert_eq!(
            hold,
            Some(&json!({
                "name":"hold", "title":"Hold a slot", "description":"Test",
                "inputSchema":{"type":"object"}, "annotations":{"readOnlyHint":true}
            }))
        );
        server.call(3, "Start_work.v2", json!({}))?;
        let receipt = server.reply(3)?["result"]["structuredContent"].take();
        assert_eq!(receipt["workflowId"], "work");
        // Names are exact: there is no folding or prefix match.
        server.call(4, "start_work.v2", json!({}))?;
        assert_eq!(server.reply(4)?["error"]["code"], -32602);
    }
    server.close()?;
    Ok(())
}

#[test]
fn workflow_tools_use_the_same_data_root_as_the_operator() -> Result<()> {
    const CHILD: &str = "WHARFIE_MCP_QUEUE_TEST";
    if env::var_os(CHILD).is_some() {
        return queue();
    }
    let call = json!({
        "jsonrpc":"2.0", "method":"tools/call", "id":1,
        "params":{"name":"queue", "arguments":{}, "_meta":{
            "io.modelcontextprotocol/protocolVersion":STATELESS,
            "io.modelcontextprotocol/clientCapabilities":{}
        }}
    });
    let scratch = tempfile::tempdir()?;
    let [set, default] = ["set", "default"].map(|name| scratch.path().join(name));
    for (setting, own, expected) in [
        (Some(set.as_path()), Some(&default), Some(&set)),
        (Some("".as_ref()), Some(&default), Some(&default)),
        (None, Some(&default), Some(&default)),
        (None, None, None),
    ] {
        let mut child = Command::new(env::current_exe()?);
        child
            .args([
                "--exact",
                "native::mcp::tests::workflow_tools_use_the_same_data_root_as_the_operator",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env_remove("WHARFIE_DATA_ROOT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(root) = setting {
            child.env("WHARFIE_DATA_ROOT", root);
        }
        if let Some(root) = own {
            child.env("QUEUE_ROOT", root);
        }
        let mut child = child.spawn()?;
        let mut stdin = child.stdin.take().unwrap();
        let mut replies = io::BufReader::new(child.stdout.take().unwrap()).lines();
        writeln!(stdin, "{call}")?;
        // The test harness prints lines of its own first.
        let reply: Value = loop {
            let line = replies.next().context("no reply")??;
            if let Some(json) = line.find("{\"").map(|start| &line[start..]) {
                break serde_json::from_str(json)?;
            }
        };
        drop(stdin);
        for line in replies {
            line?;
        }
        let output = child.wait_with_output()?;
        assert!(output.status.success(), "{output:?}");
        let reason = String::from_utf8(output.stderr)?.contains("private-reason");
        let result = &reply["result"];
        if let Some(root) = expected {
            assert_eq!(
                result["structuredContent"]["runStatus"], "RUNNING",
                "{reply}"
            );
            assert!(root.join("wharfie/app-queue.sqlite3").is_file());
            std::fs::remove_dir_all(root)?;
        } else {
            assert_eq!(result["isError"], true);
            assert!(
                reply.to_string().contains("Set WHARFIE_DATA_ROOT"),
                "{reply}"
            );
            assert!(reason && !reply.to_string().contains("private-reason"));
        }
        assert_eq!(std::fs::read_dir(scratch.path())?.count(), 0);
    }
    Ok(())
}
