//! Declare an application for the draft portable contract.
//!
//! Wharfie is moving to two independent engines that run the same application.
//! Each starts the application as an ordinary program, a *handler*, described
//! by a language-neutral descriptor. `conformance/v1/` in the Wharfie
//! repository specifies both. It is a draft, and no release can package or run
//! such an application yet.
//!
//! The handler is an [`App`](crate::App) that selects
//! [`App::portable`](crate::App::portable). Declare its workflows in a separate
//! program, so that compiling them never starts application code:
//!
//! ```
//! use std::collections::BTreeMap;
//!
//! use wharfie_app::portable::{Application, Input, Step, Workflow};
//!
//! let check = Workflow {
//!     steps: vec![
//!         Step::activity("capture", "capture", Input::WorkflowInput),
//!         Step::timer("wait", 2_000),
//!         Step::activity("verify", "verify", Input::output_of("capture")),
//!     ],
//! };
//! let app = Application {
//!     app_id: "steady-file".into(),
//!     activities: vec!["capture".into(), "verify".into()],
//!     workflows: BTreeMap::from([("check".into(), check)]),
//! };
//! print!("{}", app.descriptor()?);
//! # Ok::<(), serde_json::Error>(())
//! ```
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize, de::Error as _};
use serde_json::{Error, Map, Value, json};

pub use crate::json::canonical;
use crate::json::{self, within_depth};
use crate::protocol::{MAX_PORTABLE_DEPTH, logical_id};

/// The most activities, workflows, or steps in one workflow.
const MAX_ITEMS: usize = 64;
const INEXACT: &str = "the contract is not exact JSON of at most 1 MiB";

/// The part of a contract that an author chooses. Every ID is 1–63 lowercase
/// letters and digits in words separated by single hyphens, starting with a
/// letter.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Application {
    /// Identifies the application.
    pub app_id: String,
    /// The activities that the handler registers, in ascending order.
    pub activities: Vec<String>,
    /// The workflows by ID.
    pub workflows: BTreeMap<String, Workflow>,
}

/// Steps that run one after another. The last one's output is the result.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Workflow {
    /// At least one step. Each ID is unique here.
    pub steps: Vec<Step>,
}

/// One step of a workflow.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Step {
    /// Run an activity.
    Activity {
        /// Names this step.
        id: String,
        /// The activity to run.
        activity: String,
        /// What it receives.
        input: Input,
        /// Milliseconds from the start of the step to its deadline. The M1
        /// profile doesn't have this.
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    /// Wait for at least this long.
    Timer {
        /// Names this step.
        id: String,
        /// Milliseconds to wait.
        delay_ms: u64,
    },
    /// Wait for a signal. The M1 profile doesn't have this.
    Signal {
        /// Names this step and its signal.
        id: String,
    },
}

impl Step {
    /// Run an activity without a deadline.
    pub fn activity(id: &str, activity: &str, input: Input) -> Self {
        Self::Activity {
            id: id.into(),
            activity: activity.into(),
            input,
            timeout_ms: None,
        }
    }

    /// Wait for at least `delay_ms` milliseconds.
    pub fn timer(id: &str, delay_ms: u64) -> Self {
        Self::Timer {
            id: id.into(),
            delay_ms,
        }
    }
}

/// What an activity receives.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Input {
    /// The workflow's whole input, as the mapper returned it.
    WorkflowInput,
    /// The whole output of an earlier step.
    StepOutput {
        /// The ID of that step.
        step: String,
    },
    /// This value.
    Literal {
        /// At most 64 levels of nesting.
        value: Value,
    },
}

impl Input {
    /// The whole output of an earlier step.
    pub fn output_of(step: &str) -> Self {
        Self::StepOutput { step: step.into() }
    }
}

fn ensure(valid: bool, rule: &str) -> Result<(), Error> {
    valid.then_some(()).ok_or_else(|| Error::custom(rule))
}

