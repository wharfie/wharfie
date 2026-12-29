//! Application settings. The manifest, revision, operator reports and queue
//! know names only. Resolve values in the process that will launch an activity.
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::BTreeSet,
    env::{self, VarError},
    process::Command,
};

/// Application settings in the embedded manifest. `pass` and `secret` are
/// required to run an activity. An `optional` setting stays absent unless it
/// is set. A generated service definition may hold `pass` and `optional`
/// values, but never a `secret`.
#[derive(Default, Deserialize)]
#[serde(try_from = "Value")]
pub struct Environment {
    pass: Vec<String>,
    optional: Vec<String>,
    secret: Vec<String>,
}

pub(crate) static EMPTY: Environment = Environment {
    pass: Vec::new(),
    optional: Vec::new(),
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
                .all(|k| matches!(k.as_str(), "pass" | "optional" | "secret")),
            "expected only environment.pass, environment.optional and environment.secret"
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
        let optional = names("optional")?;
        let secret = names("secret")?;
        ensure!(
            (1..=64).contains(&seen.len()),
            "expected 1 to 64 environment settings"
        );
        Ok(Self {
            pass,
            optional,
            secret,
        })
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

/// Only an unset variable is absent. Dropping a broken value instead would run
/// the activity with a default that nobody chose.
fn optional(name: &str) -> Result<Option<String>> {
    match env::var(name) {
        Err(VarError::NotPresent) => Ok(None),
        Ok(value) if !value.is_empty() => Ok(Some(value)),
        _ => bail!("unset {name} or set it to a nonempty UTF-8 value"),
    }
}

impl Environment {
    /// Names of the settings that keep an activity from running here: a
    /// required one without a usable value, or an optional one that is set to
    /// an unusable value.
    pub(crate) fn missing(&self) -> Vec<String> {
        let needed = self.pass.iter().chain(&self.secret);
        needed
            .filter(|name| required(name).is_err())
            .chain(self.optional.iter().filter(|name| optional(name).is_err()))
            .cloned()
            .collect()
    }

    pub(crate) fn settings(&self) -> Result<Settings> {
        let secrets = self.secret.iter();
        self.plain()
            .chain(secrets.map(|name| Ok((name.as_str(), required(name)?))))
            .map(|setting| setting.map(|(name, value)| (name.to_owned(), value)))
            .collect::<Result<_>>()
            .map(Settings)
    }

    /// Everything that a service definition may hold.
    pub(crate) fn plain(&self) -> impl Iterator<Item = Result<(&str, String)>> {
        let needed = self.pass.iter();
        needed
            .map(|name| Ok((name.as_str(), required(name)?)))
            .chain(self.optional.iter().filter_map(|name| {
                let value = optional(name).transpose()?;
                Some(value.map(|value| (name.as_str(), value)))
            }))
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
            json!({"optional":["MYAPP_MODE"]}),
            json!({"pass":["MYAPP_HOME"],"optional":["MYAPP_MODE"],"secret":["MYAPP_TOKEN"]}),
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
            json!({"optional":null}),
            json!({"optional":[]}),
            json!({"optional":"sentinel"}),
            json!({"optional":{"MYAPP_MODE":"sentinel"}}),
            json!({"optional":["MYAPP_MODE=sentinel"]}),
            json!({"optional":["MYAPP_MODE","MYAPP_MODE"]}),
            json!({"pass":["MYAPP_MODE"],"optional":["MYAPP_MODE"]}),
            json!({"optional":["MYAPP_MODE"],"secret":["MYAPP_MODE"]}),
            json!({
                "pass": (0..32).map(|n| format!("MYAPP_{n}")).collect::<Vec<_>>(),
                "optional": (32..65).map(|n| format!("MYAPP_{n}")).collect::<Vec<_>>(),
            }),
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
            for key in ["pass", "optional", "secret"] {
                assert!(parse(json!({(key):[name]})).is_err(), "{key}: {name:?}");
            }
        }
    }
}
