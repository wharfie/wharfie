//! Durable identities. They are derived as `content-id.js` and
//! `workflow-execution-contract.js` derive them, and `apps/identity.test.mjs`
//! compares the two.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use wharfie_app::host::encode;

/// JavaScript lists keys that are array indices first, in numeric order. It
/// sorts the others by UTF-16 code unit, unlike Rust above U+FFFF.
fn javascript_order(a: &str, b: &str) -> Ordering {
    let index = |key: &str| {
        let index = key.parse::<u32>().ok()?;
        (index < u32::MAX && index.to_string() == key).then_some(index)
    };
    match (index(a), index(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

pub(crate) fn canonical(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                canonical(item, out);
            }
            out.push(b']');
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by(|(a, _), (b, _)| javascript_order(a, b));
            out.push(b'{');
            for (index, (key, item)) in fields.into_iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                canonical(&json!(key), out);
                out.push(b':');
                canonical(item, out);
            }
            out.push(b'}');
        }
        // Part of a manifest or a run name, which are already bounded.
        scalar => out.extend(encode(scalar).expect("a bounded JSON scalar")),
    }
}

/// `domain` contains no NUL, so it can't run into the value.
pub(crate) fn id(prefix: &str, domain: &str, value: Value) -> String {
    let mut bytes = format!("{domain}\0").into_bytes();
    canonical(&value, &mut bytes);
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    let id = format!("{prefix}_{digest}");
    #[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
    trace::record(&id, bytes);
    id
}

// The offline probe observes the actual inputs to the identity function.
// Only the probe enables collection, for one synthetic descriptor on this
// thread. Nested uses (e.g. invocation -> continuation) may repeat an ID.
#[cfg(all(feature = "portable-test", debug_assertions, target_os = "linux"))]
pub(crate) mod trace {
    use std::{cell::RefCell, collections::BTreeMap};

    type Inputs = BTreeMap<String, Vec<u8>>;
    thread_local! {
        static INPUTS: RefCell<Option<Inputs>> = const { RefCell::new(None) };
    }

    pub(super) fn record(id: &str, bytes: Vec<u8>) {
        INPUTS.with_borrow_mut(|slot| {
            if let Some(inputs) = slot {
                inputs.insert(id.to_owned(), bytes);
            }
        });
    }

    pub(crate) fn collect<T>(derive: impl FnOnce() -> T) -> (T, Inputs) {
        let previous = INPUTS.replace(Some(Inputs::new()));
        let result = derive();
        (result, INPUTS.replace(previous).unwrap())
    }
}

/// The executable holds the handlers, their dependencies, this resident and
/// usually the manifest, so its bytes are the whole locked input.
pub fn revision(manifest: &Value, executable: &str) -> String {
    id(
        "wrv1",
        "wharfie:native-executable-revision:v1",
        json!({
            "schemaVersion": 1,
            "kind": "nativeExecutableRevision",
            "manifest": manifest,
            "executable": {"algorithm": "sha256", "value": executable},
        }),
    )
}

pub fn direct_run(app_id: &str, name: &str) -> String {
    let value = json!({"appId": app_id, "idempotencyKey": name});
    id("wlm", "wharfie:manual-ledger-run:v10", value)
}

pub fn workflow_run(app_id: &str, name: &str) -> String {
    let value = json!({"appId": app_id, "idempotencyKey": name});
    id("wfr", "wharfie:workflow-run:v1", value)
}

pub fn plan(app_id: &str, revision_id: &str, workflow_id: &str, definition: &Value) -> String {
    id(
        "wfp",
        "wharfie:workflow-plan:v1",
        json!({
            "schemaVersion": 1,
            "kind": "workflowPlan",
            "appId": app_id,
            "revisionId": revision_id,
            "workflowId": workflow_id,
            "definition": definition,
        }),
    )
}

