//! Native commits normally unlink their own transcript. A crash between
//! commit and unlink, or reconciliation, can leave a duplicate behind.
use super::{ids, read_first_frame, read_frames, transcript, transcript_name};
use crate::ledger::{Phase, Run, Step};
use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{AtFlags, FlockOperation, Mode, OFlags, flock, fstat, open, openat, statat, unlinkat},
    io::Errno,
};
use std::{fs::File, os::unix::fs::MetadataExt, path::Path};

/// Which attempt of a run a transcript belongs to.
pub(crate) struct Attempt {
    pub step: usize,
    /// Counted from one for each step.
    pub generation: u32,
    /// A later attempt at the same step took its place.
    pub replaced: bool,
}

struct Transcript {
    name: String,
    activity: String,
    invocation_id: String,
    attempt_id: String,
    fence: String,
    run_id: String,
    revision: String,
    launch_failed: bool,
    replaced: bool,
}

pub(crate) struct Transcripts {
    directory: Option<File>,
    copies: Vec<Transcript>,
}

impl Transcripts {
    pub fn open(control: &str) -> Result<Self> {
        let parent = Path::new(control)
            .parent()
            .context("missing store directory")?;
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let store = open(parent, flags, Mode::empty())?;
        let directory = match openat(store, "attempts", flags, Mode::empty()) {
            Ok(fd) => Some(File::from(fd)),
            Err(Errno::NOENT) => None,
            Err(error) => return Err(error).context("open native attempts directory"),
        };
        Ok(Self {
            directory,
            copies: vec![],
        })
    }

    pub fn present(&self) -> bool {
        self.directory.is_some()
    }

    // The directory can contain another app's files. Never glob, use a path
    // from a request or follow an operator-supplied reconciliation path.
    pub fn check(&mut self, run: &Run, attempt: Attempt, epoch: i64, nonce: &str) -> Result<()> {
        let Some(dir) = &self.directory else {
            return Ok(());
        };
        let request = &run.request;
        let Some(Step::Activity {
            activity,
            attempt_id,
            invocation_id,
            ..
        }) = request.steps.get(attempt.step)
        else {
            anyhow::bail!("missing recorded activity")
        };
        // Build exactly one leaf from a hex nonce and a derived attempt ID.
        ensure!(
            nonce.len() == 32
                && nonce.bytes().all(|b| b.is_ascii_hexdigit())
                && run.name().len() <= 512
                && invocation_id.len() <= 512,
            "invalid attempt identity"
        );
        let run_id = if run.manual() {
            ids::direct_run(&request.app_id, run.name())
        } else {
            ids::workflow_run(&request.app_id, run.name())
        };
        ensure!(
            request.run_id == run_id && *attempt_id == ids::attempt(&run_id, invocation_id),
            "attempt identity disagrees with its run"
        );
        let attempt_id = ids::repeated_attempt(&run_id, invocation_id, attempt.generation);
        let fence = format!("{epoch}:{attempt_id}:{nonce}");
        let name = transcript_name(&fence);
        match statat(dir, name.as_str(), AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => return Ok(()),
            entry => entry?,
        };
        self.copies.push(Transcript {
            name,
            activity: activity.clone(),
            invocation_id: invocation_id.clone(),
            attempt_id,
            launch_failed: run.attempt_fence.as_ref() == Some(&fence)
                && matches!(&run.phase, Phase::Failed { error }
                    if error["code"] == "activity-not-started" && error["name"] == "ActivityLaunchError"),
            replaced: attempt.replaced,
            fence,
            run_id,
            revision: request.revision_id.clone(),
        });
        Ok(())
    }

    pub fn finish(self, dry_run: bool) -> Result<usize> {
        let Some(dir) = self.directory else {
            return Ok(0);
        };
        for copy in &self.copies {
            copy.verify(&dir, dry_run).with_context(|| {
                format!(
                    "cannot clean the transcript for attempt {}",
                    copy.attempt_id
                )
            })?;
        }
        if !dry_run && !self.copies.is_empty() {
            dir.sync_all()?;
        }
        Ok(self.copies.len())
    }
}

