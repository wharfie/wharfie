//! Redacted read-only store inspection: verified run scans, paginated `list`,
//! atomic `status`, and integrity/health `doctor`.
use super::{
    Ledger, Phase, Run, Step,
    admission::{AdmissionSnapshot, AuthoritySnapshot, read_admission, read_authority},
    check_schema_version, destination, load_for_app,
};
use crate::host::{HostHealth, Identity};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

const BLOCKER_SAMPLE_LIMIT: usize = 20;
const LIST_DEFAULT_LIMIT: usize = 50;
const LIST_MAX_LIMIT: usize = 100;
const CURSOR_MAX_BYTES: usize = 1024;

#[derive(Clone, Debug)]
pub struct ListQuery {
    pub limit: usize,
    pub cursor: Option<String>,
    pub status: Option<String>,
    pub revision: Option<String>,
}

impl Default for ListQuery {
    fn default() -> Self {
        Self {
            limit: LIST_DEFAULT_LIMIT,
            cursor: None,
            status: None,
            revision: None,
        }
    }
}

impl ListQuery {
    pub fn validate(&self) -> Result<Option<String>> {
        ensure!(
            (1..=LIST_MAX_LIMIT).contains(&self.limit),
            "--limit must be an integer from 1 through {LIST_MAX_LIMIT}"
        );
        if let Some(status) = &self.status {
            ensure!(
                matches!(
                    status.as_str(),
                    "READY"
                        | "STARTED"
                        | "WAITING"
                        | "SIGNAL_WAITING"
                        | "COMPLETED"
                        | "FAILED"
                        | "UNCERTAIN"
                ),
                "unsupported --status {status}; expected READY, STARTED, WAITING, SIGNAL_WAITING, COMPLETED, FAILED, or UNCERTAIN"
            );
        }
        if let Some(revision) = &self.revision {
            ensure!(
                (1..=512).contains(&revision.len()),
                "invalid --revision filter"
            );
        }
        let after = match &self.cursor {
            Some(token) => {
                ensure!(
                    !token.is_empty() && token.len() <= CURSOR_MAX_BYTES,
                    "invalid --cursor token"
                );
                let bytes = URL_SAFE_NO_PAD
                    .decode(token.as_bytes())
                    .context("invalid --cursor encoding")?;
                let decoded = String::from_utf8(bytes).context("invalid --cursor UTF-8")?;
                ensure!((1..=512).contains(&decoded.len()), "invalid --cursor value");
                Some(decoded)
            }
            None => None,
        };
        Ok(after)
    }
}

pub(crate) fn encode_cursor(name: &str) -> String {
    URL_SAFE_NO_PAD.encode(name.as_bytes())
}

fn blocker_priority(status: &str) -> u8 {
    match status {
        "UNCERTAIN" => 0,
        "STARTED" => 1,
        "SIGNAL_WAITING" => 2,
        "WAITING" => 3,
        "READY" => 4,
        _ => 5,
    }
}

fn redacted_run_item(run: &Run) -> Value {
    let mut item = run.summary();
    item["kind"] = json!(if run.manual() { "manual" } else { "workflow" });
    item["lastObservedAtUnixMs"] = json!(run.last_observed_ms());
    item
}

fn redacted_blocker(run: &Run) -> Value {
    let mut item = json!({
        "name": run.name(),
        "runId": run.request.run_id,
        "revisionId": run.request.revision_id,
        "kind": if run.manual() { "manual" } else { "workflow" },
        "status": run.status(),
        "eventCount": run.summary()["eventCount"],
        "lastObservedAtUnixMs": run.last_observed_ms(),
    });
    if let Some(step) = run.step() {
        match step {
            Step::Activity { id, attempt_id, .. } => {
                item["step"] = json!(id);
                item["attemptId"] = json!(attempt_id);
            }
            Step::Timer { id, timer_id, .. } => {
                item["step"] = json!(id);
                item["timerId"] = json!(timer_id);
                if let Phase::Waiting { due_ms } = run.phase {
                    item["dueAtUnixMs"] = json!(due_ms);
                }
            }
            Step::Signal { id, signal_wait_id } => {
                item["step"] = json!(id);
                item["signalId"] = json!(id);
                item["signalWaitId"] = json!(signal_wait_id);
            }
        }
    }
    if run.has_unsettled_effect() {
        item["unsettledEffects"] = json!(true);
    }
    item
}

