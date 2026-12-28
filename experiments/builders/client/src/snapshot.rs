use crate::digest;
use anyhow::{Context, Result, bail, ensure};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rustix::fs::{Dir, FileType, Mode, OFlags, open, openat};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
    os::unix::fs::MetadataExt,
    path::Path,
};

#[derive(Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    files: BTreeMap<String, Entry>,
    excluded: BTreeSet<String>,
    bytes: usize,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Entry {
    sha256: String,
    mode: u32,
    size: usize,
}

pub struct Snapshot {
    pub manifest: Manifest,
    pub blobs: BTreeMap<String, Vec<u8>>,
}

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

fn regular(dir: &File, name: &str, limit: usize) -> Result<(u32, Vec<u8>)> {
    let file = File::from(openat(dir, name, READ, Mode::empty())?);
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1 && meta.len() <= limit as u64,
        "unsafe or oversized input"
    );
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() == meta.len() as usize, "changed input size");
    Ok((meta.mode() & 0o777, bytes))
}

impl Snapshot {
    fn walk(
        &mut self,
        dir: &File,
        prefix: &str,
        parents: &mut Vec<Gitignore>,
        limit: usize,
    ) -> Result<()> {
        ensure!(prefix.len() <= 512 && parents.len() < 32, "deep input tree");
        let mut names = BTreeMap::new();
        let mut lower = BTreeSet::new();
        for entry in Dir::read_from(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_str()?;
            if matches!(name, "." | "..") {
                continue;
            }
            ensure!(
                name.is_ascii()
                    && !name.contains(['\\', '\r', '\n'])
                    && lower.insert(name.to_ascii_lowercase()),
                "ambiguous input path"
            );
            ensure!(names.len() < 2048, "too many entries");
            names.insert(name.to_owned(), entry.file_type());
        }
        let mut builder = GitignoreBuilder::new(prefix.trim_end_matches('/'));
        if names.contains_key(".gitignore") {
            let (_, rules) = regular(dir, ".gitignore", 65536)?;
            for line in std::str::from_utf8(&rules)?.lines() {
                builder.add_line(None, line)?;
            }
        }
        parents.push(builder.build()?);
        for (name, kind) in names {
            ensure!(
                self.manifest.files.len() + self.manifest.excluded.len() < 2048,
                "too many inputs"
            );
            let path = format!("{prefix}{name}");
            if matches!(
                name.as_str(),
                ".cargo" | "rust-toolchain.toml" | "rust-toolchain" | "build.rs"
            ) && prefix.is_empty()
            {
                bail!("unsupported build or toolchain override");
            }
            let directory = kind == FileType::Directory;
            let allowed = if prefix.is_empty() {
                matches!(name.as_str(), "Cargo.toml" | "Cargo.lock" | "src")
            } else {
                !name.starts_with('.')
                    && name != "target"
                    && (directory || name.ends_with(".rs") || path == "src/app.json")
            };
            if !allowed
                || parents
                    .iter()
                    .rev()
                    .find_map(|rules| {
                        let m = rules.matched(&path, directory);
                        (!m.is_none()).then(|| m.is_ignore())
                    })
                    .unwrap_or(false)
            {
                self.manifest.excluded.insert(path);
                continue;
            }
            if directory {
                ensure!(!prefix.is_empty() || name == "src", "expected regular file");
                let sub = File::from(openat(
                    dir,
                    name.as_str(),
                    READ | OFlags::DIRECTORY,
                    Mode::empty(),
                )?);
                self.walk(&sub, &format!("{path}/"), parents, limit)?;
            } else {
                ensure!(
                    kind == FileType::RegularFile && name != "src",
                    "links and special files are not source"
                );
                let (mode, bytes) = regular(
                    dir,
                    &name,
                    (limit - self.manifest.bytes).min(4 * 1024 * 1024),
                )?;
                let sha256 = digest(&bytes);
                self.manifest.bytes += bytes.len();
                self.manifest.files.insert(
                    path,
                    Entry {
                        sha256: sha256.clone(),
                        mode,
                        size: bytes.len(),
                    },
                );
                self.blobs.insert(sha256, bytes);
            }
        }
        parents.pop();
        Ok(())
    }

