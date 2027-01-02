//! Portable storage adds admission, claim and immutable physical evidence.
//! The resident Run still owns bindings, start frames, outcome transitions,
//! timer semantics, interruption and successor selection. One portable event
//! per mutation; its prefix seal also covers the private payload.
use super::*;
use crate::portable::evidence;

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
pub(super) enum Change {
    Admit {
        store: Value,
        session: String,
        nonce: String,
    },
    Claim {
        nonce: String,
    },
    Start {
        start: Value,
    },
    Settle {
        exit: Value,
    },
    Fire,
    Abandon,
}

pub(super) struct History {
    pub run: Run,
    pub data: Value,
    pub terminal: Value,
    pub claimed: bool,
    pub(super) chain: String,
}

fn step_id(step: &Step) -> &str {
    match step {
        Step::Activity { id, .. } | Step::Timer { id, .. } | Step::Signal { id, .. } => id,
    }
}

fn valid_nonce(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn last<'a>(data: &'a mut Value, table: &str) -> Result<&'a mut Value> {
    data[table]
        .as_array_mut()
        .and_then(|items| items.last_mut())
        .context("missing row")
}

fn push(data: &mut Value, table: &str, row: Value) -> Result<()> {
    data[table]
        .as_array_mut()
        .context("missing table")?
        .push(row);
    Ok(())
}

// The wall clock can step back after a fire. No later activity of the run
// may start at a time before it, but a claim may.
pub(super) fn may_start(data: &Value, now: u64) -> bool {
    data["timer"]["firedAtUnixMs"]
        .as_u64()
        .is_none_or(|fired| fired <= now)
}

impl History {
    pub(super) fn new(name: &str, request: Request, descriptor: &Descriptor) -> Result<Self> {
        // Portable delays allow the full safe-integer range. The sum
        // depends on the event that activates the timer.
        let run = Run::validated(name, request, &descriptor.id.app_id, codec::MAX)?;
        let request = &run.request;
        let workflow = request.workflow_id.as_deref().context("missing workflow")?;
        ensure!(
            descriptor.request(run.name(), workflow, request.input.clone())? == *request,
            "bad plan"
        );
        let data = json!({
            "scope":{"appId":request.app_id,"revisionId":request.revision_id,"runId":request.run_id},
            "definition":descriptor.definition(workflow)?,"planId":request.plan_id,
            "receipt":null,"head":0,"cursor":null,"invocations":[],"attempts":[],"timer":null,"outputs":[]
        });
        Ok(Self {
            run,
            data,
            terminal: Value::Null,
            claimed: false,
            chain: String::new(),
        })
    }

