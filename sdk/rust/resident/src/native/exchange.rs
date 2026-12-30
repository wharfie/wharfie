//! Synchronous fenced managed-effect exchange for direct (`manual`) native
//! activities.
//!
//! The child's stdout stays bound to the attempt's `.frames` transcript file.
//! As the child appends `log` and `effect-request` frames, this module reads
//! them from an independent handle, commits each eligible effect through the
//! resident's fenced `Effects` callback, appends the verified `effect-result`
//! frame to `.frames` before replying on stdin, and re-validates the complete
//! on-disk transcript once the child exits. If the resident is killed after an
//! `effect-result` is delivered, the child can still finish writing its
//! terminal frame to `.frames` for operator reconciliation.
use super::{
    MAX_TRANSCRIPT_FILE, guard::Lease, program::supervise, read_frames, watch::Input, write_frame,
};
use crate::{
    host::Effects,
    ledger::{Delivery, EffectCancelled, RequestFrame, check_depth, is_dispatchable_effect},
    transcript::{self, MAX_FRAME, MAX_FRAMES},
};
use anyhow::{Context, Result, bail, ensure};
use rustix::{
    fs::{Mode, OFlags, open},
    io::retry_on_intr,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process, kill_process_group, waitid},
};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fs,
    io::{Read, Seek, SeekFrom},
    os::{fd::OwnedFd, unix::fs::MetadataExt},
    path::Path,
    process::Child,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::Receiver,
    },
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::{MAX_BEFORE_REPLY_BYTES, decode, encode};

// The reader starts after the framed start.
const MAX_READ_BYTES: u64 = MAX_TRANSCRIPT_FILE - (4 + MAX_FRAME);
const ERROR_EXIT_GRACE: Duration = Duration::from_millis(200);

/// Component frames and the durable request/reply pairs they must match.
type RecordedExchange = (Vec<Value>, Vec<(Delivery, Value)>);

fn child_exited(pid: Pid) -> Result<bool> {
    let options = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT | WaitIdOptions::NOHANG;
    Ok(retry_on_intr(|| waitid(WaitId::Pid(pid), options))?.is_some())
}