    fn toml(&self, path: &str) -> Result<toml::Table> {
        let file = self
            .manifest
            .files
            .get(path)
            .context("missing manifest or lock")?;
        std::str::from_utf8(&self.blobs[&file.sha256])?
            .parse()
            .context("invalid Cargo input")
    }

    fn validate(&self) -> Result<()> {
        for path in ["src/main.rs", "src/app.json"] {
            ensure!(self.manifest.files.contains_key(path), "missing {path}");
        }
        let doc = self.toml("Cargo.toml")?;
        ensure!(
            doc.keys().all(|k| matches!(
                k.as_str(),
                "package" | "workspace" | "bin" | "features" | "dependencies"
            )),
            "unsupported manifest section"
        );
        if let Some(w) = doc.get("workspace") {
            ensure!(
                w.as_table().is_some_and(|v| v.is_empty()),
                "workspace override"
            );
        }
        let package = doc
            .get("package")
            .and_then(toml::Value::as_table)
            .context("missing package")?;
        ensure!(
            package.get("name").and_then(toml::Value::as_str) == Some("count-words")
                && package
                    .keys()
                    .all(|k| matches!(k.as_str(), "name" | "version" | "edition" | "publish")),
            "unsupported package"
        );
        let bins = doc
            .get("bin")
            .and_then(toml::Value::as_array)
            .context("expected resident binary")?;
        ensure!(
            bins.len() == 1
                && bins[0].get("name").and_then(toml::Value::as_str) == Some("count-words")
                && bins[0].get("path").and_then(toml::Value::as_str) == Some("src/main.rs"),
            "wrong binary"
        );
        let deps = doc
            .get("dependencies")
            .and_then(toml::Value::as_table)
            .context("missing dependencies")?;
        let git = "https://github.com/wharfie/wharfie.git";
        for (name, dep) in deps {
            if let Some(fields) = dep.as_table() {
                ensure!(
                    fields.keys().all(|k| matches!(
                        k.as_str(),
                        "version" | "features" | "optional" | "default-features" | "git" | "tag"
                    )),
                    "unsupported dependency source"
                );
            }
            if matches!(name.as_str(), "wharfie-app" | "wharfie-resident") {
                ensure!(
                    dep.get("git").and_then(toml::Value::as_str) == Some(git)
                        && dep.get("tag").and_then(toml::Value::as_str) == Some("v0.0.19"),
                    "unsupported SDK source"
                );
            } else {
                ensure!(dep.get("git").is_none(), "unsupported git source");
            }
        }
        let lock = self.toml("Cargo.lock")?;
        let packages = lock
            .get("package")
            .and_then(toml::Value::as_array)
            .context("missing locked dependencies")?;
        for item in packages {
            if let Some(source) = item.get("source") {
                ensure!(
                    matches!(
                        source.as_str(),
                        Some(
                            "registry+https://github.com/rust-lang/crates.io-index"
                                | "git+https://github.com/wharfie/wharfie.git?tag=v0.0.19#f1c396428850b2c00190f431dba2e8acb0d7d942"
                        )
                    ),
                    "unknown locked source"
                );
            }
        }
        for name in ["wharfie-app", "wharfie-resident"] {
            ensure!(
                deps.contains_key(name)
                    && packages
                        .iter()
                        .any(
                            |item| item.get("name").and_then(toml::Value::as_str) == Some(name)
                                && item
                                    .get("source")
                                    .and_then(toml::Value::as_str)
                                    .is_some_and(|s| s.starts_with("git+"))
                        ),
                "missing SDK pin"
            );
        }
        Ok(())
    }
}

pub fn capture(root: &Path, limit: usize) -> Result<Snapshot> {
    let mut snapshot = Snapshot {
        manifest: Manifest {
            files: BTreeMap::new(),
            excluded: BTreeSet::new(),
            bytes: 0,
        },
        blobs: BTreeMap::new(),
    };
    let dir = File::from(open(root, READ | OFlags::DIRECTORY, Mode::empty())?);
    snapshot.walk(&dir, "", &mut Vec::new(), limit)?;
    snapshot.validate()?;
    Ok(snapshot)
}
