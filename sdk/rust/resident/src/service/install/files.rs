//! Private, immutable programs and the receipt for one GUI label. Never
//! derive a command to run from the contents of a LaunchAgents directory.
use super::{Job, State};
use crate::{Host, ledger, service};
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
    pub plist: PathBuf,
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
    let open = || Files::open(home.path(), root.path(), "demo");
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
        "expected a safe, user-owned directory: {}",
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
    pub fn open(home: &Path, root: &Path, app: &str) -> Result<Self> {
        ensure!(wharfie_app::host::logical_id(app), "invalid application ID");
        let root = root
            .canonicalize()
            .context("create a private data root first")?;
        directory(&root, true)?;
        let home = home.canonicalize()?;
        directory(&home, false)?;
        let label = format!("io.wharfie.{app}");
        let library = subdir(&home, "Library", false)?;
        let agents = subdir(&library, "LaunchAgents", false)?;
        let support = subdir(&library, "Application Support", false)?;
        let dir = subdir(&subdir(&support, "Wharfie", false)?, &label, true)?;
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
            plist: agents.join(format!("{label}.plist")),
            label,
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

    pub fn plist(&self) -> Result<Option<String>> {
        read(&self.plist, false)?
            .map(|file| Ok(io::read_to_string(file.take(1024 * 1024 + 1))?))
            .transpose()
    }

    pub fn require(&self, job: Option<&Job>) -> Result<()> {
        ensure!(
            self.plist()?.as_deref() == job.map(|job| job.definition.as_str()),
            "missing, modified or unmanaged LaunchAgent; inspect the plist before proceeding"
        );
        Ok(())
    }

    pub fn remove(&self, job: &Job) -> Result<()> {
        self.require(Some(job))?;
        fs::remove_file(&self.plist)?;
        File::open(self.plist.parent().unwrap())?.sync_all()?;
        Ok(())
    }

    pub fn restore(&self, job: &Job) -> Result<()> {
        self.verify(job)?;
        if self.plist()?.is_none() {
            publish(&self.plist, job.definition.as_bytes(), false)?;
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
            "set required settings for doctor: {}",
            health.missing_environment.join(", ")
        );
        let digest = digest(File::open(source)?)?;
        let program = self.stage(source, &revision, &digest, || {
            ensure!(
                host.health(&self.root).program_intact != Some(false),
                "installer executable changed"
            );
            Ok(())
        })?;
        let definition = service::render(host, &self.root, &program, service::Manager::Launchd)?;
        ensure!(definition.len() <= 1024 * 1024, "LaunchAgent too large");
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
        let xml = |path: &Path| service::xml_text(&path.to_string_lossy());
        let definition = &job.definition;
        ensure!(
            definition.contains(&format!("<key>Label</key><string>{}</string>", self.label))
                && definition.contains(&format!(
                    "<string>{}</string>\n        <string>wharfie</string>",
                    xml(&job.program)
                ))
                && definition.contains(&format!(
                    "<string>--revision</string>\n        <string>{}</string>",
                    job.revision
                ))
                && definition.contains(&format!(
                    "<key>WHARFIE_DATA_ROOT</key><string>{}</string>",
                    xml(&self.root)
                )),
            "wrong LaunchAgent identity, executable, revision or data root"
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
