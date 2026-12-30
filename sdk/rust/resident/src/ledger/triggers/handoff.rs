//! What becomes of the schedules when another revision takes over a store.
//!
//! A schedule keeps its progress only if its whole definition stays the same.
//! For any other, the operator has to say that it begins again, or that it is
//! gone. The handoff publishes all of that with the new revision or changes
//! nothing, so there is no revision whose progress is only found out later.
use super::{Cursor, SCHEMA, has_tables, latest, verify_all_logins};
use crate::{calendar::minute, triggers::Schedule};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{BTreeMap, BTreeSet};

/// The policy and the progress of each schedule of one revision.
type Progress = BTreeMap<String, (String, Cursor)>;

/// Find the progress of every schedule that `revision` declares. The binding
/// lists them, so that a missing one is noticed by a revision that never
/// declared it. A store in which no worker observed a schedule has none.
pub(crate) fn progress(db: &Connection, app_id: &str, revision: &str) -> Result<Progress> {
    if !has_tables(db)? {
        return Ok(Progress::new());
    }
    // A development build recorded only the revision. Its surviving cursors
    // cannot establish which declarations, if any, have since been lost.
    let has_declarations: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('schedule_binding') WHERE name='schedules')",
        [],
        |row| row.get(0),
    )?;
    ensure!(
        has_declarations,
        "incomplete schedule binding: use the original executable and store; \
         the declared schedules cannot be recovered from cursors alone"
    );
    let (bound, declared): (String, String) = db
        .query_row(
            "SELECT revision, schedules FROM schedule_binding",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("the progress of the schedules is missing")?;
    ensure!(
        bound == revision,
        "the progress of the schedules belongs to revision {bound}"
    );
    let declared: BTreeMap<String, String> = serde_json::from_str(&declared)?;
    let progress = declared
        .into_iter()
        .map(|(id, policy)| {
            let cursor = db
                .query_row(
                    "SELECT boundary_ms, horizon_ms, observed_ms FROM schedule_cursors
                     WHERE schedule_id=?1 AND policy_id=?2 AND revision=?3",
                    params![id, policy, revision],
                    |row| {
                        Ok(Cursor {
                            boundary: row.get(0)?,
                            horizon: row.get(1)?,
                            observed: row.get(2)?,
                        })
                    },
                )
                .optional()?;
            let cursor = cursor.with_context(|| {
                format!("schedule {id}: its progress is missing or belongs to another definition")
            })?;
            Ok((id, (policy, cursor)))
        })
        .collect::<Result<Progress>>()?;
    let count: usize = db.query_row(
        "SELECT count(*) FROM schedule_cursors WHERE revision=?1",
        [revision],
        |row| row.get(0),
    )?;
    ensure!(
        count == progress.len(),
        "a schedule is missing from its binding"
    );
    verify_all_logins(db, app_id)?;
    Ok(progress)
}

/// The schedules that are new, changed or gone.
fn differences(previous: &Progress, schedules: &[Schedule]) -> BTreeSet<String> {
    let next: BTreeMap<_, _> = schedules.iter().map(|s| (&s.id, &s.policy_id)).collect();
    let same = |id: &&String| {
        let policy = previous.get(*id).map(|(policy, _)| policy);
        policy == next.get(*id).copied()
    };
    let ids: BTreeSet<_> = previous.keys().chain(next.keys().copied()).collect();
    ids.into_iter().filter(|id| !same(id)).cloned().collect()
}

/// The schedules that a handoff from `revision` has to name.
pub(in crate::ledger) fn review(
    db: &Connection,
    app_id: &str,
    revision: &str,
    schedules: &[Schedule],
) -> Result<BTreeSet<String>> {
    Ok(differences(&progress(db, app_id, revision)?, schedules))
}

