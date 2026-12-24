use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use rustix::{
    fs::{Access, OFlags, access},
    process::geteuid,
};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, ErrorKind, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
};

const IMAGE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/node.gz"));
const SHA256: &str = env!("WHARFIE_NODE_DIGEST");

pub struct NodeImage {
    pub path: PathBuf,
    // The ordinary CLI can run without a data root. Keep its private image
    // until wait completes: unlinking at spawn races macOS code validation.
    _temporary: Option<tempfile::TempDir>,
}

pub const CACHE_ENV: &str = "WHARFIE_RUST_NODE_CACHE";

// An executable cache must not be replaceable by another user between
// verification and spawn. Walk from / down; never create the configured root
// or follow a link. Sticky /tmp is safe only with trusted existing children.
fn shared_root(root: &Path) -> Result<()> {
    ensure!(root.is_absolute(), "expected an absolute cache path");
    let uid = geteuid().as_raw();
    let mut path = PathBuf::new();
    for part in root.components() {
        ensure!(part != Component::ParentDir, "unexpected .. in cache path");
        path.push(part);
        let meta = path.symlink_metadata()?;
        ensure!(
            meta.is_dir()
                && (meta.uid() == 0 || meta.uid() == uid)
                && (meta.mode() & 0o022 == 0 || meta.mode() & 0o1000 != 0),
            "unsafe directory in cache path"
        );
        if path == root {
            ensure!(
                meta.uid() == uid && meta.mode() & 0o7777 == 0o700,
                "expected an existing user-owned 0700 cache directory"
            );
        }
    }
    Ok(())
}

fn persistent_root() -> Result<Option<PathBuf>> {
    if let Some(value) = env::var_os(CACHE_ENV) {
        let root = PathBuf::from(value);
        shared_root(&root).context(CACHE_ENV)?;
        return Ok(Some(root));
    }
    let root = env::var_os("WHARFIE_DATA_ROOT").filter(|v| !v.is_empty());
    Ok(root.map(PathBuf::from))
}

pub fn load() -> Result<NodeImage> {
    let (root, temporary) = match persistent_root()? {
        Some(root) => (root, None),
        None => {
            let dir = tempfile::tempdir()?;
            (dir.path().to_owned(), Some(dir))
        }
    };
    let path = install(&root, SHA256, env!("WHARFIE_NODE_SIZE").parse()?, IMAGE)
        .context("prepare bundled Node image")?;
    Ok(NodeImage {
        path,
        _temporary: temporary,
    })
}

/// Check that a launch can succeed, cheaply enough to run before every claim.
/// Only the digest waits for the launch itself; a missing image is installed.
pub fn preflight() -> Result<()> {
    let Some(root) = persistent_root()? else {
        return Ok(());
    };
    let size = env!("WHARFIE_NODE_SIZE").parse()?;
    ready(&root, SHA256, size, IMAGE).context("prepare bundled Node image")
}

fn ready(root: &Path, digest: &str, size: u64, compressed: &[u8]) -> Result<()> {
    let path = image_dir(root)?.join(format!("node-{digest}"));
    if !intact(&path, size)? {
        install(root, digest, size, compressed)?;
    }
    // Mode 0500 says nothing about a noexec mount or an ACL.
    access(&path, Access::EXEC_OK).with_context(|| format!("cannot execute {}", path.display()))
}

// Everything about an installed image except its contents.
fn intact(path: &Path, size: u64) -> Result<bool> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        meta.is_file() && meta.uid() == geteuid().as_raw() && meta.nlink() == 1,
        "expected a private regular Node image"
    );
    Ok(meta.len() == size && meta.mode() & 0o7777 == 0o500)
}

fn verified(path: &Path, digest: &str, size: u64) -> Result<bool> {
    if !intact(path, size)? {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()) == digest)
}

fn image_dir(root: &Path) -> Result<PathBuf> {
    let dir = root.join("rust-demo");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == geteuid().as_raw() && meta.mode() & 0o077 == 0,
        "Node image directory must be private and owned by this user"
    );
    Ok(dir)
}

