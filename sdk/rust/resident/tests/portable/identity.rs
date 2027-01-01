//! Compare the probe to independent vector bytes and to the physical SQL
//! rows, including fields the read-only observation intentionally omits.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OpenFlags, types::Value as Cell};
use std::{collections::BTreeMap, fmt::Write as _};

const LINKS: [(&str, usize, &str); 3] = [
    ("swapped-domain", 7, "/timer/timerId"),
    ("sibling-step", 8, "/cursor/continuationId"),
    ("stale-generation", 5, "/attempts/0/attemptId"),
];

fn answer(out: std::process::Output) -> Result<Value> {
    ensure!(out.status.success() && out.stderr.is_empty());
    let mut bytes = out.stdout.as_slice();
    let value = receive(&mut bytes)?;
    ensure!(bytes.is_empty());
    Ok(value)
}

fn row(prefix: &str, domain: &str, body: &str) -> Value {
    let mut hex = String::new();
    for byte in body.bytes() {
        write!(hex, "{byte:02x}").unwrap();
    }
    let input = format!("{domain}\0{body}");
    let suffix = URL_SAFE_NO_PAD.encode(Sha256::digest(input.as_bytes()));
    let id = format!("{prefix}_{suffix}");
    json!({"canonicalHex":hex,"sha256":sha(input.as_bytes()),"id":id})
}

fn substitution(trial: &str, plan: &Value, run: &Value, invocation: &Value) -> Value {
    let domain = "wharfie:workflow-continuation:v1";
    match trial {
        "swapped-domain" => {
            let body = json!({"planId":plan,"runId":run,"stepId":"wait","stepIndex":1});
            row("wft", domain, &body.to_string())
        }
        "sibling-step" => {
            let body = json!({"planId":plan,"runId":run,"stepId":"capture","stepIndex":2});
            row("wfc", domain, &body.to_string())
        }
        "stale-generation" => {
            let body = json!({"generation":2,"invocationId":invocation,"runId":run});
            let domain = "wharfie:execution-ledger-attempt:v10";
            row("wla", domain, &body.to_string())
        }
        _ => unreachable!(),
    }
}

