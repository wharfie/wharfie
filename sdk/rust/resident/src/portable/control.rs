//! Private transport for an instrumented foreground command only. No clock
//! here is used to measure an I/O, cleanup, poll or supervision deadline.
use super::codec::{self, MAX, keys};
use crate::ledger::Work;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    env,
    io::{self, Read, Write},
    os::{fd::FromRawFd, unix::net::UnixStream},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const WATCHDOG: Duration = Duration::from_secs(10);

struct Exchange<'a>(&'a mut UnixStream, Instant);

impl Exchange<'_> {
    fn left(&self) -> io::Result<Duration> {
        let left = WATCHDOG.saturating_sub(self.1.elapsed());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(left)
    }

    fn timed<T>(
        &mut self,
        operation: impl FnOnce(&mut UnixStream, Duration) -> io::Result<T>,
    ) -> io::Result<T> {
        // The timeout limits a blocking syscall. A stopped command can
        // still find a complete reply queued when it finally runs again.
        let left = self.left()?;
        let value = operation(self.0, left)?;
        self.left()?;
        Ok(value)
    }

    fn receive(&mut self) -> Result<Value> {
        let reply = codec::parse(&codec::read(self, 65536)?)?;
        self.left()?;
        Ok(reply)
    }
}

impl Read for Exchange<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.timed(|stream, left| {
            stream.set_read_timeout(Some(left))?;
            stream.read(buf)
        })
    }
}

impl Write for Exchange<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.timed(|stream, left| {
            stream.set_write_timeout(Some(left))?;
            stream.write(buf)
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        self.timed(|stream, _| stream.flush())
    }
}

struct Control {
    stream: UnixStream,
    clock: Option<u64>,
    cuts: VecDeque<Value>,
    counts: BTreeMap<String, u64>,
    decisions: Vec<Value>,
    first_fire: Option<FirstFire>,
    capture: Option<Value>,
    injection: Option<String>,
    failed: bool,
}

// A later fire at the same frozen clock is indistinguishable on the wire.
// Check the turn itself, independently of whether it even found a timer.
struct FirstFire {
    key: Value,
    phase: Phase,
}

enum Phase {
    Armed,
    Released(u64),
    Scheduling(u64),
    Committed,
}

impl FirstFire {
    fn release(&mut self, now: u64) -> Result<()> {
        ensure!(matches!(self.phase, Phase::Armed), "late takeover pause");
        self.phase = Phase::Released(now);
        Ok(())
    }

    fn begin(&mut self) -> Result<()> {
        let Phase::Released(now) = self.phase else {
            bail!("unexpected scheduling pass")
        };
        self.phase = Phase::Scheduling(now);
        Ok(())
    }

    fn observe(&mut self, run: &Value, epoch: i64, sampled: u64, fired: bool) -> Result<()> {
        ensure!(
            matches!(self.phase, Phase::Scheduling(now) if sampled == now)
                && self.key["runId"] == *run
                && self.key["epoch"] == epoch
                && fired,
            "missed takeover fire"
        );
        self.phase = Phase::Committed;
        Ok(())
    }
}

pub fn begin_pass() -> Result<()> {
    if let Some(state) = CONTROL.get()
        && let Some(check) = &mut state.lock().unwrap().first_fire
    {
        check.begin()?;
    }
    Ok(())
}

pub fn end_pass(work: &Work) -> Result<()> {
    if let Some(state) = CONTROL.get()
        && let Some(check) = state.lock().unwrap().first_fire.take()
    {
        ensure!(
            matches!(check.phase, Phase::Committed) && matches!(work, Work::TimerFired),
            "first pass did not dispatch a fire"
        );
    }
    Ok(())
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
    let mut channel = Exchange(&mut stream, Instant::now());
    let initial = channel.receive()?;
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
    let clock = clock(&initial["clockUnixMs"])?;
    channel.left()?;
    let state = Control {
        stream,
        clock,
        cuts: cuts.clone().into(),
        counts: BTreeMap::new(),
        decisions: Vec::new(),
        first_fire: cuts
            .iter()
            .find(|k| k["boundary"] == "takeover-acquired")
            .map(|key| FirstFire {
                key: key.clone(),
                phase: Phase::Armed,
            }),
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
        ensure!(
            !state.failed && state.cuts.is_empty() && state.first_fire.is_none(),
            "missed barrier"
        );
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
        if let Some(check) = &mut state.first_fire {
            check.observe(&wait["scope"]["runId"], epoch, sampled, fire.is_some())?;
        }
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
    let mut guard = state.lock().unwrap();
    let state = &mut *guard;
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
    let mut channel = Exchange(&mut state.stream, Instant::now());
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
    if boundary == "takeover-acquired" {
        ensure!(state.clock == Some(now), "changed takeover clock");
        let check = state.first_fire.as_mut().context("unarmed fire")?;
        check.release(now)?;
    }
    channel.left()?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_successful_final_read_after_the_watchdog_cannot_release_a_cut() -> Result<()> {
        let (mut worker, mut driver) = UnixStream::pair()?;
        let reply = br#"{"clockUnixMs":3000}"#;
        codec::write(&mut driver, reply)?;
        let elapsed = WATCHDOG - Duration::from_millis(250);
        let mut channel = Exchange(&mut worker, Instant::now() - elapsed);
        let mut header = [0; 4];
        channel.read_exact(&mut header)?;
        let mut body = vec![0; u32::from_be_bytes(header) as usize];
        let result = channel.timed(|stream, left| {
            stream.set_read_timeout(Some(left))?;
            // Descheduled after setting SO_RCVTIMEO. The queued body
            // still satisfies the syscall without ever blocking.
            std::thread::sleep(left);
            stream.read_exact(&mut body)
        });
        assert_eq!(body, reply);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        Ok(())
    }
}
