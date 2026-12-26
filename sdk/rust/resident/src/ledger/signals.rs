use super::{Event, Ledger, Phase, Run, Step, append, load_for_app, normalize_payload, publish};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, TransactionBehavior::Immediate, params};
use serde_json::{Value, json};

impl Run {
    // Match the source ledger's delivery decision at the current cursor.
    // Early signals are rejected, never buffered for a future activation.
    fn signal_decision(&self, signal: &str) -> Result<&str, &'static str> {
        if let (Phase::SignalWaiting, Some(Step::Signal { id, signal_wait_id })) =
            (&self.phase, self.step())
        {
            return if signal == id {
                Ok(signal_wait_id)
            } else {
                Err("unexpected-signal")
            };
        }
        let index = self
            .request
            .steps
            .iter()
            .position(|step| matches!(step, Step::Signal { id, .. } if id == signal))
            .ok_or("unexpected-signal")?;
        if self.stopped() || index <= self.cursor {
            Err("late-signal")
        } else {
            Err("early-signal")
        }
    }
}

impl Ledger {
    pub fn signal(
        &mut self,
        name: &str,
        signal: &str,
        delivery_id: &str,
        mut payload: Value,
    ) -> Result<Value> {
        ensure!(
            (1..=512).contains(&delivery_id.len()),
            "invalid delivery ID"
        );
        ensure!(
            (1..=63).contains(&signal.len())
                && signal.as_bytes()[0].is_ascii_lowercase()
                && signal.split('-').all(|word| !word.is_empty()
                    && word
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())),
            "invalid signal ID"
        );
        normalize_payload(&mut payload)?;
        let encoded = serde_json::to_string(&payload)?;
        ensure!(encoded.len() <= 64 * 1024, "signal exceeds 64 KiB");
        let tx = self.0.transaction_with_behavior(Immediate)?;
        let active: String =
            tx.query_row("SELECT revision FROM authority WHERE slot=1", [], |r| {
                r.get(0)
            })?;
        ensure!(
            active == self.1.revision_id,
            "data root belongs to a different application revision"
        );
        let previous: Option<(bool, String)> = tx
            .query_row(
                "SELECT name=?2 AND signal_id=?3 AND payload=?4, receipt
                 FROM deliveries WHERE delivery_id=?1",
                params![delivery_id, name, signal, encoded],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((matches, receipt)) = previous {
            ensure!(matches, "delivery ID conflicts with a retained signal");
            let mut receipt: Value = serde_json::from_str(&receipt)?;
            receipt["reused"] = json!(true);
            return Ok(receipt);
        }

        // The delivery decision and any resulting cursor change share the
        // same SQLite writer lock, even if the worker is currently offline.
        let mut run = load_for_app(&tx, name, &self.1.app_id)?.context("unknown run")?;
        ensure!(
            run.request.revision_id == self.1.revision_id,
            "run belongs to a different application revision"
        );
        let now = crate::now_ms()?;
        let mut receipt = json!({
            "runId": run.request.run_id, "signalId": signal, "deliveryId": delivery_id,
            "reused": false,
        });
        match run.signal_decision(signal) {
            Ok(wait_id) => {
                receipt["outcome"] = json!("accepted");
                receipt["signalWaitId"] = json!(wait_id);
                append(
                    &tx,
                    &mut run,
                    Event::SignalAccepted {
                        signal_id: signal.into(),
                        delivery_id: delivery_id.into(),
                        payload,
                    },
                    now,
                )?;
                publish(&tx, &mut run, now)?;
            }
            Err(reason) => {
                receipt["outcome"] = json!("rejected");
                receipt["rejectionReason"] = json!(reason);
            }
        }
        tx.execute(
            "INSERT INTO deliveries(delivery_id, name, signal_id, payload, observed_ms, receipt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                delivery_id,
                name,
                signal,
                encoded,
                now,
                serde_json::to_string(&receipt)?
            ],
        )?;
        tx.commit()?;
        Ok(receipt)
    }
}
