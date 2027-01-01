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
    send(&mut socket, &json!({"version":1,"clockUnixMs":clock,"cuts":cuts}))?;
    Ok((socket,peer))
}

pub(super) fn key(run: &Value, case: &str, boundary: &str, epoch: i64) -> Value {
    let run_id = &run["scope"]["runId"];
    let attempt = matches!(boundary, "claimed"|"started"|"released"|"mid-header"|"withhold-exit"|
        "capture-before-cleanup"|"wait-committed"|"reporter-ready"|"stale-rejected").then(|| {
        let mut hash = Sha256::new();
        hash.update(b"wharfie:execution-ledger-attempt:v10\0");
        hash.update(serde_json::to_vec(&json!({"generation":1,
            "invocationId":run["invocations"][0]["invocationId"],"runId":run_id})).unwrap());
        format!("wla_{}", URL_SAFE_NO_PAD.encode(hash.finalize()))
    });
    json!({"case":case,"boundary":boundary,"occurrence":1,"runId":run_id,
        "attemptId":attempt,"epoch":(epoch>0).then_some(epoch)})
}

fn paused(t:&Trial, root:&Path, case:&str, boundary:&str) -> Result<(Owner,UnixStream)> {
    let before=t.read(root)?;
    let cut=key(&before["runs"][0],case,boundary,2);
    let (mut socket,peer)=arm(None,std::slice::from_ref(&cut))?;
    let owner=t.worker(root,None,Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"]==cut,"wrong cut: {boundary}");
    Ok((owner,socket))
}

fn exited(mut owner:Owner, code:i32, class:&str) -> Result<()> {
    assert_eq!(owner.0.wait()?.code(),Some(code));
    let mut extra=Vec::new();
    owner.0.stdout.take().unwrap().read_to_end(&mut extra)?;
    ensure!(extra.is_empty(),"second worker receipt");
    owner.0.stderr.take().unwrap().read_to_end(&mut extra)?;
    ensure!(extra==class.as_bytes(),"wrong worker diagnostic");
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn root_and_admission_crashes_do_not_consume_uncommitted_epochs() -> Result<()> {
    let t=Trial::new()?;
    let baseline=t.root("baseline")?;
    let receipt=t.start(&baseline)?;
    for boundary in ["root-before-publication","root-published","admission-before-commit","admission-committed"] {
        let root=t.root(boundary)?;
        let publishing=boundary.starts_with("root-");
        let case=if publishing {"root-01"} else {"admission-01"};
        let (mut socket,peer)=arm(None,&[key(&receipt,case,boundary,0)])?;
        let mut cmd=t.submit(&root,"run");
        inherit(&mut cmd,&peer);
        let mut child=Owner(cmd.spawn()?);
        drop(peer);
        let ack=receive(&mut socket)?;
        ensure!(ack["hit"]==key(&receipt,case,boundary,if publishing {0}else{1}));
        child.0.kill()?;
        assert_eq!(child.0.wait()?.signal(),Some(libc::SIGKILL));
        let committed=boundary=="admission-committed";
        let snapshot=t.read(&root)?;
        assert_eq!(snapshot["store"].is_null(),boundary=="root-before-publication");
        assert_eq!(snapshot["authority"].is_null(),!committed);
        assert_eq!(snapshot["runs"].as_array().unwrap().len(),usize::from(committed));
        assert_eq!(t.start(&root)?["replayed"],committed);
        assert_eq!(t.read(&root)?["authority"],json!({"state":"IDLE","epoch":1,"sessionDigest":null}));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn concurrent_starts_have_one_immutable_decision() -> Result<()> {
    let t=Trial::new()?;
    for conflict in [false,true] {
        let root=t.root(if conflict {"conflict"} else {"same"})?;
        let mut second=t.submit(&root,"run");
        if conflict {
            second=t.engine(&root,&["start","check","--name","run","--json","--","/different"]);
        }
        let a=t.submit(&root,"run").spawn()?;
        let b=second.spawn()?;
        let mut created=0;
        for out in [a.wait_with_output()?,b.wait_with_output()?] {
            if out.status.success() {
                ensure!(out.stderr.is_empty());
                let receipt:Value=serde_json::from_slice(&out.stdout)?;
                if receipt["replayed"]==false {created+=1} else {ensure!(!conflict)}
            } else {
                ensure!(conflict && out.status.code()==Some(4) && out.stdout.is_empty() && out.stderr==b"CONFLICT\n");
            }
        }
        assert_eq!(created,1);
        let observed=t.read(&root)?;
        assert_eq!(observed["authority"]["epoch"],1);
        assert_eq!(observed["runs"][0]["head"],1);
        assert_eq!(observed["work"].as_array().unwrap().len(),1);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn preparation_failure_and_substitution_leave_the_acquired_ready_head() -> Result<()> {
    let t=Trial::new()?;
    let handler=t.stage.path().join("handler");
    let saved=t.stage.path().join("saved");
    for class in ["IO","INTEGRITY"] {
        let root=t.root(class)?;
        t.start(&root)?;
        let before=t.read(&root)?;
        let (owner,mut socket)=paused(&t,&root,"pre-start-01","prepared")?;
        if class=="IO" {
            send(&mut socket,&json!({"clockUnixMs":null,"inject":"IO"}))?;
        } else {
            fs::rename(&handler,&saved)?;
            fs::copy(&saved,&handler)?;
            send(&mut socket,&json!({"clockUnixMs":null}))?;
        }
        exited(owner,6,&format!("{class}\n"))?;
        if saved.exists() {fs::rename(&saved,&handler)?;}
        let state=t.read(&root)?;
        ensure!(state["runs"]==before["runs"] && state["work"]==before["work"]);
        let digest = state["authority"]["sessionDigest"].as_str().context("missing session binding")?;
        ensure!(digest.len()==64);
        assert_eq!(state["authority"]["epoch"],2);
        assert_eq!(state["authority"]["state"],"ACTIVE");
        let inspect=t.ok(&root,&["inspect","--name","run","--json"])?;
        assert_eq!(inspect["authority"],json!({"state":"ACTIVE","epoch":2}));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn unstarted_claim_advances_generation_but_every_lost_start_blocks() -> Result<()> {
    let t=Trial::new()?;
    for boundary in ["claimed","started","released","mid-header"] {
        let root=t.root(boundary)?;
        let claimed=boundary=="claimed";
        t.start(&root)?;
        let case=if claimed {"pre-start-01"} else {"lost-start-01"};
        let (owner,_socket)=paused(&t,&root,case,boundary)?;
        drop(owner);
        let dead=t.read(&root)?;
        assert_eq!(dead["runs"][0]["head"],if claimed {2}else{3});
        let (_socket,peer)=arm(Some(1000),&[])?;
        let owner=t.worker(&root,Some(2),Some(&peer))?;
        wait_for(&t,&root,if claimed {"WAITING"} else {"UNCERTAIN"})?;
        t.drain(&root,owner,3)?;
        let snapshot=t.read(&root)?;
        let run=&snapshot["runs"][0];
        let first=&run["attempts"][0];
        assert_eq!(first["status"],"ABANDONED");
        assert_eq!(first["startDigest"].is_null(),claimed);
        assert!(first["settlement"].is_null());
        if claimed {
            assert_eq!(run["head"],6);
            assert_eq!(run["events"][2]["body"]["started"],false);
            let next=&run["attempts"][1];
            assert_eq!(next["generation"],2);
            assert_ne!(first["attemptId"],next["attemptId"]);
            assert_ne!(first["fenceDigest"],next["fenceDigest"]);
        } else {
            assert_eq!(run["head"],4);
            assert_eq!(run["events"][3]["body"]["started"],true);
            assert_eq!(snapshot["work"],json!([]));
            assert!(t.output(&root)?["terminal"].is_null());
            assert_eq!(t.start(&root)?["current"]["status"],"UNCERTAIN");
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn equality_is_the_first_due_pass_and_takeover_fences_a_paused_fire() -> Result<()> {
    let t=Trial::new()?;
    for replace in [false,true] {
        let root=t.root(if replace {"replace"}else{"equality"})?;
        t.start(&root)?;
        let (owner,_socket)=paused(&t,&root,"timer-replay-01","wait-committed")?;
        drop(owner);
        let snapshot=t.read(&root)?;
        let run=&snapshot["runs"][0];
        let due=run["timer"]["dueAtUnixMs"].as_u64().unwrap();
        let cuts=if replace {
            vec![key(run,"stale-owner-01","fire-before-commit",3)]
        } else {
            vec![key(run,"timer-replay-01","poll-empty",3),key(run,"timer-replay-01","fire-committed",3)]
        };
        let (mut socket,peer)=arm(Some(if replace {due}else{due-1}),&cuts)?;
        let owner=t.worker(&root,Some(2),Some(&peer))?;
        drop(peer);
        let hit=receive(&mut socket)?;
        ensure!(hit["hit"]==cuts[0]);
        assert_eq!(t.read(&root)?["runs"][0]["head"],4);
        let (worker,epoch)=if replace {
            let (_winner,peer)=arm(Some(due+1),&[])?;
            let winner=t.worker(&root,Some(3),Some(&peer))?;
            send(&mut socket,&json!({"clockUnixMs":due}))?;
            exited(owner,4,"STALE_EPOCH\n")?;
            (winner,4)
        } else {
            assert_eq!(hit["pass"],1);
            assert_eq!(hit["nowUnixMs"],due-1);
            send(&mut socket,&json!({"clockUnixMs":due}))?;
            let hit=receive(&mut socket)?;
            ensure!(hit["hit"]==cuts[1]);
            assert_eq!(hit["pass"],2);
            assert_eq!(hit["nowUnixMs"],due);
            assert_eq!(t.read(&root)?["runs"][0]["head"],5);
            send(&mut socket,&json!({"clockUnixMs":due}))?;
            (owner,3)
        };
        wait_for(&t,&root,"COMPLETED")?;
        t.drain(&root,worker,epoch)?;
        let state=t.read(&root)?;
        assert_eq!(state["runs"][0]["head"],8);
        assert_eq!(state["runs"][0]["events"][4]["epoch"],epoch);
        assert_eq!(state["runs"][0]["timer"]["firedAtUnixMs"],due+u64::from(replace));
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn wrong_attempt_generation_or_fence_cannot_settle_the_live_delivery() -> Result<()> {
    let t=Trial::new()?;
    for inject in ["stale-attempt","stale-generation","stale-fence"] {
        let root=t.root(inject)?;
        t.start(&root)?;
        let ready=t.read(&root)?;
        let cuts=["reporter-ready","stale-rejected"].map(|s|key(&ready["runs"][0],"stale-owner-01",s,2));
        let (mut socket,peer)=arm(Some(500),&cuts)?;
        let owner=t.worker(&root,None,Some(&peer))?;
        drop(peer);
        ensure!(receive(&mut socket)?["hit"]==cuts[0]);
        let before=t.read(&root)?;
        assert_eq!(before["runs"][0]["head"],3);
        send(&mut socket,&json!({"clockUnixMs":500,"inject":inject}))?;
        ensure!(receive(&mut socket)?["hit"]==cuts[1]);
        ensure!(t.read(&root)?==before, "stale submission mutated the ledger");
        send(&mut socket,&json!({"clockUnixMs":500}))?;
        wait_for(&t,&root,"WAITING")?;
        t.drain(&root,owner,2)?;
        assert_eq!(t.read(&root)?["runs"][0]["head"],4);
    }
    Ok(())
}

// A FIFO as the application input lets this test observe the real open
// after delivery and hold the reader without using any witness controls.
fn hold_input(t:&Trial, root:&Path) -> Result<(Owner,File)> {
    use rustix::fs::{CWD,Mode,mkfifoat};
    fs::remove_file(&t.input)?;
    mkfifoat(CWD,t.input.as_str(),Mode::from_raw_mode(0o600))?;
    t.start(root)?;
    let owner=t.worker(root,None,None)?;
    let start=Instant::now();
    loop {
        match fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(&t.input) {
            Ok(file)=>return Ok((owner,file)),
            Err(e) if e.raw_os_error()==Some(libc::ENXIO) && start.elapsed()<Duration::from_secs(10)=>{
                thread::sleep(Duration::from_millis(10));
            }
            Err(e)=>return Err(e.into()),
        }
    }
}

#[test]
#[ignore = "requires the hosted native witness"]
fn independent_guard_finishes_but_cannot_publish_after_interrupted_drain() -> Result<()> {
    let t=Trial::new()?;
    let root=t.root("interrupt")?;
    let (owner,mut input)=hold_input(&t,&root)?;
    let drainer=Owner(t.engine(&root,&["drain","--epoch","2","--json"]).spawn()?);
    let start=Instant::now();
    while t.read(&root)?["authority"]["state"]!="DRAINING" {
        ensure!(start.elapsed()<Duration::from_secs(10));
        thread::sleep(Duration::from_millis(20));
    }
    drop(drainer);
    drop(owner);
    input.write_all(b"alpha\n")?;
    drop(input);
    let dir=root.join("portable-rust/attempts");
    let start=Instant::now();
    let receipt=loop {
        if let Some(path)=fs::read_dir(&dir)?.filter_map(Result::ok).map(|e|e.path())
            .find(|p|p.extension().is_some_and(|x|x=="exit") && p.metadata().is_ok_and(|m|m.len()>0)) {
            break path;
        }
        ensure!(start.elapsed()<Duration::from_secs(10),"guard did not finish");
        thread::sleep(Duration::from_millis(20));
    };
    let exit:Value=serde_json::from_slice(&fs::read(&receipt)?)?;
    assert_eq!(exit,json!({"leaderExitCode":0,"groupExited":true,"stdoutEnded":true}));
    let mut frames=File::open(receipt.with_extension("frames"))?;
    ensure!(receive(&mut frames)?["type"]=="start");
    ensure!(receive(&mut frames)?["result"]["sha256"]==sha(b"alpha\n"));
    ensure!(frames.read(&mut [0])?==0);
    let state=t.read(&root)?;
    assert_eq!(state["runs"][0]["head"],3);
    assert_eq!(state["authority"]["state"],"DRAINING");
    let owner=t.worker(&root,Some(2),None)?;
    t.drain(&root,owner,3)?;
    assert_eq!(t.output(&root)?["snapshot"]["status"],"BLOCKED");
    Ok(())
}
