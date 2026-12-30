//! Whether the work of each schedule succeeds, apart from whether the worker
//! is alive. This only reads. It counts scheduled runs by their slots, never
//! activity attempts, and it reports nothing that an application wrote.
use super::has_table;
use crate::{
    calendar::{MAX_WINDOW, MINUTE_MS},
    ledger::{Ledger, Phase, Run, admission, load_for_app},
    native::ids,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde::Serialize;
use serde_json::{Value, json};

/// How many of the newest runs `recent` counts.
const RECENT: usize = 20;

/// Failures that Wharfie itself reports. An application chooses every other
/// code, so those are all `activity-failed`.
const CATEGORIES: [&str; 10] = [
    "duplicate-effect-id",
    "effect-handler-failed",
    "effect-handler-unavailable",
    "effect-limit",
    "effect-undelivered",
    "interrupted",
    "invalid-effect-request",
    "invalid-input",
    "log-limit",
    "protocol-failed",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Health {
    /// What became of the newest slot.
    state: &'static str,
    /// Admission is paused, so no slot starts until it resumes.
    paused: bool,
    last_due: Option<u64>,
    last_terminal: Option<Terminal>,
    last_success: Option<u64>,
    /// Failed slots since the newest successful one. Those that were cancelled,
    /// are open or have no known outcome neither count nor end the sequence.
    consecutive_failures: usize,
    /// Every run that hasn't stopped, also if it waits for a timer or a signal.
    running: usize,
    recent: Recent,
    coverage: Coverage,
    /// The oldest slot that was searched for a success.
    #[serde(skip)]
    since: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Terminal {
    name: String,
    status: &'static str,
    scheduled_at: u64,
    finished_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_category: Option<&'static str>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Recent {
    runs: usize,
    succeeded: usize,
    failed: usize,
    cancelled: usize,
    uncertain: usize,
    retired_unknown: usize,
    running: usize,
    /// Due minutes that a later one of these runs stands for.
    skipped_slots: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    status: &'static str,
    reasons: Vec<&'static str>,
    oldest_retained: Option<u64>,
    /// Without this, a null `lastSuccess` doesn't mean that there was none,
    /// and there may have been more consecutive failures.
    last_success_known: bool,
}

/// One slot that started a run. A login can start one without a due minute.
struct Slot {
    name: String,
    scheduled: u64,
    /// The last minute that had been decided before a due one.
    after: Option<u64>,
    skipped: u64,
}

fn category(run: &Run) -> Option<&'static str> {
    let Phase::Failed { error } = &run.phase else {
        return None;
    };
    if run.deadline_exceeded {
        return Some("deadline-exceeded");
    }
    if error["code"] == "activity-not-started" && error["name"] == "ActivityLaunchError" {
        return Some("activity-not-started");
    }
    let known = CATEGORIES.into_iter().find(|code| error["code"] == *code);
    Some(known.unwrap_or("activity-failed"))
}

/// Whether prune has removed a run between two retained slots. It keeps some
/// old runs for good, such as those of logins, so gaps aren't only at the
/// start. The name of a run is all that is left, but it follows from its slot.
fn hidden(db: &Connection, app_id: &str, id: &str, older: &Slot, newer: &Slot) -> Result<bool> {
    let last = newer.after.unwrap_or(newer.scheduled);
    if last.saturating_sub(older.scheduled) / MINUTE_MS > MAX_WINDOW {
        // Too many names to try.
        return Ok(true);
    }
    let mut pruned = db.prepare_cached("SELECT EXISTS(SELECT 1 FROM pruned_runs WHERE name=?1)")?;
    let mut scheduled = older.scheduled + MINUTE_MS;
    while scheduled <= last {
        let name = ids::occurrence(app_id, id, scheduled);
        if pruned.query_row([name], |row| row.get(0))? {
            return Ok(true);
        }
        scheduled += MINUTE_MS;
    }
    Ok(false)
}

fn has_pruned(db: &Connection) -> Result<bool> {
    // Every name of a scheduled run begins with `wso_`.
    Ok(has_table(db, "pruned_runs")?
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pruned_runs WHERE name>='wso_' AND name<'wso`')",
            [],
            |row| row.get(0),
        )?)
}

