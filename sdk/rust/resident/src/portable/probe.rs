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

fn identity(bytes: &[u8]) -> Result<Vec<String>> {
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
    Ok(answers)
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

fn change_link(db: &Connection, trial: &str) -> Result<()> {
    let raw: String = db.query_row("SELECT data FROM projections", [], |r| r.get(0))?;
    let mut run: Value = serde_json::from_str(&raw)?;
    let run_id = run["scope"]["runId"].as_str().context("missing run")?;
    let plan_id = run["planId"].as_str().context("missing plan")?;
    let steps = &run["definition"]["steps"];
    let capture = &run["attempts"][0];
    let (link, replacement) = match trial {
        "swapped-domain" => {
            let wait = ids::Activation {
                run_id,
                plan_id,
                step_id: steps[1]["id"].as_str().context("missing wait")?,
                step_index: 1,
            };
            (
                "/timer/timerId",
                wait.continuation().replacen("wfc_", "wft_", 1),
            )
        }
        "sibling-step" => {
            let sibling = ids::Activation {
                run_id,
                plan_id,
                step_id: steps[0]["id"].as_str().context("missing capture")?,
                step_index: 2,
            };
            ("/cursor/continuationId", sibling.continuation())
        }
        "stale-generation" => (
            "/attempts/0/attemptId",
            ids::repeated_attempt(
                run_id,
                capture["invocationId"]
                    .as_str()
                    .context("missing invocation")?,
                2,
            ),
        ),
        _ => bail!("invalid identity probe"),
    };
    let target = run.pointer_mut(link).context("missing link")?;
    ensure!(
        target.is_string() && *target != replacement,
        "unchanged link"
    );
    *target = Value::String(replacement);
    ensure!(db.execute("UPDATE projections SET data=?1", [run.to_string()])? == 1);
    Ok(())
}

fn mutate(trial: &str) -> Result<()> {
    let descriptor = Stage::resolve(false)?.descriptor;
    let path = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context("missing root")?);
    let mut store =
        root::open(&path, &descriptor.id, root::Access::Writer, false)?.context("missing copy")?;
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
        [op] if op == "identity" => codec::write(
            &mut io::stdout().lock(),
            &serde_json::to_vec(&identity(&input()?)?)?,
        ),
        [op, trial] if op == "mutate" => mutate(trial),
        _ => bail!("invalid probe"),
    }
}
