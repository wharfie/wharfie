//! Destructive probes are a separate debug executable, never a reader,
//! verifier or operator command. The driver supplies only offline copies.
use super::*;
use crate::{
    ledger::{Step, portable::root},
    native::ids,
};
use rusqlite::{Connection, params};
use serde_json::json;
use std::{
    fmt::Write,
    io::{self, Read},
    path::PathBuf,
};
use wharfie_app::host::MAX_BYTES;

fn input() -> Result<Vec<u8>> {
    let mut source = io::stdin().lock();
    let body = codec::read(&mut source, MAX_BYTES)?;
    ensure!(source.read(&mut [0])? == 0, "trailing bytes");
    Ok(body)
}

fn reply(value: &impl serde::Serialize) -> Result<()> {
    let body = serde_json::to_vec(value)?;
    ensure!(body.len() <= 65536, "oversized probe reply");
    codec::write(&mut io::stdout().lock(), &body)
}

fn identity(bytes: &[u8], overlay: Option<Link>) -> Result<Vec<String>> {
    let descriptor = descriptor::Descriptor::new(bytes)?;
    let request = descriptor.request("check", "check", Value::Null)?;
    let plan = request.plan_id.context("missing plan")?;
    let mut answers = vec![request.revision_id, plan.clone(), request.run_id.clone()];
    for (index, step) in request.steps.into_iter().enumerate() {
        let activation = |id: &str| {
            ids::Activation {
                step_id: id,
                step_index: index,
                plan_id: &plan,
                run_id: &request.run_id,
            }
            .continuation()
        };
        match step {
            Step::Activity {
                id,
                invocation_id,
                attempt_id,
                ..
            } => answers.extend([activation(&id), invocation_id, attempt_id]),
            Step::Timer { id, timer_id, .. } => answers.extend([activation(&id), timer_id]),
            _ => bail!("invalid vector"),
        }
    }
    // Inputs only, never expected IDs. The escape lexemes also exercise the
    // noncanonical spelling accepted by the portable body parser.
    let order = include_bytes!("../../../../../conformance/v1/vectors/order.raw");
    let escapes = br#""\u0000\u0008\u0009\u000a\u000c\u000d\u001f\u0022\u005c\u2028""#;
    for body in [&order[..], &escapes[..]] {
        answers.push(ids::id(
            "wcv",
            "wharfie:codec-vector:v1",
            codec::parse(body)?,
        ));
    }
    ensure!(answers.len() == 13, "invalid vector count");
    // Apply the isolated substitution only after deriving every descendant
    // from its original parent. This is not a different workflow plan.
    if let Some(link) = overlay {
        let replacement = link.replacement(
            descriptor.definition("check")?,
            &request.run_id,
            &plan,
            &answers[4],
        )?;
        answers[link.target().0] = replacement;
    }
    Ok(answers)
}

fn identity_rows(bytes: &[u8], trial: &str) -> Result<Vec<Value>> {
    let overlay = match trial {
        "fixed-vectors" | "engine" | "source" | "dependencies" | "loader" | "runtime" | "delay"
        | "signing" => None,
        _ => Some(Link::parse(trial)?),
    };
    let (answers, inputs) = ids::trace::collect(|| identity(bytes, overlay));
    let mut rows = Vec::new();
    for id in answers? {
        let input = inputs.get(&id).context("missing preimage")?;
        let mut canonical = String::new();
        let end = input.iter().position(|&b| b == 0).context("no domain")?;
        for byte in &input[end + 1..] {
            write!(canonical, "{byte:02x}")?;
        }
        let hash = codec::sha(input);
        rows.push(json!({"canonicalHex":canonical,"sha256":hash,"id":id}));
    }
    Ok(rows)
}

fn one(db: &Connection, sql: &str) -> Result<()> {
    ensure!(
        db.execute(sql, [])? == 1,
        "probe must change exactly one row"
    );
    Ok(())
}

