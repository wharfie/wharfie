//! This executable, which is also the program of every child it starts.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rustix::{
    io::retry_on_intr,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process, kill_process_group, waitid},
};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    os::unix::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus},
    sync::{
        Mutex,
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::Duration,
};
use wharfie_app::host::MODE;

/// Device, inode, size and the time of the last change of any kind. Unlike the
/// modification time, nobody can set that back.
type FileId = (u64, u64, u64, i64, i64);

fn file_id(meta: &fs::Metadata) -> FileId {
    let changed = (meta.ctime(), meta.ctime_nsec());
    (meta.dev(), meta.ino(), meta.len(), changed.0, changed.1)
}

fn read(path: &Path) -> Result<(String, FileId)> {
    let mut file = fs::File::open(path)?;
    let before = file_id(&file.metadata()?);
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    ensure!(
        file_id(&file.metadata()?) == before,
        "{} changed while it was read",
        path.display()
    );
    Ok((URL_SAFE_NO_PAD.encode(hash.finalize()), before))
}

pub struct Program {
    path: PathBuf,
    pub digest: String,
    seen: Mutex<FileId>,
}

impl Program {
    pub fn open() -> Result<Self> {
        // Linux names the running file itself here, even once an upgrade has
        // replaced or deleted its path. macOS has no such name.
        let path = if cfg!(target_os = "linux") {
            "/proc/self/exe".into()
        } else {
            env::current_exe()?.canonicalize()?
        };
        let (digest, seen) = read(&path)?;
        Ok(Self {
            path,
            digest,
            seen: Mutex::new(seen),
        })
    }

    /// Whether a child would still run the bytes of this revision.
    pub fn check(&self) -> Result<()> {
        let mut seen = self.seen.lock().unwrap_or_else(|error| error.into_inner());
        if file_id(&self.path.metadata()?) == *seen {
            return Ok(());
        }
        let (digest, now) = read(&self.path)?;
        ensure!(
            digest == self.digest,
            "{} is no longer the program that started",
            self.path.display()
        );
        *seen = now;
        Ok(())
    }

    /// Run this program in one of the SDK's roles.
    pub fn role(&self, mode: &str) -> Command {
        let mut command = Command::new(&self.path);
        if let Some(name) = env::args_os().next() {
            command.arg0(name);
        }
        command.env(MODE, mode);
        command
    }

    pub fn spawn(&self, command: &mut Command) -> Result<Child> {
        self.check()?;
        let mut child = command.spawn().context("start this program again")?;
        // The same file before and after means that the child is that file.
        if let Err(error) = self.check() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(child)
    }
}

/// Let a child work until the limit. A group ends with its leader, which stays
/// a zombie until then so that its ID can't name another group.
pub fn supervise(
    child: &mut Child,
    limit: Duration,
    group: bool,
    deliver: impl FnOnce(),
) -> Result<ExitStatus> {
    let pid = Pid::from_child(child);
    let stop = move || {
        // A handler can leave its group, but not its process.
        let _ = kill_process(pid, Signal::KILL);
        if group {
            let _ = kill_process_group(pid, Signal::KILL);
        }
    };
    let (exited, timer) = mpsc::channel::<()>();
    let late = thread::scope(|scope| -> Result<bool> {
        let watchdog = thread::Builder::new().spawn_scoped(scope, move || {
            let late = timer.recv_timeout(limit) == Err(RecvTimeoutError::Timeout);
            if late {
                stop();
            }
            late
        })?;
        deliver();
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT;
        let _ = retry_on_intr(|| waitid(WaitId::Pid(pid), options));
        drop(exited);
        Ok(watchdog.join().unwrap_or(true))
    });
    stop();
    let status = child.wait()?;
    let late = late?;
    ensure!(
        status.success() || !late,
        "stopped after {} seconds",
        limit.as_secs()
    );
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_change_to_the_program_is_noticed_and_only_the_same_bytes_are_accepted() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("program");
        fs::write(&path, "original")?;
        let (digest, seen) = read(&path)?;
        let program = Program {
            path: path.clone(),
            digest,
            seen: Mutex::new(seen),
        };
        program.check()?;

        // Overwrite it in place, then hide that as well as anyone can.
        let modified = path.metadata()?.modified()?;
        fs::write(&path, "replaced")?;
        fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(modified)?;
        assert_eq!(path.metadata()?.modified()?, modified);
        assert!(program.check().is_err());

        // The original program under the same name is accepted again.
        let copy = directory.path().join("copy");
        fs::write(&copy, "original")?;
        fs::rename(&copy, &path)?;
        program.check()?;
        fs::remove_file(&path)?;
        assert!(program.check().is_err());
        Ok(())
    }
}
