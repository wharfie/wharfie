//! Application settings. The manifest, revision, operator reports and queue
//! know names only. Resolve values in the process that will launch an activity.
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeSet, env, process::Command};

/// Required application settings in the embedded manifest. Only `pass` values
/// may appear in a generated service definition.
#[derive(Default, Deserialize)]
#[serde(try_from = "Value")]
pub struct Environment {
    pass: Vec<String>,
    secret: Vec<String>,
}

pub(crate) static EMPTY: Environment = Environment {
    pass: Vec::new(),
    secret: Vec::new(),
};

// Require an application namespace. In particular, neither HOME nor PATH is
// an application setting. Keep loader, runtime and supervisor controls out of
// both the activity environment and the service manager's worker environment.
fn allowed(name: &str) -> bool {
    const RESERVED: &[&str] = &[
        "WHARFIE",
        "LD",
        "DYLD",
        "GLIBC",
        "GCONV",
        "MALLOC",
        "LC",
        "TZ",
        "RUST",
        "RUSTC",
        "CARGO",
        "SQLITE",
        "BASH",
        "NODE",
        "PYTHON",
        "ASAN",
        "LSAN",
        "MSAN",
        "TSAN",
        "UBSAN",
        "XPC",
        "LAUNCH",
        "LAUNCHD",
        "SYSTEMD",
        "LISTEN",
        "NOTIFY",
        "WATCHDOG",
        "INVOCATION",
        "JOURNAL",
        "CREDENTIALS",
        "XDG",
        "DBUS",
        "OPENSSL",
        "SSL",
        "GIT",
    ];
    let Some((prefix, setting)) = name.split_once('_') else {
        return false;
    };
    name.len() <= 128
        && prefix.starts_with(|c: char| c.is_ascii_uppercase())
        && !setting.is_empty()
        && name
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        && !RESERVED.contains(&prefix)
}

impl TryFrom<Value> for Environment {
    type Error = anyhow::Error;

    fn try_from(value: Value) -> Result<Self> {
        let fields = value.as_object().context("expected environment object")?;
        ensure!(
            fields
                .keys()
                .all(|k| matches!(k.as_str(), "pass" | "secret")),
            "expected only environment.pass and environment.secret"
        );
        let mut seen = BTreeSet::new();
        let mut names = |key: &str| -> Result<Vec<String>> {
            let Some(list) = fields.get(key) else {
                return Ok(vec![]);
            };
            // Don't echo malformed declarations such as NAME=value.
            let list = list
                .as_array()
                .with_context(|| format!("expected environment.{key} array"))?;
            let mut names = Vec::new();
            for (index, item) in list.iter().enumerate() {
                let name = item.as_str().filter(|name| allowed(name)).with_context(|| {
                    format!("environment.{key}[{index}]: expected an application setting like MYAPP_HOME")
                })?;
                ensure!(seen.insert(name), "duplicate environment setting {name}");
                names.push(name.to_owned());
            }
            Ok(names)
        };
        let pass = names("pass")?;
        let secret = names("secret")?;
        ensure!(
            (1..=64).contains(&seen.len()),
            "expected 1 to 64 environment settings"
        );
        Ok(Self { pass, secret })
    }
}

// No Debug or serialization: these values include secrets.
pub(crate) struct Settings(Vec<(String, String)>);

impl Settings {
    pub(crate) fn apply(&self, command: &mut Command) {
        command.envs(self.0.iter().map(|(name, value)| (name, value)));
    }
}

fn required(name: &str) -> Result<String> {
    // VarError::NotUnicode contains the value. Never propagate it.
    env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .with_context(|| format!("set {name} to a nonempty UTF-8 value"))
}

impl Environment {
    fn names(&self) -> impl Iterator<Item = &String> {
        self.pass.iter().chain(&self.secret)
    }

    pub(crate) fn missing(&self) -> Vec<String> {
        self.names()
            .filter(|name| required(name).is_err())
            .cloned()
            .collect()
    }

    pub(crate) fn settings(&self) -> Result<Settings> {
        self.names()
            .map(|name| Ok((name.clone(), required(name)?)))
            .collect::<Result<_>>()
            .map(Settings)
    }

    pub(crate) fn plain(&self) -> impl Iterator<Item = Result<(&str, String)>> {
        self.pass
            .iter()
            .map(|name| Ok((name.as_str(), required(name)?)))
    }

    pub(crate) fn secrets(&self) -> &[String] {
        &self.secret
    }
}

#[cfg(test)]
mod tests {
    use crate::native::manifest::Manifest;
    use serde_json::{Value, json};

    #[test]
    fn only_distinct_application_setting_names_are_allowed() {
        let parse = |environment: Value| {
            let manifest = json!({
                "kind": "wharfie.native-app", "schemaVersion": 1,
                "app": {"id": "test"}, "environment": environment,
            });
            Manifest::parse(&manifest.to_string(), std::iter::empty())
        };
        for good in [
            json!({"pass":["MYAPP_HOME"]}),
            json!({"secret":["DB2_TOKEN"]}),
            json!({"pass":["MYAPP_HOME"],"secret":["MYAPP_TOKEN"]}),
        ] {
            assert!(parse(good).is_ok());
        }
        for bad in [
            Value::Null,
            json!({}),
            json!([["MYAPP_HOME"], ["MYAPP_TOKEN"]]),
            json!({"pass":null}),
            json!({"secret":"sentinel"}),
            json!({"secret":["MYAPP_TOKEN=sentinel"]}),
            json!({"secret":["MYAPP_TOKEN"],"sentinel":[]}),
            json!({"pass":["MYAPP_HOME", "MYAPP_HOME"]}),
            json!({"pass":["MYAPP_TOKEN"],"secret":["MYAPP_TOKEN"]}),
            json!({"secret":["MYAPP_TOKEN","MYAPP_TOKEN"]}),
            json!({"pass":(0..65).map(|n| format!("MYAPP_{n}")).collect::<Vec<_>>()}),
        ] {
            let error = parse(bad).err().expect("invalid declaration");
            assert!(!format!("{error:#}").contains("sentinel"));
        }
        for name in [
            "",
            "APP_",
            "a_setting",
            "1APP_DB",
            "A_Å",
            "APP_NAME\0",
            "A_B\n",
            "A_B=C",
            "A_B-C",
            "A_B C",
            "HOME",
            "PATH",
            "TMPDIR",
            "BASH_ENV",
            "WHARFIE_NATIVE_MODE",
            "WHARFIE_DATA_ROOT",
            "WHARFIE_WEBHOOK_TOKEN_COUNT",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "DYLD_INSERT_LIBRARIES",
            "GLIBC_TUNABLES",
            "GCONV_PATH",
            "RUST_BACKTRACE",
            "NODE_OPTIONS",
            "NOTIFY_SOCKET",
            "__CF_USER_TEXT_ENCODING",
            &"A_B".repeat(43),
        ] {
            for key in ["pass", "secret"] {
                assert!(parse(json!({(key):[name]})).is_err(), "{key}: {name:?}");
            }
        }
    }
}