#[derive(Debug)]
pub(crate) struct RunScan {
    pub total: usize,
    pub completed: usize,
    pub failed: usize,
    pub uncertain: usize,
    pub ready: usize,
    pub started: usize,
    pub timers: usize,
    pub timers_due: usize,
    pub signals: usize,
    pub unsettled_effects: usize,
    pub foreign_nonterminal: usize,
    pub by_revision: BTreeMap<String, usize>,
    pub blockers: Vec<Value>,
    pub blockers_truncated: bool,
}

impl RunScan {
    pub fn nonterminal(&self) -> usize {
        self.ready + self.started + self.timers + self.signals
    }

    pub fn open_or_uncertain(&self) -> usize {
        self.nonterminal() + self.uncertain
    }

    pub fn runs_quiescent(&self) -> bool {
        self.open_or_uncertain() == 0
            && self.unsettled_effects == 0
            && self.foreign_nonterminal == 0
    }

    pub fn work_json(&self) -> Value {
        json!({
            "total": self.total,
            "completed": self.completed,
            "failed": self.failed,
            "uncertain": self.uncertain,
            "nonterminal": self.nonterminal(),
            "openOrUncertain": self.open_or_uncertain(),
            "ready": self.ready,
            "started": self.started,
            "timers": self.timers,
            "timersDue": self.timers_due,
            "signals": self.signals,
            "unsettledEffects": self.unsettled_effects,
            "foreignNonterminal": self.foreign_nonterminal,
            "byRevision": self.by_revision,
            "blockers": self.blockers,
            "blockersTruncated": self.blockers_truncated,
        })
    }

    pub fn quiescence_json(&self, authority: &AuthoritySnapshot, ready_for_handoff: bool) -> Value {
        let runs_quiescent = self.runs_quiescent();
        let authority_idle = authority.is_idle();
        json!({
            "quiescent": runs_quiescent && authority_idle,
            "authorityIdle": authority_idle,
            "runsQuiescent": runs_quiescent,
            "readyForHandoff": ready_for_handoff,
            "totalRuns": self.total,
            "openOrUncertain": self.open_or_uncertain(),
            "nonterminal": self.nonterminal(),
            "uncertain": self.uncertain,
            "unsettledEffects": self.unsettled_effects,
            "blockers": self.blockers,
            "blockersTruncated": self.blockers_truncated,
        })
    }
}