#[test]
fn exact_preimages_digests_and_typed_ids_on_each_independent_change() -> Result<()> {
    let template = include_bytes!("../../../../../conformance/v1/descriptor.json");
    let vectors: Value = serde_json::from_slice(include_bytes!(
        "../../../../../conformance/v1/vectors/ids.json"
    ))?;
    let mut lines: Vec<_> = include_str!("../../../../../conformance/v1/vectors/canonical.raw")
        .split_terminator('\n')
        .collect();
    // The early handoff predates row 13 in the fixture files.
    if lines.len() == 12 {
        lines.push(concat!(r#""\u0000\b\t\n\f\r\u001f\"\\"#, "\u{2028}\""));
    }
    assert_eq!(lines.len(), 13);
    let check = |trial: &str, bytes: &[u8]| answer(probe(&["identity-rows", trial], bytes)?);
    let fixed = check("fixed-vectors", template)?;
    assert_eq!(fixed.as_array().unwrap().len(), 13);
    for (i, line) in lines.iter().enumerate() {
        let vector = &vectors["vectors"][i];
        let (prefix, domain) = if i == 12 {
            ("wcv", "wharfie:codec-vector:v1")
        } else {
            let prefix = vector["id"].as_str().unwrap().split_once('_').unwrap().0;
            (prefix, vector["domain"].as_str().unwrap())
        };
        assert_eq!(fixed[i], row(prefix, domain, line));
        if !vector.is_null() {
            assert_eq!(fixed[i]["id"], vector["id"]);
            assert_eq!(fixed[i]["sha256"], vector["sha256"]);
        }
    }
    for (trial, index, _) in LINKS {
        let mut expected = fixed.clone();
        let id = |i: usize| &fixed[i]["id"];
        expected[index] = substitution(trial, id(1), id(2), id(4));
        assert_ne!(expected[index]["sha256"], fixed[index]["sha256"]);
        assert_eq!(check(trial, template)?, expected);
    }
    let mut signed: Value = serde_json::from_slice(template)?;
    let payload = b"engine\nsignature\n";
    signed["payloads"]["engine"] = json!({"bytes":payload.len(),"sha256":sha(payload)});
    assert_eq!(check("signing", &serde_json::to_vec(&signed)?)?, fixed);
    for trial in [
        "engine",
        "source",
        "dependencies",
        "runtime",
        "loader",
        "delay",
    ] {
        let mut doc: Value = serde_json::from_slice(template)?;
        match trial {
            "engine" => doc["engine"] = json!("blood"),
            "delay" => {
                let steps = &mut doc["contract"]["workflows"]["check"]["steps"];
                steps[1]["delayMs"] = json!(60000);
            }
            key => doc["inputs"][key] = json!(sha(format!("{key}-v2\n").as_bytes())),
        }
        let actual = check(trial, &serde_json::to_vec(&doc)?)?;
        // Update only the affected fields in the fixed ASCII preimages.
        // Neither the output of the probe nor the resident sets a parent.
        let mut expected = fixed.clone();
        for i in [0, 1, 3, 4, 5, 6, 7, 8, 9, 10] {
            let mut input: Value = serde_json::from_str(lines[i])?;
            match i {
                0 => {
                    for key in ["engine", "inputs", "contract"] {
                        input[key] = doc[key].clone();
                    }
                }
                1 => {
                    input["revisionId"] = expected[0]["id"].clone();
                    input["definition"] = doc["contract"]["workflows"]["check"].clone();
                }
                3 | 6 | 7 | 8 => input["planId"] = expected[1]["id"].clone(),
                4 | 9 => input["continuationId"] = expected[i - 1]["id"].clone(),
                5 | 10 => input["invocationId"] = expected[i - 1]["id"].clone(),
                _ => unreachable!(),
            }
            let vector = &vectors["vectors"][i];
            let prefix = vector["id"].as_str().unwrap().split_once('_').unwrap().0;
            let domain = vector["domain"].as_str().unwrap();
            expected[i] = row(prefix, domain, &input.to_string());
            assert_ne!(expected[i]["id"], fixed[i]["id"]);
            assert_ne!(expected[i]["sha256"], fixed[i]["sha256"]);
        }
        assert_eq!(actual, expected, "{trial}");
    }
    Ok(())
}

fn tables(root: &Path) -> Result<BTreeMap<String, Vec<Vec<Cell>>>> {
    let path = root.join("portable-rust/ledger");
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'")?;
    let mut result = BTreeMap::new();
    for name in names.query_map([], |r| r.get::<_, String>(0))? {
        let name = name?;
        let quoted = name.replace('"', "\"\"");
        let sql = format!("SELECT rowid,* FROM \"{quoted}\" ORDER BY rowid");
        let mut statement = db.prepare(&sql)?;
        let count = statement.column_count();
        let rows = statement.query_map([], |r| (0..count).map(|i| r.get(i)).collect())?;
        result.insert(name, rows.collect::<rusqlite::Result<Vec<Vec<Cell>>>>()?);
    }
    Ok(result)
}

#[test]
#[ignore = "requires the hosted native witness"]
fn cold_link_probes_change_one_field_only_and_both_readers_refuse() -> Result<()> {
    let t = Trial::new()?;
    let root = t.root("clean")?;
    t.start(&root)?;
    let ready = t.read(&root)?;
    let cut = cuts::key(&ready["runs"][0], "identity-01", "wait-committed", 2);
    let (mut socket, peer) = cuts::arm(Some(500), std::slice::from_ref(&cut))?;
    let worker = t.worker(&root, None, Some(&peer))?;
    drop(peer);
    ensure!(receive(&mut socket)?["hit"] == cut);
    let due = t.read(&root)?["runs"][0]["timer"]["dueAtUnixMs"].clone();
    fs::write(&t.input, b"bravo\n")?;
    send(&mut socket, &json!({"clockUnixMs":due}))?;
    wait_for(&t, &root, "COMPLETED")?;
    t.drain(&root, worker, 2)?;
    let snapshot = t.read(&root)?;
    let output = t.output(&root)?;
    let run = &snapshot["runs"][0];
    ensure!(run["head"] == 8 && run["timer"]["firedAtUnixMs"] == due);
    ensure!(run["events"][6]["observedAtUnixMs"] == due);
    let original = fs::read(root.join("portable-rust/ledger"))?;
    for (trial, _, pointer) in LINKS {
        let copy = t.root(trial)?;
        let dir = copy.join("portable-rust");
        mkdir(&dir)?;
        mkdir(&dir.join("attempts"))?;
        for file in ["binding", "ledger"] {
            fs::copy(root.join("portable-rust").join(file), dir.join(file))?;
        }
        let stored = || {
            let mut command = t.command(&copy, Path::new(PROBE));
            answer(command.args(["stored-link", trial]).output()?)
        };
        ensure!(t.read(&copy)? == snapshot && t.output(&copy)? == output);
        ensure!(stored()? == *run.pointer(pointer).unwrap());
        ensure!(fs::read(dir.join("ledger"))? == original);
        let mut expected = tables(&root)?;
        let data = &mut expected.get_mut("projections").unwrap()[0][2];
        let Cell::Text(raw) = data else {
            anyhow::bail!("missing projection")
        };
        let mut projection: Value = serde_json::from_str(raw)?;
        let replacement = substitution(
            trial,
            &run["planId"],
            &run["scope"]["runId"],
            &run["attempts"][0]["invocationId"],
        );
        *projection.pointer_mut(pointer).unwrap() = replacement["id"].clone();
        *raw = projection.to_string();
        let out = t
            .command(&copy, Path::new(PROBE))
            .args(["mutate", trial])
            .output()?;
        ensure!(out.status.success() && out.stdout.is_empty() && out.stderr.is_empty());
        let damaged = fs::read(dir.join("ledger"))?;
        ensure!(damaged != original && tables(&copy)? == expected);
        ensure!(stored()? == replacement["id"]);
        ensure!(fs::read(dir.join("ledger"))? == damaged);
        refused(&mut t.command(&copy, Path::new(READER)), 6, "INTEGRITY")?;
        ensure!(fs::read(dir.join("ledger"))? == damaged);
        let mut command = t.engine(&copy, &["output", "--name", "run", CONFIRM, "--json"]);
        refused(&mut command, 6, "INTEGRITY")?;
        ensure!(fs::read(dir.join("ledger"))? == damaged);
        ensure!(fs::read(root.join("portable-rust/ledger"))? == original);
        ensure!(t.read(&root)? == snapshot && t.output(&root)? == output);
    }
    Ok(())
}
