//! Private, immutable programs and the receipt for one login job. Never
//! derive a command to run from the contents of a directory that the service
//! manager reads.
use super::{Job, State};
use crate::{
    Host, Identity, ledger,
    service::{self, Manager},
};
use anyhow::{Context, Result, ensure};
use rustix::fs::{Mode, OFlags, open};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Permissions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub(super) struct Files {
    pub root: PathBuf,
    pub label: String,
    /// The LaunchAgent or unit file. Its name is all that a manager calls it.
    pub path: PathBuf,
    manager: Manager,
    app: String,
    dir: PathBuf,
    _lock: InstallLock,
}

struct InstallLock(File);

impl Drop for InstallLock {
    fn drop(&mut self) {
        // A concurrent fork can retain a duplicate until exec. Closing just
        // our fd would then leave the next installer spuriously locked out.
        let _ = self.0.unlock();
    }
}

#[test]
fn a_duplicate_descriptor_does_not_extend_an_installation() -> Result<()> {
    let home = tempfile::tempdir()?;
    let root = tempfile::tempdir()?;
    fs::set_permissions(root.path(), Permissions::from_mode(0o700))?;
    let open = || Files::open(home.path(), root.path(), "demo", Manager::Launchd);
    let files = open()?;
    let _inherited = files._lock.0.try_clone()?;
    assert!(open().is_err());
    drop(files);
    open()?;
    Ok(())
}

fn directory(path: &Path, private: bool) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir()
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & if private { 0o077 } else { 0o022 } == 0,
        "expected a safe, user-owned directory that no one else can {}: {}",
        if private { "enter" } else { "write to" },
        path.display()
    );
    Ok(())
}

fn subdir(parent: &Path, name: &str, private: bool) -> Result<PathBuf> {
    let path = parent.join(name);
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&path) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(e.into());
        }
    } else {
        File::open(parent)?.sync_all()?;
    }
    directory(&path, private)?;
    Ok(path)
}

fn checked(file: File, private: bool) -> Result<File> {
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & if private { 0o077 } else { 0o022 } == 0,
        "expected a regular user-owned service file without links or unsafe permissions"
    );
    Ok(file)
}

fn read(path: &Path, private: bool) -> Result<Option<File>> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    match open(path, flags, Mode::empty()) {
        Err(rustix::io::Errno::NOENT) => Ok(None),
        fd => Ok(Some(checked(File::from(fd?), private)?)),
    }
}

pub(super) fn digest(mut file: File) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn publish(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let dir = path.parent().context("missing service directory")?;
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    if replace {
        tmp.persist(path)?;
    } else {
        tmp.persist_noclobber(path)?;
    }
    File::open(dir)?.sync_all()?;
    Ok(())
}

impl Files {
    /// The layout is fixed below the home directory. If it followed a variable
    /// like XDG_CONFIG_HOME, another shell could miss the receipt and lock.
    pub fn open(home: &Path, root: &Path, app: &str, manager: Manager) -> Result<Self> {
        ensure!(wharfie_app::host::logical_id(app), "invalid application ID");
        let root = root
            .canonicalize()
            .with_context(|| format!("create a private data root first: {}", root.display()))?;
        directory(&root, true)?;
        let home = home.canonicalize()?;
        directory(&home, false)?;
        let label = format!("io.wharfie.{app}");
        let (definitions, extension, copies) = match manager {
            Manager::Launchd => (
                &["Library", "LaunchAgents"][..],
                "plist",
                &["Library", "Application Support", "Wharfie"][..],
            ),
            Manager::Systemd => (
                &[".config", "systemd", "user"][..],
                "service",
                &[".local", "share", "wharfie"][..],
            ),
        };
        let shared = |path: &[&str]| {
            path.iter()
                .try_fold(home.clone(), |dir, name| subdir(&dir, name, false))
        };
        let definitions = shared(definitions)?;
        let dir = subdir(&shared(copies)?, &label, true)?;
        let flags =
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let lock = checked(
            File::from(open(
                dir.join("install.lock"),
                flags,
                Mode::RUSR | Mode::WUSR,
            )?),
            true,
        )?;
        lock.try_lock()
            .context("another installer owns this login job")?;
        Ok(Self {
            root,
            path: definitions.join(format!("{label}.{extension}")),
            label,
            manager,
            app: app.into(),
            dir,
            _lock: InstallLock(lock),
        })
    }

    pub fn load(&self) -> Result<State> {
        let Some(file) = read(&self.dir.join("state.json"), true)? else {
            return Ok(State::default());
        };
        let state: State = serde_json::from_reader(file)?;
        ensure!(
            state.root == self.root && state.label == self.label,
            "login job belongs to another app or WHARFIE_DATA_ROOT"
        );
        Ok(state)
    }

    pub fn save(&self, state: &State) -> Result<()> {
        let path = self.dir.join("state.json");
        if state.current.is_none() && state.pending.is_none() {
            fs::remove_file(path)?;
            File::open(&self.dir)?.sync_all()?;
            return Ok(());
        }
        publish(&path, &serde_json::to_vec(state)?, true)
    }

