use super::{
    Event, Ledger, Phase, Run, Session, Step, app_id,
    destination::{self, Decision},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fmt};

/// Returned when `record_effect` refuses a new managed write because a durable
/// cancellation was already recorded for the run. No `EffectStarted` event was
/// appended and the destination was not touched. A host can tell this apart from
/// any other error of its `Effects`, after which the write may have happened.
#[derive(Debug)]
pub struct EffectCancelled;

impl fmt::Display for EffectCancelled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("activity cancelled before effect")
    }
}

impl std::error::Error for EffectCancelled {}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Delivery {
    pub logs: Vec<Value>,
    pub request: RequestFrame,
    pub destination_effect_id: String,
    fencing_token: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RequestFrame {
    pub(crate) protocol: String,
    pub(crate) protocol_version: u32,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) attempt_id: String,
    pub(crate) sequence: usize,
    pub effect_id: String,
    pub(crate) capability: String,
    pub(crate) operation: String,
    pub input: Put,
    pub(crate) requested_replay_properties: Vec<String>,
}

impl Delivery {
    pub(crate) fn new(
        run_id: &str,
        fencing_token: String,
        logs: Vec<Value>,
        request: RequestFrame,
    ) -> Result<Self> {
        let destination_effect_id = destination_id(run_id, &request.effect_id)?;
        Ok(Self {
            logs,
            request,
            destination_effect_id,
            fencing_token,
        })
    }
}