/// Give the schedules of the next revision their progress. The caller selects
/// that revision in the same transaction, after all earlier work has settled.
pub(in crate::ledger) fn hand_off(
    db: &Connection,
    app_id: &str,
    from: &str,
    to: (&str, i64),
    schedules: &[Schedule],
    reset: &[String],
    now: u64,
) -> Result<BTreeSet<String>> {
    let previous = progress(db, app_id, from)?;
    let expected = differences(&previous, schedules);
    let named: BTreeSet<_> = reset.iter().cloned().collect();
    ensure!(
        named.len() == reset.len(),
        "--reset-schedule repeats a name"
    );
    if named != expected {
        let list = |ids: &BTreeSet<String>| ids.iter().cloned().collect::<Vec<_>>().join(" ");
        ensure!(
            !expected.is_empty(),
            "every schedule is the same in both revisions, so --reset-schedule must not name {}",
            list(&named)
        );
        anyhow::bail!(
            "these schedules are new, changed or gone, and would not catch up on anything that \
             they missed; review them, then add exactly --reset-schedule {}",
            list(&expected)
        );
    }
    db.execute_batch(SCHEMA)?;
    for schedule in schedules {
        let kept = previous.get(&schedule.id).map(|(_, cursor)| *cursor);
        match kept.filter(|_| !expected.contains(&schedule.id)) {
            // Its last run has settled, so nothing is left to coalesce with.
            Some(Cursor {
                horizon, observed, ..
            }) => place(db, schedule, to, horizon, observed)?,
            None => begin(db, schedule, to, now)?,
        }
    }
    bind(db, to.0, schedules)?;
    Ok(expected)
}

/// Let a schedule begin now. Not even a clock that went back, or a schedule
/// that was gone for a while, can repeat an occurrence.
pub(super) fn begin(db: &Connection, schedule: &Schedule, to: (&str, i64), now: u64) -> Result<()> {
    let earlier: Option<(u64, u64)> = db
        .query_row(
            "SELECT horizon_ms, observed_ms FROM schedule_cursors WHERE schedule_id=?1",
            [&schedule.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (horizon, observed) = earlier.unwrap_or_default();
    let last = latest(db, &schedule.id)?.map_or(0, |(_, minute)| minute);
    let horizon = minute(now).max(horizon).max(last);
    place(db, schedule, to, horizon, now.max(observed))
}

fn place(
    db: &Connection,
    schedule: &Schedule,
    (revision, epoch): (&str, i64),
    horizon: u64,
    observed: u64,
) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO schedule_cursors(schedule_id, revision, definition_id,
             policy_id, boundary_ms, horizon_ms, observed_ms, epoch)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)",
        params![
            schedule.id,
            revision,
            schedule.definition_id,
            schedule.policy_id,
            horizon,
            observed,
            epoch
        ],
    )?;
    Ok(())
}