fn protocol(db: &Connection, trial: &str) -> Result<()> {
    let (row, bytes): (i64, Vec<u8>) = db.query_row(
        "SELECT rowid,transcript FROM events WHERE length(transcript)>0 ORDER BY rowid LIMIT 1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut rest = bytes.as_slice();
    let _ = codec::read(&mut rest, MAX_BYTES)?;
    let mut changed = bytes[..bytes.len() - rest.len()].to_vec();
    while !rest.is_empty() {
        let body = codec::read(&mut rest, MAX_BYTES)?;
        if rest.is_empty() {
            let mut terminal = codec::parse(&body)?;
            match trial {
                "missing-protocol" => break,
                "changed-protocol" => terminal["sequence"] = json!(0),
                "changed-settlement" => terminal["result"] = Value::Null,
                _ => bail!("invalid probe"),
            }
            codec::write(&mut changed, &codec::canonical(&terminal))?;
        } else {
            codec::write(&mut changed, &body)?;
        }
    }
    ensure!(
        changed != bytes
            && db.execute(
                "UPDATE events SET transcript=?1 WHERE rowid=?2",
                params![changed, row]
            )? == 1,
        "unchanged evidence"
    );
    Ok(())
}

enum Link {
    Timer,
    Cursor,
    Attempt,
}

impl Link {
    fn parse(trial: &str) -> Result<Self> {
        match trial {
            "swapped-domain" => Ok(Self::Timer),
            "sibling-step" => Ok(Self::Cursor),
            "stale-generation" => Ok(Self::Attempt),
            _ => bail!("invalid link probe"),
        }
    }

    // Zero-based vector index and the corresponding private JSON pointer.
    fn target(&self) -> (usize, &'static str) {
        match self {
            Self::Timer => (7, "/timer/timerId"),
            Self::Cursor => (8, "/cursor/continuationId"),
            Self::Attempt => (5, "/attempts/0/attemptId"),
        }
    }

    fn replacement(
        &self,
        definition: &Value,
        run_id: &str,
        plan_id: &str,
        capture: &str,
    ) -> Result<String> {
        let steps = &definition["steps"];
        Ok(match self {
            Self::Timer => ids::Activation {
                run_id,
                plan_id,
                step_id: steps[1]["id"].as_str().context("missing wait")?,
                step_index: 1,
            }
            .id("wft", "wharfie:workflow-continuation:v1"),
            Self::Cursor => ids::Activation {
                run_id,
                plan_id,
                step_id: steps[0]["id"].as_str().context("missing capture")?,
                step_index: 2,
            }
            .continuation(),
            Self::Attempt => ids::repeated_attempt(run_id, capture, 2),
        })
    }
}

fn projection(db: &Connection) -> Result<Value> {
    let raw: String = db.query_row(
        "SELECT data FROM projections WHERE (SELECT count(*) FROM projections)=1",
        [],
        |r| r.get(0),
    )?;
    Ok(serde_json::from_str(&raw)?)
}

fn change_link(db: &Connection, trial: &str) -> Result<()> {
    let link = Link::parse(trial)?;
    let mut run = projection(db)?;
    let replacement = link.replacement(
        &run["definition"],
        run["scope"]["runId"].as_str().context("missing run")?,
        run["planId"].as_str().context("missing plan")?,
        run["attempts"][0]["invocationId"]
            .as_str()
            .context("missing invocation")?,
    )?;
    let target = run.pointer_mut(link.target().1).context("missing link")?;
    ensure!(
        target.is_string() && *target != replacement,
        "unchanged link"
    );
    *target = Value::String(replacement);
    ensure!(db.execute("UPDATE projections SET data=?1", [run.to_string()])? == 1);
    Ok(())
}

fn offline(access: root::Access) -> Result<crate::ledger::Ledger> {
    let descriptor = Stage::resolve(false)?.descriptor;
    let path = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context("missing root")?);
    root::open(&path, &descriptor.id, access, false)?.context("missing copy")
}

// Read the field itself, even when the ordinary reader rightly refuses
// the corrupted projection. No derivation, fallback or whole-store export.
fn stored_link(trial: &str) -> Result<()> {
    let (_, pointer) = Link::parse(trial)?.target();
    let store = offline(root::Access::Observer)?;
    let run = projection(&store.0)?;
    let value = run.pointer(pointer).context("missing link")?;
    ensure!(value.is_string(), "invalid link");
    reply(value)
}

fn mutate(trial: &str) -> Result<()> {
    let mut store = offline(root::Access::Writer)?;
    if trial == "extra-work" {
        store.0.execute_batch("PRAGMA foreign_keys=OFF")?;
    }
    let tx = store.0.transaction()?;
    match trial {
        "swapped-domain" | "sibling-step" | "stale-generation" => change_link(&tx, trial)?,
        "missing-output" => one(
            &tx,
            "UPDATE projections SET data=json_remove(data,'$.outputs[0]')",
        )?,
        "changed-output" => one(
            &tx,
            "UPDATE projections SET data=json_set(data,'$.outputs[0].value',NULL)",
        )?,
        "missing-protocol" | "changed-protocol" | "changed-settlement" => protocol(&tx, trial)?,
        "missing-exit" => one(
            &tx,
            "UPDATE events SET private=json_remove(private,'$.exit') WHERE rowid=(SELECT min(rowid) FROM events WHERE length(transcript)>0)",
        )?,
        "changed-exit" => one(
            &tx,
            "UPDATE events SET private=json_set(private,'$.exit.leaderExitCode',1) WHERE rowid=(SELECT min(rowid) FROM events WHERE length(transcript)>0)",
        )?,
        "missing-start" => one(
            &tx,
            "UPDATE events SET private=json_remove(private,'$.start') WHERE rowid=(SELECT min(rowid) FROM events WHERE json_extract(private,'$.action')='Start')",
        )?,
        "changed-start" => one(
            &tx,
            "UPDATE events SET private=json_set(private,'$.start.input',NULL) WHERE rowid=(SELECT min(rowid) FROM events WHERE json_extract(private,'$.action')='Start')",
        )?,
        "duplicate-receipt" => one(
            &tx,
            r#"UPDATE projections SET data='{"receipt":'||json_extract(data,'$.receipt')||','||substr(data,2)"#,
        )?,
        "orphan-attempt" => one(
            &tx,
            "UPDATE projections SET data=json_insert(data,'$.attempts[#]',json_set(json_extract(data,'$.attempts[0]'),'$.invocationId','orphan'))",
        )?,
        "extra-work" => one(
            &tx,
            "INSERT INTO pending(name,seq,phase,work) VALUES('orphan',1,'READY','{}')",
        )?,
        _ => bail!("unknown probe"),
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn run() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [op] if op == "decode" => {
            codec::parse(&input()?)?;
            Ok(())
        }
        [op] if op == "identity" => reply(&identity(&input()?, None)?),
        [op, trial] if op == "identity-rows" => reply(&identity_rows(&input()?, trial)?),
        [op, trial] if op == "stored-link" => stored_link(trial),
        [op, trial] if op == "mutate" => mutate(trial),
        _ => bail!("invalid probe"),
    }
}
