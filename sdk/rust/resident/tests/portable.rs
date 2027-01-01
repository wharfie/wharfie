//! Hosted regression tests with a real, independently built handler. They
//! exercise the resident before the two-engine qualification driver runs.
#![cfg(all(target_os="linux",feature="portable-test",debug_assertions))]

use anyhow::{Context,Result,ensure};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{
    env,fs::{self,File}, io::{self,BufRead,BufReader,Read,Write},
    os::{fd::AsRawFd, unix::{fs::{DirBuilderExt,PermissionsExt},net::UnixStream,process::CommandExt}},
    path::{Path,PathBuf}, process::{Child,Command,Stdio},thread,time::{Duration,Instant}
};

const ENGINE:&str = env!("CARGO_BIN_EXE_wharfie-portable");
const READER:&str = env!("CARGO_BIN_EXE_portable-reader");
const VERIFIER:&str = env!("CARGO_BIN_EXE_portable-verifier");
const CONFIRM:&str = "--confirm-sensitive-output";

fn sha(bytes:&[u8]) -> String {format!("{:x}",Sha256::digest(bytes))}

fn mkdir(path:&Path) -> Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)?;
    Ok(())
}

struct Trial {
    stage:tempfile::TempDir,
    pin:String,
    input:String,
}

impl Trial {
    fn new() -> Result<Self> {
        let stage = tempfile::Builder::new().permissions(fs::Permissions::from_mode(0o700)).tempdir()?;
        let mut descriptor:Value = serde_json::from_slice(include_bytes!("../../../../conformance/v1/descriptor.json"))?;
        for (key,source) in [("engine",ENGINE.into()),("handler",env::var_os("PORTABLE_HANDLER").context("missing hosted handler")?)] {
            let path = stage.path().join(key);
            let size = fs::copy(source,&path)?;
            fs::set_permissions(&path,fs::Permissions::from_mode(0o700))?;
            descriptor["payloads"][key] = json!({"bytes":size,"sha256":sha(&fs::read(path)?)});
        }
        let bytes = serde_json::to_vec(&descriptor)?;
        fs::write(stage.path().join("descriptor.json"),&bytes)?;
        let input = stage.path().join("private-sentinel").to_str().unwrap().to_owned();
        fs::write(&input,b"alpha\n")?;
        let witness = stage.path().join("witness");
        mkdir(&witness)?;
        for name in ["entries","init","wire","synced","helpers"] {
            let file = File::create_new(witness.join(name))?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        Ok(Self {stage,pin:sha(&bytes),input})
    }

    fn root(&self,name:&str) -> Result<PathBuf> {
        let path = self.stage.path().join(name);
        mkdir(&path)?;
        Ok(path)
    }

    fn command(&self,root:&Path,program:&Path) -> Command {
        let mut cmd = Command::new(program);
        cmd.env_clear().env("WHARFIE_PORTABLE_DESCRIPTOR",self.stage.path().join("descriptor.json"))
            .env("WHARFIE_PORTABLE_DESCRIPTOR_SHA256",&self.pin)
            .env("WHARFIE_SETTING_WITNESS",self.stage.path().join("witness"))
            .env("WHARFIE_DATA_ROOT",root)
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd
    }

    fn engine(&self,root:&Path,args:&[&str]) -> Command {
        let mut cmd = self.command(root,&self.stage.path().join("engine"));
        cmd.arg("wharfie").args(args);
        cmd
    }

    fn ok(&self,root:&Path,args:&[&str]) -> Result<Value> {
        doc(&mut self.engine(root,args))
    }

    fn start(&self,root:&Path) -> Result<Value> {
        self.ok(root,&["start","check","--name","run","--json","--",&self.input])
    }

    fn read(&self,root:&Path) -> Result<Value> {
        doc(&mut self.command(root,Path::new(READER)))
    }

    fn output(&self,root:&Path) -> Result<Value> {
        self.ok(root,&["output","--name","run",CONFIRM,"--json"])
    }

    fn worker(&self,root:&Path,epoch:Option<i64>,control:Option<&UnixStream>) -> Result<Owner> {
        let mut cmd = self.engine(root,&["worker","--slots","1"]);
        if let Some(epoch) = epoch {cmd.arg("--takeover").arg(epoch.to_string());}
        if let Some(channel) = control {
            let fd = channel.as_raw_fd();
            cmd.env("WHARFIE_TEST_CONTROL_FD",fd.to_string());
            // SAFETY: fcntl on the borrowed control fd is async-signal-safe.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::fcntl(fd,libc::F_SETFD,0)<0 {return Err(io::Error::last_os_error())}
                    Ok(())
                });
            }
        }
        let mut owner = Owner(cmd.arg("--json").spawn()?);
        let mut line = String::new();
        BufReader::new(owner.0.stdout.as_mut().unwrap()).read_line(&mut line)?;
        if line.is_empty() {
            let mut error = String::new();
            owner.0.stderr.as_mut().unwrap().read_to_string(&mut error)?;
            anyhow::bail!("acquisition failed: {error}");
        }
        let receipt:Value = serde_json::from_str(&line)?;
        assert_eq!(receipt,json!({"schemaVersion":1,"kind":"wharfie.portable.worker","epoch":epoch.unwrap_or(1)+1}));
        Ok(owner)
    }

    fn drain(&self,root:&Path, mut owner:Owner,epoch:i64) -> Result<()> {
        self.ok(root,&["drain","--epoch",&epoch.to_string(),"--json"])?;
        ensure!(owner.0.wait()?.success(),"worker did not drain");
        let mut extra = Vec::new();
        owner.0.stdout.take().unwrap().read_to_end(&mut extra)?;
        owner.0.stderr.take().unwrap().read_to_end(&mut extra)?;
        ensure!(extra.is_empty(),"extra worker output");
        Ok(())
    }

    fn verify(&self,root:&Path,original:&Value,bytes:&[u8]) -> Result<Value> {
        let mut process = self.command(root,Path::new(VERIFIER)).stdin(Stdio::piped()).spawn()?;
        let mut input = process.stdin.take().unwrap();
        let attempt = &original["attempts"][0];
        send(&mut input,&json!({"verificationVersion":1,"operation":"verify-only",
            "target":{"scope":original["scope"],"invocationId":attempt["invocationId"],"attemptId":attempt["attemptId"],"generation":1},
            "exit":{"leaderExitCode":0,"stdoutEnded":true,"reporterStopped":true,"groupExited":true},
            "transcriptBytes":bytes.len(),"transcriptSha256":sha(bytes)}))?;
        input.write_all(bytes)?;
        drop(input);
        let output = process.wait_with_output()?;
        ensure!(output.status.success() && output.stderr.is_empty(),"verification failed");
        let mut rest = output.stdout.as_slice();
        let reply = receive(&mut rest)?;
        ensure!(rest.is_empty() && reply["transcriptSha256"]==sha(bytes)
            && reply["verifierSha256"]==sha(&fs::read(VERIFIER)?),"bad verifier binding");
        Ok(reply)
    }
}

