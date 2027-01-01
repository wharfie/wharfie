use super::{Refusal, codec::*};
use crate::{
    Identity,
    ledger::{Binding, Request, Step, check_depth},
    native::ids,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const SETTING: &str = "WHARFIE_SETTING_WITNESS";
const DOMAIN: &str = "wharfie:portable-revision:v1";

pub struct Descriptor {
    pub id: Identity,
    pub document: Value,
}

fn id(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| identifier(s))
        .context("invalid ID")
}

fn validate(document: &Value) -> Result<()> {
    keys(
        document,
        &[
            "kind",
            "descriptorVersion",
            "revisionScheme",
            "engine",
            "contract",
            "inputs",
            "payloads",
        ],
    )?;
    ensure!(
        document["kind"] == "wharfie.portable.descriptor"
            && document["descriptorVersion"] == 1
            && document["revisionScheme"] == DOMAIN
            && matches!(document["engine"].as_str(), Some("rust" | "blood")),
        "invalid descriptor"
    );
    let inputs = &document["inputs"];
    keys(
        inputs,
        &["algorithm", "source", "dependencies", "loader", "runtime"],
    )?;
    ensure!(
        inputs["algorithm"] == "sha256"
            && ["source", "dependencies", "loader", "runtime"]
                .iter()
                .all(|k| hash(&inputs[*k])),
        "invalid locks"
    );
    keys(&document["payloads"], &["engine", "handler"])?;
    for key in ["engine", "handler"] {
        let payload = &document["payloads"][key];
        keys(payload, &["bytes", "sha256"])?;
        ensure!(
            (1..=268435456).contains(&payload["bytes"].as_u64().unwrap_or(0))
                && hash(&payload["sha256"]),
            "invalid payload"
        );
    }
    let c = &document["contract"];
    keys(
        c,
        &[
            "appId",
            "profile",
            "capabilities",
            "operatorVersion",
            "processVersion",
            "protocolVersion",
            "roles",
            "interpreterPrefix",
            "settings",
            "activities",
            "workflows",
        ],
    )?;
    id(&c["appId"])?;
    ensure!(
        c["operatorVersion"] == 1
            && c["processVersion"] == 1
            && c["protocolVersion"] == 1
            && c["roles"] == json!({"cli":"handler","mapper":"handler","activity":"handler"})
            && c["interpreterPrefix"] == json!([])
            && c["settings"] == json!([SETTING])
            && c["profile"]
                .as_str()
                .is_some_and(|s| s.split('.').all(identifier)),
        "invalid contract"
    );
    let capabilities = c["capabilities"].as_array().context("bad capabilities")?;
    let unique = capabilities
        .iter()
        .map(id)
        .collect::<Result<BTreeSet<_>>>()?;
    let supported = ["linear", "timer", "unsafe-activity"];
    ensure!(
        !unique.is_empty()
            && unique.len() == capabilities.len()
            && (unique.iter().any(|s| !supported.contains(s))
                || c["capabilities"] == json!(supported)),
        "invalid capability list"
    );
    let activities = c["activities"].as_array().context("missing activities")?;
    ensure!((1..=64).contains(&activities.len()), "invalid activities");
    let names = activities.iter().map(id).collect::<Result<Vec<_>>>()?;
    ensure!(
        names.windows(2).all(|pair| pair[0] < pair[1]),
        "unsorted activities"
    );
    let workflows = c["workflows"].as_object().context("missing workflows")?;
    ensure!((1..=64).contains(&workflows.len()), "invalid workflows");
    for (name, definition) in workflows {
        ensure!(identifier(name), "invalid workflow");
        keys(definition, &["steps"])?;
        let steps = definition["steps"].as_array().context("missing steps")?;
        ensure!((1..=64).contains(&steps.len()), "invalid plan");
        let mut previous = BTreeSet::new();
        for step in steps {
            let step_id = id(&step["id"])?;
            match step["kind"].as_str() {
                Some("timer") => {
                    keys(step, &["kind", "id", "delayMs"])?;
                    ensure!(
                        (1..=MAX).contains(&step["delayMs"].as_u64().unwrap_or(0)),
                        "invalid delay"
                    );
                }
                Some("activity") => {
                    keys(step, &["kind", "id", "activity", "input"])?;
                    ensure!(
                        names.contains(&id(&step["activity"])?),
                        "undeclared activity"
                    );
                    match serde_json::from_value::<Binding>(step["input"].clone())? {
                        Binding::WorkflowInput {} => {}
                        Binding::Literal { value } => check_depth(&value)?,
                        Binding::StepOutput { step } => {
                            ensure!(previous.contains(step.as_str()), "not an earlier output");
                        }
                    }
                }
                _ => bail!("unknown step"),
            }
            ensure!(previous.insert(step_id), "duplicate step");
        }
    }
    Ok(())
}

impl Descriptor {
    pub fn new(bytes: &[u8]) -> Result<Self> {
        let document = parse(bytes).context(Refusal::Descriptor)?;
        validate(&document).context(Refusal::Descriptor)?;
        let contract = &document["contract"];
        ensure!(
            contract["profile"] == "m1.timer.v1"
                && contract["capabilities"] == json!(["linear", "timer", "unsafe-activity"]),
            Refusal::Unsupported
        );
        let revision_id = ids::id(
            "wrv1",
            DOMAIN,
            json!({
                "schemaVersion":1, "kind":"portableRevision", "descriptorVersion":1,
                "engine":document["engine"], "contract":contract, "inputs":document["inputs"]
            }),
        );
        let id = Identity {
            app_id: id(&contract["appId"])?.into(),
            revision_id,
        };
        Ok(Self { document, id })
    }

    pub fn definition(&self, workflow: &str) -> Result<&Value> {
        self.document["contract"]["workflows"]
            .get(workflow)
            .context(Refusal::Unsupported)
    }

    pub fn request(&self, name: &str, workflow: &str, input: Value) -> Result<Request> {
        ensure!(identifier(name), Refusal::Usage);
        let definition = self.definition(workflow)?;
        let app = &self.id.app_id;
        let revision = &self.id.revision_id;
        let plan_id = ids::plan(app, revision, workflow, definition);
        let run_id = ids::workflow_run(app, name);
        let mut steps = vec![];
        for (step_index, raw) in definition["steps"]
            .as_array()
            .context("missing steps")?
            .iter()
            .enumerate()
        {
            let step_id = id(&raw["id"])?;
            let activation = ids::Activation {
                run_id: &run_id,
                plan_id: &plan_id,
                step_id,
                step_index,
            };
            steps.push(if raw["kind"] == "timer" {
                Step::Timer {
                    id: step_id.into(),
                    timer_id: activation.timer(),
                    delay_ms: raw["delayMs"].as_u64().context("invalid delay")?,
                }
            } else {
                let activity = id(&raw["activity"])?;
                let invocation_id = activation.invocation(activity);
                Step::Activity {
                    id: step_id.into(),
                    activity: activity.into(),
                    writer_group: None,
                    attempt_id: ids::attempt(&run_id, &invocation_id),
                    invocation_id,
                    input: serde_json::from_value(raw["input"].clone())?,
                    timeout_ms: None,
                    retry: None,
                }
            });
        }
        Ok(Request {
            version: 4,
            app_id: app.clone(),
            revision_id: revision.clone(),
            workflow_id: Some(workflow.into()),
            plan_id: Some(plan_id),
            run_id,
            mcp_caller: None,
            input,
            steps,
        })
    }
}