/// Record which schedules this revision has. A schedule that is gone leaves
/// its progress behind, as the earliest minute at which it could come back.
pub(super) fn bind(db: &Connection, revision: &str, schedules: &[Schedule]) -> Result<()> {
    super::wake::bind(db, revision, schedules)?;
    let declared: BTreeMap<_, _> = schedules.iter().map(|s| (&s.id, &s.policy_id)).collect();
    db.execute(
        "INSERT OR REPLACE INTO schedule_binding(slot, revision, schedules) VALUES (1, ?1, ?2)",
        params![revision, serde_json::to_string(&declared)?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Host, Identity, Runner, Start, Triggers,
        ledger::{Ledger, Request, admission::admission_status},
        native::manifest::Manifest,
        triggers::Service,
    };
    use serde_json::{Value, json};
    use std::path::Path;

    const HOUR: u64 = 60 * 60_000;
    /// 2026-05-01T12:30Z, long before any handoff in these tests.
    const START: u64 = 1_777_638_600_000;
    const ONE: u64 = START + HOUR / 2;

    /// One revision, with an hourly schedule for each name and cron expression.
    struct Revision(Manifest, &'static str);

    impl Host for Revision {
        fn identity(&self) -> Identity {
            Identity {
                app_id: "handoffs".into(),
                revision_id: self.1.into(),
            }
        }

        fn prepare(&self, name: &str, start: Start) -> Result<Request> {
            let Start::Workflow(id, input) = start else {
                anyhow::bail!("expected a workflow");
            };
            self.0.start_workflow(self.1, name, &id, input)
        }

        fn triggers(&self) -> Result<Triggers> {
            self.0.triggers(self.1)
        }

        fn runner(&self, _: &Path) -> Result<Box<dyn Runner>> {
            unreachable!()
        }

        fn evidence(&self, _: &Path) -> Result<Value> {
            unreachable!()
        }
    }

    impl Revision {
        fn new(id: &'static str, schedules: &[(&str, &str)]) -> Result<Self> {
            // Another plan for the same workflow doesn't change a schedule.
            let mut manifest = json!({
                "kind": "wharfie.native-app", "schemaVersion": 1, "app": {"id": "handoffs"},
                "workflows": {"work": {"steps": [{"id": id, "kind": "signal"}]}},
            });
            for (name, cron) in schedules {
                manifest["schedules"][name] = json!({
                    "cron": cron, "workflow": "work", "input": null,
                    "missed": "latest", "overlap": "coalesce",
                });
            }
            let text = manifest.to_string();
            Ok(Self(Manifest::parse(&text, [].into_iter())?, id))
        }

        fn open(&self, root: &Path) -> Result<Ledger> {
            Ledger::open_with_identity(root, true, self.identity(), false)
        }

        /// Run a worker that looks at the clock at each of these times.
        fn work(&self, root: &Path, times: &[u64]) -> Result<()> {
            let mut db = self.open(root)?;
            let epoch = db.acquire_worker(None)?;
            let mut service = Service::open(self, false)?;
            let bound = db.bind_schedules(epoch, &service.schedules, times[0]);
            let looked = bound.and_then(|_| {
                let mut times = times.iter();
                times.try_for_each(|now| service.observe(&mut db, epoch, *now))
            });
            db.drain(epoch)?;
            db.release_worker(epoch)?;
            looked
        }

        fn settle(&self, root: &Path) -> Result<()> {
            let mut db = self.open(root)?;
            let names = |db: &Ledger| -> Result<Vec<String>> {
                let mut names = db.0.prepare("SELECT name FROM pending")?;
                let names = names.query_map([], |row| row.get(0))?;
                Ok(names.collect::<rusqlite::Result<_>>()?)
            };
            for name in names(&db)? {
                db.signal(&name, self.1, &name, Value::Null)?;
            }
            Ok(())
        }

        fn pause(&self, root: &Path, version: u64) -> Result<()> {
            self.open(root)?.pause_admission(version).map(|_| ())
        }

        fn take(&self, root: &Path, from: &Self, version: u64, reset: &[&str]) -> Result<Value> {
            let reset: Vec<_> = reset.iter().map(|id| (*id).to_owned()).collect();
            let schedules = self.triggers()?.schedules;
            self.open(root)?
                .handoff_revision(from.1, version, &schedules, &reset)
        }

        fn status(&self, root: &Path) -> Result<Value> {
            admission_status(root, &self.identity(), &self.triggers()?.schedules, START)
        }

        fn progress(&self, root: &Path) -> Result<Progress> {
            progress(&self.open(root)?.0, &self.identity().app_id, self.1)
        }
    }

    fn refused(result: Result<Value>, reason: &str) {
        let error = format!("{:#}", result.unwrap_err());
        assert!(error.contains(reason), "{error}");
    }

    const HOURLY: &str = "0 * * * *";
    const DAILY: &str = "0 0 * * *";

    #[test]
    fn a_handoff_carries_what_is_the_same_and_names_everything_else() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path();
        let old = Revision::new(
            "one",
            &[("changed", DAILY), ("gone", DAILY), ("same", HOURLY)],
        )?;
        let new = Revision::new(
            "two",
            &[("added", DAILY), ("changed", HOURLY), ("same", HOURLY)],
        )?;
        old.work(root, &[START, ONE])?;
        old.settle(root)?;
        old.pause(root, 0)?;
        let status = new.status(root)?;
        assert_eq!(
            status["resetSchedules"],
            json!(["added", "changed", "gone"])
        );
        assert_eq!(status["scheduleError"], Value::Null);
        assert_eq!(status["quiescence"]["readyForHandoff"], true);
        assert_eq!(old.status(root)?["resetSchedules"], json!([]));

        let before = old.progress(root)?;
        let exactly = "--reset-schedule added changed gone";
        for reset in [
            &[][..],
            &["added", "changed"],
            &["added", "changed", "gone", "same"],
            &["added", "changed", "gone", "unknown"],
        ] {
            refused(new.take(root, &old, 1, reset), exactly);
        }
        let twice = ["added", "changed", "gone", "gone"];
        refused(new.take(root, &old, 1, &twice), "repeats");
        // Even a failure at the very end leaves the old revision as it was.
        let db = old.open(root)?;
        db.0.execute_batch(
            "CREATE TRIGGER lose BEFORE INSERT ON schedule_binding
             BEGIN SELECT RAISE(ABORT, 'lost binding'); END;",
        )?;
        let reset = ["gone", "added", "changed"];
        refused(new.take(root, &old, 1, &reset), "lost binding");
        db.0.execute_batch("DROP TRIGGER lose")?;
        assert_eq!(old.progress(root)?, before);
        assert_eq!(old.status(root)?["recorded"]["revisionMatches"], true);

        let receipt = new.take(root, &old, 1, &reset)?;
        assert_eq!(receipt["resetSchedules"], status["resetSchedules"]);
        // All of this is known before any worker has started.
        let after = new.progress(root)?;
        assert_eq!(after["same"].1.boundary, ONE);
        assert_eq!(after["same"].1.horizon, before["same"].1.horizon);
        assert_eq!(after["same"].1.observed, before["same"].1.observed);
        for id in ["added", "changed"] {
            assert!(after[id].1.horizon > ONE, "{id}");
        }
        assert!(old.progress(root).is_err());
        let shown = new.open(root)?.trigger_status()?;
        let shown = shown["schedules"].as_array().context("schedules")?.len();
        assert_eq!(shown, 3, "a schedule that is gone still counts");

        // The first worker catches up from there, once.
        new.work(root, &[ONE + 3 * HOUR, ONE + 3 * HOUR + 1])?;
        let runs: Vec<(u64, u64)> = {
            let db = new.open(root)?;
            let mut rows = db.0.prepare(
                "SELECT scheduled_ms, skipped FROM schedule_occurrences
                 WHERE schedule_id='same' ORDER BY scheduled_ms",
            )?;
            let rows = rows.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        assert_eq!(runs, [(ONE, 0), (ONE + 3 * HOUR, 2)]);
        Ok(())
    }

    #[test]
    fn revisions_without_a_worker_neither_lose_nor_hide_progress() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path();
        let one = Revision::new("one", &[("gone", HOURLY), ("same", HOURLY)])?;
        let two = Revision::new("two", &[("same", HOURLY)])?;
        let three = Revision::new("three", &[("gone", HOURLY), ("same", HOURLY)])?;
        one.work(root, &[START, ONE])?;
        one.settle(root)?;
        // The clock was far ahead when this one was last looked at.
        let future = 4_102_444_800_000_u64;
        one.open(root)?.0.execute(
            "UPDATE schedule_cursors SET horizon_ms=?1, observed_ms=?1 WHERE schedule_id='gone'",
            [future],
        )?;
        one.pause(root, 0)?;
        two.take(root, &one, 1, &["gone"])?;
        // An operator can move a schedule whose last run is of revision one.
        let moved = ONE + 2 * HOUR;
        let same = &two.triggers()?.schedules[0];
        two.open(root)?.reset_schedule(same, moved)?;
        two.pause(root, 2)?;
        // It is new again, although its definition is that of revision one.
        refused(three.take(root, &two, 3, &[]), "--reset-schedule gone");
        three.take(root, &two, 3, &["gone"])?;
        let progress = three.progress(root)?;
        assert_eq!(progress["same"].1.horizon, moved);
        assert_eq!(progress["gone"].1.horizon, future);

        // Rolling back is one more handoff, also without a worker in between.
        three.pause(root, 4)?;
        one.take(root, &three, 5, &[])?;
        assert_eq!(one.progress(root)?["same"].1.horizon, moved);
        assert_eq!(one.progress(root)?["gone"].1.horizon, future);
        Ok(())
    }

    #[test]
    fn a_store_whose_schedules_never_ran_has_no_progress_to_lose() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path();
        let one = Revision::new("one", &[("same", HOURLY)])?;
        let two = Revision::new("two", &[("same", HOURLY)])?;
        // A worker that is asked to stop before it begins doesn't begin them.
        let mut db = one.open(root)?;
        let epoch = db.acquire_worker(None)?;
        db.request_stop(epoch)?;
        let mut service = Service::open(&one, false)?;
        assert!(service.start(&mut db, epoch)?.is_none());
        service.turn(&mut db, epoch)?;
        db.release_worker(epoch)?;
        assert!(one.progress(root)?.is_empty());
        assert_eq!(one.status(root)?["resetSchedules"], json!([]));
        one.pause(root, 0)?;
        refused(two.take(root, &one, 1, &[]), "--reset-schedule same");
        two.take(root, &one, 1, &["same"])?;

        // From here on a missing table is a loss, and not a first start.
        two.open(root)?
            .0
            .execute_batch("DROP TABLE schedule_binding")?;
        let error = two.work(root, &[START]).unwrap_err();
        assert!(error.to_string().contains("is missing"), "{error}");
        Ok(())
    }

    #[test]
    fn nothing_replaces_progress_that_is_missing() -> Result<()> {
        let one = Revision::new("one", &[("gone", HOURLY), ("same", HOURLY)])?;
        let two = Revision::new("two", &[("same", HOURLY)])?;
        for (change, reason) in [
            (
                "DELETE FROM schedule_cursors WHERE schedule_id='same'",
                "schedule same",
            ),
            // The next revision doesn't know that this one existed.
            (
                "DELETE FROM schedule_cursors WHERE schedule_id='gone'",
                "schedule gone",
            ),
            (
                "UPDATE schedule_cursors SET policy_id='other' WHERE schedule_id='same'",
                "schedule same",
            ),
            ("DELETE FROM schedule_cursors", "schedule gone"),
            ("DELETE FROM schedule_binding", "is missing"),
            ("DROP TABLE schedule_binding", "is missing"),
            ("DROP TABLE schedule_occurrences", "is missing"),
            ("DROP TABLE webhook_starts", "is missing"),
            (
                "ALTER TABLE schedule_binding DROP COLUMN schedules",
                "incomplete schedule binding",
            ),
            (
                "UPDATE schedule_binding SET schedules='{}'",
                "missing from its binding",
            ),
            (
                "UPDATE schedule_binding SET revision='zero'",
                "belongs to revision zero",
            ),
        ] {
            let root = tempfile::tempdir()?;
            let root = root.path();
            one.work(root, &[START, ONE])?;
            one.settle(root)?;
            let db = one.open(root)?;
            db.0.execute_batch(change)?;
            one.pause(root, 0)?;
            let status = two.status(root)?;
            let error = status["scheduleError"].as_str().context(change)?;
            assert!(error.contains(reason), "{change}: {error}");
            assert_eq!(status["quiescence"]["readyForHandoff"], false, "{change}");
            for reset in [&["gone"][..], &["gone", "same"]] {
                refused(two.take(root, &one, 1, reset), reason);
            }
            refused(one.open(root)?.resume_admission(1), reason);
            let error = one.work(root, &[ONE]).unwrap_err().to_string();
            assert!(error.contains(reason), "{change}: {error}");
            assert_eq!(one.status(root)?["state"], "PAUSED");
        }
        Ok(())
    }
}
