//! Hosted regression tests with a real, independently built handler. They
//! exercise the resident before the two-engine qualification driver runs.
#![cfg(all(target_os = "linux", feature = "portable-test", debug_assertions))]

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{DirBuilderExt, PermissionsExt},
            net::UnixStream,
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const ENGINE: &str = env!("CARGO_BIN_EXE_wharfie-portable");
const READER: &str = env!("CARGO_BIN_EXE_portable-reader");
const VERIFIER: &str = env!("CARGO_BIN_EXE_portable-verifier");
const PROBE: &str = env!("CARGO_BIN_EXE_portable-probe");
const CONFIRM: &str = "--confirm-sensitive-output";
const EQUIVALENT: &[u8] = include_bytes!("../../../../conformance/v1/vectors/order-equivalent.raw");

#[path = "portable/cuts.rs"]
mod cuts;
#[path = "portable/identity.rs"]
mod identity;
#[path = "portable/storage.rs"]
mod storage;

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn mkdir(path: &Path) -> Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)?;
    Ok(())
}

fn session(root: &Path) -> Result<Option<String>> {
    let db = rusqlite::Connection::open_with_flags(
        root.join("portable-rust/ledger"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    Ok(
        db.query_row("SELECT session FROM authority WHERE slot=1", [], |r| {
            r.get(0)
        })?,
    )
}

struct Trial {
    stage: tempfile::TempDir,
    pin: String,
    input: String,
}

impl Trial {
    fn new() -> Result<Self> {
        Self::stage(ENGINE)
    }

    fn stage(program: &str) -> Result<Self> {
        Self::planned(program, |_| {})
    }

    // Change the steps before the descriptor is pinned.
    fn planned(program: &str, edit: impl FnOnce(&mut Vec<Value>)) -> Result<Self> {
        let stage = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let mut descriptor: Value =
            serde_json::from_slice(include_bytes!("../../../../conformance/v1/descriptor.json"))?;
        for (key, source) in [
            ("engine", program.into()),
            (
                "handler",
                env::var_os("PORTABLE_HANDLER").context("missing hosted handler")?,
            ),
        ] {
            let path = stage.path().join(key);
            let size = fs::copy(source, &path)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            descriptor["payloads"][key] = json!({"bytes":size,"sha256":sha(&fs::read(path)?)});
        }
        let steps = &mut descriptor["contract"]["workflows"]["check"]["steps"];
        edit(steps.as_array_mut().context("missing steps")?);
        let bytes = serde_json::to_vec(&descriptor)?;
        fs::write(stage.path().join("descriptor.json"), &bytes)?;
        let input = stage
            .path()
            .join("private-sentinel")
            .to_str()
            .unwrap()
            .to_owned();
        fs::write(&input, b"alpha\n")?;
        let witness = stage.path().join("witness");
        mkdir(&witness)?;
        for name in [
            "entries",
            "init",
            "wire",
            "synced",
            "helpers",
            "helper-ready",
            "header",
        ] {
            let file = File::create_new(witness.join(name))?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        Ok(Self {
            stage,
            pin: sha(&bytes),
            input,
        })
    }

    fn root(&self, name: &str) -> Result<PathBuf> {
        let path = self.stage.path().join(name);
        mkdir(&path)?;
        Ok(path)
    }

    fn command(&self, root: &Path, program: &Path) -> Command {
        let mut cmd = Command::new(program);
        cmd.env_clear()
            .env(
                "WHARFIE_PORTABLE_DESCRIPTOR",
                self.stage.path().join("descriptor.json"),
            )
            .env("WHARFIE_PORTABLE_DESCRIPTOR_SHA256", &self.pin)
            .env("WHARFIE_SETTING_WITNESS", self.stage.path().join("witness"))
            .env("WHARFIE_DATA_ROOT", root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd
    }

    fn engine(&self, root: &Path, args: &[&str]) -> Command {
        let mut cmd = self.command(root, &self.stage.path().join("engine"));
        cmd.arg("wharfie").args(args);
        cmd
    }

    fn ok(&self, root: &Path, args: &[&str]) -> Result<Value> {
        doc(&mut self.engine(root, args))
    }

    fn submit(&self, root: &Path, name: &str) -> Command {
        self.engine(
            root,
            &[
                "start",
                "check",
                "--name",
                name,
                "--json",
                "--",
                &self.input,
            ],
        )
    }

    fn start(&self, root: &Path) -> Result<Value> {
        doc(&mut self.submit(root, "run"))
    }

    fn read(&self, root: &Path) -> Result<Value> {
        doc(&mut self.command(root, Path::new(READER)))
    }

    fn output(&self, root: &Path) -> Result<Value> {
        self.ok(root, &["output", "--name", "run", CONFIRM, "--json"])
    }

    fn worker(
        &self,
        root: &Path,
        epoch: Option<i64>,
        control: Option<&UnixStream>,
    ) -> Result<Owner> {
        self.worker_at(root, epoch, control, epoch.unwrap_or(1) + 1)
    }

    fn worker_at(
        &self,
        root: &Path,
        epoch: Option<i64>,
        control: Option<&UnixStream>,
        expected: i64,
    ) -> Result<Owner> {
        let mut cmd = self.engine(root, &["worker", "--slots", "1"]);
        if let Some(epoch) = epoch {
            cmd.arg("--takeover").arg(epoch.to_string());
        }
        if let Some(channel) = control {
            cuts::inherit(&mut cmd, channel);
        }
        let mut owner = Owner(cmd.arg("--json").spawn()?);
        let mut line = String::new();
        BufReader::new(owner.0.stdout.as_mut().unwrap()).read_line(&mut line)?;
        if line.is_empty() {
            let mut error = String::new();
            owner
                .0
                .stderr
                .as_mut()
                .unwrap()
                .read_to_string(&mut error)?;
            anyhow::bail!("acquisition failed: {error}");
        }
        let receipt: Value = serde_json::from_str(&line)?;
        assert_eq!(
            receipt,
            json!({"schemaVersion":1,"kind":"wharfie.portable.worker","epoch":expected})
        );
        Ok(owner)
    }

    fn drain(&self, root: &Path, mut owner: Owner, epoch: i64) -> Result<()> {
        self.ok(root, &["drain", "--epoch", &epoch.to_string(), "--json"])?;
        ensure!(owner.0.wait()?.success(), "worker did not drain");
        let mut extra = Vec::new();
        owner.0.stdout.take().unwrap().read_to_end(&mut extra)?;
        owner.0.stderr.take().unwrap().read_to_end(&mut extra)?;
        ensure!(extra.is_empty(), "extra worker output");
        ensure!(session(root)?.is_none(), "retained an idle session");
        Ok(())
    }

    fn verify(
        &self,
        root: &Path,
        original: &Value,
        bytes: &[u8],
        result: Option<Value>,
    ) -> Result<()> {
        let mut process = self
            .command(root, Path::new(VERIFIER))
            .stdin(Stdio::piped())
            .spawn()?;
        let mut input = process.stdin.take().unwrap();
        let attempt = &original["attempts"][0];
        send(
            &mut input,
            &json!({"verificationVersion":1,"operation":"verify-only",
            "target":{"scope":original["scope"],"invocationId":attempt["invocationId"],"attemptId":attempt["attemptId"],"generation":1},
            "exit":{"leaderExitCode":0,"stdoutEnded":true,"reporterStopped":true,"groupExited":true},
            "transcriptBytes":bytes.len(),"transcriptSha256":sha(bytes)}),
        )?;
        input.write_all(bytes)?;
        drop(input);
        let output = process.wait_with_output()?;
        ensure!(
            output.status.success() && output.stderr.is_empty(),
            "verification failed"
        );
        let mut rest = output.stdout.as_slice();
        let reply = receive(&mut rest)?;
        let mut expected = json!({"verificationVersion":1,"transcriptSha256":sha(bytes),
            "verifierSha256":sha(&fs::read(VERIFIER)?)});
        if let Some(value) = result {
            expected["status"] = json!("VERIFIED");
            expected["terminal"] = json!({"type":"completed","result":value});
        } else {
            expected["status"] = json!("REJECTED");
            expected["reason"] = json!("foreign-attempt");
        }
        ensure!(
            rest.is_empty() && reply == expected,
            "wrong verifier answer"
        );
        Ok(())
    }
}

struct Owner(Child);
impl Drop for Owner {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn send(out: &mut impl Write, doc: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(doc)?;
    out.write_all(&(bytes.len() as u32).to_be_bytes())?;
    out.write_all(&bytes)?;
    Ok(())
}

fn receive(input: &mut impl Read) -> Result<Value> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header) as usize;
    ensure!((1..=65536).contains(&size), "bad header");
    let mut body = vec![0; size];
    input.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}

fn doc(command: &mut Command) -> Result<Value> {
    let output = command.output()?;
    ensure!(
        output.status.success() && output.stderr.is_empty(),
        "{}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn refused(command: &mut Command, code: i32, class: &str) -> Result<()> {
    let output = command.output()?;
    assert_eq!(output.status.code(), Some(code));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr, format!("{class}\n").as_bytes());
    Ok(())
}

fn probe(args: &[&str], body: &[u8]) -> Result<std::process::Output> {
    let mut child = Command::new(PROBE)
        .args(args)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(&(body.len() as u32).to_be_bytes())?;
    stdin.write_all(body)?;
    drop(stdin);
    Ok(child.wait_with_output()?)
}

#[test]
fn framed_peer_checks_boundaries_and_the_portable_identity_chain() -> Result<()> {
    for n in [127, 128, 129] {
        let raw = format!("{}0{}", "[".repeat(n), "]".repeat(n));
        let out = probe(&["decode"], raw.as_bytes())?;
        assert_eq!(out.status.code(), Some(if n <= 128 { 0 } else { 2 }));
        ensure!(out.stdout.is_empty() && out.stderr.is_empty());
    }
    for raw in [b"1e20\n", b"1e21\n"] {
        let out = probe(&["decode"], raw)?;
        ensure!(out.status.code() == Some(2) && out.stdout.is_empty() && out.stderr.is_empty());
    }
    let out = probe(
        &["identity"],
        include_bytes!("../../../../conformance/v1/descriptor.json"),
    )?;
    ensure!(out.status.success() && out.stderr.is_empty());
    let mut input = out.stdout.as_slice();
    let ids = receive(&mut input)?;
    ensure!(input.is_empty());
    let vectors: Value = serde_json::from_slice(include_bytes!(
        "../../../../conformance/v1/vectors/ids.json"
    ))?;
    assert_eq!(ids.as_array().unwrap().len(), 13);
    for (index, row) in vectors["vectors"].as_array().unwrap().iter().enumerate() {
        assert_eq!(ids[index], row["id"]);
    }
    Ok(())
}

#[test]
fn canonical_probe_reports_exact_bytes_for_equivalent_lexemes() -> Result<()> {
    let check = |raw: &[u8], expected: &[u8]| -> Result<()> {
        let out = probe(&["canonical"], raw)?;
        ensure!(out.status.success() && out.stderr.is_empty());
        ensure!(out.stdout[..4] == (expected.len() as u32).to_be_bytes());
        ensure!(&out.stdout[4..] == expected);
        Ok(())
    };
    let rows = include_str!("../../../../conformance/v1/vectors/canonical.raw");
    let order = rows.lines().nth(11).unwrap().as_bytes();
    let raw = include_bytes!("../../../../conformance/v1/vectors/order.raw");
    check(raw, order)?;
    check(EQUIVALENT, order)?;
    let equivalent = br#"{"2":false,"01":9007199254740991,"10":true,
        "4294967294":"a\u000a\"b","4294967295":null,"\ue000":1e-1,
        "\ud800\udc00":[0.0000001,1e-6]}"#;
    check(equivalent, order)?;
    check(b"[1.0,1e2,1.50]", b"[1,100,1.5]")?;
    let bad = probe(&["canonical"], b"[1.0,1e2,1.50][]")?;
    ensure!(bad.status.code() == Some(2) && bad.stdout.is_empty() && bad.stderr.is_empty());
    Ok(())
}

#[test]
#[ignore = "requires both staged executables"]
fn pinned_literal_probes_use_the_original_bytes_on_both_builds() -> Result<()> {
    let mut rejected = vec![b"\xef\xbb\xbf0\n".to_vec()];
    for file in fs::read_dir(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../conformance/v1/vectors/reject"
    ))? {
        rejected.push(fs::read(file?.path())?);
    }
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        let root = t.root("empty")?;
        let path = t.stage.path().join("descriptor.json");
        let mut original = fs::read(&path)?;
        let mut descriptor: Value = serde_json::from_slice(&original)?;
        let check = |bytes: &[u8], accepted: bool| -> Result<()> {
            fs::write(&path, bytes)?;
            let mut cmd = t.engine(&root, &["inspect", "--name", "run", "--json"]);
            cmd.env("WHARFIE_PORTABLE_DESCRIPTOR_SHA256", sha(bytes));
            if accepted {
                refused(&mut cmd, 3, "NOT_FOUND")
            } else {
                refused(&mut cmd, 2, "DESCRIPTOR")
            }
        };
        check(&original, true)?;
        original.extend_from_slice(b"[]");
        check(&original, false)?;
        let capture = &mut descriptor["contract"]["workflows"]["check"]["steps"][0];
        capture["input"] = json!({"kind":"literal","value":null});
        let template = descriptor.to_string();
        let (prefix, suffix) = template.split_once("null").unwrap();
        let inspect = |raw: &[u8], accepted: bool| {
            let bytes = [prefix.as_bytes(), raw, suffix.as_bytes()].concat();
            check(&bytes, accepted)
        };
        for raw in &rejected {
            inspect(raw, false)?;
        }
        inspect(b"1e-6\n", true)?;
        inspect(EQUIVALENT, true)?;
        inspect(b"[1.0,1e2,1.50]", true)?;
        for depth in [63, 64, 65] {
            let raw = format!("{}0{}", "[".repeat(depth), "]".repeat(depth));
            inspect(raw.as_bytes(), depth <= 64)?;
        }
        ensure!(fs::read_dir(root)?.next().is_none());
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn only_the_mapper_owns_the_opaque_suffix() -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let t = Trial::new()?;
    let root = t.root("mapper")?;
    let start = || t.engine(&root, &["start", "check", "--name", "run", "--json", "--"]);
    for suffix in [vec![], vec!["/a", "/b"], vec![""], vec!["--name"]] {
        refused(start().args(suffix), 2, "MAPPER")?;
    }
    refused(
        start().arg(std::ffi::OsStr::from_bytes(b"/\xc3(")),
        2,
        "MAPPER",
    )?;
    refused(start().arg(format!("/{}é", "x".repeat(4094))), 2, "MAPPER")?;
    refused(
        &mut t.engine(&root, &["start", "check", "--name", "run", "--json"]),
        2,
        "USAGE",
    )?;
    ensure!(fs::read_dir(&root)?.next().is_none());
    for n in [4095, 4096] {
        let dir = t.root(&format!("path-{n}"))?;
        let path = format!("/{}é", "x".repeat(n - 3));
        let receipt = doc(start().env("WHARFIE_DATA_ROOT", &dir).arg(&path))?;
        assert_eq!(receipt["current"]["status"], "READY");
        ensure!(t.read(&dir)?["runs"][0]["receipt"]["input"]["path"] == path);
    }
    Ok(())
}

fn require_consent(t: &Trial, root: &Path) -> Result<()> {
    let before = t.read(root)?;
    for flags in [
        vec![],
        vec![CONFIRM, CONFIRM],
        vec!["--confirm-sensitive-output=true"],
        vec!["--confirm-sensitive"],
        vec!["--", CONFIRM],
    ] {
        let mut cmd = t.engine(root, &["output", "--name", "run"]);
        refused(cmd.args(flags).arg("--json"), 2, "CONSENT")?;
        refused(cmd.env_clear(), 2, "CONSENT")?;
        ensure!(t.read(root)? == before);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn consent_pin_and_root_checks_precede_any_app_or_recovery() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("empty")?;
    require_consent(&t, &root)?;
    refused(
        &mut t.engine(&root, &["output", "--name", "run", CONFIRM, "--json"]),
        3,
        "NOT_FOUND",
    )?;
    refused(
        &mut t.engine(
            &root,
            &[
                "start", "check", "--name", "run", "--json", "--", "relative",
            ],
        ),
        2,
        "MAPPER",
    )?;
    refused(
        t.engine(&root, &["worker", "--slots", "1", "--json"])
            .env_remove("WHARFIE_SETTING_WITNESS"),
        2,
        "SETTINGS",
    )?;
    ensure!(fs::read_dir(&root)?.next().is_none(), "unexpected store");
    fs::write(root.join("foreign"), b"foreign")?;
    refused(
        &mut t.engine(
            &root,
            &[
                "start", "check", "--name", "run", "--json", "--", "relative",
            ],
        ),
        5,
        "WRONG_STORE",
    )?;
    ensure!(fs::read_dir(&root)?.count() == 1, "created foreign store");
    fs::write(t.stage.path().join("descriptor.json"), b"invalid")?;
    refused(
        &mut t.engine(&root, &["inspect", "--name", "run", "--json"]),
        6,
        "INTEGRITY",
    )?;
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn capture_takeover_replay_and_identical_id_fence_rejection() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("first")?;
    let receipt = t.start(&root)?;
    ensure!(session(&root)?.is_none(), "retained an admission session");
    assert_eq!(receipt["replayed"], false);
    assert_eq!(t.start(&root)?["replayed"], true);
    let before = t.read(&root)?;
    let run = &before["runs"][0];
    let key = |boundary: &str| cuts::key(run, "timer-replay-01", boundary, 2);
    let capture = key("capture-before-cleanup");
    let (mut socket, peer) = cuts::arm(None, &[capture.clone(), key("wait-committed")])?;
    let owner = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    let ack = receive(&mut socket)?;
    ensure!(ack["hit"] == capture, "missing capture");
    let length = ack["bytes"].as_u64().context("missing length")?;
    ensure!((1..=2097160).contains(&length), "invalid capture");
    let mut bytes = vec![0; length as usize];
    socket.read_exact(&mut bytes)?;
    ensure!(ack["sha256"] == sha(&bytes), "changed capture");
    let dir = root.join("portable-rust/attempts");
    let mut frames = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|x| x == "frames") {
            frames.push(fs::read(path)?);
        }
    }
    ensure!(frames.len() == 1 && frames[0] == bytes);
    send(&mut socket, &json!({"clockUnixMs":null,"release":capture}))?;
    let cleanup = receive(&mut socket)?;
    ensure!(cleanup["cleaned"] == capture, "missing cleanup");
    ensure!(fs::read_dir(dir)?.next().is_none());
    drop(owner);
    let waiting = t.read(&root)?;
    let secret = session(&root)?.context("missing active session")?;
    ensure!(waiting["authority"]["sessionDigest"] == sha(secret.as_bytes()));
    let first = &waiting["runs"][0];
    assert_eq!(first["head"], 4);
    assert_eq!(
        first["timer"]["dueAtUnixMs"].as_u64().unwrap()
            - first["timer"]["scheduledAtUnixMs"].as_u64().unwrap(),
        2000
    );
    fs::write(&t.input, b"bravo\n")?;
    refused(
        &mut t.engine(&root, &["worker", "--slots", "1", "--json"]),
        4,
        "OWNER_ACTIVE",
    )?;
    refused(
        &mut t.engine(
            &root,
            &["worker", "--slots", "1", "--takeover", "3", "--json"],
        ),
        4,
        "STALE_EPOCH",
    )?;
    let owner = t.worker(&root, Some(2), None)?;
    wait_for(&t, &root, "COMPLETED")?;
    t.drain(&root, owner, 3)?;
    require_consent(&t, &root)?;
    let output = t.output(&root)?;
    assert_eq!(output["snapshot"]["lastSequence"], 8);
    assert_eq!(output["terminal"]["result"]["stable"], false);
    assert_eq!(output["outputs"][0]["value"]["sha256"], sha(b"alpha\n"));
    assert_eq!(
        output["terminal"]["result"]["current"]["sha256"],
        sha(b"bravo\n")
    );
    let alpha = json!({"bytes":6,"path":t.input,"sha256":sha(b"alpha\n")});
    t.verify(&root, first, &bytes, Some(alpha))?;
    ensure!(t.output(&root)? == output, "verifier changed completion");
    let second = t.root("second")?;
    fs::write(&t.input, b"alpha\n")?;
    t.start(&second)?;
    let owner = t.worker(&second, None, None)?;
    wait_for(&t, &second, "COMPLETED")?;
    t.drain(&second, owner, 2)?;
    let snapshot = t.read(&second)?;
    let other = &snapshot["runs"][0];
    assert_eq!(
        first["attempts"][0]["attemptId"],
        other["attempts"][0]["attemptId"]
    );
    assert_ne!(
        first["attempts"][0]["fenceDigest"],
        other["attempts"][0]["fenceDigest"]
    );
    t.verify(&second, other, &bytes, None)?;
    ensure!(t.read(&second)? == snapshot, "verifier mutated the ledger");
    let third = t.root("lost")?;
    doc(&mut t.submit(&third, "lost-start"))?;
    let ready = t.read(&third)?;
    let cut = cuts::key(&ready["runs"][0], "lost-start-01", "started", 2);
    let (mut socket, peer) = cuts::arm(None, &[cut])?;
    let owner = t.worker(&third, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"]["boundary"] == "started");
    drop(owner);
    let owner = t.worker(&third, Some(2), None)?;
    t.drain(&third, owner, 3)?;
    let blocked = t.read(&third)?;
    assert_eq!(
        blocked["runs"][0]["cursor"]["current"]["status"],
        "UNCERTAIN"
    );
    t.verify(&third, &blocked["runs"][0], &bytes, None)?;
    ensure!(t.read(&third)? == blocked, "verifier changed uncertainty");
    cuts::after_entry(&t, &bytes)?;
    fs::remove_file(&t.input)?;
    assert_eq!(t.start(&root)?["current"]["status"], "COMPLETED");
    ensure!(t.output(&root)? == output, "changed after input deletion");
    let completed = t.read(&root)?;
    let run = &completed["runs"][0];
    let mut raw = bytes.as_slice();
    let start = receive(&mut raw)?;
    let terminal = receive(&mut raw)?;
    ensure!(raw.is_empty());
    for trial in [
        "missing-output",
        "changed-output",
        "missing-exit",
        "changed-exit",
        "missing-protocol",
        "changed-protocol",
        "missing-start",
        "changed-start",
        "changed-settlement",
        "orphan-attempt",
        "duplicate-receipt",
        "extra-work",
    ] {
        let copy = t.root(trial)?;
        let private = copy.join("portable-rust");
        mkdir(&private)?;
        mkdir(&private.join("attempts"))?;
        for file in ["binding", "ledger"] {
            fs::copy(root.join("portable-rust").join(file), private.join(file))?;
        }
        let facts = || {
            let mut cmd = t.command(&copy, Path::new(PROBE));
            identity::answer(cmd.args(["stored-facts", trial]).output()?)
        };
        let original = match trial {
            "missing-output" | "changed-output" => run["outputs"].clone(),
            "missing-start" | "changed-start" => json!([start]),
            "missing-exit" | "changed-exit" => json!([{"leaderExitCode":0,"stdoutEnded":true,
                "reporterStopped":true,"groupExited":true}]),
            "orphan-attempt" => run["attempts"].clone(),
            "duplicate-receipt" => json!([run["receipt"]]),
            "extra-work" => completed["work"].clone(),
            _ => json!([terminal]),
        };
        ensure!(t.read(&copy)? == completed && t.output(&copy)? == output);
        ensure!(facts()? == original, "wrong original facts: {trial}");
        let mut expected = original;
        match trial {
            "missing-output" | "missing-start" | "missing-protocol" | "missing-exit" => {
                expected.as_array_mut().unwrap().remove(0);
            }
            "changed-output" => expected[0]["value"] = Value::Null,
            "changed-start" => expected[0]["input"] = Value::Null,
            "changed-protocol" => expected[0]["sequence"] = json!(0),
            "changed-settlement" => expected[0]["result"] = Value::Null,
            "changed-exit" => expected[0]["leaderExitCode"] = json!(1),
            "orphan-attempt" => {
                let mut orphan = expected[0].clone();
                orphan["invocationId"] = json!("orphan");
                expected.as_array_mut().unwrap().push(orphan);
            }
            "duplicate-receipt" => expected = json!([run["receipt"], run["receipt"]]),
            "extra-work" => expected = before["work"].clone(),
            _ => unreachable!(),
        }
        let good = fs::read(root.join("portable-rust/ledger"))?;
        ensure!(fs::read(private.join("ledger"))? == good);
        let probe = t
            .command(&copy, Path::new(PROBE))
            .args(["mutate", trial])
            .output()?;
        ensure!(
            probe.status.success() && probe.stdout.is_empty() && probe.stderr.is_empty(),
            "mutation failed: {trial}"
        );
        let changed = fs::read(private.join("ledger"))?;
        ensure!(
            changed != good && facts()? == expected,
            "wrong mutation: {trial}"
        );
        refused(&mut t.command(&copy, Path::new(READER)), 6, "INTEGRITY")?;
        refused(
            &mut t.engine(&copy, &["output", "--name", "run", CONFIRM, "--json"]),
            6,
            "INTEGRITY",
        )?;
        ensure!(changed == fs::read(private.join("ledger"))?);
        ensure!(fs::read(root.join("portable-rust/ledger"))? == good);
    }
    ensure!(t.output(&root)? == output, "probe changed source");
    Ok(())
}

#[test]
#[ignore = "requires the uninstrumented release and hosted native witness"]
fn release_cli_and_restart_use_the_public_surface() -> Result<()> {
    let t = Trial::stage(&env::var("PORTABLE_RELEASE")?)?;
    let root = t.root("release")?;
    let mut child = t
        .command(&root, &t.stage.path().join("engine"))
        .args(["ctl", "", "--"])
        .stdin(Stdio::piped())
        .spawn()?;
    child.stdin.take().unwrap().write_all(b"ping\n")?;
    let output = child.wait_with_output()?;
    assert_eq!(output.status.code(), Some(7));
    assert_eq!(output.stdout, b"[\"ctl\",\"\",\"--\"]\nping\n");
    assert_eq!(output.stderr, b"cli\n");
    ensure!(fs::read_dir(&root)?.next().is_none());
    require_consent(&t, &root)?;
    let start = t.start(&root)?;
    let owner = t.worker(&root, None, None)?;
    wait_for(&t, &root, "WAITING")?;
    drop(owner);
    fs::write(&t.input, b"bravo\n")?;
    let owner = t.worker(&root, Some(2), None)?;
    wait_for(&t, &root, "COMPLETED")?;
    t.drain(&root, owner, 3)?;
    fs::remove_file(&t.input)?;
    require_consent(&t, &root)?;
    assert_eq!(t.start(&root)?["scope"], start["scope"]);
    assert_eq!(t.output(&root)?["terminal"]["result"]["stable"], false);
    assert_eq!(t.read(&root)?["runs"][0]["head"], 8);
    Ok(())
}

fn wait_for(t: &Trial, root: &Path, status: &str) -> Result<()> {
    wait_for_run(t, root, "run", status)
}

fn wait_for_run(t: &Trial, root: &Path, name: &str, status: &str) -> Result<()> {
    let start = Instant::now();
    loop {
        let doc = t.ok(root, &["inspect", "--name", name, "--json"])?;
        if doc["current"]["status"] == status {
            return Ok(());
        }
        ensure!(
            start.elapsed() < Duration::from_secs(10),
            "transition timeout at {}",
            doc["current"]["status"]
        );
        thread::sleep(Duration::from_millis(50));
    }
}
