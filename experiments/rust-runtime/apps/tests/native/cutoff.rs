//! A resident that is killed while it writes to an activity. No signal can hit
//! most of these moments in a real one, so the test takes its place, with a
//! real activity and a real guard, and stops at an exact byte.
use crate::{
    TYPED,
    activities::copy_program,
    support::{Gate, Sandbox, logged, wait},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::Write,
    os::{fd::AsFd, unix::process::CommandExt},
    process::{Child, ChildStdin, Command, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

fn frame(value: &Value) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(value)?;
    let length = u32::try_from(body.len())?.to_be_bytes();
    Ok([&length[..], &body].concat())
}

fn frames(bytes: &[u8]) -> Result<Vec<Value>> {
    let mut frames = Vec::new();
    let mut rest = bytes;
    while let Some((length, tail)) = rest.split_first_chunk() {
        let (body, tail) = tail.split_at(u32::from_be_bytes(*length) as usize);
        frames.push(serde_json::from_slice(body)?);
        rest = tail;
    }
    Ok(frames)
}

struct Resident {
    app: Sandbox,
    activity: Child,
    guard: Child,
    pipes: Option<(ChildStdin, ChildStdin)>,
    transcript: File,
    start: Vec<u8>,
}

impl Resident {
    /// Claim one direct `save`, up to where its start frame is sent.
    fn new(plan: &Value) -> Result<Self> {
        let app = Sandbox::new(TYPED)?;
        let start = frame(&json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "start",
            "revisionId": format!("wrv1_{}", "A".repeat(43)), "activityId": "save",
            "runId": "run", "invocationId": "manual", "attemptId": "attempt",
            "fencingToken": "fence", "caller": {"metadata": {}}, "input": plan,
        }))?;
        let path = app.path("attempt.frames");
        let options = || File::options().append(true).create(true).open(&path);
        let mut transcript = options()?;
        transcript.write_all(&start)?;
        let role = |mode: &str, group: i32| {
            let mut command = Command::new(TYPED);
            command
                .env_clear()
                .env("WHARFIE_NATIVE_MODE", mode)
                .current_dir(app.root.path())
                .process_group(group)
                .stdin(Stdio::piped())
                .stderr(Stdio::null());
            command
        };
        let mut activity = role("activity-effects", 0).stdout(options()?).spawn()?;
        let input = activity.stdin.take().context("stdin")?;
        let mut guard = role("guard", activity.id().try_into()?)
            .arg(app.path("no-ledger"))
            .stdout(input.as_fd().try_clone_to_owned()?)
            .spawn()?;
        let mut lease = guard.stdin.take().context("lease")?;
        let armed = json!({
            "transcript": "attempt.frames", "runId": "run", "attemptId": "attempt",
            "deadlineUnixMs": null,
        });
        writeln!(lease, "{armed}")?;
        Ok(Self {
            app,
            activity,
            guard,
            pipes: Some((input, lease)),
            transcript,
            start,
        })
    }

    fn send(&mut self, bytes: &[u8]) -> Result<()> {
        let (input, _) = self.pipes.as_mut().context("already dead")?;
        Ok(input.write_all(bytes)?)
    }

    fn tell(&mut self, word: &str) -> Result<()> {
        let (_, lease) = self.pipes.as_mut().context("already dead")?;
        Ok(writeln!(lease, "{word}")?)
    }

    fn transcript(&self) -> Result<Vec<Value>> {
        frames(&fs::read(self.app.path("attempt.frames"))?)
    }

    /// Let it run up to its first effect, record the result and return the
    /// reply, of which nothing is sent yet.
    fn answer(&mut self) -> Result<Vec<u8>> {
        self.send(&self.start.clone())?;
        self.tell("sent")?;
        wait(|| Ok(self.transcript()?.last().context("start")?["type"] == "effect-request"))?;
        self.tell("sending")?;
        let reply = frame(&json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "effect-result",
            "attemptId": "attempt", "effectId": "put-0", "ok": true,
            "result": {"inserted": true},
            "substantiatedReplayProperties": ["idempotent", "transactional"],
            "evidence": {"kind": "rust-demo-put-if-absent", "version": 1,
                         "destinationEffectId": "wfx_1", "receiptDigest": "0"},
        }))?;
        self.transcript.write_all(&reply)?;
        Ok(reply)
    }

    fn die(&mut self) {
        self.pipes = None;
    }

    /// Both processes have to end by themselves.
    fn ended(&mut self) -> Result<bool> {
        let limit = Duration::from_secs(10);
        let status = self.activity.wait_timeout(limit)?;
        let status = status.context("the activity waits forever")?;
        self.guard
            .wait_timeout(limit)?
            .context("the guard waits forever")?;
        Ok(status.success())
    }
}

