//! A custom transport: one CLI invocation batches several dictionary lookups.
//! Run with `hello unknown hello`, then `wharfie usage --since 1h --json`.
use std::{process::ExitCode, time::Instant};
use wharfie_app::App;
use wharfie_resident::usage::{Outcome, Recorder, Sample, Signal};

fn main() -> ExitCode {
    let app = App::new().cli(|words| {
        let usage = Recorder::open(&["lookup"]);
        for word in words {
            let start = Instant::now();
            let translations: &[&str] = match word.to_str() {
                Some("hello") => &["bonjour", "salut"],
                Some("goodbye") => &["au revoir"],
                _ => &[],
            };
            let reply = serde_json::to_string(translations).unwrap();
            let mut sample = Sample::new(Outcome::Success);
            sample.service = Some(start.elapsed());
            sample.input_bytes = Some(word.len());
            sample.output_bytes = Some(reply.len());
            sample.signal = Some(if translations.is_empty() {
                Signal::Empty
            } else {
                Signal::Nonempty
            });
            usage.record("lookup", sample);
            println!("{reply}");
        }
    });
    wharfie_resident::run(
        app,
        r#"{"kind":"wharfie.native-app","schemaVersion":1,"app":{"id":"dictionary"}}"#,
    )
}
