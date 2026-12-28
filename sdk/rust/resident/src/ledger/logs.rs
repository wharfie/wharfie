//! Read only the logs of committed activity outcomes. Reconciliation feeds
//! the verified terminal through the same fold, so effect prefixes and loose
//! transcripts never appear as additional entries.
use super::{Event, Run, Step, inspect::open_read_only_app_for, replay};
use crate::{Identity, operator::USAGE};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::path::Path;

pub(super) struct Page {
    attempt: Option<String>,
    matched: bool,
    offset: usize,
    limit: usize,
    count: usize,
    items: Vec<Value>,
}

impl Page {
    /// `run` is as it was before `event`.
    pub(super) fn observe(&mut self, run: &Run, event: &Event) {
        let repeated = matches!(event, Event::Retried { .. });
        let attempt_id = run.attempt(run.generation + u32::from(repeated));
        let (Some(Step::Activity { id, .. }), Some(attempt_id)) = (run.step(), attempt_id) else {
            return;
        };
        if self.attempt.as_ref().is_some_and(|a| *a != attempt_id) {
            return;
        }
        let logs = match event {
            Event::Started { .. } | Event::Retried { .. } => {
                self.matched = true;
                return;
            }
            Event::Completed { logs, .. }
            | Event::Failed { logs, .. }
            | Event::DeadlineExceeded { logs, .. }
            | Event::Cancelled { logs } => logs,
            _ => return,
        };
        for (index, log) in logs.iter().enumerate() {
            if self.count >= self.offset && self.items.len() < self.limit {
                self.items.push(json!({
                    "step": id, "attemptId": attempt_id, "index": index,
                    "level": log.level, "message": log.message, "fields": log.fields,
                }));
            }
            self.count += 1;
        }
    }
}

pub(crate) fn read(root: &Path, identity: &Identity, args: &[String]) -> Result<Value> {
    let (mut name, mut attempt, mut cursor, mut limit) = (None, None, None, None);
    let (mut confirmed, mut json_flag) = (false, false);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--name" if name.is_none() => name = Some(args.next().context(USAGE)?),
            "--attempt-id" if attempt.is_none() => {
                attempt = Some(args.next().context(USAGE)?.clone())
            }
            "--cursor" if cursor.is_none() => cursor = Some(args.next().context(USAGE)?),
            "--limit" if limit.is_none() => {
                limit = Some(args.next().context(USAGE)?.parse::<usize>()?)
            }
            "--confirm-sensitive-output" if !confirmed => confirmed = true,
            "--json" if !json_flag => json_flag = true,
            _ => bail!("{USAGE}"),
        }
    }
    ensure!(confirmed, "logs requires --confirm-sensitive-output");
    let name = name.context(USAGE)?;
    let limit = limit.unwrap_or(50);
    ensure!((1..=100).contains(&limit), "expected --limit 1–100");
    let mut page = Page {
        attempt,
        matched: false,
        offset: 0,
        limit,
        count: 0,
        items: vec![],
    };
    let mut db = open_read_only_app_for(root, identity)?.context("unknown run")?;
    let tx = db.0.transaction()?;
    let mut expected_run = None;
    if let Some(token) = cursor {
        ensure!(token.len() <= 2048, "invalid log cursor");
        let (run, filter, offset): (String, Option<String>, usize) =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(token)?)?;
        ensure!(filter == page.attempt && offset > 0, "invalid log cursor");
        expected_run = Some(run);
        page.offset = offset;
    }
    let run = replay(&tx, name, &identity.app_id, Some(&mut page))?.context("unknown run")?;
    ensure!(page.attempt.is_none() || page.matched, "unknown attempt");
    ensure!(
        expected_run.is_none_or(|id| id == run.request.run_id && page.offset < page.count),
        "log cursor does not match this run"
    );
    let next = page.offset + page.items.len();
    let cursor = if next < page.count {
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&(
            &run.request.run_id,
            &page.attempt,
            next,
        ))?))
    } else {
        None
    };
    Ok(json!({
        "schemaVersion": 1, "kind": "wharfie.resident.log-page",
        "appId": identity.app_id, "revisionId": run.request.revision_id, "runId": run.request.run_id,
        "items": page.items, "nextCursor": cursor,
    }))
}
