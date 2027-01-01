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
fn a_growing_commit_can_die_after_page_one_before_the_file_grows() -> Result<()> {
    let t = Trial::new()?;
    for damage in ["none", "revision", "binding"] {
        let root = t.root(damage)?;
        t.start(&root)?;
        let snapshot = t.read(&root)?;
        let dir = root.join("portable-rust");
        let path = dir.join("ledger");
        let journal = dir.join("ledger-journal");
        let db = Connection::open(&path)?;
        // Only the committed revision (or binding) is wrong, not the
        // external marker. The next unrelated transaction leaves it hot.
        match damage {
            "revision" => db.execute_batch("UPDATE authority SET revision='other'")?,
            "binding" => db.execute_batch("UPDATE binding SET identity='{}'")?,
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
