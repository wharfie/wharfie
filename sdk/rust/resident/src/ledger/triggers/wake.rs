//! Rebuild the wake policy from the verified declarations when binding.
//! Keep it next to the cursors so a reopened queue or another inspecting
//! executable needn't guess from workflow IDs or its own manifest.
use crate::{
    power::{Source, Wake},
    triggers::Schedule,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Rows, params};
use serde_json::{Value, json};

pub(super) fn bind(db: &Connection, revision: &str, schedules: &[Schedule]) -> Result<()> {
    if db.table_exists(Some("main"), "schedule_wake")? {
        // Preserve the last worker observation across a restart of the
        // same revision. Never attribute it to another definition.
        db.execute(
            "DELETE FROM schedule_wake WHERE definition_id NOT IN (
            SELECT c.definition_id FROM schedule_cursors c WHERE c.revision=?1
        )",
            [revision],
        )?;
    } else if schedules.iter().any(|s| s.wait_for_full_wake) {
        db.execute_batch(
            "CREATE TABLE schedule_wake(
            definition_id TEXT PRIMARY KEY, closed_ms INTEGER, reason TEXT, epoch INTEGER
        ) STRICT;",
        )?;
    }
    for schedule in schedules.iter().filter(|s| s.wait_for_full_wake) {
        ensure!(schedule.coalesce, "waitForFullWake needs overlap coalesce");
        db.execute(
            "INSERT OR IGNORE INTO schedule_wake(definition_id) VALUES (?1)",
            [&schedule.definition_id],
        )?;
    }
    Ok(())
}

fn reason(state: Wake) -> Option<&'static str> {
    match state {
        Wake::Full => None,
        Wake::Maintenance => Some("maintenance-wake"),
        Wake::Unknown => Some("wake-state-unavailable"),
    }
}

impl crate::ledger::Ledger {
    /// A person opening the lid to inspect progress will usually see a
    /// full wake. Keep one previous observation, not a log of every poll.
    pub(crate) fn record_closed_gate(&self, epoch: i64, now: u64, state: Wake) -> Result<()> {
        self.0.execute(
            "UPDATE schedule_wake SET closed_ms=?1, reason=?2, epoch=?3
             WHERE EXISTS(SELECT 1 FROM authority WHERE epoch=?3 AND mode='RUNNING' AND revision=?4)",
            params![now, reason(state), epoch, self.1.revision_id],
        )?;
        Ok(())
    }
}

/// Both the launch probe and the claim transaction select the first
/// eligible row. A deferred run must not hide another ready run or cause
/// repeated launches. Only calendar runs use this reserved name prefix.
pub(in crate::ledger) fn first(
    db: &Connection,
    source: &Source,
    mut rows: Rows<'_>,
) -> Result<Option<String>> {
    let mut wake = None;
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        if name.starts_with("wso_") && db.table_exists(Some("main"), "schedule_wake")? {
            let gated: bool = db
                .query_row(
                    "SELECT w.definition_id IS NOT NULL FROM schedule_cursors c JOIN (
                        SELECT schedule_id, definition_id FROM schedule_occurrences WHERE name=?1
                        UNION ALL SELECT schedule_id, definition_id FROM schedule_logins
                            WHERE name=?1 AND mode='only'
                     ) USING(schedule_id, definition_id)
                     JOIN schedule_binding b ON b.revision=c.revision
                     LEFT JOIN schedule_wake w ON w.definition_id=c.definition_id",
                    [&name],
                    |row| row.get(0),
                )
                .context("missing schedule receipt for pending activity")?;
            if gated && *wake.get_or_insert_with(source.wake) != Wake::Full {
                continue;
            }
        }
        return Ok(Some(name));
    }
    Ok(None)
}

pub(super) fn describe(db: &Connection, source: &Source, schedules: &mut [Value]) -> Result<()> {
    if !db.table_exists(Some("main"), "schedule_wake")? {
        return Ok(());
    }
    let mut wake = None;
    let mut query =
        db.prepare("SELECT closed_ms, reason, epoch FROM schedule_wake WHERE definition_id=?1")?;
    for schedule in schedules {
        let definition = schedule["definitionId"]
            .as_str()
            .context("missing definition")?;
        let record = query
            .query_row([definition], |row| {
                let at = row.get::<_, Option<u64>>(0)?;
                let reason = row.get::<_, Option<String>>(1)?;
                let epoch = row.get::<_, Option<i64>>(2)?;
                Ok(at.map(|at| json!({"atUnixMs": at, "reason": reason, "epoch": epoch})))
            })
            .optional()?;
        if let Some(last) = record {
            let state = *wake.get_or_insert_with(source.wake);
            schedule["waitForFullWake"] = json!(true);
            schedule["wakeGate"] =
                json!({"state": state, "blockedReason": reason(state), "lastClosed": last});
        }
    }
    Ok(())
}
