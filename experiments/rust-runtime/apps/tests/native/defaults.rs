//! The options of `Resident`: a data root of the application's own, and
//! operator arguments that it changes by default.
use super::support::{Resident, wait};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

const APP: &str = env!("CARGO_BIN_EXE_defaults");
const STORE: &str = "wharfie/app-defaults.sqlite3";

/// A home directory, and nothing else in the environment.
struct Home(tempfile::TempDir);

impl Home {
    fn new() -> Result<Self> {
        Ok(Self(tempfile::tempdir()?))
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(APP);
        command
            .env_clear()
            .env("DEFAULTS_HOME", self.0.path())
            .current_dir(self.0.path())
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn text(&self, args: &[&str]) -> Result<String> {
        text(self.command(args).output()?)
    }

    fn json(&self, args: &[&str]) -> Result<Value> {
        Ok(serde_json::from_str(&self.text(args)?)?)
    }

    fn empty(&self) -> Result<bool> {
        Ok(fs::read_dir(self.0.path())?.next().is_none())
    }
}

fn text(output: Output) -> Result<String> {
    ensure!(output.status.success(), "{output:?}");
    Ok(String::from_utf8(output.stdout)?)
}

fn refusal(output: Output) -> Result<String> {
    ensure!(output.status.code() == Some(1), "{output:?}");
    ensure!(output.stdout.is_empty(), "{output:?}");
    Ok(String::from_utf8(output.stderr)?)
}

#[test]
fn a_mapped_run_can_print_only_its_result_by_default() -> Result<()> {
    let home = Home::new()?;
    let root = home.path("data");
    // Nothing after the separator is the operator's, whatever it looks like.
    let args = ["--result-only", "run", "--name", "x", "--", "wharfie"];
    let result = json!({"args": args, "root": root});
    let mapped = [&["wharfie", "run", "--name", "mapped", "--"][..], &args].concat();
    let explicit = [
        &["wharfie", "run", "--name", "mapped", "--result-only", "--"][..],
        &args,
    ]
    .concat();
    // Completion and replay, with and without the explicit option.
    for command in [&mapped, &mapped, &explicit] {
        assert_eq!(home.text(command)?, format!("{result}\n"));
    }
    let summary = home.json(&["wharfie", "output", "--name", "mapped"])?;
    assert_eq!(summary["status"], "COMPLETED");
    assert_eq!(summary["output"], result);

    // Raw requests keep the summary unless they ask otherwise.
    let raw = |name: &'static str, kind: &'static str| {
        [
            "wharfie", "run", "--name", name, kind, "echo", "--input", "7",
        ]
    };
    for (name, kind) in [("workflow", "--workflow"), ("activity", "--activity")] {
        let summary = home.json(&raw(name, kind))?;
        assert_eq!(summary["status"], "COMPLETED", "{summary}");
        assert_eq!(summary["output"], 7);
        let mut only = raw(name, kind).to_vec();
        only.insert(4, "--result-only");
        assert_eq!(home.text(&only)?, "7\n");
    }
    let queued = home.json(&["wharfie", "start", "--name", "queued", "--", "a"])?;
    assert_eq!(queued["status"], "READY");
    Ok(())
}

#[test]
fn a_default_option_keeps_failures_off_stdout_and_every_check() -> Result<()> {
    let home = Home::new()?;
    let run = ["wharfie", "run", "--name", "failed", "--", "refuse"];
    for _ in 0..2 {
        let stderr = refusal(home.command(&run).output()?)?;
        assert!(stderr.contains("run status: FAILED"), "{stderr}");
    }
    let changed = ["wharfie", "run", "--name", "failed", "--", "other"];
    let stderr = refusal(home.command(&changed).output()?)?;
    assert!(stderr.contains("conflicts"), "{stderr}");

    // What the application returns is checked like what an operator typed.
    for args in [
        &["wharfie"][..],
        &["wharfie", "run"],
        &["wharfie", "run", "--name", "", "--", "a"],
        &[
            "wharfie",
            "run",
            "--name",
            "a",
            "--result-only",
            "--result-only",
            "--",
        ],
        &["wharfie", "run", "--name", "a", "--unknown", "--"],
    ] {
        let stderr = refusal(home.command(args).output()?)?;
        assert!(stderr.contains("<app> wharfie run --name NAME"), "{stderr}");
    }
    assert!(
        home.json(&["wharfie", "list"])?["items"]
            .as_array()
            .unwrap()
            .len()
            == 1
    );

    // The ordinary CLI sees the same words, but they aren't an operator's.
    let words = ["run", "--name", "a", "--", "wharfie"];
    assert_eq!(home.json(&words)?, json!(words));
    Ok(())
}

#[test]
fn every_way_in_agrees_on_the_default_data_root_and_a_setting_wins() -> Result<()> {
    let home = Home::new()?;
    let data = home.path("data");
    let job = |command: &mut Command| -> Result<Value> {
        Ok(serde_json::from_str(&text(command.output()?)?)?)
    };
    let cli = job(&mut home.command(&["job", "one"]))?;
    assert!(data.join(STORE).is_file());
    // An empty setting is no setting.
    let mut empty = home.command(&["job", "one"]);
    assert_eq!(job(empty.env("WHARFIE_DATA_ROOT", ""))?, cli);
    let jobs = home.json(&["wharfie", "jobs"])?;
    assert_eq!(jobs["items"][0]["id"], cli["id"]);

    // An activity finds the same store without any setting. The mapper is told
    // which root was chosen, even if the setting is there but empty.
    let plan = ["wharfie", "run", "--name", "plan", "--activity", "plan"];
    let plan = home.json(&[&plan[..], &["--input", r#""two""#]].concat())?;
    let mut start = home.command(&["wharfie", "start", "--name", "mapped", "--", "a"]);
    text(start.env("WHARFIE_DATA_ROOT", "").output()?)?;
    let mut worker = Resident(home.command(&["wharfie", "worker"]).spawn()?);
    let planned = format!("{}-1-1", plan["output"].as_str().context("job ID")?);
    for (name, expected) in [
        ("mapped", json!({"args": ["a"], "root": data})),
        (&planned, Value::Null),
    ] {
        let args = ["wharfie", "output", "--name", name];
        wait(|| Ok(home.command(&args).output()?.status.success()))?;
        assert_eq!(home.json(&args)?["output"], expected);
    }
    let epoch = home.json(&["wharfie", "worker-status"])?["epoch"].to_string();
    home.text(&["wharfie", "worker-stop", "--epoch", &epoch])?;
    ensure!(worker.exit()?.success(), "worker did not drain");

    // A setting wins, even if the default isn't available.
    let set = home.path("set");
    let elsewhere = |args: &[&str]| -> Result<String> {
        let mut command = home.command(args);
        command.env_remove("DEFAULTS_HOME");
        text(command.env("WHARFIE_DATA_ROOT", &set).output()?)
    };
    elsewhere(&["job", "three"])?;
    assert!(set.join(STORE).is_file());
    let run = ["wharfie", "run", "--name", "only-here", "--", "a"];
    let result = json!({"args": ["a"], "root": set});
    assert_eq!(elsewhere(&run)?, format!("{result}\n"));
    assert!(elsewhere(&["wharfie", "list"])?.contains("only-here"));
    assert!(!home.text(&["wharfie", "list"])?.contains("only-here"));
    Ok(())
}

#[test]
fn a_missing_data_root_names_the_setting_and_why_there_is_no_default() -> Result<()> {
    let home = Home::new()?;
    for args in [
        &["job", "one"][..],
        &["wharfie", "status"],
        &["wharfie", "run", "--name", "a", "--", "b"],
        &["wharfie", "service", "launch-agent"],
        &["wharfie", "service", "install"],
    ] {
        for setting in [None, Some("")] {
            let mut command = home.command(args);
            command.env_remove("DEFAULTS_HOME");
            if let Some(value) = setting {
                command.env("WHARFIE_DATA_ROOT", value);
            }
            let stderr = refusal(command.output()?)?;
            assert!(stderr.contains("set WHARFIE_DATA_ROOT"), "{stderr}");
            assert!(stderr.contains("DEFAULTS_HOME is not set"), "{stderr}");
            assert!(!stderr.contains("<app> wharfie"), "{stderr}");
        }
        // A default is only as good as any other path.
        let mut relative = home.command(args);
        let stderr = refusal(relative.env("DEFAULTS_HOME", "relative").output()?)?;
        assert!(stderr.contains("not absolute"), "{stderr}");
    }
    // Neither help nor the ordinary CLI needs one.
    let mut help = home.command(&["wharfie", "--help"]);
    assert!(text(help.env_remove("DEFAULTS_HOME").output()?)?.contains("WHARFIE_DATA_ROOT"));
    let mut plain = home.command(&["hello"]);
    text(plain.env_remove("DEFAULTS_HOME").output()?)?;
    ensure!(home.empty()?, "something was created");
    Ok(())
}

/// The environment and arguments of a generated launchd job.
fn launch_agent(definition: &str) -> Result<(String, Vec<String>)> {
    let after = |text: &str| -> Option<(String, String)> {
        let (value, rest) = text.split_once("<string>")?.1.split_once("</string>")?;
        Some((value.into(), rest.into()))
    };
    let root = definition.split_once("<key>WHARFIE_DATA_ROOT</key>");
    let (root, _) = after(root.context("no data root")?.1).context("no value")?;
    let arguments = definition.split_once("<key>ProgramArguments</key>");
    let arguments = arguments.context("no arguments")?.1.split_once("</array>");
    let mut rest = arguments.context("no array")?.0.to_owned();
    let mut words = Vec::new();
    while let Some((word, next)) = after(&rest) {
        words.push(word);
        rest = next;
    }
    Ok((root, words))
}

#[test]
fn a_service_keeps_the_root_it_was_generated_with() -> Result<()> {
    let home = Home::new()?;
    let missing = refusal(home.command(&["wharfie", "service", "unit"]).output()?)?;
    let data = home.path("data");
    let named = data.to_str().context("UTF-8")?;
    assert!(missing.contains("create a private data root") && missing.contains(named));

    home.text(&["wharfie", "start", "--name", "work", "--", "a"])?;
    let canonical = data.canonicalize()?;
    let unit = home.text(&["wharfie", "service", "unit"])?;
    let line = format!(
        "Environment=\"WHARFIE_DATA_ROOT={}\"\n",
        canonical.display()
    );
    assert!(unit.contains(&line), "{unit}");
    let (root, words) = launch_agent(&home.text(&["wharfie", "service", "launch-agent"])?)?;
    assert_eq!(Path::new(&root), canonical);

    // The service manager has neither the operator's home nor its default.
    let mut service = Command::new(&words[0]);
    service
        .env_clear()
        .env("WHARFIE_DATA_ROOT", root)
        .args(&words[1..]);
    let mut service = Resident(service.stdout(Stdio::null()).spawn()?);
    let output = ["wharfie", "output", "--name", "work"];
    wait(|| Ok(home.command(&output).output()?.status.success()))?;
    let doctor = home.json(&["wharfie", "doctor", "--require-worker"])?;
    assert_eq!(doctor["recorded"]["managedWorkerActive"], true);
    let epoch = doctor["recorded"]["epoch"].to_string();
    home.text(&["wharfie", "worker-stop", "--epoch", &epoch])?;
    ensure!(service.exit()?.success(), "service did not drain");
    Ok(())
}
