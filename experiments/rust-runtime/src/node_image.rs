use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use rustix::process::geteuid;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, ErrorKind, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

const IMAGE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/node.gz"));
const SHA256: &str = env!("WHARFIE_NODE_DIGEST");

pub struct NodeImage {
    pub path: PathBuf,
    // The ordinary CLI can run without a data root. Keep its private image
    // until wait completes: unlinking at spawn races macOS code validation.
    _temporary: Option<tempfile::TempDir>,
}

pub fn load() -> Result<NodeImage> {
    let (root, temporary) = match env::var_os("WHARFIE_DATA_ROOT").filter(|v| !v.is_empty()) {
        Some(root) => (PathBuf::from(root), None),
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

fn verified(path: &Path, digest: &str, size: u64) -> Result<bool> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        meta.is_file() && meta.uid() == geteuid().as_raw() && meta.nlink() == 1,
        "expected a private regular Node image"
    );
    if meta.len() != size || meta.mode() & 0o7777 != 0o500 {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()) == digest)
}

fn install(root: &Path, digest: &str, size: u64, compressed: &[u8]) -> Result<PathBuf> {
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

    // Serialize cold starts. An OS file lock dies with the process; an
    // interrupted install leaves at most one non-authoritative staging file.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join("node.lock"))?;
    lock.lock()?;
    let path = dir.join(format!("node-{digest}"));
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