/// Replay and verify every run in `runs`, cross-checking `pending`.
pub(crate) fn scan_runs(
    tx: &Connection,
    app_id: &str,
    authority: &AuthoritySnapshot,
    now_ms: u64,
) -> Result<RunScan> {
    let names: Vec<String> = {
        let mut stmt = tx.prepare("SELECT name FROM runs ORDER BY name ASC")?;
        stmt.query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut scan = RunScan {
        total: 0,
        completed: 0,
        failed: 0,
        uncertain: 0,
        ready: 0,
        started: 0,
        timers: 0,
        timers_due: 0,
        signals: 0,
        unsettled_effects: 0,
        foreign_nonterminal: 0,
        by_revision: BTreeMap::new(),
        blockers: Vec::new(),
        blockers_truncated: false,
    };
    let mut raw_blockers: Vec<(u8, String, Value)> = Vec::new();
    let mut expected_pending = 0usize;

    for name in names {
        let run = load_for_app(tx, &name, app_id)?.context("run vanished during scan")?;
        scan.total += 1;
        *scan
            .by_revision
            .entry(run.request.revision_id.clone())
            .or_insert(0) += 1;
        if !run.stopped() {
            expected_pending += 1;
        }
        if run.has_unsettled_effect() {
            scan.unsettled_effects += 1;
        }
        match run.phase {
            Phase::Completed => scan.completed += 1,
            Phase::Failed { .. } => scan.failed += 1,
            Phase::Uncertain => scan.uncertain += 1,
            Phase::Ready => scan.ready += 1,
            Phase::Started => scan.started += 1,
            Phase::Waiting { due_ms } => {
                scan.timers += 1;
                if due_ms <= now_ms {
                    scan.timers_due += 1;
                }
            }
            Phase::SignalWaiting => scan.signals += 1,
        }
        if run.is_open_or_uncertain() {
            if run.request.revision_id != authority.revision {
                scan.foreign_nonterminal += 1;
            }
            raw_blockers.push((
                blocker_priority(run.status()),
                run.name().to_owned(),
                redacted_blocker(&run),
            ));
        }
    }

    let pending_count: usize = tx.query_row("SELECT count(*) FROM pending", [], |r| r.get(0))?;
    ensure!(
        pending_count == expected_pending,
        "pending table count ({pending_count}) disagrees with verified open runs ({expected_pending})"
    );

    raw_blockers.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    if raw_blockers.len() > BLOCKER_SAMPLE_LIMIT {
        scan.blockers_truncated = true;
        raw_blockers.truncate(BLOCKER_SAMPLE_LIMIT);
    }
    scan.blockers = raw_blockers.into_iter().map(|(_, _, item)| item).collect();
    Ok(scan)
}

/// Resolve an existing control database path without creating anything.
/// Returns `Ok(None)` only when the store is cleanly absent.
pub(crate) fn existing_database_path(root: &Path, app_id: &str) -> Result<Option<PathBuf>> {
    let root_meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    if root_meta.is_symlink() {
        let target = fs::metadata(root).context("WHARFIE_DATA_ROOT is a broken symbolic link")?;
        ensure!(target.is_dir(), "WHARFIE_DATA_ROOT must be a directory");
    } else {
        ensure!(root_meta.is_dir(), "WHARFIE_DATA_ROOT must be a directory");
    }
    let dir = root.canonicalize()?.join("rust-demo");
    let dir_meta = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    ensure!(
        !dir_meta.is_symlink() && dir_meta.is_dir(),
        "corrupt store directory in WHARFIE_DATA_ROOT"
    );
    ensure!(
        !dir.join("control.sqlite3").try_exists()?,
        "v1 experiment store: recover with its original binary or choose a new WHARFIE_DATA_ROOT"
    );
    let db_path = dir.join(format!("app-{app_id}.sqlite3"));
    let db_meta = match fs::symlink_metadata(&db_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    ensure!(
        !db_meta.is_symlink() && db_meta.is_file(),
        "control store is not a regular file"
    );
    Ok(Some(db_path))
}

/// Open an existing control store read-only for any revision of `expected.app_id`.
/// Never creates files or mutates logical state, while letting SQLite roll back
/// any hot crash journal before querying.
pub(crate) fn open_read_only_app_for(root: &Path, expected: &Identity) -> Result<Option<Ledger>> {
    let Some(db_path) = existing_database_path(root, &expected.app_id)? else {
        return Ok(None);
    };
    let db = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    check_schema_version(&db)?;
    let _ = read_authority(&db)?;
    db.execute_batch("PRAGMA query_only=ON;")?;
    Ok(Some(Ledger(db, expected.clone())))
}

pub fn list_runs(root: &Path, identity: &Identity, query: &ListQuery) -> Result<Value> {
    let after = query.validate()?;
    let Some(mut ledger) = open_read_only_app_for(root, identity)? else {
        return Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.run-page",
            "appId": identity.app_id,
            "revisionId": identity.revision_id,
            "storePresent": false,
            "items": [],
            "nextCursor": Value::Null,
        }));
    };
    let tx = ledger.0.transaction()?;
    let _ = read_authority(&tx)?;
    let names: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT name FROM runs WHERE (?1 IS NULL OR name > ?1) ORDER BY name ASC")?;
        stmt.query_map([after.as_deref()], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut items: Vec<Value> = Vec::new();
    let mut last_name: Option<String> = None;
    let mut has_more = false;
    for name in names {
        let run =
            load_for_app(&tx, &name, &identity.app_id)?.context("run vanished during list")?;
        if let Some(status) = &query.status
            && run.status() != status
        {
            continue;
        }
        if let Some(revision) = &query.revision
            && run.request.revision_id != *revision
        {
            continue;
        }
        if items.len() == query.limit {
            has_more = true;
            break;
        }
        last_name = Some(run.name().to_owned());
        items.push(redacted_run_item(&run));
    }
    let next_cursor = if has_more {
        last_name.as_deref().map(encode_cursor)
    } else {
        None
    };
    Ok(json!({
        "schemaVersion": 1,
        "kind": "wharfie.resident.run-page",
        "appId": identity.app_id,
        "revisionId": identity.revision_id,
        "storePresent": true,
        "items": items,
        "nextCursor": next_cursor,
    }))
}

