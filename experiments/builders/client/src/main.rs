//! Keep the original recorder and the opt-in SSH client on separate entry paths.
mod live;
mod snapshot;

use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{Mode, OFlags, open};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::Path,
    time::SystemTime,
};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Profile {
    destination: String,
    image: String,
    target: String,
    max_seconds: u32,
    max_bytes: usize,
    micros_per_second: u32,
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_destination(placement: &str, destination: &str) -> bool {
    if placement != "serverless" {
        return destination.strip_prefix("SHA256:").is_some_and(|pin| {
            (pin.len() == 43
                && pin
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/')))
                || valid_digest(pin)
        });
    }
    let Some((account, region)) = destination.split_once('/') else {
        return false;
    };
    let mut parts = region.split('-');
    let prefix = parts.next().unwrap_or_default();
    let number = parts.next_back().unwrap_or_default();
    account.len() == 12
        && account.bytes().all(|b| b.is_ascii_digit())
        && prefix.len() == 2
        && prefix.bytes().all(|b| b.is_ascii_lowercase())
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit())
        && parts.clone().next().is_some()
        && parts.all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase()))
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Plan {
    recipe: String,
    policy: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seed: Option<String>,
    placement: String,
    profile: Profile,
    manifest: snapshot::Manifest,
    expires: u64,
}

fn identifier(s: &str) -> Result<()> {
    ensure!(
        !s.is_empty()
            && !s.starts_with('-')
            && s.len() <= 80
            && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'),
        "invalid identifier"
    );
    Ok(())
}

fn trusted_dir(path: &Path, forbidden: u32) -> Result<()> {
    let meta = fs::symlink_metadata(path).context("missing trusted directory")?;
    ensure!(
        meta.is_dir()
            && meta.mode() & forbidden == 0
            && meta.uid() == rustix::process::geteuid().as_raw(),
        "unsafe state directory"
    );
    Ok(())
}

fn read(path: &Path) -> Result<Vec<u8>> {
    let file = fs::File::from(open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.mode() & 0o022 == 0
            && meta.uid() == rustix::process::geteuid().as_raw(),
        "unsafe profile or record"
    );
    let mut bytes = Vec::new();
    file.take(4 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 4 * 1024 * 1024, "oversized local record");
    Ok(bytes)
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_secs())
}

fn save(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    f.write_all(data)?;
    f.as_file().sync_all()?;
    if let Err(e) = f.persist_noclobber(path) {
        ensure!(
            e.error.kind() == std::io::ErrorKind::AlreadyExists && read(path)? == data,
            "conflicting local record"
        );
    }
    Ok(())
}

// Escape uppercase letters so distinct keys stay distinct on default APFS.
fn job_name(key: &str) -> String {
    let mut job = String::from("job-");
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            job.push('_');
        }
        job.push(c.to_ascii_lowercase());
    }
    job
}

fn check_workspace(root: &Path, state: &Path) -> Result<()> {
    ensure!(
        !state.starts_with(root) && !root.starts_with(state),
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
            !path.starts_with(root) && !root.starts_with(&path),
            "runtime data overlaps project"
        );
    }
    Ok(())
}

