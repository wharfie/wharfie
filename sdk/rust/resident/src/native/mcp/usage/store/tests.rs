use super::*;
use crate::usage::{Handler, Outcome};
use rusqlite::ErrorCode;
use std::os::unix::fs::{PermissionsExt, symlink};

fn entry(hour: u64, ms: u64) -> Entry {
    let mut sample = Sample::new(Outcome::Success);
    sample.queue = Some(Duration::from_micros(1001));
    sample.service = Some(Duration::from_millis(ms));
    sample.input_bytes = Some(64);
    sample.output_bytes = Some(5_000_000);
    Entry {
        hour,
        labels: Labels {
            tool: "lookup".into(),
            handler: Handler::Custom,
            outcome: sample.outcome,
            signal: None,
        },
        bins: Bins::new(&sample),
    }
}

#[test]
fn histograms_use_inclusive_upper_bounds_and_nearest_rank() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let mut db = open(root, "a", true, true)?.unwrap();
    let batch: Vec<_> = (1..=20).map(|i| entry(100, i)).collect();
    save(&mut db, "revision", 1, 100, &batch, 0)?;
    save(&mut db, "revision", 1, 101, &[entry(101, 120_001)], 0)?;
    let report = operate(root, "a", Some(2), 101)?;
    assert_eq!(report["total"], 21);
    let first = &report["rows"][0];
    assert_eq!(first["count"], 20);
    assert_eq!(first["queue_ms"]["p50"], 5);
    assert_eq!(first["service_ms"]["p50"], 10);
    assert_eq!(first["service_ms"]["p95"], 25);
    assert_eq!(
        first["service_ms"]["buckets"],
        json!([1, 4, 5, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    );
    assert_eq!(first["input_bytes"][1], 20);
    assert_eq!(first["output_bytes"][12], 20);
    assert_eq!(report["rows"][1]["service_ms"]["p95"], ">120000");
    assert_eq!(operate(root, "a", Some(1), 101)?["total"], 1);
    Ok(())
}

#[test]
fn idle_expiry_needs_no_writer_and_the_next_write_reclaims_old_groups() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    {
        let mut db = open(root, "a", true, true)?.unwrap();
        save(&mut db, "revision", 1, 100, &[entry(100, 1)], 9)?;
    }
    let report = operate(root, "a", Some(48), 123)?;
    assert_eq!(report["total"], 1);
    assert_eq!(report["coverage_start_ms"], 100 * HOUR);
    assert_eq!(report["dropped"], 9);
    assert_eq!(report["gaps"], json!([{"hour_ms":100*HOUR, "dropped":9}]));
    assert_eq!(
        report["unobserved_ms"],
        json!([[76 * HOUR, 100 * HOUR], [101 * HOUR, 124 * HOUR]])
    );
    let expired = operate(root, "a", Some(48), 124)?;
    assert_eq!(expired["total"], 0);
    assert_eq!(expired["dropped"], 0);
    assert!(expired["coverage_start_ms"].is_null());
    // Starting again with a longer retention cannot bring back expired data.
    let mut writer = open(root, "a", true, true)?.unwrap();
    save(&mut writer, "revision", 30, 124, &[entry(124, 1)], 0)?;
    let db = open(root, "a", false, false)?.unwrap();
    let n: u64 = db.query_row("SELECT count(*) FROM calls", [], |r| r.get(0))?;
    assert_eq!(n, 1);
    let n: u64 = db.query_row("SELECT count(*) FROM losses", [], |r| r.get(0))?;
    assert_eq!(n, 0);
    Ok(())
}

#[test]
fn sqlite_full_rolls_back_the_whole_batch() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let mut db = open(root, "a", true, true)?.unwrap();
    save(&mut db, "revision", 1, 100, &[entry(100, 1)], 0)?;
    db.execute_batch("PRAGMA max_page_count=1;")?;
    let batch: Vec<_> = (0..100)
        .map(|i| {
            let mut call = entry(100, 2);
            call.labels.tool = format!("lookup{i}");
            call
        })
        .collect();
    let err = save(&mut db, "revision", 1, 100, &batch, 0).unwrap_err();
    assert_eq!(
        err.downcast_ref::<rusqlite::Error>()
            .unwrap()
            .sqlite_error_code(),
        Some(ErrorCode::DiskFull)
    );
    assert_eq!(operate(root, "a", Some(1), 100)?["total"], 1);
    Ok(())
}

#[test]
fn refuse_links_and_nonprivate_files_for_both_readers_and_writers() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let file = root.join("other");
    fs::write(&file, b"untouched")?;
    let usage = root.join("usage");
    let refused = || {
        assert!(open(root, "a", true, true).is_err());
        assert!(operate(root, "a", Some(1), 0).is_err());
        assert!(operate(root, "a", None, 0).is_err());
    };
    symlink(root, &usage)?;
    refused();
    fs::remove_file(&usage)?;
    fs::DirBuilder::new().mode(0o700).create(&usage)?;
    let db = usage.join("app-a.sqlite3");
    symlink(&file, &db)?;
    refused();
    fs::remove_file(&db)?;
    fs::write(&db, b"")?;
    fs::set_permissions(&db, fs::Permissions::from_mode(0o644))?;
    refused();
    assert_eq!(fs::read(&file)?, b"untouched");
    Ok(())
}