fn check_destination_status(tx: &Connection, app_id: &str) -> Result<(&'static str, bool)> {
    let Some(store_id) = destination::bound_store_id(tx)? else {
        return Ok(("none", false));
    };
    let state_path = destination::state_path_for(tx, app_id)?;
    let status = match destination::verify_state_file(&state_path, app_id, &store_id) {
        Ok(()) => "verified",
        Err(_) => "error",
    };
    Ok((status, true))
}

fn count_attempt_entries(root: &Path) -> (usize, usize) {
    let Ok(canonical) = root.canonicalize() else {
        return (0, 0);
    };
    let dir = canonical.join("rust-demo/attempts");
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut transcripts = 0usize;
    let mut other = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "frames") {
            transcripts += 1;
        } else {
            other += 1;
        }
    }
    (transcripts, other)
}

fn build_next_steps(
    inspecting_revision: &str,
    authority: &AuthoritySnapshot,
    admission: &AdmissionSnapshot,
    scan: &RunScan,
    destination_status: &str,
) -> Vec<Value> {
    let mut steps = Vec::new();
    if let Some(first) = scan.blockers.first()
        && let Some(name) = first["name"].as_str()
    {
        let status = first["status"].as_str().unwrap_or("");
        let message = match status {
            "UNCERTAIN" => {
                "Inspect the uncertain run and verify its transcript or external effects before reconciling."
            }
            "SIGNAL_WAITING" => "Inspect the waiting run before delivering its signal.",
            _ => "Inspect the open run and its pinned revision.",
        };
        steps.push(json!({
            "code": "inspect-run",
            "message": message,
            "argv": ["inspect", "--name", name],
        }));
    }
    if scan.blockers_truncated {
        steps.push(json!({
            "code": "list-runs",
            "message": "Page through all retained runs.",
            "argv": ["list"],
        }));
    }
    if authority.revision != inspecting_revision {
        steps.push(json!({
            "code": "check-revision",
            "message": "Store belongs to another revision; inspect admission status before handoff or run with the active revision.",
            "argv": ["admission", "status"],
        }));
    }
    if admission.state == "PAUSED" {
        steps.push(json!({
            "code": "check-admission",
            "message": "Admission is paused; review quiescence before resuming or completing handoff.",
            "argv": ["admission", "status"],
        }));
    }
    if authority.mode != "IDLE" {
        steps.push(json!({
            "code": "check-worker",
            "message": "Recorded authority is not IDLE; verify whether the coordinator is still running before any takeover or handoff.",
            "argv": Value::Null,
        }));
    }
    if destination_status == "error" {
        steps.push(json!({
            "code": "check-destination",
            "message": "Bound destination database is missing or failed integrity verification; check storage before resuming.",
            "argv": Value::Null,
        }));
    }
    steps
}

