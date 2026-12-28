use super::*;
use std::{
    env,
    io::Write,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use wharfie_app::{ActivityError, App};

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
