//! Application-owned databases. Only the executable supplies filesystem paths;
//! archive paths are assertions about the ordered sections, never instructions.
use super::{Layout, configure_writer, database_size, snapshot, sync_dir};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{
    collections::HashSet,
    fs, io,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_DATABASES: usize = 16;
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Section {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

// Omission means v1. An explicitly empty list belongs to neither version.
pub(super) fn read_sections<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<Section>, D::Error> {
    let sections = Vec::<Section>::deserialize(d)?;
    if !(1..=MAX_DATABASES).contains(&sections.len()) {
        return Err(D::Error::custom("invalid SQLite section count"));
    }
    Ok(sections)
}

pub(crate) fn validate_paths(paths: &[String]) -> Result<()> {
    ensure!(
        paths.len() <= MAX_DATABASES,
        "backup.sqlite accepts at most {MAX_DATABASES} databases"
    );
    let mut files = HashSet::new();
    for path in paths {
        // Split the raw spelling: Path::components would silently normalize
        // repeated separators and interior ".". Reserve sidecar directories too.
        let folded = path.to_ascii_lowercase();
        ensure!(
            path.len() <= 240
                && folded.split('/').count() <= 16
                && !Layout::ALL
                    .iter()
                    .any(|store| folded.split('/').next() == Some(store.name()))
                && folded.split('/').all(|part| {
                    part.as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                        && part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                        && !SIDECARS.iter().any(|suffix| part.ends_with(suffix))
                }),
            "invalid or reserved backup.sqlite path: {path:?}"
        );
        ensure!(files.insert(folded), "duplicate backup.sqlite path: {path}");
    }
    for file in &files {
        for (i, _) in file.match_indices('/') {
            ensure!(
                !files.contains(&file[..i]),
                "backup.sqlite file is also a directory: {file}"
            );
        }
    }
    Ok(())
}

type FileId = (u64, u64);

// Inspect the entire set *before* opening any SQLite connection: SQLite may
// recover a journal or create a WAL index even on a logical read. Never open
// and close a raw descriptor on a live DB (it could release SQLite's locks).
pub(super) fn inspect(
    root: &Path,
    control: &Path,
    app: &str,
    paths: &[String],
) -> Result<Vec<FileId>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let device = fs::metadata(root)?.dev();
    let mut seen = HashSet::new();
    let mut mains = Vec::new();
    let mut check = |path: &Path, optional: bool| -> Result<()> {
        for suffix in std::iter::once("").chain(SIDECARS) {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            let meta = match fs::symlink_metadata(&name) {
                Err(e)
                    if e.kind() == io::ErrorKind::NotFound && (optional || !suffix.is_empty()) =>
                {
                    continue;
                }
                result => result.with_context(|| format!("inspect SQLite file {name:?}"))?,
            };
            let id = (meta.dev(), meta.ino());
            ensure!(
                meta.is_file() && meta.nlink() == 1 && meta.dev() == device && seen.insert(id),
                "expected distinct, single-link regular SQLite files under the data root: {name:?}"
            );
            if suffix.is_empty() {
                // SQLite would accept a zero-byte placeholder as a new
                // database and may even leave a journal beside it.
                ensure!(optional || meta.len() > 0, "empty SQLite file: {name:?}");
                mains.push(id);
            }
        }
        Ok(())
    };
    check(control, false)?;
    check(
        &control.with_file_name(format!("state-{app}.sqlite3")),
        true,
    )?;
    for relative in paths {
        let mut path = root.to_owned();
        let mut parts = relative.split('/').peekable();
        while let Some(part) = parts.next() {
            path.push(part);
            if parts.peek().is_some() {
                let meta = fs::symlink_metadata(&path).with_context(|| {
                    format!("inspect backup.sqlite directory {}", path.display())
                })?;
                ensure!(
                    meta.is_dir() && meta.dev() == device,
                    "invalid backup.sqlite directory: {path:?}"
                );
            }
        }
        check(&path, false)?;
    }
    Ok(mains)
}

fn verify(db: &Connection, size: u64) -> Result<()> {
    ensure!(
        size > 0 && database_size(db)? == size,
        "invalid SQLite database size"
    );
    let result: String = db.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))?;
    ensure!(result == "ok", "SQLite integrity check failed");
    let mut fk = db.prepare("PRAGMA foreign_key_check")?;
    ensure!(
        fk.query([])?.next()?.is_none(),
        "SQLite foreign key check failed"
    );
    Ok(())
}

// Closing the connection rolls back the write-free BEGIN IMMEDIATE. Keep the
// entire vector alive until *all* snapshots (including Wharfie's) are done.
pub(super) struct Locked {
    db: Connection,
    source: PathBuf,
    pub size: u64,
}

impl Locked {
    pub fn open(source: PathBuf) -> Result<Self> {
        let db = Connection::open_with_flags(
            &source,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        ensure!(!db.is_readonly("main")?, "SQLite database is read-only");
        db.busy_timeout(Duration::from_millis(250))?;
        configure_writer(&db)?;
        db.execute_batch("BEGIN IMMEDIATE")
            .context("could not acquire SQLite writer lock")?;
        let size = database_size(&db)?;
        Ok(Self { db, source, size })
    }

    pub fn copy(&self, staging: &Path, path: &str) -> Result<Section> {
        verify(&self.db, self.size)?;
        let (size, sha256) = snapshot(&self.source, &stage_path(staging, path)?)?;
        ensure!(size == self.size, "SQLite size changed during backup");
        Ok(Section {
            path: path.into(),
            size,
            sha256,
        })
    }
}

pub(super) fn stage_path(staging: &Path, relative: &str) -> Result<PathBuf> {
    let path = staging.join(relative);
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(path.parent().context("missing SQLite parent")?)?;
    Ok(path)
}

pub(super) fn verify_staged(staging: &Path, relative: &str, size: u64) -> Result<()> {
    let path = staging.join(relative);
    let db = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    verify(&db, size)?;
    drop(db);
    // A read-only open of a WAL-mode snapshot can create an empty WAL and
    // shared-memory index. Publish only the self-contained database.
    for suffix in ["-wal", "-shm"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        match fs::remove_file(name) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            result => result?,
        }
    }
    for dir in path.ancestors().skip(1).take_while(|dir| *dir != staging) {
        sync_dir(dir)?;
    }
    Ok(())
}