impl Workflow {
    fn check(&self, activities: &[String]) -> Result<(), Error> {
        let count = self.steps.len();
        ensure((1..=MAX_ITEMS).contains(&count), "expected 1 to 64 steps")?;
        let mut earlier = Vec::new();
        for step in &self.steps {
            let (Step::Activity { id, .. } | Step::Timer { id, .. } | Step::Signal { id }) = step;
            ensure(logical_id(id), "a step ID is invalid")?;
            ensure(!earlier.contains(&id), "a step ID is repeated")?;
            match step {
                Step::Signal { .. } => {}
                Step::Timer { delay_ms, .. } => ensure(*delay_ms > 0, "a timer needs a delay")?,
                Step::Activity {
                    activity,
                    input,
                    timeout_ms,
                    ..
                } => {
                    ensure(activities.contains(activity), "an activity is undeclared")?;
                    ensure(*timeout_ms != Some(0), "a timeout must be positive")?;
                    match input {
                        Input::WorkflowInput => {}
                        Input::StepOutput { step } => {
                            ensure(earlier.contains(&step), "an input needs an earlier step")?;
                        }
                        Input::Literal { value } => {
                            let shallow = within_depth(value, MAX_PORTABLE_DEPTH);
                            ensure(shallow, "a literal exceeds 64 levels")?;
                        }
                    }
                }
            }
            earlier.push(id);
        }
        Ok(())
    }
}

/// The contract fields that the `m1.timer.v1` profile fixes, including the one
/// setting that its fixtures use.
pub fn m1_timer() -> Map<String, Value> {
    let Value::Object(fields) = json!({
        "profile": "m1.timer.v1",
        "capabilities": ["linear", "timer", "unsafe-activity"],
        "operatorVersion": 1,
        "processVersion": 1,
        "protocolVersion": 1,
        "roles": {"cli": "handler", "mapper": "handler", "activity": "handler"},
        "interpreterPrefix": [],
        "settings": ["WHARFIE_SETTING_WITNESS"],
    }) else {
        unreachable!("it is an object");
    };
    fields
}

impl Application {
    /// Check the declaration, and add the fields that a profile fixes. This
    /// accepts every kind of step. Only [`Self::descriptor`] refuses those that
    /// `m1.timer.v1` lacks.
    pub fn contract(&self, fixed: &Map<String, Value>) -> Result<Value, Error> {
        let (activities, workflows) = (&self.activities, &self.workflows);
        ensure(logical_id(&self.app_id), "the application ID is invalid")?;
        ensure(
            (1..=MAX_ITEMS).contains(&activities.len())
                && activities.iter().all(|id| logical_id(id))
                && activities.is_sorted_by(|a, b| a < b),
            "expected 1 to 64 different activity IDs in ascending order",
        )?;
        ensure(
            (1..=MAX_ITEMS).contains(&workflows.len()) && workflows.keys().all(|id| logical_id(id)),
            "expected 1 to 64 workflows with valid IDs",
        )?;
        for (id, workflow) in workflows {
            workflow
                .check(activities)
                .map_err(|error| Error::custom(format!("workflow {id}: {error}")))?;
        }
        let Some(Value::Object(mut contract)) = json::to_value(self) else {
            return Err(Error::custom(INEXACT));
        };
        contract.extend(fixed.clone());
        Ok(contract.into())
    }

    /// Read a whole contract that was written as JSON. Its other fields must
    /// be exactly `fixed`. Nothing is ignored, converted or filled in. This
    /// accepts the same steps as [`Self::contract`].
    pub fn from_contract(contract: &[u8], fixed: &Map<String, Value>) -> Result<Self, Error> {
        let written = json::decode_exact(contract).ok_or_else(|| Error::custom(INEXACT))?;
        let app = Self::deserialize(&written)?;
        // Serde skips an unknown field, and takes an array for a struct or null
        // for an absent option. Writing the contract again shows all three.
        let kept = app.contract(fixed)? == written;
        ensure(kept, "a field or value is not in this profile")?;
        Ok(app)
    }