struct Owner(Child);
impl Drop for Owner {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn send(out:&mut impl Write,doc:&Value) -> Result<()> {
    let bytes = serde_json::to_vec(doc)?;
    out.write_all(&(bytes.len() as u32).to_be_bytes())?;
    out.write_all(&bytes)?;
    Ok(())
}

fn receive(input:&mut impl Read) -> Result<Value> {
    let mut header = [0;4];
    input.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header) as usize;
    ensure!((1..=65536).contains(&size),"bad header");
    let mut body = vec![0;size];
    input.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}

fn doc(command:&mut Command) -> Result<Value> {
    let output = command.output()?;
    ensure!(output.status.success() && output.stderr.is_empty(),"{}: {}",output.status,String::from_utf8_lossy(&output.stderr));
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn refused(command:&mut Command, code:i32, class:&str) -> Result<()> {
    let output = command.output()?;
    assert_eq!(output.status.code(),Some(code));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr,format!("{class}\n").as_bytes());
    Ok(())
}

#[test]
#[ignore="requires the hosted native witness"]
fn consent_pin_and_root_checks_precede_any_app_or_recovery() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("empty")?;
    refused(t.engine(&root,&["output","--name","run","--json"]).env_clear(),2,"CONSENT")?;
    refused(&mut t.engine(&root,&["output","--name","run",CONFIRM,"--json"]),3,"NOT_FOUND")?;
    refused(&mut t.engine(&root,&["start","check","--name","run","--json","--","relative"]),2,"MAPPER")?;
    refused(t.engine(&root,&["worker","--slots","1","--json"]).env_remove("WHARFIE_SETTING_WITNESS"),2,"SETTINGS")?;
    ensure!(fs::read_dir(&root)?.next().is_none(),"unexpected store");
    fs::write(root.join("foreign"),b"foreign")?;
    refused(&mut t.engine(&root,&["start","check","--name","run","--json","--","relative"]),5,"WRONG_STORE")?;
    ensure!(fs::read_dir(&root)?.count()==1,"created foreign store");
    fs::write(t.stage.path().join("descriptor.json"),b"invalid")?;
    refused(&mut t.engine(&root,&["inspect","--name","run","--json"]),6,"INTEGRITY")?;
    Ok(())
}

