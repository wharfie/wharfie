//! Project each writer's current step in the same transaction as its queue
//! entry. Uncertain runs have no queue entry but still own their group.
use super::{Phase, Request, Run, Step};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS writers (
        name TEXT PRIMARY KEY REFERENCES runs(name),
        writer_group TEXT NOT NULL, held INTEGER NOT NULL CHECK(held IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS held_writer ON writers(writer_group) WHERE held=1;
    CREATE INDEX IF NOT EXISTS uncertain_attempts ON events(name, seq)
        WHERE json_extract(event,'$.type')='uncertain';";

// The original v4 format had no writer policies. Only such a store can
// acquire an empty projection. Check the plans, not just the queue: a lost
// hold on an uncertain attempt would otherwise look like a free group.
fn require_unmanaged(request: &Request) -> Result<()> {
    ensure!(
        !request.steps.iter().any(|step| matches!(
            step,
            Step::Activity {
                writer_group: Some(_),
                ..
            }
        )),
        "writer fence table is missing for a retained writer"
    );
    Ok(())
}

pub(super) fn ensure_schema(db: &mut Connection) -> Result<()> {
    if db.table_exists(Some("main"), "writers")? {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(Immediate)?;
    if !tx.table_exists(Some("main"), "writers")? {
        let mut plans = tx.prepare("SELECT request FROM runs")?;
        for plan in plans.query_map([], |row| row.get::<_, String>(0))? {
            require_unmanaged(&serde_json::from_str(&plan?)?)?;
        }
        tx.execute_batch(SCHEMA)?;
    }
    tx.commit()?;
    Ok(())
}

// An uncertain writer has no pending row. Replaying only the queue on
// restart could therefore turn a missing projection into permission to
// write. Look up unresolved attempts independently from the event log.
pub(super) fn verify_holders(db: &Connection, app: &str) -> Result<()> {
    let mut statement = db.prepare(
        "SELECT name FROM writers WHERE held=1
         UNION SELECT e.name FROM events e WHERE json_extract(e.event,'$.type')='uncertain'
         AND NOT EXISTS (SELECT 1 FROM events later WHERE later.name=e.name
             AND later.seq>e.seq AND json_extract(later.event,'$.type') IN ('retired','reconciled','retried'))",
    )?;
    for name in statement.query_map([], |row| row.get::<_, String>(0))? {
        super::load_for_app(db, &name?, app)?.context("writer fence without a retained run")?;
    }
    Ok(())
}

/// Skip fenced writers without blocking unrelated work. Repeat this selection
/// under the claim transaction after launching a child.
pub(super) fn ready(
    db: &Connection,
    epoch: i64,
    revision: &str,
    source: &crate::power::Source,
) -> Result<Option<String>> {
    let mut select = db.prepare(
        "SELECT p.name FROM pending p
         LEFT JOIN writers w ON w.name=p.name
         WHERE p.phase='READY'
           AND EXISTS(SELECT 1 FROM authority WHERE mode='RUNNING' AND epoch=?1 AND revision=?2)
           AND NOT EXISTS(SELECT 1 FROM writers h WHERE h.writer_group=w.writer_group AND h.held=1)
         ORDER BY p.due_ms, p.rowid",
    )?;
    super::triggers::wake::first(db, source, select.query(params![epoch, revision])?)
}

// A foreground session holds exclusive authority. Refuse before installing
// a run that would wait forever for an offline reconciliation.
pub(super) fn check_foreground(db: &Connection, request: &Request) -> Result<()> {
    verify_holders(db, &request.app_id)?;
    for step in &request.steps {
        if let Step::Activity {
            writer_group: Some(group),
            ..
        } = step
        {
            let held: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM writers WHERE writer_group=?1 AND held=1)",
                [group],
                |r| r.get(0),
            )?;
            ensure!(
                !held,
                "writer group {group} is fenced; inspect the earlier attempt"
            );
        }
    }
    Ok(())
}

impl Run {
    pub(super) fn writer(&self) -> Option<(&str, bool)> {
        let Step::Activity {
            writer_group: Some(group),
            ..
        } = self.step()?
        else {
            return None;
        };
        match self.phase {
            Phase::Ready => Some((group, false)),
            Phase::Started | Phase::Uncertain => Some((group, true)),
            _ => None,
        }
    }

    pub(super) fn publish_writer(&self, db: &Connection) -> Result<()> {
        db.execute("DELETE FROM writers WHERE name=?1", [&self.name])?;
        if let Some((group, held)) = self.writer() {
            // The unique index is the final gate on every dispatch path.
            db.execute(
                "INSERT INTO writers(name, writer_group, held) VALUES (?1, ?2, ?3)",
                params![self.name, group, held],
            )?;
        }
        Ok(())
    }

    pub(super) fn verify_writer(&self, db: &Connection) -> Result<()> {
        // Inspection and backup never migrate the store.
        if !db.table_exists(Some("main"), "writers")? {
            return require_unmanaged(&self.request);
        }
        let row = db
            .query_row(
                "SELECT writer_group, held FROM writers WHERE name=?1",
                [&self.name],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
            )
            .optional()?;
        ensure!(
            row.as_ref().map(|(g, held)| (g.as_str(), *held)) == self.writer(),
            "writer fence disagrees with retained events"
        );
        Ok(())
    }
}
