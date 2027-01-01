//! Native SSH state is a separate authorization domain. Only the process
//! publishing a new job may submit. Even a crash before writing to SSH
//! consumes the ID: no on-disk record ever grants permission to (re)send.
use super::{timing, wire::{self, Config, Registration, Request}};
use crate::{
    check_workspace, digest, identifier, job_name, now, read, save, snapshot, trusted_dir,
    valid_digest,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    env, fs,
    io::ErrorKind,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

// worker.snapshot requires the exact locked fixture, including whitespace.
const CARGO: &str = "03e3e76cc8f6f16e2c51b3ee9ea54d656b1e34ba962735b9d8108c404750be5e";
const LOCK: &str = "5f9b7568ef4eb2b90ecc68b12fe99b9534ed62a9af307f9b3e6eac97895a53e3";

fn sync(dir: &Path) -> Result<()> {
    rustix::fs::fsync(fs::File::open(dir)?)?;
    Ok(())
}

fn durable(path: &Path, bytes: &[u8]) -> Result<()> {
    save(path, bytes)?;
    sync(path.parent().context("missing parent")?)
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub fn state() -> Result<PathBuf> {
    let mut path = PathBuf::from(env::var_os("HOME").context("missing HOME")?);
    ensure!(path.is_absolute(), "expected an absolute HOME");
    trusted_dir(&path, 0o022)?;
    path = path.canonicalize()?;
    for name in [".wharfie-builder", "ssh-v1"] {
        let dir = path.join(name);
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir) {
            ensure!(
                e.kind() == ErrorKind::AlreadyExists,
                "cannot create SSH state"
            );
        }
        trusted_dir(&dir, 0o077)?;
        sync(&path)?;
        path = dir;
    }
    Ok(path)
}

pub fn identity(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).context("missing controller identity")?;
    ensure!(
        path.is_absolute()
            && meta.is_file()
            && meta.nlink() == 1
            && meta.len() > 0
            && meta.mode() & 0o077 == 0
            && meta.uid() == rustix::process::geteuid().as_raw()
            && path
                .to_str()
                .is_some_and(|s| !s.contains(['%', '$']) && !s.chars().any(char::is_control)),
        "expected an absolute, private, non-linked controller identity"
    );
    Ok(())
}

fn host_path(state: &Path, name: &str) -> Result<PathBuf> {
    wire::host_name(name)?;
    Ok(state.join(format!("host-{name}.json")))
}

pub fn import(state: &Path, name: &str, profile: &Path, key: &Path) -> Result<Registration> {
    let config = Config::parse(&read(profile)?, name)?;
    identity(key)?;
    let registration = Registration {
        config,
        identity: key.canonicalize()?,
    };
    identity(&registration.identity)?;
    durable(
        &host_path(state, name)?,
        &serde_json::to_vec(&registration)?,
    )
    .context("cannot register host; use a distinct placement for changed settings")?;
    Ok(registration)
}

// All persisted JSON here was written by this version. In particular we
// must not silently normalize a changed ordering or duplicate map key.
fn canonical<T: DeserializeOwned + Serialize>(bytes: &[u8]) -> Result<T> {
    let value = serde_json::from_slice(bytes).context("invalid private state")?;
    ensure!(
        serde_json::to_vec(&value)? == bytes,
        "noncanonical private state"
    );
    Ok(value)
}

pub fn registration(state: &Path, name: &str) -> Result<Registration> {
    let reg: Registration = canonical(
        &read(&host_path(state, name)?).context("missing SSH registration; use host import")?,
    )?;
    reg.config.validate(name)?;
    identity(&reg.identity)?;
    Ok(reg)
}

impl Registration {
    /// Bind the complete registration without disclosing the private identity path.
    pub fn digest(&self) -> Result<String> {
        Ok(digest(&serde_json::to_vec(self)?))
    }
}

// Bind fields that do not go in the request (endpoint, slots,
// identity path, etc.) to the approval, not just to the current host name.
#[derive(Serialize, Deserialize)]
struct Approval {
    policy: String,
    registration: Registration,
    digest: String,
    expires: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub submission: String,
    pub digest: String,
    pub plan_digest: String,
    pub registration: Registration,
}

