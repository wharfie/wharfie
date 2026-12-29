//! Forget settled history, never the fact that a name has been used.
use super::{Ledger, Phase, admission, check_store, inspect, jobs::Successor, triggers::handoff};
use crate::native::prune::{Attempt, Transcripts};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

// Even a previous v4 binary, after a handoff back to it, must refuse the
// insert. Install both objects atomically with the first actual deletion.
const GUARD: &str = "CREATE TRIGGER protect_pruned_runs BEFORE INSERT ON runs
    WHEN EXISTS(SELECT 1 FROM pruned_runs WHERE name=NEW.name)
    BEGIN SELECT RAISE(ABORT, 'run name was pruned and cannot be reused'); END";

pub(super) fn verify_guard(db: &Connection) -> Result<()> {
    let valid: bool = db.query_row(
        "SELECT CASE WHEN EXISTS(SELECT 1 FROM sqlite_schema WHERE name='pruned_runs' AND type='table')
         THEN EXISTS(SELECT 1 FROM sqlite_schema WHERE name='protect_pruned_runs' AND sql=?1)
         ELSE NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='protect_pruned_runs') END",
        [GUARD],
        |r| r.get(0),
    )?;
    ensure!(
        valid,
        "pruned run names or their admission guard are missing"
    );
    Ok(())
}

// These are durable references, including after rollback. A webhook retry
// compares the original request. Signal IDs (even rejected ones) are global
// and must still return the original receipt or conflict with another run.
fn protected(db: &Connection) -> Result<HashSet<String>> {
    let mut names = HashSet::new();
    for (table, query) in [
        ("deliveries", "SELECT name FROM deliveries"),
        ("webhook_starts", "SELECT name FROM webhook_starts"),
        ("schedule_logins", "SELECT name FROM schedule_logins"),
        // Keep the horizon witness for coalescing, and latest/skip details
        // for trigger-status, even when a login shares the same minute.
        (
            "schedule_occurrences",
            "SELECT name, max(scheduled_ms) FROM schedule_occurrences GROUP BY schedule_id",
        ),
        (
            "runtime_jobs",
            "SELECT last_name FROM runtime_jobs WHERE last_name IS NOT NULL",
        ),
    ] {
        if db.table_exists(Some("main"), table)? {
            for name in db.prepare(query)?.query_map([], |row| row.get(0))? {
                names.insert(name?);
            }
        }
    }
    Ok(names)
}

impl Ledger {
    pub(crate) fn prune(&mut self, before_ms: u64, dry_run: bool) -> Result<Value> {
        let tx = self.0.transaction_with_behavior(if dry_run {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })?;
        check_store(&tx, &self.1, true)?;
        let authority = admission::read_authority(&tx)?;
        ensure!(
            dry_run || authority.is_idle(),
            "stop the worker or foreground run before pruning"
        );
        let app = &self.1.app_id;
        admission::read_admission(&tx, &authority)?;
        inspect::read_managed_worker(&tx, &authority)?;
        inspect::verify_sqlite_integrity(&tx)?;
        handoff::progress(&tx, app, &authority.revision)?;
        let (destination, _) = inspect::check_destination_status(&tx, app)?;
        ensure!(
            inspect::destination_ready(destination),
            "verify the application-state store before pruning"
        );
        let protected = protected(&tx)?;
        let mut transcripts = Transcripts::open(tx.path().context("missing control path")?)?;
        let mut by_status = BTreeMap::new();
        let mut sample = Vec::new();
        let (mut count, mut events, mut logs) = (0, 0, 0);
        let mut select = if dry_run {
            None
        } else {
            tx.execute_batch("CREATE TEMP TABLE to_prune(name TEXT PRIMARY KEY) WITHOUT ROWID;")?;
            Some(tx.prepare("INSERT INTO to_prune VALUES (?1)")?)
        };
        let mut starts = tx.prepare(
            "SELECT step, epoch, json_extract(event,'$.nonce') FROM events
             WHERE name=?1 AND json_extract(event,'$.type') IN ('started','retried') ORDER BY seq",
        )?;
        let now = crate::now_ms()?;
        let scan = inspect::visit_runs(&tx, app, &authority, now, Successor::Later, |run| {
            // Keep retirements as the audit of an outcome that was never known.
            if !matches!(
                run.phase,
                Phase::Completed | Phase::Failed { .. } | Phase::Cancelled
            ) || run.has_unsettled_effect()
                || run.last_observed_ms().is_none_or(|at| at >= before_ms)
                || protected.contains(run.name())
            {
                return Ok(());
            }
            if run.attempt_fence.is_some() && transcripts.present() {
                let starts = starts
                    .query_map([run.name()], |row| {
                        Ok((
                            row.get::<_, usize>(0)?,
                            row.get(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let mut generation = 1;
                for (index, (step, epoch, nonce)) in starts.iter().enumerate() {
                    let replaced = starts.get(index + 1).is_some_and(|(next, ..)| next == step);
                    let attempt = Attempt {
                        step: *step,
                        generation,
                        replaced,
                    };
                    transcripts.check(run, attempt, *epoch, nonce)?;
                    generation = if replaced { generation + 1 } else { 1 };
                }
            }
            if let Some(stmt) = &mut select {
                stmt.execute([run.name()])?;
            }
            if sample.len() < 20 {
                sample.push(run.name().to_owned());
            }
            count += 1usize;
            events += run.seq;
            logs += run.log_count;
            *by_status.entry(run.status()).or_insert(0usize) += 1;
            Ok(())
        })?;
        drop(starts);
        drop(select);
        if !dry_run && count > 0 {
            if !tx.table_exists(Some("main"), "pruned_runs")? {
                tx.execute_batch(
                    "CREATE TABLE pruned_runs(name TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;",
                )?;
                tx.execute_batch(GUARD)?;
            }
            // Without the child index each parent delete scans all deliveries.
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS deliveries_by_name ON deliveries(name);
                 INSERT INTO pruned_runs SELECT name FROM to_prune;",
            )?;
            for table in [
                "mcp_client_metadata",
                "mcp_starts",
                "mcp_named_starts",
                "schedule_occurrences",
                "cancellations",
                "events",
            ] {
                if tx.table_exists(Some("main"), table)? {
                    tx.execute(&format!("DELETE FROM {table} WHERE name IN to_prune"), [])?;
                }
            }
            ensure!(
                tx.execute("DELETE FROM runs WHERE name IN to_prune", [])? == count,
                "prune selection changed"
            );
            tx.execute_batch("DROP TABLE to_prune;")?;
        }
        // Only duplicates of committed history. If interrupted before
        // commit SQLite retains that history and a retry finishes cleanup.
        let files = transcripts.finish(dry_run)?;
        if !dry_run && count > 0 {
            tx.commit()?;
        }
        Ok(json!({
            "schemaVersion": 1, "kind": "wharfie.resident.prune",
            "appId": app, "revisionId": self.1.revision_id,
            "dryRun": dry_run, "beforeUnixMs": before_ms,
            "scanned": scan.total, "eligible": count, "removed": if dry_run { 0 } else { count },
            "byStatus": by_status, "events": events, "logs": logs, "transcripts": files,
            "names": sample, "namesTruncated": count > sample.len(),
        }))
    }
}