    /// Compile the descriptor for the `m1.timer.v1` profile. It has no engine,
    /// source locks or files yet: a builder adds those, and nothing else.
    ///
    /// Its `to_string()` is at most 1 MiB. Write exactly that text, because
    /// even a final newline can exceed the limit.
    pub fn descriptor(&self) -> Result<Value, Error> {
        let contract = self.contract(&m1_timer())?;
        let mut steps = self.workflows.values().flat_map(|workflow| &workflow.steps);
        let supported = steps.all(|step| match step {
            Step::Activity { timeout_ms, .. } => timeout_ms.is_none(),
            Step::Timer { .. } => true,
            Step::Signal { .. } => false,
        });
        ensure(supported, "m1.timer.v1 has no signals or activity timeouts")?;
        let descriptor = json!({
            "kind": "wharfie.portable.descriptor",
            "descriptorVersion": 1,
            "revisionScheme": "wharfie:portable-revision:v1",
            "contract": contract,
        });
        let fits = descriptor.to_string().len() <= json::MAX_BYTES;
        ensure(fits, "the descriptor exceeds 1 MiB")?;
        Ok(descriptor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn contract(workflow: Value) -> Value {
        let mut contract = m1_timer();
        contract.insert("appId".into(), "app".into());
        contract.insert("activities".into(), json!(["go"]));
        contract.insert("workflows".into(), json!({"main": workflow}));
        contract.into()
    }

    fn read(workflow: Value) -> Result<Application, Error> {
        Application::from_contract(contract(workflow).to_string().as_bytes(), &m1_timer())
    }

    #[test]
    fn a_contract_keeps_everything_that_was_written() {
        let step = json!({
            "id": "a",
            "kind": "activity",
            "activity": "go",
            "input": {"kind": "literal", "value": {"n": [1.5, null]}}
        });
        let app = read(json!({"steps": [step]})).unwrap();
        let descriptor = app.descriptor().unwrap();
        let steps = &descriptor["contract"]["workflows"]["main"]["steps"];
        assert_eq!(steps, &json!([step]));

        let with = |field: &str, value: Value| {
            let mut step = step.clone();
            step[field] = value;
            json!({"steps": [step]})
        };
        for workflow in [
            with("retry", json!({})),
            with("timeoutMs", Value::Null),
            with("input", json!({"kind": "workflow-input", "step": "b"})),
            json!([[step]]),
        ] {
            // Serde alone accepts this, and loses how it was written.
            let parsed = Application::deserialize(contract(workflow.clone()));
            assert!(parsed.is_ok(), "{workflow}");
            assert!(read(workflow.clone()).is_err(), "{workflow}");
        }
        assert!(Application::from_contract(b"{}", &m1_timer()).is_err());
    }

    #[test]
    fn m1_refuses_steps_that_it_lacks() {
        for step in [
            json!({"id": "a", "kind": "signal"}),
            json!({
                "id": "a",
                "kind": "activity",
                "activity": "go",
                "input": {"kind": "workflow-input"},
                "timeoutMs": 1
            }),
        ] {
            let app = read(json!({"steps": [step]})).unwrap();
            assert!(app.descriptor().is_err(), "{step}");
        }
    }

    #[test]
    fn a_descriptor_has_at_most_one_mebibyte() {
        let compile = |length: usize| {
            let input = json!({"kind": "literal", "value": "x".repeat(length)});
            let step = json!({"id": "a", "kind": "activity", "activity": "go", "input": input});
            // The contract alone still fits.
            read(json!({"steps": [step]})).unwrap().descriptor()
        };
        let room = json::MAX_BYTES - compile(0).unwrap().to_string().len();
        let largest = compile(room).unwrap().to_string();
        assert_eq!(largest.len(), json::MAX_BYTES);
        assert!(compile(room + 1).is_err());
    }
}
