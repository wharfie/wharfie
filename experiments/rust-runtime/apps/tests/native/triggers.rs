//! Schedules and webhooks of the real program. What a schedule decides at a
//! given time has tests in the library, where they can set the clock.
use crate::{
    TRIGGERED, TRIGGERED_V2,
    support::{Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::Command,
    thread,
    time::{Duration, Instant},
};

const TOKEN: &str = "alerts-0123456789abcdefghijklmnop";
const OTHER: &str = "approvals-0123456789abcdefghijkl==";
const DAY: i64 = 86_400_000;

/// A worker that listens on its own port.
struct Hooks {
    app: Sandbox,
    port: u16,
}

impl Hooks {
    fn new() -> Result<Self> {
        // Nothing else asks for this port again so soon.
        let port = TcpListener::bind("127.0.0.1:0")?.local_addr()?.port();
        Ok(Self {
            app: Sandbox::new(TRIGGERED)?,
            port,
        })
    }

    fn command(&self, options: &[&str]) -> Command {
        self.configured(self.app.command(&["worker"]), options)
    }

    fn configured(&self, mut command: Command, options: &[&str]) -> Command {
        command
            .args(options)
            .env("WHARFIE_WEBHOOK_PORT", self.port.to_string())
            .env("WHARFIE_WEBHOOK_TOKEN_ALERTS", TOKEN)
            .env("WHARFIE_WEBHOOK_TOKEN_APPROVALS", OTHER);
        command
    }

    fn worker(&self, options: &[&str]) -> Result<Resident> {
        let (worker, status) = running(self.command(options))?;
        assert_eq!(status["webhooks"], format!("127.0.0.1:{}", self.port));
        Ok(worker)
    }

    fn connect(&self) -> Result<TcpStream> {
        let socket = TcpStream::connect(("127.0.0.1", self.port))?;
        socket.set_read_timeout(Some(Duration::from_secs(20)))?;
        Ok(socket)
    }

    /// Send these bytes and return the status, the head and the body.
    fn send(&self, request: &str) -> Result<(u16, String, String)> {
        let mut socket = self.connect()?;
        socket.write_all(request.as_bytes())?;
        response(socket)
    }

    fn post(&self, body: &str) -> Result<(u16, Value)> {
        let (status, _, body) = self.send(&alert(body))?;
        Ok((status, serde_json::from_str(&body).unwrap_or_default()))
    }
}

/// Start a worker and wait until it says that it is running.
fn running(mut command: Command) -> Result<(Resident, Value)> {
    let mut worker = Resident(command.spawn()?);
    let mut line = String::new();
    // The worker has more to say when it stops, so leave the pipe open.
    let stdout = worker.0.stdout.as_mut().context("stdout")?;
    BufReader::new(stdout).read_line(&mut line)?;
    if line.is_empty() {
        let mut error = String::new();
        let stderr = worker.0.stderr.as_mut().context("stderr")?;
        stderr.read_to_string(&mut error)?;
        anyhow::bail!("the worker did not start: {error}");
    }
    let status: Value = serde_json::from_str(&line)?;
    assert_eq!(status["status"], "RUNNING");
    Ok((worker, status))
}

/// Start a worker that must stop by itself without ever running, and return
/// what it says. One that does start would otherwise wait for work forever.
fn refusal(mut command: Command) -> Result<String> {
    let mut worker = Resident(command.spawn()?);
    let status = worker.exit()?;
    let mut said = (String::new(), String::new());
    let Resident(child) = &mut worker;
    let stdout = child.stdout.as_mut().context("stdout")?;
    stdout.read_to_string(&mut said.0)?;
    let stderr = child.stderr.as_mut().context("stderr")?;
    stderr.read_to_string(&mut said.1)?;
    ensure!(
        !status.success() && said.0.is_empty(),
        "{status}: {}",
        said.0
    );
    Ok(said.1)
}

fn response(mut socket: impl Read) -> Result<(u16, String, String)> {
    let mut text = String::new();
    socket.read_to_string(&mut text)?;
    let (head, body) = text.split_once("\r\n\r\n").context("no response")?;
    let status = head.split(' ').nth(1).context("no status")?.parse()?;
    Ok((status, head.to_owned(), body.to_owned()))
}

/// A request that the `alerts` webhook accepts if `body` is right.
fn alert(body: &str) -> String {
    format!(
        "POST /hooks/alerts HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn paused_service_recovers_without_admitting_new_deliveries() -> Result<()> {
    let hooks = Hooks::new()?;
    let app = &hooks.app;
    let start = || running(hooks.configured(app.command(&["service", "run"]), &[]));
    let (mut first, _) = start()?;
    let body = r#"{"event_id":"before"}"#;
    let (code, receipt) = hooks.post(body)?;
    assert_eq!(code, 202);
    let name = receipt["name"].as_str().context("run name")?;
    app.until(name, "COMPLETED")?;
    app.call(&["admission", "pause", "--if-version", "0"])?;
    first.crash()?;
    let (second, status) = start()?;
    assert_eq!(status["epoch"], 2);
    assert_eq!(hooks.post(body)?, (202, receipt.clone()));
    let next = r#"{"event_id":"next"}"#;
    assert_eq!(hooks.post(next)?.0, 503);
    assert_eq!(app.call(&["trigger-status"])?["webhooks"][0]["started"], 1);
    app.call(&["admission", "resume", "--if-version", "1"])?;
    let (code, accepted) = hooks.post(next)?;
    assert_eq!(code, 202);
    app.until(accepted["name"].as_str().context("next name")?, "COMPLETED")?;
    assert_eq!(app.call(&["trigger-status"])?["webhooks"][0]["started"], 2);
    app.drain(second, "2")?;
    assert!(hooks.connect().is_err());
    Ok(())
}

#[test]
fn a_delivery_runs_once_despite_repeats_crashes_and_a_takeover() -> Result<()> {
    let hooks = Hooks::new()?;
    let app = &hooks.app;
    let mut first = hooks.worker(&[])?;
    let body = r#"{"event_id":"evt-1","amount":1.0,"nested":{"é":[null]}}"#;
    let (status, started) = hooks.post(body)?;
    assert_eq!(status, 202);
    let name = started["name"].as_str().context("name")?;
    let run = app.until(name, "COMPLETED")?;
    assert_eq!(run["runId"], started["runId"]);
    assert_eq!(run["workflowId"], "report");
    let output = json!({"event_id": "evt-1", "amount": 1, "nested": {"é": [null]}});
    assert_eq!(app.output(name)?, output);

    let changed = body.replace("1.0", "2");
    assert_eq!(hooks.post(body)?, (202, started.clone()));
    assert_eq!(hooks.post(&changed)?.0, 409);
    first.crash()?;
    assert!(hooks.connect().is_err());

    // The store still names the first worker, so this needs a decision.
    let error = refusal(hooks.command(&[]))?;
    assert!(error.contains("stale takeover"), "{error}");
    let second = hooks.worker(&["--takeover", "1"])?;
    assert_eq!(hooks.post(body)?, (202, started.clone()));
    assert_eq!(hooks.post(&changed)?.0, 409);
    let hook = &app.call(&["trigger-status"])?["webhooks"][0];
    assert_eq!(
        (&hook["webhookId"], &hook["started"]),
        (&json!("alerts"), &json!(1))
    );
    assert_eq!(hook["latest"]["name"], name);

    // An operator can't take a delivery's place, but can use its run.
    let (_, error) = app.refused(&[
        "start",
        "--name",
        name,
        "--workflow",
        "report",
        "--input",
        &output.to_string(),
    ])?;
    assert!(error.contains("reserved"), "{error}");
    app.drain(second, "2")?;
    // Neither a token nor an input is in what the programs print.
    let status = app.call(&["trigger-status"])?.to_string();
    assert!(!status.contains("evt-1"));
    let store = fs::read(app.path("wharfie/app-triggered.sqlite3"))?;
    assert!(!store.windows(TOKEN.len()).any(|t| t == TOKEN.as_bytes()));
    Ok(())
}

#[test]
fn only_an_authenticated_and_unambiguous_request_starts_anything() -> Result<()> {
    let hooks = Hooks::new()?;
    let worker = hooks.worker(&[])?;
    let valid = alert(r#"{"event_id":"a"}"#);
    let without = |line: &str| {
        let line = valid.lines().find(|other| other.starts_with(line));
        valid.replace(&format!("{}\r\n", line.expect("a header")), "")
    };
    let with = |from: &str, to: &str| {
        assert!(valid.contains(from), "{from}");
        valid.replace(from, to)
    };
    let large = format!(r#"{{"event_id":"{}"}}"#, "x".repeat(64 * 1024));
    for (reason, request, status) in [
        ("another path", with("/alerts", "/other"), 404),
        ("a query", with("/alerts", "/alerts?a=1"), 404),
        ("a method", with("POST", "GET"), 405),
        ("no token", without("Authorization"), 401),
        ("a wrong token", with(TOKEN, &TOKEN.to_uppercase()), 401),
        ("a longer token", with(TOKEN, &format!("{TOKEN}x")), 401),
        ("another hook's token", with(TOKEN, OTHER), 401),
        ("another scheme", with("Bearer", "Basic"), 401),
        (
            "two tokens",
            with("Host:", &format!("Authorization: Bearer {TOKEN}\r\nHost:")),
            401,
        ),
        ("no type", without("Content-Type"), 415),
        ("another type", with("application/json", "text/plain"), 415),
        (
            "another charset",
            with("application/json", "application/json; charset=latin1"),
            415,
        ),
        (
            "an encoding",
            with("Host:", "Content-Encoding: gzip\r\nHost:"),
            415,
        ),
        ("a large body", alert(&large), 413),
        ("no host", without("Host"), 400),
        ("no length", without("Content-Length"), 400),
        (
            "two framings",
            with("Host:", "Transfer-Encoding: chunked\r\nHost:"),
            400,
        ),
        ("no ID", alert(r#"{"other":"a"}"#), 400),
        ("a numeric ID", alert(r#"{"event_id":1}"#), 400),
        ("an empty ID", alert(r#"{"event_id":""}"#), 400),
        ("a space in the ID", alert(r#"{"event_id":"a b"}"#), 400),
        ("an array", alert(r#"["event_id"]"#), 400),
        ("not JSON", alert("event_id=a"), 400),
        (
            "a repeated key",
            alert(r#"{"event_id":"a","event_id":"b"}"#),
            400,
        ),
        (
            "an unsafe integer",
            alert(r#"{"event_id":"a","n":9007199254740993}"#),
            400,
        ),
        (
            "an expectation",
            with("Host:", "Expect: a-miracle\r\nHost:"),
            417,
        ),
        (
            "a large head",
            with("Host:", &format!("A: {}\r\nHost:", "a".repeat(9000))),
            431,
        ),
        ("not HTTP", "event_id=a\r\n\r\n".into(), 400),
    ] {
        let (answer, head, body) = hooks.send(&request).context(reason)?;
        assert_eq!(answer, status, "{reason}: {head}");
        assert_eq!(body, "", "{reason}");
        assert!(head.contains("\r\nConnection: close"), "{reason}");
        assert_eq!(head.contains("WWW-Authenticate"), status == 401, "{reason}");
        assert_eq!(head.contains("Allow: POST"), status == 405, "{reason}");
    }
    let status = hooks.app.call(&["trigger-status"])?;
    assert_eq!(status["webhooks"], json!([]), "a refused request started");

    // The ways to send the same delivery all lead to one run.
    let (status, started) = hooks.post(r#"{"event_id":"a"}"#)?;
    assert_eq!(status, 202);
    let chunked = without("Content-Length").replace(
        r#"{"event_id":"a"}"#,
        "8\r\n{\"event_\r\n8\r\nid\":\"a\"}\r\n0\r\n\r\n",
    );
    let chunked = chunked.replace("Host:", "Transfer-Encoding: chunked\r\nHost:");
    let spelled = with("Bearer", "bEARER").replace("json", "JSON ; Charset=UTF-8");
    for request in [chunked, spelled] {
        let (status, _, body) = hooks.send(&request)?;
        assert_eq!(status, 202, "{request}");
        assert_eq!(serde_json::from_str::<Value>(&body)?, started);
    }
    // A client may wait for permission before it sends the body.
    let (head, body) = valid.split_once("\r\n\r\n").context("head")?;
    let mut socket = hooks.connect()?;
    write!(socket, "{head}\r\nExpect: 100-continue\r\n\r\n")?;
    let mut interim = [0; 25];
    socket.read_exact(&mut interim)?;
    assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
    socket.write_all(body.as_bytes())?;
    assert_eq!(response(socket)?.0, 202);

    // This webhook takes the delivery ID from a header instead.
    let approve = |headers: &str| {
        hooks.send(&format!(
            "POST /hooks/approvals HTTP/1.1\r\nHost: localhost\r\n\
             Authorization: Bearer {OTHER}\r\nContent-Type: application/json\r\n\
             Content-Length: 1\r\n{headers}\r\n7"
        ))
    };
    assert_eq!(approve("")?.0, 400);
    let key = "Idempotency-Key: a\r\n";
    assert_eq!(approve(&format!("{key}{key}"))?.0, 400);
    let (status, _, body) = approve(key)?;
    assert_eq!(status, 202);
    let approval: Value = serde_json::from_str(&body)?;
    assert_ne!(
        approval["runId"], started["runId"],
        "IDs belong to a webhook"
    );
    let name = approval["name"].as_str().context("name")?;
    hooks.app.until(name, "SIGNAL_WAITING")?;
    hooks.app.drain(worker, "1")
}

#[test]
fn a_takeover_and_a_drain_hand_the_port_over() -> Result<()> {
    let hooks = Hooks::new()?;
    let mut old = hooks.worker(&[])?;
    let (_, before) = hooks.post(r#"{"event_id":"before"}"#)?;
    // The replaced worker is still alive, and has to let go of the port.
    let new = hooks.worker(&["--takeover", "1"])?;
    assert!(!old.exit()?.success());
    assert_eq!(hooks.post(r#"{"event_id":"before"}"#)?, (202, before));
    assert_eq!(hooks.post(r#"{"event_id":"after"}"#)?.0, 202);

    // An idle connection doesn't hold up a drain.
    let mut idle = hooks.connect()?;
    idle.write_all(b"POST /hooks/alerts HTTP/1.1\r\n")?;
    hooks.app.drain(new, "2")?;
    assert!(hooks.connect().is_err());
    let next = hooks.worker(&[])?;
    hooks.app.drain(next, "3")
}

#[test]
fn a_worker_that_cannot_listen_safely_owns_nothing() -> Result<()> {
    let hooks = Hooks::new()?;
    let app = &hooks.app;
    let taken = TcpListener::bind(("127.0.0.1", hooks.port))?;
    let error = refusal(hooks.command(&[]))?;
    assert!(error.contains("for webhooks"), "{error}");
    drop(taken);
    let mut incomplete = hooks.command(&[]);
    incomplete.env_remove("WHARFIE_WEBHOOK_TOKEN_ALERTS");
    let error = refusal(incomplete)?;
    assert!(
        error.contains("set WHARFIE_WEBHOOK_TOKEN_ALERTS"),
        "{error}"
    );
    let mut exposed = hooks.command(&[]);
    exposed.env("WHARFIE_WEBHOOK_HOST", "0.0.0.0");
    let error = refusal(exposed)?;
    assert!(
        error.contains("need WHARFIE_WEBHOOK_TLS_CERT_FILE"),
        "{error}"
    );
    assert!(!error.contains(TOKEN) && !error.contains(OTHER));
    assert!(!app.path("wharfie").exists(), "a store was created");
    // Without a port there is no listener, and nothing else is needed.
    let (worker, status) = running(app.command(&["worker"]))?;
    assert_eq!(status["webhooks"], Value::Null);
    assert!(hooks.connect().is_err());
    app.drain(worker, "1")
}

#[test]
#[ignore = "waits 10 seconds for a port that is never free"]
fn a_takeover_without_a_port_releases_the_store() -> Result<()> {
    let hooks = Hooks::new()?;
    hooks.worker(&[])?.crash()?;
    let _taken = TcpListener::bind(("127.0.0.1", hooks.port))?;
    let error = refusal(hooks.command(&["--takeover", "1"]))?;
    assert!(error.contains("for webhooks"), "{error}");
    let status = hooks.app.call(&["worker-status"])?;
    assert_eq!(
        (&status["status"], &status["epoch"]),
        (&json!("IDLE"), &json!(2))
    );
    Ok(())
}

#[test]
fn idle_connections_are_limited_and_end_with_their_client() -> Result<()> {
    let hooks = Hooks::new()?;
    let worker = hooks.worker(&[])?;
    let mut idle = Vec::new();
    for _ in 0..64 {
        idle.push(hooks.connect()?);
    }
    // Neither a timer nor an operator notices them.
    let name = "beside";
    hooks.app.start(name, "report", json!(1))?;
    hooks.app.until(name, "COMPLETED")?;
    let mut refused = hooks.connect()?;
    let _ = refused.write_all(alert(r#"{"event_id":"a"}"#).as_bytes());
    // Either the end or a reset, depending on what arrived first.
    assert_eq!(refused.read(&mut [0; 1]).unwrap_or(0), 0);
    drop(idle);
    wait(|| {
        Ok(hooks
            .post(r#"{"event_id":"a"}"#)
            .is_ok_and(|(status, _)| status == 202))
    })?;
    hooks.app.drain(worker, "1")
}

#[test]
#[ignore = "waits for the 10-second limit"]
fn a_request_that_never_ends_is_cut_off() -> Result<()> {
    let hooks = Hooks::new()?;
    let worker = hooks.worker(&[])?;
    let started = Instant::now();
    let mut slow = hooks.connect()?;
    slow.write_all(b"POST /hooks/alerts HTTP/1.1\r\nA: ")?;
    // Every byte is progress, but the limit is for the whole head.
    let mut drip = slow.try_clone()?;
    let drip = thread::spawn(move || {
        while drip.write_all(b"a").is_ok() && started.elapsed() < Duration::from_secs(20) {
            thread::sleep(Duration::from_millis(100));
        }
    });
    let mut answer = [0; 12];
    slow.read_exact(&mut answer)?;
    assert_eq!(&answer, b"HTTP/1.1 408");
    let seconds = started.elapsed().as_secs();
    assert!((9..13).contains(&seconds), "{seconds} s");
    drop(slow);
    drip.join().expect("the slow client");
    hooks.app.drain(worker, "1")
}

/// Make a certificate for 127.0.0.1 that is its own authority.
fn certificate(directory: &Path, name: &str) -> Result<()> {
    let config = "[req]\ndistinguished_name=name\nx509_extensions=v3\nprompt=no\n\
                  [name]\nCN=wharfie-test\n[v3]\nsubjectAltName=IP:127.0.0.1\n\
                  basicConstraints=critical,CA:TRUE\n";
    fs::write(directory.join("openssl.cnf"), config)?;
    let output = Command::new("openssl")
        .current_dir(directory)
        .args([
            "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        ])
        .args(["-config", "openssl.cnf"])
        .args(["-keyout", &format!("{name}.key"), "-out"])
        .arg(format!("{name}.pem"))
        .output()
        .context("this test needs openssl")?;
    ensure!(output.status.success(), "{output:?}");
    Ok(())
}

#[test]
fn https_needs_a_certificate_with_its_own_key() -> Result<()> {
    let hooks = Hooks::new()?;
    let directory = tempfile::tempdir()?;
    let file = |name: &str| directory.path().join(name);
    certificate(directory.path(), "one")?;
    certificate(directory.path(), "two")?;
    let secure = |key: &str| {
        let mut command = hooks.command(&[]);
        command
            .env("WHARFIE_WEBHOOK_TLS_CERT_FILE", file("one.pem"))
            .env("WHARFIE_WEBHOOK_TLS_KEY_FILE", file(key));
        command
    };
    for key in ["two.key", "one.pem", "missing"] {
        refusal(secure(key)).with_context(|| format!("accepted {key}"))?;
    }
    assert!(!hooks.app.path("wharfie").exists());

    let (worker, _) = running(secure("one.key"))?;
    let send = |scheme: &str, authority: &str| {
        Command::new("curl")
            .args(["--silent", "--show-error", "--fail", "--max-time", "10"])
            .arg("--cacert")
            .arg(file(authority))
            .args(["--header", &format!("Authorization: Bearer {TOKEN}")])
            .args(["--header", "Content-Type: application/json"])
            .args(["--data-binary", r#"{"event_id":"tls"}"#])
            .arg(format!("{scheme}://127.0.0.1:{}/hooks/alerts", hooks.port))
            .output()
            .context("this test needs curl")
    };
    let output = send("https", "one.pem")?;
    assert!(output.status.success(), "{output:?}");
    let started: Value = serde_json::from_slice(&output.stdout)?;
    let name = started["name"].as_str().context("name")?;
    hooks.app.until(name, "COMPLETED")?;
    assert!(!send("https", "two.pem")?.status.success());
    assert!(!send("http", "one.pem")?.status.success());
    hooks.app.drain(worker, "1")
}

/// Turn back every schedule by some days, as if no worker had run since.
fn turn_back(app: &Sandbox, days: i64) -> Result<()> {
    let store = rusqlite::Connection::open(app.path("wharfie/app-triggered.sqlite3"))?;
    store.execute(
        "UPDATE schedule_cursors SET boundary_ms=boundary_ms-?1, horizon_ms=horizon_ms-?1,
             observed_ms=observed_ms-?1",
        [days * DAY],
    )?;
    Ok(())
}

fn schedule(app: &Sandbox, id: &str) -> Result<Value> {
    let status = app.call(&["trigger-status"])?;
    let mut schedules = status["schedules"].as_array().context("schedules")?.iter();
    let schedule = schedules.find(|schedule| schedule["scheduleId"] == id);
    schedule.cloned().context("no such schedule")
}

#[test]
fn a_restarted_worker_starts_only_the_latest_missed_minute() -> Result<()> {
    let app = Sandbox::new(TRIGGERED)?;
    let (mut first, _) = running(app.command(&["worker"]))?;
    let approval = schedule(&app, "one-approval")?;
    assert_eq!(approval["latest"], Value::Null);
    assert_eq!(approval["activationBoundary"], approval["horizon"]);
    first.crash()?;
    turn_back(&app, 3)?;

    let (mut second, _) = running(app.command(&["worker", "--takeover", "1"]))?;
    // The worker had caught up before it said that it was running.
    let approval = schedule(&app, "one-approval")?;
    let midnight = approval["latest"]["scheduledAt"].as_i64();
    let midnight = midnight.context("midnight")?;
    let boundary = approval["activationBoundary"].as_i64();
    let days = midnight / DAY - boundary.context("boundary")? / DAY;
    assert!(midnight % DAY == 0 && days >= 3, "{approval}");
    assert_eq!(approval["latest"]["skipped"], days - 1);
    assert_eq!(approval["horizon"], approval["latest"]["scheduledAt"]);
    let name = approval["latest"]["name"].as_str().context("name")?;
    app.until(name, "SIGNAL_WAITING")?;
    let every_minute = schedule(&app, "every-minute")?;
    let missed = every_minute["latest"]["name"].as_str().context("name")?;
    app.until(missed, "COMPLETED")?;
    assert_eq!(app.output(missed)?, json!({"from": "every-minute"}));
    let completed = schedule(&app, "every-minute")?;
    assert_eq!(completed["health"]["lastTerminal"]["status"], "COMPLETED");
    assert!(
        completed["health"]["lastSuccess"].is_number(),
        "{completed}"
    );
    let waiting = schedule(&app, "one-approval")?;
    assert_eq!(waiting["health"]["running"], 1, "{waiting}");
    assert_eq!(waiting["health"]["lastSuccess"], Value::Null);

    // An unfinished run is found again, not repeated.
    second.crash()?;
    let (third, _) = running(app.command(&["worker", "--takeover", "2"]))?;
    assert_eq!(
        schedule(&app, "one-approval")?["latest"],
        approval["latest"]
    );
    let (_, error) = app.refused(&["reset-schedule", "--schedule", "one-approval"])?;
    assert!(error.contains("stop the worker"), "{error}");
    app.drain(third, "3")?;

    // Two years are too many. The refusal leaves the store without an owner.
    turn_back(&app, 800)?;
    let error = refusal(app.command(&["worker"]))?;
    assert!(error.contains("minutes have passed"), "{error}");
    assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
    let (_, error) = app.refused(&["reset-schedule", "--schedule", "one-approval"])?;
    assert!(error.contains("must finish or be reconciled"), "{error}");
    let signal = ["signal", "--name", name, "--signal", "approve"];
    app.call(&[&signal[..], &["--delivery-id", "go", "--payload", "1"]].concat())?;
    let status = app.call(&["trigger-status"])?;
    for schedule in status["schedules"].as_array().context("schedules")? {
        let id = schedule["scheduleId"].as_str().context("ID")?;
        let reset = app.call(&["reset-schedule", "--schedule", id])?;
        assert_eq!(reset["previousHorizon"], schedule["horizon"]);
    }
    let (worker, _) = running(app.command(&["worker"]))?;
    app.drain(worker, "5")
}

#[test]
fn a_handoff_names_each_schedule_that_does_not_carry_on() -> Result<()> {
    let mut app = Sandbox::new(TRIGGERED)?;
    let (worker, _) = running(app.command(&["worker"]))?;
    app.call(&["admission", "pause", "--if-version", "0"])?;
    // A minute may have passed before the pause.
    wait(|| {
        let status = app.call(&["admission", "status"])?;
        Ok(status["quiescence"]["runsQuiescent"] == true)
    })?;
    let kept = schedule(&app, "one-approval")?;
    app.drain(worker, "1")?;

    app.program = TRIGGERED_V2.into();
    let status = app.call(&["admission", "status"])?;
    let revision = status["pausedRevisionId"].as_str().context("revision")?;
    let names = [
        "added",
        "either-day",
        "every-minute",
        "half-hour-change",
        "missing-hour",
        "missing-midnight",
        "quarter-hour-offset",
        "repeated-hour",
    ];
    assert_eq!(status["resetSchedules"], json!(names));
    let handoff = ["admission", "handoff", "--from-revision", revision];
    let handoff = [&handoff[..], &["--if-version", "1"]].concat();
    let (_, error) = app.refused(&handoff)?;
    let option = format!("--reset-schedule {}", names.join(" "));
    assert!(error.contains(&option), "{error}");
    let (_, error) = app.refused(&[&handoff[..], &["--reset-schedule", "added"]].concat())?;
    assert!(error.contains(&option), "{error}");
    let (_, error) = app.refused(&[&handoff[..], &["--reset-schedule", "--json"]].concat())?;
    assert!(error.contains("names no schedule"), "{error}");
    let receipt = app.call(&[&handoff[..], &["--reset-schedule"], &names, &["--json"]].concat())?;
    assert_eq!(receipt["resetSchedules"], json!(names));
    assert_eq!(receipt["epoch"], 2);

    // No worker of this revision has started yet.
    let carried = schedule(&app, "one-approval")?;
    assert_eq!(carried["activationBoundary"], kept["horizon"]);
    assert_eq!(carried["horizon"], kept["horizon"]);
    assert_ne!(carried["definitionId"], kept["definitionId"]);
    turn_back(&app, 2)?;
    let (worker, _) = running(app.command(&["worker"]))?;
    let latest = schedule(&app, "one-approval")?["latest"].clone();
    assert!(latest["skipped"].as_u64() >= Some(1), "{latest}");
    app.drain(worker, "3")
}

#[test]
fn a_failed_schedule_stops_the_worker_but_loses_no_activity() -> Result<()> {
    let app = Sandbox::new(TRIGGERED)?;
    let (mut first, _) = running(app.command(&["worker"]))?;
    first.crash()?;
    turn_back(&app, 1)?;
    // From here on the worker looks at the unfinished approval each second.
    let (mut second, _) = running(app.command(&["worker", "--takeover", "1"]))?;
    let pause = ["submit", "--name", "slow", "--activity", "pause"];
    app.call(&[&pause[..], &["--input", "3000"]].concat())?;
    app.until("slow", "STARTED")?;
    let store = rusqlite::Connection::open(app.path("wharfie/app-triggered.sqlite3"))?;
    store.execute("DELETE FROM schedule_cursors", [])?;

    assert!(!second.exit()?.success());
    let mut error = String::new();
    let stderr = second.0.stderr.as_mut().context("stderr")?;
    stderr.read_to_string(&mut error)?;
    assert!(error.contains("progress is missing"), "{error}");
    assert_eq!(app.inspect("slow")?["status"], "COMPLETED");
    let status = app.call(&["worker-status"])?;
    assert_eq!(
        (&status["status"], &status["epoch"]),
        (&json!("IDLE"), &json!(2))
    );
    // It must not begin again without the minutes that it lost.
    let error = refusal(app.command(&["worker"]))?;
    assert!(error.contains("progress is missing"), "{error}");
    let doctor = app.command(&["doctor"]).output()?;
    assert_eq!(doctor.status.code(), Some(2), "{doctor:?}");
    let report: Value = serde_json::from_slice(&doctor.stdout)?;
    assert_eq!(report["healthy"], false);
    assert!(
        report["issues"]
            .as_array()
            .context("issues")?
            .contains(&json!("schedule-progress-error")),
        "{report}"
    );
    let (_, trigger_err) = app.refused(&["trigger-status"])?;
    assert!(trigger_err.contains("progress is missing"), "{trigger_err}");
    let archive_dir = tempfile::tempdir()?;
    let archive = archive_dir.path().join("broken.wharfie");
    let (_, backup_err) = app.refused(&[
        "backup",
        "--file",
        archive.to_str().context("archive path")?,
        "--confirm-stopped",
        "--confirm-sensitive-output",
    ])?;
    assert!(backup_err.contains("progress is missing"), "{backup_err}");
    Ok(())
}

#[test]
#[ignore = "waits for the next minute"]
fn a_running_worker_starts_the_next_minute() -> Result<()> {
    let app = Sandbox::new(TRIGGERED)?;
    let (worker, _) = running(app.command(&["worker", "--concurrency", "1"]))?;
    let started = Instant::now();
    let every_minute = || schedule(&app, "every-minute");
    let first = every_minute()?["activationBoundary"].as_i64();
    let first = first.context("start")?;
    while every_minute()?["latest"].is_null() {
        ensure!(started.elapsed() < Duration::from_secs(70), "nothing ran");
        thread::sleep(Duration::from_millis(100));
    }
    let latest = every_minute()?["latest"].clone();
    assert_eq!(latest["scheduledAt"], first + 60_000);
    assert_eq!(latest["skipped"], 0);
    app.until(latest["name"].as_str().context("name")?, "COMPLETED")?;
    app.drain(worker, "1")
}
