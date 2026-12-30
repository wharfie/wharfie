//! Good and bad handlers for the protocol tests in `sdk/rust/tests`.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Child, Command, ExitCode, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wharfie_app::{ActivityError, App, Context, Interruption, LogLevel};

type Reply<T = Value> = Result<T, ActivityError>;

/// An application's own error type.
enum Denied {
    Quota { limit: u32 },
    Interrupted(ActivityError),
}

impl From<ActivityError> for Denied {
    fn from(error: ActivityError) -> Self {
        Self::Interrupted(error)
    }
}

impl From<Denied> for ActivityError {
    fn from(error: Denied) -> Self {
        match error {
            Denied::Quota { limit } => {
                let mut error = Self::new("quota-exceeded", "Too many é.");
                error.name = "QuotaError".into();
                error.details.insert("limit".into(), limit.into());
                error
            }
            Denied::Interrupted(error) => error,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Typed {
    count: u32,
}

#[derive(Serialize)]
struct Flattened {
    id: u8,
    #[serde(flatten)]
    rest: BTreeMap<&'static str, u8>,
}

fn context(_: Value, ctx: &Context) -> Reply {
    let id = ctx.invocation();
    Ok(json!({
        "ids": [
            id.revision_id, id.activity_id, id.run_id,
            id.invocation_id, id.attempt_id, id.fencing_token
        ],
        "deadline": id.deadline_unix_ms,
        "debug": format!("{id:?}"),
        "metadata": ctx.caller_metadata(),
    }))
}

/// The recipe in the documentation of `Invocation`.
fn external_key(environment: String, ctx: &Context) -> Reply<String> {
    let id = ctx.invocation();
    let scope = ["guest", &environment];
    Ok(json!([scope, id.revision_id, id.run_id, id.invocation_id]).to_string())
}

fn denied(_: Value, ctx: &Context) -> Result<(), Denied> {
    ctx.checkpoint()?;
    Err(Denied::Quota { limit: 3 })
}

fn logs(_: Value, ctx: &Context) -> Reply<u8> {
    ctx.log(LogLevel::Trace, "one", ())?;
    ctx.log(LogLevel::Debug, "two", json!({"n": 0.1}))?;
    ctx.log(LogLevel::Info, "three\n\u{2028}\"", Typed { count: 3 })?;
    ctx.log(LogLevel::Warn, "", ())?;
    ctx.log(LogLevel::Error, "five", ())?;
    Ok(5)
}

/// Rejected entries must leave the stream and the sequence usable.
fn bad_logs(_: Value, ctx: &Context) -> Reply {
    let mut codes = Vec::new();
    for fields in [f64::NAN, f64::INFINITY, -0.0, 1e300] {
        codes.push(ctx.log(LogLevel::Info, "bad", BTreeMap::from([("n", fields)])));
    }
    codes.push(ctx.log(LogLevel::Info, "bad", "not an object"));
    codes.push(ctx.log(LogLevel::Info, &"x".repeat(1 << 20), ()));
    let tiny = BTreeMap::from([("n", vec![1e-6; 200_000])]);
    codes.push(ctx.log(LogLevel::Info, "bad", tiny));
    ctx.log(LogLevel::Info, "good", ())?;
    let codes = codes.into_iter().map(|result| result.unwrap_err().code);
    Ok(codes.collect())
}

fn many_logs(message_bytes: usize, ctx: &Context) -> Reply {
    let message = "x".repeat(message_bytes);
    let mut sent = 0;
    loop {
        match ctx.log(LogLevel::Info, &message, ()) {
            Ok(()) => sent += 1,
            Err(error) => return Ok(json!({"sent": sent, "code": error.code})),
        }
    }
}

/// Everything that usually writes to stdout, and a child that reads stdin.
fn noisy(_: Value, ctx: &Context) -> Reply {
    println!("secret line");
    print!("secret without newline");
    let child = Command::new("/bin/sh")
        .args(["-c", "echo secret child; cat; exit 3"])
        .status();
    ctx.log(LogLevel::Info, "after noise", ())?;
    print!("secret at exit");
    Ok(json!(child.ok().and_then(|status| status.code())))
}

/// Let a child read the inherited stdin before waiting for a cancellation.
fn child_reads(input: Value, ctx: &Context) -> Reply<()> {
    ctx.log(LogLevel::Info, "before the child", ())?;
    let child = Command::new("/bin/cat").stdout(Stdio::piped()).spawn();
    let output = child.and_then(Child::wait_with_output).expect("cat");
    eprintln!("child read {} bytes", output.stdout.len());
    cooperative(input, ctx)
}

/// A child left behind must not hold the host's pipe open.
fn orphan(_: Value, _: &Context) -> Reply<u32> {
    let child = Command::new("/bin/sleep").arg("5").spawn();
    Ok(child.expect("sleep").id())
}

/// Report what the handler saw, although the host only sees the terminal.
fn wait(_: Value, ctx: &Context) -> Option<Interruption> {
    _ = ctx.log(LogLevel::Info, "waiting", ());
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(20) {
        if let Some(interruption) = ctx.interruption() {
            eprintln!("saw {interruption:?}");
            return Some(interruption);
        }
        thread::sleep(Duration::from_millis(1));
    }
    None
}

fn cooperative(input: Value, ctx: &Context) -> Reply<()> {
    wait(input, ctx);
    ctx.checkpoint()
}

/// Return success although interrupted.
fn stubborn(input: Value, ctx: &Context) -> Reply<&'static str> {
    wait(input, ctx);
    assert!(ctx.log(LogLevel::Info, "too late", ()).is_err());
    Ok("done anyway")
}

/// Finish without ever looking, once the test has created the file `release`.
fn oblivious(release: Option<PathBuf>, ctx: &Context) -> Reply<&'static str> {
    eprintln!("handler ran");
    ctx.log(LogLevel::Info, "waiting", ())?;
    let started = Instant::now();
    while release.as_ref().is_some_and(|file| !file.exists()) {
        assert!(started.elapsed() < Duration::from_secs(20), "not released");
        thread::sleep(Duration::from_millis(1));
    }
    Ok("finished")
}

fn panics(_: Value, ctx: &Context) -> Reply<()> {
    ctx.log(LogLevel::Info, "before", ())?;
    panic!("secret panic");
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preflight {
    logs: usize,
    result: (String, usize, usize),
}

/// Ask whether a result fits, and then return it whatever the answer is.
fn preflight(input: Preflight, ctx: &Context) -> Reply<String> {
    let (unit, count, padding) = input.result;
    let result = unit.repeat(count) + &"x".repeat(padding);
    for _ in 0..input.logs {
        ctx.log(LogLevel::Info, "before", ())?;
    }
    eprintln!("fits: {}", ctx.result_fits(&result));
    Ok(result)
}

/// Bind an activity to one result, whatever its input.
fn returns<T: Serialize>(result: T) -> impl FnOnce(Value, &Context) -> Reply<T> {
    |_, _| Ok(result)
}

fn bad_error(kind: String, _: &Context) -> Reply<()> {
    let mut error = ActivityError::new("valid-code", "message");
    match kind.as_str() {
        "code" => error.code = "Not A Code".into(),
        "name" => error.name = "x".repeat(513),
        "details" => _ = error.details.insert("n".into(), json!(-0.0)),
        _ => error.message = "x".repeat(1 << 20),
    }
    Err(error)
}

fn exits(_: Value, _: &Context) -> Result<(), ActivityError> {
    std::process::exit(0);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EffectPut {
    effect_id: String,
    key: String,
    value: Value,
    log: Option<String>,
}

fn effect_put(entries: Vec<EffectPut>, ctx: &Context) -> Reply {
    let available = ctx.effects().is_available();
    let mut results = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Some(message) = entry.log {
            ctx.log(LogLevel::Info, &message, ())?;
        }
        let outcome = ctx.effects().application_state_put_if_absent(
            &entry.effect_id,
            &entry.key,
            entry.value,
        )?;
        results.push(outcome.inserted);
    }
    Ok(json!({"available": available, "results": results}))
}

#[derive(Deserialize)]
struct Budget {
    logs: Vec<usize>,
    id: String,
    result: usize,
}

fn effect_budget(input: Budget, ctx: &Context) -> Reply<String> {
    for size in input.logs {
        ctx.log(LogLevel::Info, &"x".repeat(size), ())?;
    }
    ctx.effects()
        .application_state_put_if_absent(&input.id, "key", true)?;
    // Only a short reply might leave room for this log.
    let _ = ctx.log(LogLevel::Info, "after", ());
    let result = "x".repeat(input.result);
    assert!(ctx.result_fits(&result));
    Ok(result)
}

fn effect_catch(entry: EffectPut, ctx: &Context) -> Reply {
    let available = ctx.effects().is_available();
    match ctx
        .effects()
        .application_state_put_if_absent(&entry.effect_id, &entry.key, entry.value)
    {
        Ok(outcome) => Ok(json!({
            "available": available,
            "ok": true,
            "inserted": outcome.inserted,
        })),
        Err(error) => Ok(json!({
            "available": available,
            "ok": false,
            "code": error.code,
            "name": error.name,
            "message": error.message,
            "details": error.details,
        })),
    }
}

fn effect_unopted(_: Value, ctx: &Context) -> Reply {
    let available = ctx.effects().is_available();
    let error = ctx
        .effects()
        .application_state_put_if_absent("put-0", "k", "v")
        .unwrap_err();
    Ok(json!({"available": available, "code": error.code, "name": error.name}))
}

fn effect_bad_requests(_: Value, ctx: &Context) -> Reply {
    let mut codes = Vec::new();
    let effects = ctx.effects();
    codes.push(effects.application_state_put_if_absent("", "k", 1));
    codes.push(effects.application_state_put_if_absent(&"e".repeat(513), "k", 1));
    codes.push(effects.application_state_put_if_absent("e1", "", 1));
    codes.push(effects.application_state_put_if_absent("e2", &"é".repeat(257), 1));
    codes.push(effects.application_state_put_if_absent("e3", "k", f64::NAN));
    codes.push(effects.application_state_put_if_absent("e4", "k", -0.0));
    codes.push(effects.application_state_put_if_absent("e5", "k", 1_u64 << 53));
    codes.push(effects.application_state_put_if_absent(
        "e6",
        "k",
        Flattened {
            id: 1,
            rest: BTreeMap::from([("id", 2)]),
        },
    ));
    let mut deep = json!(true);
    for _ in 0..65 {
        deep = json!([deep]);
    }
    codes.push(effects.application_state_put_if_absent("e7", "k", deep));
    codes.push(effects.application_state_put_if_absent("e8", "k", "x".repeat(256 * 1024)));

    let mut depth64 = json!(true);
    for _ in 0..64 {
        depth64 = json!([depth64]);
    }
    let good = effects.application_state_put_if_absent("good", "ok", depth64)?;
    let dup = effects.application_state_put_if_absent("good", "other", 1);
    let codes: Vec<_> = codes
        .into_iter()
        .map(|result| result.unwrap_err().code)
        .collect();
    Ok(json!({
        "codes": codes,
        "inserted": good.inserted,
        "dupCode": dup.unwrap_err().code,
    }))
}

fn effect_many(_: Value, ctx: &Context) -> Reply {
    let mut sent = 0;
    let mut limit_code = String::new();
    for index in 0..17 {
        match ctx.effects().application_state_put_if_absent(
            &format!("put-{index}"),
            &format!("k-{index}"),
            index,
        ) {
            Ok(_) => sent += 1,
            Err(error) => {
                limit_code = error.code;
                break;
            }
        }
    }
    Ok(json!({"sent": sent, "code": limit_code}))
}

fn effect_stubborn(_: Value, ctx: &Context) -> Reply<&'static str> {
    let _ = ctx
        .effects()
        .application_state_put_if_absent("put-0", "k", "v");
    Ok("done anyway")
}

/// The first argument selects a mapping, so that arguments pass through too.
fn map(args: Vec<OsString>) -> Reply {
    println!("secret line");
    let args = args.into_iter().map(OsString::into_string);
    let args: Vec<_> = args.collect::<Result<_, _>>().expect("UTF-8");
    match args.first().map(String::as_str) {
        Some("--fail") => Err(ActivityError::new("invalid-arguments", "Usage: guest")),
        Some("--panic") => panic!("secret panic"),
        Some("--unsafe") => Ok(json!(u64::MAX)),
        Some("--large") => Ok(json!("x".repeat(1 << 20))),
        _ => Ok(json!({"args": args})),
    }
}

fn main() -> ExitCode {
    let large = |bytes| "x".repeat(bytes);
    App::new()
        .cli(|args| {
            println!("{args:?}");
            ExitCode::from(7)
        })
        .mapper(map)
        .activity("echo", |input: Value, _| Ok::<_, ActivityError>(input))
        .activity("typed", |input: Typed, _| Ok::<_, ActivityError>(input))
        .activity("context", context)
        .activity("external-key", external_key)
        .activity("preflight", preflight)
        .activity("denied", denied)
        .activity("logs", logs)
        .activity("bad-logs", bad_logs)
        .activity("many-logs", many_logs)
        .activity("noisy", noisy)
        .activity("child-reads", child_reads)
        .activity("orphan", orphan)
        .activity("cooperative", cooperative)
        .activity("stubborn", stubborn)
        .activity("oblivious", oblivious)
        .activity("panics", panics)
        .activity("exits", exits)
        .activity("effect-unopted", effect_unopted)
        .activity_with_effects("effect-put", effect_put)
        .activity_with_effects("effect-budget", effect_budget)
        .activity_with_effects("effect-catch", effect_catch)
        .activity_with_effects("effect-bad-requests", effect_bad_requests)
        .activity_with_effects("effect-many", effect_many)
        .activity_with_effects("effect-stubborn", effect_stubborn)
        .activity("bad-error", bad_error)
        .activity("nan", returns([Some(f32::NAN)]))
        .activity("negative-zero", returns(-0.0))
        .activity("unsafe-integer", returns(1_u64 << 53))
        .activity("large-float", returns(1e20))
        .activity(
            "duplicate",
            returns(Flattened {
                id: 1,
                rest: BTreeMap::from([("id", 2)]),
            }),
        )
        .activity("large", returns(large(1 << 20)))
        .activity("large-frame", returns(large((1 << 20) - 20)))
        .activity("tiny-numbers", returns(vec![1e-6; 200_000]))
        .activity(
            "numbers",
            returns((1.0, 1e-7, 0.1_f32, 5e-324, -9007199254740991_i64)),
        )
        .run()
}
