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

#[test]
fn live_and_retained_traffic_require_exact_levels_and_order() -> Result<()> {
    use super::evidence::{Traffic, decode};
    let d = Descriptor::new(FIXTURE)?;
    let request = d.request("check", "check", Value::Null)?;
    let Step::Activity {
        invocation_id,
        attempt_id,
        ..
    } = &request.steps[0]
    else {
        panic!()
    };
    let start = json!({"type":"start","protocol":"wharfie.activity","protocolVersion":1,
        "attemptId":attempt_id,"invocationId":invocation_id,"activityId":"capture",
        "runId":request.run_id,"revisionId":request.revision_id,"fencingToken":"one",
        "caller":{"metadata":{}},"input":null});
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
    for (key, value) in [
        ("level", json!({"info":null})),
        ("level", json!("unknown")),
        ("sequence", json!(2)),
        ("protocolVersion", json!(2)),
        ("attemptId", json!("other")),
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
