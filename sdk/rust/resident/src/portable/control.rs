//! Private transport for an instrumented foreground command only. No clock
//! here is used to measure an I/O, cleanup, poll or supervision deadline.
use super::codec::{self, MAX, keys};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    env,
    io::{self, Read, Write},
    os::{fd::FromRawFd, unix::net::UnixStream},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

struct Exchange<'a>(&'a mut UnixStream, Instant);

impl Exchange<'_> {
    fn left(&self) -> io::Result<Option<Duration>> {
        let left = Duration::from_secs(10).saturating_sub(self.1.elapsed());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(Some(left))
    }

    fn receive(&mut self) -> Result<Value> {
        codec::parse(&codec::read(self, 65536)?)
    }
}

impl Read for Exchange<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.set_read_timeout(self.left()?)?;
        self.0.read(buf)
    }
}

impl Write for Exchange<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.set_write_timeout(self.left()?)?;
        self.0.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

struct Control {
    stream: UnixStream,
    clock: Option<u64>,
    cuts: VecDeque<Value>,
    counts: BTreeMap<String, u64>,
    decisions: Vec<Value>,
    capture: Option<Value>,
    injection: Option<String>,
    failed: bool,
}

static CONTROL: OnceLock<Mutex<Control>> = OnceLock::new();

fn clock(value: &Value) -> Result<Option<u64>> {
    if value.is_null() {
        Ok(None)
    } else {
        Ok(Some(
            value
                .as_u64()
                .filter(|t| *t <= MAX)
                .context("invalid clock")?,
        ))
    }
}

pub fn init() -> Result<()> {
    let Some(fd) = env::var_os("WHARFIE_TEST_CONTROL_FD") else {
        return Ok(());
    };
    let fd = fd.to_str().context("bad fd")?.parse::<i32>()?;
    // Only an inherited, already-open fd, before opening stage or storage.
    // SAFETY: fcntl with F_GETFD reads a scalar, and the launcher gives this
    // command exclusive ownership of the checked, non-stdio descriptor.
    ensure!(
        fd > 2 && unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0,
        "invalid control fd"
    );
    let mut stream = unsafe { UnixStream::from_raw_fd(fd) };
    stream.peer_addr()?;
    let initial = Exchange(&mut stream, Instant::now()).receive()?;
    keys(&initial, &["version", "clockUnixMs", "cuts"])?;
    ensure!(initial["version"] == 1, "invalid protocol");
    let cuts = initial["cuts"].as_array().context("missing cuts")?;
    for key in cuts {
        keys(
            key,
            &[
                "case",
                "boundary",
                "occurrence",
                "runId",
                "attemptId",
                "epoch",
            ],
        )?;
        ensure!(
            key["case"].is_string()
                && key["boundary"].is_string()
                && (key["boundary"] != "withhold-exit" || key["case"] == "guard-01")
                && (!matches!(
                    key["boundary"].as_str(),
                    Some("takeover-acquired" | "reporter-ready" | "stale-rejected")
                ) || key["case"] == "stale-owner-01")
                && key["occurrence"].as_u64().is_some_and(|n| n > 0),
            "invalid cut"
        );
    }
    let state = Control {
        stream,
        clock: clock(&initial["clockUnixMs"])?,
        cuts: cuts.clone().into(),
        counts: BTreeMap::new(),
        decisions: Vec::new(),
        capture: None,
        injection: None,
        failed: false,
    };
    ensure!(CONTROL.set(Mutex::new(state)).is_ok(), "repeated control");
    Ok(())
}

pub fn now() -> Result<u64> {
    if let Some(state) = CONTROL.get() {
        let state = state.lock().unwrap();
        ensure!(!state.failed, "failed barrier");
        if let Some(clock) = state.clock {
            return Ok(clock);
        }
    }
    crate::now_ms()
}

pub fn finish() -> Result<()> {
    if let Some(state) = CONTROL.get() {
        let state = state.lock().unwrap();
        ensure!(!state.failed && state.cuts.is_empty(), "missed barrier");
    }
    Ok(())
}

pub fn injection() -> Option<String> {
    CONTROL.get()?.lock().unwrap().injection.take()
}

pub enum Decision {
    Defer(u64),
    Fired(usize),
}

/// Keep every actual pass, including unarmed early polls. The retained
/// projection supplies the original schedule, not the control request.
pub fn decision(wait: &Value, epoch: i64, sampled: u64, outcome: Decision) -> Result<()> {
    let (boundary, wake, fire) = match outcome {
        Decision::Defer(target) => ("poll-empty", Some(target), None),
        Decision::Fired(sequence) => ("fire-committed", None, Some(sequence)),
    };
    if let Some(state) = CONTROL.get() {
        let mut state = state.lock().unwrap();
        if state.cuts.front().is_some_and(timer_trace) {
            let due = &wait["timer"]["dueAtUnixMs"];
            ensure!(state.decisions.len() < 2048, "too many timer decisions");
            state.decisions.push(json!([sampled, due, wake, fire]));
        }
    }
    exchange(
        boundary,
        Some(wait["scope"]["runId"].as_str().context("missing run")?),
        None,
        epoch,
        sampled,
        &[],
        Some(wait),
    )
    .map(drop)
}