pub(super) fn read(db: &Connection, app_id: &str, id: &str, boundary: u64) -> Result<Health> {
    // Another revision may only look at a store that has no logins yet.
    let logins = has_table(db, "schedule_logins")?;
    let (first, last_due): (Option<u64>, Option<u64>) = db.query_row(
        "SELECT min(scheduled_ms), max(scheduled_ms) FROM schedule_occurrences
         WHERE schedule_id=?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let first_login: Option<u64> = if logins {
        let sql = "SELECT min(scheduled_ms) FROM schedule_logins WHERE schedule_id=?1";
        db.query_row(sql, [id], |row| row.get(0))?
    } else {
        None
    };
    let oldest = first.into_iter().chain(first_login).min();
    // Prune keeps the newest run of a schedule, so one without any had none.
    let pruned = oldest.is_some() && has_pruned(db)?;
    let mut reasons = Vec::new();
    if pruned {
        reasons.push("pruned");
    }
    // Only a reset or a handoff moves the boundary, and it doesn't say which.
    // A login can share the minute in which its schedule began.
    if first.is_some_and(|first| first <= boundary)
        || first_login.is_some_and(|first| first < boundary)
    {
        reasons.push("reset-or-handoff");
    }

    let only = "UNION ALL SELECT name, scheduled_ms, NULL, 0, 1, rowid FROM schedule_logins
         WHERE schedule_id=?1 AND mode='only'";
    let mut slots = db.prepare(&format!(
        "SELECT name, scheduled_ms, after_ms, skipped, 0, rowid FROM schedule_occurrences
         WHERE schedule_id=?1 {} ORDER BY 2 DESC, 5 DESC, 6 DESC",
        if logins { only } else { "" }
    ))?;
    let slots = slots.query_map([id], |row| {
        Ok(Slot {
            name: row.get(0)?,
            scheduled: row.get(1)?,
            after: row.get(2)?,
            skipped: row.get(3)?,
        })
    })?;
    let mut state = "no-history";
    let mut recent = Recent::default();
    let mut last_terminal = None;
    let mut last_success: Option<u64> = None;
    let mut consecutive_failures = 0;
    let mut since = None;
    // Search back to the newest success, but never past a gap.
    let (mut found, mut gap) = (false, false);
    let mut newer: Option<Slot> = None;
    // A slow overlapping run can finish after twenty newer slots. Once
    // the streak is known, only replay older runs that could move the
    // success timestamp forward. The event key is (name, seq).
    let mut latest = db.prepare(
        "SELECT (SELECT observed_ms FROM events
                 WHERE name=?1 ORDER BY seq DESC LIMIT 1)",
    )?;
    for (index, slot) in slots.enumerate() {
        let slot = slot?;
        if index >= RECENT && last_terminal.is_some() {
            if gap {
                break;
            }
            if let Some(success) = last_success {
                let at: Option<u64> = latest.query_row([&slot.name], |row| row.get(0))?;
                if at.is_none_or(|at| at <= success) {
                    continue;
                }
            }
        }
        let run = load_for_app(db, &slot.name, app_id)?.context("missing scheduled run")?;
        let (outcome, count) = match run.phase {
            Phase::Completed => ("succeeded", &mut recent.succeeded),
            Phase::Failed { .. } => ("failed", &mut recent.failed),
            Phase::Cancelled => ("cancelled", &mut recent.cancelled),
            Phase::Uncertain => ("uncertain", &mut recent.uncertain),
            Phase::Retired { .. } => ("retired-unknown", &mut recent.retired_unknown),
            Phase::Ready | Phase::Started | Phase::Waiting { .. } | Phase::SignalWaiting => {
                ("running", &mut recent.running)
            }
        };
        if index == 0 {
            state = outcome;
        }
        if index < RECENT {
            *count += 1;
            recent.runs += 1;
            recent.skipped_slots += slot.skipped;
        }
        if last_terminal.is_none() && run.settled() {
            last_terminal = Some(Terminal {
                name: slot.name.clone(),
                status: run.status(),
                scheduled_at: slot.scheduled,
                finished_at: run.last_observed_ms(),
                error_category: category(&run),
            });
        }
        if !found && !gap {
            gap = match &newer {
                Some(newer) if pruned => hidden(db, app_id, id, &slot, newer)?,
                _ => false,
            };
        }
        if !found && !gap {
            since = Some(slot.scheduled);
            found = matches!(run.phase, Phase::Completed);
            consecutive_failures += usize::from(matches!(run.phase, Phase::Failed { .. }));
        }
        if matches!(run.phase, Phase::Completed) {
            last_success = last_success.max(run.last_observed_ms());
        }
        newer = Some(slot);
    }
    let running = db.query_row(
        &format!(
            "SELECT count(*) FROM pending p WHERE EXISTS(
                 SELECT 1 FROM schedule_occurrences WHERE name=p.name AND schedule_id=?1) {}",
            if logins {
                "OR EXISTS(SELECT 1 FROM schedule_logins WHERE name=p.name AND schedule_id=?1)"
            } else {
                ""
            }
        ),
        params![id],
        |row| row.get(0),
    )?;
    Ok(Health {
        state,
        paused: admission::is_paused(db)?,
        last_due,
        last_terminal,
        last_success: last_success.filter(|_| found),
        consecutive_failures,
        running,
        recent,
        coverage: Coverage {
            status: match (oldest, reasons.is_empty()) {
                (None, _) => "none",
                (_, true) => "complete",
                (_, false) => "truncated",
            },
            reasons,
            oldest_retained: oldest,
            last_success_known: found || (!gap && !pruned),
        },
        since,
    })
}

