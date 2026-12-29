//! Diagnostic evidence only. Keep it beside the terminal event, in the
//! same transaction, without changing the transcript or v4 event codec.
use super::{Run, Step};
use crate::power::Sleep;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

impl Run {
    fn valid_sleep(&self, sleep: &Sleep) -> bool {
        sleep.start > 0
            && sleep.start < sleep.end
            && self.last_observed_ms.is_some_and(|at| sleep.end <= at)
    }

    pub(super) fn record_sleep(&mut self, db: &Connection, sleep: Option<Sleep>) -> Result<()> {
        let Some(sleep) = sleep.filter(|s| self.valid_sleep(s)) else {
            return Ok(());
        };
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS deadline_sleep (
                name TEXT PRIMARY KEY REFERENCES runs(name) ON DELETE CASCADE,
                seq INTEGER NOT NULL, sleep_ms INTEGER NOT NULL, wake_ms INTEGER NOT NULL
             ) STRICT;",
        )?;
        db.execute(
            "INSERT INTO deadline_sleep VALUES (?1, ?2, ?3, ?4)",
            params![self.name, self.seq, sleep.start, sleep.end],
        )?;
        self.deadline_sleep = Some(sleep);
        Ok(())
    }

    pub(super) fn load_sleep(&mut self, db: &Connection) -> Result<()> {
        if self.deadline_exceeded && db.table_exists(Some("main"), "deadline_sleep")? {
            self.deadline_sleep = db
                .query_row(
                    "SELECT sleep_ms, wake_ms FROM deadline_sleep WHERE name=?1 AND seq=?2",
                    params![self.name, self.seq],
                    |r| {
                        Ok(Sleep {
                            start: r.get(0)?,
                            end: r.get(1)?,
                        })
                    },
                )
                .optional()?
                .filter(|s| self.valid_sleep(s));
        }
        Ok(())
    }

    pub(super) fn sleep_evidence(&self) -> Value {
        let (
            Some(sleep),
            Some(deadline),
            Some(Step::Activity {
                timeout_ms: Some(limit),
                ..
            }),
        ) = (self.deadline_sleep, self.deadline_ms, self.step())
        else {
            return json!({"status": "unknown"});
        };
        let start = deadline - limit;
        if sleep.end <= start {
            return json!({"status": "none"});
        }
        // A more recent sleep can obscure an earlier one. Never attribute
        // time after the deadline (including a late commit) to the budget.
        if sleep.start >= deadline {
            return json!({"status": "unknown"});
        }
        json!({
            "status": "overlap",
            "sleepUnixMs": sleep.start,
            "wakeUnixMs": sleep.end,
            "overlapMs": sleep.end.min(deadline) - sleep.start.max(start),
            "coveredDeadline": deadline < sleep.end,
        })
    }
}
