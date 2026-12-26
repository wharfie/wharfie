use super::{Event, Ledger, Phase, Run, append, destination, load_for_app, publish};
use anyhow::{Context, Result, ensure};
use rusqlite::TransactionBehavior::Immediate;
use serde_json::{Value, json};

pub enum Resolution {
    Effect(String),
    Evidence(Value),
}

impl Run {
    pub(super) fn record_resolution(&mut self, id: String, fingerprint: String) -> Result<()> {
        ensure!(
            (1..=512).contains(&id.len()) && self.reconciliations.insert(id, fingerprint).is_none(),
            "invalid or duplicate reconciliation ID"
        );
        Ok(())
    }
}

impl Ledger {
    pub fn reconcile(&mut self, name: &str, id: &str, resolution: Resolution) -> Result<Value> {
        ensure!((1..=512).contains(&id.len()), "invalid reconciliation ID");
        let fingerprint = match &resolution {
            Resolution::Effect(effect) => format!("effect:{effect}"),
            Resolution::Evidence(evidence) => destination::digest(evidence)?,
        };
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let active: String =
            tx.query_row("SELECT revision FROM authority WHERE slot=1", [], |r| {
                r.get(0)
            })?;
        ensure!(
            active == self.1.revision_id,
            "data root belongs to a different application revision"
        );
        let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("unknown run")?;
        ensure!(
            run.request.revision_id == self.1.revision_id,
            "run belongs to a different application revision"
        );
        let changed = if let Some(previous) = run.reconciliations.get(id) {
            ensure!(
                *previous == fingerprint,
                "reconciliation ID conflicts with retained decision"
            );
            false
        } else {
            ensure!(
                matches!(run.phase, Phase::Uncertain),
                "run is not uncertain"
            );
            let epoch: i64 = tx
                .query_row(
                    "SELECT epoch FROM authority WHERE mode='IDLE' AND revision=?1",
                    [&self.1.revision_id],
                    |r| r.get(0),
                )
                .context("stop the worker before reconciliation")?;
            ensure!(epoch >= run.epoch, "authority behind history");
            run.epoch = epoch;
            let event = match resolution {
                Resolution::Effect(effect_id) => {
                    let effect = run
                        .effects
                        .iter()
                        .find(|e| e.intent.delivery.request.effect_id == effect_id)
                        .context("unknown effect")?;
                    ensure!(effect.decision.is_none(), "effect already settled");
                    Event::EffectSettled {
                        decision: destination::decide(
                            &tx,
                            &effect.intent,
                            destination::Action::Finalize,
                        )?,
                        effect_id,
                        reconciliation_id: Some(id.into()),
                    }
                }
                Resolution::Evidence(evidence) => Event::Reconciled {
                    reconciliation_id: id.into(),
                    evidence_digest: fingerprint,
                    evidence,
                },
            };
            let now = crate::now_ms()?;
            append(&tx, &mut run, event, now)?;
            publish(&tx, &mut run, now)?;
            tx.commit()?;
            true
        };
        Ok(json!({"reconciliationId":id, "changed":changed, "run":run.summary()}))
    }
}
