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
