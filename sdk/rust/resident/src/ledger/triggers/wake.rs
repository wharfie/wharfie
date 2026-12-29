//! Rebuild the wake policy from the verified declarations when binding.
//! Keep it next to the cursors so a reopened queue or another inspecting
//! executable needn't guess from workflow IDs or its own manifest.
use crate::{
    power::{Source, Wake},
    triggers::Schedule,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, Rows};
use serde_json::{Value, json};

pub(super) fn bind(db: &Connection, schedules: &[Schedule]) -> Result<()> {
    if db.table_exists(Some("main"), "schedule_wake")? {
        db.execute("DELETE FROM schedule_wake", [])?;
    } else if schedules.iter().any(|s| s.wait_for_full_wake) {
        db.execute_batch("CREATE TABLE schedule_wake(definition_id TEXT PRIMARY KEY) STRICT;")?;
    }
    for schedule in schedules.iter().filter(|s| s.wait_for_full_wake) {
        ensure!(schedule.coalesce, "waitForFullWake needs overlap coalesce");
        db.execute(
            "INSERT INTO schedule_wake VALUES (?1)",
            [&schedule.definition_id],
        )?;
    }
    Ok(())
}

fn gated(db: &Connection, definition: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM schedule_wake WHERE definition_id=?1)",
        [definition],
        |row| row.get(0),
    )?)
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
            let definition: String = db
                .query_row(
                    "SELECT definition_id FROM schedule_occurrences WHERE name=?1
                 UNION ALL SELECT definition_id FROM schedule_logins WHERE name=?1 AND mode='only'",
                    [&name],
                    |row| row.get(0),
                )
                .context("missing schedule receipt for pending activity")?;
            if gated(db, &definition)? && *wake.get_or_insert_with(source.wake) != Wake::Full {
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
    for schedule in schedules {
        if gated(
            db,
            schedule["definitionId"]
                .as_str()
                .context("missing definition")?,
        )? {
            let state = *wake.get_or_insert_with(source.wake);
            let reason = match state {
                Wake::Full => None,
                Wake::Maintenance => Some("maintenance-wake"),
                Wake::Unknown => Some("wake-state-unavailable"),
            };
            schedule["waitForFullWake"] = json!(true);
            schedule["wakeGate"] = json!({"state": state, "blockedReason": reason});
        }
    }
    Ok(())
}
