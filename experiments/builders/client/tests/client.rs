use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

mod registered;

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
            (
                "host-forge",
                "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            ),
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
        assert!(!out.stderr.is_empty() && out.stderr.len() <= 2048);
    }

    fn refuses_source(&self) {
        self.refuse(&["plan", "check", "--remote"]);
        self.refuse(&["check", "--remote", "--submission", "invalid"]);
        assert!(!self.state.join("job-invalid").exists());
    }
}

#[test]
fn dispatch_binds_the_recipe_and_keeps_excluded_names_local() {
    let f = Fixture::new();
    write(&f.app, ".env", "local-only");
    f.refuse(&["plan", "build", "--host", "forge"]);
    let build = f.ok(&["plan", "build", "--host", "forge", "--for-dispatch"]);
    assert!(build["localExclusions"].to_string().contains(".env"));
    assert!(!build["plan"].to_string().contains(".env"));
    let id = build["digest"].as_str().unwrap();
    f.refuse(&[
        "check",
        "--for-dispatch",
        "--host",
        "forge",
        "--plan",
        id,
        "--submission",
        "link",
    ]);
    let receipt = f.ok(&[
        "build",
        "--for-dispatch",
        "--host",
        "forge",
        "--plan",
        id,
        "--submission",
        "link",
    ]);
    assert_eq!(receipt["digest"], id);
    f.refuse(&["cancel", "--submission", "link"]);
    write(&f.app, ".env.new", "also-private");
    f.refuse(&[
        "build",
        "--for-dispatch",
        "--host",
        "forge",
        "--plan",
        id,
        "--submission",
        "next",
    ]);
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
fn mode_and_app_edits_invalidate_approval_before_any_job_exists() {
    let f = Fixture::new();
    let main = f.app.join("src/main.rs");
    fs::set_permissions(&main, fs::Permissions::from_mode(0o644)).unwrap();
    let preview = f.ok(&["plan", "check", "--remote"]);
    let args = [
        "check",
        "--remote",
        "--submission",
        "drift",
        "--plan",
        preview["digest"].as_str().unwrap(),
    ];
    fs::set_permissions(&main, fs::Permissions::from_mode(0o755)).unwrap();
    f.refuse(&args);
    fs::set_permissions(&main, fs::Permissions::from_mode(0o644)).unwrap();
    write(&f.app, "src/app.json", "{}");
    f.refuse(&args);
    assert!(!f.state.join("job-drift").exists());
}

#[test]
fn local_ignores_and_build_outputs_never_enter_the_blob_store() {
    let f = Fixture::new();
    for dir in [".git/info", "src/nested", "src/TARGET", "target"] {
        fs::create_dir_all(f.app.join(dir)).unwrap();
    }
    write(&f.app, ".git/info/exclude", "src/scratch.rs\nsrc/keep.rs\n");
    write(
        &f.app,
        ".gitignore",
        "\u{feff}/src/private.rs\n/src/TARGET/\n!src/keep.rs\n",
    );
    write(&f.app, "src/nested/.gitignore", "/secret.rs\n");
    write(&f.app, "src/keep.rs", "mod new;");
    for path in [
        "src/scratch.rs",
        "src/private.rs",
        "src/nested/secret.rs",
        "src/TARGET/artifact.rs",
        "target/output.rs",
        "src/.env",
        "src/credentials.rs",
        "src/id_ed25519.rs",
    ] {
        write(&f.app, path, "excluded bytes");
    }
    let plan = f.ok(&["plan", "check", "--remote"]);
    let files = plan["plan"]["manifest"]["files"].as_object().unwrap();
    assert_eq!(files.len(), 5);
    assert!(files.contains_key("src/keep.rs"));
    f.ok(&["check", "--remote", "--submission", "selection"]);
    let excluded = format!("{:x}", Sha256::digest(b"excluded bytes"));
    assert!(!f.state.join("job-selection/blobs").join(excluded).exists());
}

#[test]
fn linked_worktree_applies_operator_excludes_and_parent_rules() {
    let mut f = Fixture::new();
    let home = f.temp.path();
    let repo = home.join("linked");
    let common = home.join("main/.git");
    fs::create_dir(&repo).unwrap();
    fs::create_dir_all(common.join("info")).unwrap();
    fs::create_dir_all(home.join(".config/git")).unwrap();
    write(home, ".config/git/ignore", "personal.rs\n");
    write(&common, "info/exclude", "local.rs\n");
    write(&repo, ".git", "gitdir: /never-follow-this\n");
    write(&repo, ".gitignore", "/app/src/parent.rs\nkeep.rs\n");
    fs::rename(&f.app, repo.join("app")).unwrap();
    f.app = repo.join("app");
    write(&f.app, ".gitignore", "!keep.rs\n");
    for name in ["personal", "local", "parent", "keep"] {
        write(&f.app, &format!("src/{name}.rs"), "");
    }
    fs::create_dir(f.app.join("src/target")).unwrap();
    write(&f.app, "src/target/mod.rs", "pub fn target() {}");
    let args = ["plan", "check", "--remote"];
    f.refuse(&args);
    let out = f
        .command(&args)
        .env("WHARFIE_BUILDER_GIT_COMMON_DIR", common)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let plan: Value = serde_json::from_slice(&out.stdout).unwrap();
    let files = plan["plan"]["manifest"]["files"].as_object().unwrap();
    assert_eq!(files.len(), 6);
    assert!(files.contains_key("src/keep.rs") && files.contains_key("src/target/mod.rs"));
}

#[test]
fn refuses_directory_links_special_files_and_unsupported_modes() {
    let f = Fixture::new();
    let alias = f.app.join("src/alias");
    symlink(&f.state, &alias).unwrap();
    f.refuses_source();
    fs::remove_file(&alias).unwrap();
    let socket = std::os::unix::net::UnixListener::bind(f.app.join("src/pipe")).unwrap();
    f.refuses_source();
    drop(socket);
    fs::remove_file(f.app.join("src/pipe")).unwrap();

    let main = f.app.join("src/main.rs");
    let chmod = |mode| fs::set_permissions(&main, fs::Permissions::from_mode(mode));
    let mode = || fs::metadata(&main).unwrap().permissions().mode() & 0o7777;
    let accepts_ordinary_file = || {
        assert_eq!(mode(), 0o755);
        let plan = f.ok(&["plan", "check", "--remote"]);
        assert_eq!(
            plan["plan"]["manifest"]["files"]["src/main.rs"]["mode"],
            0o755
        );
    };
    chmod(0o755).unwrap();
    accepts_ordinary_file();

    // chmod can fail or succeed without keeping a special bit. Only a mode
    // read back from the file proves that the client had something to refuse.
    let mut retained = 0;
    let mut attempts = Vec::new();
    for requested in [0o1755, 0o2755, 0o4755] {
        let result = chmod(requested);
        let observed = mode();
        attempts.push(format!("{requested:o} -> {observed:o} ({result:?})"));
        if observed == requested {
            retained += 1;
            f.refuses_source();
            chmod(0o755).unwrap();
        }
        // Either the bit was dropped or it was just cleared. Nothing else
        // about the file may explain a refusal.
        accepts_ordinary_file();
    }
    assert!(
        retained > 0,
        "filesystem keeps no special mode bits, so their refusal is untested; \
         set TMPDIR to one that does: {attempts:?}"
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
    let profile = fs::read_to_string(f.state.join("host-forge.json")).unwrap();
    write(
        &f.state,
        "host-forge.json",
        &profile.replace("SHA256:A", "SHA256:B"),
    );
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

#[test]
fn reject_profiles_the_worker_cannot_use_before_recording() {
    let f = Fixture::new();
    let file = "host-forge.json";
    let profile = fs::read_to_string(f.state.join(file)).unwrap();
    for invalid in [
        profile.replace(&"a".repeat(64), &"A".repeat(64)),
        profile.replace(&"A".repeat(43), &"B".repeat(64)),
        profile.replace("\"max_seconds\":300", "\"max_seconds\":901"),
    ] {
        write(&f.state, file, &invalid);
        f.refuse(&["plan", "check", "--host", "forge", "--for-dispatch"]);
        f.refuse(&["check", "--host", "forge", "--submission", "invalid"]);
    }
    assert!(!f.state.join("job-invalid").exists());
}

#[test]
fn placement_requires_the_right_destination_kind_even_without_a_preview() {
    let f = Fixture::new();
    let host = fs::read_to_string(f.state.join("host-forge.json")).unwrap();
    let remote = fs::read_to_string(f.state.join("serverless.json")).unwrap();
    write(&f.state, "host-forge.json", &remote);
    write(&f.state, "serverless.json", &host);
    f.refuse(&["check", "--host", "forge", "--submission", "test"]);
    f.refuse(&["check", "--remote", "--submission", "test"]);
    for bad in [
        "",
        "account/us-east-1",
        "111111111111/",
        "111111111111/us-east-1/extra",
    ] {
        write(
            &f.state,
            "serverless.json",
            &remote.replace("111111111111/us-east-1", bad),
        );
        f.refuse(&["check", "--remote", "--submission", "test"]);
    }
    assert!(!f.state.join("job-test").exists());
}

#[test]
fn approval_and_retry_bind_the_entire_preview_including_expiry() {
    let f = Fixture::new();
    let plan = f.ok(&["plan", "check", "--remote"]);
    let id = plan["digest"].as_str().unwrap();
    let path = f.state.join(format!("plan-{id}"));
    let saved = fs::read_to_string(&path).unwrap();
    let args = [
        "check",
        "--remote",
        "--submission",
        "approval",
        "--plan",
        id,
    ];
    fs::write(&path, saved.replace("us-east-1", "us-west-2")).unwrap();
    f.refuse(&args);
    fs::write(&path, &saved).unwrap();

    let expires = plan["plan"]["expires"].as_u64().unwrap();
    let with_expiration = |ts: u64| {
        let bytes = saved.replace(
            &format!("\"expires\":{expires}"),
            &format!("\"expires\":{ts}"),
        );
        let new_id = format!("{:x}", Sha256::digest(bytes.as_bytes()));
        write(&f.state, &format!("plan-{new_id}"), &bytes);
        new_id
    };
    let mut other = args;
    let expired = with_expiration(1);
    other[5] = &expired;
    f.refuse(&other);
    assert!(!f.state.join("job-approval").exists());
    assert_eq!(f.ok(&args)["digest"], id);
    fs::create_dir(f.app.join("target")).unwrap();
    assert_eq!(f.ok(&args)["digest"], id);
    // Model a job admitted before expiry. Expired previews only permit
    // reading an identical existing request, never creating another job.
    let recorded = f.state.join("job-approval/request");
    fs::copy(f.state.join(format!("plan-{expired}")), &recorded).unwrap();
    assert_eq!(f.ok(&other)["digest"], expired);
    fs::write(recorded, &saved).unwrap();
    let fresh = with_expiration(expires + 1);
    other[5] = &fresh;
    f.refuse(&other);
    assert_eq!(f.ok(&args[..4])["digest"], id);
    let hash = plan["plan"]["manifest"]["files"]["src/main.rs"]["sha256"]
        .as_str()
        .unwrap();
    write(&f.state, &format!("job-approval/blobs/{hash}"), "changed");
    f.refuse(&args);
}

#[test]
fn private_state_cannot_redirect_to_project_files() {
    let f = Fixture::new();
    let args = ["check", "--remote", "--submission", "test"];
    let profile = f.state.join("serverless.json");
    let external = f.app.join("config");
    fs::rename(&profile, &external).unwrap();
    symlink(&external, &profile).unwrap();
    f.refuse(&args);
    assert!(!f.state.join("job-test").exists());
    fs::remove_file(&profile).unwrap();
    fs::rename(&external, &profile).unwrap();
    f.ok(&args);
    let job = f.state.join("job-test");
    let redirected = f.app.join("job");
    fs::rename(&job, &redirected).unwrap();
    symlink(&redirected, &job).unwrap();
    f.refuse(&["inspect", "--submission", "test"]);
    f.refuse(&["cancel", "--submission", "test"]);
    assert!(!redirected.join("cancelled").exists());
}

#[test]
fn concurrent_worktrees_and_case_distinct_keys_are_independent() {
    let f = Fixture::new();
    let second = Fixture::new();
    write(&second.app, "src/main.rs", "fn main() { panic!() }");
    let first_args = ["check", "--remote", "--submission", "build"];
    let second_args = ["check", "--remote", "--submission", "BUILD"];
    let mut a = f
        .command(&first_args)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let b = f
        .command(&second_args)
        .current_dir(&second.app)
        .output()
        .unwrap();
    assert!(a.wait().unwrap().success() && b.status.success());
    let first = f.ok(&["inspect", "--submission", "build"]);
    let other = f.ok(&["cancel", "--submission", "BUILD"]);
    assert_ne!(first["digest"], other["digest"]);
    assert_eq!(other["state"], "cancelled");
    assert_eq!(f.ok(&first_args), first);
    assert_eq!(first["state"], "recorded");
}

#[test]
fn identical_concurrent_requests_publish_one_complete_recording() {
    let f = Fixture::new();
    let args = ["check", "--remote", "--submission", "same"];
    let a = f
        .command(&args)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let b = f.ok(&args);
    let result = a.wait_with_output().unwrap();
    assert!(result.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&result.stdout).unwrap(), b);
    assert_eq!(f.ok(&["inspect", "--submission", "same"]), b);
    let names: Vec<_> = fs::read_dir(&f.state)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 3); // two profiles and the winning request
    assert_eq!(
        fs::read_dir(f.state.join("job-same/blobs"))
            .unwrap()
            .count(),
        4
    );
}

#[test]
fn dispatch_refuses_unsupported_source_paths_before_publishing() {
    let f = Fixture::new();
    let entries = || {
        let mut names: Vec<_> = fs::read_dir(&f.state)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        names.sort();
        names
    };
    let before = entries();
    fs::create_dir_all(f.app.join("src/nested/gen.v1")).unwrap();
    for path in ["src/words.generated.rs", "src/nested/gen.v1/words.rs"] {
        write(&f.app, path, "");
        for placement in [&["--remote"][..], &["--host", "forge"]] {
            for recipe in ["check", "build"] {
                for args in [&["plan", recipe][..], &[recipe, "--submission", "bad"]] {
                    let args = [args, placement, &["--for-dispatch"]].concat();
                    let out = f.command(&args).output().unwrap();
                    assert_eq!(out.status.code(), Some(1));
                    assert!(out.stdout.is_empty());
                    let error = String::from_utf8(out.stderr).unwrap();
                    assert!(
                        error.contains("unsupported source path") && error.contains(path),
                        "{error}"
                    );
                    assert_eq!(entries(), before);
                }
            }
        }
        fs::remove_file(f.app.join(path)).unwrap();
    }
    // Ignoring the file is an explicit choice and its name stays local.
    write(&f.app, "src/words.generated.rs", "");
    write(&f.app, ".gitignore", "*.generated.rs\n");
    write(&f.app, "src/words_generated.rs", "");
    let plan = f.ok(&["plan", "check", "--remote", "--for-dispatch"]);
    let files = plan["plan"]["manifest"]["files"].as_object().unwrap();
    assert_eq!(files.len(), 5);
    assert!(files.contains_key("src/words_generated.rs"));
    assert!(!plan["plan"].to_string().contains("words.generated"));
    assert!(
        plan["localExclusions"]
            .to_string()
            .contains("src/words.generated.rs")
    );
}

#[test]
fn ordinary_recordings_keep_accepting_dotted_source_names() {
    let f = Fixture::new();
    write(&f.app, "src/words.generated.rs", "");
    let plan = f.ok(&["plan", "check", "--remote"]);
    let files = &plan["plan"]["manifest"]["files"];
    assert!(files.get("src/words.generated.rs").is_some());
    f.ok(&["check", "--remote", "--submission", "ordinary"]);
}

fn import_native(f: &Fixture) {
    let home = f.temp.path();
    let key = home.join("controller");
    let profile = home.join("forge.json");
    write(home, "controller", "not a real identity");
    write(home, "forge.json", include_str!("forge.json"));
    let args = [
        "host",
        "import",
        "forge",
        "--profile",
        profile.to_str().unwrap(),
        "--identity",
        key.to_str().unwrap(),
    ];
    fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
    f.refuse(&args);
    fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
    let imported = f.ok(&args);
    assert_eq!(imported["sourceTransferred"], false);
    assert_eq!(imported, f.ok(&args));
    let changed = include_str!("forge.json").replace("2222", "2223");
    write(home, "forge.json", &changed);
    f.refuse(&args);
}

#[test]
fn importing_a_host_never_promotes_legacy_plans_or_spools() {
    let f = Fixture::new();
    for arg in ["--help", "--version"] {
        let out = f.command(&[arg]).env_remove("HOME").output().unwrap();
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("wharfie-builder"));
    }
    let old = f.ok(&["plan", "check", "--host", "forge", "--for-dispatch"]);
    import_native(&f);
    let live = f.state.join("ssh-v1");
    for args in [
        &["check", "--host", "forge", "--submission", "local"][..],
        &[
            "check",
            "--host",
            "forge",
            "--submission",
            "dispatch",
            "--for-dispatch",
            "--plan",
            old["digest"].as_str().unwrap(),
        ],
        &["check", "--remote", "--submission", "remote"],
        &[
            "build",
            "--remote",
            "--for-dispatch",
            "--submission",
            "build",
        ],
    ] {
        let receipt = f.ok(args);
        assert_eq!(receipt["state"], "recorded");
        let id = receipt["submission"].as_str().unwrap();
        assert_eq!(f.ok(&["inspect", "--submission", id]), receipt);
        f.refuse(&["ssh", "inspect", "--submission", id]);
        f.refuse(&["ssh", "cancel", "--submission", id]);
    }
    assert_eq!(
        f.ok(&["cancel", "--submission", "local"])["state"],
        "cancelled"
    );
    f.refuse(&["cancel", "--submission", "dispatch"]);
    f.refuse(&[
        "ssh",
        "check",
        "--host",
        "forge",
        "--submission",
        "copy",
        "--plan",
        old["digest"].as_str().unwrap(),
    ]);
    f.refuse(&["ssh", "check", "--remote", "--submission", "copy"]);
    f.refuse(&["ssh", "build", "--host", "forge", "--submission", "copy"]);
    assert_eq!(f.ok(&["ssh", "list", "--json"])["jobs"], json!([]));
    assert_eq!(fs::read_dir(live).unwrap().count(), 1);
}

