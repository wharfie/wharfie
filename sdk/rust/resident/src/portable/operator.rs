use super::*;
use crate::ledger::portable::{self as store, root, root::Access};
use serde_json::json;
use std::{
    ffi::OsString,
    io::{self, Write},
    path::PathBuf,
};

const CONSENT: &str = "--confirm-sensitive-output";

enum Action<'a> {
    Start(&'a str, &'a str),
    Inspect(&'a str),
    Output(&'a str),
    Worker(Option<i64>),
    Drain(i64),
}

fn epoch(text: &str) -> Result<i64> {
    let epoch = text.parse::<i64>().context(Refusal::Usage)?;
    ensure!(
        (1..=codec::MAX as i64).contains(&epoch) && text == epoch.to_string(),
        Refusal::Usage
    );
    Ok(epoch)
}

fn parse<'a>(args: &'a [&'a str]) -> Result<Action<'a>> {
    Ok(match args {
        ["start", workflow, "--name", name, "--json", "--"]
            if codec::identifier(workflow) && codec::identifier(name) =>
        {
            Action::Start(workflow, name)
        }
        ["inspect", "--name", name, "--json"] if codec::identifier(name) => Action::Inspect(name),
        ["output", "--name", name, CONSENT, "--json"] if codec::identifier(name) => {
            Action::Output(name)
        }
        ["worker", "--slots", "1", "--json"] => Action::Worker(None),
        ["worker", "--slots", "1", "--takeover", e, "--json"] => Action::Worker(Some(epoch(e)?)),
        ["drain", "--epoch", e, "--json"] => Action::Drain(epoch(e)?),
        _ => bail!(Refusal::Usage),
    })
}

fn reply(kind: &str, mut doc: Value) -> Result<()> {
    doc["kind"] = json!(format!("wharfie.portable.{kind}"));
    doc["schemaVersion"] = json!(1);
    let limit = if kind == "output" {
        64 * 1024 * 1024
    } else {
        65536
    };
    let mut bytes = Vec::new();
    for unit in serde_json::to_string(&doc)?.encode_utf16() {
        if (32..=126).contains(&unit) {
            bytes.push(unit as u8);
        } else {
            write!(bytes, "\\u{unit:04x}")?;
        }
        ensure!(bytes.len() <= limit, Refusal::Integrity);
    }
    bytes.push(b'\n');
    let mut out = io::stdout().lock();
    out.write_all(&bytes)?;
    out.flush()?;
    Ok(())
}

pub(super) fn run(raw: &[OsString]) -> Result<()> {
    if raw.first().is_some_and(|s| s == "output") {
        ensure!(
            raw.get(3).is_some_and(|s| s == CONSENT)
                && raw
                    .iter()
                    .filter(|s| s.as_encoded_bytes().starts_with(b"--confirm"))
                    .count()
                    == 1
                && !raw[..3].iter().any(|s| s == "--"),
            Refusal::Consent
        );
    }
    // The mapper owns the suffix, even invalid UTF-8. Never repair a
    // lossy path into a different, admissible name.
    let (prefix, suffix) = if raw.first().is_some_and(|s| s == "start") && raw.len() >= 6 {
        raw.split_at(6)
    } else {
        (raw, &[][..])
    };
    let args = prefix
        .iter()
        .map(|s| s.to_str().context(Refusal::Usage))
        .collect::<Result<Vec<_>>>()?;
    let action = parse(&args)?;
    #[cfg(all(feature = "portable-test", debug_assertions))]
    super::control::init()?;
    let stage = Arc::new(Stage::resolve(true)?);
    let d = &stage.descriptor;
    let root = PathBuf::from(env::var_os("WHARFIE_DATA_ROOT").context(Refusal::Store)?);
    ensure!(root.is_absolute(), Refusal::Store);
    let directory = root::directory(&root);
    let app = Application {
        stage: stage.clone(),
        handoff: Arc::default(),
        workflow: match &action {
            Action::Start(id, ..) => id.to_string(),
            _ => String::new(),
        },
    };
    let existing = |access| root::open(&root, &d.id, access, false);
    match action {
        Action::Inspect(name) | Action::Output(name) => {
            let mut db = existing(Access::Query)?.context(Refusal::NotFound)?;
            let doc = store::read(&mut db, d, name, matches!(action, Action::Output(_)))?;
            reply(args[0], doc)?;
        }
        Action::Start(_, name) => {
            drop(existing(Access::Query)?);
            let Some(mapped) = suffix
                .iter()
                .map(|s| s.to_str().map(str::to_owned))
                .collect()
            else {
                d.definition(&app.workflow)?;
                guard::mapper(&stage, suffix).context(Refusal::Mapper)?;
                bail!(Refusal::Mapper);
            };
            let request = app.prepare(name, Start::Arguments(mapped))?;
            let mut db = root::submit(&root, &d.id, &request.run_id)?;
            let doc = store::admit(&mut db, d, name, request)?;
            reply("start", doc)?;
        }
        Action::Drain(epoch) => {
            let mut db = existing(Access::Writer)?.context(Refusal::Stale)?;
            store::drain(&mut db, epoch)?;
            reply("drain", json!({"epoch":epoch}))?;
        }
        Action::Worker(takeover) => {
            let runner = app.runner(&directory)?;
            let mut db = root::open(&root, &d.id, Access::Writer, takeover.is_none())?
                .context(Refusal::Stale)?;
            let worker = store::Worker::acquire(
                &mut db,
                stage.clone(),
                directory.join("attempts"),
                app.handoff.clone(),
                takeover,
            )?;
            reply("worker", json!({"epoch":worker.epoch()}))?;
            #[cfg(all(feature = "portable-test", debug_assertions))]
            worker.acknowledged()?;
            crate::scheduler::staged(&app, &directory, runner.as_ref(), &mut db, worker)?;
        }
    }
    #[cfg(all(feature = "portable-test", debug_assertions))]
    super::control::finish()?;
    Ok(())
}
