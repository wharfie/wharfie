//! The directory in a data root that holds an application's databases, locks
//! and transcripts. New stores use `wharfie/`. Earlier builds used `rust-demo/`,
//! and a store that is already there stays: its own executables look nowhere
//! else, so moving it would break a rollback.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// In the directory of the store.
pub(crate) const ATTEMPTS: &str = "attempts";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Layout {
    #[default]
    #[serde(rename = "rust-demo")]
    Legacy,
    #[serde(rename = "wharfie")]
    Current,
}

impl Layout {
    pub const ALL: [Self; 2] = [Self::Legacy, Self::Current];

    pub fn name(self) -> &'static str {
        match self {
            Self::Legacy => "rust-demo",
            Self::Current => "wharfie",
        }
    }

    pub fn is_legacy(&self) -> bool {
        *self == Self::Legacy
    }

    pub fn directory(self, root: &Path) -> PathBuf {
        root.join(self.name())
    }

    /// Where this application's store is, or where a new one belongs. Another
    /// application's store or a cached runtime in either directory says
    /// nothing about this one. Creates nothing. `root` must be canonical.
    pub fn find(root: &Path, app: &str) -> Result<Self> {
        let portable = root.join("portable-rust");
        ensure!(
            !exists(&portable.join("binding"))? && !exists(&portable.join("ledger"))?,
            "portable store: use its staged engine"
        );
        let legacy = Self::Legacy.directory(root);
        ensure!(
            !exists(&legacy.join("control.sqlite3"))?,
            "v1 experiment store: recover with its original binary or choose a new WHARFIE_DATA_ROOT"
        );
        match Self::ALL.map(|layout| holds(&layout.directory(root), app)) {
            [Ok(true), Ok(true)] => bail!(
                "both {} and {} hold stores of {app}, so nothing was opened. Stop every worker and \
                 producer, find out which one is current and move the other one's files out of \
                 WHARFIE_DATA_ROOT",
                legacy.display(),
                Self::Current.directory(root).display()
            ),
            [old, new] => {
                // Without an answer for both, a store could be overlooked.
                let (old, _) = (old?, new?);
                Ok(if old { Self::Legacy } else { Self::Current })
            }
        }
    }
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(error) => Err(error).with_context(|| format!("look for {}", path.display())),
    }
}

