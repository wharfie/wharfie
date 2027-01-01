//! Optional private observations, never part of a request or a result.
//! Each invocation runs on one thread. Keep only fixed labels and counters.
use super::{store::Job, wire};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    env,
    io::Write,
    path::Path,
    time::Instant,
};

const LIMIT: usize = 1024;

struct Trace {
    start: Instant,
    spans: Vec<(&'static str, u64, u64)>,
    inspections: u64,
    sent: u64,
    received: u64,
    truncated: bool,
}

thread_local! {
    static TRACE: RefCell<Option<Trace>> = const { RefCell::new(None) };
}

pub fn begin() {
    if env::var_os("WHARFIE_BUILDER_TIMING").as_deref() == Some("1".as_ref()) {
        TRACE.set(Some(Trace {
            start: Instant::now(),
            spans: Vec::new(),
            inspections: 0,
            sent: 0,
            received: 0,
            truncated: false,
        }));
    }
}

pub fn span(label: &'static str, start: Instant) {
    TRACE.with_borrow_mut(|slot| {
        if let Some(t) = slot {
            if t.spans.len() < LIMIT {
                t.spans.push((
                    label,
                    start.duration_since(t.start).as_micros() as u64,
                    t.start.elapsed().as_micros() as u64,
                ));
            } else {
                t.truncated = true;
            }
        }
    });
}

pub fn exchange(op: &str, start: Instant) {
    let label = match op {
        "submit" => "submit",
        "inspect" => "inspect",
        _ => "cancel",
    };
    if label == "inspect" {
        TRACE.with_borrow_mut(|slot| {
            if let Some(t) = slot {
                t.inspections += 1;
            }
        });
    }
    span(label, start);
}

pub fn bytes(sent: usize, received: usize) {
    TRACE.with_borrow_mut(|slot| {
        if let Some(t) = slot {
            t.sent += sent as u64;
            t.received += received as u64;
        }
    });
}

fn usage(who: libc::c_int) -> Option<(i64, i64)> {
    let mut data = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // SAFETY: getrusage initializes the supplied structure on success.
    let r = unsafe {
        if libc::getrusage(who, data.as_mut_ptr()) != 0 {
            return None;
        }
        data.assume_init()
    };
    let us = |v: libc::timeval| v.tv_sec * 1_000_000 + i64::from(v.tv_usec);
    let scale = if cfg!(target_os = "macos") { 1 } else { 1024 };
    Some((us(r.ru_utime) + us(r.ru_stime), r.ru_maxrss * scale))
}

fn finish(path: &Path, mut value: Value) -> Result<()> {
    let Some(t) = TRACE.take() else { return Ok(()) };
    value["kind"] = json!("wharfie.builder.native-timing");
    value["schemaVersion"] = json!(1);
    value["elapsedUs"] = json!(t.start.elapsed().as_micros() as u64);
    value["spans"] = json!(t.spans);
    value["truncated"] = json!(t.truncated);
    value["inspections"] = json!(t.inspections);
    value["sentBytes"] = json!(t.sent);
    value["receivedBytes"] = json!(t.received);
    if let (Some((own, rss)), Some((children, peak))) =
        (usage(libc::RUSAGE_SELF), usage(libc::RUSAGE_CHILDREN))
    {
        value["cpuUs"] = json!(own + children);
        value["childCpuUs"] = json!(children);
        value["maxRssBytes"] = json!(rss.max(peak));
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    file.write_all(&serde_json::to_vec(&value)?)?;
    file.persist(path)?;
    Ok(())
}

pub fn job(job: &Job, action: &str, new: bool, result: &Value) {
    if !TRACE.with_borrow(Option::is_some) || job.plan.project.is_none() {
        return;
    }
    let op = if action == "check" && !new { "retry" } else { action };
    let cfg = &job.record.registration.config;
    let receipt = result.get("check").map(|v| crate::digest(v.to_string().as_bytes()));
    // Bind a single intended error without collecting paths or compiler text.
    let diagnostic = match result["diagnostics"].as_array().map(Vec::as_slice) {
        Some([item]) => {
            let location = json!([item["code"], item["path"], item["line"]]);
            Some(crate::digest(location.to_string().as_bytes()))
        }
        _ => None,
    };
    let _ = finish(&job.path.join(format!("timing-{op}.json")), json!({
        "operation":op, "submission":job.record.submission, "attempt":result["attempt"],
        "requestDigest":job.record.digest, "planDigest":job.record.plan_digest,
        "sourceDigest":wire::source(&job.plan).ok(), "registrationDigest":job.record.registration.digest().ok(),
        "placement":cfg.placement, "slots":cfg.slots, "image":cfg.profile.image, "seed":cfg.seed,
        "loopback":cfg.host.starts_with("127.") || cfg.host == "localhost",
        "project":cfg.project, "receiptDigest":receipt, "diagnosticDigest":diagnostic,
        "exitCode":result["exitCode"]
    }));
}

pub fn plan(state: &Path, value: &Value) {
    if !TRACE.with_borrow(Option::is_some) || value["host"]["schemaVersion"] != 2 {
        return;
    }
    let digest = value["digest"].as_str().unwrap();
    let _ = finish(&state.join(format!("timing-plan-{digest}.json")), json!({
        "operation":"plan", "planDigest":digest, "requestDigest":value["requestDigest"],
        "sourceDigest":value["sourceDigest"], "registrationDigest":value["registrationDigest"]
    }));
}
