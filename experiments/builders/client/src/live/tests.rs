use super::*;
use crate::{digest, job_name};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
    process::Command,
};

mod registered;

const PROFILE: &[u8] = include_bytes!("../../tests/forge.json");

struct Trial {
    _home: tempfile::TempDir,
    app: PathBuf,
    state: PathBuf,
}

impl Trial {
    fn new(seeded: bool) -> Self {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let app = root.join("app");
        let state = root.join(".wharfie-builder/ssh-v1");
        fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(&state)
            .unwrap();
        fs::create_dir_all(app.join("src")).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../test/fixtures/apps/builder-count-words");
        for file in ["Cargo.toml", "Cargo.lock", "src/main.rs", "src/app.json"] {
            fs::copy(fixture.join(file), app.join(file)).unwrap();
        }
        fs::write(app.join("src/new.rs"), "fn f(){ bad(); }\n").unwrap();
        fs::write(app.join(".gitignore"), "ignored.rs\n").unwrap();
        for file in ["ignored.rs", "credentials.rs", ".private.rs"] {
            fs::write(app.join("src").join(file), "private bytes").unwrap();
        }
        let profile = root.join("portable.json");
        let mut settings = wire::decode(PROFILE).unwrap();
        if seeded {
            settings["seed"] = json!("c".repeat(64));
            settings["builds"] = json!(true);
        }
        fs::write(&profile, settings.to_string()).unwrap();
        let key = root.join("controller");
        fs::write(&key, "test placeholder").unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        store::import(&state, "forge", &profile, &key).unwrap();
        Self {
            _home: home,
            app,
            state,
        }
    }

    fn prepare(&self, id: &str) -> (Job, bool) {
        store::prepare(&self.state, &self.app, "forge", id, None).unwrap()
    }

    fn exchange(&self, job: &Job, op: &str, mode: &str, sent: &mut bool) -> Result<Value> {
        let mut peer = Command::new("python3");
        let script = if job.plan.project.is_some() {
            "tests/registered/peer.py"
        } else {
            "tests/peer.py"
        };
        peer.arg("-B")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join(script))
            .arg(&self.state)
            .arg(mode);
        let until = Instant::now() + Duration::from_secs(if mode == "hang" { 2 } else { 10 });
        transport::channel(
            &mut peer,
            &job.record.registration.config,
            (op != "probe").then_some(job),
            op,
            until,
            sent,
        )
    }
}

fn waiter(action: &'static str) -> Wait {
    Wait {
        action,
        json: false,
        uncertain: false,
        attempt: None,
    }
}

