//! Local recording transport for the Wharfie builder experiment.
mod snapshot;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::Path,
    time::SystemTime,
};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Profile {
    destination: String,
    image: String,
    target: String,
    max_seconds: u32,
    max_bytes: usize,
    micros_per_second: u32,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Plan {
    recipe: String,
    placement: String,
    profile: Profile,
    manifest: snapshot::Manifest,
    expires: u64,
}

fn identifier(s: &str) -> Result<()> {
    ensure!(
        !s.is_empty() && s.len() <= 80 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'),
        "invalid identifier"
    );
    Ok(())
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let bytes = fs::read(path).context("missing profile or record")?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn save(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    f.write_all(data)?;
    f.as_file().sync_all()?;
    if let Err(e) = f.persist_noclobber(path) {
        ensure!(
            e.error.kind() == std::io::ErrorKind::AlreadyExists && fs::read(path)? == data,
            "conflicting local record"
        );
    }
    Ok(())
}

fn run() -> Result<serde_json::Value> {
    use serde_json::json;
    let mut args = env::args().skip(1);
    let op = args
        .next()
        .context("expected plan, check, inspect or cancel")?;
    if op == "plan" {
        ensure!(
            args.next().as_deref() == Some("check"),
            "plan requires check"
        );
    }
    let mut placement = None;
    let mut key = None;
    let mut approved = None;
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--json" => (),
            "--remote" if placement.is_none() => placement = Some("serverless".to_string()),
            "--host" if placement.is_none() => {
                let host = args.next().context("missing host")?;
                identifier(&host)?;
                placement = Some(format!("host-{host}"));
            }
            "--submission" if key.is_none() => {
                let id = args.next().context("missing submission")?;
                identifier(&id)?;
                key = Some(id);
            }
            "--plan" if approved.is_none() => {
                let value = args.next().context("missing digest")?;
                ensure!(
                    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid plan"
                );
                approved = Some(value);
            }
            _ => bail!("invalid or conflicting argument"),
        }
    }
    let home = std::path::PathBuf::from(env::var_os("HOME").context("missing home")?);
    ensure!(home.is_absolute(), "HOME must be absolute");
    let state = home.join(".wharfie-builder");
    let meta =
        fs::symlink_metadata(&state).context("configure a private ~/.wharfie-builder first")?;
    ensure!(
        meta.is_dir()
            && meta.mode() & 0o077 == 0
            && meta.uid() == rustix::process::geteuid().as_raw(),
        "unsafe private state directory"
    );
    let job = state.join(format!("job-{}", key.as_deref().unwrap_or("")));
    if matches!(op.as_str(), "inspect" | "cancel") {
        ensure!(
            key.is_some() && placement.is_none() && approved.is_none(),
            "only --submission accepted"
        );
        let plan: Plan = read(&job.join("request"))?;
        let marker = job.join("cancelled");
        if op == "cancel" && !marker.try_exists()? {
            save(&marker, b"")?;
        }
        return receipt(&job, key, &plan);
    }
    ensure!(
        (op == "check" && key.is_some()) || (op == "plan" && key.is_none() && approved.is_none()),
        "expected plan check or check --submission ID"
    );
    let placement = placement.context("choose --remote or --host NAME")?;
    let profile: Profile = read(&state.join(format!("{placement}.json")))?;
    ensure!(
        profile.target == "x86_64-unknown-linux-gnu"
            && !profile.destination.is_empty()
            && profile.image.len() == 64
            && profile.image.bytes().all(|c| c.is_ascii_hexdigit())
            && profile.max_bytes > 0
            && profile.max_bytes <= 16 * 1024 * 1024
            && profile.max_seconds > 0,
        "invalid profile or target"
    );
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_secs();
    let expires = if let Some(id) = &approved {
        let plan: Plan = read(&state.join(format!("plan-{id}")))?;
        ensure!(plan.expires > now, "expired plan");
        plan.expires
    } else {
        now + 600
    };
    let root = env::current_dir()?;
    let resolved = state.canonicalize()?;
    ensure!(
        !resolved.starts_with(&root) && !root.starts_with(&resolved),
        "state must be outside project"
    );
    if let Some(data) = env::var_os("WHARFIE_DATA_ROOT") {
        let path = root.join(data);
        let path = if path.try_exists()? {
            path.canonicalize()?
        } else {
            path
        };
        ensure!(
            !path.starts_with(&root) && !root.starts_with(&path),
            "runtime data overlaps project"
        );
    }
    let snapshot = snapshot::capture(&root, profile.max_bytes)?;
    ensure!(
        snapshot.manifest == snapshot::capture(&root, profile.max_bytes)?.manifest,
        "source changed while capturing"
    );
    let plan = Plan {
        recipe: "count-words/resident-check-v1".to_owned(),
        placement,
        profile,
        manifest: snapshot.manifest,
        expires,
    };
    let data = serde_json::to_vec(&plan)?;
    let id = digest(&data);
    if let Some(approved) = approved {
        ensure!(approved == id, "plan or destination changed");
    }
    if op == "plan" {
        let path = state.join(format!("plan-{id}"));
        if !path.try_exists()? {
            save(&path, &data)?;
        }
        return Ok(
            json!({"kind":"wharfie.builder.plan","schemaVersion":1,"digest":id,
            "computeMicros":u64::from(plan.profile.max_seconds)*u64::from(plan.profile.micros_per_second),"plan":plan}),
        );
    }
    let stage = tempfile::Builder::new()
        .prefix("submission-")
        .tempdir_in(&state)?;
    save(&stage.path().join("request"), &data)?;
    fs::DirBuilder::new()
        .mode(0o700)
        .create(stage.path().join("blobs"))?;
    for (hash, bytes) in snapshot.blobs {
        save(&stage.path().join("blobs").join(hash), &bytes)?;
    }
    if let Err(err) = fs::rename(stage.path(), &job) {
        let old: Plan = read(&job.join("request")).context(err)?;
        ensure!(
            Plan {
                expires: old.expires,
                ..plan
            } == old,
            "submission conflict"
        );
        return receipt(&job, key, &old);
    }
    receipt(&job, key, &plan)
}

fn receipt(job: &Path, key: Option<String>, plan: &Plan) -> Result<serde_json::Value> {
    Ok(serde_json::json!({
        "kind":"wharfie.builder.job","schemaVersion":1,"submission":key,
        "placement":plan.placement, "digest":digest(&serde_json::to_vec(plan)?),
        "state":if job.join("cancelled").try_exists()? {"cancelled"} else {"recorded"}
    }))
}

fn main() {
    match run() {
        Ok(receipt) => println!("{receipt}"),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}
