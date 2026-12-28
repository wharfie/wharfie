//! CLI dispatch for operational safety commands: `status`, `list`, `doctor`,
//! `prune`, `admission`, `backup`, and `restore`.
use crate::{
    ToolHealth, backup,
    host::Host,
    ledger::{self, Ledger, ListQuery},
    now_ms,
    operator::USAGE,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    process::ExitCode,
};

/// Handle operational safety subcommands. Returns `Ok(None)` when `args` belongs
/// to another command family in `operator.rs`.
pub(crate) fn try_dispatch(
    host: &dyn Host,
    root: &Path,
    args: &[String],
) -> Result<Option<ExitCode>> {
    let Some((command, rest)) = args.split_first() else {
        return Ok(None);
    };
    let identity = host.identity();
    match command.as_str() {
        "jobs" => {
            let after = match rest {
                [] => "",
                [flag, id] if flag == "--after" => id,
                _ => bail!("{USAGE}"),
            };
            println!("{}", Ledger::read_only(root)?.list_jobs(after)?);
            Ok(Some(ExitCode::SUCCESS))
        }
        "remove-job" => {
            let [flag, id] = rest else { bail!("{USAGE}") };
            ensure!(flag == "--id", "{USAGE}");
            let status = Ledger::open(root, false)?
                .remove_job_id(id)?
                .context("unknown runtime job")?;
            println!("{}", serde_json::to_string(&status)?);
            Ok(Some(ExitCode::SUCCESS))
        }
        "logs" => {
            println!("{}", ledger::logs::read(root, &identity, rest)?);
            Ok(Some(ExitCode::SUCCESS))
        }
        "status" => {
            parse_only_json_flag(rest)?;
            let report = ledger::inspect::operator_status(root, &identity, Some(host), now_ms()?)?;
            println!("{report}");
            Ok(Some(ExitCode::SUCCESS))
        }
        "list" => {
            let query = parse_list(rest)?;
            let page = ledger::inspect::list_runs(root, &identity, &query)?;
            println!("{page}");
            Ok(Some(ExitCode::SUCCESS))
        }
        "prune" => {
            let (age, dry_run) = parse_prune(rest)?;
            let mut db = if dry_run {
                Ledger::read_only(root)?
            } else {
                Ledger::open(root, false)?
            };
            let report = db.prune(now_ms()?.saturating_sub(age), dry_run)?;
            println!("{report}");
            Ok(Some(ExitCode::SUCCESS))
        }
        "doctor" => {
            let require_worker = parse_doctor(rest)?;
            let health = host.health(root);
            let (mut report, mut healthy) = ledger::inspect::doctor(
                root,
                &identity,
                Some(host),
                health,
                now_ms()?,
                require_worker,
            )?;
            let tools = host.tools(root, true);
            if !tools.iter().all(ToolHealth::ok) {
                healthy = false;
                report["healthy"] = json!(false);
                let issues = report["issues"].as_array_mut();
                issues
                    .context("missing issues")?
                    .push(json!("tool-not-ready"));
            }
            report["checks"]["tools"] = json!(tools);
            println!("{report}");
            Ok(Some(if healthy {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }))
        }
        "admission" => {
            let receipt = dispatch_admission(host, root, rest)?;
            println!("{receipt}");
            Ok(Some(ExitCode::SUCCESS))
        }
        "backup" => {
            let (file, confirm_stopped, confirm_sensitive) = parse_backup(rest)?;
            let receipt = backup::backup(
                root,
                &file,
                &identity,
                host.backup_sqlite(),
                confirm_stopped,
                confirm_sensitive,
            )?;
            println!("{receipt}");
            Ok(Some(ExitCode::SUCCESS))
        }
        "restore" => {
            let (file, manifest_sha256, confirm_source_fenced) = parse_restore(rest)?;
            let receipt = backup::restore(
                root,
                &file,
                &manifest_sha256,
                &identity,
                host.backup_sqlite(),
                confirm_source_fenced,
            )?;
            println!("{receipt}");
            Ok(Some(ExitCode::SUCCESS))
        }
        _ => Ok(None),
    }
}

fn parse_only_json_flag(args: &[String]) -> Result<()> {
    let mut saw_json = false;
    for arg in args {
        match arg.as_str() {
            "--json" if !saw_json => saw_json = true,
            _ => bail!("{USAGE}"),
        }
    }
    Ok(())
}

