//! Quiescent revision admission control and handoff for upgrades and rollback.
//! Auxiliary tables are created via `CREATE TABLE IF NOT EXISTS`, preserving
//! `PRAGMA user_version = 4` and keeping all prior run history immutable.
use super::{
    Ledger, destination, inspect,
    jobs::{self, Successor},
    triggers::handoff,
};
use crate::{
    host::{Host, Identity},
    triggers::Schedule,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};
use std::path::Path;

const ADMISSION_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS admission (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        state TEXT NOT NULL CHECK (state IN ('OPEN', 'PAUSED')),
        version INTEGER NOT NULL CHECK (version >= 0),
        selected_revision TEXT,
        paused_revision TEXT,
        previous_revision TEXT,
        updated_ms INTEGER NOT NULL,
        CHECK ((state = 'OPEN') = (selected_revision IS NOT NULL AND paused_revision IS NULL)),
        CHECK ((state = 'PAUSED') = (paused_revision IS NOT NULL AND selected_revision IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS revision_handoffs (
        version INTEGER PRIMARY KEY,
        from_revision TEXT NOT NULL,
        to_revision TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        observed_ms INTEGER NOT NULL
    ) STRICT;";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthoritySnapshot {
    pub revision: String,
    pub epoch: i64,
    pub mode: String,
    pub owner: Option<String>,
}

impl AuthoritySnapshot {
    pub fn is_idle(&self) -> bool {
        self.mode == "IDLE" && self.owner.is_none()
    }

    pub fn to_json(&self, inspecting_revision: &str) -> Value {
        json!({
            "revisionId": self.revision,
            "epoch": self.epoch,
            "mode": self.mode,
            "owner": self.owner,
            "revisionMatches": self.revision == inspecting_revision,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdmissionSnapshot {
    pub state: String,
    pub version: u64,
    pub selected_revision: Option<String>,
    pub paused_revision: Option<String>,
    pub previous_revision: Option<String>,
    pub handoff_count: usize,
    pub updated_ms: u64,
}

impl AdmissionSnapshot {
    pub fn to_json(&self) -> Value {
        json!({
            "state": self.state,
            "version": self.version,
            "selectedRevisionId": self.selected_revision,
            "pausedRevisionId": self.paused_revision,
            "previousRevisionId": self.previous_revision,
            "handoffCount": self.handoff_count,
            "updatedAtUnixMs": self.updated_ms,
        })
    }
}

fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

pub(crate) fn read_authority(db: &Connection) -> Result<AuthoritySnapshot> {
    let authority = db
        .query_row(
            "SELECT revision, epoch, mode, owner FROM authority WHERE slot=1",
            [],
            |row| {
                Ok(AuthoritySnapshot {
                    revision: row.get(0)?,
                    epoch: row.get(1)?,
                    mode: row.get(2)?,
                    owner: row.get(3)?,
                })
            },
        )
        .context("missing store authority row")?;
    ensure!(!authority.revision.is_empty(), "empty authority revision");
    ensure!(authority.epoch >= 0, "negative authority epoch");
    ensure!(
        matches!(
            authority.mode.as_str(),
            "IDLE" | "FOREGROUND" | "RUNNING" | "DRAINING"
        ),
        "unknown authority mode {}",
        authority.mode
    );
    ensure!(
        (authority.mode == "FOREGROUND") == authority.owner.is_some(),
        "inconsistent authority owner"
    );
    Ok(authority)
}

pub(super) fn handoff_count(db: &Connection) -> Result<usize> {
    if !table_exists(db, "revision_handoffs")? {
        return Ok(0);
    }
    Ok(db.query_row("SELECT count(*) FROM revision_handoffs", [], |r| r.get(0))?)
}

/// Whether `revision` ran the store at this epoch and handed it over later.
pub(super) fn handed_over(db: &Connection, revision: &str, epoch: i64) -> Result<bool> {
    Ok(table_exists(db, "revision_handoffs")?
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM revision_handoffs WHERE from_revision=?1 AND epoch>?2)",
            params![revision, epoch],
            |r| r.get(0),
        )?)
}

pub(crate) fn read_admission(
    db: &Connection,
    authority: &AuthoritySnapshot,
) -> Result<AdmissionSnapshot> {
    // The first pause creates both tables and its row atomically. Losing
    // either must not reopen admission, even before the first handoff.
    let has_history = table_exists(db, "revision_handoffs")?;
    if !table_exists(db, "admission")? {
        ensure!(!has_history, "admission table is missing");
        return Ok(AdmissionSnapshot {
            state: "OPEN".into(),
            version: 0,
            selected_revision: Some(authority.revision.clone()),
            paused_revision: None,
            previous_revision: None,
            handoff_count: 0,
            updated_ms: 0,
        });
    }
    ensure!(has_history, "admission handoff history is missing");
    let handoff_count = handoff_count(db)?;
    let snapshot = db
        .query_row(
            "SELECT state, version, selected_revision, paused_revision, previous_revision, updated_ms
             FROM admission WHERE slot=1",
            [],
            |row| {
                Ok(AdmissionSnapshot {
                    state: row.get(0)?,
                    version: row.get(1)?,
                    selected_revision: row.get(2)?,
                    paused_revision: row.get(3)?,
                    previous_revision: row.get(4)?,
                    handoff_count,
                    updated_ms: row.get(5)?,
                })
            },
        )
        .optional()?
        .context("admission row is missing")?;
    match snapshot.state.as_str() {
        "OPEN" => {
            ensure!(
                snapshot.selected_revision.as_deref() == Some(authority.revision.as_str())
                    && snapshot.paused_revision.is_none(),
                "admission open state disagrees with authority revision"
            );
        }
        "PAUSED" => {
            ensure!(
                snapshot.paused_revision.as_deref() == Some(authority.revision.as_str())
                    && snapshot.selected_revision.is_none(),
                "admission paused state disagrees with authority revision"
            );
        }
        other => bail!("invalid admission state {other}"),
    }
    Ok(snapshot)
}

pub(crate) fn is_paused(db: &Connection) -> Result<bool> {
    let authority = read_authority(db)?;
    let admission = read_admission(db, &authority)?;
    Ok(admission.state == "PAUSED")
}

/// Inspect a store for the revision of `host`, which has these schedules. For
/// another revision than the selected one, that includes what its handoff has
/// to name and which runtime jobs it can't carry on.
pub(crate) fn host_status(
    root: &Path,
    host: &dyn Host,
    schedules: &[Schedule],
    now_ms: u64,
) -> Result<Value> {
    status(root, &host.identity(), Some(host), schedules, now_ms)
}

/// Without a host, no other revision can carry on a job.
#[cfg(test)]
pub(crate) fn admission_status(
    root: &Path,
    identity: &Identity,
    schedules: &[Schedule],
    now_ms: u64,
) -> Result<Value> {
    status(root, identity, None, schedules, now_ms)
}

fn status(
    root: &Path,
    identity: &Identity,
    host: Option<&dyn Host>,
    schedules: &[Schedule],
    now_ms: u64,
) -> Result<Value> {
    let Some(mut ledger) = inspect::open_read_only_app_for(root, identity)? else {
        return Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.admission-status",
            "authority": "none",
            "appId": identity.app_id,
            "revisionId": identity.revision_id,
            "observedAtUnixMs": now_ms,
            "controlStore": "absent",
            "state": "OPEN",
            "version": 0,
            "selectedRevisionId": Value::Null,
            "pausedRevisionId": Value::Null,
            "previousRevisionId": Value::Null,
            "handoffCount": 0,
            "updatedAtUnixMs": 0,
            "resetSchedules": [],
            "scheduleError": Value::Null,
            "recorded": Value::Null,
            "quiescence": {
                "quiescent": true,
                "authorityIdle": true,
                "runsQuiescent": true,
                "readyForHandoff": false,
                "totalRuns": 0,
                "scheduledJobs": 0,
                "blockedJobs": 0,
                "jobBlockers": [],
                "jobBlockersTruncated": false,
                "openOrUncertain": 0,
                "nonterminal": 0,
                "uncertain": 0,
                "unsettledEffects": 0,
                "unresolvedWriters": 0,
                "unresolvedWriterGroups": [],
                "blockers": [],
                "blockersTruncated": false,
            },
        }));
    };
    let tx = ledger.0.transaction()?;
    let authority = read_authority(&tx)?;
    let managed_worker_epoch = inspect::read_managed_worker(&tx, &authority)?;
    let admission = read_admission(&tx, &authority)?;
    let next = Successor::inspecting(&authority.revision, identity, host);
    let scan = inspect::scan_runs(&tx, &identity.app_id, &authority, now_ms, next)?;
    let (destination_status, destination_bound) =
        inspect::check_destination_status(&tx, &identity.app_id)?;
    let runs_quiescent = scan.runs_quiescent();
    let authority_idle = authority.is_idle();
    let quiescent = runs_quiescent && authority_idle;
    // A diagnosis must not fail because of what it finds.
    let review = if authority.revision == identity.revision_id {
        handoff::progress(&tx, &identity.app_id, &authority.revision).map(|_| Default::default())
    } else {
        handoff::review(&tx, &identity.app_id, &authority.revision, schedules)
    };
    let (reset, schedule_error) = match review {
        Ok(reset) => (reset, None),
        Err(error) => (Default::default(), Some(format!("{error:#}"))),
    };
    let ready_for_handoff = admission.state == "PAUSED"
        && quiescent
        && schedule_error.is_none()
        && inspect::destination_ready(destination_status);
    let mut recorded = authority.to_json(&identity.revision_id);
    recorded["managedWorkerEpoch"] = json!(managed_worker_epoch);
    let alive = inspect::worker_alive(&tx, &authority)?;
    recorded["workerAlive"] = json!(alive);
    recorded["managedWorkerActive"] = json!(alive && managed_worker_epoch == Some(authority.epoch));
    recorded["destinationBound"] = json!(destination_bound);
    recorded["destinationStatus"] = json!(destination_status);
    Ok(json!({
        "schemaVersion": 1,
        "kind": "wharfie.resident.admission-status",
        "authority": "none",
        "appId": identity.app_id,
        "revisionId": identity.revision_id,
        "observedAtUnixMs": now_ms,
        "controlStore": "present",
        "state": admission.state,
        "version": admission.version,
        "selectedRevisionId": admission.selected_revision,
        "pausedRevisionId": admission.paused_revision,
        "previousRevisionId": admission.previous_revision,
        "handoffCount": admission.handoff_count,
        "updatedAtUnixMs": admission.updated_ms,
        "resetSchedules": reset,
        "scheduleError": schedule_error,
        "recorded": recorded,
        "quiescence": scan.quiescence_json(&authority, ready_for_handoff),
    }))
}

impl Ledger {
    pub fn pause_admission(&mut self, expected_version: u64) -> Result<Value> {
        self.pause(expected_version, None)
    }

    // The receipt and the pause must survive together. A later installer
    // may unwind its own interrupted pause, never an operator's pause.
    pub(crate) fn service_paused(&self, owner: &str, version: u64) -> Result<bool> {
        Ok(table_exists(&self.0, "service_pause")?
            && self.0.query_row(
                "SELECT EXISTS(SELECT 1 FROM service_pause WHERE owner=?1 AND version=?2)",
                params![owner, version],
                |row| row.get(0),
            )?)
    }

    pub(crate) fn pause(&mut self, expected_version: u64, service: Option<&str>) -> Result<Value> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let authority = read_authority(&tx)?;
        ensure!(
            authority.revision == self.1.revision_id,
            "data root belongs to a different application revision"
        );
        let current = read_admission(&tx, &authority)?;
        ensure!(current.state == "OPEN", "admission is already paused");
        ensure!(
            current.version == expected_version,
            "admission version mismatch (expected {}, actual {}); inspect admission status",
            expected_version,
            current.version
        );
        tx.execute_batch(ADMISSION_SCHEMA)?;
        let next_version = current
            .version
            .checked_add(1)
            .context("admission version overflow")?;
        if let Some(owner) = service {
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS service_pause (
                    slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL, version INTEGER NOT NULL
                ) STRICT;",
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO service_pause VALUES (1, ?1, ?2)",
                params![owner, next_version],
            )?;
        }
        let now = crate::now_ms()?;
        tx.execute(
            "INSERT INTO admission
                (slot, state, version, selected_revision, paused_revision, previous_revision, updated_ms)
             VALUES (1, 'PAUSED', ?1, NULL, ?2, ?3, ?4)
             ON CONFLICT(slot) DO UPDATE SET
                state='PAUSED',
                version=excluded.version,
                selected_revision=NULL,
                paused_revision=excluded.paused_revision,
                updated_ms=excluded.updated_ms",
            params![
                next_version,
                &self.1.revision_id,
                &current.previous_revision,
                now
            ],
        )?;
        let scan = inspect::scan_runs(&tx, &self.1.app_id, &authority, now, Successor::Later)?;
        let (destination_status, _) = inspect::check_destination_status(&tx, &self.1.app_id)?;
        let ready_for_handoff = scan.runs_quiescent()
            && authority.is_idle()
            && handoff::progress(&tx, &self.1.app_id, &authority.revision).is_ok()
            && inspect::destination_ready(destination_status);
        tx.commit()?;
        Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.admission",
            "action": "pause",
            "appId": self.1.app_id,
            "revisionId": self.1.revision_id,
            "state": "PAUSED",
            "version": next_version,
            "selectedRevisionId": Value::Null,
            "pausedRevisionId": self.1.revision_id,
            "previousRevisionId": current.previous_revision,
            "handoffCount": current.handoff_count,
            "updatedAtUnixMs": now,
            "recorded": authority.to_json(&self.1.revision_id),
            "quiescence": scan.quiescence_json(&authority, ready_for_handoff),
        }))
    }

    pub fn resume_admission(&mut self, expected_version: u64) -> Result<Value> {
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let authority = read_authority(&tx)?;
        ensure!(
            authority.revision == self.1.revision_id,
            "data root belongs to a different application revision"
        );
        let current = read_admission(&tx, &authority)?;
        ensure!(current.state == "PAUSED", "admission is not paused");
        ensure!(
            current.version == expected_version,
            "admission version mismatch (expected {}, actual {}); inspect admission status",
            expected_version,
            current.version
        );
        ensure!(
            current.paused_revision.as_deref() == Some(self.1.revision_id.as_str()),
            "paused revision does not match this executable"
        );
        handoff::progress(&tx, &self.1.app_id, &authority.revision)?;
        let next_version = current
            .version
            .checked_add(1)
            .context("admission version overflow")?;
        let now = crate::now_ms()?;
        let changed = tx.execute(
            "UPDATE admission
             SET state='OPEN', version=?1, selected_revision=?2, paused_revision=NULL, updated_ms=?3
             WHERE slot=1 AND state='PAUSED' AND version=?4 AND paused_revision=?2",
            params![next_version, &self.1.revision_id, now, expected_version],
        )?;
        ensure!(changed == 1, "admission changed concurrently");
        tx.commit()?;
        Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.admission",
            "action": "resume",
            "appId": self.1.app_id,
            "revisionId": self.1.revision_id,
            "state": "OPEN",
            "version": next_version,
            "selectedRevisionId": self.1.revision_id,
            "pausedRevisionId": Value::Null,
            "previousRevisionId": current.previous_revision,
            "handoffCount": current.handoff_count,
            "updatedAtUnixMs": now,
            "recorded": authority.to_json(&self.1.revision_id),
        }))
    }

    /// Atomically hand off a paused, idle, fully quiescent store from
    /// `from_revision` to this executable's revision.
    ///
    /// Bumps `authority.epoch` in addition to replacing `authority.revision` so
    /// every stale writer from earlier epochs (including on a later rollback)
    /// remains permanently fenced, while all historical runs stay immutable.
    ///
    /// Each of `schedules` that `from_revision` had with the same definition
    /// carries on from its last minute. `reset` must name every other one, and
    /// each that is gone.
    ///
    /// This refuses any scheduled runtime job, because nobody checked whether
    /// the next revision can run it.
    pub fn handoff_revision(
        &mut self,
        from_revision: &str,
        expected_version: u64,
        schedules: &[Schedule],
        reset: &[String],
    ) -> Result<Value> {
        self.take_over(None, from_revision, expected_version, schedules, reset)
    }

    /// As [`Self::handoff_revision`], also carrying on each idle recurring job
    /// that `host` can run, with its due time and history.
    pub(crate) fn take_over(
        &mut self,
        host: Option<&dyn Host>,
        from_revision: &str,
        expected_version: u64,
        schedules: &[Schedule],
        reset: &[String],
    ) -> Result<Value> {
        ensure!(
            host.is_none_or(|host| host.identity() == self.1),
            "the host is another application revision"
        );
        ensure!(!from_revision.is_empty(), "expected --from-revision");
        ensure!(
            from_revision != self.1.revision_id,
            "candidate revision matches --from-revision; use admission resume instead"
        );
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let authority = read_authority(&tx)?;
        let current = read_admission(&tx, &authority)?;
        ensure!(
            current.state == "PAUSED",
            "pause admission before revision handoff"
        );
        ensure!(
            current.version == expected_version,
            "admission version mismatch (expected {}, actual {}); inspect admission status",
            expected_version,
            current.version
        );
        ensure!(
            current.paused_revision.as_deref() == Some(from_revision)
                && authority.revision == from_revision,
            "paused revision does not match --from-revision"
        );
        ensure!(
            authority.is_idle(),
            "stop the worker or foreground run before revision handoff (current mode: {})",
            authority.mode
        );
        let _ = inspect::read_managed_worker(&tx, &authority)?;
        let now = crate::now_ms()?;
        let next = Successor::This(host);
        let scan = inspect::scan_runs(&tx, &self.1.app_id, &authority, now, next)?;
        if let Some(reason) = jobs::refusal(&scan.quiescence_json(&authority, false)) {
            bail!("{reason}");
        }
        let pending_count: usize =
            tx.query_row("SELECT count(*) FROM pending", [], |r| r.get(0))?;
        ensure!(
            pending_count == 0
                && scan.open_or_uncertain() == 0
                && scan.unsettled_effects == 0
                && scan.unresolved_writers == 0,
            "cannot hand off revision while open runs or unresolved writers remain (ready={}, started={}, timers={}, signals={}, uncertain={}, unsettledEffects={}, unresolvedWriters={}); drain and reconcile first",
            scan.ready,
            scan.started,
            scan.timers,
            scan.signals,
            scan.uncertain,
            scan.unsettled_effects,
            scan.unresolved_writers
        );
        ensure!(
            scan.foreign_nonterminal == 0,
            "cannot hand off revision with foreign nonterminal runs"
        );
        let state_path = destination::state_path_for(&tx, &self.1.app_id)?;
        if let Some(store_id) = destination::bound_store_id(&tx)? {
            destination::verify_state_file(&state_path, &self.1.app_id, &store_id)
                .context("cannot hand off revision: bound destination store failed verification")?;
        } else {
            ensure!(
                destination::unbound_is_unused(&state_path, &self.1.app_id).unwrap_or(false),
                "cannot hand off revision with an unbound destination"
            );
        }
        tx.execute_batch(ADMISSION_SCHEMA)?;
        let carried = jobs::detach(&tx)?;
        let next_epoch: i64 = tx
            .query_row(
                "UPDATE authority
                 SET revision=?1, epoch=epoch+1
                 WHERE slot=1 AND revision=?2 AND mode='IDLE' AND owner IS NULL
                 RETURNING epoch",
                params![&self.1.revision_id, from_revision],
                |r| r.get(0),
            )
            .context("authority changed concurrently during revision handoff")?;
        let reset = handoff::hand_off(
            &tx,
            &self.1.app_id,
            from_revision,
            (&self.1.revision_id, next_epoch),
            schedules,
            reset,
            now,
        )?;
        let next_version = current
            .version
            .checked_add(1)
            .context("admission version overflow")?;
        let changed = tx.execute(
            "UPDATE admission
             SET state='OPEN', version=?1, selected_revision=?2, paused_revision=NULL,
                 previous_revision=?3, updated_ms=?4
             WHERE slot=1 AND state='PAUSED' AND version=?5 AND paused_revision=?3",
            params![
                next_version,
                &self.1.revision_id,
                from_revision,
                now,
                expected_version
            ],
        )?;
        ensure!(changed == 1, "admission changed concurrently");
        tx.execute(
            "INSERT INTO revision_handoffs (version, from_revision, to_revision, epoch, observed_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                next_version,
                from_revision,
                &self.1.revision_id,
                next_epoch,
                now
            ],
        )?;
        let carried = carried.attach(&tx, &self.1)?;
        let next_handoff_count = current.handoff_count + 1;
        let next_authority = AuthoritySnapshot {
            revision: self.1.revision_id.clone(),
            epoch: next_epoch,
            mode: "IDLE".into(),
            owner: None,
        };
        tx.commit()?;
        Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.admission",
            "action": "handoff",
            "appId": self.1.app_id,
            "fromRevisionId": from_revision,
            "revisionId": self.1.revision_id,
            "state": "OPEN",
            "version": next_version,
            "epoch": next_epoch,
            "selectedRevisionId": self.1.revision_id,
            "pausedRevisionId": Value::Null,
            "previousRevisionId": from_revision,
            "handoffCount": next_handoff_count,
            "resetSchedules": reset,
            "carriedJobs": carried,
            "updatedAtUnixMs": now,
            "recorded": next_authority.to_json(&self.1.revision_id),
            "quiescence": scan.quiescence_json(&next_authority, false),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::{Event, Request, Work, load_for_app};

    fn workflow_request(app_id: &str, revision_id: &str, name: &str) -> Result<Request> {
        Ok(serde_json::from_value(json!({
            "version": 4,
            "appId": app_id,
            "revisionId": revision_id,
            "workflowId": "work",
            "planId": format!("plan-{revision_id}"),
            "runId": format!("run-{name}"),
            "input": {"from": revision_id},
            "steps": [{
                "kind": "activity",
                "id": "only",
                "activity": "echo",
                "invocationId": "inv-1",
                "attemptId": format!("att-{name}"),
                "input": {"kind": "workflow-input"},
            }],
        }))?)
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn cancelled_admission_checks_under_the_write_lock_and_publishes_nothing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let identity = Identity {
            app_id: "mcp-admission".into(),
            revision_id: "revision".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, identity.clone(), true)?;
        let mut other = Ledger::open_with_identity(root.path(), false, identity.clone(), true)?;
        other.0.busy_timeout(std::time::Duration::ZERO)?;
        let key = "mcp-test";
        let mut request = workflow_request(&identity.app_id, &identity.revision_id, key)?;
        request.mcp_caller = Some(crate::ledger::McpCaller::new("save", json!({}))?);
        let mut checked = false;
        let result = Ledger::enqueue_while(root.path(), &identity, key, request.clone(), || {
            let Err(lock) = other.0.transaction_with_behavior(Immediate) else {
                return true;
            };
            checked = true;
            assert_eq!(
                lock.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            false
        });
        assert!(result.is_err() && checked);
        assert!(load_for_app(&other.0, key, &identity.app_id)?.is_none());

        // A client that disconnects while another writer holds the lock
        // should not have to wait for the full operator timeout.
        let lock = other.0.transaction_with_behavior(Immediate)?;
        let mut trying = true;
        let result = Ledger::enqueue_while(root.path(), &identity, key, request.clone(), || {
            std::mem::take(&mut trying)
        });
        assert_eq!(result.err().unwrap().to_string(), "admission cancelled");
        drop(lock);

        // The same name is still available. A worker reconstructs the MCP
        // caller, while a pre-MCP binary can still decode the v4 request.
        db.enqueue(key, request.clone())?;
        assert!(!db.0.table_exists(Some("main"), "mcp_client_metadata")?);
        let raw: String =
            other
                .0
                .query_row("SELECT request FROM runs WHERE name=?1", [key], |r| {
                    r.get(0)
                })?;
        assert!(
            serde_json::from_str::<Value>(&raw)?
                .get("mcpTool")
                .is_none()
        );
        let epoch = other.acquire_worker(None)?;
        let Work::Attempt(_, frame) = other.next_work(epoch, true)? else {
            anyhow::bail!("expected a ready MCP run");
        };
        assert_eq!(frame["caller"]["metadata"], json!({"mcpTool":"save"}));
        assert_eq!(frame["input"], request.input);
        Ok(())
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn replay_checks_selected_metadata_before_delivering_it_to_a_worker() -> Result<()> {
        let root = tempfile::tempdir()?;
        let identity = Identity {
            app_id: "mcp-replay".into(),
            revision_id: "revision".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, identity.clone(), true)?;
        for (key, tool, table) in [
            ("mcp-test", "save", "mcp_client_metadata"),
            ("mcp-named", "Save_item.v2", "mcp_named_starts"),
        ] {
            let mut request = workflow_request(&identity.app_id, &identity.revision_id, key)?;
            let client = json!({"ai.opencode/sessionID":"selected"});
            request.mcp_caller = Some(crate::ledger::McpCaller::new(tool, client)?);
            db.enqueue(key, request.clone())?;
            let replay = || load_for_app(&db.0, key, &identity.app_id);
            assert_eq!(replay()?.unwrap().request, request);
            for corrupt in [
                json!({}),
                json!({"com.example/key":[{"__proto__":true}]}),
                json!({"com.example/key":"x".repeat(4096)}),
            ] {
                db.0.execute(
                    &format!("UPDATE {table} SET metadata=?1 WHERE name=?2"),
                    [corrupt.to_string().as_str(), key],
                )?;
                assert!(replay().is_err());
            }
        }
        Ok(())
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn older_executables_can_scan_and_prune_runs_of_a_protocol_tool_name() -> Result<()> {
        let root = tempfile::tempdir()?;
        let identity = Identity {
            app_id: "mcp-rollback".into(),
            revision_id: "revision".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, identity.clone(), true)?;
        let key = "mcp-named";
        let mut request = workflow_request(&identity.app_id, &identity.revision_id, key)?;
        request.mcp_caller = Some(crate::ledger::McpCaller::new("Save_item.v2", json!({}))?);
        db.enqueue(key, request)?;
        // They validate every name here as a logical ID, before anything else.
        assert!(!db.0.table_exists(Some("main"), "mcp_starts")?);
        let epoch = db.acquire_worker(None)?;
        let Work::Attempt(_, frame) = db.next_work(epoch, true)? else {
            anyhow::bail!("expected a ready MCP run");
        };
        assert_eq!(
            frame["caller"]["metadata"],
            json!({"mcpTool":"Save_item.v2"})
        );
        // Their prune knows only the tables of its own time.
        for table in ["pending", "events", "runs"] {
            db.0.execute(&format!("DELETE FROM {table} WHERE name=?1"), [key])?;
        }
        let left: usize =
            db.0.query_row("SELECT count(*) FROM mcp_named_starts", [], |r| r.get(0))?;
        assert_eq!(left, 0);
        Ok(())
    }

    #[test]
    fn open_handles_are_strictly_fenced_across_upgrade_and_rollback() -> Result<()> {
        let root = tempfile::tempdir()?;
        let v1 = Identity {
            app_id: "ops-fence".into(),
            revision_id: "rev-1".into(),
        };
        let v2 = Identity {
            app_id: "ops-fence".into(),
            revision_id: "rev-2".into(),
        };

        let mut v1_old = Ledger::open_with_identity(root.path(), true, v1.clone(), true)?;
        let mut v1_admin = Ledger::open_with_identity(root.path(), false, v1.clone(), true)?;
        let req1 = workflow_request(&v1.app_id, &v1.revision_id, "r1-job")?;
        v1_old.enqueue("r1-job", req1.clone())?;

        // Pause while work is still open; fresh admissions fail, handoff fails.
        let paused = v1_admin.pause_admission(0)?;
        assert_eq!(paused["version"], 1);
        assert!(
            v1_old
                .enqueue(
                    "blocked-new",
                    workflow_request(&v1.app_id, &v1.revision_id, "blocked-new")?
                )
                .is_err()
        );
        let mut v2_handoff = Ledger::open_with_identity(root.path(), false, v2.clone(), false)?;
        assert!(v2_handoff.handoff_revision("rev-1", 1, &[], &[]).is_err());

        // Drain the queued run on v1 while paused.
        let old_epoch = v1_old.acquire_worker(None)?;
        let Work::Attempt(mut session, _) = v1_old.next_work(old_epoch, true)? else {
            anyhow::bail!("expected ready run")
        };
        // Handoff must refuse while STARTED and while worker is RUNNING.
        assert!(v2_handoff.handoff_revision("rev-1", 1, &[], &[]).is_err());
        v1_old.commit(
            &mut session,
            Event::Completed {
                result: json!({"done": "v1"}),
                logs: vec![],
            },
            100,
        )?;
        // Still refused while worker is RUNNING with 0 pending runs.
        assert!(v2_handoff.handoff_revision("rev-1", 1, &[], &[]).is_err());
        v1_old.request_stop(old_epoch)?;
        assert!(v2_handoff.handoff_revision("rev-1", 1, &[], &[]).is_err());
        v1_old.release_worker(old_epoch)?;

        // Quiescent and IDLE: handoff succeeds and bumps epoch.
        let switched = v2_handoff.handoff_revision("rev-1", 1, &[], &[])?;
        assert_eq!(switched["version"], 2);
        assert_eq!(switched["epoch"], old_epoch + 1);
        let user_version: i64 = v2_handoff
            .0
            .query_row("PRAGMA user_version", [], |r| r.get(0))?;
        assert_eq!(user_version, 4);

        // Pre-handoff open v1 handle is strictly fenced on every write API.
        assert!(
            v1_old
                .enqueue(
                    "late-v1",
                    workflow_request(&v1.app_id, &v1.revision_id, "late-v1")?
                )
                .is_err()
        );
        assert!(
            v1_old
                .start(
                    "late-fg",
                    workflow_request(&v1.app_id, &v1.revision_id, "late-fg")?
                )
                .is_err()
        );
        assert!(v1_old.acquire_worker(None).is_err());
        assert!(v1_old.acquire_worker(Some(old_epoch)).is_err());
        assert!(v1_old.request_stop(old_epoch).is_err());
        assert!(v1_old.next_work(old_epoch, true).is_err());
        assert!(v1_old.pause_admission(2).is_err());

        // v2 runs work and commits its own run while v1 history stays immutable.
        let mut v2_worker = Ledger::open_with_identity(root.path(), false, v2.clone(), true)?;
        let req2 = workflow_request(&v2.app_id, &v2.revision_id, "r2-job")?;
        let mut s2 = v2_worker.start("r2-job", req2)?;
        assert!(v1_old.cancel("r2-job", "stale").is_err());
        assert!(v2_worker.cancel("r1-job", "foreign").is_err());
        v2_worker.begin_attempt(&mut s2, 200)?;
        v2_worker.commit(
            &mut s2,
            Event::Completed {
                result: json!({"done": "v2"}),
                logs: vec![],
            },
            201,
        )?;

        // Roll back rev-2 -> rev-1 and verify old v1 epoch and v2 handles are both fenced.
        v2_worker.pause_admission(2)?;
        let mut v1_rollback = Ledger::open_with_identity(root.path(), false, v1.clone(), false)?;
        let rolled = v1_rollback.handoff_revision("rev-2", 3, &[], &[])?;
        assert_eq!(rolled["version"], 4);
        assert!(rolled["epoch"].as_i64().unwrap() > s2.run.epoch);

        // v2 handle is now fenced.
        assert!(v2_worker.acquire_worker(None).is_err());
        assert!(
            v2_worker
                .enqueue(
                    "late-v2",
                    workflow_request(&v2.app_id, &v2.revision_id, "late-v2")?
                )
                .is_err()
        );
        // Stale pre-upgrade v1 epoch is still fenced even after returning to rev-1.
        assert!(v1_old.acquire_worker(Some(old_epoch)).is_err());
        assert!(v1_old.next_work(old_epoch, true).is_err());
        assert!(v1_old.request_stop(old_epoch).is_err());

        // Both original runs stay immutable with their original revision IDs and outputs.
        let r1_loaded = load_for_app(&v1_rollback.0, "r1-job", &v1.app_id)?.unwrap();
        let r2_loaded = load_for_app(&v1_rollback.0, "r2-job", &v1.app_id)?.unwrap();
        assert_eq!(r1_loaded.request.revision_id, "rev-1");
        assert_eq!(r1_loaded.output()?, &json!({"done": "v1"}));
        assert_eq!(r2_loaded.request.revision_id, "rev-2");
        assert_eq!(r2_loaded.output()?, &json!({"done": "v2"}));

        // Exact replay of r1-job succeeds on v1; conflicting v1 start for r2-job fails.
        let replayed = v1_rollback.enqueue("r1-job", req1)?;
        assert_eq!(replayed.output()?, &json!({"done": "v1"}));
        assert!(
            v1_rollback
                .enqueue(
                    "r2-job",
                    workflow_request(&v1.app_id, &v1.revision_id, "r2-job")?
                )
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn handoff_refuses_uncertain_run_even_when_pending_table_is_empty() -> Result<()> {
        let root = tempfile::tempdir()?;
        let v1 = Identity {
            app_id: "ops-uncertain".into(),
            revision_id: "rev-1".into(),
        };
        let v2 = Identity {
            app_id: "ops-uncertain".into(),
            revision_id: "rev-2".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, v1.clone(), true)?;
        let mut session = db.start(
            "lost",
            workflow_request(&v1.app_id, &v1.revision_id, "lost")?,
        )?;
        db.begin_attempt(&mut session, 10)?;
        db.abandon(&mut session, 11)?;

        let pending_count: usize =
            db.0.query_row("SELECT count(*) FROM pending", [], |r| r.get(0))?;
        assert_eq!(pending_count, 0, "UNCERTAIN runs are removed from pending");

        db.pause_admission(0)?;
        let mut candidate = Ledger::open_with_identity(root.path(), false, v2, false)?;
        let err = candidate
            .handoff_revision("rev-1", 1, &[], &[])
            .expect_err("must refuse handoff with UNCERTAIN run");
        assert!(err.to_string().contains("uncertain=1"), "{err}");
        Ok(())
    }

    #[test]
    fn handoff_cannot_bypass_unresolved_writers_and_fences_managed_worker() -> Result<()> {
        let root = tempfile::tempdir()?;
        let v1 = Identity {
            app_id: "ops-writers".into(),
            revision_id: "rev-1".into(),
        };
        let v2 = Identity {
            app_id: "ops-writers".into(),
            revision_id: "rev-2".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, v1.clone(), true)?;
        let mut session = db.start(
            "done",
            workflow_request(&v1.app_id, &v1.revision_id, "done")?,
        )?;
        db.begin_attempt(&mut session, 10)?;
        db.commit(
            &mut session,
            Event::Completed {
                result: json!("ok"),
                logs: vec![],
            },
            20,
        )?;
        let initial_epoch = session.run.epoch;
        db.pause_admission(0)?;

        // A false hold on a completed run is inconsistent with history.
        db.0.execute_batch(
            "CREATE TABLE IF NOT EXISTS managed_worker (
                 slot INTEGER PRIMARY KEY CHECK (slot = 1),
                 epoch INTEGER NOT NULL
             ) STRICT;",
        )?;
        db.0.execute("INSERT INTO writers VALUES ('done', 'pages', 1)", [])?;
        db.0.execute("INSERT INTO managed_worker VALUES (1, ?1)", [initial_epoch])?;

        assert!(admission_status(root.path(), &v2, &[], 30).is_err());

        let mut candidate = Ledger::open_with_identity(root.path(), false, v2.clone(), false)?;
        let err = candidate
            .handoff_revision("rev-1", 1, &[], &[])
            .expect_err("must refuse handoff while writers.held=1");
        assert!(err.to_string().contains("writer fence disagrees"), "{err}");

        // Corrupt managed_worker epoch ahead of authority must fail closed.
        db.0.execute(
            "UPDATE managed_worker SET epoch=?1 WHERE slot=1",
            [initial_epoch + 9],
        )?;
        db.0.execute("DELETE FROM writers WHERE name='done'", [])?;
        assert!(candidate.handoff_revision("rev-1", 1, &[], &[]).is_err());

        // Restore valid managed_worker epoch; with writer hold cleared, handoff succeeds
        // and bumps authority.epoch strictly past managed_worker.epoch.
        db.0.execute(
            "UPDATE managed_worker SET epoch=?1 WHERE slot=1",
            [initial_epoch],
        )?;
        let switched = candidate.handoff_revision("rev-1", 1, &[], &[])?;
        assert_eq!(switched["state"], "OPEN");
        assert!(switched["epoch"].as_i64().unwrap() > initial_epoch);
        Ok(())
    }

    #[test]
    fn losing_a_first_pause_does_not_reopen_admission() -> Result<()> {
        for change in [
            "DROP TABLE admission",
            "DELETE FROM admission",
            "DROP TABLE revision_handoffs",
        ] {
            let root = tempfile::tempdir()?;
            let id = Identity {
                app_id: "first-pause".into(),
                revision_id: "one".into(),
            };
            let mut db = Ledger::open_with_identity(root.path(), true, id.clone(), true)?;
            db.pause_admission(0)?;
            db.0.execute_batch(change)?;
            assert!(is_paused(&db.0).is_err(), "{change}");
            assert!(db.pause_admission(0).is_err(), "{change}");
            assert!(
                admission_status(root.path(), &id, &[], 30).is_err(),
                "{change}"
            );
        }
        Ok(())
    }

    #[test]
    fn operator_status_doctor_and_admission_agree_on_destination_and_schedule_blockers()
    -> Result<()> {
        let root = tempfile::tempdir()?;
        let v1 = Identity {
            app_id: "ops-ready".into(),
            revision_id: "rev-1".into(),
        };
        let v2 = Identity {
            app_id: "ops-ready".into(),
            revision_id: "rev-2".into(),
        };
        let mut db = Ledger::open_with_identity(root.path(), true, v1.clone(), true)?;
        let epoch = db.acquire_worker(None)?;
        let schedule = crate::Schedule {
            id: "hourly".into(),
            definition_id: "wsd_def".into(),
            policy_id: "wap1_pol".into(),
            workflow: "w".into(),
            input: Value::Null,
            coalesce: true,
            run_at_login: false,
            wait_for_full_wake: false,
            calendar: crate::calendar::Calendar::new("0 * * * *", None)?,
        };
        db.bind_schedules(epoch, &[schedule], 1_777_638_600_000)?;
        db.request_stop(epoch)?;
        db.release_worker(epoch)?;

        // Stray unbound destination makes handoff fail -> every readiness surface must report false.
        let stray = root.path().join("wharfie/state-ops-ready.sqlite3");
        std::fs::write(&stray, b"stray")?;
        let paused = db.pause_admission(0)?;
        assert_eq!(paused["quiescence"]["readyForHandoff"], false);
        let adm = admission_status(root.path(), &v2, &[], 30)?;
        assert_eq!(adm["recorded"]["destinationStatus"], "unbound");
        assert_eq!(adm["quiescence"]["readyForHandoff"], false);
        let status = inspect::operator_status(root.path(), &v1, None, 30)?;
        assert_eq!(status["handoff"]["readyForHandoff"], false);
        let (doc, healthy) = inspect::doctor(
            root.path(),
            &v1,
            None,
            crate::HostHealth::default(),
            30,
            false,
        )?;
        assert!(!healthy);
        assert_eq!(doc["handoff"]["readyForHandoff"], false);
        std::fs::remove_file(&stray)?;

        // Removing schedule_cursors while OPEN must make doctor unhealthy (never exit 0)
        // and fail closed on trigger_status.
        db.resume_admission(1)?;
        db.0.execute("DELETE FROM schedule_cursors", [])?;
        let (doc, healthy) = inspect::doctor(
            root.path(),
            &v1,
            None,
            crate::HostHealth::default(),
            30,
            false,
        )?;
        assert!(!healthy);
        assert!(
            doc["issues"]
                .as_array()
                .unwrap()
                .contains(&json!("schedule-progress-error")),
            "{doc}"
        );
        assert!(db.trigger_status().is_err());

        // Dropping admission table after a recorded handoff must fail closed.
        db.0.execute_batch(
            "INSERT INTO revision_handoffs VALUES (2, 'rev-0', 'rev-1', 1, 10);
             DROP TABLE admission;",
        )?;
        assert!(admission_status(root.path(), &v1, &[], 30).is_err());
        Ok(())
    }
}