#[test]
fn ssh_planning_is_offline_and_binds_the_exact_fixture_and_exclusions() {
    let f = Fixture::new();
    let sample = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/fixtures/apps/builder-count-words");
    for file in ["Cargo.lock", "Cargo.toml"] {
        fs::copy(sample.join(file), f.app.join(file)).unwrap();
    }
    fs::remove_dir_all(&f.state).unwrap();
    import_native(&f);
    write(&f.app, ".gitignore", "ignore.rs\n");
    write(&f.app, "src/ignore.rs", "private");
    write(&f.app, "src/new.rs", "pub fn f() {}");
    let plan = ["ssh", "plan", "check", "--host", "forge"];
    let preview = f.ok(&plan);
    assert_eq!(preview["kind"], "wharfie.builder.ssh.plan");
    assert_eq!(preview["computeMicros"], 75000);
    assert!(preview["localExclusions"].to_string().contains("ignore.rs"));
    assert!(!preview["plan"].to_string().contains("ignore.rs"));
    assert_eq!(
        preview["plan"]["manifest"]["files"]
            .as_object()
            .unwrap()
            .len(),
        5
    );
    f.refuse(&["plan", "check", "--host", "forge"]);
    write(&f.app, ".env", "private");
    f.refuse(&[
        "ssh",
        "check",
        "--host",
        "forge",
        "--submission",
        "drift",
        "--plan",
        preview["digest"].as_str().unwrap(),
    ]);
    symlink("new.rs", f.app.join("src/link.rs")).unwrap();
    f.refuse(&plan);
    fs::remove_file(f.app.join("src/link.rs")).unwrap();
    for invalid in [
        r#"{"app":{"id":1,"id":2}}"#,
        r#"{"target":["linux","x64","glibc"]}"#,
    ] {
        write(&f.app, "src/app.json", invalid);
        f.refuse(&plan);
    }
    write(&f.app, "src/app.json", "{}");
    for file in ["Cargo.lock", "Cargo.toml"] {
        let original = fs::read_to_string(sample.join(file)).unwrap();
        write(&f.app, file, &format!("{original}\n"));
        f.refuse(&plan);
        write(&f.app, file, &original);
    }
    assert_eq!(f.ok(&["ssh", "list"])["jobs"], json!([]));
}