fn record() -> Result<serde_json::Value> {
    use serde_json::json;
    let mut args = env::args().skip(1);
    let op = args
        .next()
        .context("expected plan, check, inspect or cancel")?;
    let recipe = if op == "plan" {
        args.next().context("expected recipe")?
    } else {
        op.clone()
    };
    let mut dispatch = false;
    let mut seed = None;
    let mut placement = None;
    let mut key = None;
    let mut approved = None;
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--json" => (),
            "--for-dispatch" if !dispatch => dispatch = true,
            "--seed" if seed.is_none() => {
                let hash = args.next().context("missing seed digest")?;
                ensure!(valid_digest(&hash), "invalid seed digest");
                seed = Some(hash);
            }
            "--remote" if placement.is_none() => placement = Some("serverless".to_string()),
            "--host" if placement.is_none() => {
                let host = args.next().context("missing host")?;
                identifier(&host)?;
                ensure!(
                    !host.bytes().any(|b| b.is_ascii_uppercase()),
                    "use a lowercase host name"
                );
                placement = Some(format!("host-{host}"));
            }
            "--submission" if key.is_none() => {
                let id = args.next().context("missing submission")?;
                identifier(&id)?;
                key = Some(id);
            }
            "--plan" if approved.is_none() => {
                let value = args.next().context("missing digest")?;
                ensure!(valid_digest(&value), "invalid plan");
                approved = Some(value);
            }
            _ => bail!("invalid or conflicting argument"),
        }
    }
    let home = std::path::PathBuf::from(env::var_os("HOME").context("missing home")?);
    ensure!(home.is_absolute(), "HOME must be absolute");
    trusted_dir(&home, 0o022)?;
    let state = home.join(".wharfie-builder");
    trusted_dir(&state, 0o077)?;
    let state = state.canonicalize()?;
    let job = state.join(job_name(key.as_deref().unwrap_or("")));
    if matches!(op.as_str(), "inspect" | "cancel") {
        ensure!(
            key.is_some()
                && placement.is_none()
                && approved.is_none()
                && !dispatch
                && seed.is_none(),
            "only --submission accepted"
        );
        trusted_dir(&job, 0o077)?;
        let plan: Plan = serde_json::from_slice(&read(&job.join("request"))?)?;
        let marker = job.join("cancelled");
        if op == "cancel" {
            ensure!(
                plan.policy == "local-recording-only/locked-source-v1",
                "use remote.py cancel for a dispatch recording"
            );
            save(&marker, b"")?;
        }
        return receipt(&job, key, &plan);
    }
    ensure!(
        (recipe == "check" || (recipe == "build" && dispatch))
            && ((op != "plan" && key.is_some())
                || (op == "plan" && key.is_none() && approved.is_none())),
        "expected plan check/build or a submission ID; build requires --for-dispatch"
    );
    let placement = placement.context("choose --remote or --host NAME")?;
    ensure!(
        seed.is_none() || (dispatch && recipe == "check"),
        "dependency seed requires a check for dispatch"
    );
    let root = env::current_dir()?;
    check_workspace(&root, &state)?;
    let profile_path = state.join(format!("{placement}.json"));
    let profile: Profile = serde_json::from_slice(&read(&profile_path)?)?;
    ensure!(
        profile.target == "x86_64-unknown-linux-gnu"
            && valid_destination(&placement, &profile.destination)
            && valid_digest(&profile.image)
            && profile.max_bytes > 0
            && profile.max_bytes <= 16 * 1024 * 1024
            && (1..=900).contains(&profile.max_seconds),
        "invalid profile or target"
    );
    let expires = if let Some(id) = &approved {
        let bytes = read(&state.join(format!("plan-{id}")))?;
        ensure!(digest(&bytes) == *id, "invalid saved plan");
        let plan: Plan = serde_json::from_slice(&bytes)?;
        plan.expires
    } else {
        now()? + 600
    };
    let mut snapshot = snapshot::capture(&root, profile.max_bytes)?;
    if dispatch {
        // Nothing is saved yet. Later captures must equal this manifest, so
        // no plan or job can contain a path that skipped this check.
        snapshot.manifest.dispatchable()?;
    }
    let exclusions = dispatch.then(|| snapshot.manifest.redact_exclusions());
    let plan = Plan {
        recipe: format!("count-words/resident-{recipe}-v1"),
        policy: if dispatch {
            "operator-dispatch/locked-source-v1"
        } else {
            "local-recording-only/locked-source-v1"
        }
        .to_owned(),
        seed,
        placement,
        profile,
        manifest: snapshot.manifest,
        expires,
    };
    let data = serde_json::to_vec(&plan)?;
    let id = digest(&data);
    if let Some(approved) = &approved {
        ensure!(*approved == id, "plan or destination changed");
    }
    // Recheck after staging: a large submission can take time to flush.
    // Only bytes from the first capture can ever enter the job.
    let verify = || -> Result<()> {
        let mut current = snapshot::capture(&root, plan.profile.max_bytes)?.manifest;
        if dispatch {
            current.redact_exclusions();
        }
        ensure!(plan.manifest == current, "source changed while capturing");
        ensure!(
            serde_json::from_slice::<Profile>(&read(&profile_path)?)? == plan.profile,
            "profile changed"
        );
        Ok(())
    };
    if op == "plan" {
        let path = state.join(format!("plan-{id}"));
        verify()?;
        ensure!(expires > now()?, "expired plan");
        save(&path, &data)?;
        return Ok(
            json!({"kind":"wharfie.builder.plan","schemaVersion":1,"digest":id,"localExclusions":exclusions,
            "computeMicros":u64::from(plan.profile.max_seconds)*u64::from(plan.profile.micros_per_second),"plan":plan}),
        );
    }
    // Expiry prohibits new admissions, not reading an exact prior recording.
    // Never use an expired approval to reach the publishing rename.
    if job.try_exists()? {
        verify()?;
        return replay(&job, key, plan, approved.is_some(), snapshot.blobs);
    }
    ensure!(expires > now()?, "expired plan");
    let stage = tempfile::Builder::new()
        .prefix("submission-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&state)?;
    save(&stage.path().join("request"), &data)?;
    fs::DirBuilder::new()
        .mode(0o700)
        .create(stage.path().join("blobs"))?;
    for (hash, bytes) in &snapshot.blobs {
        save(&stage.path().join("blobs").join(hash), bytes)?;
    }
    verify()?;
    ensure!(expires > now()?, "expired plan");
    if let Err(err) = fs::rename(stage.path(), &job) {
        if !job.try_exists()? {
            return Err(err.into());
        }
        return replay(&job, key, plan, approved.is_some(), snapshot.blobs);
    }
    receipt(&job, key, &plan)
}

