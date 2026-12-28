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
            [[bin]]
            name="count-words"
            path="src/main.rs"
            required-features=["resident"]
            [features]
            resident=["dep:wharfie-resident"]
            [dependencies]
            wharfie-app={git="https://github.com/wharfie/wharfie.git",tag="v0.0.19"}
            wharfie-resident={git="https://github.com/wharfie/wharfie.git",tag="v0.0.19",optional=true}
        "#,
        );
        let lock=["wharfie-app","wharfie-resident"].map(|name|format!("[[package]]\nname=\"{name}\"\nversion=\"0.1.0\"\nsource=\"git+https://github.com/wharfie/wharfie.git?tag=v0.0.19#f1c396428850b2c00190f431dba2e8acb0d7d942\"\n")).join("");
        write(&app, "Cargo.lock", &format!("version=4\n{lock}"));
        write(&app, "src/main.rs", "fn main() {}");
        write(&app, "src/app.json", "{}");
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
