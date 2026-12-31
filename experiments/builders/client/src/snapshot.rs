use crate::digest;
use anyhow::{Context, Result, bail, ensure};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rustix::fs::{Dir, FileType, Mode, OFlags, open, openat};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

// Fixed selectors, never paths or patterns from the registration. Include
// the trailing slash so e.g. dispatcher/src-private cannot match.
#[derive(Clone, Copy)]
struct Layout {
    modules: &'static str,
    asset: &'static str,
}

const COUNT_WORDS: Layout = Layout {
    modules: "src/",
    asset: "src/app.json",
};
const MARGINAL: Layout = Layout {
    modules: "dispatcher/src/",
    asset: "dispatcher/crew.example.json",
};

impl Layout {
    fn selects(self, path: &str, name: &str, directory: bool) -> Result<bool> {
        if matches!(path, "Cargo.toml" | "Cargo.lock") || path == self.asset {
            ensure!(!directory, "expected regular file: {path}");
            return Ok(true);
        }
        // Above the module tree descend only into its exact ancestors.
        // In particular dispatcher/ itself is not a source directory.
        if !path.starts_with(self.modules) {
            let ancestor = self
                .modules
                .strip_prefix(path)
                .is_some_and(|s| s.starts_with('/'));
            ensure!(!ancestor || directory, "expected source directory: {path}");
            return Ok(ancestor);
        }
        Ok(!name.starts_with('.')
            && !credential(&name.to_ascii_lowercase())
            && (directory || name.ends_with(".rs")))
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub(crate) files: BTreeMap<String, Entry>,
    excluded: BTreeSet<String>,
    bytes: usize,
}

impl Manifest {
    // Bind changes to the exclusion list without disclosing private filenames.
    pub fn redact_exclusions(&mut self) -> BTreeSet<String> {
        let hash = digest(&serde_json::to_vec(&self.excluded).unwrap());
        std::mem::replace(&mut self.excluded, BTreeSet::from([hash]))
    }

    // Refuse selected source that the receiver would refuse. Excluded paths
    // are never transferred, so this rule does not apply to them.
    pub fn dispatchable(&self) -> Result<()> {
        self.check_paths(COUNT_WORDS)
    }

    fn check_paths(&self, layout: Layout) -> Result<()> {
        for path in self.files.keys() {
            ensure!(
                dispatch_path(path, layout),
                "unsupported source path for dispatch; use only letters, digits, _ and - \
                 in directory names and before .rs: {path}"
            );
        }
        Ok(())
    }