pub struct Job {
    pub path: PathBuf,
    pub plan: Request,
    pub record: Record,
}

impl Job {
    pub fn load(state: &Path, id: &str) -> Result<Self> {
        identifier(id)?;
        Self::load_dir(state.join(job_name(id)), Some(id))
    }

    fn load_dir(path: PathBuf, expected: Option<&str>) -> Result<Self> {
        trusted_dir(&path, 0o077)?;
        let record: Record = canonical(&read(&path.join("record"))?)?;
        identifier(&record.submission)?;
        ensure!(
            path.ends_with(job_name(&record.submission))
                && expected.is_none_or(|id| id == record.submission),
            "unexpected submission"
        );
        let bytes = read(&path.join("request"))?;
        let plan: Request = canonical(&bytes)?;
        let cfg = &record.registration.config;
        cfg.validate(
            plan.placement
                .strip_prefix("host-")
                .context("invalid placement")?,
        )?;
        let recipe = cfg.recipe();
        ensure!(
            digest(&bytes) == record.digest
                && plan.recipe == recipe.check
                && plan.policy == recipe.dispatch
                && plan.project == cfg.project
                && plan.seed == cfg.seed
                && plan.profile == cfg.profile
                && plan.placement == cfg.placement,
            "damaged SSH request"
        );
        if let Some(project) = &cfg.project {
            plan.manifest.registered(&project.manifest, &project.lock)?;
        }
        let approval = Approval {
            policy: recipe.approval.into(),
            registration: record.registration.clone(),
            digest: record.digest.clone(),
            expires: plan.expires,
        };
        ensure!(
            digest(&serde_json::to_vec(&approval)?) == record.plan_digest,
            "damaged SSH binding"
        );
        Ok(Self { path, plan, record })
    }

    pub fn fence(&self) -> Result<()> {
        durable(&self.path.join("cancelled"), b"")
    }

    pub fn fenced(&self) -> Result<bool> {
        exists(&self.path.join("cancelled"))
    }

    pub fn authorize(&self) -> Result<()> {
        ensure!(!self.fenced()?, "local cancellation fence");
        ensure!(self.plan.expires > now()?, "expired approval");
        Ok(())
    }

    pub fn attempt(&self) -> Result<Option<String>> {
        let file = self.path.join("attempt");
        if !exists(&file)? {
            return Ok(None);
        }
        let attempt = String::from_utf8(read(&file)?)?;
        ensure!(wire::valid_attempt(&attempt), "damaged attempt");
        Ok(Some(attempt))
    }

    pub fn remember(&self, row: &Value) -> Result<()> {
        if row["state"] == "unknown" {
            return Ok(());
        }
        // Immutable, no-clobber writes also arbitrate concurrent control
        // responses from other processes using this same private home.
        let attempt = row["attempt"].as_str().context("missing attempt")?;
        durable(&self.path.join("attempt"), attempt.as_bytes()).context("cannot bind attempt")?;
        if self.plan.project.is_some() {
            // A zero-deadline refusal must be the original result, never a
            // new release for an attempt we already saw admitted.
            durable(
                &self.path.join("deadline"),
                &serde_json::to_vec(&row["deadline"])?,
            )
            .context("conflicting admission deadline")?;
        }
        let settled = self.path.join("settled");
        if wire::terminal(row) {
            let summary = json!({
                "attempt":attempt, "digest":self.record.digest, "submission":self.record.submission,
                "state":row["state"], "outcome":row["outcome"], "deadline":row["deadline"]
            });
            let bytes = serde_json::to_vec(&summary)?;
            // Bind the winner before any destructive step, including when
            // repairing an older client's marker-before-prune crash.
            if exists(&settled)? {
                ensure!(read(&settled)? == bytes, "conflicting settlement");
            } else {
                durable(&self.path.join("settling"), &bytes).context("conflicting settlement")?;
            }
            let blobs = self.path.join("blobs");
            if let Err(e) = fs::remove_dir_all(&blobs) {
                ensure!(
                    e.kind() == ErrorKind::NotFound,
                    "cannot prune settled blobs"
                );
            }
            ensure!(!exists(&blobs)?, "incomplete blob removal");
            sync(&self.path)?;
            durable(&settled, &bytes).context("conflicting settlement")?;
        } else {
            ensure!(
                !exists(&settled)? && !exists(&self.path.join("settling"))?,
                "stale nonterminal response"
            );
        }
        Ok(())
    }
}

