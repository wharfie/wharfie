//! Pin the descriptor out of band. The path is a locator, never the
//! executable authority. Even a rename back to the old name during exec
//! cannot change the content of a sealed executable.
use super::{Refusal, codec, descriptor::Descriptor};
use crate::native::program::{FileId, file_id};
use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{
        CWD, MemfdFlags, Mode, OFlags, ResolveFlags, SealFlags, fcntl_add_seals, memfd_create,
        openat2,
    },
    process::geteuid,
};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{File, Metadata},
    io::{self, Read, Seek},
    os::{
        fd::AsRawFd,
        unix::{fs::MetadataExt, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::Command,
};
use wharfie_app::host::{MAX_BYTES, MODE};

pub const DESCRIPTOR: &str = "WHARFIE_PORTABLE_DESCRIPTOR";
pub const PIN: &str = "WHARFIE_PORTABLE_DESCRIPTOR_SHA256";

pub fn open(path: &Path) -> Result<File> {
    open_with(path, OFlags::NONBLOCK)
}

fn open_with(path: &Path, flags: OFlags) -> Result<File> {
    ensure!(path.is_absolute(), "absolute path required");
    let fd = openat2(
        CWD,
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | flags,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )
    .map_err(io::Error::from)?;
    let file = File::from(fd);
    ensure!(
        file.metadata()?.uid() == geteuid().as_raw(),
        "foreign owner"
    );
    Ok(file)
}

pub fn private(path: &Path) -> Result<File> {
    let dir = open_with(path, OFlags::DIRECTORY)?;
    let meta = dir.metadata()?;
    ensure!(
        meta.is_dir() && meta.mode() & 0o777 == 0o700,
        "private directory required"
    );
    Ok(dir)
}

fn regular(meta: &Metadata, executable: bool) -> Result<FileId> {
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.mode() & 0o6022 == 0
            && (!executable || meta.mode() & 0o100 != 0),
        "invalid staged file"
    );
    Ok(file_id(meta))
}

// A missing/replaced stage member breaks the pin. Failing to allocate a
// descriptor or read the device is not evidence that the bytes changed.
fn stage_error(error: anyhow::Error) -> anyhow::Error {
    if error.is::<Refusal>() {
        return error;
    }
    let unavailable = error.downcast_ref::<io::Error>().is_some_and(|e| {
        !matches!(
            e.raw_os_error(),
            Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP | libc::EISDIR)
        ) && e.kind() != io::ErrorKind::UnexpectedEof
    });
    error.context(if unavailable {
        Refusal::Io
    } else {
        Refusal::Integrity
    })
}

pub fn checksum(mut file: File) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

pub struct Stage {
    pub descriptor: Descriptor,
    pub path: PathBuf,
    pub pin: String,
    files: [FileId; 3],
    executable: File,
}

impl Stage {
    pub fn resolve(engine: bool) -> Result<Self> {
        let pin = env::var(PIN).context(Refusal::Integrity)?;
        ensure!(
            pin.len() == 64
                && pin
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            Refusal::Integrity
        );
        let path = PathBuf::from(env::var_os(DESCRIPTOR).context(Refusal::Descriptor)?);
        ensure!(
            path.file_name().is_some_and(|n| n == "descriptor.json"),
            Refusal::Descriptor
        );
        let dir = path.parent().context(Refusal::Descriptor)?;
        private(dir).map_err(stage_error)?;
        let descriptor = open(&path).map_err(stage_error)?;
        let initial = regular(&descriptor.metadata()?, false).context(Refusal::Integrity)?;
        if !(1..=MAX_BYTES as u64).contains(&initial.2) {
            ensure!(checksum(descriptor)? == pin, Refusal::Integrity);
            return Err(Refusal::Descriptor.into());
        }
        let mut bytes = Vec::new();
        descriptor
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(codec::sha(&bytes) == pin, Refusal::Integrity);
        let descriptor = Descriptor::new(&bytes)?;
        ensure!(descriptor.document["engine"] == "rust", Refusal::Integrity);
        let payload = |name: &str| -> Result<(File, FileId)> {
            let file = open(&dir.join(name))?;
            let meta = regular(&file.metadata()?, true)?;
            ensure!(
                descriptor.document["payloads"][name]["bytes"] == meta.2,
                "changed length"
            );
            Ok((file, meta))
        };
        let (resident, resident_id) = payload("engine").map_err(stage_error)?;
        if engine {
            ensure!(
                resident_id == file_id(&File::open("/proc/self/exe")?.metadata()?),
                Refusal::Integrity
            );
        }
        ensure!(
            descriptor.document["payloads"]["engine"]["sha256"] == checksum(resident)?,
            Refusal::Integrity
        );
        let (handler, handler_id) = payload("handler").map_err(stage_error)?;
        let mut executable = File::from(memfd_create(
            "handler",
            MemfdFlags::ALLOW_SEALING | MemfdFlags::CLOEXEC,
        )?);
        io::copy(&mut handler.take(handler_id.2 + 1), &mut executable)?;
        fcntl_add_seals(
            &executable,
            SealFlags::WRITE | SealFlags::SHRINK | SealFlags::GROW | SealFlags::SEAL,
        )?;
        executable.rewind()?;
        ensure!(
            executable.metadata()?.len() == handler_id.2
                && descriptor.document["payloads"]["handler"]["sha256"]
                    == checksum(executable.try_clone()?)?,
            Refusal::Integrity
        );
        let stage = Self {
            descriptor,
            path,
            pin,
            files: [initial, resident_id, handler_id],
            executable,
        };
        stage.recheck()?;
        Ok(stage)
    }

    pub fn recheck(&self) -> Result<()> {
        let dir = self.path.parent().context(Refusal::Integrity)?;
        private(dir).map_err(stage_error)?;
        for (name, before) in ["descriptor.json", "engine", "handler"]
            .iter()
            .zip(self.files)
        {
            let file = open(&dir.join(name)).map_err(stage_error)?;
            ensure!(file_id(&file.metadata()?) == before, Refusal::Integrity);
        }
        Ok(())
    }

    pub fn command(&self, mode: &str) -> Result<Command> {
        self.recheck()?;
        let mut cmd = Command::new(format!("/proc/self/fd/{}", self.executable.as_raw_fd()));
        cmd.arg0(self.path.with_file_name("handler"))
            .env_clear()
            .env(MODE, mode);
        Ok(cmd)
    }
}
