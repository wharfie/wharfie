use super::guard::tests::{Sender, rejected_exchange};
use super::{codec::*, descriptor::Descriptor};
use crate::ledger::Step;
use anyhow::Result;
use serde_json::{Value, json};

const FIXTURE: &[u8] = include_bytes!("../../../../../conformance/v1/descriptor.json");

#[test]
fn descriptor_locks_select_only_the_portable_revision() -> Result<()> {
    let descriptor = Descriptor::new(FIXTURE)?;
    let request = descriptor.request("check", "check", json!({"path":"/a"}))?;
    let ids: Value = serde_json::from_slice(include_bytes!(
        "../../../../../conformance/v1/vectors/ids.json"
    ))?;
    let expected = |n: usize| &ids["vectors"][n]["id"];
    assert_eq!(expected(0), &request.revision_id);
    assert_eq!(expected(1), request.plan_id.as_ref().unwrap());
    assert_eq!(expected(2), &request.run_id);
    let Step::Activity {
        invocation_id,
        attempt_id,
        ..
    } = &request.steps[0]
    else {
        panic!()
    };
    assert_eq!(expected(4), invocation_id);
    assert_eq!(expected(5), attempt_id);
    let Step::Timer { timer_id, .. } = &request.steps[1] else {
        panic!()
    };
    assert_eq!(expected(7), timer_id);
    let mut changed = descriptor.document.clone();
    changed["payloads"]["engine"]["bytes"] = json!(42);
    assert_eq!(Descriptor::new(&canonical(&changed))?.id, descriptor.id);
    changed["contract"]["workflows"]["check"]["steps"][1]["delayMs"] = json!(60000);
    assert_ne!(Descriptor::new(&canonical(&changed))?.id, descriptor.id);
    changed["contract"]["workflows"]["check"]["steps"][2]["input"]["step"] = json!("verify");
    assert!(Descriptor::new(&canonical(&changed)).is_err());
    Ok(())
}

#[test]
fn portable_codec_keeps_the_original_decimal() -> Result<()> {
    for file in std::fs::read_dir(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../conformance/v1/vectors/reject"
    ))? {
        let file = file?;
        assert!(
            parse(&std::fs::read(file.path())?).is_err(),
            "{:?}",
            file.file_name()
        );
    }
    let order = parse(include_bytes!(
        "../../../../../conformance/v1/vectors/order.raw"
    ))?;
    let expected = include_str!("../../../../../conformance/v1/vectors/canonical.raw")
        .lines()
        .nth(11)
        .unwrap();
    assert_eq!(canonical(&order), expected.as_bytes());
    assert_eq!(
        parse(b"[1.00,1e-1,\"1.0000000000000001\"]")?,
        json!([1, 0.1, "1.0000000000000001"])
    );
    Ok(())
}

