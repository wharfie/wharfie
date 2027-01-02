//! Physical rollback fixtures for the portable store. Never ask a resident
//! to manufacture the damaged state or to predict the prefix to recover.
use super::*;
use rusqlite::Connection;

fn wrong_store(t: &Trial, root: &Path) -> Result<()> {
    let dir = root.join("portable-rust");
    let image = || -> Result<_> {
        let mut files = std::collections::BTreeMap::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                files.insert(entry.file_name(), fs::read(entry.path())?);
            } else {
                ensure!(entry.file_name() == "attempts");
                ensure!(fs::read_dir(entry.path())?.next().is_none());
            }
        }
        Ok(files)
    };
    let before = image()?;
    let args = ["inspect", "--name", "run", "--json"];
    refused(&mut t.engine(root, &args), 5, "WRONG_STORE")?;
    ensure!(image()? == before);
    refused(&mut t.submit(root, "run"), 5, "WRONG_STORE")?;
    ensure!(image()? == before);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn an_unwritable_sibling_prevents_first_publication_only() -> Result<()> {
    let t = Trial::new()?;
    let parent = t.root("parent")?;
    let empty = parent.join("empty");
    let existing = parent.join("existing");
    mkdir(&empty)?;
    mkdir(&existing)?;
    t.start(&existing)?;
    let before = t.read(&existing)?;
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o500))?;
    let result = refused(&mut t.submit(&empty, "run"), 6, "IO");
    let replay = t.start(&existing);
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o700))?;
    result?;
    ensure!(replay?["replayed"] == true && t.read(&existing)? == before);
    ensure!(fs::read_dir(&empty)?.next().is_none());
    ensure!(fs::read_dir(parent)?.count() == 2);
    ensure!(t.start(&empty)?["replayed"] == false);
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn journal_churn_does_not_excuse_a_link_or_public_file() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("journal-links")?;
    t.start(&root)?;
    let snapshot = t.read(&root)?;
    let path = root.join("portable-rust/ledger-journal");
    let outside = t.stage.path().join("outside");
    let bytes = b"unrelated";
    fs::write(&outside, bytes)?;
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o600))?;
    for kind in ["symlink", "dangling", "hardlink", "mode"] {
        match kind {
            "symlink" => std::os::unix::fs::symlink(&outside, &path)?,
            "dangling" => std::os::unix::fs::symlink("missing", &path)?,
            "hardlink" => fs::hard_link(&outside, &path)?,
            _ => {
                fs::write(&path, bytes)?;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
            }
        }
        let args = ["inspect", "--name", "run", "--json"];
        refused(&mut t.engine(&root, &args), 5, "WRONG_STORE")?;
        refused(&mut t.submit(&root, "run"), 5, "WRONG_STORE")?;
        ensure!(fs::read(&outside)? == bytes);
        fs::remove_file(&path)?;
        ensure!(t.read(&root)? == snapshot);
    }
    Ok(())
}

#[test]
#[ignore = "requires Linux Unix-domain sockets and the hosted native witness"]
fn a_socket_at_the_journal_name_is_a_wrong_store_before_any_write() -> Result<()> {
    use std::os::unix::{fs::MetadataExt, net::UnixListener};

    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        let root = t.root("socket")?;
        t.start(&root)?;
        let dir = root.join("portable-rust");
        let path = dir.join("ledger-journal");
        let _listener = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let inode = path.symlink_metadata()?.ino();
        let ledger = fs::read(dir.join("ledger"))?;
        let binding = fs::read(dir.join("binding"))?;
        let args = ["inspect", "--name", "run", "--json"];
        for mut cmd in [t.engine(&root, &args), t.submit(&root, "fresh")] {
            refused(&mut cmd, 5, "WRONG_STORE")?;
            ensure!(path.symlink_metadata()?.ino() == inode);
            ensure!(fs::read(dir.join("ledger"))? == ledger);
            ensure!(fs::read(dir.join("binding"))? == binding);
            ensure!(fs::read_dir(&dir)?.count() == 4);
            ensure!(fs::read_dir(dir.join("attempts"))?.next().is_none());
        }
    }
    Ok(())
}