fn replay(
    job: &Path,
    key: Option<String>,
    mut expected: Plan,
    approved: bool,
    blobs: std::collections::BTreeMap<String, Vec<u8>>,
) -> Result<serde_json::Value> {
    trusted_dir(job, 0o077)?;
    let request = read(&job.join("request"))?;
    let old: Plan = serde_json::from_slice(&request)?;
    if !approved {
        expected.expires = old.expires;
    }
    ensure!(
        serde_json::to_vec(&expected)? == request,
        "submission conflict"
    );
    trusted_dir(&job.join("blobs"), 0o077)?;
    for (hash, bytes) in blobs {
        ensure!(
            read(&job.join("blobs").join(hash))? == bytes,
            "damaged submission"
        );
    }
    receipt(job, key, &old)
}

fn receipt(job: &Path, key: Option<String>, plan: &Plan) -> Result<serde_json::Value> {
    let marker = job.join("cancelled");
    let cancelled = match fs::symlink_metadata(&marker) {
        Ok(_) => {
            ensure!(read(&marker)?.is_empty(), "invalid cancellation");
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    Ok(serde_json::json!({
        "kind":"wharfie.builder.job","schemaVersion":1,"submission":key,
        "placement":plan.placement, "digest":digest(&serde_json::to_vec(plan)?),
        "state":if cancelled {"cancelled"} else {"recorded"}
    }))
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("host" | "ssh") => std::process::exit(live::run(&args)),
        Some("--help" | "-h") if args.len() == 1 => return println!("{}", live::HELP),
        Some("--version" | "-V") if args.len() == 1 => {
            return println!("wharfie-builder {}", env!("CARGO_PKG_VERSION"));
        }
        _ => (),
    }
    match record() {
        Ok(receipt) => println!("{receipt}"),
        Err(error) => {
            // Keep local refusals bounded and separate from machine receipts.
            let message: String = error
                .to_string()
                .chars()
                .filter(|c| !c.is_control())
                .take(480)
                .collect();
            eprintln!("{message}");
            std::process::exit(1);
        }
    }
}
