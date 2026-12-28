use super::*;
use crate::ledger::Ledger;
use std::os::unix::fs::symlink;

fn store(root: &Path) -> Result<Identity> {
    let id = Identity {
        app_id: "library".into(),
        revision_id: "books-v1".into(),
    };
    drop(Ledger::open_with_identity(root, true, id.clone(), true)?);
    Ok(id)
}

#[test]
fn locks_every_database_and_restores_wal_commits_in_private_directories() -> Result<()> {
    let src = tempfile::tempdir()?;
    let out = tempfile::tempdir()?;
    let id = store(src.path())?;
    let paths: [String; 2] = ["db/index".into(), "db/app/library.sqlite".into()];
    fs::create_dir_all(src.path().join("db/app"))?;
    fs::write(src.path().join("db/undeclared"), "private")?;
    let index = Connection::open(src.path().join(&paths[0]))?;
    index.execute_batch("PRAGMA page_size=8192; CREATE TABLE pragma_page_size(x);")?;
    let library = src.path().join(&paths[1]);
    let writer = Connection::open(&library)?;
    writer.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE books(id);")?;
    let reader = Connection::open(&library)?;
    reader.execute_batch("BEGIN; SELECT * FROM books;")?;
    writer.execute_batch("INSERT INTO books VALUES (42); BEGIN IMMEDIATE;")?;

    let archive = out.path().join("backup");
    let err = backup(src.path(), &archive, &id, &paths, true, true).unwrap_err();
    assert!(format!("{err:#}").contains("writer lock"), "{err:#}");
    assert!(!archive.exists());
    // Failure on the second lock must release the first.
    index.execute_batch("BEGIN IMMEDIATE; ROLLBACK;")?;
    writer.execute_batch("ROLLBACK;")?;
    let receipt = backup(src.path(), &archive, &id, &paths, true, true)?;
    assert_eq!(receipt["archiveVersion"], 2);
    assert_eq!(receipt["scope"], "wharfie-stores-and-declared-sqlite");
    assert_eq!(receipt["sqlite"][0]["size"], 16384);
    let root = out.path().join("restored");
    let digest = receipt["manifestSha256"].as_str().unwrap();
    let result = restore(&root, &archive, digest, &id, &paths, true)?;
    assert_eq!(result["sqlite"], receipt["sqlite"]);
    for (i, relative) in paths.iter().enumerate() {
        let path = root.join(relative);
        let section = &receipt["sqlite"][i];
        assert_eq!(section["path"], relative.as_str());
        assert_eq!(section["size"], fs::metadata(&path)?.len());
        assert_eq!(section["sha256"], sha256_hex(&fs::read(&path)?));
        assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o600);
    }
    assert_eq!(
        fs::metadata(root.join("db/app"))?.permissions().mode() & 0o777,
        0o700
    );
    assert!(!root.join("db/undeclared").exists());
    assert!(!root.join("db/app/library.sqlite-wal").exists());
    assert!(!root.join("db/app/library.sqlite-shm").exists());
    let db = Connection::open(root.join(&paths[1]))?;
    assert_eq!(
        db.query_row("SELECT id FROM books", [], |row| row.get::<_, i64>(0))?,
        42
    );
    Ok(())
}

#[test]
fn missing_corrupt_or_aliased_sqlite_files_never_produce_a_partial_archive() -> Result<()> {
    let src = tempfile::tempdir()?;
    let out = tempfile::tempdir()?;
    let id = store(src.path())?;
    let archive = out.path().join("backup");
    let refuse = |path: &str| {
        let paths = [path.to_string()];
        assert!(
            backup(src.path(), &archive, &id, &paths, true, true).is_err(),
            "{path}"
        );
        assert!(!archive.exists());
    };
    let db = src.path().join("db");
    refuse("db");
    assert!(!db.exists());
    fs::write(&db, b"")?;
    refuse("db");
    fs::write(&db, b"broken database")?;
    refuse("db");
    fs::remove_file(&db)?;

    let external = out.path().join("other");
    Connection::open(&external)?.execute_batch("CREATE TABLE outside(id);")?;
    let original = fs::read(&external)?;
    symlink(out.path(), src.path().join("link"))?;
    refuse("link/other");
    symlink(&external, &db)?;
    refuse("db");
    fs::remove_file(&db)?;
    for other in [&external, &src.path().join("rust-demo/app-library.sqlite3")] {
        fs::hard_link(other, &db)?;
        refuse("db");
        fs::remove_file(&db)?;
    }
    fs::copy(&external, &db)?;
    for suffix in ["-shm", "-wal", "-journal"] {
        let sidecar = src.path().join(format!("db{suffix}"));
        symlink(&external, &sidecar).with_context(|| format!("create {suffix} symlink"))?;
        refuse("db");
        fs::remove_file(&sidecar)?;
        fs::hard_link(&external, &sidecar)?;
        refuse("db");
        fs::remove_file(&sidecar)?;
    }
    assert_eq!(fs::read(&external)?, original);
    Connection::open(&db)?.execute_batch(
        "PRAGMA foreign_keys=OFF;
         CREATE TABLE parent(id PRIMARY KEY);
         CREATE TABLE child(p REFERENCES parent(id));
         INSERT INTO child VALUES(1);",
    )?;
    refuse("db");
    Ok(())
}