fn parse_list(args: &[String]) -> Result<ListQuery> {
    let mut query = ListQuery::default();
    let mut saw_limit = false;
    let mut saw_json = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--json" if !saw_json => {
                saw_json = true;
                index += 1;
            }
            "--limit" if !saw_limit && index + 1 < args.len() => {
                query.limit = args[index + 1]
                    .parse::<usize>()
                    .context("invalid --limit")?;
                saw_limit = true;
                index += 2;
            }
            "--cursor" if query.cursor.is_none() && index + 1 < args.len() => {
                query.cursor = Some(args[index + 1].clone());
                index += 2;
            }
            "--status" if query.status.is_none() && index + 1 < args.len() => {
                query.status = Some(args[index + 1].clone());
                index += 2;
            }
            "--revision" if query.revision.is_none() && index + 1 < args.len() => {
                query.revision = Some(args[index + 1].clone());
                index += 2;
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok(query)
}

fn parse_prune(args: &[String]) -> Result<(u64, bool)> {
    let (mut age, mut dry_run, mut json) = (None, false, false);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--older-than" if age.is_none() => {
                age = args
                    .next()
                    .and_then(|s| s.strip_suffix('d'))
                    .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|&days| days > 0)
                    .and_then(|days| days.checked_mul(86_400_000));
                ensure!(
                    age.is_some(),
                    "expected positive whole days, e.g. --older-than 30d"
                );
            }
            "--dry-run" if !dry_run => dry_run = true,
            "--json" if !json => json = true,
            _ => bail!("{USAGE}"),
        }
    }
    Ok((age.context("missing --older-than")?, dry_run))
}

#[test]
fn prune_requires_one_explicit_positive_age() {
    let parse = |args: &str| {
        parse_prune(
            &args
                .split_whitespace()
                .map(str::to_string)
                .collect::<Vec<_>>(),
        )
    };
    assert_eq!(
        parse("--dry-run --older-than 30d --json").unwrap(),
        (2_592_000_000, true)
    );
    for invalid in [
        "",
        "--older-than",
        "--older-than 0d",
        "--older-than 24h",
        "--older-than -1d",
        "--older-than 1d --older-than 2d",
        "--older-than 1d --dry-run --dry-run",
        "--older-than 1d --json --json",
        "--older-than 18446744073709551615d",
    ] {
        assert!(parse(invalid).is_err(), "{invalid}");
    }
}

/// Check the environment of this process, and nothing else. The caller has not
/// looked for a data root: a missing, foreign or damaged one can't matter.
/// Report names only.
pub(crate) fn check_environment(host: &dyn Host, args: &[String]) -> Result<ExitCode> {
    let mut saw_only = false;
    let mut saw_json = false;
    for arg in args {
        match arg.as_str() {
            "--environment-only" if !saw_only => saw_only = true,
            "--json" if !saw_json => saw_json = true,
            _ => bail!("{USAGE}"),
        }
    }
    let identity = host.identity();
    let missing = host.environment().missing();
    let healthy = missing.is_empty();
    println!(
        "{}",
        json!({
            "schemaVersion": 1,
            "kind": "wharfie.resident.environment",
            "authority": "none",
            "healthy": healthy,
            "issues": if healthy { vec![] } else { vec!["missing-environment"] },
            "appId": identity.app_id,
            "revisionId": identity.revision_id,
            "checks": {"missingEnvironment": missing},
        })
    );
    Ok(if healthy {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    })
}

fn parse_doctor(args: &[String]) -> Result<bool> {
    let mut require_worker = false;
    let mut saw_json = false;
    for arg in args {
        match arg.as_str() {
            "--require-worker" if !require_worker => require_worker = true,
            "--json" if !saw_json => saw_json = true,
            _ => bail!("{USAGE}"),
        }
    }
    Ok(require_worker)
}

fn parse_version_only(args: &[String]) -> Result<u64> {
    let mut version = None;
    let mut saw_json = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--json" if !saw_json => {
                saw_json = true;
                index += 1;
            }
            "--if-version" if version.is_none() && index + 1 < args.len() => {
                version = Some(
                    args[index + 1]
                        .parse::<u64>()
                        .context("expected nonnegative integer for --if-version")?,
                );
                index += 2;
            }
            _ => bail!("{USAGE}"),
        }
    }
    version.context("missing --if-version")
}

