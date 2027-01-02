//! This executable, which is also the program of every child it starts.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rustix::{
    io::{Errno, retry_on_intr},
    process::{
        Pid, Signal, WaitId, WaitIdOptions, WaitOptions, getpid, kill_process, kill_process_group,
        test_kill_process, test_kill_process_group, waitid, waitpgid,
    },
};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    os::unix::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus},
    sync::{
        Mutex,
        mpsc::{self, Receiver, RecvTimeoutError},
    },
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::MODE;

/// Device, inode, size and the time of the last change of any kind. Unlike the
/// modification time, nobody can set that back.
pub type FileId = (u64, u64, u64, i64, i64);

pub fn file_id(meta: &fs::Metadata) -> FileId {
    let changed = (meta.ctime(), meta.ctime_nsec());
    (meta.dev(), meta.ino(), meta.len(), changed.0, changed.1)
}

fn read(path: &Path) -> Result<(String, FileId)> {
    // A new link or attribute counts as a change too, so look again.
    for _ in 0..5 {
        let mut file = fs::File::open(path)?;
        let before = file_id(&file.metadata()?);
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash)?;
        if file_id(&file.metadata()?) == before {
            return Ok((URL_SAFE_NO_PAD.encode(hash.finalize()), before));
        }
    }
    bail!("{} keeps changing", path.display())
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
        Self::at(path)
    }

    pub(super) fn at(path: PathBuf) -> Result<Self> {
        let (digest, seen) = read(&path)?;
        Ok(Self {
            path,
            digest,
            seen: Mutex::new(seen),
        })
    }

    /// Find the file that a child would run now. It must still hold the bytes
    /// of this revision.
    pub fn check(&self) -> Result<FileId> {
        let mut seen = self.seen.lock().unwrap_or_else(|error| error.into_inner());
        if file_id(&self.path.metadata()?) == *seen {
            return Ok(*seen);
        }
        let (digest, now) = read(&self.path)?;
        ensure!(
            digest == self.digest,
            "{} is no longer the program that started",
            self.path.display()
        );
        *seen = now;
        Ok(now)
    }

    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.path);
        if let Some(name) = env::args_os().next() {
            command.arg0(name);
        }
        command
    }

    /// Run this program in one of the SDK's roles.
    pub fn role(&self, mode: &str) -> Command {
        let mut command = self.command();
        command.env(MODE, mode);
        command
    }

    /// Start one of those roles from a file that was just checked. Another
    /// file can run until this returns an error, so a child must wait for its
    /// input before it does anything.
    pub fn spawn(&self, command: &mut Command, file: FileId) -> Result<Child> {
        let mut child = command.spawn().context("start this program again")?;
        // The same file before and after means that the child is that file.
        if !self.path.metadata().is_ok_and(|now| file_id(&now) == file) {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{} changed while it was started", self.path.display());
        }
        Ok(child)
    }
}

/// Give a child a fixed time.
pub fn limit(limit: Duration) -> impl FnOnce(&Receiver<()>) -> Option<String> + Send {
    move |exited| {
        let late = exited.recv_timeout(limit) == Err(RecvTimeoutError::Timeout);
        late.then(|| format!("stopped after {} seconds", limit.as_secs()))
    }
}

/// Let a child work until it exits or `watch` gives a reason to stop it. A
/// group ends with its leader, which stays a zombie until then so that its ID
/// can't name another group.
pub fn supervise(
    child: &mut Child,
    group: bool,
    watch: impl FnOnce(&Receiver<()>) -> Option<String> + Send,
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
    let (exited, exit) = mpsc::channel::<()>();
    let stopped = thread::scope(|scope| -> Result<Option<String>> {
        let watchdog = thread::Builder::new().spawn_scoped(scope, move || {
            let reason = watch(&exit);
            if reason.is_some() {
                stop();
            }
            reason
        })?;
        deliver();
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT;
        let _ = retry_on_intr(|| waitid(WaitId::Pid(pid), options));
        drop(exited);
        let failed = |_| Some("nothing limited its time".into());
        Ok(watchdog.join().unwrap_or_else(failed))
    });
    stop();
    let status = child.wait()?;
    match stopped? {
        Some(reason) if !status.success() => bail!(reason),
        _ => Ok(status),
    }
}