/// What an operator accepts of one schedule, or of each.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Limits {
    pub schedule: Option<String>,
    /// So many failed slots in a row are too many.
    pub failures: Option<usize>,
    pub success_age_ms: Option<u64>,
}

impl Limits {
    /// What this schedule exceeds, or may exceed as far as anyone can tell. A
    /// schedule that never had a run exceeds nothing.
    fn issues(&self, id: &str, health: &Health, now: u64) -> Vec<Value> {
        let mut issues = Vec::new();
        let known = health.coverage.last_success_known;
        let failures = health.consecutive_failures;
        if let Some(limit) = self.failures {
            let code = if failures >= limit {
                Some("consecutive-failures")
            } else {
                (failures > 0 && !known).then_some("consecutive-failures-unknown")
            };
            issues.extend(code.map(
                |code| json!({"code": code, "scheduleId": id, "consecutiveFailures": failures}),
            ));
        }
        if let (Some(limit), Some(since)) = (self.success_age_ms, health.since) {
            let old = now.saturating_sub(health.last_success.unwrap_or(since)) > limit;
            let code = if old {
                Some("no-recent-success")
            } else {
                (!known).then_some("last-success-unknown")
            };
            issues.extend(code.map(
                |code| json!({"code": code, "scheduleId": id, "lastSuccess": health.last_success}),
            ));
        }
        issues
    }
}

impl Ledger {
    /// Like `trigger_status`, for the selected schedules. With a threshold it
    /// adds a `check`, and returns whether every one of them passes.
    pub(crate) fn check_triggers(&mut self, limits: &Limits, now: u64) -> Result<(Value, bool)> {
        let (mut status, mut health) = self.read_triggers()?;
        if let Some(only) = &limits.schedule {
            health.retain(|(id, _)| id == only);
            ensure!(!health.is_empty(), "no worker has observed schedule {only}");
            let schedules = status["schedules"].as_array_mut().context("schedules")?;
            schedules.retain(|schedule| schedule["scheduleId"] == **only);
        }
        if limits.failures.is_none() && limits.success_age_ms.is_none() {
            return Ok((status, true));
        }
        let issues: Vec<_> = health
            .iter()
            .flat_map(|(id, health)| limits.issues(id, health, now))
            .collect();
        let healthy = issues.is_empty();
        status["check"] = json!({
            "healthy": healthy,
            "observedAtUnixMs": now,
            "maxConsecutiveFailures": limits.failures,
            "maxSuccessAgeMs": limits.success_age_ms,
            "issues": issues,
        });
        Ok((status, healthy))
    }
}