#[test]
fn refuses_mismatched_or_interrupted_archives_before_publishing_any_section() -> Result<()> {
    let src = tempfile::tempdir()?;
    let out = tempfile::tempdir()?;
    let id = store(src.path())?;
    let declared: [String; 2] = ["first".into(), "last".into()];
    for path in &declared {
        Connection::open(src.path().join(path))?.execute_batch("CREATE TABLE data(id);")?;
    }
    let archive = out.path().join("backup");
    let receipt = backup(src.path(), &archive, &id, &declared, true, true)?;
    let digest = receipt["manifestSha256"].as_str().unwrap();
    let target = out.path().join("recovered");
    assert!(restore(&target, &archive, digest, &id, &[], true).is_err());
    assert!(restore(&target, &archive, digest, &id, &declared[..1], true).is_err());
    assert!(!target.exists());
    let bytes = fs::read(&archive)?;
    let end = 32 + u32::from_be_bytes(bytes[28..32].try_into()?) as usize;
    let manifest: BackupManifest = serde_json::from_slice(&bytes[32..end])?;
    let payload = &bytes[end..];
    let bad = out.path().join("bad");
    let refuse = |version: u32, manifest: &BackupManifest, payload: &[u8]| -> Result<String> {
        let json = serde_json::to_vec(manifest)?;
        let mut f = File::create(&bad)?;
        f.write_all(MAGIC)?;
        f.write_all(&version.to_be_bytes())?;
        f.write_all(&(json.len() as u32).to_be_bytes())?;
        f.write_all(&json)?;
        f.write_all(payload)?;
        drop(f);
        // Even with matching digests, require the executable's exact layout
        // and actual, healthy SQLite databases.
        let err = restore(&target, &bad, &sha256_hex(&json), &id, &declared, true).unwrap_err();
        assert!(!target.exists(), "partial store published");
        Ok(format!("{err:#}"))
    };
    refuse(3, &manifest, payload)?;
    refuse(1, &manifest, payload)?;
    refuse(2, &manifest, &payload[..payload.len() - 1])?;
    refuse(2, &manifest, &[payload, &[0]].concat())?;
    for path in ["../escaped", "rust-demo/app-library.sqlite3", "first"] {
        let mut forged = manifest.clone();
        forged.sqlite[1].path = path.into();
        assert!(refuse(2, &forged, payload)?.contains("disagree"));
    }
    assert!(!out.path().join("escaped").exists());
    let mut forged = manifest.clone();
    forged.sqlite.swap(0, 1);
    refuse(2, &forged, payload)?;
    forged.sqlite.pop();
    refuse(2, &forged, payload)?;
    let mut forged = manifest.clone();
    forged.sqlite[1].size = MAX_V2_PAYLOAD;
    assert!(refuse(2, &forged, payload)?.contains("size limit"));
    forged.sqlite[1].size = u64::MAX;
    assert!(refuse(2, &forged, payload)?.contains("overflow"));

    let mut broken = payload.to_vec();
    let start = payload.len() - manifest.sqlite[1].size as usize;
    broken[start] ^= 0x80;
    assert!(refuse(2, &manifest, &broken)?.contains("checksum mismatch"));
    let mut forged = manifest.clone();
    forged.sqlite[1].sha256 = sha256_hex(&broken[start..]);
    assert!(refuse(2, &forged, &broken)?.contains("verify staged backup.sqlite last"));
    // A fresh retry can still atomically publish the complete original.
    restore(&target, &archive, digest, &id, &declared, true)?;
    assert!(target.join("first").exists() && target.join("last").exists());
    Ok(())
}