#[test]
#[ignore = "holds a real exclusive SQLite writer beyond the portable busy timeout"]
fn an_exclusive_writer_timeout_is_unavailable_storage_on_both_builds() -> Result<()> {
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        let root = t.root("locked")?;
        t.start(&root)?;
        let before = t.read(&root)?;
        let db = Connection::open(root.join("portable-rust/ledger"))?;
        db.execute_batch("BEGIN EXCLUSIVE; UPDATE authority SET revision='uncommitted'")?;
        db.cache_flush()?;
        let args = ["inspect", "--name", "run", "--json"];
        let start = Instant::now();
        let inspect = t.engine(&root, &args).spawn()?;
        let submit = t.submit(&root, "run").spawn()?;
        for process in [inspect, submit] {
            let out = process.wait_with_output()?;
            ensure!(start.elapsed() >= Duration::from_secs(5));
            ensure!(out.status.code() == Some(6) && out.stdout.is_empty());
            ensure!(out.stderr == b"IO\n");
        }
        db.execute_batch("ROLLBACK")?;
        ensure!(t.read(&root)? == before);
        ensure!(t.start(&root)?["replayed"] == true);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn the_whole_binding_must_fit_before_a_store_can_be_opened() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("oversized")?;
    t.start(&root)?;
    let path = root.join("portable-rust/binding");
    let mut marker = fs::read(&path)?;
    marker.resize(4096, b' ');
    fs::write(&path, &marker)?;
    ensure!(t.start(&root)?["replayed"] == true);
    marker.push(b' ');
    fs::write(&path, &marker)?;
    wrong_store(&t, &root)?;
    marker.extend_from_slice(br#"{"state":"conflicting"}"#);
    fs::write(&path, &marker)?;
    wrong_store(&t, &root)
}

#[test]
#[ignore = "requires Linux SQLite rollback journals and the hosted native witness"]
fn a_failed_private_rollback_copy_is_io_and_leaves_the_hot_source_untouched() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("copy-limit")?;
    t.start(&root)?;
    let snapshot = t.read(&root)?;
    let dir = root.join("portable-rust");
    let path = dir.join("ledger");
    let journal = dir.join("ledger-journal");
    // Allow the sealed handler but not the larger database image. Grow the
    // free list without changing any table or the bound schema.
    let limit = t.stage.path().join("handler").metadata()?.len() + 4096;
    let db = Connection::open(&path)?;
    db.execute_batch("CREATE TABLE padding(data BLOB)")?;
    db.execute("INSERT INTO padding VALUES(zeroblob(?1))", [limit])?;
    db.execute_batch("DROP TABLE padding")?;
    ensure!(path.metadata()?.len() > limit);
    let args = ["inspect", "--name", "run", "--json"];
    let limited = || {
        let mut cmd = t.engine(&root, &args);
        // SAFETY: set only this child's file-size limit and disposition
        // before exec. The truncated copy must return EFBIG, not SIGXFSZ.
        unsafe {
            cmd.pre_exec(move || {
                let size = libc::rlimit {
                    rlim_cur: limit,
                    rlim_max: limit,
                };
                if libc::signal(libc::SIGXFSZ, libc::SIG_IGN) == libc::SIG_ERR
                    || libc::setrlimit(libc::RLIMIT_FSIZE, &size) != 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        cmd
    };
    let expected = doc(&mut limited())?;
    db.execute_batch("BEGIN IMMEDIATE; UPDATE authority SET epoch=99")?;
    db.cache_flush()?;
    let dirty = fs::read(&path)?;
    let hot = fs::read(&journal)?;
    ensure!(hot.starts_with(&[0xd9, 0xd5, 5, 0xf9, 0x20, 0xa1, 0x63, 0xd7]));
    db.execute_batch("ROLLBACK")?;
    drop(db);
    ensure!(fs::read(&path)? != dirty);
    fs::write(&path, &dirty)?;
    fs::write(&journal, &hot)?;
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o600))?;
    refused(&mut limited(), 6, "IO")?;
    ensure!(fs::read(&path)? == dirty && fs::read(&journal)? == hot);
    ensure!(t.ok(&root, &args)? == expected && !journal.try_exists()?);
    ensure!(t.read(&root)? == snapshot);
    Ok(())
}

#[test]
#[ignore = "requires Linux SQLite rollback journals and the hosted native witness"]
fn a_growing_commit_can_die_after_page_one_before_the_file_grows() -> Result<()> {
    let t = Trial::new()?;
    for damage in ["none", "revision", "binding", "version"] {
        let root = t.root(damage)?;
        t.start(&root)?;
        let snapshot = t.read(&root)?;
        let dir = root.join("portable-rust");
        let path = dir.join("ledger");
        let journal = dir.join("ledger-journal");
        let db = Connection::open(&path)?;
        // Only the committed revision, binding or database version is
        // wrong. The marker still matches and the next write leaves it hot.
        match damage {
            "revision" => db.execute_batch("UPDATE authority SET revision='other'")?,
            "binding" => db.execute_batch("UPDATE binding SET identity='{}'")?,
            "version" => db.execute_batch("PRAGMA user_version=101")?,
            _ => {}
        }
        let old = fs::read(&path)?;
        db.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
             UPDATE authority SET epoch=99;
             UPDATE projections SET data=hex(zeroblob(262144));",
        )?;
        db.cache_flush()?;
        let rollback = fs::read(&journal)?;
        ensure!(rollback.starts_with(&[0xd9, 0xd5, 5, 0xf9, 0x20, 0xa1, 0x63, 0xd7]));
        db.execute_batch("COMMIT")?;
        drop(db);
        let grown = fs::read(&path)?;
        let pages = |b: &[u8]| u32::from_be_bytes(b[28..32].try_into().unwrap());
        ensure!(pages(&grown) > pages(&old) && grown.len() > old.len());
        // Replay only the existing-page writes of this real commit. Keep
        // the synced journal, including the original page count and page 1.
        let partial = &grown[..old.len()];
        fs::write(&path, partial)?;
        fs::write(&journal, &rollback)?;
        fs::set_permissions(&journal, fs::Permissions::from_mode(0o600))?;
        refused(&mut t.command(&root, Path::new(READER)), 6, "INTEGRITY")?;
        ensure!(fs::read(&path)? == partial && fs::read(&journal)? == rollback);
        if damage != "none" {
            wrong_store(&t, &root)?;
            continue;
        }
        let args = ["inspect", "--name", "run", "--json"];
        ensure!(t.ok(&root, &args)?["current"]["status"] == "READY");
        ensure!(!journal.try_exists()? && fs::read(&path)? == old);
        ensure!(t.read(&root)? == snapshot);
        ensure!(t.start(&root)?["replayed"] == true);
    }
    Ok(())
}