fn timer_trace(key: &Value) -> bool {
    matches!(
        key["case"].as_str(),
        Some("timer-replay-01" | "timer-replay-60")
    ) && matches!(
        key["boundary"].as_str(),
        Some("fire-committed" | "poll-empty")
    )
}

pub fn hit(
    boundary: &str,
    run: &str,
    attempt: Option<&str>,
    epoch: i64,
    now: u64,
    bytes: &[u8],
) -> Result<()> {
    exchange(boundary, Some(run), attempt, epoch, now, bytes, None).map(drop)
}

// Process-local regressions outside any run: guard preparation precedes
// work selection, and drain observes an authority, not an attempt.
pub fn process(boundary: &str, epoch: i64) -> Result<()> {
    exchange(boundary, None, None, epoch, now()?, &[], None).map(drop)
}

fn exchange(
    boundary: &str,
    run: Option<&str>,
    attempt: Option<&str>,
    epoch: i64,
    now: u64,
    bytes: &[u8],
    wait: Option<&Value>,
) -> Result<bool> {
    let Some(state) = CONTROL.get() else {
        return Ok(false);
    };
    let mut state = state.lock().unwrap();
    ensure!(!state.failed, "failed barrier");
    let occurrence = state.counts.entry(boundary.into()).or_default();
    *occurrence += 1;
    let occurrence = *occurrence;
    let Some(key) = state.cuts.front() else {
        return Ok(false);
    };
    if key["boundary"] != boundary || key["occurrence"] != occurrence {
        return Ok(false);
    }
    let mut key = state.cuts.pop_front().unwrap();
    state.failed = true;
    if key["epoch"].is_null() && boundary.starts_with("admission-") {
        key["epoch"] = json!(epoch);
    }
    let actual = json!({"case":key["case"],"boundary":boundary,"occurrence":occurrence,
        "runId":run,"attemptId":attempt,"epoch":(epoch>0).then_some(epoch)});
    ensure!(key == actual, "wrong boundary context");
    let mut header = json!({"hit":actual,"nowUnixMs":now,"bytes":bytes.len()});
    if boundary == "capture-before-cleanup" {
        ensure!((1..=2097160).contains(&bytes.len()), "invalid capture");
        header["sha256"] = json!(codec::sha(bytes));
    } else if boundary == "wait-committed"
        && let Some(capture) = state.capture.take()
    {
        header["cleaned"] = capture;
    } else if timer_trace(&key) {
        let wait = wait.context("missing timer observation")?;
        header["timerId"] = wait["timer"]["timerId"].clone();
        header["head"] = wait["head"].clone();
        header["pass"] = json!(state.decisions.len());
        header["decisions"] = json!(state.decisions);
    }
    let mut channel = Exchange(&mut state.stream, Instant::now());
    let body = serde_json::to_vec(&header)?;
    ensure!(body.len() <= 65536, "oversized hit");
    codec::write(&mut channel, &body)?;
    channel.write_all(bytes)?;
    let reply = channel.receive()?;
    if boundary == "capture-before-cleanup" {
        keys(&reply, &["clockUnixMs", "release"])?;
        ensure!(reply["release"] == actual, "wrong release");
        state.capture = Some(actual);
    } else if boundary == "prepared" && reply == json!({"clockUnixMs":null,"inject":"IO"}) {
        return Err(super::Refusal::Io.into());
    } else if boundary == "reporter-ready" && reply.get("inject").is_some() {
        keys(&reply, &["clockUnixMs", "inject"])?;
        state.injection = Some(reply["inject"].as_str().context("bad injection")?.into());
    } else {
        keys(&reply, &["clockUnixMs"])?;
    }
    state.clock = clock(&reply["clockUnixMs"])?;
    state.failed = false;
    Ok(true)
}

pub fn withhold(start: &Value) -> Result<bool> {
    delivery("withhold-exit", start)
}

pub fn delivery(boundary: &str, start: &Value) -> Result<bool> {
    let (epoch, _) = start["fencingToken"]
        .as_str()
        .and_then(|v| v.split_once(':'))
        .context("invalid fence")?;
    exchange(
        boundary,
        Some(start["runId"].as_str().context("missing run")?),
        start["attemptId"].as_str(),
        epoch.parse()?,
        now()?,
        &[],
        None,
    )
}
