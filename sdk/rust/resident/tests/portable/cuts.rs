//! Real process deaths and races. The socket controls only the resident;
//! no conclusions about dispatch or exit come from expected case data.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::os::unix::{fs::OpenOptionsExt, process::ExitStatusExt};
use std::time::{SystemTime, UNIX_EPOCH};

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
            | "before-grant"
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

pub(super) fn paused(
    t: &Trial,
    root: &Path,
    case: &str,
    boundary: &str,
) -> Result<(Owner, UnixStream)> {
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

fn child_of(parent: u32) -> Result<u32> {
    let children = fs::read_to_string(format!("/proc/{parent}/task/{parent}/children"))?;
    Ok(children.trim().parse()?)
}

fn signal(pid: u32, signal: rustix::process::Signal) -> Result<()> {
    let pid = rustix::process::Pid::from_raw(pid.try_into()?).context("bad pid")?;
    rustix::process::kill_process(pid, signal)?;
    Ok(())
}

fn stop(pid: u32) -> Result<()> {
    signal(pid, rustix::process::Signal::STOP)?;
    let start = Instant::now();
    while !fs::read_to_string(format!("/proc/{pid}/stat"))?.contains(") T ") {
        ensure!(start.elapsed() < Duration::from_secs(2));
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

fn gone(pid: u32) -> Result<()> {
    let start = Instant::now();
    while Path::new(&format!("/proc/{pid}")).try_exists()? {
        ensure!(start.elapsed() < Duration::from_secs(6), "child not reaped");
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn wall() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn queued(fd: &impl AsRawFd) -> Result<usize> {
    let mut count: libc::c_int = 0;
    // SAFETY: FIONREAD stores a single int on this live pipe or socket.
    let rc = unsafe { libc::ioctl(fd.as_raw_fd(), libc::FIONREAD, &mut count) };
    ensure!(rc == 0, "FIONREAD: {}", io::Error::last_os_error());
    Ok(count.try_into()?)
}

pub(super) fn after_entry(t: &Trial, bytes: &[u8]) -> Result<()> {
    use rustix::{
        fs::{CWD, Mode, mkfifoat},
        process::{Pid, Signal, kill_process_group},
    };
    let root = t.root("after-entry")?;
    fs::remove_file(&t.input)?;
    mkfifoat(CWD, t.input.as_str(), Mode::from_raw_mode(0o600))?;
    doc(&mut t.submit(&root, "lost-start"))?;
    let owner = t.worker(&root, None, None)?;
    // The real handler opens input only after syncing its entry.
    let hold = writer(t)?;
    let app = child_of(child_of(owner.0.id())?)?;
    let pid = Pid::from_raw(app.try_into()?).context("bad pid")?;
    let active = t.read(&root)?;
    ensure!(active["runs"][0]["head"] == 3);
    drop(owner);
    kill_process_group(pid, Signal::KILL)?;
    gone(app)?;
    drop(hold);
    ensure!(t.read(&root)? == active);
    let new = t.worker(&root, Some(2), None)?;
    t.drain(&root, new, 3)?;
    let blocked = t.read(&root)?;
    let run = &blocked["runs"][0];
    ensure!(run["head"] == 4 && run["cursor"]["disposition"] == "ACTIVITY_UNCERTAIN");
    let output = t.ok(
        &root,
        &["output", "--name", "lost-start", CONFIRM, "--json"],
    )?;
    ensure!(output["snapshot"]["status"] == "BLOCKED" && output["terminal"].is_null());
    t.verify(&root, run, bytes, None)?;
    ensure!(t.read(&root)? == blocked, "verification changed lost start");
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn loss_of_the_prepared_guard_leaves_the_original_activation() -> Result<()> {
    use rustix::process::Signal;
    let t = Trial::new()?;
    for (name, stop) in [("dead", Signal::KILL), ("stopped", Signal::STOP)] {
        let root = t.root(name)?;
        t.start(&root)?;
        let (owner, mut socket) = paused(&t, &root, "pre-start-01", "prepared")?;
        let ready = t.read(&root)?;
        let guard = child_of(owner.0.id())?;
        signal(guard, stop)?;
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        exited(owner, 6, "IO\n")?;
        gone(guard)?;
        ensure!(t.read(&root)? == ready);
        ensure!(ready["runs"][0]["cursor"]["disposition"] == "ACTIVITY_RUNNABLE");
        ensure!(
            fs::read_dir(root.join("portable-rust/attempts"))?
                .next()
                .is_none()
        );
        ensure!(t.stage.path().join("witness/init").metadata()?.len() == 0);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_stopped_guard_cannot_hold_the_worker_or_leave_a_live_group() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("stopped-guard")?;
    let (owner, hold) = hold_input(&t, &root)?;
    let guard = child_of(owner.0.id())?;
    let app = child_of(guard)?;
    let scratch = fs::read_link(format!("/proc/{app}/cwd"))?;
    signal(guard, rustix::process::Signal::STOP)?;
    wait_for(&t, &root, "UNCERTAIN")?;
    gone(guard)?;
    gone(app)?;
    ensure!(!scratch.try_exists()?);
    drop(hold);
    t.drain(&root, owner, 2)?;
    no_loose_evidence(&root)?;
    let blocked = t.read(&root)?;
    ensure!(blocked["runs"][0]["head"] == 4 && blocked["work"] == json!([]));
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_real_helper_is_adopted_and_reaped_on_leader_or_guard_death() -> Result<()> {
    use rustix::process::{Pid, Signal, getpgid};
    for target in ["leader", "guard", "forced"] {
        let t = Trial::new()?;
        let root = t.root("helper")?;
        let witness = t.stage.path().join("witness");
        for name in ["spawn-helper", "hold-entry"] {
            File::create_new(witness.join(name))?;
        }
        t.start(&root)?;
        let cut = key(&Value::Null, "guard-01", "guard-before-sweep", 0);
        let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
        let owner = t.worker(&root, None, (target == "forced").then_some(&peer))?;
        drop(peer);
        let begin = Instant::now();
        while fs::metadata(witness.join("helper-ready"))?.len() == 0 {
            ensure!(begin.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(5));
        }
        let record: Value = serde_json::from_slice(&fs::read(witness.join("helpers"))?)?;
        let helper: u32 = record["pid"].as_u64().context("missing PID")?.try_into()?;
        let guard = child_of(owner.0.id())?;
        let leader = child_of(guard)?;
        ensure!(record["pgid"] == leader);
        let started = t.read(&root)?;
        ensure!(record["attemptId"] == started["runs"][0]["attempts"][0]["attemptId"]);
        let parent = fs::read_to_string(format!("/proc/{helper}/status"))?;
        ensure!(parent.lines().any(|s| s == format!("PPid:\t{leader}")));
        let pid = Pid::from_raw(helper.try_into()?).context("invalid helper")?;
        ensure!(Some(getpgid(Some(pid))?) == Pid::from_raw(leader.try_into()?));
        let scratch = fs::read_link(format!("/proc/{leader}/cwd"))?;
        ensure!(t.read(&root)?["runs"][0]["head"] == 3);
        if target == "forced" {
            signal(guard, Signal::STOP)?;
            ensure!(receive(&mut socket)?["hit"] == cut);
            gone(guard)?;
            // Let the entire guard-kill budget pass before the first
            // adoption sweep. The two live descendants still need reaping.
            stop(owner.0.id())?;
            send(&mut socket, &json!({"clockUnixMs":null}))?;
            thread::sleep(Duration::from_millis(5200));
            ensure!(Some(getpgid(Some(pid))?) == Pid::from_raw(leader.try_into()?));
            let status = fs::read_to_string(format!("/proc/{leader}/status"))?;
            let parent = format!("PPid:\t{}", owner.0.id());
            ensure!(status.lines().any(|line| line == parent.as_str()));
            ensure!(t.read(&root)? == started && scratch.exists());
            signal(owner.0.id(), Signal::CONT)?;
        } else {
            signal(if target == "guard" { guard } else { leader }, Signal::KILL)?;
        }
        let cleanup = Instant::now();
        wait_for(&t, &root, "UNCERTAIN")?;
        for pid in [helper, leader, guard] {
            gone(pid)?;
        }
        ensure!(!scratch.try_exists()?);
        ensure!(cleanup.elapsed() < Duration::from_secs(5));
        t.drain(&root, owner, 2)?;
        no_loose_evidence(&root)?;
        let run = &t.read(&root)?["runs"][0];
        ensure!(run["head"] == 4 && run["attempts"][0]["settlement"].is_null());
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_spilled_journal_is_recovered_only_by_its_bound_operator() -> Result<()> {
    use rusqlite::{Connection, ErrorCode, OpenFlags};
    let t = Trial::new()?;
    let live = t.root("live")?;
    t.start(&live)?;
    let clean = t.read(&live)?;
    let src = live.join("portable-rust");
    let writer = Connection::open(src.join("ledger"))?;
    writer.execute_batch(
        "PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE;
         UPDATE projections SET data='spilled';
         UPDATE authority SET epoch=99,revision='not-committed';",
    )?;
    writer.cache_flush()?;
    for action in ["inspect", "start", "output"] {
        let root = t.root(action)?;
        let dir = root.join("portable-rust");
        mkdir(&dir)?;
        mkdir(&dir.join("attempts"))?;
        for name in ["binding", "ledger", "ledger-journal"] {
            fs::copy(src.join(name), dir.join(name))?;
        }
        let path = dir.join("ledger");
        let journal = dir.join("ledger-journal");
        let probe = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let error = probe
            .execute_batch("SELECT * FROM sqlite_schema")
            .unwrap_err();
        assert_eq!(error.sqlite_error_code(), Some(ErrorCode::ReadOnly));
        drop(probe);
        let spilled = fs::read(&path)?;
        let rollback = fs::read(&journal)?;
        refused(&mut t.command(&root, Path::new(READER)), 6, "INTEGRITY")?;
        let binding = fs::read(dir.join("binding"))?;
        fs::write(dir.join("binding"), b"{}")?;
        refused(&mut t.submit(&root, "run"), 5, "WRONG_STORE")?;
        ensure!(spilled == fs::read(&path)? && rollback == fs::read(&journal)?);
        fs::write(dir.join("binding"), binding)?;
        match action {
            "start" => ensure!(t.start(&root)?["replayed"] == true),
            "output" => ensure!(t.output(&root)?["snapshot"]["lastSequence"] == 1),
            _ => ensure!(
                t.ok(&root, &["inspect", "--name", "run", "--json"])?["current"]["status"]
                    == "READY"
            ),
        }
        ensure!(!journal.try_exists()? && t.read(&root)? == clean);
    }
    writer.execute_batch("ROLLBACK")?;
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn ordinary_worker_contention_has_one_acquisition_and_one_active_refusal() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("workers")?;
    t.start(&root)?;
    let spawn = || {
        t.engine(&root, &["worker", "--slots", "1", "--json"])
            .spawn()
            .map(Owner)
    };
    let (mut a, mut b) = (spawn()?, spawn()?);
    let start = Instant::now();
    let (mut winner, loser) = loop {
        if a.0.try_wait()?.is_some() {
            break (b, a);
        }
        if b.0.try_wait()?.is_some() {
            break (a, b);
        }
        ensure!(start.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(5));
    };
    exited(loser, 4, "OWNER_ACTIVE\n")?;
    let mut receipt = String::new();
    BufReader::new(winner.0.stdout.as_mut().unwrap()).read_line(&mut receipt)?;
    ensure!(serde_json::from_str::<Value>(&receipt)?["epoch"] == 2);
    t.drain(&root, winner, 2)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn admission_binds_the_original_active_session_through_replacement_and_replay() -> Result<()> {
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        active_admission(Trial::stage(program)?, program == ENGINE)?;
    }
    Ok(())
}

fn active_admission(t: Trial, instrumented: bool) -> Result<()> {
    let root = t.root("provenance")?;
    let (owner, hold) = hold_input(&t, &root)?;
    let before = t.read(&root)?;
    ensure!(before["runs"].as_array().unwrap().len() == 1);
    ensure!(before["authority"]["state"] == "ACTIVE" && before["authority"]["epoch"] == 2);
    let token = session(&root)?.context("missing worker session")?;
    let created = doc(&mut t.submit(&root, "additional"))?;
    ensure!(created["replayed"] == false && created["current"]["status"] == "READY");
    let first = t.read(&root)?;
    ensure!(first["authority"] == before["authority"] && first["runs"][0] == before["runs"][0]);
    ensure!(first["runs"].as_array().unwrap().len() == 2);
    ensure!(first["runs"][1]["head"] == 1 && first["runs"][1]["events"][0]["epoch"] == 2);
    let receipt = &first["runs"][1]["receipt"];
    let digest = &receipt["admissionSessionDigest"];
    ensure!(receipt["admissionEpoch"] == 2 && *digest == first["authority"]["sessionDigest"]);
    ensure!(*digest == sha(token.as_bytes()) && receipt["name"] == "additional");
    ensure!(first["runs"][0]["receipt"]["admissionSessionDigest"] != *digest);
    ensure!(
        !created
            .to_string()
            .contains(digest.as_str().context("missing digest")?)
    );
    let ledger = root.join("portable-rust/ledger");
    let db =
        rusqlite::Connection::open_with_flags(&ledger, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let admitting: String = db.query_row(
        "SELECT json_extract(private,'$.session') FROM events WHERE name='additional' AND seq=1",
        [],
        |r| r.get(0),
    )?;
    ensure!(admitting == token && session(&root)?.as_ref() == Some(&admitting));
    drop(db);
    let drainer = request_drain(&t, &root)?;
    let draining = t.read(&root)?;
    let mut expected = first.clone();
    expected["authority"]["state"] = json!("DRAINING");
    ensure!(draining == expected);
    let held = fs::read(&ledger)?;
    refused(&mut t.submit(&root, "too-late"), 4, "OWNER_ACTIVE")?;
    ensure!(fs::read(&ledger)? == held);
    ensure!(t.read(&root)? == draining && session(&root)? == Some(token));
    let guard = child_of(owner.0.id())?;
    drop(owner);
    drop(hold);
    gone(guard)?;
    fs::remove_file(&t.input)?;
    fs::write(&t.input, b"bravo\n")?;
    let cut = key(&first["runs"][1], "pre-start-01", "prepared", 3);
    let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
    let new = t.worker(&root, Some(2), instrumented.then_some(&peer))?;
    if instrumented {
        ensure!(receive(&mut socket)?["hit"] == cut);
    }
    exited(drainer, 4, "STALE_EPOCH\n")?;
    ensure!(doc(&mut t.submit(&root, "additional"))?["replayed"] == true);
    let next = t.read(&root)?;
    ensure!(
        next["runs"][1]["receipt"] == *receipt && next["authority"]["sessionDigest"] != *digest
    );
    ensure!(next["authority"]["epoch"] == 3 && next["authority"]["state"] == "ACTIVE");
    if instrumented {
        send(&mut socket, &json!({"clockUnixMs":null,"inject":"IO"}))?;
        exited(new, 6, "IO\n")?;
    } else {
        t.drain(&root, new, 3)?;
        ensure!(t.read(&root)?["runs"][1]["receipt"] == *receipt);
    }
    let db = rusqlite::Connection::open(ledger)?;
    db.execute(
        "UPDATE projections SET data=json_set(data,'$.receipt.admissionSessionDigest',?1)
         WHERE name='additional'",
        [next["authority"]["sessionDigest"].as_str().unwrap()],
    )?;
    drop(db);
    refused(&mut t.command(&root, Path::new(READER)), 6, "INTEGRITY")?;
    refused(&mut t.submit(&root, "additional"), 6, "INTEGRITY")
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
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        admission_race(&t, "same", &t.input)?;
        admission_race(&t, "conflict", "/different")?;
    }
    Ok(())
}

fn admission_race(t: &Trial, name: &str, second: &str) -> Result<()> {
    let root = t.root(name)?;
    let conflict = second != t.input;
    let spawn = |path: &str| -> Result<_> {
        let args = ["start", "check", "--name", "run", "--json", "--", path];
        Ok((json!({"path":path}), t.engine(&root, &args).spawn()?))
    };
    // Label the callers before collecting either reply. The two run IDs
    // are identical, and completion order cannot identify the winner.
    let callers = [spawn(&t.input)?, spawn(second)?];
    let mut winner = None;
    for (input, child) in callers {
        let out = child.wait_with_output()?;
        if out.status.success() {
            ensure!(out.stderr.is_empty());
            let receipt: Value = serde_json::from_slice(&out.stdout)?;
            ensure!(receipt["current"]["status"] == "READY");
            if receipt["replayed"] == false {
                ensure!(winner.replace(input).is_none());
            } else {
                ensure!(!conflict && receipt["replayed"] == true);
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
    let winner = winner.context("missing creation reply")?;
    let observed = t.read(&root)?;
    let run = &observed["runs"][0];
    for retained in [
        &run["events"][0]["body"]["input"],
        &run["receipt"]["input"],
        &run["invocations"][0]["input"],
    ] {
        ensure!(*retained == winner, "wrong caller won admission");
    }
    ensure!(observed["runs"].as_array().unwrap().len() == 1);
    ensure!(observed["authority"] == json!({"state":"IDLE","epoch":1,"sessionDigest":null}));
    ensure!(run["head"] == 1 && run["attempts"] == json!([]));
    ensure!(run["receipt"]["admissionEpoch"] == 1);
    ensure!(observed["work"].as_array().unwrap().len() == 1);
    ensure!(observed["work"][0]["kind"] == "ACTIVITY");
    ensure!(t.stage.path().join("witness/init").metadata()?.len() == 0);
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
                ensure!(
                    start.elapsed() < Duration::from_secs(5),
                    "not queued on root"
                );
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
fn a_substitution_in_guard_resolution_is_distinct_from_a_lost_guard() -> Result<()> {
    for substitute in [true, false] {
        let t = Trial::new()?;
        let root = t.root("before-paths")?;
        t.start(&root)?;
        let cut = key(&Value::Null, "pre-start-01", "guard-before-paths", 0);
        let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
        let owner = t.worker(&root, None, Some(&peer))?;
        drop(peer);
        ensure!(receive(&mut socket)?["hit"] == cut);
        let guard = child_of(owner.0.id())?;
        let before = t.read(&root)?;
        let handler = t.stage.path().join("handler");
        let saved = t.stage.path().join("saved");
        if substitute {
            fs::rename(&handler, &saved)?;
            let mut bytes = fs::read(&saved)?;
            bytes[0] ^= 1;
            fs::write(&handler, bytes)?;
            fs::set_permissions(&handler, fs::Permissions::from_mode(0o700))?;
        } else {
            signal(guard, rustix::process::Signal::KILL)?;
        }
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        exited(owner, 6, if substitute { "INTEGRITY\n" } else { "IO\n" })?;
        gone(guard)?;
        if substitute {
            fs::rename(saved, handler)?;
        }
        ensure!(t.read(&root)? == before);
        ensure!(before["authority"]["state"] == "ACTIVE" && before["authority"]["epoch"] == 2);
        let run = &before["runs"][0];
        ensure!(run["head"] == 1 && run["cursor"]["current"]["status"] == "READY");
        ensure!(run["attempts"] == json!([]) && before["work"].as_array().unwrap().len() == 1);
        ensure!(
            fs::read_dir(root.join("portable-rust/attempts"))?
                .next()
                .is_none()
        );
        ensure!(fs::read(t.stage.path().join("witness/init"))?.is_empty());
    }
    Ok(())
}

fn exhaust_descriptors(pid: u32) -> Result<()> {
    let limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: the test owns this waiting child; no output buffer.
    let rc = unsafe {
        libc::prlimit(
            pid.try_into()?,
            libc::RLIMIT_NOFILE,
            &limit,
            std::ptr::null_mut(),
        )
    };
    ensure!(rc == 0, "prlimit: {}", io::Error::last_os_error());
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn mapper_setup_and_supervisor_failures_are_io_and_late_success_cannot_admit() -> Result<()> {
    for (boundary, class) in [
        ("mapper-before-command", "IO"),
        ("mapper-before-command", "INTEGRITY"),
        ("mapper-spawned", "IO"),
        // With pidfd already open, RLIMIT_NOFILE=0 makes poll reject
        // even one descriptor with EINVAL.
        ("mapper-pidfd", "IO"),
        ("mapper-spawned", "MAPPER"),
    ] {
        let t = Trial::new()?;
        let root = t.root("mapper")?;
        let cut = key(&Value::Null, "mapper-01", boundary, 0);
        let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
        let mut command = t.submit(&root, "run");
        inherit(&mut command, &peer);
        let owner = Owner(command.spawn()?);
        drop(peer);
        ensure!(receive(&mut socket)?["hit"] == cut);
        let mapper = (boundary != "mapper-before-command")
            .then(|| child_of(owner.0.id()))
            .transpose()?;
        if class == "IO" {
            exhaust_descriptors(owner.0.id())?;
        } else if class == "INTEGRITY" {
            fs::write(t.stage.path().join("handler"), b"changed")?;
        } else {
            // A complete positive wire reply, clean EOF and exit are all
            // already queued. The clock has to survive a stopped operator.
            stop(owner.0.id())?;
            thread::sleep(Duration::from_millis(5100));
            let pid = mapper.context("missing mapper")?;
            let state = fs::read_to_string(format!("/proc/{pid}/stat"))?;
            ensure!(state.contains(") Z ") && state.split_whitespace().next_back() == Some("0"));
            signal(owner.0.id(), rustix::process::Signal::CONT)?;
        }
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        let code = if class == "MAPPER" { 2 } else { 6 };
        exited(owner, code, &format!("{class}\n"))?;
        if let Some(pid) = mapper {
            gone(pid)?;
        }
        ensure!(fs::read_dir(&root)?.next().is_none());
        ensure!(fs::read(t.stage.path().join("witness/init"))?.is_empty());
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn descriptor_exhaustion_during_resolution_or_recheck_is_host_io() -> Result<()> {
    for boundary in ["guard-before-paths", "prepared"] {
        let t = Trial::new()?;
        let root = t.root(boundary)?;
        t.start(&root)?;
        let before = t.read(&root)?;
        let key = if boundary == "prepared" {
            key(&before["runs"][0], "pre-start-01", boundary, 2)
        } else {
            key(&Value::Null, "pre-start-01", boundary, 0)
        };
        let (mut socket, peer) = arm(None, std::slice::from_ref(&key))?;
        let owner = t.worker(&root, None, Some(&peer))?;
        ensure!(receive(&mut socket)?["hit"] == key);
        let guard = child_of(owner.0.id())?;
        exhaust_descriptors(guard)?;
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        exited(owner, 6, "IO\n")?;
        gone(guard)?;
        let state = t.read(&root)?;
        ensure!(state["runs"] == before["runs"] && state["work"] == before["work"]);
        ensure!(fs::read(t.stage.path().join("witness/init"))?.is_empty());
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_reader_cannot_hold_a_ready_ack_past_guard_death_at_commit() -> Result<()> {
    use rusqlite::{Connection, OpenFlags};

    for boundary in ["prepared", "claimed"] {
        let t = Trial::new()?;
        let root = t.root(boundary)?;
        t.start(&root)?;
        let (owner, mut socket) = paused(&t, &root, "pre-start-01", boundary)?;
        let guard = child_of(owner.0.id())?;
        let ledger = root.join("portable-rust/ledger");
        let file = File::open(&ledger)?;
        let db = Connection::open_with_flags(&ledger, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.execute_batch("BEGIN")?;
        let epoch: i64 = db.query_row("SELECT epoch FROM authority", [], |r| r.get(0))?;
        ensure!(epoch == 2);
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        let start = Instant::now();
        loop {
            // Inspect the real SQLite PENDING byte while our read prevents
            // the worker from taking an exclusive lock. Never take it here.
            let mut lock = libc::flock {
                l_type: libc::F_RDLCK as _,
                l_whence: libc::SEEK_SET as _,
                l_start: 0x4000_0000,
                l_len: 1,
                l_pid: 0,
            };
            // SAFETY: fcntl writes the conflicting lock to this buffer.
            let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETLK, &mut lock) };
            ensure!(rc == 0, "fcntl: {}", io::Error::last_os_error());
            if lock.l_pid as u32 == owner.0.id() {
                break;
            }
            ensure!(start.elapsed() < Duration::from_secs(2), "no writer wait");
            thread::sleep(Duration::from_millis(2));
        }
        signal(guard, rustix::process::Signal::KILL)?;
        while !fs::read_to_string(format!("/proc/{guard}/stat"))?.contains(") Z ") {
            ensure!(start.elapsed() < Duration::from_secs(3));
            thread::sleep(Duration::from_millis(2));
        }
        db.execute_batch("ROLLBACK")?;
        exited(owner, 6, "IO\n")?;
        gone(guard)?;
        let state = t.read(&root)?;
        let run = &state["runs"][0];
        ensure!(state["authority"]["state"] == "ACTIVE");
        ensure!(run["cursor"]["current"]["status"] == "READY");
        ensure!(run["head"] == if boundary == "claimed" { 3 } else { 1 });
        ensure!(run["attempts"][0]["startDigest"].is_null());
        ensure!(fs::read(t.stage.path().join("witness/init"))?.is_empty());
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_guard_that_dies_after_its_ack_cannot_authorize_claim_or_start() -> Result<()> {
    for occurrence in [1, 2] {
        let t = Trial::new()?;
        let root = t.root("dead-after-ack")?;
        t.start(&root)?;
        let mut cut = key(&Value::Null, "pre-start-01", "guard-acknowledged", 0);
        cut["occurrence"] = json!(occurrence);
        let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
        let owner = t.worker(&root, None, Some(&peer))?;
        ensure!(receive(&mut socket)?["hit"] == cut);
        let guard = child_of(owner.0.id())?;
        signal(guard, rustix::process::Signal::KILL)?;
        let start = Instant::now();
        while !fs::read_to_string(format!("/proc/{guard}/stat"))?.contains(") Z ") {
            ensure!(start.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        exited(owner, 6, "IO\n")?;
        gone(guard)?;
        let state = t.read(&root)?;
        let run = &state["runs"][0];
        ensure!(state["authority"]["state"] == "ACTIVE");
        ensure!(run["cursor"]["current"]["status"] == "READY");
        if occurrence == 1 {
            ensure!(run["head"] == 1 && run["attempts"] == json!([]));
        } else {
            ensure!(run["head"] == 3 && run["events"][2]["body"]["started"] == false);
            ensure!(run["attempts"][0]["startDigest"].is_null());
        }
        ensure!(fs::read(t.stage.path().join("witness/init"))?.is_empty());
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
        ensure!(t.stage.path().join("witness/init").metadata()?.len() == 0);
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
fn both_readiness_cuts_recheck_the_private_settings_directory() -> Result<()> {
    // Around each of the two live challenges: before the request, and
    // after the guard has already answered it.
    for (boundary, occurrence, claimed) in [
        ("prepared", 1, false),
        ("guard-acknowledged", 1, false),
        ("claimed", 1, true),
        ("guard-acknowledged", 2, true),
    ] {
        for removed in [false, true] {
            let t = Trial::new()?;
            let root = t.root("readiness")?;
            t.start(&root)?;
            let ready = t.read(&root)?;
            let mut cut = if boundary == "guard-acknowledged" {
                key(&Value::Null, "pre-start-01", boundary, 0)
            } else {
                key(&ready["runs"][0], "pre-start-01", boundary, 2)
            };
            cut["occurrence"] = json!(occurrence);
            let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
            let owner = t.worker(&root, None, Some(&peer))?;
            drop(peer);
            ensure!(receive(&mut socket)?["hit"] == cut);
            let guard = child_of(owner.0.id())?;
            let witness = invalidate_settings(&t, removed)?;
            send(&mut socket, &json!({"clockUnixMs":null}))?;
            exited(owner, 6, "IO\n")?;
            gone(guard)?;
            ensure!(witness.join("init").metadata()?.len() == 0);
            let state = t.read(&root)?;
            let run = &state["runs"][0];
            ensure!(run["cursor"]["current"]["status"] == "READY");
            ensure!(state["authority"]["state"] == "ACTIVE");
            if !claimed {
                ensure!(state["runs"] == ready["runs"] && state["work"] == ready["work"]);
                ensure!(run["head"] == 1 && run["attempts"] == json!([]));
            } else {
                ensure!(run["head"] == 3 && run["events"][2]["body"]["started"] == false);
                ensure!(run["attempts"][0]["startDigest"].is_null());
            }
        }
    }
    Ok(())
}

// Return where the original journals are now.
fn invalidate_settings(t: &Trial, removed: bool) -> Result<PathBuf> {
    let dir = t.stage.path().join("witness");
    if !removed {
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755))?;
        return Ok(dir);
    }
    let saved = t.stage.path().join("saved-witness");
    fs::rename(dir, &saved)?;
    Ok(saved)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn settings_lost_after_the_started_commit_block_without_a_launch() -> Result<()> {
    for removed in [false, true] {
        let t = Trial::new()?;
        let root = t.root("started-settings")?;
        t.start(&root)?;
        let (owner, mut socket) = paused(&t, &root, "lost-start-01", "started")?;
        let guard = child_of(owner.0.id())?;
        ensure!(t.read(&root)?["runs"][0]["head"] == 3);
        // Readiness no longer applies to a durable start. The guard must
        // still withhold the ACK that the worker needs before its grant.
        let witness = invalidate_settings(&t, removed)?;
        send(&mut socket, &json!({"clockUnixMs":null}))?;
        wait_for(&t, &root, "UNCERTAIN")?;
        gone(guard)?;
        for journal in ["init", "entries"] {
            ensure!(fs::read(witness.join(journal))?.is_empty());
        }
        t.drain(&root, owner, 2)?;
        let state = t.read(&root)?;
        let run = &state["runs"][0];
        ensure!(run["head"] == 4 && run["events"][3]["body"]["started"] == true);
        ensure!(run["attempts"][0]["status"] == "ABANDONED" && state["work"] == json!([]));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn drain_drops_a_prepared_guard_without_loading_the_activity() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("drop-prepared")?;
    t.start(&root)?;
    let (owner, mut socket) = paused(&t, &root, "pre-start-01", "prepared")?;
    let guard = child_of(owner.0.id())?;
    let active = t.read(&root)?;
    let mut drainer = request_drain(&t, &root)?;
    send(&mut socket, &json!({"clockUnixMs":null}))?;
    exited(owner, 0, "")?;
    gone(guard)?;
    ensure!(drainer.0.wait()?.success());
    let state = t.read(&root)?;
    ensure!(state["runs"] == active["runs"] && state["work"] == active["work"]);
    ensure!(state["authority"] == json!({"state":"IDLE","epoch":2,"sessionDigest":null}));
    ensure!(t.stage.path().join("witness/init").metadata()?.len() == 0);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_paused_drainer_needs_its_own_release_even_after_later_releases() -> Result<()> {
    for takeover in [false, true] {
        for later in [false, true] {
            let t = Trial::new()?;
            let root = t.root("drain-order")?;
            t.start(&root)?;
            let (old, mut ready) = paused(&t, &root, "pre-start-01", "prepared")?;
            let digest = sha(session(&root)?.unwrap().as_bytes());
            let cut = key(&Value::Null, "drain-01", "drain-committed", 2);
            let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
            let mut cmd = t.engine(&root, &["drain", "--epoch", "2", "--json"]);
            inherit(&mut cmd, &peer);
            let mut drainer = Owner(cmd.spawn()?);
            drop(peer);
            ensure!(receive(&mut socket)?["hit"] == cut);
            let draining = t.read(&root)?;
            ensure!(draining["authority"]["state"] == "DRAINING");
            ensure!(draining["authority"]["sessionDigest"] == digest);
            let prepared = key(&draining["runs"][0], "pre-start-01", "prepared", 3);
            let (mut next, peer) = arm(None, std::slice::from_ref(&prepared))?;
            let successor = if takeover {
                let winner = t.worker(&root, Some(2), Some(&peer))?;
                send(&mut ready, &json!({"clockUnixMs":null}))?;
                exited(old, 4, "STALE_EPOCH\n")?;
                winner
            } else {
                send(&mut ready, &json!({"clockUnixMs":null}))?;
                exited(old, 0, "")?;
                ensure!(t.read(&root)?["authority"]["state"] == "IDLE");
                t.worker_at(&root, None, Some(&peer), 3)?
            };
            drop(peer);
            ensure!(receive(&mut next)?["hit"] == prepared);
            let active = t.read(&root)?;
            ensure!(active["authority"]["state"] == "ACTIVE" && active["authority"]["epoch"] == 3);
            ensure!(active["runs"] == draining["runs"] && active["work"] == draining["work"]);
            let finish_successor = || -> Result<()> {
                send(&mut next, &json!({"clockUnixMs":null}))?;
                t.drain(&root, successor, 3)?;
                doc(&mut t.submit(&root, "offline"))?;
                let idle = t.read(&root)?;
                ensure!(idle["authority"]["state"] == "IDLE" && idle["authority"]["epoch"] == 4);
                let db = rusqlite::Connection::open(root.join("portable-rust/ledger"))?;
                let mut read = db.prepare("SELECT epoch FROM worker_releases ORDER BY epoch")?;
                let rows = read.query_map([], |r| r.get::<_, i64>(0))?;
                let epochs = rows.collect::<rusqlite::Result<Vec<_>>>()?;
                ensure!(epochs == if takeover { vec![3] } else { vec![2, 3] });
                Ok(())
            };
            let mut finish = Some(finish_successor);
            if later {
                finish.take().unwrap()()?;
            }
            let before = t.read(&root)?;
            send(&mut socket, &json!({"clockUnixMs":null}))?;
            if takeover {
                exited(drainer, 4, "STALE_EPOCH\n")?;
            } else {
                let mut line = String::new();
                drainer.0.stdout.take().unwrap().read_to_string(&mut line)?;
                let receipt = json!({"kind":"wharfie.portable.drain","schemaVersion":1,"epoch":2});
                ensure!(line.ends_with('\n') && serde_json::from_str::<Value>(&line)? == receipt);
                ensure!(drainer.0.wait()?.success());
                ensure!(drainer.0.stderr.take().unwrap().read(&mut [0])? == 0);
            }
            ensure!(t.read(&root)? == before);
            if let Some(finish) = finish {
                finish()?;
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_winning_takeover_prevents_the_live_old_owner_releasing_started_work() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("superseded-start")?;
    t.start(&root)?;
    let (mut old, mut socket) = paused(&t, &root, "lost-start-01", "started")?;
    let guard = child_of(old.0.id())?;
    let started = t.read(&root)?;
    ensure!(started["runs"][0]["head"] == 3);
    ensure!(started["runs"][0]["events"][2]["type"] == "STARTED");
    let winner = t.worker(&root, Some(2), None)?;
    ensure!(old.0.try_wait()?.is_none());
    let blocked = t.read(&root)?;
    ensure!(blocked["authority"]["epoch"] == 3 && blocked["authority"]["state"] == "ACTIVE");
    ensure!(blocked["authority"]["sessionDigest"] != started["authority"]["sessionDigest"]);
    let run = &blocked["runs"][0];
    ensure!(run["head"] == 4 && run["events"][3]["body"]["started"] == true);
    ensure!(run["attempts"][0]["status"] == "ABANDONED" && blocked["work"] == json!([]));
    send(&mut socket, &json!({"clockUnixMs":null}))?;
    exited(old, 4, "STALE_EPOCH\n")?;
    gone(guard)?;
    ensure!(t.read(&root)? == blocked);
    ensure!(t.output(&root)?["terminal"].is_null());
    for journal in ["init", "entries", "wire", "synced"] {
        let path = t.stage.path().join("witness").join(journal);
        ensure!(!path.try_exists()? || fs::read(path)?.is_empty());
    }
    ensure!(
        fs::read_dir(root.join("portable-rust/attempts"))?
            .next()
            .is_none()
    );
    t.drain(&root, winner, 3)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_contended_start_read_and_slow_permissions_still_deliver_once() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("slow-permissions")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let run = &ready["runs"][0];
    let witness = t.stage.path().join("witness");
    let cuts = [
        key(&Value::Null, "pre-start-01", "guard-acknowledged", 0),
        key(run, "lost-start-01", "started", 2),
        key(run, "lost-start-01", "released", 2),
        key(run, "lost-start-01", "mid-header", 2),
        key(run, "timer-replay-01", "wait-committed", 2),
    ];
    let (mut socket, peer) = arm(Some(1000), &cuts)?;
    let owner = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    let resume = json!({"clockUnixMs":1000});
    ensure!(receive(&mut socket)?["hit"] == cuts[0]);
    let guard = child_of(owner.0.id())?;
    thread::sleep(Duration::from_millis(5200));
    send(&mut socket, &resume)?;
    ensure!(receive(&mut socket)?["hit"] == cuts[1]);
    let started = t.read(&root)?;
    ensure!(started["runs"][0]["head"] == 3);

    // Neither wait reaches five seconds, but together they exceed the
    // former guard timeout. The post-STARTED reader must wait for us.
    thread::sleep(Duration::from_secs(2));
    let writer = rusqlite::Connection::open(root.join("portable-rust/ledger"))?;
    writer.execute_batch("BEGIN EXCLUSIVE")?;
    send(&mut socket, &resume)?;
    thread::sleep(Duration::from_millis(3400));
    ensure!(fs::read(witness.join("init"))?.is_empty());
    writer.execute_batch("ROLLBACK")?;
    for cut in &cuts[2..4] {
        ensure!(receive(&mut socket)?["hit"] == *cut);
        let app = child_of(guard)?;
        thread::sleep(Duration::from_millis(5200));
        ensure!(child_of(guard)? == app && t.read(&root)? == started);
        ensure!(fs::read(witness.join("entries"))?.is_empty());
        send(&mut socket, &resume)?;
    }
    ensure!(receive(&mut socket)?["hit"] == cuts[4]);
    gone(guard)?;
    let waiting = t.read(&root)?;
    ensure!(waiting["runs"][0]["head"] == 4);
    ensure!(waiting["runs"][0]["attempts"][0]["status"] == "COMPLETED");
    ensure!(fs::read(witness.join("synced"))? == [1]);
    send(&mut socket, &resume)?;
    t.drain(&root, owner, 2)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn unstarted_claim_advances_generation_but_every_lost_start_blocks() -> Result<()> {
    for boundary in ["claimed", "started", "released", "mid-header"] {
        let t = Trial::new()?;
        let root = t.root(boundary)?;
        let claimed = boundary == "claimed";
        t.start(&root)?;
        let case = if claimed {
            "pre-start-01"
        } else {
            "lost-start-01"
        };
        let witness = t.stage.path().join("witness");
        if matches!(boundary, "released" | "mid-header") {
            File::create_new(witness.join("observe-header"))?;
        }
        let (owner, _socket) = paused(&t, &root, case, boundary)?;
        if matches!(boundary, "released" | "mid-header") {
            kill_interrupted(owner, &root, &witness, boundary == "mid-header")?;
        } else {
            let guard = child_of(owner.0.id())?;
            if !claimed {
                thread::sleep(Duration::from_millis(5200));
                let stat = fs::read_to_string(format!("/proc/{guard}/stat"))?;
                ensure!(!stat.contains(") Z "), "guard died at STARTED");
            }
            let kill = Instant::now();
            drop(owner);
            gone(guard)?;
            ensure!(kill.elapsed() < Duration::from_secs(5));
            ensure!(fs::read(witness.join("init"))?.is_empty());
        }
        ensure!(fs::read(witness.join("entries"))?.is_empty());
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

fn kill_interrupted(owner: Owner, root: &Path, witness: &Path, partial: bool) -> Result<()> {
    use rustix::process::{Pid, Signal, getpgid, kill_process_group};
    let guard = child_of(owner.0.id())?;
    let app = child_of(guard)?;
    let pid = Pid::from_raw(app.try_into()?).context("missing PID")?;
    let start = Instant::now();
    while fs::metadata(witness.join("init"))?.len() == 0
        || fs::metadata(witness.join("header"))?.len() == 0
    {
        ensure!(start.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_millis(5));
    }
    let frames = fs::read_dir(root.join("portable-rust/attempts"))?
        .next()
        .context("no transcript")??
        .path();
    let expected = vec![0; if partial { 2 } else { 0 }];
    let mut pipe = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(format!("/proc/{app}/fd/0"))?;
    let check = || -> Result<()> {
        ensure!(getpgid(Some(pid))? == pid && child_of(guard)? == app);
        ensure!(fs::read(witness.join("header"))? == [1] && fs::read(&frames)? == expected);
        // The witness never reads stdin. Inspect the original queue
        // without consuming a byte, including after loss of the owner.
        ensure!(queued(&pipe)? == expected.len());
        let mut event = libc::pollfd {
            fd: pipe.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: poll borrows this single pollfd only for the call.
        ensure!(unsafe { libc::poll(&mut event, 1, 0) } >= 0);
        ensure!(event.revents == if partial { libc::POLLIN } else { 0 });
        Ok(())
    };
    check()?;
    // Outlast the shutdown window inside the ten-second control barrier.
    // Then require most of a new window, measured from the owner's death:
    // the same live group, prefix and open writer, without an EOF.
    thread::sleep(Duration::from_millis(5200));
    check()?;
    drop(owner);
    thread::sleep(Duration::from_millis(2500));
    check()?;
    let kill = Instant::now();
    kill_process_group(pid, Signal::KILL)?;
    gone(app)?;
    gone(guard)?;
    ensure!(kill.elapsed() < Duration::from_secs(5));
    let mut residual = Vec::new();
    pipe.read_to_end(&mut residual)?;
    ensure!(residual == expected && pipe.read(&mut [0])? == 0);
    ensure!(fs::read(frames)? == expected);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_late_final_control_body_cannot_publish_a_fire() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("late-release")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cuts = ["wait-committed", "fire-before-commit"]
        .map(|boundary| key(&ready["runs"][0], "stale-owner-01", boundary, 2));
    let (mut socket, peer) = arm(Some(1000), &cuts)?;
    let mut owner = t.worker(&root, None, Some(&peer))?;
    ensure!(receive(&mut socket)?["hit"] == cuts[0]);
    let waiting = t.read(&root)?;
    ensure!(waiting["runs"][0]["head"] == 4);
    let due = &waiting["runs"][0]["timer"]["dueAtUnixMs"];
    send(&mut socket, &json!({"clockUnixMs":due}))?;
    ensure!(receive(&mut socket)?["hit"] == cuts[1]);

    let reply = serde_json::to_vec(&json!({"clockUnixMs":due}))?;
    socket.write_all(&(reply.len() as u32).to_be_bytes())?;
    let sent = Instant::now();
    while queued(&peer)? != 0 {
        ensure!(sent.elapsed() < Duration::from_secs(2), "unread header");
        thread::sleep(Duration::from_millis(2));
    }
    drop(peer);
    stop(owner.0.id())?;
    socket.write_all(&reply)?;
    thread::sleep(Duration::from_millis(10200));
    signal(owner.0.id(), rustix::process::Signal::CONT)?;
    let resumed = Instant::now();
    while owner.0.try_wait()?.is_none() {
        ensure!(resumed.elapsed() < Duration::from_secs(3), "late release");
        thread::sleep(Duration::from_millis(5));
    }
    exited(owner, 6, "IO\n")?;
    ensure!(t.read(&root)? == waiting);
    ensure!(fs::read(t.stage.path().join("witness/synced"))? == [1]);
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
            let acquired = key(run, "stale-owner-01", "takeover-acquired", 4);
            let (mut gate, peer) = arm(Some(due + 1), std::slice::from_ref(&acquired))?;
            let winner = t.worker(&root, Some(3), Some(&peer))?;
            let hit = receive(&mut gate)?;
            ensure!(hit == json!({"hit":acquired,"bytes":0,"nowUnixMs":due+1}));
            let held = t.read(&root)?;
            ensure!(held["authority"]["epoch"] == 4 && held["authority"]["state"] == "ACTIVE");
            ensure!(held["runs"] == snapshot["runs"] && held["work"] == snapshot["work"]);
            send(&mut socket, &json!({"clockUnixMs":due}))?;
            exited(owner, 4, "STALE_EPOCH\n")?;
            ensure!(t.read(&root)? == held, "stale writer changed WAITING");
            send(&mut gate, &json!({"clockUnixMs":due+1}))?;
            (winner, 4)
        } else {
            assert_eq!(hit["pass"], 1);
            assert_eq!(hit["nowUnixMs"], due - 1);
            assert_eq!(hit["head"], 4);
            assert_eq!(hit["timerId"], run["timer"]["timerId"]);
            assert_eq!(hit["decisions"], json!([[due - 1, due, due, null]]));
            send(&mut socket, &json!({"clockUnixMs":due}))?;
            let hit = receive(&mut socket)?;
            ensure!(hit["hit"] == cuts[1]);
            assert_eq!(hit["pass"], 2);
            assert_eq!(hit["nowUnixMs"], due);
            assert_eq!(hit["head"], 4);
            assert_eq!(hit["timerId"], run["timer"]["timerId"]);
            assert_eq!(
                hit["decisions"],
                json!([[due - 1, due, due, null], [due, due, null, 5]])
            );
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
fn withholding_only_applies_to_the_matching_occurrence_and_attempt() -> Result<()> {
    let t = Trial::new()?;
    let baseline = t.root("baseline")?;
    t.start(&baseline)?;
    let owner = t.worker(&baseline, None, None)?;
    wait_for(&t, &baseline, "COMPLETED")?;
    t.drain(&baseline, owner, 2)?;
    let snapshot = t.read(&baseline)?;
    let run = &snapshot["runs"][0];
    let invalid = t.root("wrong-case")?;
    t.start(&invalid)?;
    let before = t.read(&invalid)?;
    let wrong = key(run, "timer-replay-01", "withhold-exit", 2);
    let (_socket, peer) = arm(None, &[wrong])?;
    let mut command = t.engine(&invalid, &["worker", "--slots", "1", "--json"]);
    inherit(&mut command, &peer);
    refused(&mut command, 6, "IO")?;
    ensure!(t.read(&invalid)? == before);
    let mut cut = key(run, "guard-01", "withhold-exit", 2);
    cut["occurrence"] = json!(2);
    cut["attemptId"] = run["attempts"][1]["attemptId"].clone();
    let root = t.root("second-only")?;
    t.start(&root)?;
    let (mut socket, peer) = arm(None, std::slice::from_ref(&cut))?;
    let owner = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"] == cut);
    let live = t.read(&root)?;
    ensure!(live["runs"][0]["head"] == 7);
    send(&mut socket, &json!({"clockUnixMs":null}))?;
    wait_for(&t, &root, "UNCERTAIN")?;
    t.drain(&root, owner, 2)?;
    let state = t.read(&root)?;
    let attempts = &state["runs"][0]["attempts"];
    ensure!(attempts[0]["status"] == "COMPLETED" && attempts[1]["status"] == "ABANDONED");
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn each_wrong_writer_binding_is_refused_before_the_live_delivery_settles() -> Result<()> {
    let t = Trial::new()?;
    for inject in [
        "stale-epoch",
        "stale-session",
        "stale-head",
        "stale-attempt",
        "stale-generation",
        "stale-fence",
    ] {
        let root = t.root(inject)?;
        t.start(&root)?;
        let ready = t.read(&root)?;
        let cuts = ["reporter-ready", "stale-rejected", "wait-committed"]
            .map(|s| key(&ready["runs"][0], "stale-owner-01", s, 2));
        let (mut socket, peer) = arm(Some(500), &cuts)?;
        let owner = t.worker(&root, None, Some(&peer))?;
        drop(peer);
        ensure!(receive(&mut socket)?["hit"] == cuts[0]);
        let before = t.read(&root)?;
        assert_eq!(before["runs"][0]["head"], 3);
        let path = root.join("portable-rust/ledger");
        let ledger = fs::read(&path)?;
        let authority = session(&root)?.context("missing session")?;
        ensure!(before["authority"]["epoch"] == 2 && authority.len() == 32);
        send(&mut socket, &json!({"clockUnixMs":500,"inject":inject}))?;
        ensure!(receive(&mut socket)?["hit"] == cuts[1]);
        ensure!(fs::read(&path)? == ledger && session(&root)?.as_ref() == Some(&authority));
        ensure!(
            t.read(&root)? == before,
            "stale submission mutated the ledger"
        );
        send(&mut socket, &json!({"clockUnixMs":500}))?;
        ensure!(receive(&mut socket)?["hit"] == cuts[2]);
        let waiting = t.read(&root)?;
        ensure!(waiting["authority"] == before["authority"]);
        ensure!(waiting["runs"][0]["cursor"]["current"]["status"] == "WAITING");
        ensure!(waiting["runs"][0]["attempts"][0]["status"] == "COMPLETED");
        send(&mut socket, &json!({"clockUnixMs":500}))?;
        t.drain(&root, owner, 2)?;
        assert_eq!(t.read(&root)?["runs"][0]["head"], 4);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn takeover_rechecks_the_completed_capture_when_its_timer_overflowed() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("overflow")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cut = |boundary| key(&ready["runs"][0], "stale-owner-01", boundary, 2);
    let cuts = [
        cut("reporter-ready"),
        cut("stale-rejected"),
        cut("capture-before-cleanup"),
    ];
    let at = 9_007_199_254_740_991_u64 - 1999;
    let (mut socket, peer) = arm(Some(at - 1), &cuts)?;
    let owner = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"] == cuts[0]);
    let started = t.read(&root)?;
    assert_eq!(started["runs"][0]["head"], 3);
    let stale = json!({"clockUnixMs":at,"inject":"stale-fence"});
    send(&mut socket, &stale)?;
    ensure!(receive(&mut socket)?["hit"] == cuts[1]);
    ensure!(t.read(&root)? == started, "stale report changed the run");
    send(&mut socket, &json!({"clockUnixMs":at}))?;
    let ack = receive(&mut socket)?;
    ensure!(ack["hit"] == cuts[2] && ack["nowUnixMs"] == at);
    let size = ack["bytes"].as_u64().context("missing capture")?;
    ensure!((1..=2097160).contains(&size));
    let mut bytes = vec![0; size as usize];
    socket.read_exact(&mut bytes)?;
    ensure!(ack["sha256"] == sha(&bytes));
    drop(owner);

    let failed = t.read(&root)?;
    let run = &failed["runs"][0];
    let result = json!({"bytes":6,"path":t.input,"sha256":sha(b"alpha\n")});
    assert_eq!(run["head"], 4);
    assert_eq!(run["events"][3]["type"], "COMPLETED");
    assert_eq!(run["events"][3]["observedAtUnixMs"], at);
    ensure!(run["events"][3]["body"]["value"] == result);
    assert_eq!(run["events"][3]["body"].get("timer"), Some(&Value::Null));
    assert_eq!(run["invocations"].as_array().unwrap().len(), 1);
    assert!(run["timer"].is_null());
    assert_eq!(failed["work"], json!([]));
    assert_eq!(failed["holds"], json!([]));
    t.verify(&root, run, &bytes, Some(result))?;
    let output = t.output(&root)?;
    assert_eq!(output["snapshot"]["status"], "FAILED");
    ensure!(output["outputs"] == run["outputs"]);
    assert_eq!(output["terminal"]["error"]["details"]["stepId"], "wait");

    let entries = t.stage.path().join("witness/entries");
    let before = fs::read(&entries)?;
    for trial in [
        "missing-output",
        "missing-protocol",
        "changed-exit",
        "changed-settlement",
        "extra-work",
    ] {
        let copy = t.root(trial)?;
        let dir = copy.join("portable-rust");
        mkdir(&dir)?;
        mkdir(&dir.join("attempts"))?;
        for file in ["binding", "ledger"] {
            fs::copy(root.join("portable-rust").join(file), dir.join(file))?;
        }
        ensure!(t.read(&copy)? == failed, "invalid copy: {trial}");
        let probe = t
            .command(&copy, Path::new(PROBE))
            .args(["mutate", trial])
            .output()?;
        ensure!(probe.status.success(), "failed mutation: {trial}");
        let changed = fs::read(dir.join("ledger"))?;
        let args = ["output", "--name", "run", CONFIRM, "--json"];
        refused(&mut t.engine(&copy, &args), 6, "INTEGRITY")?;
        refused(&mut t.submit(&copy, "run"), 6, "INTEGRITY")?;
        let args = ["worker", "--slots", "1", "--takeover", "2", "--json"];
        refused(&mut t.engine(&copy, &args), 6, "INTEGRITY")?;
        ensure!(fs::read(dir.join("ledger"))? == changed, "wrote {trial}");
    }

    let replacement = t.worker(&root, Some(2), None)?;
    t.drain(&root, replacement, 3)?;
    ensure!(t.read(&root)?["runs"] == failed["runs"]);
    ensure!(t.output(&root)? == output);
    ensure!(fs::read(entries)? == before);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_step_that_can_never_start_ends_its_run_and_not_the_worker() -> Result<()> {
    let wait = json!({"id":"wait","kind":"timer","delayMs":1});
    let again = json!({"id":"again","kind":"timer","delayMs":9_007_199_254_740_991_u64});
    let large = json!({"kind":"literal","value":"x".repeat(983_040)});
    let verify = json!({"id":"verify","kind":"activity","activity":"verify","input":large});
    for (rest, disposition) in [
        (vec![&verify], "ACTIVITY_SUCCESSOR_FAILED"),
        (vec![&wait, &again], "TIMER_SUCCESSOR_FAILED"),
        (vec![&wait, &verify], "TIMER_SUCCESSOR_FAILED"),
    ] {
        let t = Trial::planned(ENGINE, |steps| {
            steps.truncate(1);
            steps.extend(rest.iter().copied().cloned());
        })?;
        let root = t.root("impossible")?;
        t.start(&root)?;
        let owner = t.worker(&root, None, None)?;
        wait_for(&t, &root, "FAILED")?;
        // The failed run must not hold up any other in the same store.
        doc(&mut t.submit(&root, "other"))?;
        wait_for_run(&t, &root, "other", "FAILED")?;
        t.drain(&root, owner, 2)?;

        let failed = t.read(&root)?;
        let other = &failed["runs"][1];
        assert_eq!(other["attempts"][0]["status"], "COMPLETED");
        let run = &failed["runs"][0];
        assert_eq!(run["head"], 3 + rest.len());
        assert_eq!(run["cursor"]["disposition"], disposition);
        assert_eq!(run["outputs"].as_array().unwrap().len(), rest.len());
        assert_eq!(run["invocations"].as_array().unwrap().len(), 1);
        assert_eq!(failed["work"], json!([]));
        let output = t.output(&root)?;
        assert_eq!(output["snapshot"]["status"], "FAILED");
        ensure!(output["outputs"] == run["outputs"]);
        let next = &rest[rest.len() - 1]["id"];
        assert_eq!(&output["terminal"]["error"]["details"]["stepId"], next);

        let db = rusqlite::Connection::open_with_flags(
            root.join("portable-rust/ledger"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let query = "SELECT transcript FROM events WHERE name='run' AND seq=4";
        let bytes: Vec<u8> = db.query_row(query, [], |r| r.get(0))?;
        drop(db);
        let result = json!({"bytes":6,"path":t.input,"sha256":sha(b"alpha\n")});
        t.verify(&root, run, &bytes, Some(result))?;
        assert_eq!(t.start(&root)?["current"]["status"], "FAILED");
        let owner = t.worker_at(&root, None, None, 3)?;
        t.drain(&root, owner, 3)?;
        ensure!(t.read(&root)?["runs"] == failed["runs"]);
        ensure!(t.output(&root)? == output);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn takeover_requires_the_pause_and_a_fire_on_the_first_turn() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("missed-fire")?;
    t.start(&root)?;
    let (old, _socket) = paused(&t, &root, "timer-replay-01", "wait-committed")?;
    drop(old);
    let waiting = t.read(&root)?;
    let run = &waiting["runs"][0];
    let due = run["timer"]["dueAtUnixMs"].as_u64().unwrap();

    let reject = |epoch, time, occurrence: u64, before: &Value| -> Result<()> {
        let mut cut = key(run, "stale-owner-01", "takeover-acquired", epoch);
        cut["occurrence"] = json!(occurrence);
        let (mut gate, peer) = arm(Some(time), std::slice::from_ref(&cut))?;
        let owner = t.worker(&root, Some(epoch - 1), Some(&peer))?;
        drop(peer);
        if occurrence == 1 {
            ensure!(receive(&mut gate)? == json!({"hit":cut,"bytes":0,"nowUnixMs":time}));
            send(&mut gate, &json!({"clockUnixMs":time}))?;
        }
        ensure!(gate.read(&mut [0])? == 0);
        exited(owner, 6, "IO\n")?;
        let held = t.read(&root)?;
        ensure!(held["authority"]["epoch"] == epoch && held["authority"]["state"] == "ACTIVE");
        ensure!(held["runs"] == before["runs"] && held["work"] == before["work"]);
        Ok(())
    };
    // Miss the pause with an eligible timer, then hit it but get a real
    // defer. Neither worker may get a second chance.
    reject(3, due + 1, 2, &waiting)?;
    reject(4, due - 1, 1, &waiting)?;
    let (_clock, peer) = arm(Some(due + 1), &[])?;
    let winner = t.worker(&root, Some(4), Some(&peer))?;
    wait_for(&t, &root, "COMPLETED")?;
    drop(winner);
    // Same run and clock, but the timer is now consumed. This pass
    // returns Idle without calling the timer decision observer at all.
    reject(6, due + 1, 1, &t.read(&root)?)?;
    let last = t.worker(&root, Some(6), None)?;
    t.drain(&root, last, 7)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn takeover_first_fences_the_scheduling_owner_at_unchanged_waiting_four() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("takeover-first")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cut = |s, epoch| key(&ready["runs"][0], "stale-owner-01", s, epoch);
    let wait = cut("wait-committed", 2);
    let fire = cut("fire-before-commit", 2);
    let (mut clock, peer) = arm(Some(1000), &[wait.clone(), fire.clone()])?;
    let old = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut clock)? == json!({"hit":wait,"bytes":0,"nowUnixMs":1000}));
    let waiting = t.read(&root)?;
    let run = &waiting["runs"][0];
    let due = run["timer"]["dueAtUnixMs"].as_u64().unwrap();
    ensure!(run["head"] == 4 && run["cursor"]["current"]["status"] == "WAITING");
    ensure!(run["timer"]["firedAtUnixMs"].is_null() && due == 3000);
    ensure!(waiting["work"][0]["kind"] == "TIMER" && waiting["work"][0]["dueAtUnixMs"] == due);
    let journal = t.stage.path().join("witness/synced");
    ensure!(fs::read(&journal)? == [1]);
    fs::write(&t.input, b"bravo\n")?;
    send(&mut clock, &json!({"clockUnixMs":due}))?;
    ensure!(receive(&mut clock)? == json!({"hit":fire,"bytes":0,"nowUnixMs":due}));
    ensure!(t.read(&root)? == waiting);

    let acquired = cut("takeover-acquired", 3);
    let (mut gate, peer) = arm(Some(due + 1), std::slice::from_ref(&acquired))?;
    let winner = t.worker(&root, Some(2), Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut gate)? == json!({"hit":acquired,"bytes":0,"nowUnixMs":due+1}));
    let held = t.read(&root)?;
    ensure!(held["authority"]["state"] == "ACTIVE" && held["authority"]["epoch"] == 3);
    ensure!(held["authority"]["sessionDigest"] != waiting["authority"]["sessionDigest"]);
    ensure!(held["runs"] == waiting["runs"] && held["work"] == waiting["work"]);
    send(&mut clock, &json!({"clockUnixMs":due}))?;
    exited(old, 4, "STALE_EPOCH\n")?;
    ensure!(t.read(&root)? == held && fs::read(&journal)? == [1]);

    send(&mut gate, &json!({"clockUnixMs":due+1}))?;
    wait_for(&t, &root, "COMPLETED")?;
    let done = t.read(&root)?;
    let events = done["runs"][0]["events"].as_array().unwrap();
    ensure!(events.len() == 8 && fs::read(journal)? == [1, 1]);
    ensure!(events[4]["type"] == "TIMER_FIRED" && events[6]["type"] == "STARTED");
    for event in &events[4..] {
        ensure!(event["epoch"] == 3 && event["observedAtUnixMs"] == due + 1);
    }
    ensure!(t.output(&root)?["terminal"]["result"]["stable"] == false);
    t.drain(&root, winner, 3)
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

// Fire a new run's timer three seconds ahead of the real clock, then pause at
// this cut. A reply without a clock steps back to the real one. Only the
// `claimed` cut needs the verify invocation, which is the same in any root.
fn fired_ahead(
    t: &Trial,
    root: &Path,
    boundary: &str,
    verify: &Value,
) -> Result<(Owner, UnixStream, u64)> {
    t.start(root)?;
    let mut run = t.read(root)?["runs"][0].clone();
    let wait = key(&run, "clock-step-01", "wait-committed", 2);
    run["invocations"][0] = verify.clone();
    let mut cut = key(&run, "clock-step-01", boundary, 2);
    if boundary != "fire-committed" {
        // The first one was for capture.
        cut["occurrence"] = json!(2);
    }
    let (mut clock, peer) = arm(None, &[wait.clone(), cut.clone()])?;
    let owner = t.worker(root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut clock)?["hit"] == wait);
    let fired = wall() + 3000;
    send(&mut clock, &json!({"clockUnixMs":fired}))?;
    let hit = receive(&mut clock)?;
    ensure!(hit["hit"] == cut && hit["nowUnixMs"] == fired);
    Ok((owner, clock, fired))
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_clock_that_steps_back_after_a_fire_only_delays_the_start() -> Result<()> {
    let t = Trial::new()?;
    let mut verify = Value::Null;
    // Step back before the run is selected, claimed and started.
    for boundary in ["fire-committed", "prepared", "claimed"] {
        let root = t.root(boundary)?;
        let (owner, mut clock, fired) = fired_ahead(&t, &root, boundary, &verify)?;
        let ledger = root.join("portable-rust/ledger");
        let before = fs::read(&ledger)?;
        send(&mut clock, &json!({"clockUnixMs":null}))?;
        thread::sleep(Duration::from_secs(1));
        let waiting = t.read(&root)?;
        let unchanged = fs::read(&ledger)? == before;
        let pid = owner.0.id();
        let children = fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))?;
        ensure!(wall() < fired, "too late to observe the wait");
        ensure!(waiting["runs"][0]["cursor"]["current"]["status"] == "READY");
        ensure!(children.trim().is_empty(), "prepared a guard");
        let claimed = boundary == "claimed";
        ensure!(unchanged != claimed, "wrote while waiting");

        // The same worker goes on by itself.
        wait_for(&t, &root, "COMPLETED")?;
        t.drain(&root, owner, 2)?;
        let run = &t.read(&root)?["runs"][0];
        let events = run["events"].as_array().context("missing events")?;
        let kinds: Value = events[5..].iter().map(|e| e["type"].clone()).collect();
        if claimed {
            let lost = ["CLAIMED", "ABANDONED", "CLAIMED", "STARTED", "COMPLETED"];
            assert_eq!(kinds, json!(lost));
            assert_eq!(events[6]["body"]["started"], false);
        } else {
            assert_eq!(kinds, json!(["CLAIMED", "STARTED", "COMPLETED"]));
        }
        assert_eq!(run["timer"]["firedAtUnixMs"], fired);
        let started = &events[events.len() - 2];
        ensure!(started["observedAtUnixMs"].as_u64() >= Some(fired));
        verify = run["invocations"][1].clone();
    }
    // Each activity ran once: two in each of the three roots.
    ensure!(fs::read(t.stage.path().join("witness/synced"))? == [1; 6]);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn other_work_goes_first_while_a_run_waits_for_the_clock() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("behind")?;
    let (owner, mut clock, fired) = fired_ahead(&t, &root, "fire-committed", &Value::Null)?;
    doc(&mut t.submit(&root, "other"))?;
    let queue = t.read(&root)?;
    let at = |i: usize| queue["work"][i]["runId"] == queue["runs"][i]["scope"]["runId"];
    ensure!(at(0) && at(1), "the waiting run is not first");
    send(&mut clock, &json!({"clockUnixMs":null}))?;
    wait_for(&t, &root, "COMPLETED")?;
    t.drain(&root, owner, 2)?;
    let state = t.read(&root)?;
    let started = |run: usize, seq: usize| -> Result<u64> {
        let event = &state["runs"][run]["events"][seq - 1];
        ensure!(event["type"] == "STARTED");
        event["observedAtUnixMs"].as_u64().context("missing time")
    };
    ensure!(started(1, 3)? < fired && started(0, 7)? >= fired);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_worker_waiting_for_the_clock_still_sees_a_takeover_or_drain() -> Result<()> {
    let t = Trial::new()?;
    for drained in [false, true] {
        let root = t.root(if drained { "drained" } else { "replaced" })?;
        let (old, mut clock, fired) = fired_ahead(&t, &root, "fire-committed", &Value::Null)?;
        send(&mut clock, &json!({"clockUnixMs":null}))?;
        thread::sleep(Duration::from_millis(500));
        let new = if drained {
            t.drain(&root, old, 2)?;
            t.worker_at(&root, None, None, 3)?
        } else {
            let new = t.worker(&root, Some(2), None)?;
            exited(old, 4, "STALE_EPOCH\n")?;
            new
        };
        let waiting = t.read(&root)?;
        ensure!(wall() < fired, "too late to observe the wait");
        ensure!(waiting["runs"][0]["head"] == 5, "claimed while waiting");

        // The next worker has to wait just the same.
        wait_for(&t, &root, "COMPLETED")?;
        t.drain(&root, new, 3)?;
        let run = &t.read(&root)?["runs"][0];
        assert_eq!(run["head"], 8);
        let started = &run["events"][6];
        ensure!(started["type"] == "STARTED" && started["epoch"] == 3);
        ensure!(started["observedAtUnixMs"].as_u64() >= Some(fired));
    }
    ensure!(fs::read(t.stage.path().join("witness/synced"))? == [1; 4]);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_takeover_cannot_commit_between_the_last_fence_check_and_the_grant() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("before-grant")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cut = |boundary| key(&ready["runs"][0], "stale-owner-01", boundary, 2);
    let (mut gate, peer) = arm(None, &[cut("prepared"), cut("before-grant")])?;
    let old = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut gate)?["hit"] == cut("prepared"));
    let (mut takeover, peer) = arm(None, &[cut("takeover-observed")])?;
    let new = thread::scope(|scope| -> Result<Owner> {
        let request = scope.spawn(|| t.worker(&root, Some(2), Some(&peer)));
        ensure!(receive(&mut takeover)?["hit"] == cut("takeover-observed"));
        send(&mut gate, &json!({"clockUnixMs":null}))?;
        ensure!(receive(&mut gate)?["hit"] == cut("before-grant"));
        // The owner has five seconds from here to the grant.
        send(&mut takeover, &json!({"clockUnixMs":null}))?;
        let ledger = File::open(root.join("portable-rust/ledger"))?;
        let start = Instant::now();
        while !committing(&ledger)? {
            ensure!(start.elapsed() < Duration::from_secs(3), "no commit");
            thread::sleep(Duration::from_millis(5));
        }
        // Without the owner's reader the commit takes milliseconds.
        thread::sleep(Duration::from_millis(500));
        ensure!(committing(&ledger)? && !request.is_finished());
        send(&mut gate, &json!({"clockUnixMs":null}))?;
        request.join().unwrap()
    })?;
    exited(old, 4, "STALE_EPOCH\n")?;
    ensure!(fs::read(t.stage.path().join("witness/synced"))? == [1]);
    let run = &t.read(&root)?["runs"][0];
    ensure!(run["head"] == 4 && run["cursor"]["disposition"] == "ACTIVITY_UNCERTAIN");
    t.drain(&root, new, 3)
}

// Whether a commit holds SQLite's pending byte, which it keeps locked while
// it waits for readers. This must not read the ledger: that would wait too.
fn committing(ledger: &File) -> Result<bool> {
    let mut lock = libc::flock {
        l_type: libc::F_RDLCK as _,
        l_whence: libc::SEEK_SET as _,
        l_start: 0x4000_0000,
        l_len: 1,
        l_pid: 0,
    };
    // SAFETY: F_GETLK takes no lock. It only fills in this struct.
    let rc = unsafe { libc::fcntl(ledger.as_raw_fd(), libc::F_GETLK, &mut lock) };
    ensure!(rc == 0, "F_GETLK: {}", io::Error::last_os_error());
    Ok(i32::from(lock.l_type) != libc::F_UNLCK)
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

// Retain the worker's end of the socket. After its death the complete
// request must still be queued there and there must be no traffic back.
fn release_capture_arm(t: &Trial, root: &Path) -> Result<()> {
    use std::net::Shutdown;

    let ready = t.read(root)?;
    let run = &ready["runs"][0];
    let cut = key(run, "timer-replay-01", "capture-before-cleanup", 2);
    let (mut socket, mut peer) = arm(None, std::slice::from_ref(&cut))?;
    let owner = t.worker(root, None, Some(&peer))?;
    wait_for(t, root, "WAITING")?;
    let waiting = t.read(root)?;
    let attempt = &waiting["runs"][0]["attempts"][0];
    ensure!(attempt["attemptId"] == cut["attemptId"] && attempt["epoch"] == cut["epoch"]);
    // WAITING commits before cleanup. Do not kill the worker in that gap.
    let start = Instant::now();
    let attempts = root.join("portable-rust/attempts");
    while fs::read_dir(&attempts)?.next().is_some() {
        ensure!(start.elapsed() < Duration::from_millis(500));
        thread::sleep(Duration::from_millis(5));
    }
    drop(owner);
    socket.shutdown(Shutdown::Write)?;
    let mut expected = Vec::new();
    let message = json!({"version":1,"clockUnixMs":null,"cuts":[cut]});
    send(&mut expected, &message)?;
    let mut queued = Vec::new();
    peer.read_to_end(&mut queued)?;
    ensure!(queued == expected, "release consumed control");
    drop(peer);
    ensure!(socket.read(&mut [0])? == 0, "release sent a control reply");
    Ok(())
}

#[test]
#[ignore = "measures both actual builds against the hosted native witness"]
fn takeover_reaches_the_real_verify_read_before_a_restarted_delay() -> Result<()> {
    use rustix::fs::{CWD, Mode, mkfifoat};
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        for early in [true, false] {
            let t = Trial::stage(program)?;
            let root = t.root("real")?;
            t.start(&root)?;
            let controlled = program == ENGINE;
            if early && !controlled {
                release_capture_arm(&t, &root)?;
            } else {
                let owner = t.worker(&root, None, None)?;
                wait_for(&t, &root, "WAITING")?;
                drop(owner);
            }
            let state = t.read(&root)?;
            let wait = &state["runs"][0];
            let timer = &wait["timer"];
            let due = timer["dueAtUnixMs"].as_u64().unwrap();
            let delay = due - timer["scheduledAtUnixMs"].as_u64().unwrap();
            fs::remove_file(&t.input)?;
            mkfifoat(CWD, t.input.as_str(), Mode::from_raw_mode(0o600))?;
            let fire = key(wait, "timer-replay-01", "fire-committed", 3);
            let (mut socket, peer) = arm(None, std::slice::from_ref(&fire))?;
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
                    ensure!(
                        row[0].as_u64().unwrap() < due && *row == json!([row[0], due, due, null])
                    );
                }
                ensure!(hit["nowUnixMs"].as_u64().unwrap() >= due);
                assert_eq!(*last, json!([hit["nowUnixMs"], due, null, 5]));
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
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        interrupted_drain(Trial::stage(program)?)?;
    }
    Ok(())
}

fn request_drain(t: &Trial, root: &Path) -> Result<Owner> {
    let drainer = Owner(
        t.engine(root, &["drain", "--epoch", "2", "--json"])
            .spawn()?,
    );
    wait_for_draining(t, root)?;
    Ok(drainer)
}

fn wait_for_draining(t: &Trial, root: &Path) -> Result<()> {
    let start = Instant::now();
    while t.read(root)?["authority"]["state"] != "DRAINING" {
        ensure!(start.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_drain_finishes_its_activity_although_the_guard_is_signalled_too() -> Result<()> {
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        signalled_drain(Trial::stage(program)?)?;
    }
    Ok(())
}

fn signalled_drain(t: Trial) -> Result<()> {
    use rustix::process::Signal;
    let root = t.root("signalled")?;
    let (owner, mut input) = hold_input(&t, &root)?;
    let guard = child_of(owner.0.id())?;
    signal(owner.0.id(), Signal::TERM)?;
    wait_for_draining(&t, &root)?;
    for sent in [
        Signal::HUP,
        Signal::INT,
        Signal::QUIT,
        Signal::TERM,
        Signal::USR1,
        Signal::USR2,
    ] {
        signal(guard, sent)?;
    }
    // The activity cannot finish before this, so the guard gets them first.
    input.write_all(b"alpha\n")?;
    drop(input);
    exited(owner, 0, "")?;
    let state = t.read(&root)?;
    ensure!(state["authority"]["state"] == "IDLE");
    let run = &state["runs"][0];
    ensure!(run["head"] == 4 && run["cursor"]["current"]["status"] == "WAITING");
    ensure!(run["attempts"][0]["status"] == "COMPLETED");
    Ok(())
}

fn interrupted_drain(t: Trial) -> Result<()> {
    let root = t.root("interrupt")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let older = ["worker", "--slots", "1", "--takeover", "1", "--json"];
    refused(&mut t.engine(&root, &older), 4, "STALE_EPOCH")?;
    ensure!(t.read(&root)? == ready);
    let (owner, mut input) = hold_input(&t, &root)?;
    let active = t.read(&root)?;
    for args in [&older[..], &["drain", "--epoch", "1", "--json"]] {
        refused(&mut t.engine(&root, args), 4, "STALE_EPOCH")?;
        ensure!(t.read(&root)? == active);
        let inspect = t.ok(&root, &["inspect", "--name", "run", "--json"])?;
        ensure!(inspect["current"]["status"] == "STARTED");
        ensure!(inspect["authority"] == json!({"state":"ACTIVE","epoch":2}));
    }
    drop(request_drain(&t, &root)?);
    drop(owner);
    input.write_all(b"alpha\n")?;
    drop(input);
    let receipt = guard_receipt(&root)?;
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

// Without an exit receipt the private frames cannot prove anything. Check
// after drain: the worker removes them only once ABANDONED is durable.
fn no_loose_evidence(root: &Path) -> Result<()> {
    let mut left = fs::read_dir(root.join("portable-rust/attempts"))?;
    ensure!(left.next().is_none(), "unusable frames retained");
    Ok(())
}

fn guard_receipt(root: &Path) -> Result<PathBuf> {
    let dir = root.join("portable-rust/attempts");
    let start = Instant::now();
    let receipt = loop {
        if let Some(path) = fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|x| x == "exit"))
            && let Ok(frames) = File::open(path.with_extension("frames"))
            && rustix::fs::flock(
                &frames,
                rustix::fs::FlockOperation::NonBlockingLockExclusive,
            )
            .is_ok()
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
    Ok(receipt)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn changing_a_valid_result_after_guard_exit_cannot_settle_or_capture() -> Result<()> {
    use rustix::{
        fs::{CWD, Mode, mkfifoat},
        process::Signal,
    };
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        let root = t.root("handoff")?;
        fs::remove_file(&t.input)?;
        mkfifoat(CWD, t.input.as_str(), Mode::from_raw_mode(0o600))?;
        t.start(&root)?;
        let before = t.read(&root)?;
        let run = &before["runs"][0];
        let cut = key(run, "timer-replay-01", "capture-before-cleanup", 2);
        let (mut socket, peer) = if program == ENGINE {
            arm(None, &[cut])?
        } else {
            UnixStream::pair()?
        };
        let owner = t.worker(&root, None, (program == ENGINE).then_some(&peer))?;
        drop(peer);
        let mut input = writer(&t)?;
        let guard = child_of(owner.0.id())?;
        stop(owner.0.id())?;
        let start = Instant::now();
        input.write_all(b"alpha\n")?;
        drop(input);
        let path = guard_receipt(&root)?.with_extension("frames");
        loop {
            let status = fs::read_to_string(format!("/proc/{guard}/stat"))?;
            if status.contains(") Z ") {
                ensure!(status.split_whitespace().next_back() == Some("0"));
                break;
            }
            ensure!(start.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(5));
        }
        let mut bytes = fs::read(&path)?;
        let digest = sha(b"alpha\n");
        let pos = bytes
            .windows(digest.len())
            .position(|s| s == digest.as_bytes())
            .context("no original result")?;
        bytes[pos] = if bytes[pos] == b'a' { b'b' } else { b'a' };
        let mut frames = bytes.as_slice();
        ensure!(receive(&mut frames)?["type"] == "start");
        ensure!(receive(&mut frames)?["result"]["sha256"] != digest && frames.is_empty());
        fs::write(&path, bytes)?;
        signal(owner.0.id(), Signal::CONT)?;
        wait_for(&t, &root, "UNCERTAIN")?;
        let run = &t.read(&root)?["runs"][0];
        ensure!(run["head"] == 4 && run["attempts"][0]["settlement"].is_null());
        ensure!(run["outputs"] == json!([]) && t.output(&root)?["terminal"].is_null());
        drop(owner);
        ensure!(socket.read(&mut [0])? == 0, "captured untrusted bytes");
    }
    Ok(())
}

#[test]
#[ignore = "crosses the real release-to-guard-exit budget on the hosted runner"]
fn already_queued_clean_proof_is_late_after_an_owner_scheduling_gap() -> Result<()> {
    use rustix::process::Signal;
    let t = Trial::stage(&env::var("PORTABLE_RELEASE")?)?;
    let root = t.root("late-wait")?;
    let (owner, mut input) = hold_input(&t, &root)?;
    let guard = child_of(owner.0.id())?;
    let started = t.read(&root)?;
    ensure!(started["runs"][0]["head"] == 3);
    stop(owner.0.id())?;
    let resume = Instant::now() + Duration::from_secs(66);
    input.write_all(b"alpha\n")?;
    drop(input);
    let path = guard_receipt(&root)?.with_extension("frames");
    let bytes = fs::read(&path)?;
    ensure!(bytes == fs::read(t.stage.path().join("witness/wire"))?);
    let mut frames = bytes.as_slice();
    ensure!(receive(&mut frames)?["type"] == "start");
    ensure!(receive(&mut frames)?["type"] == "completed" && frames.is_empty());
    thread::sleep(resume.saturating_duration_since(Instant::now()));
    let status = fs::read_to_string(format!("/proc/{guard}/stat"))?;
    ensure!(status.contains(") Z ") && status.split_whitespace().next_back() == Some("0"));
    ensure!(t.read(&root)? == started && fs::read(&path)? == bytes);
    signal(owner.0.id(), Signal::CONT)?;
    wait_for(&t, &root, "UNCERTAIN")?;
    gone(guard)?;
    let run = &t.read(&root)?["runs"][0];
    ensure!(run["head"] == 4 && run["attempts"][0]["settlement"].is_null());
    ensure!(run["outputs"] == json!([]) && t.output(&root)?["terminal"].is_null());
    t.drain(&root, owner, 2)?;
    // Complete but late: keep the exact pair for an explicit reconciliation.
    ensure!(fs::read(&path)? == bytes && path.with_extension("exit").try_exists()?);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_live_superseded_owner_waits_for_its_guard_and_cannot_settle() -> Result<()> {
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        delayed_reporter(Trial::stage(program)?)?;
    }
    Ok(())
}

fn delayed_reporter(t: Trial) -> Result<()> {
    let root = t.root("late")?;
    let witness = t.stage.path().join("witness");
    let hold = witness.join("hold-entry");
    File::create_new(&hold)?;
    t.start(&root)?;
    let mut old = t.worker(&root, None, None)?;
    let start = Instant::now();
    while fs::metadata(witness.join("synced"))?.len() == 0 {
        ensure!(start.elapsed() < Duration::from_secs(5));
        thread::sleep(Duration::from_millis(5));
    }
    let guard = child_of(old.0.id())?;
    let app = child_of(guard)?;
    let started = t.read(&root)?;
    ensure!(started["runs"][0]["head"] == 3);
    let new = t.worker(&root, Some(2), None)?;
    let before = t.read(&root)?;
    ensure!(before["runs"][0]["head"] == 4);
    ensure!(before["authority"]["sessionDigest"] != started["authority"]["sessionDigest"]);
    ensure!(before["runs"][0]["attempts"][0]["settlement"].is_null());
    assert_eq!(
        before["runs"][0]["cursor"]["current"]["status"],
        "UNCERTAIN"
    );
    ensure!(
        old.0.try_wait()?.is_none(),
        "old owner abandoned supervision"
    );
    ensure!(child_of(guard)? == app);
    fs::remove_file(hold)?;
    exited(old, 4, "STALE_EPOCH\n")?;
    gone(app)?;
    gone(guard)?;
    let frames = guard_receipt(&root)?.with_extension("frames");
    let bytes = fs::read(frames)?;
    ensure!(fs::read(witness.join("wire"))? == bytes);
    ensure!(fs::read(witness.join("synced"))? == [1]);
    let mut raw = bytes.as_slice();
    let delivered = receive(&mut raw)?;
    let terminal = receive(&mut raw)?;
    ensure!(delivered["attemptId"] == started["runs"][0]["attempts"][0]["attemptId"]);
    ensure!(terminal["attemptId"] == delivered["attemptId"] && raw.is_empty());
    ensure!(terminal["type"] == "completed" && terminal["result"]["sha256"] == sha(b"alpha\n"));
    ensure!(before == t.read(&root)?, "stale worker published a result");
    ensure!(t.output(&root)?["terminal"].is_null());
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
    let limit = Timespec {
        tv_sec: 65,
        tv_nsec: 0,
    };
    ensure!(poll(&mut fds, Some(&limit))? == 1);
    ensure!(fds[0].revents().contains(PollFlags::ERR));
    ensure!(
        start.elapsed() >= Duration::from_secs(59),
        "guard died early"
    );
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