/// Application state without its ledger counts as well. An empty store must
/// never take its place.
fn holds(directory: &Path, app: &str) -> Result<bool> {
    // SQLite won't follow this link, but the store may well be behind it.
    ensure!(
        !directory.is_symlink(),
        "corrupt store directory in WHARFIE_DATA_ROOT: {} is a symbolic link",
        directory.display()
    );
    for kind in ["app", "state"] {
        if exists(&directory.join(format!("{kind}-{app}.sqlite3")))? {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Identity,
        ledger::{Ledger, database_path_for, inspect},
    };
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn app(id: &str) -> Identity {
        Identity {
            app_id: id.into(),
            revision_id: "revision".into(),
        }
    }

    fn create(root: &Path, id: &str) -> Result<Ledger> {
        Ledger::open_with_identity(root, true, app(id), true)
    }

    /// The names in a directory, without SQLite's own.
    fn names(directory: &Path) -> Result<Vec<String>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(directory)? {
            names.push(entry?.file_name().into_string().unwrap());
        }
        names.retain(|name| !name.ends_with("-journal"));
        names.sort();
        Ok(names)
    }

    #[test]
    fn a_portable_store_is_distinct_from_an_unrelated_file() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("portable-rust");
        fs::write(&path, "unrelated")?;
        create(root.path(), "words")?;
        assert_eq!(fs::read(&path)?, b"unrelated");
        fs::remove_file(&path)?;
        fs::create_dir(&path)?;
        fs::write(path.join("binding"), "partial")?;
        assert!(create(root.path(), "words").is_err());
        Ok(())
    }

    #[test]
    fn a_new_store_is_private_and_uses_the_current_name() -> Result<()> {
        let parent = tempfile::tempdir()?;
        let root = parent.path().join("new/root");
        assert!(inspect::open_read_only_app_for(&root, &app("words"))?.is_none());
        assert!(!root.exists());
        create(&root, "words")?;
        assert_eq!(names(&root)?, ["wharfie"]);
        assert_eq!(names(&root.join("wharfie"))?, ["app-words.sqlite3"]);
        for directory in [&root, &root.join("wharfie")] {
            assert_eq!(directory.metadata()?.permissions().mode() & 0o777, 0o700);
        }
        Ok(())
    }

    #[test]
    fn an_existing_store_stays_where_an_earlier_build_put_it() -> Result<()> {
        let root = tempfile::tempdir()?;
        create(root.path(), "old")?
            .0
            .execute("UPDATE authority SET epoch=41", [])?;
        fs::rename(root.path().join("wharfie"), root.path().join("rust-demo"))?;
        // Not even an empty directory of the current name may win over it.
        fs::create_dir(root.path().join("wharfie"))?;
        for write in [false, true] {
            let db = Ledger::open_with_identity(root.path(), write, app("old"), true)?;
            let epoch: i64 =
                db.0.query_row("SELECT epoch FROM authority", [], |row| row.get(0))?;
            assert_eq!(epoch, 41);
        }
        assert!(names(&root.path().join("wharfie"))?.is_empty());

        // Only this application's files decide. Its neighbor starts afresh.
        create(root.path(), "new")?;
        assert_eq!(names(&root.path().join("wharfie"))?, ["app-new.sqlite3"]);
        assert_eq!(names(&root.path().join("rust-demo"))?, ["app-old.sqlite3"]);
        for (id, directory) in [("old", "rust-demo"), ("new", "wharfie")] {
            let path = database_path_for(root.path(), id)?;
            assert_eq!(path.parent().unwrap().file_name().unwrap(), directory);
        }
        Ok(())
    }

    #[test]
    fn two_stores_of_one_application_are_refused_by_every_way_in() -> Result<()> {
        // Application state alone must not be left behind either.
        for kind in ["app", "state"] {
            let root = tempfile::tempdir()?;
            create(root.path(), "words")?;
            let legacy = root.path().join("rust-demo");
            fs::create_dir(&legacy)?;
            let other = legacy.join(format!("{kind}-words.sqlite3"));
            fs::write(&other, "other")?;
            let refused = |result: Result<()>| {
                let error = format!("{:#}", result.unwrap_err());
                assert!(
                    error.contains("both ") && error.contains("rust-demo"),
                    "{error}"
                );
                assert!(error.contains("move the other one's files out"), "{error}");
            };
            for write in [false, true] {
                refused(
                    Ledger::open_with_identity(root.path(), write, app("words"), true).map(|_| ()),
                );
            }
            refused(inspect::open_read_only_app_for(root.path(), &app("words")).map(|_| ()));
            refused(database_path_for(root.path(), "words").map(|_| ()));
            assert_eq!(fs::read(&other)?, b"other");
            // Another application in the same root is unaffected.
            create(root.path(), "neighbor")?;

            fs::remove_file(&other)?;
            create(root.path(), "words")?;
        }
        Ok(())
    }

    #[test]
    fn state_that_lost_its_ledger_is_never_hidden_by_an_empty_store() -> Result<()> {
        let root = tempfile::tempdir()?;
        let legacy = root.path().join("rust-demo");
        fs::create_dir(&legacy)?;
        fs::write(legacy.join("state-words.sqlite3"), "state")?;
        let path = database_path_for(root.path(), "words")?;
        assert_eq!(path, legacy.canonicalize()?.join("app-words.sqlite3"));
        Ok(())
    }

    #[test]
    fn a_directory_that_cannot_be_searched_is_an_error_not_an_absence() -> Result<()> {
        let elsewhere = tempfile::tempdir()?;
        create(elsewhere.path(), "words")?;
        for layout in Layout::ALL {
            let root = tempfile::tempdir()?;
            symlink(
                elsewhere.path().join("wharfie"),
                layout.directory(root.path()),
            )?;
            for write in [false, true] {
                let opened = Ledger::open_with_identity(root.path(), write, app("words"), true);
                let error = format!("{:#}", opened.err().unwrap());
                assert!(error.contains("symbolic link"), "{error}");
            }
            assert_eq!(names(root.path())?, [layout.name()]);
        }
        let root = tempfile::tempdir()?;
        fs::create_dir(root.path().join("rust-demo"))?;
        fs::write(root.path().join("rust-demo/control.sqlite3"), "")?;
        let error = create(root.path(), "words").err().unwrap();
        assert!(error.to_string().contains("v1 experiment store"), "{error}");
        assert_eq!(names(root.path())?, ["rust-demo"]);
        Ok(())
    }
}
