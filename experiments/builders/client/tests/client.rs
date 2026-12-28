use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

struct Fixture {
    temp: tempfile::TempDir,
    app: PathBuf,
    state: PathBuf,
}

fn write(root: &Path, file: &str, text: &str) {
    fs::write(root.join(file), text).unwrap();
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("worktree");
        let state = temp.path().join(".wharfie-builder");
        fs::create_dir_all(app.join("src")).unwrap();
        fs::create_dir(&state).unwrap();
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        write(
            &app,
            "Cargo.toml",
            r#"
            [package]
            name="count-words"
            version="0.1.0"
            edition="2024"
            publish=false
            [workspace]
            [[bin]]
            name="count-words"
            path="src/main.rs"
            required-features=["resident"]
            [features]
            resident=["dep:wharfie-resident"]
            [dependencies]
            serde={version="1",features=["derive"]}
            wharfie-app={git="https://github.com/wharfie/wharfie.git",tag="v0.0.19"}
            wharfie-resident={git="https://github.com/wharfie/wharfie.git",tag="v0.0.19",optional=true}
        "#,
        );
        let lock=["wharfie-app","wharfie-resident"].map(|name|format!("[[package]]\nname=\"{name}\"\nversion=\"0.1.0\"\nsource=\"git+https://github.com/wharfie/wharfie.git?tag=v0.0.19#f1c396428850b2c00190f431dba2e8acb0d7d942\"\n")).join("");
        write(
            &app,
            "Cargo.lock",
            &format!(
                r#"version=4
[[package]]
name="count-words"
version="0.1.0"
dependencies=["serde","wharfie-app","wharfie-resident"]
[[package]]
name="serde"
version="1.0.230"
source="registry+https://github.com/rust-lang/crates.io-index"
checksum="8437a8b4601ee770ce0c773480d21c760ee62f8fd64acfa662c4ab70a984f7a9"
{lock}"#
            ),
        );
        write(&app, "src/main.rs", "fn main() {}");
        write(
            &app,
            "src/app.json",
            r#"{"kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"count-words"}}"#,
        );
        for (name, destination) in [
            ("serverless", "111111111111/us-east-1"),
            ("host-forge", "SHA256:forge"),
        ] {
            let profile = json!({"destination":destination,"image":"a".repeat(64),"target":"x86_64-unknown-linux-gnu","max_seconds":300,"max_bytes":16384,"micros_per_second":250});
            write(&state, &format!("{name}.json"), &profile.to_string());
        }
        Self { temp, app, state }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_wharfie-builder"));
        cmd.current_dir(&self.app)
            .env_clear()
            .env("HOME", self.temp.path())
            .env("PATH", "")
            .args(args);
        cmd
    }
    fn ok(&self, args: &[&str]) -> Value {
        let out = self.command(args).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
    fn refuse(&self, args: &[&str]) {
        let out = self.command(args).output().unwrap();
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty());
    }

    fn refuses_source(&self) {
        self.refuse(&["plan", "check", "--remote"]);
        self.refuse(&["check", "--remote", "--submission", "invalid"]);
        assert!(!self.state.join("job-invalid").exists());
    }
}

#[test]
fn requires_the_standalone_resident_recipe() {
    let f = Fixture::new();
    let cargo = fs::read_to_string(f.app.join("Cargo.toml")).unwrap();
    for (from, to) in [
        ("[workspace]", ""),
        ("[workspace]", "[workspace]\nmembers=['other']"),
        ("required-features=[\"resident\"]", "required-features=[]"),
        ("resident=[\"dep:wharfie-resident\"]", "resident=[]"),
        ("optional=true", "optional=false"),
        ("[dependencies]", "[dependencies]\nextra='1'"),
        ("version=\"1\"", "path='../local'"),
        ("version=\"0.1.0\"", "version.workspace=true"),
        ("v0.0.19", "v0.0.18"),
    ] {
        write(&f.app, "Cargo.toml", &cargo.replace(from, to));
        f.refuses_source();
    }
}

