//! The `wharfie.app.json` inside the executable.
use super::{
    ids::{self, Activation},
    tools,
    triggers::{self, DeclaredSchedule, DeclaredWebhook, Section, present},
};
use crate::{
    Triggers,
    ledger::{Binding, MAX_DELAY_MS, McpCaller, Request, RetryPolicy, Step, normalize_payload},
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wharfie_app::host::{MAX_BYTES, decode, encode, logical_id};

/// As in Wharfie's workflow contract, this leaves room in a start frame for
/// the identities around an input.
pub(super) const MAX_INPUT: usize = MAX_BYTES - 64 * 1024;

// Fields that other hosts support are listed, so that the error can say so.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Document {
    kind: String,
    schema_version: u32,
    app: Application,
    #[serde(default)]
    environment: crate::Environment,
    #[serde(default, deserialize_with = "present")]
    target: Option<Target>,
    #[serde(default)]
    cli: Cli,
    #[serde(default)]
    activities: BTreeMap<String, Activity>,
    #[serde(default)]
    workflows: BTreeMap<String, Workflow>,
    #[serde(default, deserialize_with = "present")]
    schedules: Section<DeclaredSchedule>,
    #[serde(default, deserialize_with = "present")]
    webhooks: Section<DeclaredWebhook>,
    #[cfg(feature = "mcp")]
    #[serde(default, deserialize_with = "present")]
    mcp: Option<super::mcp::Tools>,
    #[serde(default, deserialize_with = "present")]
    backup: Option<Backup>,
    #[serde(default, deserialize_with = "present")]
    tools: Section<tools::Declared>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    sqlite: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Application {
    id: String,
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Target {
    platform: String,
    architecture: String,
    #[serde(default, deserialize_with = "present")]
    libc: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cli {
    #[serde(default, deserialize_with = "present")]
    entrypoint: Option<Entrypoint>,
    #[serde(default, deserialize_with = "present")]
    durable: Option<Durable>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Durable {
    workflow: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Entrypoint {
    Native { path: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Activity {
    #[serde(default, deserialize_with = "present")]
    entrypoint: Option<Entrypoint>,
    #[serde(default)]
    uncertainty: Policy,
    #[serde(default, deserialize_with = "present")]
    durable: Option<bool>,
    /// Whether a durable run or job may consist of this activity alone.
    #[serde(default, deserialize_with = "present")]
    direct: Option<bool>,
}

// Missing means no opt-in. In particular an explicit null is not read-only.
#[derive(Default, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Policy {
    #[default]
    #[serde(skip)]
    Absent,
    Reader(String),
    Writer {
        #[serde(rename = "writerGroup")]
        group: String,
        /// The author's promise that repeating an attempt is safe, whatever
        /// an interrupted one had already written.
        #[serde(default, deserialize_with = "present")]
        repeatable: Option<bool>,
    },
}

impl Activity {
    fn writer_group(&self) -> Option<String> {
        match &self.uncertainty {
            Policy::Writer { group, .. } => Some(group.clone()),
            _ => None,
        }
    }

    fn repeatable(&self) -> bool {
        match &self.uncertainty {
            Policy::Absent => false,
            Policy::Reader(kind) => kind == "read-only",
            Policy::Writer { repeatable, .. } => *repeatable == Some(true),
        }
    }

    fn direct(&self) -> bool {
        self.direct.unwrap_or(true)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workflow {
    steps: Vec<Declared>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Declared {
    Activity {
        id: String,
        activity: String,
        input: Binding,
        #[serde(default, deserialize_with = "present")]
        timeout_ms: Option<u64>,
        #[serde(default, deserialize_with = "present")]
        retry_interrupted: Option<RetryPolicy>,
    },
    Timer {
        id: String,
        delay_ms: u64,
    },
    Signal {
        id: String,
    },
}

impl Declared {
    fn id(&self) -> &str {
        match self {
            Self::Activity { id, .. } | Self::Timer { id, .. } | Self::Signal { id } => id,
        }
    }
}

fn is_this_platform(target: &Target) -> bool {
    let libc = match (cfg!(target_os = "linux"), cfg!(target_env = "gnu")) {
        (true, true) => Some("glibc"),
        (false, _) => None,
        _ => return false,
    };
    let platform = if libc.is_some() { "linux" } else { "darwin" };
    let architecture = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    (platform, architecture, libc)
        == (
            &target.platform,
            &target.architecture,
            target.libc.as_deref(),
        )
}

pub struct Manifest {
    pub value: Value,
    document: Document,
}

impl Manifest {
    /// Accept a manifest for packaging this program. Its target and its
    /// entrypoints may be left out, because this program is both.
    pub fn parse<'a>(text: &str, registered: impl Iterator<Item = &'a str>) -> Result<Self> {
        let mut value = decode(text.as_bytes()).context(
            "expected JSON of at most 1 MiB, with no repeated key and no number that JavaScript would change",
        )?;
        // Give a literal the form it has after crossing the activity protocol.
        normalize_payload(&mut value)?;
        #[cfg(not(feature = "mcp"))]
        ensure!(
            value.get("mcp").is_none(),
            "enable the mcp feature of wharfie-resident to declare MCP tools"
        );
        let document: Document = serde_json::from_value(value.clone())?;
        if let Some(backup) = &document.backup {
            ensure!(
                value["backup"].is_object() && !backup.sqlite.is_empty(),
                "expected backup with a nonempty sqlite list"
            );
            crate::backup::validate_paths(&backup.sqlite)?;
        }
        document.check(registered.collect())?;
        Ok(Self { value, document })
    }

    pub fn app_id(&self) -> &str {
        &self.document.app.id
    }

    /// Whether this activity expressly allows repeating it: a reader, or a
    /// writer that says so. A writer group alone never does.
    pub(super) fn repeatable(&self, id: &str) -> bool {
        let activity = self.document.activities.get(id);
        activity.is_some_and(Activity::repeatable)
    }

    /// Only a managed write's own receipt says whether it was applied. No
    /// declaration may repeat one instead of settling it.
    pub(super) fn check_managed(&self, managed: &BTreeSet<String>) -> Result<()> {
        for id in managed {
            let activity = self.document.activities.get(id);
            ensure!(
                activity.is_none_or(|a| a.writer_group().is_none() || !a.repeatable()),
                "activity {id}: repeatable is not available with managed writes"
            );
        }
        let workflows = self.document.workflows.iter();
        for (id, step) in workflows.flat_map(|(id, w)| w.steps.iter().map(move |s| (id, s))) {
            let repeats = matches!(step, Declared::Activity {
                activity, retry_interrupted: Some(_), ..
            } if managed.contains(activity));
            ensure!(
                !repeats,
                "workflow {id}: step {}: retryInterrupted is not available with managed writes",
                step.id()
            );
        }
        Ok(())
    }

    pub(super) fn environment(&self) -> &crate::Environment {
        &self.document.environment
    }

    pub(super) fn tools(&self) -> &Section<tools::Declared> {
        &self.document.tools
    }

    pub fn backup_sqlite(&self) -> &[String] {
        self.document.backup.as_ref().map_or(&[], |b| &b.sqlite)
    }

    #[cfg(feature = "mcp")]
    pub(super) fn mcp(&self) -> Option<&super::mcp::Tools> {
        self.document.mcp.as_ref()
    }

    pub(super) fn check_mcp_tools<'a>(&self, names: impl Iterator<Item = &'a str>) -> Result<()> {
        #[cfg(feature = "mcp")]
        let declared: BTreeSet<_> = self
            .mcp()
            .into_iter()
            .flat_map(|mcp| &mcp.tools)
            .filter(|(_, tool)| matches!(tool.target, super::mcp::Target::InProcess))
            .map(|(name, _)| name.as_str())
            .collect();
        #[cfg(not(feature = "mcp"))]
        let declared = BTreeSet::<&str>::new();
        let registered: BTreeSet<_> = names.collect();
        ensure!(
            declared == registered,
            "the manifest declares in-process MCP tools {declared:?}, but the program registers {registered:?}"
        );
        Ok(())
    }

    pub fn triggers(&self, revision_id: &str) -> Result<Triggers> {
        let schedules = &self.document.schedules;
        let app_id = self.app_id();
        Ok(Triggers {
            schedules: triggers::bind_schedules(&self.value, app_id, revision_id, schedules)?,
            webhooks: triggers::bind_webhooks(&self.document.webhooks),
        })
    }

    pub fn durable_workflow(&self) -> Result<&str> {
        let durable = self.document.cli.durable.as_ref();
        let durable = durable.context("this app requires --workflow and --input")?;
        Ok(&durable.workflow)
    }

    pub fn start_workflow(
        &self,
        revision_id: &str,
        name: &str,
        workflow_id: &str,
        input: Value,
    ) -> Result<Request> {
        self.workflow_request(revision_id, name, workflow_id, input, None)
    }

    pub(super) fn workflow_request(
        &self,
        revision_id: &str,
        name: &str,
        workflow_id: &str,
        input: Value,
        mcp_caller: Option<McpCaller>,
    ) -> Result<Request> {
        let workflow = self.document.workflows.get(workflow_id);
        let workflow = workflow.with_context(|| format!("unknown workflow {workflow_id}"))?;
        let definition = &self.value["workflows"][workflow_id];
        let run_id = ids::workflow_run(self.app_id(), name);
        let plan_id = ids::plan(self.app_id(), revision_id, workflow_id, definition);
        let steps = workflow.steps.iter().enumerate();
        let steps = steps.map(|(step_index, step)| {
            let activation = Activation {
                run_id: &run_id,
                plan_id: &plan_id,
                step_id: step.id(),
                step_index,
            };
            let id = step.id().to_owned();
            match step {
                Declared::Activity {
                    activity,
                    input,
                    timeout_ms,
                    retry_interrupted,
                    ..
                } => {
                    let invocation_id = activation.invocation(activity);
                    Step::Activity {
                        id,
                        activity: activity.clone(),
                        writer_group: self.document.activities[activity].writer_group(),
                        attempt_id: ids::attempt(&run_id, &invocation_id),
                        invocation_id,
                        input: input.clone(),
                        timeout_ms: *timeout_ms,
                        retry: *retry_interrupted,
                    }
                }
                Declared::Timer { delay_ms, .. } => Step::Timer {
                    id,
                    timer_id: activation.timer(),
                    delay_ms: *delay_ms,
                },
                Declared::Signal { .. } => Step::Signal {
                    id,
                    signal_wait_id: activation.signal_wait(),
                },
            }
        });
        let steps = steps.collect();
        let workflow = Some((workflow_id.to_owned(), plan_id));
        self.request(revision_id, workflow, run_id, input, steps, mcp_caller)
    }

    pub fn start_activity(
        &self,
        revision_id: &str,
        name: &str,
        activity_id: &str,
        input: Value,
    ) -> Result<Request> {
        let activity = self.document.durable_activity(activity_id)?;
        ensure!(
            activity.direct(),
            "activity {activity_id} runs only as a step of a workflow"
        );
        let run_id = ids::direct_run(self.app_id(), name);
        let step = Step::Activity {
            id: activity_id.to_owned(),
            activity: activity_id.to_owned(),
            writer_group: activity.writer_group(),
            invocation_id: "manual".into(),
            attempt_id: ids::attempt(&run_id, "manual"),
            input: Binding::WorkflowInput {},
            timeout_ms: None,
            retry: None,
        };
        self.request(revision_id, None, run_id, input, vec![step], None)
    }

    fn request(
        &self,
        revision_id: &str,
        workflow: Option<(String, String)>,
        run_id: String,
        input: Value,
        steps: Vec<Step>,
        mcp_caller: Option<McpCaller>,
    ) -> Result<Request> {
        let (workflow_id, plan_id) = workflow.unzip();
        let request = Request {
            version: 4,
            app_id: self.app_id().to_owned(),
            revision_id: revision_id.to_owned(),
            workflow_id,
            plan_id,
            run_id,
            mcp_caller,
            input,
            steps,
        };
        let start = json!({
            "schemaVersion": 1, "kind": "workflowStart",
            "input": request.input, "callerMetadata": request.caller_metadata(),
        });
        ensure!(
            encode(&start).is_some_and(|bytes| bytes.len() <= MAX_INPUT),
            "the input exceeds {MAX_INPUT} bytes"
        );
        Ok(request)
    }
}

impl Document {
    // Gate new requests here, before the operator opens the ledger. Historical
    // requests replay their own saved steps, not this revision's declarations.
    fn durable_activity(&self, id: &str) -> Result<&Activity> {
        let activity = self
            .activities
            .get(id)
            .with_context(|| format!("unknown activity {id}"))?;
        ensure!(
            activity.durable.unwrap_or(true),
            "activity {id} does not allow durable execution"
        );
        Ok(activity)
    }

    fn check(&self, registered: BTreeSet<&str>) -> Result<()> {
        ensure!(
            self.kind == "wharfie.native-app" && self.schema_version == 1,
            "expected kind wharfie.native-app and schemaVersion 1"
        );
        ensure!(logical_id(&self.app.id), "invalid app ID {}", self.app.id);
        ensure!(
            self.target.as_ref().is_none_or(is_this_platform),
            "the target is not the platform that this program was built for"
        );
        let entrypoints = self.activities.values().map(|a| &a.entrypoint);
        let mut paths = entrypoints.chain([&self.cli.entrypoint]).flatten();
        let first = paths.next().map(|Entrypoint::Native { path }| path);
        ensure!(
            paths.all(|Entrypoint::Native { path }| Some(path) == first),
            "every entrypoint must be this program, but the paths differ"
        );
        let opted_in = self
            .activities
            .values()
            .any(|a| !matches!(a.uncertainty, Policy::Absent));
        for (id, activity) in &self.activities {
            let valid = match &activity.uncertainty {
                Policy::Absent => !opted_in,
                Policy::Reader(kind) => kind == "read-only",
                Policy::Writer { group, .. } => logical_id(group),
            };
            ensure!(
                valid,
                "activity {id}: declare read-only or a valid writerGroup on every activity"
            );
            // Without durable execution there is nothing for it to decide.
            ensure!(
                activity.direct.is_none() || activity.durable.unwrap_or(true),
                "activity {id}: direct needs durable execution"
            );
        }
        let declared: BTreeSet<_> = self.activities.keys().map(String::as_str).collect();
        ensure!(
            declared == registered,
            "the manifest declares activities {declared:?}, but the program registers {registered:?}"
        );
        for (id, workflow) in &self.workflows {
            ensure!(logical_id(id), "invalid workflow ID {id}");
            workflow
                .check(self)
                .with_context(|| format!("workflow {id}"))?;
        }
        if let Some(Durable { workflow }) = &self.cli.durable {
            ensure!(
                self.workflows.contains_key(workflow),
                "cli.durable names the unknown workflow {workflow}"
            );
        }
        #[cfg(feature = "mcp")]
        if let Some(mcp) = &self.mcp {
            use super::mcp::Target;
            for (name, tool) in &mcp.tools {
                match &tool.target {
                    Target::Activity(id) => {
                        let activity = self
                            .activities
                            .get(id)
                            .with_context(|| format!("tool {name}: unknown activity {id}"))?;
                        ensure!(
                            activity.writer_group().is_none(),
                            "tool {name}: use a workflow for a writer-group activity"
                        );
                        ensure!(
                            activity.direct(),
                            "tool {name}: activity {id} runs only as a step of a workflow"
                        );
                    }
                    Target::Workflow(id) => ensure!(
                        self.workflows.contains_key(id),
                        "tool {name}: unknown workflow {id}"
                    ),
                    // Bound separately to App::mcp_tool, never to an activity.
                    Target::InProcess => {}
                }
            }
        }
        tools::check(&self.tools)?;
        triggers::check(&self.schedules, &self.webhooks, &|id| {
            self.workflows.contains_key(id)
        })
    }
}

impl Workflow {
    fn check(&self, document: &Document) -> Result<()> {
        ensure!(
            (1..=64).contains(&self.steps.len()),
            "expected 1 to 64 steps"
        );
        let mut earlier = BTreeSet::new();
        for step in &self.steps {
            let id = step.id();
            ensure!(logical_id(id), "invalid step ID {id}");
            match step {
                Declared::Activity {
                    activity,
                    input,
                    timeout_ms,
                    retry_interrupted,
                    ..
                } => {
                    ensure!(
                        timeout_ms.is_none_or(|limit| (1..=MAX_DELAY_MS).contains(&limit)),
                        "step {id}: timeoutMs must be from 1 to {MAX_DELAY_MS}"
                    );
                    let declared = document
                        .durable_activity(activity)
                        .with_context(|| format!("step {id}"))?;
                    if let Some(retry) = retry_interrupted {
                        retry
                            .check()
                            .with_context(|| format!("step {id}: retryInterrupted"))?;
                        ensure!(
                            declared.repeatable(),
                            "step {id}: retryInterrupted needs an activity that is read-only or a repeatable writer"
                        );
                    }
                    if let Binding::StepOutput { step } = input {
                        ensure!(
                            earlier.contains(step.as_str()),
                            "step {id}: {step} is not an earlier step"
                        );
                    }
                }
                Declared::Timer { delay_ms, .. } => ensure!(
                    (1..=MAX_DELAY_MS).contains(delay_ms),
                    "step {id}: delayMs must be from 1 to {MAX_DELAY_MS}"
                ),
                Declared::Signal { .. } => {}
            }
            ensure!(earlier.insert(id), "step {id} is declared twice");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> Value {
        json!({
            "kind": "wharfie.native-app",
            "schemaVersion": 1,
            "app": {"id": "app"},
            "cli": {"durable": {"workflow": "work"}},
            "activities": {"a": {}, "b": {}},
            "workflows": {"work": {"steps": [
                {"id": "one", "kind": "activity", "activity": "a", "timeoutMs": 60000.0,
                 "input": {"kind": "workflow-input"}},
                {"id": "pause", "kind": "timer", "delayMs": 5},
                {"id": "two", "kind": "activity", "activity": "b",
                 "input": {"kind": "step-output", "step": "one"}},
                {"id": "go", "kind": "signal"},
            ]}},
            "schedules": {"daily": {
                "cron": "30 8 * * 1", "timeZone": "Europe/Berlin", "workflow": "work",
                "input": {"a": [1.0]}, "missed": "latest", "overlap": "coalesce",
            }},
            "webhooks": {"on-call": {"workflow": "work", "deliveryIdField": "event_id"}},
        })
    }

    fn refusal(text: &str) -> String {
        let parsed = Manifest::parse(text, ["b", "a"].into_iter());
        let error = parsed.err().unwrap_or_else(|| panic!("accepted {text}"));
        format!("{error:#}")
    }

    #[test]
    fn backup_sqlite_is_revision_bound_and_rejects_ambiguous_paths() -> Result<()> {
        let mut value = valid();
        let parse = |value: &Value| Manifest::parse(&value.to_string(), ["a", "b"].into_iter());
        let plain = parse(&value)?;
        assert!(plain.backup_sqlite().is_empty());
        value["backup"] = json!({"sqlite":["app/library.sqlite", "index.db"]});
        let declared = parse(&value)?;
        assert_eq!(declared.backup_sqlite(), ["app/library.sqlite", "index.db"]);
        assert_ne!(
            ids::revision(&plain.value, "exe"),
            ids::revision(&declared.value, "exe")
        );
        for bad in [
            Value::Null,
            json!({}),
            json!([["app.sqlite"]]),
            json!({"sqlite":null}),
            json!({"sqlite":[]}),
            json!({"sqlite":["app.db"],"files":[]}),
            json!({"sqlite":["app.db","app.db"]}),
            json!({"sqlite":["app.db","APP.db"]}),
            json!({"sqlite":["app.db/nested","APP.db"]}),
            json!({"sqlite":(0..17).map(|i| format!("db{i}")).collect::<Vec<_>>()}),
        ] {
            value["backup"] = bad;
            refusal(&value.to_string());
        }
        for path in [
            "",
            "/absolute",
            ".",
            "..",
            "a/../b",
            "a/./b",
            "a//b",
            "app/",
            "a\\b",
            "a\0b",
            "file:db",
            "rust-demo/app-app.sqlite3",
            "RuSt-DEMO/attempts/foo",
            "wharfie/app-app.sqlite3",
            "Wharfie/library.sqlite",
            "app.db-wal",
            "app.db-SHM",
            "x-journal/other",
            &"x".repeat(241),
            &"a/".repeat(17),
        ] {
            value["backup"] = json!({"sqlite":[path]});
            refusal(&value.to_string());
        }
        Ok(())
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn mcp_binds_only_declared_targets_and_cannot_bypass_writer_groups() -> Result<()> {
        let mut value = valid();
        let parse = |value: &Value| Manifest::parse(&value.to_string(), ["a", "b"].into_iter());
        let plain = parse(&value)?;
        assert!(plain.mcp().is_none());
        let read = json!({"description":"Read", "activity":"a", "inputSchema":{"type":"object"}});
        value["mcp"] = json!({"tools":{"read":read}});
        let with_tool = parse(&value)?;
        assert_ne!(
            ids::revision(&plain.value, "exe"),
            ids::revision(&with_tool.value, "exe")
        );
        for bad in [
            Value::Null,
            json!({}),
            json!({"tools":{}}),
            json!({"tools":{"Bad name":read}}),
            json!({"tools":{"read":read}, "transport":"http"}),
            json!({"tools":{"read":["Read",{"type":"object"},"a"]}}),
        ] {
            value["mcp"] = bad;
            refusal(&value.to_string());
        }
        for (field, bad) in [
            ("description", json!(" leading")),
            ("activity", json!("other")),
            ("activity", Value::Null),
            ("workflow", json!("work")),
            ("workflow", Value::Null),
            ("command", json!("logs")),
            (
                "inputSchema",
                json!({"type":"object","properties":{"pageToken":{"type":"string"}}}),
            ),
            (
                "inputSchema",
                json!({"type":"object","const":[{"__proto__":{}}]}),
            ),
            ("description", json!("Bearer sentinel")),
            ("description", json!("Authorization : Bearer\tsentinel")),
            (
                "description",
                json!("https://example.org?accessToken=sentinel"),
            ),
            (
                "inputSchema",
                json!({"type":"object","default":"https://a:sentinel@example.org"}),
            ),
        ] {
            value["mcp"] = json!({"tools":{"read":read}});
            value["mcp"]["tools"]["read"][field] = bad;
            assert!(!refusal(&value.to_string()).contains("sentinel"));
        }
        // Only the public name follows the protocol, never the ID it selects.
        for name in ["read_item", "Read.Item-v2"] {
            value["mcp"] = json!({"tools":{name:read}});
            parse(&value)?;
            value["mcp"]["tools"][name]["activity"] = json!(name);
            assert!(refusal(&value.to_string()).contains("expected one activity"));
        }
        for id in ["read_item", "Read"] {
            let mut named = value.clone();
            named.as_object_mut().unwrap().remove("mcp");
            named["workflows"][id] = named["workflows"]["work"].clone();
            assert!(refusal(&named.to_string()).contains("invalid workflow ID"));
        }
        value["mcp"] = json!({"tools":{"read":read}});
        value["activities"]["a"]["uncertainty"] = json!({"writerGroup":"catalog"});
        value["activities"]["b"]["uncertainty"] = json!("read-only");
        assert!(refusal(&value.to_string()).contains("writer-group"));
        let tool = &mut value["mcp"]["tools"]["read"];
        tool.as_object_mut().unwrap().remove("activity");
        tool["workflow"] = json!("missing");
        assert!(refusal(&value.to_string()).contains("unknown workflow"));
        value["mcp"]["tools"]["read"]["workflow"] = json!("work");
        parse(&value)?;
        Ok(())
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn an_in_process_target_requires_its_own_registration() -> Result<()> {
        let mut value = valid();
        let mut parse = |target: Value| {
            let mut tool = json!({"description":"Read", "inputSchema":{"type":"object"}});
            tool.as_object_mut()
                .unwrap()
                .extend(target.as_object().unwrap().clone());
            value["mcp"] = json!({"tools":{"read":tool}});
            Manifest::parse(&value.to_string(), ["a", "b"].into_iter())
        };
        for bad in [
            json!({}),
            json!({"inProcess":false}),
            json!({"inProcess":null}),
            json!({"inProcess":"a"}),
            json!({"inProcess":true, "activity":"a"}),
            json!({"inProcess":true, "workflow":"work"}),
            json!({"inProcess":true, "writerGroup":"catalog"}),
            json!({"inProcess":true, "durable":true}),
        ] {
            assert!(parse(bad).is_err());
        }
        let isolated = parse(json!({"activity":"a"}))?;
        assert!(isolated.check_mcp_tools(["read"].into_iter()).is_err());
        let shared = parse(json!({"inProcess":true}))?;
        assert!(shared.check_mcp_tools(std::iter::empty()).is_err());
        assert!(shared.check_mcp_tools(["other"].into_iter()).is_err());
        shared.check_mcp_tools(["read"].into_iter())?;
        assert!(
            shared
                .start_activity("v", "name", "read", json!({}))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn a_manifest_for_packaging_this_program_is_accepted_whole() -> Result<()> {
        let mut manifest = valid();
        Manifest::parse(&manifest.to_string(), ["a", "b"].into_iter())?;
        let program = json!({"kind": "native", "path": "./program"});
        manifest["cli"]["entrypoint"] = program.clone();
        manifest["activities"] = json!({"a": {"entrypoint": program}, "b": {}});
        manifest["target"] = match (cfg!(target_os = "linux"), cfg!(target_arch = "aarch64")) {
            (true, true) => json!({"platform": "linux", "architecture": "arm64", "libc": "glibc"}),
            (true, false) => json!({"platform": "linux", "architecture": "x64", "libc": "glibc"}),
            (false, _) => json!({"platform": "darwin", "architecture": "arm64"}),
        };
        Manifest::parse(&manifest.to_string(), ["a", "b"].into_iter())?;
        // Any platform accepts this, but only a GUI session on macOS runs it.
        manifest["schedules"]["daily"]["runAtLogin"] = json!(true);
        let login = Manifest::parse(&manifest.to_string(), ["a", "b"].into_iter())?;
        assert!(login.triggers("wrv1_")?.schedules[0].run_at_login);
        manifest["schedules"]["daily"]["overlap"] = json!("allow");
        assert!(refusal(&manifest.to_string()).contains("needs overlap coalesce"));
        Ok(())
    }

    #[test]
    fn omission_is_distinct_from_null_in_declarations_but_not_literal_data() -> Result<()> {
        for path in [
            "/target",
            "/schedules",
            "/webhooks",
            "/cli/durable",
            "/cli/entrypoint",
            "/activities/a/entrypoint",
            "/workflows/work/steps/0/timeoutMs",
        ] {
            let mut manifest = valid();
            let (parent, key) = path.rsplit_once('/').unwrap();
            manifest.pointer_mut(parent).unwrap()[key] = Value::Null;
            refusal(&manifest.to_string());
        }
        let mut manifest = valid();
        manifest["workflows"]["work"]["steps"][0]["input"] =
            json!({"kind": "literal", "value": null});
        Manifest::parse(&manifest.to_string(), ["a", "b"].into_iter())?;
        Ok(())
    }

    #[test]
    fn durable_execution_is_optional_per_activity() -> Result<()> {
        let mut value = valid();
        let parse = |value: &Value| Manifest::parse(&value.to_string(), ["a", "b"].into_iter());
        let original = parse(&value)?;
        let direct = original.start_activity("v", "named", "b", Value::Null)?;
        value["activities"]["b"]["durable"] = json!(true);
        let enabled = parse(&value)?;
        assert_eq!(
            enabled.start_activity("v", "named", "b", Value::Null)?,
            direct
        );

        value["activities"]["b"]["durable"] = json!(false);
        let refused = refusal(&value.to_string());
        let reason = "activity b does not allow durable execution";
        assert_eq!(refused, format!("workflow work: step two: {reason}"));

        value["workflows"]["work"]["steps"][2]["activity"] = json!("a");
        let restricted = parse(&value)?;
        restricted.start_workflow("v", "named", "work", Value::Null)?;
        let error = restricted
            .start_activity("v", "private-name", "b", json!("private-input"))
            .unwrap_err();
        assert_eq!(format!("{error:#}"), reason);
        Ok(())
    }

    #[test]
    fn a_step_only_activity_has_no_direct_start_but_stays_in_its_workflow() -> Result<()> {
        let mut value = valid();
        let parse = |value: &Value| Manifest::parse(&value.to_string(), ["a", "b"].into_iter());
        let direct = parse(&value)?.start_activity("v", "named", "b", Value::Null)?;
        value["activities"]["b"] = json!({"direct": true, "durable": true});
        let allowed = parse(&value)?.start_activity("v", "named", "b", Value::Null)?;
        assert_eq!(allowed, direct);

        value["activities"]["b"] = json!({"direct": false});
        let restricted = parse(&value)?;
        let error = restricted.start_activity("v", "private-name", "b", json!("private-input"));
        assert_eq!(
            format!("{:#}", error.unwrap_err()),
            "activity b runs only as a step of a workflow"
        );
        restricted.start_activity("v", "named", "a", Value::Null)?;
        let run = restricted.start_workflow("v", "named", "work", Value::Null)?;
        assert_eq!(run.steps.len(), 4);
        assert_ne!(
            ids::revision(&parse(&valid())?.value, "exe"),
            ids::revision(&restricted.value, "exe")
        );

        // Neither value means anything for an activity that is never durable.
        value["workflows"]["work"]["steps"][2]["activity"] = json!("a");
        for direct in [true, false] {
            value["activities"]["b"] = json!({"durable": false, "direct": direct});
            let refused = refusal(&value.to_string());
            assert_eq!(refused, "activity b: direct needs durable execution");
        }
        Ok(())
    }

    #[cfg(feature = "mcp")]
    #[test]
    fn a_step_only_activity_is_no_immediate_tool() -> Result<()> {
        let mut value = valid();
        value["activities"]["b"] = json!({"direct": false});
        let mut tool = json!({
            "description": "Check", "activity": "b", "inputSchema": {"type": "object"},
        });
        value["mcp"] = json!({"tools": {"check": tool}});
        let refused = refusal(&value.to_string());
        assert!(refused.contains("tool check: activity b runs only as a step"));
        tool.as_object_mut().unwrap().remove("activity");
        tool["workflow"] = json!("work");
        value["mcp"] = json!({"tools": {"check": tool}});
        Manifest::parse(&value.to_string(), ["a", "b"].into_iter())?;
        Ok(())
    }

    #[test]
    fn only_an_expressly_repeatable_activity_can_retry_an_interruption() -> Result<()> {
        let mut value = valid();
        let step = "/workflows/work/steps/0";
        value.pointer_mut(step).unwrap()["retryInterrupted"] =
            json!({"attempts": 2.0, "backoffMs": 60000.0});
        assert!(refusal(&value.to_string()).contains("step one: retryInterrupted needs"));
        for (policy, accepted) in [
            (json!("read-only"), true),
            (json!({"writerGroup": "g", "repeatable": true}), true),
            (json!({"writerGroup": "g", "repeatable": false}), false),
            (json!({"writerGroup": "g"}), false),
            (json!({"writerGroup": "g", "repeatable": null}), false),
            (json!({"writerGroup": "g", "repeatable": "true"}), false),
            (json!({"repeatable": true}), false),
        ] {
            value["activities"] = json!({
                "a": {"uncertainty": policy}, "b": {"uncertainty": "read-only"},
            });
            let parsed = Manifest::parse(&value.to_string(), ["a", "b"].into_iter());
            assert_eq!(parsed.is_ok(), accepted, "{policy}");
        }

        let writer = json!({"writerGroup": "g", "repeatable": true});
        value["activities"]["a"]["uncertainty"] = writer;
        let parsed = Manifest::parse(&value.to_string(), ["a", "b"].into_iter())?;
        assert!(parsed.repeatable("a") && parsed.repeatable("b"));
        assert!(!parsed.repeatable("missing"));
        let none = BTreeSet::new();
        parsed.check_managed(&none)?;
        let error = parsed.check_managed(&BTreeSet::from(["a".into()]));
        assert_eq!(
            error.unwrap_err().to_string(),
            "activity a: repeatable is not available with managed writes"
        );
        // It is part of the plan, so no other revision or policy replays it.
        let plan = |parsed: &Manifest| {
            let run = parsed.start_workflow("v", "named", "work", Value::Null);
            Ok::<_, anyhow::Error>(run?.plan_id)
        };
        let original = plan(&parsed)?;
        value.pointer_mut(step).unwrap()["retryInterrupted"]["attempts"] = json!(3);
        let changed = Manifest::parse(&value.to_string(), ["a", "b"].into_iter())?;
        assert_ne!(plan(&changed)?, original);

        // A reader with managed writes is no exception.
        value["activities"]["a"]["uncertainty"] = json!("read-only");
        let reader = Manifest::parse(&value.to_string(), ["a", "b"].into_iter())?;
        reader.check_managed(&BTreeSet::from(["b".into()]))?;
        let error = reader.check_managed(&BTreeSet::from(["a".into()]));
        assert_eq!(
            error.unwrap_err().to_string(),
            "workflow work: step one: retryInterrupted is not available with managed writes"
        );

        for policy in [
            Value::Null,
            json!(3),
            json!({}),
            json!({"attempts": 2}),
            json!({"backoffMs": 1}),
            json!({"attempts": 1, "backoffMs": 1}),
            json!({"attempts": 33, "backoffMs": 1}),
            json!({"attempts": 2, "backoffMs": 0}),
            json!({"attempts": 2, "backoffMs": MAX_DELAY_MS + 1}),
            json!({"attempts": 2, "backoffMs": 1, "onFailure": true}),
        ] {
            value.pointer_mut(step).unwrap()["retryInterrupted"] = policy;
            refusal(&value.to_string());
        }
        Ok(())
    }

    #[test]
    fn writer_policies_are_complete_and_strict() -> Result<()> {
        let mut manifest = valid();
        manifest["activities"]["a"]["uncertainty"] = json!("read-only");
        let writer = json!({"writerGroup":"orders"});
        manifest["activities"]["b"]["uncertainty"] = writer;
        let parsed = Manifest::parse(&manifest.to_string(), ["a", "b"].into_iter())?;
        let plan = parsed.start_workflow("v", "named", "work", Value::Null)?;
        let steps = serde_json::to_value(plan)?["steps"].clone();
        assert!(steps[0].get("writerGroup").is_none());
        assert_eq!(steps[2]["writerGroup"], "orders");
        for invalid in [
            json!(null),
            json!("readonly"),
            json!({"writerGroup":"UPPER"}),
            json!({"writerGroup":"orders", "extra":true}),
        ] {
            manifest["activities"]["b"]["uncertainty"] = invalid;
            refusal(&manifest.to_string());
        }
        Ok(())
    }

    #[test]
    fn anything_this_resident_would_ignore_is_refused_by_name() {
        let daily = valid()["schedules"]["daily"].clone();
        let hook = valid()["webhooks"]["on-call"].clone();
        for (pointer, value, reason) in [
            ("/schedules", json!({}), "expected 1 to 128 schedules"),
            ("/schedules", Value::Null, "invalid type: null"),
            (
                "/schedules/Daily",
                daily.clone(),
                "invalid schedule ID Daily",
            ),
            (
                "/schedules/daily/cron",
                json!("30 8 * * 7"),
                "schedule daily: cron \"30 8 * * 7\": day of week must",
            ),
            (
                "/schedules/daily/timeZone",
                json!("Europe/berlin"),
                "schedule daily: timeZone \"Europe/berlin\" is not",
            ),
            (
                "/schedules/daily/timeZone",
                Value::Null,
                "invalid type: null",
            ),
            (
                "/schedules/daily/workflow",
                json!("missing"),
                "schedule daily: unknown workflow missing",
            ),
            (
                "/schedules/daily/missed",
                json!("all"),
                "schedule daily: missed must be latest",
            ),
            (
                "/schedules/daily/overlap",
                json!("skip"),
                "expected `allow` or `coalesce`",
            ),
            (
                "/schedules/daily/input",
                json!("x".repeat(256 * 1024)),
                "schedule daily: the input exceeds",
            ),
            (
                "/schedules/daily/runAtLogin",
                json!(false),
                "schedule daily: runAtLogin must be true",
            ),
            (
                "/schedules/daily/runAtLogin",
                json!("true"),
                "expected a boolean",
            ),
            (
                "/schedules/daily/runAtLogin",
                Value::Null,
                "expected a boolean",
            ),
            (
                "/schedules/daily/jitter",
                json!(1),
                "unknown field `jitter`",
            ),
            ("/webhooks", json!({}), "expected 1 to 64 webhooks"),
            ("/webhooks/a_b", hook.clone(), "invalid webhook ID a_b"),
            (
                "/webhooks/on-call/workflow",
                json!("missing"),
                "webhook on-call: unknown workflow missing",
            ),
            (
                "/webhooks/on-call/deliveryIdField",
                json!("event.id"),
                "webhook on-call: deliveryIdField must",
            ),
            (
                "/webhooks/on-call/deliveryIdField",
                json!(""),
                "webhook on-call: deliveryIdField must",
            ),
            (
                "/webhooks/on-call/token",
                json!("secret"),
                "unknown field `token`",
            ),
            (
                "/activities/a/uncertainty",
                json!("read-only"),
                "activity b: declare read-only or a valid writerGroup",
            ),
            ("/activities/a/durable", Value::Null, "expected a boolean"),
            (
                "/activities/a/durable",
                json!("false"),
                "expected a boolean",
            ),
            ("/activities/a/durable", json!(0), "expected a boolean"),
            ("/activities/a/direct", Value::Null, "expected a boolean"),
            ("/activities/a/direct", json!("false"), "expected a boolean"),
            (
                "/workflows/work/steps/0/timeoutMs",
                json!(0),
                "workflow work: step one: timeoutMs must",
            ),
            (
                "/workflows/work/steps/0/timeoutMs",
                json!(MAX_DELAY_MS + 1),
                "step one: timeoutMs must",
            ),
            (
                "/workflows/work/steps/0/timeoutMs",
                json!(1.5),
                "expected u64",
            ),
            (
                "/workflows/work/steps/0/timeoutMs",
                Value::Null,
                "expected u64",
            ),
            ("/kind", json!("other"), "expected kind"),
            ("/schemaVersion", json!(2), "expected kind"),
            ("/surprise", json!(1), "unknown field `surprise`"),
            ("/app/id", json!("App"), "invalid app ID App"),
            (
                "/target",
                json!({"platform": "win32", "architecture": "x64"}),
                "not the platform",
            ),
            (
                "/activities/a/entrypoint",
                json!({"kind": "node", "path": "./a.js", "export": "a"}),
                "expected `native`",
            ),
            ("/activities/c", json!({}), "but the program registers"),
            (
                "/cli/durable/workflow",
                json!("missing"),
                "unknown workflow missing",
            ),
            ("/workflows/work/steps", json!([]), "1 to 64 steps"),
            (
                "/workflows/work/steps/0/activity",
                json!("c"),
                "step one: unknown activity c",
            ),
            (
                "/workflows/work/steps/0/input",
                json!({"kind": "step-output", "step": "two"}),
                "two is not an earlier step",
            ),
            (
                "/workflows/work/steps/0/input",
                json!({"kind": "workflow-input", "step": "one"}),
                "unknown field `step`",
            ),
            ("/workflows/work/steps/1/delayMs", json!(0), "delayMs must"),
            (
                "/workflows/work/steps/1/delayMs",
                json!(MAX_DELAY_MS + 1),
                "delayMs must",
            ),
            (
                "/workflows/work/steps/3/id",
                json!("one"),
                "step one is declared twice",
            ),
            (
                "/workflows/work/steps/3/id",
                json!("Go"),
                "invalid step ID Go",
            ),
        ] {
            let mut manifest = valid();
            let (parent, key) = pointer.rsplit_once('/').unwrap();
            match manifest.pointer_mut(parent).unwrap() {
                Value::Object(fields) => _ = fields.insert(key.into(), value),
                Value::Array(items) => items[key.parse::<usize>().unwrap()] = value,
                other => panic!("{pointer} is inside {other}"),
            }
            let refused = refusal(&manifest.to_string());
            assert!(refused.contains(reason), "{pointer}: {refused}");
        }

        // Nothing may be left out either.
        for field in ["cron", "workflow", "input", "missed", "overlap"] {
            let mut manifest = valid();
            let daily = manifest["schedules"]["daily"].as_object_mut();
            daily.expect("a schedule").remove(field);
            let refused = refusal(&manifest.to_string());
            assert!(refused.contains(&format!("missing field `{field}`")));
        }

        // Two programs cannot both be this one.
        let mut manifest = valid();
        for (id, path) in [("a", "./one"), ("b", "./two")] {
            manifest["activities"][id] = json!({"entrypoint": {"kind": "native", "path": path}});
        }
        assert!(refusal(&manifest.to_string()).contains("the paths differ"));
        let twice = valid().to_string().replacen('{', r#"{"kind":"other","#, 1);
        for text in ["", "[]", &twice] {
            refusal(text);
        }
    }

    #[test]
    fn an_input_leaves_room_for_the_identities_in_a_start_frame() -> Result<()> {
        let text = valid().to_string();
        let manifest = Manifest::parse(&text, ["a", "b"].into_iter())?;
        let start = |length: usize| {
            manifest.start_workflow("wrv1_", &"n".repeat(512), "work", json!("x".repeat(length)))
        };
        let around = json!({
            "schemaVersion": 1, "kind": "workflowStart", "input": "", "callerMetadata": {},
        });
        let largest = MAX_INPUT - around.to_string().len();
        assert!(start(largest).is_ok());
        assert!(start(largest + 1).is_err());
        #[cfg(feature = "mcp")]
        {
            let mcp = |length: usize, client| {
                manifest.workflow_request(
                    "wrv1_",
                    "n",
                    "work",
                    json!("x".repeat(length)),
                    Some(McpCaller::new("tool", client)?),
                )
            };
            assert!(mcp(largest, json!({})).is_err());
            assert!(mcp(largest - 100, json!({})).is_ok());
            assert!(mcp(largest - 100, json!({"com.example/key":"x".repeat(100)})).is_err());
        }
        Ok(())
    }
}