pub fn outstanding(state: &Path) -> Result<Value> {
    let mut jobs = Vec::new();
    for entry in fs::read_dir(state)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with("job-") {
            let job = Job::load_dir(entry.path(), None)?;
            if !exists(&job.path.join("settled"))? || exists(&job.path.join("blobs"))? {
                jobs.push(json!({
                    "submission":job.record.submission, "digest":job.record.digest,
                    "placement":job.plan.placement, "attempt":job.attempt()?,
                    "cancelRequested":job.fenced()?
                }));
            }
        }
    }
    jobs.sort_by_key(|j| j["submission"].as_str().unwrap().to_owned());
    Ok(json!({"kind":"wharfie.builder.ssh.list","schemaVersion":1,"jobs":jobs}))
}

fn count_words(root: &Path, limit: usize) -> Result<snapshot::Snapshot> {
    let snap = snapshot::capture(root, limit)?;
    snap.manifest.dispatchable()?;
    let files = &snap.manifest.files;
    ensure!(
        files["Cargo.toml"].sha256 == CARGO && files["Cargo.lock"].sha256 == LOCK,
        "SSH requires the exact locked builder-count-words Cargo files"
    );
    // Serde also accepts positional arrays for structs. The Python worker
    // requires objects for the app and any explicitly supplied target.
    let app = wire::decode(&snap.blobs[&files["src/app.json"].sha256])?;
    ensure!(
        app.is_object() && app.get("target").is_none_or(Value::is_object),
        "invalid app manifest"
    );
    Ok(snap)
}

fn capture(root: &Path, cfg: &Config) -> Result<(snapshot::Snapshot, BTreeSet<String>)> {
    let start = std::time::Instant::now();
    let limit = cfg.profile.max_bytes;
    let mut snap = match &cfg.project {
        Some(p) => snapshot::capture_marginal(root, limit, &p.manifest, &p.lock)?,
        None => count_words(root, limit)?,
    };
    let excluded = snap.manifest.redact_exclusions();
    timing::span("capture", start);
    Ok((snap, excluded))
}

pub fn current(job: &Job, root: &Path) -> bool {
    capture(root, &job.record.registration.config)
        .is_ok_and(|(s, _)| s.manifest == job.plan.manifest)
}

struct Draft {
    plan: Request,
    approval: Approval,
    blobs: std::collections::BTreeMap<String, Vec<u8>>,
    excluded: BTreeSet<String>,
}

impl Draft {
    fn new(state: &Path, root: &Path, name: &str, expires: u64) -> Result<Self> {
        check_workspace(root, state.parent().context("missing SSH home")?)?;
        let reg = registration(state, name)?;
        ensure!(
            !reg.identity.starts_with(root),
            "identity must be outside project"
        );
        let cfg = &reg.config;
        let (snap, excluded) = capture(root, cfg)?;
        let recipe = cfg.recipe();
        let plan = Request {
            recipe: recipe.check.into(),
            policy: recipe.dispatch.into(),
            seed: cfg.seed.clone(),
            placement: cfg.placement.clone(),
            profile: cfg.profile.clone(),
            project: cfg.project.clone(),
            manifest: snap.manifest,
            expires,
        };
        let approval = Approval {
            policy: recipe.approval.into(),
            registration: reg,
            digest: digest(&serde_json::to_vec(&plan)?),
            expires,
        };
        Ok(Self {
            plan,
            approval,
            blobs: snap.blobs,
            excluded,
        })
    }

    fn verify(&self, state: &Path, root: &Path, name: &str) -> Result<()> {
        let reg = &self.approval.registration;
        ensure!(
            capture(root, &reg.config)?.0.manifest == self.plan.manifest,
            "source changed"
        );
        ensure!(registration(state, name)? == *reg, "registration changed");
        Ok(())
    }
}