impl Drop for Resident {
    fn drop(&mut self) {
        for child in [&mut self.activity, &mut self.guard] {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn plan(gate: &tempfile::TempDir) -> Value {
    json!({
        "entries": [{"key": "k", "value": "v"}],
        "visitsPath": gate.path().join("visits"),
        "gateDirectory": gate.path(),
    })
}

#[test]
fn a_start_frame_that_was_cut_off_starts_nothing() -> Result<()> {
    let gate = tempfile::tempdir()?;
    for part in [0, 3, 100] {
        let mut resident = Resident::new(&plan(&gate))?;
        let start = resident.start.clone();
        resident.send(&start[..part])?;
        resident.die();
        let ended = resident.ended().with_context(|| format!("{part} bytes"))?;
        assert!(!ended && !gate.path().join("visits").exists());
        assert_eq!(resident.transcript()?.len(), 1, "only the start frame");
    }
    Ok(())
}

#[test]
fn a_reply_that_was_cut_off_is_not_waited_for() -> Result<()> {
    for part in ["none", "two bytes", "all but one"] {
        let gate = tempfile::tempdir()?;
        let mut resident = Resident::new(&plan(&gate))?;
        let reply = resident.answer()?;
        let length = match part {
            "none" => 0,
            "two bytes" => 2,
            _ => reply.len() - 1,
        };
        resident.send(&reply[..length])?;
        resident.die();
        assert!(!resident.ended().with_context(|| part.to_owned())?);
        // The recorded result stays the last thing that is known.
        let transcript = resident.transcript()?;
        assert_eq!(
            transcript.last().context("frames")?["type"],
            "effect-result"
        );
        assert!(!gate.path().join("after-effects").exists());
        assert_eq!(fs::read_to_string(gate.path().join("visits"))?, "save\n");
    }
    Ok(())
}

#[test]
fn a_whole_reply_counts_even_if_the_resident_could_not_say_so() -> Result<()> {
    let gate = tempfile::tempdir()?;
    let mut resident = Resident::new(&plan(&gate))?;
    let reply = resident.answer()?;
    resident.send(&reply)?;
    resident.die();
    // It has everything that it needs, so nobody may hurry it.
    thread::sleep(Duration::from_secs(7));
    assert!(resident.activity.try_wait()?.is_none(), "it was stopped");
    fs::write(gate.path().join("release"), "")?;
    assert!(resident.ended()?);
    let transcript = resident.transcript()?;
    let last = transcript.last().context("frames")?;
    assert_eq!(
        (&last["type"], &last["result"]),
        (&json!("completed"), &json!([true]))
    );
    Ok(())
}

#[test]
fn a_real_resident_killed_within_a_long_start_frame_leaves_nothing_behind() -> Result<()> {
    let mut app = Sandbox::new(TYPED)?;
    app.program = app.path("installed");
    copy_program(TYPED, &app.program)?;
    let mut worker = app.worker(&[])?;
    let running = |status: Value| status["status"] == "RUNNING";
    wait(|| Ok(app.call(&["worker-status"]).is_ok_and(running)))?;
    // The rehearsal is over. From now on activities are slow to read, and this
    // input is longer than a pipe holds.
    let stalled = app.path("installed.stalled");
    fs::write(&stalled, "")?;
    let input = json!("x".repeat(100_000));
    app.start("long", "patient", input)?;
    app.until("long", "STARTED")?;
    thread::sleep(Duration::from_millis(500));
    worker.crash()?;
    fs::remove_file(&stalled)?;
    let installed = app.program.to_str().context("UTF-8")?.to_owned();
    let processes = || -> Result<usize> {
        let ps = Command::new("ps").args(["-axww", "-o", "args="]).output()?;
        let text = String::from_utf8_lossy(&ps.stdout).into_owned();
        Ok(text
            .lines()
            .filter(|line| line.starts_with(&installed))
            .count())
    };
    wait(|| Ok(processes()? == 0)).context("the activity waits forever")?;
    assert_eq!(frames(&fs::read(app.transcript()?)?)?.len(), 1);
    Ok(())
}

#[test]
fn an_orphan_that_got_its_effect_result_can_still_be_asked_to_stop() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = tempfile::tempdir()?;
    let input = plan(&gate).to_string();
    let save = ["submit", "--name", "work", "--activity", "save", "--input"];
    app.call(&[&save[..], &[&input]].concat())?;
    let mut worker = app.worker(&[])?;
    wait(|| Ok(gate.path().join("after-effects").exists()))?;
    worker.crash()?;
    app.cancel("work")?;
    // Its guard passes this on within a moment, if it kept the pipe.
    thread::sleep(Duration::from_secs(1));
    fs::write(gate.path().join("release"), "")?;
    let transcript = app.transcript()?;
    let last = || -> Result<Value> {
        let mut frames = frames(&fs::read(&transcript)?)?;
        frames.pop().context("frames")
    };
    wait(|| Ok(last()?["type"] != "effect-result"))?;
    assert_eq!(last()?["type"], "cancelled");
    ensure!(Gate::new()?.visits().is_empty() && logged(&transcript, "index")? == "0");
    Ok(())
}
