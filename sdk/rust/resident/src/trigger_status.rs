//! `trigger-status`: its options, and what it prints for people.
use crate::{
    host::Host,
    ledger::{self, triggers::health::Limits},
    now_ms,
    operator::USAGE,
};
use anyhow::{Context, Result, bail, ensure};
use jiff::Timestamp;
use serde_json::{Value, json};
use std::{fmt::Write, path::Path, process::ExitCode};

/// Exit 2 if a schedule exceeds a threshold, as `doctor` does for an issue.
pub(crate) fn run(host: &dyn Host, root: &Path, args: &[String]) -> Result<ExitCode> {
    let (limits, human) = parse(args)?;
    let (mut status, healthy) = ledger::inspect::open_read_only_app_for(root, ledger::identity())?
        .context("missing control store")?
        .check_triggers(&limits, now_ms()?)?;
    // The inspector can be a candidate binary before a handoff.
    // Its rules aren't necessarily the ones that admitted past runs.
    status["inspectingRevisionId"] = json!(host.identity().revision_id);
    status["inspectingTimeZoneData"] = json!(jiff_tzdb::VERSION);
    if human {
        print!("{}", describe(&status)?);
    } else {
        println!("{status}");
    }
    Ok(if healthy {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    })
}

fn age(text: &str) -> Option<u64> {
    let unit = match text.chars().last()? {
        'm' => 60_000,
        'h' => 3_600_000,
        'd' => 86_400_000,
        _ => return None,
    };
    let count = &text[..text.len() - 1];
    let digits = count.bytes().all(|byte| byte.is_ascii_digit());
    let count: u64 = count.parse().ok().filter(|count| digits && *count > 0)?;
    count.checked_mul(unit)
}

fn parse(args: &[String]) -> Result<(Limits, bool)> {
    let mut limits = Limits::default();
    let mut human = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--human" if human.is_none() => human = Some(true),
            "--json" if human.is_none() => human = Some(false),
            "--schedule" if limits.schedule.is_none() => {
                limits.schedule = Some(args.next().context("--schedule names no schedule")?.into());
            }
            "--max-consecutive-failures" if limits.failures.is_none() => {
                let count = args.next().and_then(|text| text.parse().ok());
                limits.failures = count.filter(|count| *count > 0);
                ensure!(
                    limits.failures.is_some(),
                    "expected a positive whole number, e.g. --max-consecutive-failures 3"
                );
            }
            "--max-success-age" if limits.success_age_ms.is_none() => {
                limits.success_age_ms = args.next().and_then(|text| age(text));
                ensure!(
                    limits.success_age_ms.is_some(),
                    "expected positive whole minutes, hours or days, e.g. --max-success-age 24h"
                );
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok((limits, human.unwrap_or(false)))
}

fn time(value: &Value) -> Result<String> {
    let Some(at) = value.as_i64() else {
        return Ok("none".into());
    };
    // Whole seconds are enough here.
    let at = Timestamp::from_second(at.div_euclid(1000))?;
    Ok(at.to_string())
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// Every string here is an ID, a run's name or a word of Wharfie's.
fn describe(status: &Value) -> Result<String> {
    let mut out = String::new();
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let schedules = list(&status["schedules"]);
    if schedules.is_empty() {
        writeln!(out, "No worker has observed a schedule.")?;
    }
    for schedule in &schedules {
        let health = &schedule["health"];
        let coverage = &health["coverage"];
        let known = coverage["lastSuccessKnown"] == true;
        let paused = if health["paused"] == true {
            " (admission paused)"
        } else {
            ""
        };
        writeln!(
            out,
            "{}: {}{paused}",
            text(&schedule["scheduleId"]),
            text(&health["state"])
        )?;
        writeln!(out, "  last due:      {}", time(&health["lastDue"])?)?;
        let last = &health["lastTerminal"];
        if last.is_null() {
            writeln!(out, "  last result:   none")?;
        } else {
            let category = last["errorCategory"].as_str();
            let category = category.map(|category| format!(" ({category})"));
            writeln!(
                out,
                "  last result:   {}{} at {}, run {}",
                text(&last["status"]),
                category.unwrap_or_default(),
                time(&last["finishedAt"])?,
                text(&last["name"])
            )?;
        }
        let success = if known || !health["lastSuccess"].is_null() {
            time(&health["lastSuccess"])?
        } else {
            "unknown, because older runs were pruned".into()
        };
        writeln!(out, "  last success:  {success}")?;
        writeln!(
            out,
            "  failed in row: {}{}",
            health["consecutiveFailures"],
            if known { "" } else { " or more" }
        )?;
        let recent = &health["recent"];
        writeln!(
            out,
            "  recent runs:   {} ({} succeeded, {} failed, {} cancelled, {} uncertain, \
             {} retired, {} running); {} slots skipped",
            recent["runs"],
            recent["succeeded"],
            recent["failed"],
            recent["cancelled"],
            recent["uncertain"],
            recent["retiredUnknown"],
            recent["running"],
            recent["skippedSlots"]
        )?;
        let reasons = list(&coverage["reasons"]);
        let reasons: Vec<_> = reasons.iter().map(text).collect();
        let reasons = if reasons.is_empty() {
            String::new()
        } else {
            format!(" ({})", reasons.join(", "))
        };
        writeln!(
            out,
            "  history:       {}{reasons}",
            text(&coverage["status"])
        )?;
    }
    for webhook in list(&status["webhooks"]) {
        writeln!(
            out,
            "webhook {}: {} started, last at {}",
            text(&webhook["webhookId"]),
            webhook["started"],
            time(&webhook["latest"]["receivedAt"])?
        )?;
    }
    for issue in list(&status["check"]["issues"]) {
        writeln!(
            out,
            "ISSUE {}: {}",
            text(&issue["scheduleId"]),
            text(&issue["code"])
        )?;
    }
    if status["check"]["healthy"] == true {
        writeln!(out, "No schedule exceeds a threshold.")?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(args: &str) -> Result<(Limits, bool)> {
        parse(
            &args
                .split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn thresholds_are_positive_and_given_once() -> Result<()> {
        assert_eq!(parsed("")?, (Limits::default(), false));
        assert_eq!(parsed("--json")?, (Limits::default(), false));
        let limits = Limits {
            schedule: Some("nightly".into()),
            failures: Some(3),
            success_age_ms: Some(86_400_000),
        };
        let all = "--schedule nightly --max-consecutive-failures 3 --max-success-age 24h --human";
        assert_eq!(parsed(all)?, (limits, true));
        assert_eq!(age("90m"), Some(5_400_000));
        assert_eq!(age("7d"), age("168h"));
        for invalid in [
            "--schedule",
            "--human --json",
            "--json --json",
            "--max-consecutive-failures",
            "--max-consecutive-failures 0",
            "--max-consecutive-failures -1",
            "--max-consecutive-failures 1 --max-consecutive-failures 2",
            "--max-success-age 0h",
            "--max-success-age 24",
            "--max-success-age +1h",
            "--max-success-age h",
            "--max-success-age 1é",
            "--max-success-age 18446744073709551615d",
            "nightly",
        ] {
            assert!(parsed(invalid).is_err(), "{invalid}");
        }
        Ok(())
    }
}
