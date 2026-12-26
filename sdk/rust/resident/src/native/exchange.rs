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
use super::{program::supervise, read_frames, watch::Input, write_frame};
use crate::{
    host::Effects,
    ledger::{Delivery, RequestFrame, check_depth, is_dispatchable_effect},
    transcript::{self, MAX_FRAME, MAX_TRANSCRIPT},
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
    sync::{Mutex, mpsc::Receiver},
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::{decode, encode};

const MAX_READ_BYTES: u64 = MAX_TRANSCRIPT + 4 * 512;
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
        loop_result = pump(
            pid,
            stdin,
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
    let mut total_read = 0_u64;
    let mut frame_count = 0_usize;
    let mut component_seq = 1_usize;
    let mut pending_logs = Vec::new();
    let mut seen_effects = BTreeSet::new();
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
            total_read = total_read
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
            ensure!(frame_count < 512, "oversized transcript");

            match frame["type"].as_str() {
                Some("log") => {
                    transcript::verify_log(&frame, attempt_id, component_seq)?;
                    component_seq += 1;
                    pending_logs.push(frame);
                }
                Some("effect-request") => {
                    // No cancellation may come between a request and its reply.
                    let mut stdin = stdin.lock().unwrap_or_else(|error| error.into_inner());
                    ensure!(
                        buf.is_empty() && transcript.metadata()?.len() == consumed_pos,
                        "unexpected component bytes while effect is pending"
                    );
                    // Reserve room for both the effect-result and the terminal frame.
                    ensure!(frame_count + 2 < 512, "oversized transcript");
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
                    let effect_id = request.effect_id.clone();
                    let delivery = Delivery::new(
                        run_id,
                        fence.to_owned(),
                        std::mem::take(&mut pending_logs),
                        request,
                    )?;
                    let reply = effects(delivery.clone())?;
                    let reply_bytes = encode(&reply).context("oversized effect reply")?;
                    ensure!(
                        transcript.metadata()?.len() == consumed_pos,
                        "unexpected component bytes during effect commit"
                    );
                    // Append the verified effect-result to .frames before
                    // unblocking the child, so a crash afterwards still leaves
                    // a complete, reconcilable transcript on disk.
                    write_frame(transcript, &reply_bytes)?;
                    consumed_pos += (4 + reply_bytes.len()) as u64;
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