pub fn operator_status(root: &Path, identity: &Identity, now_ms: u64) -> Result<Value> {
    let Some(mut ledger) = open_read_only_app_for(root, identity)? else {
        return Ok(json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.status",
            "authority": "none",
            "appId": identity.app_id,
            "revisionId": identity.revision_id,
            "observedAtUnixMs": now_ms,
            "controlStore": "absent",
            "recorded": Value::Null,
            "admission": Value::Null,
            "work": {
                "total": 0,
                "completed": 0,
                "failed": 0,
                "uncertain": 0,
                "nonterminal": 0,
                "openOrUncertain": 0,
                "ready": 0,
                "started": 0,
                "timers": 0,
                "timersDue": 0,
                "signals": 0,
                "unsettledEffects": 0,
                "foreignNonterminal": 0,
                "byRevision": {},
                "blockers": [],
                "blockersTruncated": false,
            },
            "handoff": {
                "runsQuiescent": true,
                "authorityIdle": true,
                "readyForHandoff": false,
            },
            "nextSteps": [{
                "code": "check-store",
                "message": "No local ledger exists at WHARFIE_DATA_ROOT yet.",
                "argv": Value::Null,
            }],
        }));
    };
    let tx = ledger.0.transaction()?;
    let authority = read_authority(&tx)?;
    let admission = read_admission(&tx, &authority)?;
    let scan = scan_runs(&tx, &identity.app_id, &authority, now_ms)?;
    let (destination_status, destination_bound) = check_destination_status(&tx, &identity.app_id)?;
    let runs_quiescent = scan.runs_quiescent();
    let authority_idle = authority.is_idle();
    let ready_for_handoff = admission.state == "PAUSED" && runs_quiescent && authority_idle;
    let next_steps = build_next_steps(
        &identity.revision_id,
        &authority,
        &admission,
        &scan,
        destination_status,
    );
    let mut recorded = authority.to_json(&identity.revision_id);
    recorded["destinationBound"] = json!(destination_bound);
    recorded["destinationStatus"] = json!(destination_status);
    Ok(json!({
        "schemaVersion": 1,
        "kind": "wharfie.resident.status",
        "authority": "none",
        "appId": identity.app_id,
        "revisionId": identity.revision_id,
        "observedAtUnixMs": now_ms,
        "controlStore": "present",
        "recorded": recorded,
        "admission": admission.to_json(),
        "work": scan.work_json(),
        "handoff": {
            "runsQuiescent": runs_quiescent,
            "authorityIdle": authority_idle,
            "readyForHandoff": ready_for_handoff,
        },
        "nextSteps": next_steps,
    }))
}

pub(crate) fn verify_sqlite_integrity(db: &Connection) -> Result<()> {
    let integrity: String = db.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0))?;
    ensure!(
        integrity == "ok",
        "control database integrity check failed: {integrity}"
    );
    let mut fk = db.prepare("PRAGMA foreign_key_check")?;
    let mut rows = fk.query([])?;
    if rows.next()?.is_some() {
        bail!("control database foreign key check failed");
    }
    Ok(())
}