/// A killed process can take a while to end, for example if it waits for a
/// disk. Until all of them have, the next writer could overlap with this one,
/// so there is no outcome. The leader must already have been waited for.
pub fn confirm_exit(group: Pid, patience: Duration) -> Result<()> {
    let started = Instant::now();
    loop {
        // In a container this can be the process that inherits orphans.
        if getpid().is_init() {
            while matches!(waitpgid(group, WaitOptions::NOHANG), Ok(Some(_))) {}
        }
        // macOS can also refuse the signal while the last of them is ending.
        if test_kill_process_group(group) == Err(Errno::SRCH) || only_zombies(group) {
            return Ok(());
        }
        ensure!(
            started.elapsed() < patience,
            "something that it started did not end within {} seconds",
            patience.as_secs()
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(all(feature = "portable", target_os = "linux"))]
pub(super) struct Reaped {
    pub status: ExitStatus,
    pub alone: bool,
    pub timely: bool,
}

/// The portable guard is a subreaper outside the group. Keep the leader
/// waitable until signalling is over. An expired observation can never
/// settle, but is not permission to stop at the first empty waitpid.
#[cfg(all(feature = "portable", target_os = "linux"))]
pub(super) fn reap_group(child: &mut Child, deadline: Instant) -> Result<Reaped> {
    let group = Pid::from_child(child);
    let _ = kill_process_group(group, Signal::KILL);
    let _ = child.kill();
    let mut cleanup = None;
    let mut wait = || -> Result<()> {
        let now = Instant::now();
        if now >= deadline {
            // A single cleanup-only sweep, shared by leader and adoptees.
            let until = cleanup.get_or_insert(now + super::watch::GRACE);
            ensure!(now < *until, "incomplete group reap");
        }
        thread::sleep(Duration::from_millis(2));
        Ok(())
    };
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        wait()?;
    };
    let mut alone = true;
    loop {
        match retry_on_intr(|| waitpgid(group, WaitOptions::NOHANG)) {
            Err(Errno::CHILD) if test_kill_process_group(group) == Err(Errno::SRCH) => break,
            Err(Errno::CHILD) | Ok(None) => wait()?,
            Err(error) => return Err(error.into()),
            Ok(Some(_)) => alone = false,
        }
    }
    Ok(Reaped {
        status,
        alone,
        timely: Instant::now() < deadline,
    })
}

/// Whether Linux lists only zombies in this group. They can't do anything any
/// more, but a container's first process may never wait for them.
fn only_zombies(group: Pid) -> bool {
    let group = group.to_string();
    let mut found = false;
    for entry in fs::read_dir("/proc").into_iter().flatten().flatten() {
        if let Some((member, zombie)) = stat(&entry.path())
            && member == group
        {
            if !zombie {
                return false;
            }
            found = true;
        }
    }
    found
}

/// The group of a process on Linux, and whether it is only a zombie.
fn stat(process: &Path) -> Option<(String, bool)> {
    // `ID (NAME) STATE PARENT GROUP …`, with anything in the name.
    let stat = fs::read(process.join("stat")).ok()?;
    let stat = String::from_utf8_lossy(&stat);
    let stat: Vec<_> = stat.rsplit_once(") ")?.1.split(' ').collect();
    // A process whose first thread has ended looks the same, except that it
    // has other threads.
    let zombie = stat[0] == "Z" && stat.get(17) == Some(&"1");
    Some((stat.get(2)?.to_string(), zombie))
}

/// Whether a process whose ID can't have been reused still does anything.
pub fn running(process: Pid) -> bool {
    let entry = Path::new("/proc").join(process.to_string());
    test_kill_process(process) != Err(Errno::SRCH)
        && !stat(&entry).is_some_and(|(_, zombie)| zombie)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(feature = "portable", target_os = "linux"))]
    #[test]
    fn a_reaped_helper_still_prevents_clean_portable_settlement() -> Result<()> {
        let mut leader = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()?;
        let group = Pid::from_child(&leader);
        let mut helper = Command::new("/bin/sleep")
            .arg("30")
            .process_group(leader.id().try_into()?)
            .spawn()?;
        let group_exit = reap_group(&mut leader, Instant::now() + Duration::from_secs(5))?;
        assert!(!group_exit.alone && group_exit.timely);
        assert_eq!(test_kill_process_group(group), Err(Errno::SRCH));
        // waitpgid consumed this child's actual exit, not just its leader's.
        assert_eq!(
            helper.wait().unwrap_err().raw_os_error(),
            Some(libc::ECHILD)
        );
        Ok(())
    }

    #[cfg(all(feature = "portable", target_os = "linux"))]
    #[test]
    fn expired_supervision_still_reaps_a_live_leader_and_its_helper() -> Result<()> {
        let mut leader = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()?;
        let group = Pid::from_child(&leader);
        let mut helper = Command::new("/bin/sleep")
            .arg("30")
            .process_group(leader.id().try_into()?)
            .spawn()?;
        let exit = reap_group(&mut leader, Instant::now())?;
        assert!(!exit.timely && !exit.alone && !exit.status.success());
        assert_eq!(test_kill_process_group(group), Err(Errno::SRCH));
        assert_eq!(test_kill_process(group), Err(Errno::SRCH));
        assert_eq!(
            helper.wait().unwrap_err().raw_os_error(),
            Some(libc::ECHILD)
        );
        Ok(())
    }

    #[test]
    fn a_group_has_ended_only_once_all_of_it_has() -> Result<()> {
        let sleep = |group: i32| {
            let mut sleep = Command::new("/bin/sleep");
            sleep.arg("30").process_group(group).spawn()
        };
        let mut leader = sleep(0)?;
        let group = Pid::from_child(&leader);
        let mut member = sleep(leader.id().try_into()?)?;
        leader.kill()?;
        leader.wait()?;
        assert!(confirm_exit(group, Duration::from_millis(50)).is_err());
        kill_process_group(group, Signal::KILL)?;
        if cfg!(target_os = "linux") {
            // Nobody has waited for the other one yet.
            confirm_exit(group, Duration::from_secs(5))?;
            assert!(only_zombies(group));
        }
        member.wait()?;
        confirm_exit(group, Duration::from_secs(5))
    }

    #[test]
    fn any_change_to_the_program_is_noticed_and_only_the_same_bytes_are_accepted() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("program");
        fs::write(&path, "original")?;
        let program = Program::at(path.clone())?;
        program.check()?;

        // Overwrite it in place, then hide that as well as anyone can. Linux
        // may count the time in ticks of up to 10 ms.
        thread::sleep(Duration::from_millis(20));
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
