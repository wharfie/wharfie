use super::*;

const MANIFEST: &str = include_str!("mi.toml");
const LOCK: &str = include_str!("mi.lock");
const PLAN: &[&str] = &["ssh", "plan", "check", "--host", "review", "--json"];
const MAIN: &str = "dispatcher/src/main.rs";
const ASSET: &str = "dispatcher/crew.example.json";
const MODULE: &str = "dispatcher/src/commands/v2/plan_1.rs";

fn registered(cargo: &str, lock: &str) -> (Fixture, Value) {
    let f = Fixture::new();
    fs::create_dir_all(f.app.join("dispatcher/src/commands/v2")).unwrap();
    write(&f.app, "Cargo.toml", cargo);
    write(&f.app, "Cargo.lock", lock);
    write(&f.app, MAIN, "fn main() {}");
    write(&f.app, ASSET, r#"{"example":true}"#);
    write(&f.app, MODULE, "pub fn plan() {}");

    let home = f.temp.path();
    let profile = home.join("review.json");
    let key = home.join("review-key");
    write(home, "review-key", "placeholder");
    fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
    let mut cfg: Value = serde_json::from_str(include_str!("../forge.json")).unwrap();
    cfg["schemaVersion"] = json!(2);
    cfg["placement"] = json!("host-review");
    cfg["project"] = json!({
        "package":"marginal-intelligence", "bin":"mi",
        "manifest":format!("{:x}", Sha256::digest(cargo.as_bytes())),
        "lock":format!("{:x}", Sha256::digest(lock.as_bytes()))
    });
    fs::write(&profile, cfg.to_string()).unwrap();
    let import = [
        "host",
        "import",
        "review",
        "--profile",
        profile.to_str().unwrap(),
        "--identity",
        key.to_str().unwrap(),
        "--json",
    ];
    let response = f.ok(&import);
    assert_eq!(response["schemaVersion"], 1);
    assert_eq!(response["sourceTransferred"], false);
    assert_eq!(f.ok(&import), response);
    (f, cfg)
}

#[test]
fn recorded_pre_transfer_failure_is_unresolved_and_never_reauthorizes_send() {
    let (f, _) = registered(MANIFEST, LOCK);
    let home = f.temp.path().join("unsafe%home");
    fs::create_dir(&home).unwrap();
    fs::rename(&f.state, home.join(".wharfie-builder")).unwrap();
    for retry in [false, true] {
        let out = f.command(&["ssh", "check", "--host", "review", "--submission", "Edit", "--json"])
            .env("HOME", &home).env("WHARFIE_BUILDER_TIMING", "1").output().unwrap();
        assert_eq!(out.status.code(), Some(3), "{out:?}");
        let events: Vec<Value> = String::from_utf8(out.stdout).unwrap().lines()
            .map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(events[0]["retry"], retry);
        assert_eq!(events[1]["error"], "unsafe known_hosts path");
        assert_eq!(events[1]["exitCode"], 3);
        assert_eq!(events[1]["recovery"], "wharfie-builder ssh inspect --submission Edit");
        let list = f.command(&["ssh", "list", "--json"]).env("HOME", &home).output().unwrap();
        let jobs = serde_json::from_slice::<Value>(&list.stdout).unwrap();
        assert_eq!(jobs["jobs"][0]["digest"], events[0]["digest"]);
        let op = if retry { "retry" } else { "check" };
        let path = home.join(format!(".wharfie-builder/ssh-v1/job-_edit/timing-{op}.json"));
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        let trace: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(trace["operation"], op);
        assert_eq!(trace["inspections"], if retry { 1 } else { 0 });
        assert_eq!(trace["requestDigest"], events[0]["digest"]);
        assert_eq!(trace["exitCode"], 3);
        assert_eq!(trace["sentBytes"], 0);
        assert!(!trace["spans"].as_array().unwrap().iter().any(|s| s[0] == "approval"));
        assert!(!trace.to_string().contains("unsafe"));
        assert!(events[1].get("spans").is_none());
    }
}

#[test]
fn plan_timing_is_private_opt_in_and_bound_to_the_approval() {
    let (f, _) = registered(MANIFEST, LOCK);
    write(&f.app, "dispatcher/private-name", "private");
    let state = f.state.join("ssh-v1");
    f.ok(PLAN);
    assert!(fs::read_dir(&state).unwrap().all(|entry| {
        !entry.unwrap().file_name().to_string_lossy().starts_with("timing-")
    }));
    let out = f.command(PLAN).env("WHARFIE_BUILDER_TIMING", "1").output().unwrap();
    assert!(out.status.success());
    let plan: Value = serde_json::from_slice(&out.stdout).unwrap();
    let digest = plan["digest"].as_str().unwrap();
    let path = state.join(format!("timing-plan-{digest}.json"));
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    let trace: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(trace["operation"], "plan");
    assert_eq!(trace["planDigest"], digest);
    for field in ["requestDigest", "sourceDigest", "registrationDigest"] {
        assert_eq!(trace[field], plan[field]);
    }
    assert!(plan["localExclusions"].to_string().contains("private-name"));
    assert!(!trace.to_string().contains("private-name"));
    assert!(plan.get("spans").is_none());

    // A direct check in the same second can compute the very same digest.
    // Only --plan actually reads and verifies the persisted approval.
    let home = f.temp.path().join("unsafe%home");
    fs::create_dir(&home).unwrap();
    fs::rename(&f.state, home.join(".wharfie-builder")).unwrap();
    let out = f.command(&["ssh", "check", "--host", "review", "--submission", "bound",
                          "--plan", digest, "--json"])
        .env("HOME", &home).env("WHARFIE_BUILDER_TIMING", "1").output().unwrap();
    assert_eq!(out.status.code(), Some(3), "{out:?}");
    let path = home.join(".wharfie-builder/ssh-v1/job-bound/timing-check.json");
    let trace: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(trace["planDigest"], digest);
    assert_eq!(trace["spans"][0][0], "approval");
}

#[test]
fn offline_plan_selects_only_registered_inputs_and_keeps_private_names_local() {
    let (f, cfg) = registered(MANIFEST, LOCK);
    fs::create_dir_all(f.app.join(".git/info")).unwrap();
    write(&f.app, ".git/info/exclude", "scratch.rs\n");
    write(&f.app, ".gitignore", "/dispatcher/src/ignored.rs\n");
    write(&f.app, "dispatcher/.gitignore", "/src/unshared.rs\n");
    write(
        &f.app,
        "dispatcher/src/commands/.gitignore",
        "/v2/secret.rs\n",
    );
    for path in [
        "dispatcher/other.rs",
        "dispatcher/crew.json",
        "dispatcher/src/app.json",
        "dispatcher/src/.hidden.rs",
        "dispatcher/src/credentials.rs",
        "dispatcher/src/id_ed25519.rs",
        "dispatcher/src/scratch.rs",
        "dispatcher/src/ignored.rs",
        "dispatcher/src/unshared.rs",
        "dispatcher/src/commands/v2/secret.rs",
    ] {
        write(&f.app, path, "private");
    }
    for dir in [
        "tests",
        "local",
        "src",
        "dispatcher/tests",
        "dispatcher/local",
        "dispatcher/src-private",
    ] {
        let dir = f.app.join(dir);
        fs::create_dir_all(&dir).unwrap();
        write(&dir, "canary.rs", "private");
        // Even reading rules here, let alone traversing files, would fail.
        fs::write(dir.join(".gitignore"), [0xff]).unwrap();
    }
    fs::set_permissions(f.app.join(MODULE), fs::Permissions::from_mode(0o755)).unwrap();
    let preview = f.ok(PLAN);
    assert_eq!(preview["kind"], "wharfie.builder.ssh.plan");
    assert_eq!(preview["schemaVersion"], 1);
    assert_eq!(preview["host"], cfg);
    let plan = &preview["plan"];
    assert_eq!(plan["project"], cfg["project"]);
    assert_eq!(plan["profile"], cfg["profile"]);
    assert_eq!(plan["recipe"], "marginal-intelligence/mi-check-v2");
    assert_eq!(plan["policy"], "operator-dispatch/registered-source-v2");
    let files = plan["manifest"]["files"].as_object().unwrap();
    assert_eq!(files.len(), 5);
    for path in ["Cargo.toml", "Cargo.lock", MAIN, MODULE, ASSET] {
        let bytes = fs::read(f.app.join(path)).unwrap();
        assert_eq!(files[path]["size"], bytes.len());
        assert_eq!(
            files[path]["sha256"],
            format!("{:x}", Sha256::digest(bytes))
        );
    }
    assert_eq!(files[MODULE]["mode"], 0o755);
    assert!(
        preview["localExclusions"]
            .as_array()
            .unwrap()
            .contains(&json!("dispatcher/crew.json"))
    );
    assert!(!plan.to_string().contains("crew.json"));
    let exclusions = serde_json::to_vec(&preview["localExclusions"]).unwrap();
    assert_eq!(
        plan["manifest"]["excluded"],
        json!([format!("{:x}", Sha256::digest(exclusions))])
    );
    fs::remove_file(f.app.join(MODULE)).unwrap();
    let deletion = f.ok(PLAN);
    assert_ne!(deletion["sourceDigest"], preview["sourceDigest"]);
    assert!(deletion["plan"]["manifest"]["files"].get(MODULE).is_none());
    f.refuse(&["plan", "check", "--remote", "--for-dispatch"]);
}

#[test]
fn required_paths_pins_and_source_limits_fail_before_publication() {
    let (f, _) = registered(MANIFEST, LOCK);
    let refused = || {
        let out = f.command(PLAN).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        let error: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(error["kind"], "wharfie.builder.error");
        assert_eq!(error["schemaVersion"], 1);
        assert_eq!(fs::read_dir(f.state.join("ssh-v1")).unwrap().count(), 1);
    };
    for path in ["Cargo.toml", "Cargo.lock", MAIN, ASSET] {
        let file = f.app.join(path);
        let original = fs::read(&file).unwrap();
        fs::remove_file(&file).unwrap();
        refused();
        if path.starts_with("Cargo.") {
            fs::write(&file, [&original[..], b"\n"].concat()).unwrap();
            refused();
        }
        fs::write(&file, original).unwrap();
        write(&f.app, ".gitignore", path);
        refused();
        fs::remove_file(f.app.join(".gitignore")).unwrap();
    }
    for path in [
        "build.rs",
        ".cargo",
        "rust-toolchain.toml",
        "dispatcher/src/gen.v1.rs",
    ] {
        write(&f.app, path, "");
        refused();
        fs::remove_file(f.app.join(path)).unwrap();
    }
    let link = f.app.join("dispatcher/src/link.rs");
    symlink(f.app.join(MAIN), &link).unwrap();
    refused();
    fs::remove_file(&link).unwrap();
    fs::hard_link(f.app.join(MAIN), &link).unwrap();
    refused();
    fs::remove_file(&link).unwrap();
    let deep = f.app.join(format!("dispatcher/src/{}", "d/".repeat(30)));
    fs::create_dir_all(&deep).unwrap();
    write(&deep, "mod.rs", "");
    refused();
    fs::remove_dir_all(f.app.join("dispatcher/src/d")).unwrap();
    fs::write(f.app.join(MODULE), vec![0; 1 << 20]).unwrap();
    refused();
    write(&f.app, MODULE, "");
    f.ok(PLAN);
}

#[test]
fn different_approved_bytes_are_allowed_but_not_a_different_root_recipe() {
    let (f, _) = registered(&format!("# approved\n{MANIFEST}"), &format!("{LOCK}\n"));
    f.ok(PLAN);
    for cargo in [
        MANIFEST.replace("dispatcher/src/main.rs", "src/main.rs"),
        MANIFEST.replace("0.2.0", "0.2.1"),
        MANIFEST.replace("mcp", "resident"),
        MANIFEST.replace("bundled", "other"),
        MANIFEST.replace("rusqlite = {", "rusqlite = { optional = true,"),
        MANIFEST.replace("rusqlite = {", "rusqlite = { package = 'other',"),
        MANIFEST.replace("wharfie-app = {", "wharfie-app = { package = 'other',"),
        MANIFEST.replace("f1c39642", "00000000"),
        MANIFEST.replace("opt-level = 3", "opt-level = 0"),
        format!("{MANIFEST}\n[workspace]"),
        format!("{MANIFEST}\n[features]\nmcp = []"),
        format!("{MANIFEST}\n[patch.crates-io]\nother = {{path='local'}}"),
    ] {
        let (f, _) = registered(&cargo, LOCK);
        let out = f.command(PLAN).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{cargo}");
    }
}