#[test]
fn portable_policy_is_strict_including_nested_keys_and_pin() {
    let config = wire::Config::parse(PROFILE, "forge").unwrap();
    assert!(wire::Config::parse(PROFILE, "other").is_err());
    for (pointer, bad) in [
        ("/schemaVersion", json!(2)),
        ("/host", json!("-Ffile")),
        ("/host", json!("256.1.1.1")),
        ("/user", json!("bad user")),
        ("/user", json!("root")),
        ("/port", json!(0)),
        ("/slots", json!(33)),
        ("/builds", json!(0)),
        ("/profile/max_seconds", json!(901)),
        ("/profile/max_bytes", json!(false)),
        (
            "/profile/destination",
            json!(format!("SHA256:{}", "0".repeat(64))),
        ),
        (
            "/public_key",
            json!(format!("{} comment", config.public_key)),
        ),
        (
            "/public_key",
            json!(config.public_key.replace("HR4f", "HR4e")),
        ),
    ] {
        let mut cfg = json!(config);
        *cfg.pointer_mut(pointer).unwrap() = bad;
        assert!(wire::Config::parse(&serde_json::to_vec(&cfg).unwrap(), "forge").is_err());
    }
    for extra in [
        json!({"seed":null}),
        json!({"seed":"A".repeat(64)}),
        json!({"identity":"/x"}),
    ] {
        let mut cfg = json!(config);
        cfg.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(wire::Config::parse(&serde_json::to_vec(&cfg).unwrap(), "forge").is_err());
    }
    assert!(wire::decode(br#"{"check":{"seed":null,"se\u0065d":null}}"#).is_err());
}

fn registered_profile(manifest: &[u8], lock: &[u8]) -> Value {
    let mut cfg = wire::decode(PROFILE).unwrap();
    cfg["schemaVersion"] = json!(2);
    cfg["project"] = json!({
        "package":"marginal-intelligence", "bin":"mi",
        "manifest":digest(manifest), "lock":digest(lock)
    });
    cfg
}

#[test]
fn registration_requires_the_exact_project_and_protocol_pair() {
    let good = registered_profile(b"manifest", b"lock");
    let parse = |cfg: &Value| wire::Config::parse(cfg.to_string().as_bytes(), "forge");
    assert_eq!(json!(parse(&good).unwrap()), good);
    for (field, wrong) in [
        ("/schemaVersion", json!(1)),
        ("/schemaVersion", json!(3)),
        ("/builds", json!(true)),
        ("/project", Value::Null),
        ("/project/package", json!("count-words")),
        ("/project/bin", json!("other")),
        ("/project/manifest", json!("A".repeat(64))),
        ("/project/lock", json!("0".repeat(63))),
        ("/project/lock", Value::Null),
    ] {
        let mut bad = good.clone();
        *bad.pointer_mut(field).unwrap() = wrong;
        assert!(parse(&bad).is_err(), "{field}");
    }
    let mut bad = good.clone();
    bad["project"]["path"] = json!("dispatcher");
    assert!(parse(&bad).is_err());
    bad["project"].as_object_mut().unwrap().remove("path");
    bad["project"].as_object_mut().unwrap().remove("lock");
    assert!(parse(&bad).is_err());
    let mut nested = good.clone();
    nested["profile"]["project"] = nested.as_object_mut().unwrap().remove("project").unwrap();
    assert!(parse(&nested).is_err());
    let mut v1 = wire::decode(PROFILE).unwrap();
    v1["project"] = Value::Null;
    assert!(parse(&v1).is_err());
    let array = &good["project"];
    let mut positional = good.clone();
    positional["project"] = json!([
        array["package"],
        array["bin"],
        array["manifest"],
        array["lock"]
    ]);
    assert!(parse(&positional).is_err());
    let duplicate = good
        .to_string()
        .replace(r#""bin":"mi""#, r#""bin":"mi","b\u0069n":"mi""#);
    assert!(wire::Config::parse(duplicate.as_bytes(), "forge").is_err());
}

#[test]
fn ssh_uses_only_the_registered_pin_on_both_commands() {
    let t = Trial::new(false);
    let mut reg = store::registration(&t.state, "forge").unwrap();
    for (probe, port, alias, command) in [
        (
            true,
            22,
            "forge.invalid",
            "wharfie-builder-host capabilities --json",
        ),
        (
            false,
            2222,
            "[forge.invalid]:2222",
            "wharfie-builder-host exchange",
        ),
    ] {
        reg.config.port = port;
        let (ssh, known) = transport::pinned(&t.state, &reg, probe).unwrap();
        assert_eq!(ssh.get_program(), "/usr/bin/ssh");
        let args: Vec<_> = ssh.get_args().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(&args[..4], &["-F", "/dev/null", "-T", "-i"]);
        assert_eq!(args[4], reg.identity.to_str().unwrap());
        let port = port.to_string();
        assert!(args.ends_with(&[
            "-p",
            port.as_str(),
            "-l",
            "builder",
            "forge.invalid",
            command
        ]));
        for option in [
            "StrictHostKeyChecking=yes",
            "GlobalKnownHostsFile=/dev/null",
            "HostKeyAlgorithms=ssh-ed25519",
            "IdentityAgent=none",
            "ClearAllForwardings=yes",
            "ControlPath=none",
            "BatchMode=yes",
            "IdentitiesOnly=yes",
            "ForwardAgent=no",
        ] {
            assert!(args.contains(&option));
        }
        let pin = format!("UserKnownHostsFile={}", known.path().display());
        assert!(args.contains(&pin.as_str()));
        assert_eq!(
            fs::read_to_string(known.path()).unwrap(),
            format!("{alias} {}\n", reg.config.public_key)
        );
    }
}

#[test]
fn cross_language_packets_poll_and_require_the_real_winner() {
    for broken in [false, true] {
        let t = Trial::new(broken);
        let preview = store::preview(&t.state, &t.app, "forge").unwrap();
        let (job, new) = store::prepare(
            &t.state,
            &t.app,
            "forge",
            "Edit",
            preview["digest"].as_str(),
        )
        .unwrap();
        assert!(new);
        assert_eq!(preview["requestDigest"], job.record.digest);
        assert_ne!(preview["digest"], preview["requestDigest"]);
        assert_eq!(preview["sourceDigest"], wire::source(&job.plan).unwrap());
        // Protocol 1 requests predate native registrations and retain the
        // recorder's exact order and omission of absent fields.
        let bytes = fs::read(job.path.join("request")).unwrap();
        let old: crate::Plan = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(serde_json::to_vec(&old).unwrap(), bytes);
        assert!(preview["host"].get("project").is_none());
        let busy = json!({
            "submission":"Edit", "digest":job.record.digest, "placement":"host-forge",
            "attempt":"a".repeat(32), "deadline":0, "state":"busy", "releases":1, "outcome":null
        });
        assert!(wire::validate(&job, "submit", &busy, false).is_err());
        assert!(
            preview["localExclusions"]
                .to_string()
                .contains("credentials.rs")
        );
        let packet = String::from_utf8(wire::packet(&job).unwrap()).unwrap();
        assert!(!packet.contains("credentials.rs") && !packet.contains("ignored.rs"));
        assert!(!packet.contains(&digest(b"private bytes")));
        assert!(!packet.contains("controller"));
        // The peer checks bytes against dispatch.pack and hashes against
        // dispatch.identity. No worktree bytes are consulted during upload.
        let mut sent = false;
        t.exchange(&job, "probe", "probe", &mut sent).unwrap();
        assert!(!sent);
        let mut calls = Vec::new();
        let row = waiter("check")
            .drive(&job, new, |job, op, _, sent| {
                calls.push(op.to_owned());
                let mode = match op {
                    "submit" => "admit",
                    "inspect" => {
                        assert!(Job::load(&t.state, "Edit")?.attempt()?.is_some());
                        if broken { "broken" } else { "success" }
                    }
                    _ => panic!("unexpected operation"),
                };
                t.exchange(job, op, mode, sent)
            })
            .unwrap();
        assert_eq!(calls, ["submit", "inspect"]);
        assert_eq!(check_exit(&row), if broken { 2 } else { 0 });
        assert_eq!(row["check"]["reused_dependency"], broken);
        if broken {
            assert_eq!(row["diagnostics"][0]["path"], "src/new.rs");
            assert_eq!(row["diagnostics"][0]["code"], "E0599");
        }
        assert!(!job.path.join("blobs").exists());
        assert_eq!(store::outstanding(&t.state).unwrap()["jobs"], json!([]));
        assert!(!t.prepare("Edit").1);
        let late = waiter("cancel")
            .drive(&job, false, |job, op, _, sent| {
                assert!(job.fenced()?);
                t.exchange(job, op, "late", sent)
            })
            .unwrap();
        assert_eq!(late, row);
        assert!(wire::validate(&job, "inspect", &row, true).is_err());
        let mut historical = row.clone();
        historical.as_object_mut().unwrap().remove("check");
        wire::validate(&job, "inspect", &historical, false).unwrap();
        assert_eq!(check_exit(&historical), 1);
        for (path, wrong) in [
            ("/releases", json!(true)),
            ("/releases", json!(0)),
            ("/state", json!("claimed")),
            ("/placement", json!("host-other")),
            ("/attempt", json!("0".repeat(32))),
            ("/deadline", json!(0)),
            ("/check/exit_code", json!(false)),
            ("/check/digest", json!(preview["digest"])),
            ("/check/source", json!(preview["requestDigest"])),
            ("/check/fresh", json!(true)),
            ("/check/reused_dependency", json!(!broken)),
            ("/check/seed", json!("f".repeat(64))),
        ] {
            let mut stale = row.clone();
            *stale.pointer_mut(path).unwrap() = wrong;
            assert!(
                wire::validate(&job, "inspect", &stale, false).is_err(),
                "{path}"
            );
        }
        if broken {
            for (field, wrong) in [
                ("path", json!("src/ignored.rs")),
                ("line", json!(0)),
                ("message", json!("x".repeat(481))),
                ("attempt", json!("f".repeat(32))),
                ("sourceDigest", json!(job.record.digest)),
            ] {
                let mut stale = row.clone();
                stale["diagnostics"][0][field] = wrong;
                assert!(wire::validate(&job, "inspect", &stale, false).is_err());
            }
        }
    }
}

#[test]
fn lost_reply_is_inspect_only_even_across_restart_and_cancel_fences_locally_first() {
    let t = Trial::new(false);
    let (job, new) = t.prepare("lost");
    let mut wait = waiter("check");
    assert!(
        wait.drive(&job, new, |job, op, _, sent| {
            t.exchange(job, op, "drop", sent)
        })
        .is_err()
    );
    assert!(wait.uncertain && job.attempt().unwrap().is_none());
    let (retry, new) = t.prepare("lost");
    assert!(!new);
    let row = waiter("check")
        .drive(&retry, new, |job, op, _, sent| {
            assert_eq!(op, "inspect");
            t.exchange(job, op, "success", sent)
        })
        .unwrap();
    assert_eq!(check_exit(&row), 0);
    assert_eq!(retry.attempt().unwrap().as_deref(), row["attempt"].as_str());
    let mut stale = row.clone();
    stale["attempt"] = json!("0".repeat(32));
    assert!(job.remember(&stale).is_err());
    let (late, _) = t.prepare("late");
    fs::remove_dir_all(&t.app).unwrap();
    let unknown = t.exchange(&late, "inspect", "absent", &mut false).unwrap();
    assert_eq!(check_exit(&unknown), 3);
    assert!(
        waiter("cancel")
            .drive(&late, false, |job, op, _, sent| {
                assert!(job.fenced()?);
                t.exchange(job, op, "status", sent)
            })
            .is_err()
    );
    let late = Job::load(&t.state, "late").unwrap();
    assert!(late.fenced().unwrap());
    assert_eq!(
        store::outstanding(&t.state).unwrap()["jobs"][0]["cancelRequested"],
        true
    );
    let mut sent = false;
    assert!(t.exchange(&late, "submit", "admit", &mut sent).is_err());
    assert!(!sent);
    let stopped = waiter("cancel")
        .drive(&late, false, |job, op, _, sent| {
            t.exchange(job, op, "cancel", sent)
        })
        .unwrap();
    assert_eq!(stopped["state"], "cancelled");
    assert_eq!(stopped["releases"], 1);
    assert_eq!(stopped["deadline"], 0);
}

#[test]
fn fail_closed_before_upload_and_on_truncation_timeout_trailing_bytes_and_bad_exit() {
    let t = Trial::new(false);
    let (job, _) = t.prepare("limits");
    for mode in ["policy", "oversized-greeting", "duplicate-greeting"] {
        let mut sent = false;
        assert!(t.exchange(&job, "submit", mode, &mut sent).is_err());
        assert!(!sent, "{mode}");
    }
    let blob = job.path.join("blobs").join(digest(b"fn f(){ bad(); }\n"));
    fs::write(blob, b"corrupt").unwrap();
    let mut sent = false;
    assert!(t.exchange(&job, "submit", "admit", &mut sent).is_err());
    assert!(!sent);
    let cap = t.exchange(&job, "probe", "probe", &mut false).unwrap();
    let cfg = &job.record.registration.config;
    for (field, wrong) in [
        ("protocol", json!(2)),
        ("isolation", json!("other")),
        ("rust", json!("1.99")),
        ("recipes", json!([])),
        ("slots", json!(2.0)),
        ("seed", json!("c".repeat(64))),
        ("extra", json!(true)),
    ] {
        let mut changed = cap.clone();
        changed[field] = wrong;
        assert!(cfg.verify(&changed, true).is_err());
    }
    let mut draining = cap;
    draining["state"] = json!("draining");
    assert!(cfg.verify(&draining, false).is_err());
    cfg.verify(&draining, true).unwrap();
    for mode in [
        "truncated",
        "oversized",
        "duplicate",
        "trailing",
        "status",
        "hang",
    ] {
        let mut sent = false;
        assert!(
            t.exchange(&job, "inspect", mode, &mut sent).is_err(),
            "{mode}"
        );
        assert!(sent, "{mode} did not reach the reply");
    }
}

#[test]
fn concurrent_publishers_and_policy_changes_cannot_relaunch_or_redirect() {
    let t = Trial::new(false);
    let preview = store::preview(&t.state, &t.app, "forge").unwrap();
    let ((job, a), (_, b)) = thread::scope(|s| {
        let first = s.spawn(|| t.prepare("Case"));
        let second = t.prepare("Case");
        (first.join().unwrap(), second)
    });
    assert_ne!(a, b);
    assert_eq!(job.path, t.state.join(job_name("Case")));
    assert!(t.prepare("case").1);
    let path = t.state.join("host-forge.json");
    let original = fs::read_to_string(&path).unwrap();
    fs::write(&path, original.replace("forge.invalid", "other.invalid")).unwrap();
    assert!(store::prepare(&t.state, &t.app, "forge", "Case", None).is_err());
    assert!(store::prepare(&t.state, &t.app, "forge", "new", preview["digest"].as_str()).is_err());
    let recovered = Job::load(&t.state, "Case").unwrap();
    assert_eq!(recovered.record.registration.config.host, "forge.invalid");
    fs::write(path, original).unwrap();
    fs::remove_file(t.app.join("src/new.rs")).unwrap();
    assert!(store::prepare(&t.state, &t.app, "forge", "Case", None).is_err());
    assert!(store::prepare(&t.state, &t.app, "forge", "new", preview["digest"].as_str()).is_err());
    assert!(!t.state.join("job-new").exists());
}

#[test]
fn expired_approval_and_stopping_are_not_permission_to_launch_or_claim_a_release() {
    let t = Trial::new(false);
    let (mut job, _) = t.prepare("pending");
    job.plan.expires = 1;
    assert!(job.authorize().is_err());
    let mut row = json!({
        "submission":"pending", "digest":job.record.digest, "attempt":"a".repeat(32),
        "placement":"host-forge", "deadline":1, "state":"stopping", "outcome":null,
        "releases":0, "diagnostics":[]
    });
    wire::validate(&job, "cancel", &row, false).unwrap();
    job.remember(&row).unwrap();
    assert_eq!(check_exit(&row), 3);
    assert_eq!(
        store::outstanding(&t.state).unwrap()["jobs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(job.path.join("blobs").exists());
    row["releases"] = json!(1);
    assert!(wire::validate(&job, "cancel", &row, false).is_err());
    row["state"] = json!("complete");
    row["outcome"] = json!("success");
    row["check"] = json!({
        "kind":"wharfie.builder.check.v1", "source":wire::source(&job.plan).unwrap(),
        "recipe":wire::COUNT_WORDS.check, "target":job.plan.profile.target, "image":job.plan.profile.image,
        "submission":"pending", "attempt":row["attempt"], "digest":job.record.digest,
        "seed":null, "exit_code":0, "fresh":false, "reused_dependency":false
    });
    assert!(wire::validate(&job, "inspect", &row, false).is_err());
}