#[test]
#[ignore="requires the hosted native witness"]
fn capture_takeover_replay_and_identical_id_fence_rejection() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("first")?;
    let receipt = t.start(&root)?;
    assert_eq!(receipt["replayed"],false);
    assert_eq!(t.start(&root)?["replayed"],true);
    let before = t.read(&root)?;
    let run = &before["runs"][0];
    let invocation = &run["invocations"][0]["invocationId"];
    let run_id = &run["scope"]["runId"];
    let attempt = {
        use base64::{Engine,engine::general_purpose::URL_SAFE_NO_PAD};
        let mut hash = Sha256::new();
        hash.update(b"wharfie:execution-ledger-attempt:v10\0");
        hash.update(serde_json::to_vec(&json!({"generation":1,"invocationId":invocation,"runId":run_id}))?);
        format!("wla_{}",URL_SAFE_NO_PAD.encode(hash.finalize()))
    };
    let key = |boundary:&str| json!({"case":"timer-replay-01","boundary":boundary,"occurrence":1,"runId":run_id,"attemptId":attempt,"epoch":2});
    let (mut socket,peer) = UnixStream::pair()?;
    socket.set_read_timeout(Some(Duration::from_secs(10)))?;
    let capture = key("capture-before-cleanup");
    send(&mut socket,&json!({"version":1,"clockUnixMs":null,"cuts":[capture,key("wait-committed")]}))?;
    let owner = t.worker(&root,None,Some(&peer))?;
    drop(peer);
    let ack = receive(&mut socket)?;
    ensure!(ack["hit"]==capture,"missing capture");
    let length = ack["bytes"].as_u64().context("missing length")?;
    ensure!((1..=2097160).contains(&length),"invalid capture");
    let mut bytes = vec![0;length as usize];
    socket.read_exact(&mut bytes)?;
    ensure!(ack["sha256"]==sha(&bytes),"changed capture");
    send(&mut socket,&json!({"clockUnixMs":null,"release":capture}))?;
    let cleanup = receive(&mut socket)?;
    ensure!(cleanup["cleaned"]==capture,"missing cleanup");
    drop(owner);
    let waiting = t.read(&root)?;
    let first = &waiting["runs"][0];
    assert_eq!(first["head"],4);
    assert_eq!(first["timer"]["dueAtUnixMs"].as_u64().unwrap()-first["timer"]["scheduledAtUnixMs"].as_u64().unwrap(),2000);
    fs::write(&t.input,b"bravo\n")?;
    refused(&mut t.engine(&root,&["worker","--slots","1","--json"]),4,"OWNER_ACTIVE")?;
    refused(&mut t.engine(&root,&["worker","--slots","1","--takeover","3","--json"]),4,"STALE_EPOCH")?;
    let owner = t.worker(&root,Some(2),None)?;
    wait_for(&t,&root,"COMPLETED")?;
    t.drain(&root,owner,3)?;
    let output = t.output(&root)?;
    assert_eq!(output["snapshot"]["lastSequence"],8);
    assert_eq!(output["terminal"]["result"]["stable"],false);
    assert_eq!(output["outputs"][0]["value"]["sha256"],sha(b"alpha\n"));
    assert_eq!(output["terminal"]["result"]["current"]["sha256"],sha(b"bravo\n"));
    assert_eq!(t.verify(&root,first,&bytes)?["status"],"VERIFIED");
    let second = t.root("second")?;
    fs::write(&t.input,b"alpha\n")?;
    t.start(&second)?;
    let owner = t.worker(&second,None,None)?;
    wait_for(&t,&second,"WAITING")?;
    t.drain(&second,owner,2)?;
    let snapshot = t.read(&second)?;
    let other = &snapshot["runs"][0];
    assert_eq!(first["attempts"][0]["attemptId"],other["attempts"][0]["attemptId"]);
    assert_ne!(first["attempts"][0]["fenceDigest"],other["attempts"][0]["fenceDigest"]);
    assert_eq!(t.verify(&second,other,&bytes)?["reason"],"foreign-attempt");
    assert_eq!(t.read(&second)?,snapshot);
    fs::remove_file(&t.input)?;
    assert_eq!(t.start(&root)?["current"]["status"],"COMPLETED");
    assert_eq!(t.output(&root)?,output);
    let db = rusqlite::Connection::open(root.join("portable-rust/ledger"))?;
    assert_eq!(db.execute("UPDATE events SET transcript=x'00' WHERE seq=4",[])?,1);
    drop(db);
    refused(&mut t.engine(&root,&["output","--name","run",CONFIRM,"--json"]),6,"INTEGRITY")?;
    refused(&mut t.command(&root,Path::new(READER)),6,"INTEGRITY")?;
    Ok(())
}

fn wait_for(t:&Trial, root:&Path, status:&str) -> Result<()> {
    let start = Instant::now();
    loop {
        let doc = t.ok(root,&["inspect","--name","run","--json"])?;
        if doc["current"]["status"]==status {return Ok(())}
        ensure!(start.elapsed()<Duration::from_secs(10),"transition timeout at {}",doc["current"]["status"]);
        thread::sleep(Duration::from_millis(50));
    }
}