pub fn preview(state: &Path, root: &Path, name: &str) -> Result<Value> {
    let draft = Draft::new(state, root, name, now()? + 600)?;
    let bytes = serde_json::to_vec(&draft.approval)?;
    let id = digest(&bytes);
    draft.verify(state, root, name)?;
    ensure!(draft.plan.expires > now()?, "expired plan");
    durable(&state.join(format!("plan-{id}")), &bytes)?;
    let cfg = &draft.approval.registration.config;
    let p = &cfg.profile;
    Ok(json!({
        "kind":"wharfie.builder.ssh.plan", "schemaVersion":1, "digest":id,
        "requestDigest":draft.approval.digest, "sourceDigest":wire::source(&draft.plan)?,
        "plan":draft.plan, "localExclusions":draft.excluded, "host":cfg,
        "registrationDigest":draft.approval.registration.digest()?,
        "computeMicros":u64::from(p.max_seconds)*u64::from(p.micros_per_second)
    }))
}

fn retry(state: &Path, id: &str, draft: &mut Draft, approved: Option<&str>) -> Result<Job> {
    let job = Job::load(state, id)?;
    if approved.is_none() {
        draft.plan.expires = job.plan.expires;
    }
    ensure!(
        job.plan == draft.plan
            && job.record.registration == draft.approval.registration
            && approved.is_none_or(|a| a == job.record.plan_digest),
        "submission conflict; use a new ID for a new edit"
    );
    Ok(job)
}

/// Return true only to the single publisher of a newly staged snapshot.
pub fn prepare(
    state: &Path,
    root: &Path,
    name: &str,
    id: &str,
    approved: Option<&str>,
) -> Result<(Job, bool)> {
    identifier(id)?;
    let expires = if let Some(hash) = approved {
        let start = std::time::Instant::now();
        ensure!(valid_digest(hash), "invalid approval digest");
        let saved = read(&state.join(format!("plan-{hash}"))).context("missing SSH approval")?;
        ensure!(digest(&saved) == hash, "damaged approval");
        let expires = canonical::<Approval>(&saved)?.expires;
        timing::span("approval", start);
        expires
    } else {
        now()? + 600
    };
    let mut draft = Draft::new(state, root, name, expires)?;
    let plan_digest = digest(&serde_json::to_vec(&draft.approval)?);
    ensure!(
        approved.is_none_or(|a| a == plan_digest),
        "plan or host changed"
    );
    let path = state.join(job_name(id));
    if exists(&path)? {
        draft.verify(state, root, name)?;
        return Ok((retry(state, id, &mut draft, approved)?, false));
    }
    let time = now()?;
    ensure!(
        expires > time && expires <= time + 600,
        "expired or invalid approval"
    );
    let start = std::time::Instant::now();
    let stage = tempfile::Builder::new()
        .prefix("stage-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(state)?;
    let blobs = stage.path().join("blobs");
    fs::DirBuilder::new().mode(0o700).create(&blobs)?;
    for (hash, bytes) in &draft.blobs {
        save(&blobs.join(hash), bytes)?;
    }
    sync(&blobs)?;
    save(
        &stage.path().join("request"),
        &serde_json::to_vec(&draft.plan)?,
    )?;
    let record = Record {
        submission: id.into(),
        digest: draft.approval.digest.clone(),
        plan_digest,
        registration: draft.approval.registration.clone(),
    };
    save(&stage.path().join("record"), &serde_json::to_vec(&record)?)?;
    sync(stage.path())?;
    draft.verify(state, root, name)?;
    ensure!(expires > now()?, "expired approval");
    if let Err(e) = fs::rename(stage.path(), &path) {
        if !exists(&path)? {
            return Err(e.into());
        }
        return Ok((retry(state, id, &mut draft, approved)?, false));
    }
    sync(state)?;
    timing::span("stage", start);
    let job = Job::load(state, id)?;
    ensure!(
        job.record.plan_digest == record.plan_digest,
        "changed staged job"
    );
    Ok((job, true))
}
