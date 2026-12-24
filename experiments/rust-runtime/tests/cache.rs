#![cfg(all(feature = "bundled-node", wharfie_app = "steady-file-demo"))]

use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

struct Worker(Child);

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn concurrent_cold_starts_share_only_the_image_and_fail_closed_before_claim() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let parent = tmp.path().canonicalize()?;
    let cache = parent.join("cache");
    fs::create_dir(&cache)?;
    fs::set_permissions(&cache, fs::Permissions::from_mode(0o700))?;
    let command = |root: &Path, action: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_steady-file-rs"));
        cmd.env_clear()
            .current_dir(root)
            .env("TMPDIR", root)
            .env("PATH", root)
            .env("WHARFIE_DATA_ROOT", root)
            .env("WHARFIE_RUST_NODE_CACHE", &cache)
            .args(["wharfie", action]);
        cmd
    };
    let roots = [parent.join("a"), parent.join("b")];
    let mut children = vec![];
    for root in &roots {
        fs::create_dir(root)?;
        children.push(
            command(root, "start")
                .args(["--name", "same", "--"])
                .arg(root.join("sample"))
                .spawn()?,
        );
    }
    for mut child in children {
        assert!(child.wait()?.success());
    }
    let image = concat!("node-", env!("WHARFIE_NODE_DIGEST"));
    let installed = cache.join("rust-demo").join(image);
    let inode = installed.metadata()?.ino();
    assert_eq!(fs::read_dir(cache.join("rust-demo"))?.count(), 2);
    for root in &roots {
        assert!(!root.join("rust-demo").join(image).exists());
        assert!(
            command(root, "start")
                .args(["--name", "same", "--"])
                .arg(root.join("sample"))
                .status()?
                .success()
        );
        assert_eq!(installed.metadata()?.ino(), inode);
    }
    fs::set_permissions(&cache, fs::Permissions::from_mode(0o755))?;
    let mut worker = command(&roots[0], "worker")
        .stderr(Stdio::piped())
        .spawn()?;
    if worker.wait_timeout(Duration::from_secs(10))?.is_none() {
        worker.kill()?;
        worker.wait()?;
        bail!("worker did not reject an unsafe cache");
    }
    let rejected = worker.wait_with_output()?;
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("WHARFIE_RUST_NODE_CACHE"));
    let status = command(&roots[0], "worker-status").output()?;
    let state: Value = serde_json::from_slice(&status.stdout)?;
    assert_eq!(state["status"], "IDLE");
    assert_eq!(state["ready"], 1);
    assert_eq!(state["epoch"], 0);
    Ok(())
}

#[test]
fn a_cache_that_breaks_under_a_live_worker_pauses_the_queue_until_repaired() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let parent = tmp.path().canonicalize()?;
    let (root, cache) = (parent.join("app"), parent.join("cache"));
    for dir in [&root, &cache] {
        fs::create_dir(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    fs::write(root.join("sample"), b"before")?;
    // Submitters use the data root's own image, so they outlive the cache.
    let command = |action: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_steady-file-rs"));
        cmd.env_clear()
            .current_dir(&root)
            .env("TMPDIR", &root)
            .env("PATH", &root)
            .env("WHARFIE_DATA_ROOT", &root)
            .args(["wharfie", action]);
        cmd
    };
    let until = |worker: &mut Worker, expected: &dyn Fn(&Value) -> bool| -> Result<Value> {
        let start = Instant::now();
        loop {
            ensure!(worker.0.try_wait()?.is_none(), "worker exited");
            let status = command("worker-status").stderr(Stdio::null()).output()?;
            if status.status.success() {
                let state = serde_json::from_slice(&status.stdout)?;
                if expected(&state) {
                    return Ok(state);
                }
                ensure!(start.elapsed() < Duration::from_secs(40), "got {state}");
            }
            thread::sleep(Duration::from_millis(100));
        }
    };
    let log = parent.join("log");
    let mut worker = Worker(
        command("worker")
            .env("WHARFIE_RUST_NODE_CACHE", &cache)
            .stdout(Stdio::null())
            .stderr(fs::File::create(&log)?)
            .spawn()?,
    );
    until(&mut worker, &|state| state["status"] == "RUNNING")?;

    fs::set_permissions(&cache, fs::Permissions::from_mode(0o755))?;
    for name in ["one", "two"] {
        let started = command("start")
            .args(["--name", name, "--", "sample"])
            .stdout(Stdio::null())
            .status()?;
        assert!(started.success());
    }
    // Several polls and one retry later nothing has been claimed.
    thread::sleep(Duration::from_secs(6));
    let paused = until(&mut worker, &|_| true)?;
    assert_eq!(paused["ready"], 2, "{paused}");
    assert_eq!(paused["started"], 0);
    let message = fs::read_to_string(&log)?;
    assert_eq!(message.matches("activities paused").count(), 1, "{message}");
    assert!(message.contains("WHARFIE_RUST_NODE_CACHE"), "{message}");

    // The same worker continues, and reinstalls an image that disappeared.
    fs::remove_dir_all(cache.join("rust-demo"))?;
    fs::set_permissions(&cache, fs::Permissions::from_mode(0o700))?;
    let resumed = until(&mut worker, &|state| state["timers"] == 2)?;
    assert_eq!(resumed["ready"], 0);
    for name in ["one", "two"] {
        let run = command("inspect").args(["--name", name]).output()?;
        let run: Value = serde_json::from_slice(&run.stdout)?;
        assert_eq!(run["status"], "WAITING");
        assert_eq!(run["completedActivities"], 1);
    }
    Ok(())
}
