//! The `schedules` and `webhooks` of a manifest, as `app-manifest.js` and
//! `schedule-definition.js` accept them.
use super::ids;
use crate::{
    calendar::Calendar,
    triggers::{Schedule, Webhook},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use std::collections::BTreeMap;
use wharfie_app::host::{encode, logical_id};

const MAX_SCHEDULES: usize = 128;
const MAX_SCHEDULE_INPUT: usize = 256 * 1024;
const MAX_WEBHOOKS: usize = 64;

/// A field that may be left out, but not empty.
pub type Section<T> = Option<BTreeMap<String, T>>;

/// Serde reads an explicit null as a missing option. Here it is an error.
pub fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    value: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(value).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclaredSchedule {
    cron: String,
    #[serde(default, deserialize_with = "present")]
    time_zone: Option<String>,
    #[serde(default, deserialize_with = "present")]
    run_at_login: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    wait_for_full_wake: Option<bool>,
    workflow: String,
    input: Value,
    missed: String,
    overlap: Overlap,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Overlap {
    Allow,
    Coalesce,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclaredWebhook {
    workflow: String,
    #[serde(default, deserialize_with = "present")]
    delivery_id_field: Option<String>,
}

impl DeclaredSchedule {
    fn calendar(&self) -> Result<Calendar> {
        Calendar::new(&self.cron, self.time_zone.as_deref())
    }

    fn check(&self) -> Result<()> {
        ensure!(
            self.run_at_login
                .is_none_or(|enabled| enabled && self.overlap == Overlap::Coalesce),
            "runAtLogin must be true, and needs overlap coalesce"
        );
        ensure!(self.missed == "latest", "missed must be latest");
        ensure!(
            self.wait_for_full_wake
                .is_none_or(|enabled| enabled && self.overlap == Overlap::Coalesce),
            "waitForFullWake must be true, and needs overlap coalesce"
        );
        ensure!(
            encode(&self.input).is_some_and(|bytes| bytes.len() <= MAX_SCHEDULE_INPUT),
            "the input exceeds {MAX_SCHEDULE_INPUT} bytes"
        );
        self.calendar().map(|_| ())
    }
}

impl DeclaredWebhook {
    fn check(&self) -> Result<()> {
        let field = self.delivery_id_field.as_deref().unwrap_or("id");
        ensure!(
            field.len() <= 64
                && field.starts_with(|c: char| c.is_ascii_alphabetic())
                && field
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_'),
            "deliveryIdField must name a top-level field of the input"
        );
        Ok(())
    }
}

fn check_one(
    kind: &str,
    id: &str,
    workflow: &str,
    checked: Result<()>,
    has_workflow: &dyn Fn(&str) -> bool,
) -> Result<()> {
    ensure!(logical_id(id), "invalid {kind} ID {id}");
    checked.with_context(|| format!("{kind} {id}"))?;
    ensure!(
        has_workflow(workflow),
        "{kind} {id}: unknown workflow {workflow}"
    );
    Ok(())
}

pub fn check(
    schedules: &Section<DeclaredSchedule>,
    webhooks: &Section<DeclaredWebhook>,
    has_workflow: &dyn Fn(&str) -> bool,
) -> Result<()> {
    for (kind, count, limit) in [
        (
            "schedule",
            schedules.as_ref().map(BTreeMap::len),
            MAX_SCHEDULES,
        ),
        (
            "webhook",
            webhooks.as_ref().map(BTreeMap::len),
            MAX_WEBHOOKS,
        ),
    ] {
        ensure!(
            count.is_none_or(|count| (1..=limit).contains(&count)),
            "expected 1 to {limit} {kind}s, or no {kind}s field"
        );
    }
    for (id, schedule) in schedules.iter().flatten() {
        check_one(
            "schedule",
            id,
            &schedule.workflow,
            schedule.check(),
            has_workflow,
        )?;
    }
    for (id, webhook) in webhooks.iter().flatten() {
        check_one(
            "webhook",
            id,
            &webhook.workflow,
            webhook.check(),
            has_workflow,
        )?;
    }
    Ok(())
}

/// Bind each schedule to one revision and to the plan of its workflow.
pub fn bind_schedules(
    manifest: &Value,
    app_id: &str,
    revision_id: &str,
    schedules: &Section<DeclaredSchedule>,
) -> Result<Vec<Schedule>> {
    let schedules = schedules.iter().flatten().map(|(id, schedule)| {
        let workflow = &schedule.workflow;
        let plan = &manifest["workflows"][workflow];
        let plan_id = ids::plan(app_id, revision_id, workflow, plan);
        let definition = &manifest["schedules"][id];
        Ok(Schedule {
            id: id.clone(),
            definition_id: ids::schedule_definition(app_id, revision_id, id, &plan_id, definition),
            policy_id: ids::schedule_policy(definition),
            workflow: workflow.clone(),
            input: schedule.input.clone(),
            coalesce: schedule.overlap == Overlap::Coalesce,
            run_at_login: schedule.run_at_login.is_some(),
            wait_for_full_wake: schedule.wait_for_full_wake.is_some(),
            calendar: schedule.calendar()?,
        })
    });
    schedules.collect()
}

pub fn bind_webhooks(webhooks: &Section<DeclaredWebhook>) -> Vec<Webhook> {
    let webhooks = webhooks.iter().flatten().map(|(id, webhook)| Webhook {
        id: id.clone(),
        workflow: webhook.workflow.clone(),
        delivery_id_field: webhook.delivery_id_field.clone(),
    });
    webhooks.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn waiting_for_full_wake_is_an_explicit_calendar_policy() -> Result<()> {
        let mut definition = json!({
            "cron":"* * * * *", "workflow":"report", "input":null,
            "missed":"latest", "overlap":"coalesce"
        });
        let parse = |value: &Value| -> Result<()> {
            serde_json::from_value::<DeclaredSchedule>(value.clone())?.check()
        };
        parse(&definition)?;
        let default_policy = ids::schedule_policy(&definition);
        definition["waitForFullWake"] = json!(true);
        parse(&definition)?;
        assert_ne!(ids::schedule_policy(&definition), default_policy);
        // Same vectors as the JavaScript schedule codec, including omission.
        assert_eq!(
            default_policy,
            "wap1__nAr6CE6rUeZzM3D8efB-IbKGAZFW8dmMt_NvawbVA4"
        );
        assert_eq!(
            ids::schedule_policy(&definition),
            "wap1_7cqwveKbvqOCzJ1YI2pnJVtEYWznDd6w5WmGYUzIWsk"
        );
        definition["overlap"] = json!("allow");
        assert!(parse(&definition).is_err());
        definition["overlap"] = json!("coalesce");
        for invalid in [Value::Null, json!(false), json!("true"), json!(1)] {
            definition["waitForFullWake"] = invalid;
            assert!(parse(&definition).is_err());
        }
        Ok(())
    }
}