    // Also usable after settlement, when the blobs have been pruned.
    pub fn registered(&self, manifest: &str, lock: &str) -> Result<()> {
        self.check_paths(MARGINAL)?;
        for (path, pin) in [("Cargo.toml", manifest), ("Cargo.lock", lock)] {
            ensure!(
                self.files
                    .get(path)
                    .is_some_and(|entry| entry.sha256 == pin),
                "missing or changed registered {path}"
            );
        }
        for path in ["dispatcher/src/main.rs", MARGINAL.asset] {
            ensure!(self.files.contains_key(path), "missing {path}");
        }
        Ok(())
    }
}

// Keep this equal to the source path rule in ../../worker.py (snapshot).
fn dispatch_path(path: &str, layout: Layout) -> bool {
    if matches!(path, "Cargo.toml" | "Cargo.lock") || path == layout.asset {
        return true;
    }
    let valid = |name: &str, limit: usize| {
        (1..=limit).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    };
    let Some(module) = path
        .strip_prefix(layout.modules)
        .and_then(|p| p.strip_suffix(".rs"))
    else {
        return false;
    };
    let mut parts = module.split('/');
    path.rfind('/').is_some_and(|parent| parent < 512)
        && path.matches('/').count() < 32
        && parts.next_back().is_some_and(|stem| valid(stem, 252))
        && parts.all(|directory| valid(directory, 255))
}

#[derive(Serialize, Deserialize, PartialEq)]
pub(crate) struct Entry {
    pub(crate) sha256: String,
    mode: u32,
    pub(crate) size: usize,
}

pub struct Snapshot {
    layout: Layout,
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

fn local_excludes(git: &File) -> rustix::io::Result<File> {
    let info = openat(git, "info", READ | OFlags::DIRECTORY, Mode::empty())?;
    Ok(openat(info, "exclude", READ, Mode::empty())?.into())
}

fn optional_rules(builder: &mut GitignoreBuilder, file: rustix::io::Result<File>) -> Result<()> {
    match file {
        Ok(file) => add_rules(builder, &read_regular(file, 65536)?.1),
        Err(rustix::io::Errno::NOENT) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

fn ignored(rules: &[Gitignore], path: &Path, directory: bool) -> bool {
    rules
        .iter()
        .rev()
        .find_map(|rules| {
            let m = rules.matched(path, directory);
            (!m.is_none()).then(|| m.is_ignore())
        })
        .unwrap_or(false)
}

// Apply global, repository and ancestor rules in order. Never run Git or
// follow a checkout-controlled gitdir/commondir pointer into the user's home.
fn outer_rules(root: &Path) -> Result<Vec<Gitignore>> {
    let mut rules = Vec::new();
    for top in root.ancestors() {
        let path = top.join(".git");
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let git = if meta.is_dir() {
            path
        } else {
            ensure!(meta.is_file(), "unsupported Git metadata");
            let common = PathBuf::from(
                std::env::var_os("WHARFIE_BUILDER_GIT_COMMON_DIR")
                    .context("set WHARFIE_BUILDER_GIT_COMMON_DIR for linked worktrees")?,
            );
            ensure!(
                common.is_absolute(),
                "expected an absolute Git common directory"
            );
            common
        };
        let mut builder = GitignoreBuilder::new(top);
        if let Some(global) = ignore::gitignore::gitconfig_excludes_path() {
            ensure!(global.is_absolute(), "unsupported relative global excludes");
            optional_rules(
                &mut builder,
                open(global, READ, Mode::empty()).map(File::from),
            )?;
        }
        let git = File::from(open(git, READ | OFlags::DIRECTORY, Mode::empty())?);
        optional_rules(&mut builder, local_excludes(&git))?;
        rules.push(builder.build()?);
        let mut parent = top.to_owned();
        for component in root.strip_prefix(top)?.components() {
            ensure!(rules.len() <= 32, "deep workspace");
            let mut builder = GitignoreBuilder::new(&parent);
            optional_rules(
                &mut builder,
                open(parent.join(".gitignore"), READ, Mode::empty()).map(File::from),
            )?;
            rules.push(builder.build()?);
            parent.push(component);
            ensure!(
                !ignored(&rules, &parent, true),
                "application directory is ignored"
            );
        }
        break;
    }
    Ok(rules)
}

fn credential(name: &str) -> bool {
    matches!(
        name.split('.').next(),
        Some("credentials" | "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519")
    )
}

impl Snapshot {
    fn walk(
        &mut self,
        root: &Path,
        dir: &File,
        prefix: &str,
        parents: &mut Vec<Gitignore>,
        limit: usize,
        remaining: &mut usize,
    ) -> Result<()> {
        ensure!(
            prefix.len() <= 512 && prefix.matches('/').count() < 32,
            "deep input tree"
        );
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
            ensure!(*remaining > 0, "too many entries");
            *remaining -= 1;
            names.insert(name.to_owned(), entry.file_type());
        }
        let mut builder = GitignoreBuilder::new(root.join(prefix));
        if names.contains_key(".gitignore") {
            let (_, rules) = regular(dir, ".gitignore", 65536)?;
            add_rules(&mut builder, &rules)?;
        }
        parents.push(builder.build()?);
        for (name, kind) in names {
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
            if !self.layout.selects(&path, &name, directory)?
                || ignored(parents, &root.join(&path), directory)
            {
                self.manifest.excluded.insert(path);
                continue;
            }
            if directory {
                let sub = File::from(openat(
                    dir,
                    name.as_str(),
                    READ | OFlags::DIRECTORY,
                    Mode::empty(),
                )?);
                self.walk(root, &sub, &format!("{path}/"), parents, limit, remaining)?;
            } else {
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

    // Check the fixed root recipe only after matching both original byte
    // digests. The operator reviews the locked graph; we do not resolve it.
    fn validate_marginal(&self) -> Result<()> {
        let doc = self.toml("Cargo.toml")?;
        let package = doc.get("package").context("missing package")?;
        ensure!(
            package.get("name").and_then(toml::Value::as_str) == Some("marginal-intelligence")
                && package.get("version").and_then(toml::Value::as_str) == Some("0.2.0")
                && package.get("edition").and_then(toml::Value::as_str) == Some("2024")
                && package.get("workspace").is_none()
                && package
                    .get("build")
                    .is_none_or(|v| v.as_bool() == Some(false))
                && ["workspace", "features", "patch", "replace", "lib"]
                    .iter()
                    .all(|key| !doc.contains_key(*key)),
            "unsupported Marginal package or override"
        );
        let recipe = toml::toml! {
            [[bin]]
            name = "mi"
            path = "dispatcher/src/main.rs"
            [profile.dev]
            debug = 0
            [profile.dev.package.sha2]
            opt-level = 3
            [profile.release]
            strip = true
        };
        ensure!(
            recipe
                .iter()
                .all(|(key, value)| doc.get(key) == Some(value)),
            "expected the registered mi binary and Cargo profiles"
        );
        let deps = doc
            .get("dependencies")
            .and_then(toml::Value::as_table)
            .context("missing Marginal dependencies")?;
        ensure!(
            deps.values()
                .all(|dep| dep.get("path").is_none() && dep.get("registry").is_none()),
            "unsupported dependency override"
        );
        for name in ["wharfie-app", "wharfie-resident", "rusqlite"] {
            let dep = deps.get(name).context("missing registered dependency")?;
            ensure!(
                dep.get("package").is_none_or(|v| v.as_str() == Some(name))
                    && dep
                        .get("optional")
                        .is_none_or(|v| v.as_bool() == Some(false)),
                "expected required dependency {name}"
            );
        }
        for name in ["wharfie-app", "wharfie-resident"] {
            let dep = &deps[name];
            ensure!(
                matches!(
                    dep.get("git").and_then(toml::Value::as_str),
                    Some(
                        "https://github.com/wharfie/wharfie.git"
                            | "https://github.com/wharfie/wharfie"
                    )
                ) && dep.get("rev").and_then(toml::Value::as_str)
                    == Some("f1c396428850b2c00190f431dba2e8acb0d7d942"),
                "expected the public Marginal SDK revision"
            );
        }
        for (name, feature) in [("wharfie-resident", "mcp"), ("rusqlite", "bundled")] {
            ensure!(
                deps.get(name)
                    .and_then(|dep| dep.get("features"))
                    .and_then(toml::Value::as_array)
                    .is_some_and(|features| features.iter().any(|f| f.as_str() == Some(feature))),
                "missing {name} feature {feature}"
            );
        }
        Ok(())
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

fn scan(root: &Path, limit: usize, layout: Layout) -> Result<Snapshot> {
    let mut snapshot = Snapshot {
        layout,
        manifest: Manifest {
            files: BTreeMap::new(),
            // Root build output is always outside this recipe. Creating it
            // between a preview and an edit must not invalidate a retry.
            excluded: BTreeSet::from(["target".to_owned()]),
            bytes: 0,
        },
        blobs: BTreeMap::new(),
    };
    let dir = File::from(open(root, READ | OFlags::DIRECTORY, Mode::empty())?);
    let mut remaining = 2048;
    snapshot.walk(
        root,
        &dir,
        "",
        &mut outer_rules(root)?,
        limit,
        &mut remaining,
    )?;
    Ok(snapshot)
}

pub fn capture(root: &Path, limit: usize) -> Result<Snapshot> {
    let snapshot = scan(root, limit, COUNT_WORDS)?;
    snapshot.validate()?;
    Ok(snapshot)
}

pub fn capture_marginal(root: &Path, limit: usize, manifest: &str, lock: &str) -> Result<Snapshot> {
    let snapshot = scan(root, limit, MARGINAL)?;
    snapshot.manifest.registered(manifest, lock)?;
    snapshot.validate_marginal()?;
    Ok(snapshot)
}
