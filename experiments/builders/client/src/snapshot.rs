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

// The resident infers its target only when the app omits it.
#[derive(Deserialize)]
struct App {
    #[serde(default = "builder_target")]
    target: Target,
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Target {
    platform: String,
    architecture: String,
    libc: String,
}

fn builder_target() -> Target {
    Target {
        platform: "linux".into(),
        architecture: "x64".into(),
        libc: "glibc".into(),
    }
}

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

fn regular(dir: &File, name: &str, limit: usize) -> Result<(u32, Vec<u8>)> {
    let file = File::from(openat(dir, name, READ, Mode::empty())?);
    read_regular(file, limit)
}

fn read_regular(file: File, limit: usize) -> Result<(u32, Vec<u8>)> {
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.nlink() == 1
            && meta.mode() & 0o7000 == 0
            && meta.len() <= limit as u64,
        "unsafe or oversized input"
    );
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() == meta.len() as usize, "changed input size");
    Ok((meta.mode() & 0o777, bytes))
}

fn add_rules(builder: &mut GitignoreBuilder, rules: &[u8]) -> Result<()> {
    for line in std::str::from_utf8(rules)?
        .trim_start_matches('\u{feff}')
        .lines()
    {
        builder.add_line(None, line)?;
    }
    Ok(())
}

// Read only in-tree Git metadata. Never follow a gitdir pointer outside
// the source or run Git to discover ignore rules.
fn local_excludes(root: &File) -> rustix::io::Result<File> {
    let git = openat(root, ".git", READ | OFlags::DIRECTORY, Mode::empty())?;
    let info = openat(git, "info", READ | OFlags::DIRECTORY, Mode::empty())?;
    Ok(openat(info, "exclude", READ, Mode::empty())?.into())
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
                    && !name.contains('\\')
                    && !name.bytes().any(|b| b.is_ascii_control())
                    && lower.insert(name.to_ascii_lowercase()),
                "ambiguous input path"
            );
            ensure!(names.len() < 2048, "too many entries");
            names.insert(name.to_owned(), entry.file_type());
        }
        let mut builder = GitignoreBuilder::new(prefix.trim_end_matches('/'));
        if prefix.is_empty() && names.get(".git") == Some(&FileType::Directory) {
            match local_excludes(dir) {
                Ok(file) => add_rules(&mut builder, &read_regular(file, 65536)?.1)?,
                Err(rustix::io::Errno::NOENT) => (),
                Err(e) => return Err(e.into()),
            }
        }
        if names.contains_key(".gitignore") {
            let (_, rules) = regular(dir, ".gitignore", 65536)?;
            add_rules(&mut builder, &rules)?;
        }
        parents.push(builder.build()?);
        for (name, kind) in names {
            ensure!(
                self.manifest.files.len() + self.manifest.excluded.len() < 2048,
                "too many inputs"
            );
            let path = format!("{prefix}{name}");
            if matches!(
                name.to_ascii_lowercase().as_str(),
                ".cargo" | "rust-toolchain.toml" | "rust-toolchain" | "build.rs"
            ) && prefix.is_empty()
            {
                bail!("unsupported build or toolchain override");
            }
            let directory = kind == FileType::Directory;
            ensure!(
                directory || kind == FileType::RegularFile,
                "links and special files are not source"
            );
            let allowed = if prefix.is_empty() {
                matches!(name.as_str(), "Cargo.toml" | "Cargo.lock" | "src")
            } else {
                !name.starts_with('.')
                    && !name.eq_ignore_ascii_case("target")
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
                ensure!(name != "src", "expected source directory");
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
        let app: App =
            serde_json::from_slice(&self.blobs[&self.manifest.files["src/app.json"].sha256])
                .context("invalid app target")?;
        ensure!(
            app.target == builder_target(),
            "app target conflicts with builder"
        );
        let doc = self.toml("Cargo.toml")?;
        ensure!(
            doc.keys().all(|k| matches!(
                k.as_str(),
                "package" | "workspace" | "bin" | "features" | "dependencies"
            )),
            "unsupported manifest section"
        );
        ensure!(
            doc.get("workspace")
                .and_then(toml::Value::as_table)
                .is_some_and(|w| w.is_empty()),
            "expected standalone workspace"
        );
        let package = doc
            .get("package")
            .and_then(toml::Value::as_table)
            .context("missing package")?;
        ensure!(
            package.get("name").and_then(toml::Value::as_str) == Some("count-words")
                && package.get("version").is_some_and(toml::Value::is_str)
                && package.get("edition").is_none_or(toml::Value::is_str)
                && package.get("publish").is_none_or(toml::Value::is_bool)
                && package
                    .keys()
                    .all(|k| matches!(k.as_str(), "name" | "version" | "edition" | "publish")),
            "unsupported package"
        );
        // Compare parsed tables, not source text. This recipe supports one
        // dependency graph; don't try to emulate Cargo's resolver.
        let recipe = toml::toml! {
            [[bin]]
            name = "count-words"
            path = "src/main.rs"
            required-features = ["resident"]
            [features]
            resident = ["dep:wharfie-resident"]
            [dependencies]
            serde = { version = "1", features = ["derive"] }
            wharfie-app = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.19" }
            wharfie-resident = { git = "https://github.com/wharfie/wharfie.git", tag = "v0.0.19", optional = true }
        };
        ensure!(
            recipe
                .iter()
                .all(|(key, value)| doc.get(key) == Some(value)),
            "expected the pinned count-words resident recipe"
        );
        let lock = self.toml("Cargo.lock")?;
        ensure!(
            lock.get("version").and_then(toml::Value::as_integer) == Some(4),
            "expected v4 lock"
        );
        let packages = lock
            .get("package")
            .and_then(toml::Value::as_array)
            .context("missing locked dependencies")?;
        const SDK: &str = "git+https://github.com/wharfie/wharfie.git?tag=v0.0.19#f1c396428850b2c00190f431dba2e8acb0d7d942";
        const REGISTRY: &str = "registry+https://github.com/rust-lang/crates.io-index";
        let mut required =
            BTreeSet::from(["count-words", "serde", "wharfie-app", "wharfie-resident"]);
        for item in packages {
            let name = item
                .get("name")
                .and_then(toml::Value::as_str)
                .context("unnamed package")?;
            let source = item.get("source").and_then(toml::Value::as_str);
            let version = item
                .get("version")
                .and_then(toml::Value::as_str)
                .context("missing version")?;
            let valid = match name {
                "count-words" => {
                    item.get("source").is_none()
                        && item.get("version") == package.get("version")
                        && item.get("dependencies")
                            == Some(&toml::Value::from(vec![
                                "serde",
                                "wharfie-app",
                                "wharfie-resident",
                            ]))
                }
                "wharfie-app" | "wharfie-resident" => source == Some(SDK) && version == "0.1.0",
                "serde" => source == Some(REGISTRY) && version.starts_with("1."),
                _ => {
                    ensure!(source == Some(REGISTRY), "unexpected local or Git package");
                    continue;
                }
            };
            ensure!(valid && required.remove(name), "invalid locked dependency");
        }
        ensure!(required.is_empty(), "incomplete lock");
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
