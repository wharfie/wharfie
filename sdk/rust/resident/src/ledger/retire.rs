//! Operator retirement ends scheduling without inventing a result. It is
//! distinct from transcript reconciliation and never grants a retry.
use super::{Event, Ledger, Phase, Run, Step, append, check_store, load_for_app, publish};
use anyhow::{Context, Result, ensure};
use rusqlite::TransactionBehavior::Immediate;
use rustix::fs::{Mode, OFlags, open};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, os::unix::fs::MetadataExt, path::Path};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Retirement {
    run_id: String,
    expected_version: usize,
    attempt_id: String,
    uncertainty_event_id: String,
    request_id: String,
    effect_check_ref: String,
    reason: String,
}

impl Retirement {
    fn read(path: &Path) -> Result<Self> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = File::from(open(path, flags, Mode::empty())?);
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o7777 == 0o600,
            "expected a private operator-owned decision file with mode 0600"
        );
        let mut bytes = Vec::new();
        file.take(4097).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 4096, "decision exceeds 4096 bytes");
        Ok(serde_json::from_slice(&bytes)?)
    }
}

impl Run {
    /// Only after the job scheduler revalidates the manifest, explicit retry
    /// budget and original attempt. Record an automatic decision, never a
    /// fabricated failure, completion or operator confirmation.
    pub(super) fn retire_repeatable_job(
        &mut self,
        db: &rusqlite::Connection,
        now: u64,
    ) -> Result<()> {
        let Some(Step::Activity {
            attempt_id,
            writer_group,
            ..
        }) = self.step()
        else {
            anyhow::bail!("expected an activity");
        };
        ensure!(
            self.manual() && self.effects.is_empty() && self.cancellation.is_none(),
            "cannot retry a cancelled or effectful attempt"
        );
        let (request_id, effect_check_ref, reason) = if writer_group.is_none() {
            (
                "automatic-read-only-job-retry",
                "explicit-read-only-no-managed-effects",
                "Runtime job opted into repeating an interrupted read.",
            )
        } else {
            (
                "automatic-repeatable-writer-job-retry",
                "explicit-repeatable-no-managed-effects",
                "Runtime job opted into repeating an interrupted write.",
            )
        };
        let decision = Retirement {
            run_id: self.request.run_id.clone(),
            expected_version: self.seq,
            attempt_id: attempt_id.clone(),
            uncertainty_event_id: self.uncertainty_id().context("missing uncertainty ID")?,
            request_id: request_id.into(),
            effect_check_ref: effect_check_ref.into(),
            reason: reason.into(),
        };
        append(
            db,
            self,
            Event::Retired {
                decision: Box::new(decision),
            },
            now,
        )?;
        publish(db, self, now)
    }

    // The nonce in the original fence distinguishes even otherwise identical
    // histories in two separate stores. Never expose the actual fence.
    pub(super) fn uncertainty_id(&self) -> Option<String> {
        self.attempt_fence
            .as_ref()
            .map(|fence| format!("unknown_{:x}", Sha256::digest(fence.as_bytes())))
    }

    pub(super) fn retire(&self, decision: Retirement, now: u64) -> Result<Phase> {
        ensure!(
            decision.run_id == self.request.run_id
                && decision.expected_version == self.seq
                && self.attempt_id().as_ref() == Some(&decision.attempt_id)
                && self.uncertainty_id().as_ref() == Some(&decision.uncertainty_event_id),
            "retirement does not match this uncertain attempt; inspect again"
        );
        for text in [
            &decision.request_id,
            &decision.effect_check_ref,
            &decision.reason,
        ] {
            ensure!(
                !text.trim().is_empty() && text.len() <= 512 && !text.contains(char::is_control),
                "expected a request ID, check reference and reason of 1–512 bytes"
            );
        }
        ensure!(
            self.effects.iter().all(|effect| effect.decision.is_some()),
            "resolve all outstanding effects before retirement"
        );
        Ok(Phase::Retired {
            decision: Box::new(decision),
            at: now,
        })
    }

    pub(super) fn describe_retirement(&self, summary: &mut Value) {
        if matches!(self.phase, Phase::Uncertain | Phase::Retired { .. }) {
            summary["uncertaintyEventId"] = json!(self.uncertainty_id());
        }
        if let Phase::Retired { decision, at } = &self.phase {
            summary["retirement"] = json!({"requestId":decision.request_id, "retiredAt":at});
        }
    }
}

impl Ledger {
    pub(crate) fn retire_unknown(&mut self, name: &str, path: &Path) -> Result<Value> {
        let decision = Retirement::read(path)?;
        let tx = self.0.transaction_with_behavior(Immediate)?;
        check_store(&tx, &self.1, true)?;
        let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("unknown run")?;
        ensure!(
            run.request.revision_id == self.1.revision_id,
            "retirement requires the original revision"
        );
        if let Phase::Retired {
            decision: previous, ..
        } = &run.phase
        {
            ensure!(**previous == decision, "conflicting retirement decision");
            return Ok(json!({"applied":false, "view":run.summary()}));
        }
        ensure!(
            matches!(run.phase, Phase::Uncertain),
            "expected an uncertain run"
        );
        let epoch: i64 = tx
            .query_row("SELECT epoch FROM authority WHERE mode='IDLE'", [], |row| {
                row.get(0)
            })
            .context("stop the worker before retirement")?;
        ensure!(epoch >= run.epoch, "authority behind history");
        run.epoch = epoch;
        let now = crate::now_ms()?;
        append(
            &tx,
            &mut run,
            Event::Retired {
                decision: Box::new(decision),
            },
            now,
        )?;
        publish(&tx, &mut run, now)?;
        tx.commit()?;
        Ok(json!({"applied":true, "view":run.summary()}))
    }
}
