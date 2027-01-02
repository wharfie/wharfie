//! What the SDK kit doesn't check about `declare`.
use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::Value;

const MAX_BYTES: usize = 1024 * 1024;

fn declare(args: &[&str], changes: &str) -> Output {
    let mut program = Command::new(env!("CARGO_BIN_EXE_declare"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // This fails if the program refuses its arguments first.
    let mut stdin = program.stdin.take().unwrap();
    _ = stdin.write_all(changes.as_bytes());
    drop(stdin);
    program.wait_with_output().unwrap()
}

#[track_caller]
fn refuses(args: &[&str], changes: &str) {
    let output = declare(args, changes);
    assert_eq!(output.status.code(), Some(64));
    assert!(output.stdout.is_empty());
}

#[test]
fn the_only_argument_is_a_profile() {
    let wrong: [&[&str]; 4] = [&[], &["m2"], &["m1", "extra"], &["local", "extra"]];
    for args in wrong {
        refuses(args, "{}");
    }
}

#[test]
fn every_written_member_reaches_the_sdk() {
    let renamed = declare(&["m1"], r#"{"\u0061ppId":"other"}"#);
    let descriptor: Value = serde_json::from_slice(&renamed.stdout).unwrap();
    assert_eq!(descriptor["contract"]["appId"], "other");

    for repeated in [
        r#"{"appId":"other","appId":"other"}"#,
        r#"{"appId":"other","\u0061ppId":"other"}"#,
        r#"{"\u0061ppId":"other","\u0061ppId":"other"}"#,
    ] {
        refuses(&["m1"], repeated);
    }
}

/// Replace the workflows with one step that receives this JSON.
fn literal(value: &str) -> String {
    let input = format!(r#"{{"kind":"literal","value":{value}}}"#);
    let step = format!(r#"{{"id":"a","kind":"activity","activity":"go","input":{input}}}"#);
    format!(r#"{{"activities":["go"],"workflows":{{"main":{{"steps":[{step}]}}}}}}"#)
}

#[test]
fn everything_printed_fits_in_one_mebibyte() {
    let text = |length: usize| literal(&format!("\"{}\"", "x".repeat(length)));
    // Each `1e-3,` is a byte longer when it is printed as `0.001,`.
    let growing = literal(&format!("[{}0]", "1e-3,".repeat(200_000)));
    assert!(growing.len() < MAX_BYTES - 1024);
    for profile in ["m1", "local"] {
        let room = MAX_BYTES - declare(&[profile], &text(0)).stdout.len();
        let largest = declare(&[profile], &text(room));
        assert_eq!(largest.stdout.len(), MAX_BYTES);
        refuses(&[profile], &text(room + 1));
        refuses(&[profile], &growing);
    }
}