fn parse_handoff(args: &[String]) -> Result<(String, u64, Vec<String>)> {
    let mut from_revision = None;
    let mut version = None;
    let mut reset = Vec::new();
    let mut saw_json = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--json" if !saw_json => {
                saw_json = true;
                index += 1;
            }
            "--from-revision" if from_revision.is_none() && index + 1 < args.len() => {
                from_revision = Some(args[index + 1].clone());
                index += 2;
            }
            "--if-version" if version.is_none() && index + 1 < args.len() => {
                version = Some(
                    args[index + 1]
                        .parse::<u64>()
                        .context("expected nonnegative integer for --if-version")?,
                );
                index += 2;
            }
            // It takes every name up to the next option.
            "--reset-schedule" if reset.is_empty() => {
                let names = args[index + 1..].iter();
                reset = names
                    .take_while(|name| !name.starts_with("--"))
                    .cloned()
                    .collect();
                ensure!(!reset.is_empty(), "--reset-schedule names no schedule");
                index += 1 + reset.len();
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok((
        from_revision.context("missing --from-revision")?,
        version.context("missing --if-version")?,
        reset,
    ))
}

fn dispatch_admission(host: &dyn Host, root: &Path, args: &[String]) -> Result<serde_json::Value> {
    let Some((action, rest)) = args.split_first() else {
        bail!("{USAGE}");
    };
    match action.as_str() {
        "status" => {
            parse_only_json_flag(rest)?;
            let schedules = host.triggers()?.schedules;
            ledger::admission::host_status(root, host, &schedules, now_ms()?)
        }
        "pause" => {
            let version = parse_version_only(rest)?;
            Ledger::open(root, false)?.pause_admission(version)
        }
        "resume" => {
            let version = parse_version_only(rest)?;
            Ledger::open(root, false)?.resume_admission(version)
        }
        "handoff" => {
            let (from_revision, version, reset) = parse_handoff(rest)?;
            let schedules = host.triggers()?.schedules;
            let mut ledger = Ledger::open_for_handoff(root)?;
            ledger.take_over(Some(host), &from_revision, version, &schedules, &reset)
        }
        _ => bail!("{USAGE}"),
    }
}

fn parse_backup(args: &[String]) -> Result<(PathBuf, bool, bool)> {
    let mut file = None;
    let mut confirm_stopped = false;
    let mut confirm_sensitive = false;
    let mut saw_json = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--file" if file.is_none() && index + 1 < args.len() => {
                ensure!(!args[index + 1].is_empty(), "empty --file path");
                file = Some(PathBuf::from(&args[index + 1]));
                index += 2;
            }
            "--confirm-stopped" if !confirm_stopped => {
                confirm_stopped = true;
                index += 1;
            }
            "--confirm-sensitive-output" if !confirm_sensitive => {
                confirm_sensitive = true;
                index += 1;
            }
            "--json" if !saw_json => {
                saw_json = true;
                index += 1;
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok((
        file.context("missing --file PATH")?,
        confirm_stopped,
        confirm_sensitive,
    ))
}

fn parse_restore(args: &[String]) -> Result<(PathBuf, String, bool)> {
    let mut file = None;
    let mut sha256 = None;
    let mut confirm_source_fenced = false;
    let mut saw_json = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--file" if file.is_none() && index + 1 < args.len() => {
                ensure!(!args[index + 1].is_empty(), "empty --file path");
                file = Some(PathBuf::from(&args[index + 1]));
                index += 2;
            }
            "--manifest-sha256" if sha256.is_none() && index + 1 < args.len() => {
                sha256 = Some(args[index + 1].clone());
                index += 2;
            }
            "--confirm-source-fenced" if !confirm_source_fenced => {
                confirm_source_fenced = true;
                index += 1;
            }
            "--json" if !saw_json => {
                saw_json = true;
                index += 1;
            }
            _ => bail!("{USAGE}"),
        }
    }
    Ok((
        file.context("missing --file PATH")?,
        sha256.context("missing --manifest-sha256 SHA256")?,
        confirm_source_fenced,
    ))
}
