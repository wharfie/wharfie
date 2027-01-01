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
