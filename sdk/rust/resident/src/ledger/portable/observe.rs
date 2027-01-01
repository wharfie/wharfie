//! Private one-shot peers. No writer connection, no root initialization,
//! no app execution. A physical projection that cannot be represented
//! exactly once invalidates the entire snapshot.
use super::*;
use crate::portable::{evidence, stage::checksum};
use std::{
    env,
    fs::File,
    io::{self, Read, Write},
};

fn snapshot(tx: &Connection, d: &Descriptor) -> Result<Value> {
    let mut runs = vec![];
    // Verify retained bindings independently of the export. Return only
    // physical rows, never a value constructed by the replay.
    for name in members(tx)? {
        checked(tx, d, &name)?;
    }
    let mut projections = tx.prepare("SELECT name,data FROM projections ORDER BY rowid")?;
    let mut rows = projections.query([])?;
    let mut events = tx.prepare("SELECT event FROM events WHERE name=?1 ORDER BY rowid")?;
    while let Some(row) = rows.next()? {
        let mut run: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let mut records = Vec::<Value>::new();
        for raw in events.query_map([row.get::<_, String>(0)?], |r| r.get::<_, String>(0))? {
            records.push(serde_json::from_str(&raw?)?);
        }
        run["events"] = Value::Array(records);
        runs.push(run);
    }
    let mut work = Vec::<Value>::new();
    for raw in tx
        .prepare("SELECT work FROM pending ORDER BY rowid")?
        .query_map([], |r| r.get::<_, String>(0))?
    {
        work.push(serde_json::from_str(&raw?)?);
    }
    // members() refuses every writer row. This profile has no writer
    // declarations, so even one hold would be unrepresentable.
    let identity: String = tx.query_row("SELECT identity FROM binding", [], |r| r.get(0))?;
    let owner = Authority::read(tx, &d.id)?;
    let mut authority = owner.public();
    if !authority.is_null() {
        authority["sessionDigest"] =
            json!((!owner.row.is_idle()).then(|| codec::sha(owner.session.as_bytes())));
    }
    Ok(
        json!({"observationVersion":1,"store":codec::parse(identity.as_bytes())?,
        "authority":authority,"runs":runs,"work":work,"holds":[]}),
    )
}

fn anchor(tx: &Connection, d: &Descriptor, target: &Value) -> Result<Value> {
    codec::keys(
        target,
        &["scope", "invocationId", "attemptId", "generation"],
    )?;
    let mut found = None;
    for name in members(tx)? {
        let h = checked(tx, d, &name)?;
        if h.data["scope"] != target["scope"] {
            continue;
        }
        let attempts = h.data["attempts"].as_array().context("missing attempts")?;
        let selected = attempts.iter().any(|a| {
            a["invocationId"] == target["invocationId"]
                && a["attemptId"] == target["attemptId"]
                && a["generation"] == target["generation"]
                && !a["startDigest"].is_null()
        });
        ensure!(selected, "unknown anchor");
        let mut rows = tx.prepare("SELECT private FROM events WHERE name=?1 ORDER BY rowid")?;
        for raw in rows.query_map([name], |r| r.get::<_, String>(0))? {
            if let Change::Start { start } = serde_json::from_str(&raw?)?
                && start["attemptId"] == target["attemptId"]
            {
                ensure!(found.replace(start).is_none(), "duplicate anchor");
            }
        }
    }
    found.context("no immutable start")
}

fn verify(tx: &Connection, d: &Descriptor) -> Result<()> {
    let mut input = io::stdin().lock();
    let request = codec::parse(&codec::read(&mut input, 65536)?)?;
    codec::keys(
        &request,
        &[
            "verificationVersion",
            "operation",
            "target",
            "transcriptBytes",
            "transcriptSha256",
            "exit",
        ],
    )?;
    ensure!(
        request["verificationVersion"] == 1 && request["operation"] == "verify-only",
        "bad request"
    );
    let size = request["transcriptBytes"]
        .as_u64()
        .context("missing length")?;
    ensure!((1..=2097160).contains(&size), "invalid length");
    let mut bytes = vec![0; size as usize];
    input.read_exact(&mut bytes)?;
    let digest = codec::sha(&bytes);
    ensure!(
        input.read(&mut [0])? == 0 && request["transcriptSha256"] == digest,
        "bad evidence"
    );
    let start = anchor(tx, d, &request["target"])?;
    let mut reply = json!({"verificationVersion":1,"verifierSha256":checksum(File::open("/proc/self/exe")?)?,
        "transcriptSha256":digest});
    let proof = evidence::decode(&bytes)?;
    ensure!(
        proof["status"] == "completed" && proof["terminal"]["sequence"] == 1,
        "wrong evidence format"
    );
    match evidence::verify(&start, &bytes, &request["exit"])? {
        Some(verified) => {
            reply["status"] = json!("VERIFIED");
            reply["terminal"] = json!({"type":"completed","result":verified.terminal["result"]});
        }
        None => {
            reply["status"] = json!("REJECTED");
            reply["reason"] = json!("foreign-attempt");
        }
    }
    let body = serde_json::to_vec(&reply)?;
    ensure!(body.len() <= 65536, "oversized reply");
    codec::write(&mut io::stdout().lock(), &body)
}

pub(crate) fn run(verification: bool) -> Result<()> {
    ensure!(env::args_os().len() == 1, "unexpected arguments");
    let d = Stage::resolve(false)?.descriptor;
    let path = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context("missing root")?);
    ensure!(path.is_absolute(), "invalid root");
    let doc = match root::open(&path, &d.id, false, false)? {
        Some(mut ledger) => {
            let tx = ledger.0.transaction()?;
            if verification {
                return verify(&tx, &d);
            }
            snapshot(&tx, &d)?
        }
        None if !verification => {
            json!({"observationVersion":1,"store":null,"authority":null,"runs":[],"work":[],"holds":[]})
        }
        None => bail!("absent anchor"),
    };
    let bytes = serde_json::to_vec(&doc)?;
    ensure!(bytes.len() <= 16 * 1024 * 1024, "oversized store");
    io::stdout().write_all(&bytes)?;
    Ok(())
}