/// One schedule of one revision, with the plan that it starts.
pub fn schedule_definition(
    app_id: &str,
    revision_id: &str,
    schedule_id: &str,
    plan_id: &str,
    definition: &Value,
) -> String {
    id(
        "wsd",
        "wharfie:schedule-definition:v1",
        json!({
            "schemaVersion": 1,
            "appId": app_id,
            "revisionId": revision_id,
            "scheduleId": schedule_id,
            "planId": plan_id,
            "definition": definition,
        }),
    )
}

/// A schedule's definition alone, whatever revision and plan it belongs to.
pub fn schedule_policy(definition: &Value) -> String {
    let domain = "wharfie:local-schedule-policy:v1";
    id("wap1", domain, definition.clone())
}

/// One due minute, which is also the name of its run. It leaves the revision
/// out, so that another one can't start the same minute again.
pub fn occurrence(app_id: &str, schedule_id: &str, scheduled_ms: u64) -> String {
    let value = json!({"appId": app_id, "scheduleId": schedule_id, "scheduledAt": scheduled_ms});
    id("wso", "wharfie:schedule-occurrence:v1", value)
}

/// One GUI login of one user since one start of a Mac. Nobody but the store of
/// that user's application needs to know it.
pub fn login_session(uid: u32, boot: &str, asid: u32) -> String {
    let value = json!({"uid": uid, "boot": boot, "asid": asid});
    id("wls1", "wharfie:macos-login:v1", value)
}

/// A login without a due minute, which is also the name of its run. One with a
/// due minute is the [`occurrence`] at that minute.
pub fn login_occurrence(app_id: &str, schedule_id: &str, session_id: &str) -> String {
    let value = json!({"appId": app_id, "scheduleId": schedule_id, "loginSessionId": session_id});
    id("wso", "wharfie:schedule-login-occurrence:v1", value)
}

/// One delivery to one webhook, which is also the name of its run.
pub fn webhook_delivery(webhook_id: &str, delivery_id: &str) -> String {
    let value = json!([webhook_id, delivery_id]);
    id("whd1", "wharfie:webhook-delivery:v1", value)
}

/// Distinct runs for each occurrence and attempt, without exposing the key.
pub fn job(app_id: &str, key: &str) -> String {
    id("wj1", "wharfie:runtime-job:v1", json!([app_id, key]))
}

/// Even a runtime job retry gets its own v4 run, with one physical attempt.
pub fn attempt(run_id: &str, invocation_id: &str) -> String {
    repeated_attempt(run_id, invocation_id, 1)
}

/// A later attempt at the same step of the same run, counted from one.
pub fn repeated_attempt(run_id: &str, invocation_id: &str, generation: u32) -> String {
    id(
        "wla",
        "wharfie:execution-ledger-attempt:v10",
        json!({"runId": run_id, "invocationId": invocation_id, "generation": generation}),
    )
}

/// One step of one planned run.
pub struct Activation<'a> {
    pub run_id: &'a str,
    pub plan_id: &'a str,
    pub step_id: &'a str,
    pub step_index: usize,
}

impl Activation<'_> {
    pub(crate) fn continuation(&self) -> String {
        self.id("wfc", "wharfie:workflow-continuation:v1")
    }

    pub(crate) fn id(&self, prefix: &str, domain: &str) -> String {
        id(
            prefix,
            domain,
            json!({
                "runId": self.run_id,
                "planId": self.plan_id,
                "stepId": self.step_id,
                "stepIndex": self.step_index,
            }),
        )
    }

    pub fn timer(&self) -> String {
        self.id("wft", "wharfie:workflow-timer:v1")
    }

    pub fn signal_wait(&self) -> String {
        self.id("wfs", "wharfie:workflow-signal-wait:v1")
    }

    pub fn invocation(&self, activity_id: &str) -> String {
        id(
            "wfi",
            "wharfie:workflow-invocation:v1",
            json!({
                "runId": self.run_id,
                "continuationId": self.continuation(),
                "stepId": self.step_id,
                "stepIndex": self.step_index,
                "activityId": activity_id,
            }),
        )
    }
}