fn install(root: &Path, digest: &str, size: u64, compressed: &[u8]) -> Result<PathBuf> {
    let dir = image_dir(root)?;
    let path = dir.join(format!("node-{digest}"));
    // Images are only ever published whole, by rename. A warm start needs no
    // lock, so another app's slow or stopped installer cannot hold it up.
    if verified(&path, digest, size)? {
        return Ok(path);
    }
    // One lock covers every digest because they share a staging name.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .mode(0o600)
        .open(dir.join("node.lock"))?;
    let meta = lock.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == geteuid().as_raw()
            && meta.nlink() == 1
            && meta.mode() & 0o7777 == 0o600,
        "expected a private regular Node lock"
    );
    lock.lock()?;
    // Another app may have installed this image while we waited.
    if verified(&path, digest, size)? {
        return Ok(path);
    }
    let staging = dir.join("node.installing");
    match fs::remove_file(&staging) {
        Ok(()) => (),
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staging)?;
    let mut decoder = GzDecoder::new(compressed).take(size + 1);
    ensure!(
        io::copy(&mut decoder, &mut file)? == size,
        "wrong Node image size"
    );
    file.set_permissions(fs::Permissions::from_mode(0o500))?;
    file.sync_all()?;
    drop(file);
    ensure!(
        verified(&staging, digest, size)?,
        "Node image digest mismatch"
    );
    // Never modify the executable inode of an already running worker.
    fs::rename(staging, &path)?;
    fs::File::open(dir)?.sync_all()?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, read::GzEncoder};
    use std::os::unix::fs::symlink;

    #[test]
    fn shared_cache_requires_a_private_root_and_trusted_path() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let parent = tmp.path().canonicalize()?;
        let root = parent.join("cache");
        assert!(shared_root(Path::new("cache")).is_err());
        assert!(shared_root(&root).is_err());
        fs::DirBuilder::new().mode(0o700).create(&root)?;
        shared_root(&root)?;
        symlink(&root, parent.join("link"))?;
        assert!(shared_root(&parent.join("link")).is_err());
        assert!(shared_root(&root.join("../cache")).is_err());
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755))?;
        assert!(shared_root(&root).is_err());
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o770))?;
        assert!(shared_root(&root).is_err());
        Ok(())
    }

    #[test]
    fn never_follow_or_repair_linked_locks_or_images() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let dir = root.join("rust-demo");
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let target = root.join("other");
        fs::write(&target, b"other")?;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600))?;
        let lock = dir.join("node.lock");
        symlink(&target, &lock)?;
        assert!(install(root, "digest", 0, &[]).is_err());
        fs::remove_file(&lock)?;
        for file in [lock, dir.join("node-digest")] {
            fs::hard_link(&target, &file)?;
            let error = install(root, "digest", 0, &[]).unwrap_err();
            assert!(error.to_string().contains("private regular"));
            assert_eq!(file.metadata()?.ino(), target.metadata()?.ino());
            fs::remove_file(file)?;
        }
        assert_eq!(fs::read(target)?, b"other");
        Ok(())
    }

    #[test]
    fn a_held_install_lock_cannot_delay_a_warm_start() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().to_owned();
        let bytes = b"test image";
        let size = bytes.len() as u64;
        let digest = format!("{:x}", Sha256::digest(bytes));
        let mut gzip = Vec::new();
        GzEncoder::new(&bytes[..], Compression::fast()).read_to_end(&mut gzip)?;
        // The preflight installs a missing image, then needs no source bytes.
        ready(&root, &digest, size, &gzip)?;
        ready(&root, &digest, size, &[])?;
        // Stand in for an app that is still installing a different digest.
        let lock = fs::File::options()
            .write(true)
            .open(root.join("rust-demo/node.lock"))?;
        lock.lock()?;
        let (send, done) = std::sync::mpsc::channel();
        std::thread::spawn(move || send.send(install(&root, &digest, size, &[]).is_ok()));
        assert!(done.recv_timeout(std::time::Duration::from_secs(10))?);
        Ok(())
    }

    #[test]
    fn reuses_verified_bytes_and_repairs_a_corrupt_image_atomically() -> Result<()> {
        let root = tempfile::tempdir()?;
        let bytes = b"test image";
        let digest = format!("{:x}", Sha256::digest(bytes));
        let mut gzip = Vec::new();
        GzEncoder::new(&bytes[..], Compression::fast()).read_to_end(&mut gzip)?;
        let provision = |source: &[u8]| install(root.path(), &digest, bytes.len() as u64, source);
        let dir = root.path().join("rust-demo");
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        fs::write(dir.join("node.installing"), b"interrupted")?;
        let path = provision(&gzip)?;
        assert_eq!(fs::read(&path)?, bytes);
        // A warm hit needs no bytes from the compressed source.
        assert_eq!(provision(&[])?, path);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        fs::write(&path, b"bad! image")?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o500))?;
        let old_inode = fs::File::open(&path)?;
        assert_eq!(provision(&gzip)?, path);
        assert_ne!(old_inode.metadata()?.ino(), path.metadata()?.ino());
        assert_eq!(fs::read(&path)?, bytes);
        let target = root.path().join("other");
        fs::rename(&path, &target)?;
        symlink(&target, &path)?;
        assert!(provision(&gzip).is_err());
        assert_eq!(fs::read(target)?, bytes);
        Ok(())
    }
}