impl Transcript {
    fn verify(&self, dir: &File, dry_run: bool) -> Result<()> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let name = self.name.as_str();
        let file = File::from(openat(dir, name, flags, Mode::empty())?);
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == rustix::process::geteuid().as_raw(),
            "expected an operator-owned, single-link transcript"
        );
        flock(&file, FlockOperation::NonBlockingLockExclusive).context("attempt still in use")?;
        // An interruption can cut off any frame, even the first. The name has
        // the nonce of that attempt, and nobody can settle it any more.
        let frames = if self.replaced {
            read_first_frame(file.try_clone()?)?.into_iter().collect()
        } else {
            read_frames(file.try_clone()?)?
        };
        if let Some((start, rest)) = frames.split_first() {
            ensure!(
                start["runId"] == self.run_id
                    && start["revisionId"] == self.revision
                    && start["activityId"] == self.activity
                    && start["invocationId"] == self.invocation_id
                    && start["attemptId"] == self.attempt_id
                    && start["fencingToken"] == self.fence,
                "transcript belongs to another attempt"
            );
            // Waiting persists the start before sending it to the child. If
            // delivery failed there is a committed failure but no child reply.
            if self.launch_failed && rest.is_empty() {
                ensure!(
                    start["protocol"] == "wharfie.activity"
                        && start["protocolVersion"] == 1
                        && start["type"] == "start",
                    "invalid start frame"
                );
            } else if !self.replaced {
                transcript::verify_evidence(start, rest)?;
            }
        } else {
            ensure!(self.replaced, "empty transcript");
        }
        if !dry_run {
            let actual = fstat(&file)?;
            let entry = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
            ensure!(
                entry.st_dev == actual.st_dev
                    && entry.st_ino == actual.st_ino
                    && entry.st_nlink == 1,
                "transcript changed during cleanup"
            );
            unlinkat(dir, name, AtFlags::empty())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Host, Identity, Start,
        ledger::{Event, Ledger, McpCaller, Resolution, Work, identify, retries::Repeat},
        native::{attempts_directory, manifest::Manifest, write_frame},
    };
    use serde_json::{Value, json};
    use std::{fs, os::unix::fs::symlink, path::PathBuf};

    fn app() -> Result<Manifest> {
        identify(Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        let step = |id| {
            json!({
                "id": id, "kind":"activity", "activity":"read", "input":{"kind":"workflow-input"}
            })
        };
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"effects"},
            "activities":{"read":{"uncertainty":{"writerGroup":"files"}}},
            "workflows":{
                "two":{"steps":[step("first"), step("second")]},
                "timer":{"steps":[{"kind":"timer","id":"later","delayMs":60000}]},
                "wait":{"steps":[{"kind":"signal","id":"yes"}]}
            }
        });
        Manifest::parse(&manifest.to_string(), ["read"].into_iter())
    }

    fn leftover(dir: &Path, start: &Value) -> Result<PathBuf> {
        let path = dir.join(transcript_name(start["fencingToken"].as_str().unwrap()));
        let end = json!({
            "protocol":"wharfie.activity", "protocolVersion":1, "type":"completed",
            "attemptId":start["attemptId"], "sequence":1, "result":"secret"
        });
        let mut file = File::create(&path)?;
        for frame in [start, &end] {
            write_frame(&mut file, &serde_json::to_vec(frame)?)?;
        }
        Ok(path)
    }

    // A sibling test can fork while a transcript is locked. Keep a duplicate
    // through the retry to model that child, and release the lock explicitly.
    fn refuse_busy_copy(db: &mut Ledger, before: u64, locked: File) -> Result<File> {
        super::super::guard::share(&locked);
        let inherited = locked.try_clone()?;
        let error = db.prune(before, false).unwrap_err();
        assert_eq!(error.downcast_ref::<Errno>(), Some(&Errno::WOULDBLOCK));
        locked.unlock()?;
        Ok(inherited)
    }

    #[test]
    fn prune_recognizes_a_start_only_copy_after_a_launch_failure() -> Result<()> {
        let app = app()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let dir = attempts_directory(root.path(), "effects")?;
        fs::create_dir(&dir)?;
        let mut session = db.start(
            "failed",
            app.start_activity("revision", "failed", "read", Value::Null)?,
        )?;
        let start = db.begin_attempt(&mut session, 1)?;
        let path = dir.join(transcript_name(session.run.attempt_fence.as_ref().unwrap()));
        write_frame(&mut File::create(&path)?, &serde_json::to_vec(&start)?)?;
        // The start was persisted but never reached the child. The resident
        // died after committing this failure, before Runner::committed.
        db.commit(
            &mut session,
            Event::Failed {
                error: json!({"code":"activity-not-started","name":"ActivityLaunchError"}),
                logs: vec![],
            },
            2,
        )?;
        let link = root.path().join("other");
        fs::hard_link(&path, &link)?;
        assert!(db.prune(3, false).is_err());
        fs::remove_file(link)?;
        assert_eq!(
            Ledger::read_only(root.path())?.prune(3, true)?["transcripts"],
            1
        );
        assert!(path.exists());
        assert_eq!(db.prune(3, false)?["removed"], 1);
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn prune_removes_what_is_left_of_a_replaced_attempt() -> Result<()> {
        let step = json!({
            "id":"only", "kind":"activity", "activity":"read", "input":{"kind":"workflow-input"},
            "retryInterrupted":{"attempts":4, "backoffMs":1}
        });
        let manifest = json!({
            "kind":"wharfie.native-app", "schemaVersion":1, "app":{"id":"effects"},
            "activities":{"read":{"uncertainty":"read-only"}},
            "workflows":{"work":{"steps":[step]}}
        });
        let host = super::super::Native::registered(
            &manifest.to_string(),
            ["read"].into_iter(),
            std::iter::empty(),
        )?;
        let root = tempfile::tempdir()?;
        let identity = host.identity();
        let mut db = Ledger::open_with_identity(root.path(), true, identity, true)?;
        let dir = attempts_directory(root.path(), host.manifest.app_id())?;
        fs::create_dir(&dir)?;
        let start = Start::Workflow("work".into(), json!("secret"));
        db.enqueue("work", host.prepare("work", start)?)?;
        let epoch = db.acquire_worker(None)?;
        let Work::Attempt(mut session, mut frame) = db.next_work(epoch, true)? else {
            anyhow::bail!("expected an attempt");
        };
        let mut files = Vec::new();
        let mut now = crate::now_ms()?;
        // Cut off before the start, inside a later frame and nowhere.
        for cut in [0, 1, 2] {
            let path = leftover(&dir, &frame)?;
            let length = path.metadata()?.len();
            let kept = [3, length - 1, length][cut];
            File::options().write(true).open(&path)?.set_len(kept)?;
            files.push(path);
            db.abandon(&mut session, now)?;
            now += 2000;
            let claimed = db.repeat(&host, root.path(), epoch, || Ok(now), true)?;
            let Repeat::Claimed(next, start) = claimed else {
                anyhow::bail!("expected a retry");
            };
            (session, frame) = (next, start);
        }
        // The attempt that counts still needs its whole transcript.
        let last = leftover(&dir, &frame)?;
        let length = last.metadata()?.len();
        let done = Event::Completed {
            result: json!("secret"),
            logs: vec![],
        };
        db.commit(&mut session, done, now)?;
        db.request_stop(epoch)?;
        db.release_worker(epoch)?;
        File::options()
            .write(true)
            .open(&last)?
            .set_len(length - 1)?;
        assert!(db.prune(u64::MAX, false).is_err());
        assert!(files.iter().all(|path| !path.exists()));
        fs::remove_file(&last)?;
        leftover(&dir, &frame)?;
        for path in &files {
            File::create(path)?;
        }
        // Not even a replaced attempt accepts another one's transcript.
        fs::copy(&last, &files[0])?;
        let error = db.prune(u64::MAX, false).unwrap_err();
        let reason = error.root_cause().to_string();
        assert_eq!(reason, "transcript belongs to another attempt");
        // Truncating the rejected copy would reuse its inode. A concurrent
        // fork can still hold the verifier's exclusive lock until exec.
        fs::remove_file(&files[0])?;
        let _inherited = refuse_busy_copy(&mut db, u64::MAX, File::create_new(&files[0])?)?;
        leftover(&dir, &frame)?;
        assert_eq!(db.prune(u64::MAX, false)?["removed"], 1);
        assert!(files.iter().chain([&last]).all(|path| !path.exists()));
        let policies: usize =
            db.0.query_row("SELECT count(*) FROM step_retries", [], |r| r.get(0))?;
        assert_eq!(policies, 0);
        Ok(())
    }

    #[test]
    fn prune_uses_the_original_fence_after_takeover_and_reconciliation() -> Result<()> {
        let app = app()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let dir = attempts_directory(root.path(), "effects")?;
        fs::create_dir(&dir)?;
        let mut session = db.start(
            "lost",
            app.start_activity("revision", "lost", "read", Value::Null)?,
        )?;
        let start = db.begin_attempt(&mut session, 1)?;
        let path = leftover(&dir, &start)?;
        let frames = read_frames(File::open(&path)?)?;
        let evidence = json!({
            "start":start, "terminal":frames[1], "status":"completed", "frames":frames,
        });
        let mut replacement = db.takeover("lost", session.run.epoch)?;
        db.abandon(&mut replacement, 2)?;
        db.reconcile("lost", "settle", Resolution::Evidence(evidence))?;
        // A mere start isn't evidence of a completed activity.
        write_frame(&mut File::create(&path)?, &serde_json::to_vec(&start)?)?;
        assert!(db.prune(u64::MAX, false).is_err());
        assert!(path.exists());
        leftover(&dir, &start)?;
        assert_eq!(db.prune(u64::MAX, false)?["transcripts"], 1);
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn prune_checks_every_attempt_and_retries_after_interrupted_cleanup() -> Result<()> {
        let app = app()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let dir = attempts_directory(root.path(), "effects")?;
        fs::create_dir(&dir)?;
        let request = app.start_workflow("revision", "old", "two", json!("secret"))?;
        let mut session = db.start("old", request.clone())?;
        let mut files = Vec::new();
        for time in [1, 3] {
            let start = db.begin_attempt(&mut session, time)?;
            files.push(leftover(&dir, &start)?);
            db.commit(
                &mut session,
                Event::Completed {
                    result: json!("secret"),
                    logs: vec![],
                },
                time + 1,
            )?;
        }
        let unrelated = dir.join("unrelated.frames");
        fs::write(&unrelated, b"private")?;
        let mut reader = Ledger::read_only(root.path())?;
        assert_eq!(reader.prune(4, true)?["eligible"], 0);
        let preview = reader.prune(5, true)?;
        assert_eq!(preview["transcripts"], 2);
        assert_eq!(preview["removed"], 0);
        assert!(!preview.to_string().contains("secret"));
        assert!(files.iter().all(|f| f.exists()));
        assert!(!db.0.table_exists(Some("main"), "pruned_runs")?);
        // A valid transcript reached through a symlink is not ours to unlink.
        let elsewhere = root.path().join("saved");
        fs::rename(&files[1], &elsewhere)?;
        symlink(&elsewhere, &files[1])?;
        assert!(db.prune(5, false).is_err());
        assert!(files[1].is_symlink() && elsewhere.exists());
        assert!(!files[0].exists());
        assert_eq!(Ledger::inspect(root.path(), "old")?.output()?, "secret");
        fs::remove_file(&files[1])?;
        fs::rename(&elsewhere, &files[1])?;
        let _inherited = refuse_busy_copy(&mut db, 5, File::open(&files[1])?)?;
        let receipt = db.prune(5, false)?;
        assert_eq!(receipt["transcripts"], 1);
        assert_eq!(receipt["removed"], 1);
        assert!(!files[1].exists());
        assert_eq!(fs::read(unrelated)?, b"private");
        assert!(db.start("old", request.clone()).is_err());
        assert!(db.enqueue("old", request).is_err());
        assert_eq!(db.prune(5, false)?["removed"], 0);
        db.0.execute_batch("BEGIN; DROP TABLE pruned_runs;")?;
        assert!(crate::ledger::check_schema_version(&db.0).is_err());
        db.0.execute_batch("ROLLBACK;")?;
        db.0.execute_batch("DROP TRIGGER protect_pruned_runs;")?;
        assert!(Ledger::open(root.path(), false).is_err());
        Ok(())
    }

    #[test]
    fn prune_preserves_open_and_uncertain_writers_and_delivery_decisions() -> Result<()> {
        let app = app()?;
        let root = tempfile::tempdir()?;
        let mut db = Ledger::open(root.path(), true)?;
        let request = |name| app.start_activity("revision", name, "read", Value::Null);
        let mut failed = db.start("failed", request("failed")?)?;
        db.begin_attempt(&mut failed, 1)?;
        let log = serde_json::from_value(json!({"level":"info","message":"secret","fields":{}}))?;
        db.commit(
            &mut failed,
            Event::Failed {
                error: json!("secret"),
                logs: vec![log],
            },
            2,
        )?;
        let mut session = db.start("unknown", request("unknown")?)?;
        let frame = db.begin_attempt(&mut session, 1)?;
        assert!(db.prune(3, false).is_err());
        db.abandon(&mut session, 2)?;
        let dir = attempts_directory(root.path(), "effects")?;
        fs::create_dir(&dir)?;
        let evidence = leftover(&dir, &frame)?;
        db.enqueue("ready", request("ready")?)?;
        db.enqueue(
            "timer",
            app.start_workflow("revision", "timer", "timer", Value::Null)?,
        )?;
        for name in ["accepted", "waiting"] {
            db.enqueue(
                name,
                app.start_workflow("revision", name, "wait", Value::Null)?,
            )?;
        }
        db.signal("accepted", "yes", "delivery", Value::Null)?;
        db.enqueue("rejected", request("rejected")?)?;
        db.cancel("rejected", "stop")?;
        assert_eq!(
            db.signal("rejected", "yes", "late", Value::Null)?["outcome"],
            "rejected"
        );
        let mut mcp = app.start_workflow("revision", "mcp-call", "two", Value::Null)?;
        mcp.mcp_caller = Some(McpCaller::new("tool", json!({"client":"secret"}))?);
        db.enqueue("mcp-call", mcp.clone())?;
        db.cancel("mcp-call", "stop")?;
        let mut named = app.start_workflow("revision", "mcp-named", "two", Value::Null)?;
        named.mcp_caller = Some(McpCaller::new("Tool_v2", json!({"client":"secret"}))?);
        db.enqueue("mcp-named", named)?;
        db.cancel("mcp-named", "stop-named")?;
        let report = db.prune(u64::MAX, false)?;
        assert_eq!(report["byStatus"], json!({"FAILED":1, "CANCELLED":2}));
        assert_eq!(report["logs"], 1);
        assert!(!report.to_string().contains("secret"));
        assert!(evidence.exists());
        assert_eq!(
            Ledger::inspect(root.path(), "timer")?.summary()["status"],
            "WAITING"
        );
        assert_eq!(
            db.signal("rejected", "yes", "late", Value::Null)?["reused"],
            true
        );
        assert_eq!(
            Ledger::inspect(root.path(), "unknown")?.summary()["holdsWriterGroup"],
            true
        );
        assert_eq!(
            db.signal("accepted", "yes", "delivery", Value::Null)?["reused"],
            true
        );
        assert!(
            db.signal("waiting", "yes", "delivery", Value::Null)
                .is_err()
        );
        assert!(db.cancel("mcp-call", "stop").is_err());
        assert!(db.enqueue("mcp-call", mcp).is_err());
        for table in [
            "mcp_starts",
            "mcp_client_metadata",
            "mcp_named_starts",
            "cancellations",
        ] {
            let count: usize = db.0.query_row(
                &format!("SELECT count(*) FROM {table} WHERE name IN ('mcp-call', 'mcp-named')"),
                [],
                |r| r.get(0),
            )?;
            assert_eq!(count, 0);
        }
        Ok(())
    }

    #[test]
    fn prune_preview_never_creates_or_migrates_a_store() -> Result<()> {
        let _app = app()?;
        let root = tempfile::tempdir()?;
        let path = root.path().join("absent");
        assert!(Ledger::read_only(&path).is_err());
        assert!(!path.exists());
        let db = Ledger::open(&path, true)?;
        db.0.execute_batch("DROP TABLE writers; DROP TABLE cancellations; BEGIN IMMEDIATE;")?;
        let report = Ledger::read_only(&path)?.prune(100, true)?;
        assert_eq!(report["eligible"], 0);
        for name in ["pruned_runs", "writers", "cancellations"] {
            assert!(!db.0.table_exists(Some("main"), name)?);
        }
        assert!(!attempts_directory(&path, "effects")?.exists());
        Ok(())
    }
}
