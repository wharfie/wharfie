//! The one rule for choosing a data root: a nonempty setting wins, then the
//! application's own default. Nothing here creates a directory.
use anyhow::{Context, Result, ensure};
use std::{env, ffi::OsString, path::PathBuf, sync::Arc};

pub(crate) const SETTING: &str = "WHARFIE_DATA_ROOT";

/// Computed only when it is needed, because `main` also runs in activities,
/// which don't have the operator's environment.
pub(crate) type Default = Arc<dyn Fn() -> Result<PathBuf> + Send + Sync>;

pub(crate) fn setting() -> Option<PathBuf> {
    nonempty(env::var_os(SETTING))
}

fn nonempty(value: Option<OsString>) -> Option<PathBuf> {
    value.filter(|value| !value.is_empty()).map(PathBuf::from)
}

pub(crate) fn resolve(default: impl FnOnce() -> Result<Option<PathBuf>>) -> Result<PathBuf> {
    choose(setting(), default)
}

fn choose(
    setting: Option<PathBuf>,
    default: impl FnOnce() -> Result<Option<PathBuf>>,
) -> Result<PathBuf> {
    if let Some(root) = setting {
        return Ok(root);
    }
    let root = default()
        .context("set WHARFIE_DATA_ROOT, because this application's default is not available")?
        .context("set WHARFIE_DATA_ROOT to a private directory for this application's data")?;
    // Otherwise each caller's directory would have a store of its own.
    ensure!(
        root.is_absolute(),
        "set WHARFIE_DATA_ROOT, because this application's default is not absolute: {root:?}"
    );
    Ok(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_nonempty_setting_wins_without_computing_the_default() -> Result<()> {
        let set = |value: &str| nonempty(Some(value.into()));
        let root = choose(set("relative/root"), || unreachable!())?;
        assert_eq!(root, PathBuf::from("relative/root"));
        for unset in [None, set("")] {
            let root = choose(unset, || Ok(Some("/default".into())))?;
            assert_eq!(root, PathBuf::from("/default"));
        }
        Ok(())
    }

    #[test]
    fn a_missing_root_names_the_setting_and_the_reason() {
        let error = |default| format!("{:#}", choose(None, || default).unwrap_err());
        let missing = error(Ok(None));
        assert!(missing.contains("set WHARFIE_DATA_ROOT to a private"));
        let failed = error(Err(anyhow::anyhow!("no home directory")));
        assert!(failed.contains("set WHARFIE_DATA_ROOT") && failed.contains("no home directory"));
        for relative in ["", "relative"] {
            let refused = error(Ok(Some(relative.into())));
            assert!(refused.contains("not absolute"), "{refused}");
        }
    }
}