#[test]
fn the_body_limit_counts_wire_bytes_before_decimal_normalization() -> Result<()> {
    let mut body = br#"[1e-6,""#.to_vec();
    body.resize(wharfie_app::host::MAX_BYTES - 2, b'x');
    body.extend_from_slice(br#""]"#);
    assert_eq!(canonical(&parse(&body)?).len(), body.len() + 4);
    body.push(b' ');
    assert!(parse(&body).is_err());
    Ok(())
}

fn start_frame() -> Result<Value> {
    let d = Descriptor::new(FIXTURE)?;
    let request = d.request("check", "check", json!({"path":"/input"}))?;
    let Step::Activity {
        invocation_id,
        attempt_id,
        ..
    } = &request.steps[0]
    else {
        panic!()
    };
    Ok(
        json!({"type":"start","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":attempt_id,"invocationId":invocation_id,"activityId":"capture",
        "runId":request.run_id,"revisionId":request.revision_id,"fencingToken":"one",
        "caller":{"metadata":{}},"input":request.input}),
    )
}

#[test]
fn live_and_retained_traffic_require_exact_levels_and_order() -> Result<()> {
    use super::evidence::{Traffic, decode};
    let start = start_frame()?;
    let attempt_id = start["attemptId"].as_str().unwrap();
    let log = json!({"type":"log","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":attempt_id,"sequence":1,"level":"info","message":"test","fields":{}});
    let done = json!({"type":"completed","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":attempt_id,"sequence":2,"result":null});
    let check = |log: &Value| -> Result<()> {
        let mut bytes = Vec::new();
        for frame in [&start, log, &done] {
            write(&mut bytes, &canonical(frame))?;
        }
        decode(&bytes)?;
        Ok(())
    };
    check(&log)?;
    let vectors: Value = serde_json::from_slice(include_bytes!(
        "../../../../../conformance/v1/vectors/ids.json"
    ))?;
    let foreign = &vectors["vectors"][10]["id"];
    assert_ne!(foreign, attempt_id);
    let mut completed = done.clone();
    completed["sequence"] = json!(1);
    completed["result"] = json!({"bytes":6,"path":"/input","sha256":sha(b"alpha\n")});
    Traffic::default().accept(attempt_id, &canonical(&completed))?;
    completed["attemptId"] = foreign.clone();
    let raw = canonical(&completed);
    assert!(Traffic::default().accept(attempt_id, &raw).is_err());
    let mut bytes = Vec::new();
    write(&mut bytes, &canonical(&start))?;
    write(&mut bytes, &raw)?;
    assert!(decode(&bytes).is_err());
    for (key, value) in [
        ("level", json!({"info":null})),
        ("level", json!("unknown")),
        ("sequence", json!(2)),
        ("protocolVersion", json!(2)),
        ("attemptId", foreign.clone()),
        ("extra", json!(null)),
    ] {
        let mut bad = log.clone();
        bad[key] = value;
        assert!(
            Traffic::default()
                .accept(attempt_id, &canonical(&bad))
                .is_err()
        );
        assert!(check(&bad).is_err());
    }
    Ok(())
}

fn effect_request(attempt: &Value) -> Value {
    json!({"protocol":"wharfie.activity","protocolVersion":1,
        "type":"effect-request","attemptId":attempt,"sequence":1,
        "effectId":"effect-1","capability":"store","operation":"write","input":{},
        "requestedReplayProperties":["idempotent"]})
}

#[test]
fn an_effect_request_alone_starts_shutdown_while_stdout_is_still_open() -> Result<()> {
    let start = start_frame()?;
    let mut bytes = Vec::new();
    write(&mut bytes, &canonical(&effect_request(&start["attemptId"])))?;
    assert_eq!(bytes.len(), 271);
    rejected_exchange(&start, &bytes, Sender::HoldOpen).map(drop)
}

#[test]
fn ordinary_traffic_cannot_request_an_effect_then_complete_or_fail() -> Result<()> {
    use super::evidence::{Traffic, decode};
    let start = start_frame()?;
    let attempt = start["attemptId"].as_str().unwrap();
    let request = effect_request(&start["attemptId"]);
    assert_eq!(canonical(&request).len(), 267);
    let result = json!({"bytes":6,"path":"/input","sha256":sha(b"alpha\n")});
    let completed = json!({"protocol":"wharfie.activity","protocolVersion":1,
        "type":"completed","attemptId":attempt,"sequence":2,"result":result});
    let failed = json!({"protocol":"wharfie.activity","protocolVersion":1,
        "type":"failed","attemptId":attempt,"sequence":2,
        "error":{"code":"probe","name":"Probe","message":"failed","details":{}}});
    assert_eq!(canonical(&failed).len(), 214);
    assert!(
        Traffic::default()
            .accept(attempt, &canonical(&request))
            .is_err()
    );
    for terminal in [completed, failed] {
        let mut bytes = Vec::new();
        write(&mut bytes, &canonical(&start))?;
        let offset = bytes.len();
        write(&mut bytes, &canonical(&request))?;
        write(&mut bytes, &canonical(&terminal))?;
        rejected_exchange(&start, &bytes[offset..], Sender::Orderly)?;
        assert!(decode(&bytes).is_err());
        let mut alone = terminal;
        alone["sequence"] = json!(1);
        Traffic::default().accept(attempt, &canonical(&alone))?;
    }
    Ok(())
}

#[test]
fn rejection_closes_input_and_drains_a_blocked_sender_without_resetting_grace() -> Result<()> {
    // A zero-length header is immediately fatal. This sender checks stdin
    // for EOF before writing more than a pipe can hold and exiting normally.
    let reason = rejected_exchange(&start_frame()?, &[0; 4], Sender::AfterEof(1 << 20))?;
    assert_eq!(reason, "bad header");
    Ok(())
}

#[test]
fn a_final_log_can_exhaust_the_raw_budget_before_eof() -> Result<()> {
    use super::evidence::Traffic;
    use wharfie_app::host::MAX_BYTES;

    let start = start_frame()?;
    let attempt = start["attemptId"].as_str().unwrap();
    let done = canonical(&json!({"type":"completed","protocol":"wharfie.activity",
        "protocolVersion":1,"attemptId":attempt,"sequence":10,"result":0}));
    for left in [0, 1, done.len() - 1, done.len()] {
        let mut traffic = Traffic::default();
        for sequence in 1..=9 {
            let mut raw = canonical(&json!({"type":"log","protocol":"wharfie.activity",
                "protocolVersion":1,"attemptId":attempt,"sequence":sequence,
                "level":"info","message":"","fields":{}}));
            raw.resize(MAX_BYTES - if sequence == 9 { left } else { 0 }, b' ');
            let result = traffic.accept(attempt, &raw);
            if sequence == 9 && left < done.len() {
                assert_eq!(result.unwrap_err().to_string(), "no space for terminal");
            } else {
                result?;
            }
        }
        if left == done.len() {
            traffic.accept(attempt, &done)?;
        }
    }
    Ok(())
}

#[test]
fn full_wire_budget_is_independent_of_normalized_terminal_size() -> Result<()> {
    use super::evidence::decode;
    use wharfie_app::host::MAX_BYTES;

    let start = start_frame()?;
    let mut bytes = Vec::new();
    write(&mut bytes, &canonical(&start))?;
    let header = bytes.len();
    for sequence in 1..=8 {
        let mut log = json!({"type":"log","protocol":"wharfie.activity","protocolVersion":1,
            "attemptId":start["attemptId"],"sequence":sequence,"level":"info","message":"","fields":{}});
        log["message"] = json!("a".repeat(MAX_BYTES - canonical(&log).len()));
        write(&mut bytes, &canonical(&log))?;
    }
    let terminal = json!({"type":"completed","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":start["attemptId"],"sequence":9,"result":null});
    let result = format!("[{}\"\"]", "1e-5,".repeat(512));
    let text = terminal.to_string().replace("null", &result);
    let padding = "x".repeat(MAX_BYTES - text.len());
    let raw = text.replace("\"\"", &format!("\"{padding}\""));
    write(&mut bytes, raw.as_bytes())?;
    assert_eq!(bytes.len(), header + 9 * (MAX_BYTES + 4));
    let evidence = decode(&bytes)?;
    assert!(canonical(&evidence["terminal"]).len() > MAX_BYTES);
    // One additional small log is over the canonical cap, even though
    // replacing the terminal with it still fits the raw stdout budget.
    bytes.truncate(bytes.len() - MAX_BYTES - 4);
    let log = json!({"type":"log","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":start["attemptId"],"sequence":9,"level":"info","message":"","fields":{}});
    write(&mut bytes, &canonical(&log))?;
    let mut done = terminal;
    done["sequence"] = json!(10);
    write(&mut bytes, &canonical(&done))?;
    assert!(decode(&bytes).is_err());
    Ok(())
}