fn open_reader(path: &Path, transcript: &fs::File, offset: u64) -> Result<fs::File> {
    let expected = transcript.metadata()?;
    let mut reader = fs::File::from(open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let actual = reader.metadata()?;
    ensure!(
        (actual.dev(), actual.ino()) == (expected.dev(), expected.ino()),
        "transcript file changed before attempt"
    );
    reader.seek(SeekFrom::Start(offset))?;
    Ok(reader)
}

/// Run one direct (`manual`) attempt that may issue synchronous
/// `application-state` / `put-if-absent` managed writes.
#[allow(clippy::too_many_arguments)]
pub(super) fn manual(
    child: &mut Child,
    mut transcript: fs::File,
    transcript_path: &Path,
    start: &Value,
    start_bytes: &[u8],
    input: &Input,
    cancelled: &AtomicBool,
    lease: &Lease,
    watch: impl FnOnce(&Receiver<()>) -> Option<String> + Send,
    effects: Effects,
) -> Result<RecordedExchange> {
    let run_id = start["runId"].as_str().context("missing runId")?;
    let attempt_id = start["attemptId"].as_str().context("missing attemptId")?;
    let fence = start["fencingToken"].as_str().context("missing fence")?;
    let initial_pos = 4_u64 + start_bytes.len() as u64;
    ensure!(
        transcript.metadata()?.len() == initial_pos,
        "unexpected bytes before attempt start"
    );
    let mut reader = open_reader(transcript_path, &transcript, initial_pos)?;
    let stdin = child.stdin.take().context("missing stdin")?;
    let mut stdin = fs::File::from(OwnedFd::from(stdin));
    let pid = Pid::from_child(child);
    let mut exchanges = Vec::new();
    let mut loop_result: Result<()> = Ok(());

    let status = supervise(child, true, watch, || {
        if write_frame(&mut stdin, start_bytes).is_err() {
            return;
        }
        let stdin = input.get_or_init(|| Mutex::new(stdin));
        lease.sent();
        loop_result = pump(
            pid,
            stdin,
            cancelled,
            lease,
            &mut transcript,
            &mut reader,
            initial_pos,
            run_id,
            attempt_id,
            fence,
            effects,
            &mut exchanges,
        );
        // The guard also holds this pipe, so a child that waits for a failed
        // effect sees no end of it. Nothing can answer it any more.
        if loop_result.is_err() {
            let started = Instant::now();
            while started.elapsed() < ERROR_EXIT_GRACE {
                if child_exited(pid).unwrap_or(true) {
                    return;
                }
                thread::sleep(Duration::from_millis(5));
            }
            let _ = kill_process(pid, Signal::KILL);
            let _ = kill_process_group(pid, Signal::KILL);
        }
    })?;

    loop_result?;
    ensure!(status.success(), "the activity ended with {status}");
    transcript.rewind()?;
    Ok((read_frames(transcript)?, exchanges))
}

#[allow(clippy::too_many_arguments)]
fn pump(
    pid: Pid,
    stdin: &Mutex<fs::File>,
    cancelled: &AtomicBool,
    lease: &Lease,
    transcript: &mut fs::File,
    reader: &mut fs::File,
    mut consumed_pos: u64,
    run_id: &str,
    attempt_id: &str,
    fence: &str,
    effects: Effects,
    exchanges: &mut Vec<(Delivery, Value)>,
) -> Result<()> {
    let mut buf = Vec::new();
    let mut chunk = [0_u8; 8192];
    let mut framed_bytes = 0_u64;
    let mut frame_count = 0_usize;
    let mut component_seq = 1_usize;
    let mut pending_logs = Vec::new();
    let mut seen_effects = BTreeSet::new();
    let mut cancelled_effect = false;
    let mut idle = Duration::from_millis(1);

    loop {
        // Check exit before draining the file so any final frame written right
        // before process exit is always observed.
        let exited = child_exited(pid)?;
        let mut grew = false;
        loop {
            let n = reader.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            framed_bytes = framed_bytes
                .checked_add(n as u64)
                .filter(|&bytes| bytes <= MAX_READ_BYTES)
                .context("oversized transcript")?;
            buf.extend_from_slice(&chunk[..n]);
            grew = true;
        }
        if grew {
            idle = Duration::from_millis(1);
        }

        while let Some((header, rest)) = buf.split_first_chunk::<4>() {
            let len = u32::from_be_bytes(*header) as usize;
            ensure!(
                (1..=MAX_FRAME as usize).contains(&len),
                "invalid activity frame length"
            );
            if rest.len() < len {
                break;
            }
            let frame = decode(&rest[..len]).context("invalid activity frame")?;
            buf.drain(..4 + len);
            consumed_pos += (4 + len) as u64;
            frame_count += 1;
            ensure!(frame_count < MAX_FRAMES, "oversized transcript");

            if cancelled_effect {
                match frame["type"].as_str() {
                    Some("cancelled") => return Ok(()),
                    _ => bail!("unexpected activity frame after cancelled effect"),
                }
            }

            match frame["type"].as_str() {
                Some("log") => {
                    transcript::verify_log(&frame, attempt_id, component_seq)?;
                    component_seq += 1;
                    pending_logs.push(frame);
                }
                Some("effect-request") => {
                    // No cancellation may come between a request and its reply.
                    let mut stdin = stdin.lock().unwrap_or_else(|error| error.into_inner());
                    // Reserve room for both the effect-result and the terminal frame.
                    ensure!(frame_count + 2 < MAX_FRAMES, "oversized transcript");
                    ensure!(
                        is_dispatchable_effect(&frame, exchanges.len(), &seen_effects),
                        "unsupported managed effect"
                    );
                    let request: RequestFrame = serde_json::from_value(frame)?;
                    ensure!(
                        request.attempt_id == attempt_id && request.sequence == component_seq,
                        "mismatched effect request"
                    );
                    check_depth(&request.input.value)?;
                    if cancelled.load(Ordering::Acquire) {
                        // A cancel frame was already written to stdin before we
                        // read this request; do not start the effect, and wait
                        // for the child's `cancelled` terminal frame.
                        cancelled_effect = true;
                        component_seq += 1;
                        continue;
                    }
                    ensure!(
                        buf.is_empty() && transcript.metadata()?.len() == consumed_pos,
                        "unexpected component bytes while effect is pending"
                    );
                    // No partial frame remains. As in the SDK, reserve a full
                    // reply before dispatch, leaving the terminal untouched.
                    let payload_bytes = framed_bytes - 4 * frame_count as u64;
                    ensure!(
                        payload_bytes <= MAX_BEFORE_REPLY_BYTES as u64,
                        "oversized transcript"
                    );
                    let effect_id = request.effect_id.clone();
                    let delivery = Delivery::new(
                        run_id,
                        fence.to_owned(),
                        std::mem::take(&mut pending_logs),
                        request,
                    )?;
                    let reply = match effects(delivery.clone()) {
                        Ok(reply) => reply,
                        Err(error) if error.is::<EffectCancelled>() => {
                            // Durable cancellation beat this request before any
                            // EffectStarted event or destination write. Release
                            // stdin so Watch delivers `cancel` and wait for the
                            // child's `cancelled` terminal.
                            cancelled_effect = true;
                            component_seq += 1;
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                    let reply_bytes = encode(&reply).context("oversized effect reply")?;
                    ensure!(
                        transcript.metadata()?.len() == consumed_pos,
                        "unexpected component bytes during effect commit"
                    );
                    // Append the verified effect-result to .frames before
                    // unblocking the child, so a crash afterwards still leaves
                    // a complete, reconcilable transcript on disk. From then on
                    // only the guard knows that the child may still wait.
                    lease.sending();
                    write_frame(transcript, &reply_bytes)?;
                    consumed_pos += (4 + reply_bytes.len()) as u64;
                    framed_bytes += (4 + reply_bytes.len()) as u64;
                    ensure!(
                        transcript.metadata()?.len() == consumed_pos,
                        "concurrent write during effect reply"
                    );
                    reader.seek(SeekFrom::Start(consumed_pos))?;
                    frame_count += 1;
                    component_seq += 1;
                    seen_effects.insert(effect_id);
                    exchanges.push((delivery, reply));
                    write_frame(&mut *stdin, &reply_bytes).context("deliver effect result")?;
                    lease.sent();
                }
                Some(
                    "completed" | "failed" | "cancelled" | "deadline-exceeded" | "protocol-failed",
                ) => {
                    return Ok(());
                }
                _ => bail!("unexpected activity frame"),
            }
        }

        if exited {
            return Ok(());
        }
        thread::sleep(idle);
        idle = (idle * 2).min(Duration::from_millis(8));
    }
}

#[cfg(test)]
mod tests {
    use super::{super::program::limit, *};
    use crate::native::watch::Watch;
    use crate::{Identity, ledger::Requests};
    use serde_json::json;
    use std::{
        io,
        os::unix::process::CommandExt,
        process::{Command, Stdio},
    };

    #[test]
    fn an_old_write_can_use_spare_terminal_space_only_up_to_the_archive_limit() -> Result<()> {
        // Older SDKs could fill 8 MiB through the request, then get a reply
        // larger than 512 bytes. A shorter terminal could still fit exactly.
        let id = "\u{1}".repeat(512);
        let envelope = |kind: &str| {
            json!({
                "protocol":"wharfie.activity", "protocolVersion":1,
                "type":kind, "attemptId":id
            })
        };
        let size = |frame: &Value| encode(frame).unwrap().len();
        let mut start = envelope("start");
        start["invocationId"] = json!("manual");
        start["input"] = json!("");
        start["input"] = json!("s".repeat(MAX_FRAME as usize - size(&start)));
        let mut request = envelope("effect-request");
        request["sequence"] = json!(9);
        request["effectId"] = json!(id);
        request["capability"] = json!("application-state");
        request["operation"] = json!("put-if-absent");
        request["input"] = json!({"key":"k","value":true});
        request["requestedReplayProperties"] = json!(["idempotent", "transactional"]);
        let mut reply = envelope("effect-result");
        reply["effectId"] = json!(id);
        reply["ok"] = json!(true);
        reply["result"] = json!({"inserted":false});
        reply["substantiatedReplayProperties"] = request["requestedReplayProperties"].clone();
        let destination = format!("wfx_{}", "A".repeat(43));
        reply["evidence"] = json!({
            "kind":"rust-demo-put-if-absent", "version":1,
            "destinationEffectId":destination, "receiptDigest":"0".repeat(64)
        });

        let mut file = tempfile::tempfile()?;
        let mut append = |frame: &Value| write_frame(&mut file, &encode(frame).unwrap());
        append(&start)?;
        for sequence in 1..=8 {
            let mut log = envelope("log");
            log["sequence"] = json!(sequence);
            log["level"] = json!("info");
            log["message"] = json!("");
            log["fields"] = json!({});
            let room = MAX_FRAME as usize - size(&log);
            let used = if sequence == 8 { size(&request) } else { 0 };
            log["message"] = json!("x".repeat(room - used));
            append(&log)?;
        }
        append(&request)?;
        append(&reply)?;
        let mut done = envelope("completed");
        done["sequence"] = json!(10);
        done["result"] = json!("");
        // Eleven items, ten commas and two brackets. Prefixes are separate.
        let room = MAX_FRAME as usize + 512 - size(&reply) - 12 - size(&done);
        done["result"] = json!("r".repeat(room));
        append(&done)?;
        file.rewind()?;
        let mut frames = read_frames(file)?;
        let delivery = serde_json::from_value(json!({
            "logs":frames[1..9], "request":request,
            "destinationEffectId":destination, "fencingToken":"fence"
        }))?;
        let exchanges = [(delivery, reply)];
        let recover = |frames: &[Value]| {
            let evidence = json!({
                "frames":frames, "start":start, "status":"completed", "terminal":frames[11]
            });
            transcript::recovered(&start, &evidence, &exchanges)
        };
        transcript::verify_evidence(&start, &frames[1..])?;
        let event = recover(&frames)?;
        assert!(matches!(event, crate::ledger::Event::Completed { .. }));
        frames[11]["result"] = json!("r".repeat(room + 1));
        assert!(transcript::verify_evidence(&start, &frames[1..]).is_err());
        assert!(recover(&frames).is_err());
        Ok(())
    }

    #[test]
    fn cancelled_effect_races_settle_cleanly_in_both_orderings() -> Result<()> {
        crate::ledger::identify(Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        let start = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "start",
            "runId": "run-1",
            "revisionId": "wrv1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "activityId": "save",
            "invocationId": "manual",
            "attemptId": "attempt-1",
            "fencingToken": "1:attempt-1:00000000000000000000000000000000",
            "caller": {"metadata": {}},
            "input": null,
        });
        let req = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "effect-request",
            "attemptId": "attempt-1",
            "sequence": 1,
            "effectId": "put-0",
            "capability": "application-state",
            "operation": "put-if-absent",
            "input": {"key": "k", "value": 1},
            "requestedReplayProperties": ["idempotent", "transactional"],
        });
        let cancelled_frame = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "cancelled",
            "attemptId": "attempt-1",
            "sequence": 2,
            "error": {
                "code": "cancelled",
                "name": "ActivityError",
                "message": "Attempt cancelled.",
                "details": {},
            },
        });
        let start_bytes = encode(&start).context("start")?;
        let mut req_bytes = Vec::new();
        write_frame(&mut req_bytes, &encode(&req).context("req")?)?;
        let mut cancel_bytes = Vec::new();
        write_frame(
            &mut cancel_bytes,
            &encode(&cancelled_frame).context("cancelled")?,
        )?;

        // Race 1: effects callback returns EffectCancelled while child waits on
        // stdin for Watch to deliver the cancel frame, then child emits cancelled.
        let dir = tempfile::tempdir()?;
        let dir_path = dir.path().canonicalize()?;
        let ledger_path = dir_path.join("ledger.sqlite3");
        rusqlite::Connection::open(&ledger_path)?.execute_batch(
            "CREATE TABLE cancellations(run_id TEXT PRIMARY KEY, name TEXT, request_id TEXT, observed_ms INTEGER);
             INSERT INTO cancellations VALUES ('run-1', 'n', 'stop', 1);",
        )?;
        let req_path = dir.path().join("req.bin");
        let cancel_path = dir.path().join("cancel.bin");
        fs::write(&req_path, &req_bytes)?;
        fs::write(&cancel_path, &cancel_bytes)?;
        // Child: read start frame (known byte length), emit effect-request, wait
        // for at least 1 byte of cancel frame on stdin, then emit cancelled and exit 0.
        let script = dir.path().join("child.sh");
        let start_frame_len = 4 + start_bytes.len();
        fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 dd bs=1 count={start_frame_len} of=/dev/null 2>/dev/null\n\
                 cat '{}'\n\
                 dd bs=1 count=1 of=/dev/null 2>/dev/null\n\
                 cat '{}'\n",
                req_path.display(),
                cancel_path.display(),
            ),
        )?;

        let transcript_path = dir.path().join("attempt.frames");
        let mut transcript = fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .append(true)
            .open(&transcript_path)?;
        write_frame(&mut transcript, &start_bytes)?;
        let mut child = Command::new("/bin/sh")
            .arg(&script)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(transcript.try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        let input = Input::new();
        let watch = Watch::new(
            &input,
            "attempt-1",
            None,
            Requests::new(ledger_path, "run-1".into()),
        );
        let cancelled = watch.cancelled_flag();
        let mut calls = 0usize;
        let (frames, exchanges) = manual(
            &mut child,
            transcript,
            &transcript_path,
            &start,
            &start_bytes,
            &input,
            &cancelled,
            &Lease::default(),
            |exited| watch.wait(exited),
            &mut |_| {
                calls += 1;
                Err(EffectCancelled.into())
            },
        )?;
        assert!(exchanges.is_empty());
        assert!(cancelled.load(Ordering::Acquire));
        assert!(calls <= 1);
        let event = transcript::outcome(&start, frames[1..].to_vec(), &exchanges)?;
        assert!(matches!(event, crate::ledger::Event::Cancelled { .. }));

        // Race 2: cancel was already written to stdin AND child already wrote
        // [effect-request, cancelled] before pump reads the transcript.
        let both_path = dir.path().join("both.bin");
        let mut both = req_bytes.clone();
        both.extend_from_slice(&cancel_bytes);
        fs::write(&both_path, &both)?;
        let script2 = dir.path().join("child2.sh");
        fs::write(
            &script2,
            format!(
                "#!/bin/sh\nhead -c {start_frame_len} >/dev/null\ncat '{}'\n",
                both_path.display()
            ),
        )?;
        let transcript_path2 = dir.path().join("attempt2.frames");
        let mut transcript2 = fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .append(true)
            .open(&transcript_path2)?;
        write_frame(&mut transcript2, &start_bytes)?;
        let mut child2 = Command::new("/bin/sh")
            .arg(&script2)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(transcript2.try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        let input2 = Input::new();
        let cancelled2 = AtomicBool::new(true);
        let (frames2, exchanges2) = manual(
            &mut child2,
            transcript2,
            &transcript_path2,
            &start,
            &start_bytes,
            &input2,
            &cancelled2,
            &Lease::default(),
            |_| None,
            &mut |_| bail!("must not dispatch effect after cancel"),
        )?;
        assert!(exchanges2.is_empty());
        let event2 = transcript::outcome(&start, frames2[1..].to_vec(), &exchanges2)?;
        assert!(matches!(event2, crate::ledger::Event::Cancelled { .. }));

        // Control check: the same pipelined [effect-request, cancelled] WITHOUT
        // a host cancel (`cancelled == false`) must still be rejected.
        let transcript_path3 = dir.path().join("attempt3.frames");
        let mut transcript3 = fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .append(true)
            .open(&transcript_path3)?;
        write_frame(&mut transcript3, &start_bytes)?;
        let mut child3 = Command::new("/bin/sh")
            .arg(&script2)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(transcript3.try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        let input3 = Input::new();
        let cancelled3 = AtomicBool::new(false);
        let Err(err) = manual(
            &mut child3,
            transcript3,
            &transcript_path3,
            &start,
            &start_bytes,
            &input3,
            &cancelled3,
            &Lease::default(),
            |_| None,
            &mut |_| bail!("must not dispatch effect"),
        ) else {
            bail!("expected pipelined uncancelled request to fail");
        };
        assert!(
            err.to_string()
                .contains("unexpected component bytes while effect is pending"),
            "{err:#}"
        );
        Ok(())
    }

    /// Let a shell request one effect, and return what the guard was told and
    /// the types of all frames.
    fn told(script: &str, writable: bool) -> Result<(bool, String, Vec<String>)> {
        crate::ledger::identify(crate::Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        let root = tempfile::tempdir()?;
        let path = root.path().join("attempt.frames");
        let start = json!({"runId": "run", "attemptId": "a", "fencingToken": "1:a:n"});
        let start_bytes = encode(&start).context("start")?;
        let mut transcript = fs::File::options()
            .read(true)
            .append(true)
            .create(true)
            .open(&path)?;
        write_frame(&mut transcript, &start_bytes)?;
        let mut request = Vec::new();
        let frame = json!({
            "protocol": "wharfie.activity", "protocolVersion": 1, "type": "effect-request",
            "attemptId": "a", "sequence": 1, "effectId": "put-0",
            "capability": "application-state", "operation": "put-if-absent",
            "input": {"key": "k", "value": "v"},
            "requestedReplayProperties": ["idempotent", "transactional"],
        });
        write_frame(&mut request, &encode(&frame).context("request")?)?;
        fs::write(root.path().join("request"), request)?;
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                &format!("head -c {} >/dev/null; {script}", start_bytes.len() + 4),
            ])
            .current_dir(root.path())
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(transcript.try_clone()?)
            .spawn()?;
        if !writable {
            transcript = fs::File::open(&path)?;
        }
        let (mut guard, lease) = io::pipe()?;
        let result = manual(
            &mut child,
            transcript,
            &path,
            &start,
            &start_bytes,
            &Input::new(),
            &AtomicBool::new(false),
            &Lease::to(lease),
            limit(Duration::from_secs(20)),
            &mut |_| Ok(json!({"type": "effect-result"})),
        );
        let mut words = String::new();
        guard.read_to_string(&mut words)?;
        let frames = read_frames(fs::File::open(&path)?)?;
        let kinds = frames[1..].iter().map(|frame| frame["type"].to_string());
        Ok((result.is_ok(), words, kinds.collect()))
    }

    #[test]
    fn a_guard_knows_of_a_reply_before_the_transcript_does_and_until_all_is_sent() -> Result<()> {
        let request = "\"effect-request\"".to_owned();
        let both = vec![request.clone(), "\"effect-result\"".to_owned()];
        // It exits once the reply begins to arrive.
        let polite = "cat request; head -c 1 >/dev/null";
        let sent = "sent\nsending\nsent\n".to_owned();
        assert_eq!(told(polite, true)?, (true, sent, both.clone()));
        // The result can't be recorded, or nobody reads the reply.
        let unsent = "sent\nsending\n".to_owned();
        assert_eq!(told(polite, false)?, (false, unsent.clone(), vec![request]));
        let deaf = "exec 0<&-; cat request; sleep 5";
        assert_eq!(told(deaf, true)?, (false, unsent, both));
        Ok(())
    }
}
