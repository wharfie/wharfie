//! Real process deaths and races. The socket controls only the resident;
//! no conclusions about dispatch or exit come from expected case data.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::os::unix::{fs::OpenOptionsExt, process::ExitStatusExt};

pub(super) fn inherit(cmd: &mut Command, channel: &UnixStream) {
    let fd = channel.as_raw_fd();
    cmd.env("WHARFIE_TEST_CONTROL_FD", fd.to_string());
    // SAFETY: fcntl on the borrowed control fd is async-signal-safe.
    unsafe {
        cmd.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

pub(super) fn arm(clock: Option<u64>, cuts: &[Value]) -> Result<(UnixStream, UnixStream)> {
    let (mut socket, peer) = UnixStream::pair()?;
    socket.set_read_timeout(Some(Duration::from_secs(10)))?;
    send(
        &mut socket,
        &json!({"version":1,"clockUnixMs":clock,"cuts":cuts}),
    )?;
    Ok((socket, peer))
}

pub(super) fn key(run: &Value, case: &str, boundary: &str, epoch: i64) -> Value {
    let run_id = &run["scope"]["runId"];
    let attempt = matches!(
        boundary,
        "claimed"
            | "started"
            | "released"
            | "mid-header"
            | "withhold-exit"
            | "capture-before-cleanup"
            | "wait-committed"
            | "reporter-ready"
            | "stale-rejected"
    )
    .then(|| {
        let mut hash = Sha256::new();
        hash.update(b"wharfie:execution-ledger-attempt:v10\0");
        hash.update(
            serde_json::to_vec(&json!({"generation":1,
            "invocationId":run["invocations"][0]["invocationId"],"runId":run_id}))
            .unwrap(),
        );
        format!("wla_{}", URL_SAFE_NO_PAD.encode(hash.finalize()))
    });
    json!({"case":case,"boundary":boundary,"occurrence":1,"runId":run_id,
        "attemptId":attempt,"epoch":(epoch>0).then_some(epoch)})
}

fn paused(t: &Trial, root: &Path, case: &str, boundary: &str) -> Result<(Owner, UnixStream)> {
    let before = t.read(root)?;
    let cut = key(&before["runs"][0], case, boundary, 2);
    let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
    let owner = t.worker(root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"] == cut, "wrong cut: {boundary}");
    Ok((owner, socket))
}

fn exited(mut owner: Owner, code: i32, class: &str) -> Result<()> {
    assert_eq!(owner.0.wait()?.code(), Some(code));
    let mut extra = Vec::new();
    owner.0.stdout.take().unwrap().read_to_end(&mut extra)?;
    ensure!(extra.is_empty(), "second worker receipt");
    owner.0.stderr.take().unwrap().read_to_end(&mut extra)?;
    ensure!(extra == class.as_bytes(), "wrong worker diagnostic");
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn root_and_admission_crashes_do_not_consume_uncommitted_epochs() -> Result<()> {
    let t = Trial::new()?;
    let baseline = t.root("baseline")?;
    let receipt = t.start(&baseline)?;
    for boundary in [
        "root-before-publication",
        "root-published",
        "admission-before-commit",
        "admission-committed",
    ] {
        let root = t.root(boundary)?;
        let publishing = boundary.starts_with("root-");
        let case = if publishing {
            "root-01"
        } else {
            "admission-01"
        };
        let (mut socket, peer) = arm(None, &[key(&receipt, case, boundary, 0)])?;
        let mut cmd = t.submit(&root, "run");
        inherit(&mut cmd, &peer);
        let mut child = Owner(cmd.spawn()?);
        drop(peer);
        let ack = receive(&mut socket)?;
        ensure!(ack["hit"] == key(&receipt, case, boundary, if publishing { 0 } else { 1 }));
        child.0.kill()?;
        assert_eq!(child.0.wait()?.signal(), Some(libc::SIGKILL));
        let committed = boundary == "admission-committed";
        let snapshot = t.read(&root)?;
        assert_eq!(
            snapshot["store"].is_null(),
            boundary == "root-before-publication"
        );
        assert_eq!(snapshot["authority"].is_null(), !committed);
        assert_eq!(
            snapshot["runs"].as_array().unwrap().len(),
            usize::from(committed)
        );
        assert_eq!(t.start(&root)?["replayed"], committed);
        assert_eq!(
            t.read(&root)?["authority"],
            json!({"state":"IDLE","epoch":1,"sessionDigest":null})
        );
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn concurrent_starts_have_one_immutable_decision() -> Result<()> {
    let t = Trial::new()?;
    for conflict in [false, true] {
        let root = t.root(if conflict { "conflict" } else { "same" })?;
        let mut second = t.submit(&root, "run");
        if conflict {
            second = t.engine(
                &root,
                &[
                    "start",
                    "check",
                    "--name",
                    "run",
                    "--json",
                    "--",
                    "/different",
                ],
            );
        }
        let a = t.submit(&root, "run").spawn()?;
        let b = second.spawn()?;
        let mut created = 0;
        for out in [a.wait_with_output()?, b.wait_with_output()?] {
            if out.status.success() {
                ensure!(out.stderr.is_empty());
                let receipt: Value = serde_json::from_slice(&out.stdout)?;
                if receipt["replayed"] == false {
                    created += 1
                } else {
                    ensure!(!conflict)
                }
            } else {
                ensure!(
                    conflict
                        && out.status.code() == Some(4)
                        && out.stdout.is_empty()
                        && out.stderr == b"CONFLICT\n"
                );
            }
        }
        assert_eq!(created, 1);
        let observed = t.read(&root)?;
        assert_eq!(observed["authority"]["epoch"], 1);
        assert_eq!(observed["runs"][0]["head"], 1);
        assert_eq!(observed["work"].as_array().unwrap().len(), 1);
    }
    Ok(())
}

#[test]
#[ignore = "requires Linux flock queues and the hosted native witness"]
fn queued_first_use_contenders_publish_only_one_revision() -> Result<()> {
    use rustix::fs::{FlockOperation, flock};
    use std::os::unix::fs::MetadataExt;

    let first = Trial::new()?;
    let mut other = Trial::new()?;
    let path = other.stage.path().join("descriptor.json");
    let mut descriptor: Value = serde_json::from_slice(&fs::read(&path)?)?;
    descriptor["inputs"]["source"] = json!(sha(b"other source\n"));
    let contents = serde_json::to_vec(&descriptor)?;
    fs::write(path, &contents)?;
    other.pin = sha(&contents);
    for (winner, loser) in [(&first, &other), (&other, &first)] {
        let root = winner.root("contended")?;
        let lock = File::open(&root)?;
        let inode = format!(":{}", lock.metadata()?.ino());
        flock(&lock, FlockOperation::LockExclusive)?;
        let queue = |t: &Trial| -> Result<Owner> {
            let child = Owner(t.submit(&root, "run").spawn()?);
            let pid = child.0.id().to_string();
            let start = Instant::now();
            while !fs::read_to_string("/proc/locks")?.lines().any(|row| {
                row.contains("-> FLOCK")
                    && row.split_whitespace().any(|s| s == pid)
                    && row.split_whitespace().any(|s| s.ends_with(&inode))
            }) {
                ensure!(start.elapsed() < Duration::from_secs(5), "not queued on root");
                thread::sleep(Duration::from_millis(5));
            }
            Ok(child)
        };
        let mut a = queue(winner)?;
        let b = queue(loser)?;
        ensure!(fs::read_dir(&root)?.next().is_none());
        drop(lock);
        ensure!(a.0.wait()?.success());
        exited(b, 5, "WRONG_STORE\n")?;
        let ledger = root.join("portable-rust/ledger");
        let bytes = fs::read(&ledger)?;
        refused(&mut loser.submit(&root, "run"), 5, "WRONG_STORE")?;
        ensure!(fs::read(ledger)? == bytes && fs::read_dir(&root)?.count() == 1);
        let state = winner.read(&root)?;
        assert_eq!(state["runs"].as_array().unwrap().len(), 1);
        assert_eq!(state["runs"][0]["head"], 1);
        assert_eq!(state["authority"]["epoch"], 1);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn preparation_failure_and_substitution_leave_the_acquired_ready_head() -> Result<()> {
    let t = Trial::new()?;
    let handler = t.stage.path().join("handler");
    let saved = t.stage.path().join("saved");
    for class in ["IO", "INTEGRITY"] {
        let root = t.root(class)?;
        t.start(&root)?;
        let before = t.read(&root)?;
        let (owner, mut socket) = paused(&t, &root, "pre-start-01", "prepared")?;
        if class == "IO" {
            send(&mut socket, &json!({"clockUnixMs":null,"inject":"IO"}))?;
        } else {
            fs::rename(&handler, &saved)?;
            fs::copy(&saved, &handler)?;
            send(&mut socket, &json!({"clockUnixMs":null}))?;
        }
        exited(owner, 6, &format!("{class}\n"))?;
        if saved.exists() {
            fs::rename(&saved, &handler)?;
        }
        let state = t.read(&root)?;
        ensure!(state["runs"] == before["runs"] && state["work"] == before["work"]);
        let digest = state["authority"]["sessionDigest"]
            .as_str()
            .context("missing session binding")?;
        ensure!(digest.len() == 64);
        assert_eq!(state["authority"]["epoch"], 2);
        assert_eq!(state["authority"]["state"], "ACTIVE");
        let inspect = t.ok(&root, &["inspect", "--name", "run", "--json"])?;
        assert_eq!(inspect["authority"], json!({"state":"ACTIVE","epoch":2}));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn unstarted_claim_advances_generation_but_every_lost_start_blocks() -> Result<()> {
    let t = Trial::new()?;
    for boundary in ["claimed", "started", "released", "mid-header"] {
        let root = t.root(boundary)?;
        let claimed = boundary == "claimed";
        t.start(&root)?;
        let case = if claimed {
            "pre-start-01"
        } else {
            "lost-start-01"
        };
        let (owner, _socket) = paused(&t, &root, case, boundary)?;
        drop(owner);
        let dead = t.read(&root)?;
        assert_eq!(dead["runs"][0]["head"], if claimed { 2 } else { 3 });
        let (_socket, peer) = arm(Some(1000), &[])?;
        let owner = t.worker(&root, Some(2), Some(&peer))?;
        wait_for(&t, &root, if claimed { "WAITING" } else { "UNCERTAIN" })?;
        t.drain(&root, owner, 3)?;
        let snapshot = t.read(&root)?;
        let run = &snapshot["runs"][0];
        let first = &run["attempts"][0];
        assert_eq!(first["status"], "ABANDONED");
        assert_eq!(first["startDigest"].is_null(), claimed);
        assert!(first["settlement"].is_null());
        if claimed {
            assert_eq!(run["head"], 6);
            assert_eq!(run["events"][2]["body"]["started"], false);
            let next = &run["attempts"][1];
            assert_eq!(next["generation"], 2);
            assert_ne!(first["attemptId"], next["attemptId"]);
            assert_ne!(first["fenceDigest"], next["fenceDigest"]);
        } else {
            assert_eq!(run["head"], 4);
            assert_eq!(run["events"][3]["body"]["started"], true);
            assert_eq!(snapshot["work"], json!([]));
            assert!(t.output(&root)?["terminal"].is_null());
            assert_eq!(t.start(&root)?["current"]["status"], "UNCERTAIN");
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn equality_is_the_first_due_pass_and_takeover_fences_a_paused_fire() -> Result<()> {
    let t = Trial::new()?;
    for replace in [false, true] {
        let root = t.root(if replace { "replace" } else { "equality" })?;
        t.start(&root)?;
        let (owner, _socket) = paused(&t, &root, "timer-replay-01", "wait-committed")?;
        drop(owner);
        let snapshot = t.read(&root)?;
        let run = &snapshot["runs"][0];
        let due = run["timer"]["dueAtUnixMs"].as_u64().unwrap();
        let cuts = if replace {
            vec![key(run, "stale-owner-01", "fire-before-commit", 3)]
        } else {
            vec![
                key(run, "timer-replay-01", "poll-empty", 3),
                key(run, "timer-replay-01", "fire-committed", 3),
            ]
        };
        let (mut socket, peer) = arm(Some(if replace { due } else { due - 1 }), &cuts)?;
        let owner = t.worker(&root, Some(2), Some(&peer))?;
        drop(peer);
        let hit = receive(&mut socket)?;
        ensure!(hit["hit"] == cuts[0]);
        assert_eq!(t.read(&root)?["runs"][0]["head"], 4);
        let (worker, epoch) = if replace {
            let (_winner, peer) = arm(Some(due + 1), &[])?;
            let winner = t.worker(&root, Some(3), Some(&peer))?;
            send(&mut socket, &json!({"clockUnixMs":due}))?;
            exited(owner, 4, "STALE_EPOCH\n")?;
            (winner, 4)
        } else {
            assert_eq!(hit["pass"], 1);
            assert_eq!(hit["nowUnixMs"], due - 1);
            assert_eq!(hit["head"], 4);
            assert_eq!(hit["timerId"], run["timer"]["timerId"]);
            assert_eq!(hit["decisions"], json!([[due-1,due,due,null]]));
            send(&mut socket, &json!({"clockUnixMs":due}))?;
            let hit = receive(&mut socket)?;
            ensure!(hit["hit"] == cuts[1]);
            assert_eq!(hit["pass"], 2);
            assert_eq!(hit["nowUnixMs"], due);
            assert_eq!(hit["head"], 4);
            assert_eq!(hit["timerId"], run["timer"]["timerId"]);
            assert_eq!(hit["decisions"], json!([[due-1,due,due,null],[due,due,null,5]]));
            assert_eq!(t.read(&root)?["runs"][0]["head"], 5);
            send(&mut socket, &json!({"clockUnixMs":due}))?;
            (owner, 3)
        };
        wait_for(&t, &root, "COMPLETED")?;
        t.drain(&root, worker, epoch)?;
        let state = t.read(&root)?;
        assert_eq!(state["runs"][0]["head"], 8);
        assert_eq!(state["runs"][0]["events"][4]["epoch"], epoch);
        assert_eq!(
            state["runs"][0]["timer"]["firedAtUnixMs"],
            due + u64::from(replace)
        );
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn wrong_attempt_generation_or_fence_cannot_settle_the_live_delivery() -> Result<()> {
    let t = Trial::new()?;
    for inject in ["stale-attempt", "stale-generation", "stale-fence"] {
        let root = t.root(inject)?;
        t.start(&root)?;
        let ready = t.read(&root)?;
        let cuts = ["reporter-ready", "stale-rejected"]
            .map(|s| key(&ready["runs"][0], "stale-owner-01", s, 2));
        let (mut socket, peer) = arm(Some(500), &cuts)?;
        let owner = t.worker(&root, None, Some(&peer))?;
        drop(peer);
        ensure!(receive(&mut socket)?["hit"] == cuts[0]);
        let before = t.read(&root)?;
        assert_eq!(before["runs"][0]["head"], 3);
        send(&mut socket, &json!({"clockUnixMs":500,"inject":inject}))?;
        ensure!(receive(&mut socket)?["hit"] == cuts[1]);
        ensure!(
            t.read(&root)? == before,
            "stale submission mutated the ledger"
        );
        send(&mut socket, &json!({"clockUnixMs":500}))?;
        wait_for(&t, &root, "WAITING")?;
        t.drain(&root, owner, 2)?;
        assert_eq!(t.read(&root)?["runs"][0]["head"], 4);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn takeover_observes_the_same_session_but_the_latest_committed_fire() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("fire-first")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cut = |s| key(&ready["runs"][0], "stale-owner-01", s, 2);
    let (mut clock, peer) = arm(Some(1000), &[cut("wait-committed"), cut("fire-committed")])?;
    let old = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut clock)?["hit"] == cut("wait-committed"));
    let waiting = t.read(&root)?;
    let due = waiting["runs"][0]["timer"]["dueAtUnixMs"].as_u64().unwrap();
    let (mut takeover, peer) = arm(Some(due + 1), &[cut("takeover-observed")])?;
    let new = thread::scope(|scope| -> Result<Owner> {
        let request = scope.spawn(|| t.worker(&root, Some(2), Some(&peer)));
        ensure!(receive(&mut takeover)?["hit"] == cut("takeover-observed"));
        send(&mut clock, &json!({"clockUnixMs":due}))?;
        ensure!(receive(&mut clock)?["hit"] == cut("fire-committed"));
        let fired = t.read(&root)?;
        ensure!(waiting["authority"] == fired["authority"]);
        assert_eq!(fired["runs"][0]["head"], 5);
        send(&mut takeover, &json!({"clockUnixMs":due+1}))?;
        request.join().unwrap()
    })?;
    send(&mut clock, &json!({"clockUnixMs":due}))?;
    exited(old, 4, "STALE_EPOCH\n")?;
    wait_for(&t, &root, "COMPLETED")?;
    let result = t.read(&root)?;
    ensure!(waiting["authority"]["sessionDigest"] != result["authority"]["sessionDigest"]);
    let events = &result["runs"][0]["events"];
    assert_eq!(events.as_array().unwrap().len(), 8);
    assert_eq!(events[4]["epoch"], 2);
    assert_eq!(events[4]["observedAtUnixMs"], due);
    assert_eq!(events[5]["epoch"], 3);
    t.drain(&root, new, 3)
}

// A FIFO as the application input lets this test observe the real open
// after delivery and hold the reader without using any witness controls.
fn hold_input(t: &Trial, root: &Path) -> Result<(Owner, File)> {
    use rustix::fs::{CWD, Mode, mkfifoat};
    fs::remove_file(&t.input)?;
    mkfifoat(CWD, t.input.as_str(), Mode::from_raw_mode(0o600))?;
    t.start(root)?;
    let owner = t.worker(root, None, None)?;
    Ok((owner, writer(t)?))
}

fn writer(t: &Trial) -> Result<File> {
    let start = Instant::now();
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&t.input)
        {
            Ok(file) => return Ok(file),
            Err(e)
                if e.raw_os_error() == Some(libc::ENXIO)
                    && start.elapsed() < Duration::from_secs(10) =>
            {
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(e.into()),
        }
    }
}

#[test]
#[ignore = "measures both actual builds against the hosted native witness"]
fn takeover_reaches_the_real_verify_read_before_a_restarted_delay() -> Result<()> {
    use rustix::fs::{CWD, Mode, mkfifoat};
    use std::time::{SystemTime, UNIX_EPOCH};

    let wall = || SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        for early in [true, false] {
            let t = Trial::stage(program)?;
            let root = t.root("real")?;
            t.start(&root)?;
            let owner = t.worker(&root, None, None)?;
            wait_for(&t, &root, "WAITING")?;
            drop(owner);
            let state = t.read(&root)?;
            let wait = &state["runs"][0];
            let timer = &wait["timer"];
            let due = timer["dueAtUnixMs"].as_u64().unwrap();
            let delay = due - timer["scheduledAtUnixMs"].as_u64().unwrap();
            fs::remove_file(&t.input)?;
            mkfifoat(CWD, t.input.as_str(), Mode::from_raw_mode(0o600))?;
            let fire = key(wait, "timer-replay-01", "fire-committed", 3);
            let (mut socket, peer) = arm(None, std::slice::from_ref(&fire))?;
            let controlled = program == ENGINE;
            let at = if early { due - delay / 2 } else { due + 1 };
            thread::sleep(Duration::from_millis(at.saturating_sub(wall())));
            ensure!(wall() >= at);
            let start = Instant::now();
            let owner = t.worker(&root, Some(2), controlled.then_some(&peer))?;
            drop(peer);
            ensure!(!early || wall() <= due - delay / 4, "late acquisition");
            if controlled {
                let hit = receive(&mut socket)?;
                ensure!(hit["hit"] == fire && hit["timerId"] == timer["timerId"]);
                let decisions = hit["decisions"].as_array().context("missing trace")?;
                assert_eq!(hit["pass"], decisions.len());
                assert_eq!(hit["head"], 4);
                let (last, defers) = decisions.split_last().context("missing decision")?;
                assert_eq!(!defers.is_empty(), early);
                for row in defers {
                    ensure!(row[0].as_u64().unwrap() < due && *row == json!([row[0],due,due,null]));
                }
                ensure!(hit["nowUnixMs"].as_u64().unwrap() >= due);
                assert_eq!(*last, json!([hit["nowUnixMs"],due,null,5]));
                send(&mut socket, &json!({"clockUnixMs":null}))?;
            }
            let mut input = writer(&t)?;
            ensure!(wall() >= due && start.elapsed() < Duration::from_millis(delay));
            input.write_all(b"bravo\n")?;
            drop(input);
            wait_for(&t, &root, "COMPLETED")?;
            t.drain(&root, owner, 3)?;
            assert_eq!(t.output(&root)?["terminal"]["result"]["stable"], false);
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn independent_guard_finishes_but_cannot_publish_after_interrupted_drain() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("interrupt")?;
    let (owner, mut input) = hold_input(&t, &root)?;
    let active = t.read(&root)?;
    let drainer = Owner(
        t.engine(&root, &["drain", "--epoch", "2", "--json"])
            .spawn()?,
    );
    let start = Instant::now();
    while t.read(&root)?["authority"]["state"] != "DRAINING" {
        ensure!(start.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(20));
    }
    drop(drainer);
    drop(owner);
    input.write_all(b"alpha\n")?;
    drop(input);
    let dir = root.join("portable-rust/attempts");
    let start = Instant::now();
    let receipt = loop {
        if let Some(path) = fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| {
                p.extension().is_some_and(|x| x == "exit")
                    && p.metadata().is_ok_and(|m| m.len() > 0)
            })
        {
            break path;
        }
        ensure!(
            start.elapsed() < Duration::from_secs(10),
            "guard did not finish"
        );
        thread::sleep(Duration::from_millis(20));
    };
    let exit: Value = serde_json::from_slice(&fs::read(&receipt)?)?;
    assert_eq!(
        exit,
        json!({"leaderExitCode":0,"groupExited":true,"stdoutEnded":true})
    );
    let mut frames = File::open(receipt.with_extension("frames"))?;
    ensure!(receive(&mut frames)?["type"] == "start");
    ensure!(receive(&mut frames)?["result"]["sha256"] == sha(b"alpha\n"));
    ensure!(frames.read(&mut [0])? == 0);
    let state = t.read(&root)?;
    assert_eq!(state["runs"][0]["head"], 3);
    assert_eq!(state["authority"]["state"], "DRAINING");
    ensure!(state["authority"]["sessionDigest"] == active["authority"]["sessionDigest"]);
    let owner = t.worker(&root, Some(2), None)?;
    t.drain(&root, owner, 3)?;
    assert_eq!(t.output(&root)?["snapshot"]["status"], "BLOCKED");
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_live_superseded_owner_waits_for_its_guard_and_cannot_settle() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("late")?;
    let (mut old, mut input) = hold_input(&t, &root)?;
    let new = t.worker(&root, Some(2), None)?;
    let before = t.read(&root)?;
    assert_eq!(before["runs"][0]["cursor"]["current"]["status"], "UNCERTAIN");
    ensure!(old.0.try_wait()?.is_none(), "old owner abandoned supervision");
    input.write_all(b"alpha\n")?;
    drop(input);
    exited(old, 4, "STALE_EPOCH\n")?;
    ensure!(before == t.read(&root)?, "stale worker published a result");
    t.drain(&root, new, 3)
}

#[test]
#[ignore = "uses the actual 60 second exercise watchdog on the hosted runner"]
fn the_real_guard_watchdog_outlives_the_owner() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("watchdog")?;
    let (owner, writer) = hold_input(&t, &root)?;
    let start = Instant::now();
    drop(owner);
    // Poll for the actual reader to leave. No bytes or EOF are supplied.
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let mut fds = [PollFd::new(&writer, PollFlags::ERR)];
    let limit = Timespec { tv_sec: 65, tv_nsec: 0 };
    ensure!(poll(&mut fds, Some(&limit))? == 1);
    ensure!(fds[0].revents().contains(PollFlags::ERR));
    ensure!(start.elapsed() >= Duration::from_secs(59), "guard died early");
    drop(writer);
    let snapshot = t.read(&root)?;
    assert_eq!(snapshot["runs"][0]["head"], 3);
    let new = t.worker(&root, Some(2), None)?;
    t.drain(&root, new, 3)?;
    let state = t.read(&root)?;
    assert_eq!(state["runs"][0]["head"], 4);
    assert_eq!(state["runs"][0]["cursor"]["current"]["status"], "UNCERTAIN");
    assert!(state["runs"][0]["attempts"][0]["settlement"].is_null());
    Ok(())
}