#[test]
#[ignore = "requires Linux SQLite rollback journals and the hosted native witness"]
fn concurrent_readers_wait_for_the_committed_prefix_during_growth() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("concurrent-growth")?;
    t.start(&root)?;
    let snapshot = t.read(&root)?;
    let args = ["inspect", "--name", "run", "--json"];
    let inspect = t.ok(&root, &args)?;
    let db = Connection::open(root.join("portable-rust/ledger"))?;
    db.execute_batch(
        "BEGIN EXCLUSIVE; UPDATE authority SET revision='uncommitted';
         UPDATE projections SET data=hex(zeroblob(262144));",
    )?;
    db.cache_flush()?;
    let mut public = t.engine(&root, &args).spawn()?;
    let mut private = t.command(&root, Path::new(READER)).spawn()?;
    thread::sleep(Duration::from_millis(250));
    ensure!(public.try_wait()?.is_none() && private.try_wait()?.is_none());
    db.execute_batch("ROLLBACK")?;
    for (process, expected) in [(public, inspect), (private, snapshot)] {
        let out = process.wait_with_output()?;
        ensure!(out.status.success() && out.stderr.is_empty());
        ensure!(serde_json::from_slice::<Value>(&out.stdout)? == expected);
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn a_negative_authority_epoch_is_damage_to_every_command_on_both_builds() -> Result<()> {
    for program in [ENGINE, &env::var("PORTABLE_RELEASE")?] {
        let t = Trial::stage(program)?;
        let root = t.root("negative-epoch")?;
        t.start(&root)?;
        let path = root.join("portable-rust/ledger");
        // The binding still matches, so this is our own damaged record.
        let db = Connection::open(&path)?;
        db.execute_batch("UPDATE authority SET epoch=-1")?;
        drop(db);
        let changed = fs::read(&path)?;
        let commands: [&[&str]; 5] = [
            &["inspect", "--name", "run", "--json"],
            &["output", "--name", "run", CONFIRM, "--json"],
            &["worker", "--slots", "1", "--json"],
            &["worker", "--slots", "1", "--takeover", "1", "--json"],
            &["drain", "--epoch", "1", "--json"],
        ];
        for args in commands {
            refused(&mut t.engine(&root, args), 6, "INTEGRITY")?;
        }
        for name in ["run", "fresh"] {
            refused(&mut t.submit(&root, name), 6, "INTEGRITY")?;
        }
        refused(&mut t.command(&root, Path::new(READER)), 6, "INTEGRITY")?;
        ensure!(fs::read(&path)? == changed, "repaired invalid authority");
    }
    Ok(())
}

#[test]
#[ignore = "requires the hosted native witness"]
fn an_outstanding_delivery_must_belong_to_the_current_nonidle_epoch() -> Result<()> {
    let t = Trial::new()?;
    for (case, boundary) in [("pre-start-01", "claimed"), ("lost-start-01", "started")] {
        for idle in [false, true] {
            let root = t.root(&format!("{boundary}-{idle}"))?;
            t.start(&root)?;
            let (owner, _socket) = cuts::paused(&t, &root, case, boundary)?;
            drop(owner);
            let before = t.read(&root)?;
            ensure!(before["authority"]["epoch"] == 2);
            let path = root.join("portable-rust/ledger");
            let db = Connection::open(&path)?;
            let mut worker = t.engine(&root, &["worker", "--slots", "1"]);
            if idle {
                db.execute_batch("UPDATE authority SET mode='IDLE',session=NULL")?;
            } else {
                db.execute_batch("UPDATE authority SET epoch=epoch+1")?;
                worker.args(["--takeover", "3"]);
            }
            drop(db);
            let changed = fs::read(&path)?;
            refused(&mut t.command(&root, Path::new(READER)), 6, "INTEGRITY")?;
            let args = ["inspect", "--name", "run", "--json"];
            refused(&mut t.engine(&root, &args), 6, "INTEGRITY")?;
            let args = ["output", "--name", "run", CONFIRM, "--json"];
            refused(&mut t.engine(&root, &args), 6, "INTEGRITY")?;
            refused(&mut t.submit(&root, "run"), 6, "INTEGRITY")?;
            refused(worker.arg("--json"), 6, "INTEGRITY")?;
            ensure!(fs::read(&path)? == changed, "repaired invalid prefix");
        }
    }
    Ok(())
}