/// Perform full redacted health and integrity diagnostics.
/// Returns `(report_json, healthy)`. Storage corruption returns `Err` (exit 1);
/// operational findings return `Ok((report, false))` (exit 2).
pub fn doctor(
    root: &Path,
    identity: &Identity,
    health: HostHealth,
    now_ms: u64,
    require_worker: bool,
) -> Result<(Value, bool)> {
    let Some(mut ledger) = open_read_only_app_for(root, identity)? else {
        let mut issues = vec!["missing-store"];
        if health.program_intact == Some(false) {
            issues.push("program-changed");
        }
        if health.disk_space_ok == Some(false) {
            issues.push("low-disk-space");
        }
        return Ok((
            json!({
                "schemaVersion": 1,
                "kind": "wharfie.resident.doctor",
                "authority": "none",
                "healthy": false,
                "issues": issues,
                "appId": identity.app_id,
                "revisionId": identity.revision_id,
                "observedAtUnixMs": now_ms,
                "controlStore": "absent",
                "recorded": Value::Null,
                "admission": Value::Null,
                "work": {
                    "total": 0,
                    "completed": 0,
                    "failed": 0,
                    "uncertain": 0,
                    "nonterminal": 0,
                    "openOrUncertain": 0,
                    "ready": 0,
                    "started": 0,
                    "timers": 0,
                    "timersDue": 0,
                    "signals": 0,
                    "unsettledEffects": 0,
                    "foreignNonterminal": 0,
                    "byRevision": {},
                    "blockers": [],
                    "blockersTruncated": false,
                },
                "storage": {
                    "integrityOk": Value::Null,
                    "foreignKeysOk": Value::Null,
                    "destinationStatus": "none",
                    "attemptTranscriptFiles": 0,
                    "attemptOtherEntries": 0,
                },
                "checks": {
                    "programIntact": health.program_intact,
                    "diskSpaceOk": health.disk_space_ok,
                    "requireWorker": require_worker,
                },
                "nextSteps": [{
                    "code": "check-store",
                    "message": "No local ledger exists at WHARFIE_DATA_ROOT yet.",
                    "argv": Value::Null,
                }],
            }),
            false,
        ));
    };

    verify_sqlite_integrity(&ledger.0)?;
    let tx = ledger.0.transaction()?;
    let authority = read_authority(&tx)?;
    let admission = read_admission(&tx, &authority)?;
    let scan = scan_runs(&tx, &identity.app_id, &authority, now_ms)?;
    let (destination_status, destination_bound) = check_destination_status(&tx, &identity.app_id)?;
    let (attempt_transcripts, attempt_other) = count_attempt_entries(root);

    let mut issues: Vec<&'static str> = Vec::new();
    if health.program_intact == Some(false) {
        issues.push("program-changed");
    }
    if health.disk_space_ok == Some(false) {
        issues.push("low-disk-space");
    }
    if destination_status == "error" {
        issues.push("destination-error");
    }
    if authority.revision != identity.revision_id {
        issues.push("revision-mismatch");
    }
    if admission.state == "PAUSED" {
        issues.push("admission-paused");
    }
    if scan.uncertain > 0 {
        issues.push("blocked-work");
    }
    if scan.foreign_nonterminal > 0 {
        issues.push("foreign-open-work");
    }
    if authority.mode == "DRAINING" {
        issues.push("draining");
    }
    if authority.mode == "FOREGROUND" {
        issues.push("foreground-only");
    }
    if authority.mode == "IDLE" && (scan.ready > 0 || scan.timers_due > 0) {
        issues.push("idle-with-pending-work");
    }
    if authority.mode == "IDLE" && scan.started > 0 {
        issues.push("unreaped-started-while-idle");
    }
    if require_worker && authority.mode != "RUNNING" {
        issues.push("worker-not-running");
    }

    let healthy = issues.is_empty();
    let runs_quiescent = scan.runs_quiescent();
    let authority_idle = authority.is_idle();
    let ready_for_handoff = admission.state == "PAUSED" && runs_quiescent && authority_idle;
    let next_steps = build_next_steps(
        &identity.revision_id,
        &authority,
        &admission,
        &scan,
        destination_status,
    );
    let mut recorded = authority.to_json(&identity.revision_id);
    recorded["destinationBound"] = json!(destination_bound);
    recorded["destinationStatus"] = json!(destination_status);

    let report = json!({
        "schemaVersion": 1,
        "kind": "wharfie.resident.doctor",
        "authority": "none",
        "healthy": healthy,
        "issues": issues,
        "appId": identity.app_id,
        "revisionId": identity.revision_id,
        "observedAtUnixMs": now_ms,
        "controlStore": "present",
        "recorded": recorded,
        "admission": admission.to_json(),
        "work": scan.work_json(),
        "handoff": {
            "runsQuiescent": runs_quiescent,
            "authorityIdle": authority_idle,
            "readyForHandoff": ready_for_handoff,
        },
        "storage": {
            "integrityOk": true,
            "foreignKeysOk": true,
            "destinationStatus": destination_status,
            "attemptTranscriptFiles": attempt_transcripts,
            "attemptOtherEntries": attempt_other,
        },
        "checks": {
            "programIntact": health.program_intact,
            "diskSpaceOk": health.disk_space_ok,
            "requireWorker": require_worker,
        },
        "nextSteps": next_steps,
    });
    Ok((report, healthy))
}