/// Whether `raw` satisfies the closed `application-state` / `put-if-absent`
/// request catalog, per-attempt cap and distinct effect ID requirement.
pub(crate) fn is_dispatchable(
    raw: &Value,
    prior: usize,
    seen_effect_ids: &BTreeSet<String>,
) -> bool {
    if prior >= 16 {
        return false;
    }
    let Ok(f) = serde_json::from_value::<RequestFrame>(raw.clone()) else {
        return false;
    };
    f.protocol == "wharfie.activity"
        && f.protocol_version == 1
        && f.kind == "effect-request"
        && f.capability == "application-state"
        && f.operation == "put-if-absent"
        && f.requested_replay_properties == ["idempotent", "transactional"]
        && (1..=512).contains(&f.input.key.len())
        && (1..=512).contains(&f.effect_id.len())
        && !seen_effect_ids.contains(&f.effect_id)
        && serde_json::to_vec(&f.input).is_ok_and(|bytes| bytes.len() <= 256 * 1024)
        && wharfie_app::host::encode(&json!({"key": &f.input.key, "value": &f.input.value}))
            .is_some_and(|bytes| bytes.len() <= 256 * 1024)
        && (1..512).contains(&f.sequence)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Put {
    pub key: String,
    pub value: Value,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Intent {
    pub delivery: Delivery,
    pub store_id: String,
    pub run_id: String,
}

#[derive(Clone)]
pub(super) struct Effect {
    pub intent: Intent,
    pub decision: Option<Decision>,
}

// Cross-check the bridge's createManagedEffectDestinationId against the
// resident's own identity, never an arbitrary destination key from the wire.
fn destination_id(run_id: &str, effect_id: &str) -> Result<String> {
    let identity = json!({
        "appId": app_id(), "effectId": effect_id, "invocationId": "manual",
        "runId": run_id, "schemaVersion": 8,
    });
    let digest = Sha256::new()
        .chain_update(b"wharfie:execution-ledger-destination-effect:v8\0")
        .chain_update(serde_json::to_vec(&identity)?)
        .finalize();
    Ok(format!("wfx_{}", URL_SAFE_NO_PAD.encode(digest)))
}

impl Effect {
    fn reply(&self) -> Result<Value> {
        let frame = &self.intent.delivery.request;
        let decision = self.decision.as_ref().context("unresolved effect")?;
        let inserted = decision.inserted.context("effect was permanently closed")?;
        Ok(json!({
            "protocol":"wharfie.activity", "protocolVersion":1, "type":"effect-result",
            "attemptId":frame.attempt_id, "effectId":frame.effect_id, "ok":true,
            "result":{"inserted":inserted},
            "substantiatedReplayProperties":["idempotent","transactional"],
            "evidence":{"kind":"rust-demo-put-if-absent", "version":1,
                        "destinationEffectId":self.intent.delivery.destination_effect_id,
                        "receiptDigest":decision.digest}
        }))
    }
}

impl Run {
    fn validate_delivery(&self, d: &Delivery) -> Result<()> {
        let f = &d.request;
        super::check_depth(&f.input.value)?;
        ensure!(
            self.manual()
                && self.attempt_fence.as_ref() == Some(&d.fencing_token)
                && matches!(self.step(), Some(Step::Activity { attempt_id, .. }) if attempt_id == &f.attempt_id),
            "effect does not match manual attempt"
        );
        ensure!(
            f.protocol == "wharfie.activity"
                && f.protocol_version == 1
                && f.kind == "effect-request"
                && f.capability == "application-state"
                && f.operation == "put-if-absent"
                && f.requested_replay_properties == ["idempotent", "transactional"]
                && (1..=512).contains(&f.input.key.len())
                && (1..=512).contains(&f.effect_id.len())
                && serde_json::to_vec(&f.input)?.len() <= 256 * 1024
                && d.destination_effect_id == destination_id(&self.request.run_id, &f.effect_id)?
                && (1..512).contains(&f.sequence),
            "unsupported managed effect"
        );
        ensure!(
            self.effects.len() < 16
                && self.effects.iter().all(|e| {
                    let prior = &e.intent.delivery;
                    e.decision.is_some()
                        && prior.request.sequence < f.sequence
                        && prior.request.effect_id != f.effect_id
                        && prior.destination_effect_id != d.destination_effect_id
                }),
            "duplicate, out of order or excessive effect"
        );
        let previous = self
            .effects
            .last()
            .map_or(0, |e| e.intent.delivery.request.sequence);
        ensure!(
            previous + d.logs.len() + 1 == f.sequence,
            "missing component frames before effect"
        );
        for (index, log) in d.logs.iter().enumerate() {
            crate::transcript::verify_log(log, &f.attempt_id, previous + index + 1)?;
        }
        Ok(())
    }

    pub(super) fn begin_effect(&mut self, intent: Intent) -> Result<()> {
        ensure!(
            self.request.run_id == intent.run_id,
            "effect belongs to another run"
        );
        self.validate_delivery(&intent.delivery)?;
        self.effects.push(Effect {
            intent,
            decision: None,
        });
        Ok(())
    }

    // One synchronous exchange can be outstanding. Never redispatch it on
    // takeover. Failure to corroborate it must not block unrelated runs.
    pub(super) fn interrupted(&self, db: &Connection) -> Event {
        let recovered = self
            .effects
            .last()
            .filter(|e| e.decision.is_none())
            .and_then(|effect| {
                destination::recover(db, &effect.intent).unwrap_or_else(|_| {
                    crate::warning::warn(format_args!(
                        "Could not verify destination receipt for {}; effect remains UNCERTAIN",
                        self.request.run_id
                    ));
                    None
                })
            });
        Event::Uncertain { recovered }
    }

    pub(super) fn settle_effect(
        &mut self,
        id: &str,
        decision: Decision,
        recovery: bool,
    ) -> Result<()> {
        let effect = self.effects.last_mut().context("no started effect")?;
        ensure!(
            effect.intent.delivery.request.effect_id == id && effect.decision.is_none(),
            "effect is not pending"
        );
        ensure!(
            recovery || decision.inserted.is_some(),
            "unexpected negative closure"
        );
        decision.verify(&effect.intent)?;
        effect.decision = Some(decision);
        Ok(())
    }

    pub(super) fn ensure_settled(&self) -> Result<()> {
        ensure!(
            self.effects
                .iter()
                .all(|e| e.decision.as_ref().is_some_and(|d| d.inserted.is_some())),
            "activity has no verified outcome for every effect"
        );
        Ok(())
    }

    pub(super) fn verify_recovery(&self, evidence: &Value) -> Result<Event> {
        let exchanges = self
            .effects
            .iter()
            .map(|effect| Ok((effect.intent.delivery.clone(), effect.reply()?)))
            .collect::<Result<Vec<_>>>()?;
        crate::transcript::recovered(&self.start_frame()?, evidence, &exchanges)
    }

    pub(super) fn effect_summary(&self) -> Value {
        Value::Array(
            self.effects
                .iter()
                .map(|effect| {
                    let status = match &effect.decision {
                        Some(d) if d.inserted.is_some() => "COMPLETED",
                        Some(_) => "NOT_APPLIED",
                        None if matches!(self.phase, Phase::Started) => "STARTED",
                        None => "UNCERTAIN",
                    };
                    json!({"effectId":effect.intent.delivery.request.effect_id, "status":status})
                })
                .collect(),
        )
    }
}

impl Ledger {
    pub fn effect(&mut self, session: &mut Session, delivery: Delivery) -> Result<Value> {
        self.record_effect(session, delivery)?;
        self.deliver_effect(session)
    }

    fn record_effect(&mut self, session: &mut Session, delivery: Delivery) -> Result<()> {
        // The start is durable before the destination is allowed to act.
        self.change(session, crate::now_ms()?, |db, run| {
            ensure!(matches!(run.phase, Phase::Started), "not a manual attempt");
            // A request can race the last guest checkpoint. Order it against
            // durable cancellation before binding or touching the destination.
            if run.cancellation.is_some() {
                return Err(EffectCancelled.into());
            }
            run.validate_delivery(&delivery)?;
            let store_id = destination::bind(db)?;
            Ok(Event::EffectStarted {
                intent: Box::new(Intent {
                    delivery,
                    store_id,
                    run_id: run.request.run_id.clone(),
                }),
            })
        })
    }

    fn deliver_effect(&mut self, session: &mut Session) -> Result<Value> {
        // The second fence stays held across the independent destination
        // commit. A crash can lose the report, never the destination receipt.
        self.change(session, crate::now_ms()?, |db, run| {
            let effect = run
                .effects
                .last()
                .filter(|e| e.decision.is_none())
                .context("no outstanding effect")?;
            Ok(Event::EffectSettled {
                effect_id: effect.intent.delivery.request.effect_id.clone(),
                decision: destination::decide(db, &effect.intent, destination::Action::Deliver)?,
                reconciliation_id: None,
            })
        })?;
        session
            .run
            .effects
            .last()
            .context("missing committed effect")?
            .reply()
    }
}

#[cfg(test)]
#[test]
fn both_effect_boundaries_are_fenced_and_closure_blocks_late_delivery() -> Result<()> {
    super::identify(crate::Identity {
        app_id: "effects".into(),
        revision_id: "revision".into(),
    });
    let root = tempfile::tempdir()?;
    let mut old = Ledger::open(root.path(), true)?;
    let request = serde_json::from_value(json!({
        "version": 4, "appId": "effects", "revisionId": "revision",
        "workflowId": null, "planId": null, "runId": "run", "input": null,
        "steps": [{
            "kind": "activity", "id": "capture", "activity": "capture",
            "invocationId": "manual", "attemptId": "attempt",
            "input": {"kind": "workflow-input"},
        }],
    }))?;
    let mut session = old.start("test", request)?;
    let frame = old.begin_attempt(&mut session, 1)?;
    let delivery = json!({
        "request": {
            "protocol":"wharfie.activity", "protocolVersion":1, "type":"effect-request",
            "attemptId":frame["attemptId"], "sequence":1, "effectId":"save",
            "capability":"application-state", "operation":"put-if-absent",
            "requestedReplayProperties":["idempotent","transactional"],
            "input":{"key":"x","value":"v"}
        },
        "logs": [],
        "fencingToken":frame["fencingToken"],
        "destinationEffectId":destination_id(&session.run.request.run_id, "save")?
    });
    for field in ["fencingToken", "destinationEffectId", "sequence"] {
        let mut wrong = delivery.clone();
        match field {
            "sequence" => wrong["request"]["sequence"] = json!(2),
            "destinationEffectId" => {
                wrong[field] = json!(destination_id(&session.run.request.run_id, "other")?)
            }
            _ => wrong[field] = json!("stale"),
        }
        assert!(
            old.effect(&mut session, serde_json::from_value(wrong)?)
                .is_err()
        );
    }
    assert!(!root.path().join("wharfie/state-effects.sqlite3").exists());
    // The guest may have emitted a valid request before noticing a cancel.
    // A stale in-memory session must see the operator's committed decision.
    let cancelled = tempfile::tempdir()?;
    let mut db = Ledger::open(cancelled.path(), true)?;
    let mut active = db.start("test", session.run.request.clone())?;
    let start = db.begin_attempt(&mut active, 1)?;
    let mut raced = delivery.clone();
    raced["fencingToken"] = start["fencingToken"].clone();
    Ledger::open(cancelled.path(), false)?.cancel("test", "stop")?;
    let error = db
        .effect(&mut active, serde_json::from_value(raced)?)
        .unwrap_err();
    assert!(error.to_string().contains("cancelled before effect"));
    assert!(
        !cancelled
            .path()
            .join("wharfie/state-effects.sqlite3")
            .exists()
    );

    old.record_effect(&mut session, serde_json::from_value(delivery.clone())?)?;
    let mut new = Ledger::open(root.path(), false)?;
    let mut replacement = new.takeover("test", session.run.epoch)?;
    assert!(old.deliver_effect(&mut session).is_err());
    assert!(
        old.record_effect(&mut session, serde_json::from_value(delivery)?)
            .is_err()
    );
    new.abandon(&mut replacement, crate::now_ms()?)?;
    assert_eq!(new.prune(u64::MAX, false)?["removed"], 0);
    let result = new.reconcile("test", "close", super::Resolution::Effect("save".into()))?;
    assert_eq!(result["run"]["effects"][0]["status"], "NOT_APPLIED");
    let intent = &session.run.effects[0].intent;
    assert!(destination::decide(&old.0, intent, destination::Action::Deliver).is_err());
    Ok(())
}