#[test]
fn json_recovery_after_preflight_refusal_preserves_the_id_and_cancel_fence() {
    let f = Fixture::new();
    let sample = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/fixtures/apps/builder-count-words");
    for file in ["Cargo.lock", "Cargo.toml"] {
        fs::copy(sample.join(file), f.app.join(file)).unwrap();
    }
    import_native(&f);
    // SSH must reject this known_hosts path locally, before spawning a process.
    let home = f.temp.path().join("unsafe%home");
    fs::create_dir(&home).unwrap();
    fs::rename(&f.state, home.join(".wharfie-builder")).unwrap();
    let run = |args: &[&str], code| {
        let out = f
            .command(args)
            .env("HOME", &home)
            .arg("--json")
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(code), "{out:?}");
        String::from_utf8(out.stdout)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .collect::<Vec<_>>()
    };
    let events = run(
        &["ssh", "check", "--host", "forge", "--submission", "Job"],
        1,
    );
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["event"], "recorded");
    assert_eq!(events[0]["retry"], false);
    assert_eq!(events[1]["event"], "result");
    assert_eq!(events[1]["exitCode"], 1);
    assert_eq!(events[1]["submission"], "Job");
    assert_eq!(events[1]["digest"], events[0]["digest"]);
    assert_eq!(events[1]["certified"], false);
    assert_eq!(events[1]["error"], "unsafe known_hosts path");
    fs::remove_file(f.temp.path().join("controller")).unwrap();
    fs::remove_file(f.app.join("Cargo.toml")).unwrap();
    let failed = run(&["ssh", "cancel", "--submission", "Job"], 3);
    assert_eq!(
        failed[0]["recovery"],
        "wharfie-builder ssh cancel --submission Job"
    );
    let jobs = run(&["ssh", "list"], 0);
    assert_eq!(jobs[0]["jobs"][0]["cancelRequested"], true);
    assert_eq!(jobs[0]["jobs"][0]["digest"], events[0]["digest"]);
}