#[test]
fn rejects_unlocked_or_local_dependencies() {
    let f = Fixture::new();
    let lock = fs::read_to_string(f.app.join("Cargo.lock")).unwrap();
    for bad in [
        format!("{lock}\n[[package]]\nname='local'\nversion='0.1.0'\n"),
        lock.replace("f1c39642", "00000000"),
        lock.replace("\"serde\",", ""),
        lock.replace("name=\"count-words\"", "name=\"other\""),
        lock.replace("version=4", "version=0"),
    ] {
        write(&f.app, "Cargo.lock", &bad);
        f.refuses_source();
    }
}

#[test]
fn declared_app_target_must_match_linux_builder() {
    let f = Fixture::new();
    let app = fs::read_to_string(f.app.join("src/app.json")).unwrap();
    let set_target = |target: &str| {
        write(
            &f.app,
            "src/app.json",
            &app.replacen('{', &format!("{{\"target\":{target},"), 1),
        );
    };
    for bad in [
        r#"{"platform":"darwin","architecture":"arm64"}"#,
        r#"{"platform":"linux","architecture":"x64","libc":"musl"}"#,
        "null",
    ] {
        set_target(bad);
        f.refuses_source();
    }
    set_target(r#"{"platform":"linux","architecture":"x64","libc":"glibc"}"#);
    f.ok(&["plan", "check", "--remote"]);
}

#[test]
fn binds_selection_and_replays_without_interpreting_the_project() {
    let f = Fixture::new();
    write(&f.app, ".gitignore", "/src/private.rs\n");
    write(&f.app, "src/private.rs", "private");
    write(&f.app, "src/new.rs", "mod changed;");
    write(&f.app, ".env", "private");
    let plan = f.ok(&["plan", "check", "--remote", "--json"]);
    let files = plan["plan"]["manifest"]["files"].as_object().unwrap();
    assert_eq!(files.len(), 5);
    assert!(files.contains_key("src/new.rs"));
    let args = [
        "check",
        "--remote",
        "--submission",
        "edit-1",
        "--plan",
        plan["digest"].as_str().unwrap(),
    ];
    let result = f.ok(&args);
    assert_eq!(result["state"], "recorded");
    assert_eq!(result, f.ok(&args));
    let blobs = f.state.join("job-edit-1/blobs");
    assert_eq!(fs::read_dir(&blobs).unwrap().count(), 5);
    for (path, entry) in files {
        assert_eq!(
            fs::read(f.app.join(path)).unwrap(),
            fs::read(blobs.join(entry["sha256"].as_str().unwrap())).unwrap()
        );
    }
    fs::remove_file(f.app.join("src/new.rs")).unwrap();
    f.refuse(&args);
    f.refuse(&args[..4]);
    fs::remove_file(f.app.join("Cargo.lock")).unwrap();
    assert_eq!(result, f.ok(&["inspect", "--submission", "edit-1"]));
    assert_eq!(
        f.ok(&["cancel", "--submission", "edit-1"])["state"],
        "cancelled"
    );
}

#[test]
fn no_fallback_or_record_after_plan_drift() {
    let f = Fixture::new();
    let plan = f.ok(&["plan", "check", "--host", "forge"]);
    let args = [
        "check",
        "--host",
        "forge",
        "--submission",
        "test",
        "--plan",
        plan["digest"].as_str().unwrap(),
    ];
    fs::copy(
        f.state.join("serverless.json"),
        f.state.join("host-forge.json"),
    )
    .unwrap();
    f.refuse(&args);
    f.refuse(&["check", "--submission", "test"]);
    f.refuse(&[
        "check",
        "--submission",
        "test",
        "--remote",
        "--host",
        "forge",
    ]);
    symlink("main.rs", f.app.join("src/alias.rs")).unwrap();
    f.refuse(&args[..5]);
    assert!(!f.state.join("job-test").exists());
}