    pub fn status(&self) -> &'static str {
        if self.claimed {
            "CLAIMED"
        } else {
            self.run.status()
        }
    }

    fn project(&mut self) -> Result<Option<Value>> {
        let run = &self.run;
        let index = run.cursor.min(run.request.steps.len() - 1);
        let step = &run.request.steps[index];
        let step_id = step_id(step);
        let continuation = ids::Activation {
            plan_id: run.request.plan_id.as_deref().context("missing plan")?,
            run_id: &run.request.run_id,
            step_index: index,
            step_id,
        }
        .continuation();
        let invocation = if matches!(step, Step::Activity { .. }) {
            last(&mut self.data, "invocations")?["status"].clone()
        } else {
            Value::Null
        };
        let run_status = match run.phase {
            Phase::Completed => "COMPLETED",
            Phase::Failed { .. } => "FAILED",
            Phase::Uncertain => "BLOCKED",
            _ => "RUNNING",
        };
        let disposition = match run.phase {
            Phase::Ready if self.claimed => "ACTIVITY_RUNNING",
            Phase::Ready => "ACTIVITY_RUNNABLE",
            Phase::Started => "ACTIVITY_RUNNING",
            Phase::Waiting { .. } => "TIMER_WAITING",
            Phase::Uncertain => "ACTIVITY_UNCERTAIN",
            Phase::Completed => "COMPLETED",
            // Neither a timer nor a completed activity fails by itself, so
            // here it is the next step that could not start.
            Phase::Failed { .. } if matches!(step, Step::Timer { .. }) => "TIMER_SUCCESSOR_FAILED",
            Phase::Failed { .. } if invocation == "COMPLETED" => "ACTIVITY_SUCCESSOR_FAILED",
            Phase::Failed { .. } if self.terminal["type"] == "protocol-failed" => "PROTOCOL_FAILED",
            Phase::Failed { .. } => "FAILED",
            _ => bail!("invalid portable disposition"),
        };
        self.data["head"] = json!(run.seq);
        self.data["cursor"] = json!({"continuationId":continuation,"disposition":disposition,"current":{
            "status":self.status(),"runStatus":run_status,"invocationStatus":invocation,
            "stepId":step_id,"stepIndex":index
        }});
        let (kind, target) = match step {
            _ if run.stopped() => return Ok(None),
            Step::Timer { timer_id, .. } => ("TIMER", timer_id.clone()),
            Step::Activity { invocation_id, .. }
                if !self.claimed && matches!(run.phase, Phase::Ready) =>
            {
                ("ACTIVITY", invocation_id.clone())
            }
            Step::Activity { .. } => ("RECOVERY", run.attempt_id().context("missing attempt")?),
            _ => bail!("invalid activation"),
        };
        Ok(Some(
            json!({"runId":run.request.run_id,"revisionId":run.request.revision_id,
            "head":run.seq,"continuationId":continuation,"kind":kind,"targetId":target,"dueAtUnixMs":run.due_ms()}),
        ))
    }

    /// Activate the current step, returning its timer if it is one. `None`
    /// means that it can never start, because its request is too large or
    /// its due time is not a safe integer. Nothing has changed then. Any
    /// other failure is an error and aborts the transaction.
    fn activate(&mut self, now: u64) -> Result<Option<Value>> {
        let run = &mut self.run;
        match run.step() {
            Some(Step::Activity {
                id,
                activity,
                invocation_id,
                input,
                ..
            }) => {
                let input = run.resolve(input)?;
                let selected = json!({"input":input,"caller":{"metadata":{}}});
                if codec::canonical(&selected).len() > 983040 {
                    return Ok(None);
                }
                push(
                    &mut self.data,
                    "invocations",
                    json!({
                        "invocationId":invocation_id,"activityId":activity,"stepId":id,
                        "input":input,"status":"RUNNABLE","generation":0
                    }),
                )?;
            }
            Some(Step::Timer {
                timer_id, delay_ms, ..
            }) => {
                if *delay_ms > codec::MAX - now {
                    return Ok(None);
                }
                let due = now + *delay_ms;
                let timer = json!({"timerId":timer_id,"scheduledAtUnixMs":now,"dueAtUnixMs":due,"firedAtUnixMs":null});
                run.apply(Event::Waiting { due_ms: due }, now)?;
                self.data["timer"] = timer.clone();
                return Ok(Some(timer));
            }
            None => self.terminal = json!({"type":"completed","result":run.output()?}),
            _ => bail!("unsupported step"),
        }
        Ok(Some(Value::Null))
    }

    /// Activate the step after the one at `index`, which has just succeeded.
    /// If it can never start, fail the run in this same event instead.
    fn activate_successor(&mut self, index: usize, generation: u32, now: u64) -> Result<Value> {
        if let Some(timer) = self.activate(now)? {
            return Ok(timer);
        }
        let run = &mut self.run;
        let code = match run.request.steps[index] {
            Step::Activity { .. } => "workflow-activity-successor-failed",
            Step::Timer { .. } => "workflow-timer-successor-failed",
            Step::Signal { .. } => bail!("unsupported step"),
        };
        let successor = step_id(run.step().context("missing successor")?);
        let error = json!({"name":"WorkflowError","code":code,
            "message":"Cannot materialize successor.","details":{"stepId":successor}});
        // Run::finish_step advanced past the verified output and reset
        // the generation. Keep that output at its settled activation.
        run.cursor = index;
        run.generation = generation;
        self.terminal = json!({"type":"failed","error":error});
        run.phase = Phase::Failed { error };
        Ok(Value::Null)
    }

    pub fn start(&self) -> Result<Value> {
        ensure!(self.claimed, "missing claim");
        let mut run = self.run.clone();
        run.phase = Phase::Started;
        run.start_frame()
    }

    fn apply(
        &mut self,
        db: &Connection,
        change: &Change,
        bytes: &[u8],
        epoch: i64,
        now: u64,
    ) -> Result<(Value, Option<Value>)> {
        let run = &mut self.run;
        ensure!(
            now <= codec::MAX && (1..=codec::MAX as i64).contains(&epoch) && epoch >= run.epoch,
            "invalid event authority"
        );
        ensure!(
            bytes.is_empty() == !matches!(change, Change::Settle { .. }),
            "misplaced evidence"
        );
        let step = run.step().context("past terminal")?;
        let step_index = run.cursor;
        let id = step_id(step).to_owned();
        let invocation = match step {
            Step::Activity { invocation_id, .. } => Some(invocation_id.clone()),
            _ => None,
        };
        let sequence = run.seq + 1;
        let generation = run.generation;
        let attempt = run.attempt_id();
        let coordinates = || json!({"invocationId":invocation,"attemptId":attempt});
        let owner = run.epoch;
        run.epoch = epoch;
        let (kind, body) = match change {
            Change::Admit {
                store,
                session,
                nonce,
            } => {
                let id = Identity {
                    app_id: run.request.app_id.clone(),
                    revision_id: run.request.revision_id.clone(),
                };
                ensure!(
                    sequence == 1
                        && *store == root::identity(&id)
                        && valid_nonce(session)
                        && valid_nonce(nonce)
                        && nonce != session,
                    "invalid admission receipt"
                );
                let mut receipt = json!({"name":run.name,"workflowId":run.request.workflow_id,
                    "input":run.request.input,"caller":{"metadata":{}}});
                self.data["receipt"] = receipt.clone();
                self.data["receipt"]["admissionEpoch"] = json!(epoch);
                self.data["receipt"]["admissionSessionDigest"] =
                    json!(codec::sha(session.as_bytes()));
                receipt["planId"] = json!(run.request.plan_id);
                self.activate(now)?.context("impossible first step")?;
                ("ADMITTED", receipt)
            }
            Change::Claim { nonce } => {
                ensure!(
                    sequence > 1 && !self.claimed && matches!(run.phase, Phase::Ready),
                    "invalid claim"
                );
                let mut candidate = run.clone();
                candidate.apply(
                    Event::Started {
                        nonce: nonce.clone(),
                    },
                    now,
                )?;
                run.attempt_fence = candidate.attempt_fence;
                let fence = run.attempt_fence.as_deref().context("no fence")?;
                let mut body = coordinates();
                body["generation"] = json!(generation);
                body["fenceDigest"] = json!(codec::sha(fence.as_bytes()));
                let mut row = body.clone();
                row["epoch"] = json!(epoch);
                row["status"] = json!("CLAIMED");
                row["startDigest"] = Value::Null;
                row["settlement"] = Value::Null;
                push(&mut self.data, "attempts", row)?;
                let current = last(&mut self.data, "invocations")?;
                current["generation"] = json!(generation);
                current["status"] = json!("RUNNING");
                self.claimed = true;
                ("CLAIMED", body)
            }
            Change::Start { start } => {
                ensure!(self.claimed && epoch == owner, "invalid start");
                ensure!(may_start(&self.data, now), "start before the fire");
                let nonce = run
                    .attempt_fence
                    .as_deref()
                    .and_then(|s| s.rsplit(':').next())
                    .context("missing claim")?
                    .into();
                run.apply(Event::Started { nonce }, now)?;
                ensure!(
                    &run.start_frame()? == start,
                    "start differs from activation"
                );
                let row = last(&mut self.data, "attempts")?;
                row["status"] = json!("STARTED");
                row["startDigest"] = json!(evidence::start_digest(start)?);
                let mut body = coordinates();
                body["generation"] = json!(generation);
                body["fenceDigest"] = row["fenceDigest"].clone();
                self.claimed = false;
                ("STARTED", body)
            }
            Change::Abandon => {
                let started = matches!(run.phase, Phase::Started);
                ensure!(started || self.claimed, "no lost attempt");
                last(&mut self.data, "attempts")?["status"] = json!("ABANDONED");
                let current = last(&mut self.data, "invocations")?;
                if started {
                    run.apply(run.interrupted(db), now)?;
                    current["status"] = json!("UNCERTAIN");
                } else {
                    run.generation = generation.checked_add(1).context("generation overflow")?;
                    run.attempt_fence = None;
                    current["status"] = json!("RUNNABLE");
                    self.claimed = false;
                }
                let mut body = coordinates();
                body["started"] = json!(started);
                ("ABANDONED", body)
            }
            Change::Settle { exit } => {
                ensure!(
                    epoch == owner && matches!(run.phase, Phase::Started),
                    "stale outcome"
                );
                let proof = evidence::verify(&run.start_frame()?, bytes, exit)?
                    .context("foreign evidence")?;
                run.apply(proof.event, now)?;
                let failed = matches!(run.phase, Phase::Failed { .. });
                let status = if failed { "FAILED" } else { "COMPLETED" };
                let row = last(&mut self.data, "attempts")?;
                row["status"] = json!(status);
                row["settlement"] = proof.settlement;
                last(&mut self.data, "invocations")?["status"] = json!(status);
                let mut body = coordinates();
                if failed {
                    self.terminal =
                        json!({"type":proof.terminal["type"],"error":proof.terminal["error"]});
                    body["type"] = proof.terminal["type"].clone();
                    body["error"] = proof.terminal["error"].clone();
                } else {
                    let value = run.outputs.get(&id).context("missing output")?;
                    body["value"] = value.clone();
                    push(
                        &mut self.data,
                        "outputs",
                        json!({"stepId":id,"stepIndex":step_index,"value":value}),
                    )?;
                    body["timer"] = self.activate_successor(step_index, generation, now)?;
                }
                (status, body)
            }
            Change::Fire => {
                let timer = &mut self.data["timer"];
                ensure!(timer["firedAtUnixMs"].is_null(), "already fired");
                run.apply(Event::Fired, now)?;
                timer["firedAtUnixMs"] = json!(now);
                let value = run.outputs.get(&id).context("missing timer value")?;
                let body = json!({"timerId":timer["timerId"],"value":value});
                push(
                    &mut self.data,
                    "outputs",
                    json!({"stepId":id,"stepIndex":step_index,"value":value}),
                )?;
                self.activate_successor(step_index, generation, now)?;
                ("TIMER_FIRED", body)
            }
        };
        // Run::apply may have activated a wait as part of this same event.
        self.run.seq = sequence;
        self.run.last_observed_ms = Some(now);
        let event = json!({"sequence":sequence,"transaction":sequence,"type":kind,"observedAtUnixMs":now,
            "stepId":id,"stepIndex":step_index,"epoch":epoch,"body":body});
        let work = self.project()?;
        self.chain = codec::sha(&serde_json::to_vec(&(
            &self.chain,
            &event,
            change,
            codec::sha(bytes),
        ))?);
        Ok((event, work))
    }

    pub fn publish(
        &mut self,
        tx: &rusqlite::Transaction<'_>,
        change: Change,
        bytes: &[u8],
        epoch: i64,
        now: u64,
    ) -> Result<()> {
        let (event, work) = self.apply(tx, &change, bytes, epoch, now)?;
        let run = &self.run;
        tx.execute(
            "INSERT INTO events(name,seq,epoch,step,observed_ms,event,private,transcript,chain)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                run.name,
                run.seq,
                epoch,
                event["stepIndex"].as_u64(),
                now,
                event.to_string(),
                serde_json::to_string(&change)?,
                bytes,
                self.chain
            ],
        )?;
        let changed = if run.seq == 1 {
            tx.execute(
                "INSERT INTO projections VALUES(?1,?2,?3)",
                params![run.name, self.data.to_string(), self.chain],
            )?
        } else {
            tx.execute("UPDATE projections SET data=?2,chain=?3 WHERE name=?1 AND json_extract(data,'$.head')=?4",
                params![run.name,self.data.to_string(),self.chain,run.seq-1])?
        };
        ensure!(changed == 1, "lost projection");
        publish_pending(tx, run, now, self.status())?;
        if let Some(work) = work {
            ensure!(
                tx.execute(
                    "UPDATE pending SET work=?2 WHERE name=?1",
                    params![run.name, work.to_string()]
                )? == 1,
                "lost locator"
            );
        }
        Ok(())
    }

    pub fn load(db: &Connection, descriptor: &Descriptor, name: &str) -> Result<Option<Self>> {
        let raw: Option<String> = db
            .query_row("SELECT request FROM runs WHERE name=?1", [name], |r| {
                r.get(0)
            })
            .optional()?;
        let Some(raw) = raw else { return Ok(None) };
        let request: Request = serde_json::from_str(&raw)?;
        ensure!(serde_json::to_string(&request)? == raw, "changed request");
        let mut h = Self::new(name, request, descriptor)?;
        let mut statement = db.prepare(
            "SELECT seq,epoch,step,observed_ms,event,private,transcript,chain
            FROM events WHERE name=?1 ORDER BY rowid",
        )?;
        let mut rows = statement.query([name])?;
        let mut work = None;
        while let Some(row) = rows.next()? {
            let change = row.get::<_, String>(5)?;
            let action: Change = serde_json::from_str(&change)?;
            ensure!(
                h.run.seq + 1 == row.get::<_, usize>(0)?
                    && h.run.cursor == row.get::<_, usize>(2)?
                    && change == serde_json::to_string(&action)?,
                "invalid event coordinates"
            );
            let (expected, item) = h.apply(
                db,
                &action,
                &row.get::<_, Vec<u8>>(6)?,
                row.get(1)?,
                row.get(3)?,
            )?;
            ensure!(
                serde_json::to_string(&expected)? == row.get::<_, String>(4)?
                    && h.chain == row.get::<_, String>(7)?,
                "changed history"
            );
            work = item;
        }
        let (data, chain): (String, String) = db.query_row(
            "SELECT data,chain FROM projections WHERE name=?1",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        ensure!(
            h.run.seq > 0 && data == serde_json::to_string(&h.data)? && chain == h.chain,
            "changed projection"
        );
        let pending = db
            .query_row(
                "SELECT seq,phase,due_ms,work FROM pending WHERE name=?1",
                [name],
                |r| {
                    Ok((
                        r.get::<_, usize>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<u64>>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        ensure!(
            pending
                == work.map(|item| (
                    h.run.seq,
                    h.status().into(),
                    h.run.due_ms(),
                    item.to_string()
                )),
            "changed locator"
        );
        Ok(Some(h))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAN: &[u8] = include_bytes!("../../../../../../conformance/v1/descriptor.json");

    #[test]
    fn selected_budget_includes_the_canonical_caller_and_wrapper() -> Result<()> {
        let d = Descriptor::new(PLAN)?;
        let overhead = codec::canonical(&json!({"input":"","caller":{"metadata":{}}})).len();
        for size in [983039, 983040, 983041] {
            let input = json!("x".repeat(size - overhead));
            let request = d.request("run", "check", input)?;
            let mut h = History::new("run", request, &d)?;
            assert_eq!(h.activate(1)?.is_some(), size <= 983040);
        }
        Ok(())
    }

    #[test]
    fn portable_timer_checks_the_real_sum_without_relaxing_embedded_limits() -> Result<()> {
        let mut doc = codec::parse(PLAN)?;
        let delay = 4_503_599_627_370_497_u64;
        doc["contract"]["workflows"]["check"]["steps"] =
            json!([{"id":"wait","kind":"timer","delayMs":delay}]);
        let d = Descriptor::new(&codec::canonical(&doc))?;
        let request = d.request("run", "check", Value::Null)?;
        assert!(Run::new("run", request.clone(), &d.id).is_err());
        let mut safe = History::new("run", request.clone(), &d)?;
        assert!(safe.activate(codec::MAX - delay)?.is_some());
        assert_eq!(safe.run.due_ms(), Some(codec::MAX));
        let mut overflow = History::new("run", request, &d)?;
        assert!(overflow.activate(codec::MAX - delay + 1)?.is_none());
        Ok(())
    }
}
