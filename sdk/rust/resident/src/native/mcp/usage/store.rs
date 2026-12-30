//! Independent rollback-journal database. One short write transaction per
//! batch, including expiry, loss accounting and histogram read/modify/write.
use super::{Entry, HOUR, Labels, MAX_DAYS, Sample};
use crate::{Identity, now_ms, warning};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::Receiver,
    },
    time::Duration,
};

const MAX_GROUPS: usize = 32_768;
const MS: [u64; 12] = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 30_000, 120_000];
const BYTES: [u64; 12] = [
    0, 64, 128, 256, 512, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304,
];
type Histogram = [u64; 13];

pub(super) struct Bins([Option<usize>; 5]);

impl Bins {
    pub fn new(sample: &Sample) -> Self {
        let ms = |d: Duration| MS.partition_point(|&n| Duration::from_millis(n) < d);
        let bytes = |size: usize| BYTES.partition_point(|&n| n < size as u64);
        Self([
            sample.queue.map(ms),
            sample.service.map(ms),
            sample.client.map(ms),
            sample.input_bytes.map(bytes),
            sample.output_bytes.map(bytes),
        ])
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Counts {
    count: u64,
    histograms: [Histogram; 5],
}

impl Counts {
    fn add(&mut self, bins: &Bins) {
        self.count += 1;
        for (histogram, bin) in self.histograms.iter_mut().zip(bins.0) {
            if let Some(index) = bin {
                histogram[index] += 1;
            }
        }
    }
}

fn latency(histogram: Histogram) -> Value {
    let count = histogram.iter().sum::<u64>();
    let percentile = |p: u64| {
        if count == 0 {
            return Value::Null;
        }
        let mut rank = (u128::from(count) * u128::from(p)).div_ceil(100);
        for (upper, n) in MS.into_iter().zip(histogram) {
            if rank <= u128::from(n) {
                return json!(upper);
            }
            rank -= u128::from(n);
        }
        json!(">120000")
    };
    json!({"buckets":histogram, "p50":percentile(50), "p95":percentile(95)})
}

fn open(root: &Path, app: &str, create: bool, writable: bool) -> Result<Option<Connection>> {
    if create {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root)?;
    } else if !root.try_exists()? {
        return Ok(None);
    }
    let root = root.canonicalize()?;
    let owner = rustix::process::geteuid().as_raw();
    let meta = root.metadata()?;
    ensure!(
        meta.uid() == owner && meta.mode() & 0o022 == 0,
        "expected a private data root"
    );
    let directory = root.join("usage");
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&directory) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            result => result?,
        }
    }
    let private = |path: &Path, dir: bool| -> Result<bool> {
        let meta = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            m => m?,
        };
        let kind = if dir {
            meta.is_dir()
        } else {
            meta.is_file() && meta.nlink() == 1
        };
        ensure!(
            kind && meta.uid() == owner && meta.mode() & 0o077 == 0,
            "expected private usage storage without links"
        );
        Ok(true)
    };
    if !private(&directory, true)? {
        return Ok(None);
    }
    let path = directory.join(format!("app-{app}.sqlite3"));
    if create {
        match fs::File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            result => drop(result?),
        }
    }
    if !private(&path, false)? {
        return Ok(None);
    }
    let flags = if writable {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;")?;
    if writable {
        db.execute_batch("PRAGMA secure_delete=ON; PRAGMA max_page_count=16384;")?;
    }
    Ok(Some(db))
}

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY, days INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS calls (
        hour INTEGER, revision TEXT, labels TEXT, counts TEXT NOT NULL,
        PRIMARY KEY(hour, revision, labels)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS losses (hour INTEGER PRIMARY KEY, dropped INTEGER NOT NULL);";

fn first(now: u64, hours: u64) -> u64 {
    now.saturating_sub(hours - 1)
}

fn policy(db: &Connection) -> Result<Option<u64>> {
    let days = db
        .query_row("SELECT days FROM policy WHERE id=1", [], |r| r.get(0))
        .optional()?;
    ensure!(
        days.is_none_or(|n| (1..=MAX_DAYS).contains(&n)),
        "invalid usage retention"
    );
    Ok(days)
}

fn save(
    db: &mut Connection,
    revision: &str,
    days: u64,
    now: u64,
    batch: &[Entry],
    mut dropped: u64,
) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA)?;
    // A longer policy must not resurrect hours that expired while idle.
    let cutoff = first(now, days.min(policy(&tx)?.unwrap_or(days)) * 24);
    tx.execute("INSERT OR REPLACE INTO policy VALUES(1, ?)", [days])?;
    tx.execute("DELETE FROM calls WHERE hour < ?", [cutoff])?;
    tx.execute("DELETE FROM losses WHERE hour < ?", [cutoff])?;
    let mut remaining = None;
    for entry in batch {
        if !(cutoff..=now).contains(&entry.hour) {
            dropped += 1;
            continue;
        }
        let key = serde_json::to_string(&entry.labels)?;
        let existing: Option<String> = tx
            .prepare_cached("SELECT counts FROM calls WHERE hour=? AND revision=? AND labels=?")?
            .query_row(params![entry.hour, revision, key], |r| r.get(0))
            .optional()?;
        let mut counts: Counts = match existing {
            Some(text) => serde_json::from_str(&text)?,
            None => {
                if remaining.is_none() {
                    let n: usize = tx.query_row("SELECT count(*) FROM calls", [], |r| r.get(0))?;
                    remaining = Some(MAX_GROUPS.saturating_sub(n));
                }
                let slots = remaining.as_mut().unwrap();
                if *slots == 0 {
                    dropped += 1;
                    continue;
                }
                *slots -= 1;
                Counts::default()
            }
        };
        counts.add(&entry.bins);
        tx.prepare_cached("INSERT OR REPLACE INTO calls VALUES(?,?,?,?)")?
            .execute(params![
                entry.hour,
                revision,
                key,
                serde_json::to_string(&counts)?
            ])?;
    }
    if dropped > 0 {
        tx.execute("INSERT INTO losses VALUES(?,?) ON CONFLICT(hour) DO UPDATE SET dropped=dropped+excluded.dropped", [now, dropped])?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn write(
    root: &Path,
    identity: &Identity,
    days: u64,
    rx: Receiver<Entry>,
    overflow: Arc<AtomicU64>,
) {
    let mut db = None;
    let mut pending = 0;
    let mut batch = Vec::with_capacity(128);
    loop {
        batch.clear();
        if let Ok(entry) = rx.recv() {
            batch.push(entry);
            batch.extend(rx.try_iter().take(127));
        }
        pending += overflow.swap(0, Ordering::Relaxed);
        if pending == 0 && batch.is_empty() {
            break;
        }
        let mut commit = || -> Result<()> {
            if db.is_none() {
                db = open(root, &identity.app_id, true, true)?;
            }
            save(
                db.as_mut().context("usage store unavailable")?,
                &identity.revision_id,
                days,
                now_ms()? / HOUR,
                &batch,
                pending,
            )
        };
        if commit().is_err() {
            if pending == 0 {
                warning::warn(format_args!("Usage storage unavailable; dropping samples."));
            }
            db = None;
            pending += batch.len() as u64;
        } else {
            pending = 0;
        }
        if batch.is_empty() {
            break;
        }
    }
}

pub(super) fn operate(root: &Path, app: &str, hours: Option<u64>, now: u64) -> Result<Value> {
    let mut db = open(root, app, false, hours.is_none())?;
    let Some(hours) = hours else {
        if let Some(db) = &mut db {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(SCHEMA)?;
            tx.execute_batch("DELETE FROM calls; DELETE FROM losses; DELETE FROM policy;")?;
            tx.commit()?;
        }
        return Ok(json!({"purged":true}));
    };
    let since = first(now, hours);
    let mut rows = Vec::new();
    let mut gaps = Vec::new();
    let mut unobserved = Vec::new();
    let mut next = since;
    let mut total = 0u64;
    let mut dropped = 0u64;
    let mut start = None;
    let mut retention = None;
    if let Some(db) = &mut db {
        let tx = db.transaction()?;
        let initialized: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='policy')",
            [],
            |r| r.get(0),
        )?;
        if initialized {
            retention = policy(&tx)?;
        }
        if let Some(days) = retention {
            let cutoff = first(now, days * 24);
            let window = since.max(cutoff);
            start = tx.query_row(
                "SELECT min(hour) FROM calls WHERE hour BETWEEN ? AND ?",
                [cutoff, now],
                |r| r.get::<_, Option<u64>>(0),
            )?;
            let mut statement = tx.prepare("SELECT hour,revision,labels,counts FROM calls WHERE hour BETWEEN ? AND ? ORDER BY hour,revision,labels")?;
            let mut results = statement.query([window, now])?;
            while let Some(row) = results.next()? {
                let hour: u64 = row.get(0)?;
                if hour > next {
                    unobserved.push([next * HOUR, hour * HOUR]);
                }
                next = hour + 1;
                let labels: Labels = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
                let counts: Counts = serde_json::from_str(row.get_ref(3)?.as_str()?)?;
                let [queue, service, client, input, output] = counts.histograms;
                total += counts.count;
                rows.push(json!({
                    "hour_ms":hour*HOUR, "revision":row.get::<_,String>(1)?,
                    "tool":labels.tool, "handler":labels.handler, "outcome":labels.outcome,
                    "signal":labels.signal, "count":counts.count,
                    "queue_ms":latency(queue), "service_ms":latency(service), "client_ms":latency(client),
                    "input_bytes":input, "output_bytes":output
                }));
            }
            let mut statement = tx.prepare(
                "SELECT hour,dropped FROM losses WHERE hour BETWEEN ? AND ? ORDER BY hour",
            )?;
            let mut results = statement.query([window, now])?;
            while let Some(row) = results.next()? {
                let hour: u64 = row.get(0)?;
                let n: u64 = row.get(1)?;
                dropped += n;
                gaps.push(json!({"hour_ms":hour*HOUR, "dropped":n}));
            }
        }
    }
    if next <= now {
        unobserved.push([next * HOUR, (now + 1) * HOUR]);
    }
    let mut report = json!({
        "total":total, "since_ms":since*HOUR, "coverage_start_ms":start.map(|h| h*HOUR),
        "retention_days":retention, "dropped":dropped, "gaps":gaps,
        "unobserved_ms":unobserved,
        "duration_bounds_ms":MS, "size_bounds_bytes":BYTES
    });
    report["rows"] = Value::Array(rows);
    Ok(report)
}

#[cfg(test)]
mod tests;