    /// What the service manager can read, if anything.
    pub fn published(&self) -> Result<Option<String>> {
        read(&self.path, false)?
            .map(|file| Ok(io::read_to_string(file.take(1024 * 1024 + 1))?))
            .transpose()
    }

    pub fn require(&self, job: Option<&Job>) -> Result<()> {
        ensure!(
            self.published()?.as_deref() == job.map(|job| job.definition.as_str()),
            "missing, modified or unmanaged {}; inspect {} before proceeding",
            self.manager.definition(),
            self.path.display()
        );
        Ok(())
    }

    pub fn remove(&self, job: &Job) -> Result<()> {
        self.require(Some(job))?;
        fs::remove_file(&self.path)?;
        File::open(self.path.parent().unwrap())?.sync_all()?;
        Ok(())
    }

    pub fn restore(&self, job: &Job) -> Result<()> {
        self.verify(job)?;
        if self.published()?.is_none() {
            publish(&self.path, job.definition.as_bytes(), false)?;
        }
        self.require(Some(job))
    }

    pub fn copy_path(&self, revision: &str) -> Result<PathBuf> {
        ensure!(
            revision.starts_with("wrv1_")
                && revision
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')),
            "invalid login worker revision"
        );
        Ok(self.dir.join(revision))
    }

    pub fn stage(
        &self,
        source: &Path,
        revision: &str,
        hash: &str,
        check: impl FnOnce() -> Result<()>,
    ) -> Result<PathBuf> {
        let path = self.copy_path(revision)?;
        if read(&path, true)?.is_none() {
            let mut tmp = NamedTempFile::new_in(&self.dir)?;
            io::copy(&mut File::open(source)?, &mut tmp)?;
            tmp.as_file()
                .set_permissions(Permissions::from_mode(0o700))?;
            tmp.as_file().sync_all()?;
            ensure!(
                digest(tmp.reopen()?)? == hash,
                "executable changed during copy"
            );
            // A rebuild during staging must never occupy the immutable name
            // reserved for the executable that started the installer.
            check()?;
            tmp.persist_noclobber(&path)?;
            File::open(&self.dir)?.sync_all()?;
        } else {
            check()?;
        }
        ensure!(
            digest(read(&path, true)?.context("missing worker copy")?)? == hash,
            "stored worker copy changed"
        );
        Ok(path)
    }

    pub fn candidate(&self, host: &dyn Host, source: &Path) -> Result<Job> {
        let revision = host.identity().revision_id;
        let health = host.health(&self.root);
        ensure!(
            health.program_intact != Some(false),
            "installer executable changed"
        );
        ensure!(health.disk_space_ok != Some(false), "low disk space");
        ensure!(
            health.missing_environment.is_empty(),
            "set or repair settings for doctor: {}",
            health.missing_environment.join(", ")
        );
        // Its worker would refuse to start, but only after the handoff.
        let mut tools = host.tools(&self.root, false);
        tools.retain(|tool| !tool.ok());
        ensure!(
            tools.is_empty(),
            "run `wharfie tools install` with this executable first: {}",
            tools
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
        let digest = digest(File::open(source)?)?;
        let program = self.stage(source, &revision, &digest, || {
            ensure!(
                host.health(&self.root).program_intact != Some(false),
                "installer executable changed"
            );
            Ok(())
        })?;
        let definition = service::render(host, &self.root, &program, self.manager)?;
        ensure!(
            definition.len() <= 1024 * 1024,
            "{} too large",
            self.manager.definition()
        );
        Ok(Job {
            revision,
            program,
            digest,
            definition,
        })
    }

    pub fn verify(&self, job: &Job) -> Result<()> {
        let copy = self.copy_path(&job.revision)?;
        let file = read(&copy, true)?.context("missing saved executable")?;
        ensure!(
            file.metadata()?.mode() & 0o100 != 0 && digest(file)? == job.digest,
            "saved executable is damaged"
        );
        if job.program != copy {
            ensure!(
                digest(File::open(&job.program)?)? == job.digest,
                "adopted executable changed"
            );
        }
        self.check_definition(job)
    }

    pub fn check_definition(&self, job: &Job) -> Result<()> {
        let id = Identity {
            app_id: self.app.clone(),
            revision_id: job.revision.clone(),
        };
        ensure!(
            self.manager
                .describes(&job.definition, &id, &job.program, &self.root)?,
            "wrong {} identity, executable, revision or data root",
            self.manager.definition()
        );
        Ok(())
    }

    pub fn ready(&self, app: &str, pid: u32, epoch: i64, legacy: bool) -> Result<bool> {
        let path = ledger::database_path_for(&self.root, app)?.with_extension("service.lock");
        let Some(file) = read(&path, true)? else {
            return Ok(false);
        };
        if !matches!(file.try_lock_shared(), Err(fs::TryLockError::WouldBlock)) {
            return Ok(false);
        }
        // Pre-installer workers held the same private lock but wrote nothing.
        // A nonempty witness must always agree, even during explicit adoption.
        let receipt = io::read_to_string(file.take(80))?;
        Ok((legacy && receipt.is_empty()) || receipt == format!("{pid} {epoch}\n"))
    }
}
