//! Pinned programs from other vendors that an application's activities run.
//!
//! Below the data root, `wharfie/tools/APP/TOOL` holds `versions/VERSION/TOOL`
//! and one `home` for every version. A backup can't name anything in there.
//! Whatever a tool keeps in its home belongs to the vendor's program: nothing
//! here opens, lists or copies it.
use super::{
    program::{FileId, file_id, limit, supervise},
    triggers::{Section, present},
};
use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{CWD, Mode, OFlags, RenameFlags, open, renameat_with};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File, Metadata},
    io::{self, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, ExitCode, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use wharfie_app::host::logical_id;

#[cfg(test)]
mod tests;

pub const USAGE: &str = "\
<app> wharfie tools install
<app> wharfie tools login NAME";

const PLATFORMS: [&str; 4] = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const PLATFORM: &str = match (cfg!(target_os = "linux"), cfg!(target_arch = "aarch64")) {
    (false, true) => PLATFORMS[0],
    (false, false) => PLATFORMS[1],
    (true, true) => PLATFORMS[2],
    (true, false) => PLATFORMS[3],
};

const MAX_TOOLS: usize = 16;
const MAX_BYTES: u64 = 1 << 30;
/// For one status command. They all run at the same time.
const CHECK: Duration = Duration::from_secs(15);

const CURL: &str = "/usr/bin/curl";
/// `--disable` ignores a `.curlrc`, but only as the first argument.
const CURL_OPTIONS: [&str; 16] = [
    "--disable",
    "--globoff",
    "--proto",
    "=https",
    "--proto-redir",
    "=https",
    "--location",
    "--max-redirs",
    "5",
    "--fail",
    "--silent",
    "--show-error",
    "--connect-timeout",
    "30",
    "--max-time",
    "3600",
];
/// What a network may need to reach an HTTPS server at all.
const CURL_SETTINGS: [&str; 9] = [
    "https_proxy",
    "HTTPS_PROXY",
    "all_proxy",
    "ALL_PROXY",
    "no_proxy",
    "NO_PROXY",
    "CURL_CA_BUNDLE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// Where a download comes from. Tests replace it.
type Fetch<'a> = &'a dyn Fn(&str, &mut dyn Write) -> Result<()>;

struct InstallLock(File);

impl Drop for InstallLock {
    fn drop(&mut self) {
        // A concurrent fork can retain a duplicate until exec. Closing just
        // our fd would then leave the next installer spuriously locked out.
        let _ = self.0.unlock();
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Declared {
    version: String,
    sources: BTreeMap<String, Source>,
    #[serde(default, deserialize_with = "present")]
    login: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    check: Option<Vec<String>>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    url: String,
    sha256: String,
}

impl Source {
    // Don't echo a URL. It could contain a credential, which is an error too.
    fn check(&self) -> Result<()> {
        let rest = self.url.strip_prefix("https://").unwrap_or_default();
        let host = rest.split(['/', '?']).next().unwrap_or_default();
        ensure!(
            self.url.len() <= 2048
                && !host.is_empty()
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b))
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_graphic() && !b"\"#<>\\^`{|}".contains(&b)),
            "url must be an https:// URL without credentials or a fragment"
        );
        ensure!(
            self.sha256.len() == 64
                && self
                    .sha256
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
            "sha256 must be 64 lowercase hexadecimal characters"
        );
        Ok(())
    }
}

impl Declared {
    fn check(&self) -> Result<()> {
        // This names a directory. No version can be `..` or a hidden name.
        ensure!(
            self.version.len() <= 64
                && self
                    .version
                    .starts_with(|c: char| c.is_ascii_alphanumeric())
                && self
                    .version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b)),
            "version must be 1 to 64 letters, digits, `.`, `_`, `+` or `-`, and start with a \
             letter or digit"
        );
        ensure!(!self.sources.is_empty(), "sources is empty");
        for (platform, source) in &self.sources {
            ensure!(
                PLATFORMS.contains(&platform.as_str()),
                "unknown platform {platform}; expected one of {}",
                PLATFORMS.join(", ")
            );
            source
                .check()
                .with_context(|| format!("sources.{platform}"))?;
        }
        for (field, arguments) in [("login", &self.login), ("check", &self.check)] {
            ensure!(
                arguments.as_ref().is_none_or(|arguments| {
                    (1..=32).contains(&arguments.len())
                        && arguments.iter().all(|argument| {
                            (1..=1024).contains(&argument.len())
                                && !argument.contains(char::is_control)
                        })
                }),
                "{field} must be 1 to 32 nonempty arguments without control characters"
            );
        }
        ensure!(
            self.login.is_none() || self.check.is_some(),
            "login needs a check command, so that doctor can tell if it worked"
        );
        Ok(())
    }

    fn source(&self) -> Result<&Source> {
        self.sources
            .get(PLATFORM)
            .with_context(|| format!("no source for {PLATFORM}"))
    }
}

pub fn check(tools: &Section<Declared>) -> Result<()> {
    let count = tools.as_ref().map(BTreeMap::len);
    ensure!(
        count.is_none_or(|count| (1..=MAX_TOOLS).contains(&count)),
        "expected 1 to {MAX_TOOLS} tools, or no tools field"
    );
    for (name, tool) in tools.iter().flatten() {
        ensure!(logical_id(name), "invalid tool name {name}");
        tool.check().with_context(|| format!("tool {name}"))?;
    }
    Ok(())
}

/// Whether an external tool can be used. This never holds anything that the
/// tool printed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum ToolStatus {
    /// Its status command succeeded.
    Ready,
    /// The pinned file is in place. No status command ran.
    Installed,
    /// Run `wharfie tools install`.
    NotInstalled,
    /// The manifest has no source for this platform.
    UnsupportedPlatform,
    /// Something in its place isn't private, or isn't the pinned file.
    Invalid,
    /// Its status command failed. It may need a login.
    CheckFailed,
    /// Its status command was stopped.
    CheckTimedOut,
}

/// One external tool in `doctor`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ToolHealth {
    pub name: String,
    pub version: String,
    pub status: ToolStatus,
}

impl ToolHealth {
    pub fn ok(&self) -> bool {
        matches!(self.status, ToolStatus::Ready | ToolStatus::Installed)
    }
}

/// An external tool that the manifest declares under `tools`.
///
/// ```no_run
/// use wharfie_app::{ActivityError, Context};
/// use wharfie_resident::Tool;
///
/// fn refresh(_: (), _: &Context) -> Result<bool, ActivityError> {
///     let unavailable = |_| ActivityError::new("tool-unavailable", "Can't run example.");
///     let tool = Tool::open("example").map_err(unavailable)?;
///     let status = tool.command().arg("refresh").status();
///     Ok(status.map_err(|_| ActivityError::new("tool-failed", "Can't start example."))?.success())
/// }
/// ```
#[derive(Clone, Debug)]
pub struct Tool {
    path: PathBuf,
    home: PathBuf,
}

/// A name has no underscore, so two tools can't share a variable.
fn variable(kind: &str, name: &str) -> String {
    let name = name.to_ascii_uppercase().replace('-', "_");
    format!("WHARFIE_TOOL_{kind}_{name}")
}

impl Tool {
    /// Find a tool from an activity. The resident checked the file against
    /// its pin right before it started the activity.
    pub fn open(name: &str) -> Result<Self> {
        let find = |kind| {
            env::var_os(variable(kind, name))
                .map(PathBuf::from)
                .with_context(|| {
                    format!("tool {name} is undeclared, or this isn't a resident activity")
                })
        };
        Ok(Self {
            path: find("PATH")?,
            home: find("HOME")?,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The directory that holds the vendor's own login. Don't read it.
    pub fn home(&self) -> &Path {
        &self.home
    }

    /// Run the tool as `tools login` and `doctor` do: with its own `HOME`, a
    /// `PATH` of system programs and nothing else from this process.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.path);
        command
            .env_clear()
            .env("HOME", &self.home)
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command
    }
}

fn private(meta: &Metadata) -> bool {
    meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0
}

/// Go one directory down without following a link. There may be none.
fn enter(parent: &Path, name: &str, create: bool) -> Result<Option<PathBuf>> {
    let path = parent.join(name);
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => File::open(parent)?.sync_all()?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => {
                return Err(error).with_context(|| format!("create {}", path.display()));
            }
        }
    }
    let meta = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        meta => meta?,
    };
    ensure!(
        meta.is_dir() && private(&meta),
        "expected a private directory of this user, not a link: {}",
        path.display()
    );
    Ok(Some(path))
}

/// Whether the kernel of this platform could run a file that starts like this.
/// An archive, a script or a program for another platform can match its pin.
fn is_native(head: &[u8]) -> bool {
    let arm = cfg!(target_arch = "aarch64");
    if cfg!(target_os = "linux") {
        let machine: u16 = if arm { 183 } else { 62 };
        return head.starts_with(b"\x7fELF\x02\x01")
            && head.get(18..20) == Some(&machine.to_le_bytes());
    }
    let cpu: u32 = if arm { 0x0100_000c } else { 0x0100_0007 };
    if head.starts_with(&[0xcf, 0xfa, 0xed, 0xfe]) {
        return head.get(4..8) == Some(&cpu.to_le_bytes());
    }
    // A universal binary lists its architectures, with 20 bytes for each.
    let Some((count, list)) = head
        .strip_prefix(&[0xca, 0xfe, 0xba, 0xbe])
        .and_then(<[u8]>::split_first_chunk)
    else {
        return false;
    };
    // The same four bytes start a Java class, whose version is above this.
    let count = u32::from_be_bytes(*count);
    (1..=8).contains(&count)
        && list
            .as_chunks::<20>()
            .0
            .iter()
            .take(count as usize)
            .any(|architecture| architecture.starts_with(&cpu.to_be_bytes()))
}

/// Keeps a server from filling the disk.
struct Limited<'a> {
    file: &'a File,
    left: u64,
}

impl Write for Limited<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.left {
            return Err(io::Error::other("the download is too large"));
        }
        let written = self.file.write(bytes)?;
        self.left -= written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn curl(program: &Path, url: &str, out: &mut dyn Write) -> Result<()> {
    let settings = CURL_SETTINGS.iter();
    let mut child = Command::new(program)
        .args(CURL_OPTIONS)
        .args(["--url", url])
        .env_clear()
        .envs(settings.filter_map(|name| Some((name, env::var_os(name)?))))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .with_context(|| format!("start {}", program.display()))?;
    let mut body = child.stdout.take().context("missing stdout")?;
    let copied = io::copy(&mut body, out);
    if copied.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    copied?;
    ensure!(status.success(), "curl ended with {status}");
    Ok(())
}

pub struct Tools {
    app_id: String,
    declared: BTreeMap<String, Declared>,
    /// Files whose bytes matched their pins.
    seen: Mutex<BTreeMap<String, FileId>>,
}

impl Tools {
    pub fn new(app_id: &str, declared: &Section<Declared>) -> Self {
        Self {
            app_id: app_id.to_owned(),
            declared: declared.clone().unwrap_or_default(),
            seen: Mutex::default(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.declared.is_empty()
    }

    /// The directory of one tool. Resolve the operator's root, but refuse any
    /// link inside it.
    fn directory(&self, root: &Path, name: &str, create: bool) -> Result<Option<PathBuf>> {
        let mut path = match root.canonicalize() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            path => path?,
        };
        let meta = path.metadata()?;
        ensure!(
            meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o022 == 0,
            "only this user may own and write to WHARFIE_DATA_ROOT"
        );
        let layout = crate::ledger::layout::Layout::find(&path, &self.app_id)?;
        for part in [layout.name(), "tools", &self.app_id, name] {
            let Some(next) = enter(&path, part, create)? else {
                return Ok(None);
            };
            path = next;
        }
        Ok(Some(path))
    }

    /// Read a file again only if anything about it changed.
    fn verify(&self, name: &str, path: &Path, sha256: &str) -> Result<()> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let mut file = File::from(
            open(path, flags, Mode::empty())
                .with_context(|| format!("open {} without following links", path.display()))?,
        );
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.nlink() == 1 && private(&meta) && meta.mode() & 0o100 != 0,
            "expected a private executable of this user without links: {}",
            path.display()
        );
        let id = file_id(&meta);
        let seen = || self.seen.lock().unwrap_or_else(|error| error.into_inner());
        if seen().get(name) == Some(&id) {
            return Ok(());
        }
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash)?;
        ensure!(
            format!("{:x}", hash.finalize()) == sha256 && file_id(&file.metadata()?) == id,
            "{} does not match its pinned sha256",
            path.display()
        );
        seen().insert(name.to_owned(), id);
        Ok(())
    }

    /// Find the pinned version, or nothing if it isn't installed. Anything
    /// else in its place is an error.
    fn locate(&self, root: &Path, name: &str) -> Result<Option<Tool>> {
        let declared = &self.declared[name];
        let source = declared.source()?;
        let Some(directory) = self.directory(root, name, false)? else {
            return Ok(None);
        };
        let version = match enter(&directory, "versions", false)? {
            Some(versions) => enter(&versions, &declared.version, false)?,
            None => None,
        };
        let (Some(version), Some(home)) = (version, enter(&directory, "home", false)?) else {
            return Ok(None);
        };
        let path = version.join(name);
        self.verify(name, &path, &source.sha256)?;
        Ok(Some(Tool { path, home }))
    }

    fn installed(&self, root: &Path, name: &str) -> Result<Tool> {
        let version = &self.declared[name].version;
        self.locate(root, name)
            .with_context(|| format!("tool {name} {version}"))?
            .with_context(|| {
                format!("tool {name} {version} is not installed; run `wharfie tools install`")
            })
    }

    /// What an activity gets to find every declared tool. An activity can't
    /// say which ones it needs, so without all of them none may start.
    pub fn environment(&self, root: &Path) -> Result<Vec<(String, PathBuf)>> {
        let mut variables = Vec::new();
        for name in self.declared.keys() {
            let Tool { path, home } = self.installed(root, name)?;
            variables.push((variable("PATH", name), path));
            variables.push((variable("HOME", name), home));
        }
        Ok(variables)
    }

    /// The same for a server that otherwise needs no data root.
    #[cfg(feature = "mcp")]
    pub fn server_environment(&self, root: Option<&Path>) -> Result<Vec<(String, PathBuf)>> {
        if self.is_empty() {
            return Ok(vec![]);
        }
        self.environment(root.context("set WHARFIE_DATA_ROOT for tools")?)
    }

    /// Without a data root this creates nothing, and neither does a missing
    /// tool. With `check`, run each status command for at most that long.
    fn probe(&self, root: &Path, name: &str, check: Option<Duration>) -> ToolStatus {
        let declared = &self.declared[name];
        if declared.source().is_err() {
            return ToolStatus::UnsupportedPlatform;
        }
        let tool = match self.locate(root, name) {
            Ok(Some(tool)) => tool,
            Ok(None) => return ToolStatus::NotInstalled,
            Err(_) => return ToolStatus::Invalid,
        };
        let (Some(arguments), Some(patience)) = (&declared.check, check) else {
            return ToolStatus::Installed;
        };
        let started = Instant::now();
        let run = || -> Result<bool> {
            // Nobody reads what it prints, not even to count it.
            let mut child = tool
                .command()
                .args(arguments)
                .current_dir(&tool.home)
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            Ok(supervise(&mut child, true, limit(patience), || {})?.success())
        };
        match run() {
            Ok(true) => ToolStatus::Ready,
            Err(_) if started.elapsed() >= patience => ToolStatus::CheckTimedOut,
            _ => ToolStatus::CheckFailed,
        }
    }

    fn probe_all(&self, root: &Path, check: Option<Duration>) -> Vec<ToolHealth> {
        thread::scope(|scope| {
            let probes: Vec<_> = self
                .declared
                .iter()
                .map(|(name, declared)| {
                    let probe = scope.spawn(move || self.probe(root, name, check));
                    (name, &declared.version, probe)
                })
                .collect();
            let report = probes.into_iter().map(|(name, version, probe)| ToolHealth {
                name: name.clone(),
                version: version.clone(),
                status: probe.join().unwrap_or(ToolStatus::Invalid),
            });
            report.collect()
        })
    }

    pub fn health(&self, root: &Path, check: bool) -> Vec<ToolHealth> {
        self.probe_all(root, check.then_some(CHECK))
    }

    /// Install one version, unless it is already there. The directory gets its
    /// name only once it holds the pinned file.
    fn install_one(&self, root: &Path, name: &str, fetch: Fetch) -> Result<(Tool, bool)> {
        let declared = &self.declared[name];
        let source = declared.source()?;
        let missing = "the tool's directory disappeared";
        let directory = self.directory(root, name, true)?.context(missing)?;
        let lock = File::open(&directory)?;
        lock.try_lock()
            .context("another process is installing this tool")?;
        let _guard = InstallLock(lock);
        enter(&directory, "home", true)?;
        let versions = enter(&directory, "versions", true)?.context(missing)?;
        // An interrupted install leaves this. A version can't have this name.
        let partial = versions.join(".partial");
        let discard = || match fs::remove_dir_all(&partial) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
        discard()?;
        if let Some(tool) = self.locate(root, name)? {
            return Ok((tool, false));
        }
        let stage = || -> Result<()> {
            fs::DirBuilder::new().mode(0o700).create(&partial)?;
            let staged = partial.join(name);
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o500)
                .open(&staged)?;
            let left = MAX_BYTES;
            fetch(&source.url, &mut Limited { file: &file, left }).context("download")?;
            file.sync_all()?;
            drop(file);
            self.verify(name, &staged, &source.sha256)?;
            let mut head = Vec::new();
            File::open(&staged)?.take(4096).read_to_end(&mut head)?;
            ensure!(
                is_native(&head),
                "the pinned file is not a {PLATFORM} executable; archives, installers and \
                 scripts are not supported"
            );
            File::open(&partial)?.sync_all()?;
            renameat_with(
                CWD,
                &partial,
                CWD,
                versions.join(&declared.version),
                RenameFlags::NOREPLACE,
            )?;
            File::open(&versions)?.sync_all()?;
            Ok(())
        };
        if let Err(error) = stage() {
            let _ = discard();
            return Err(error);
        }
        Ok((self.locate(root, name)?.context(missing)?, true))
    }

    fn install(&self, root: &Path, fetch: Fetch) -> Result<Value> {
        for (name, declared) in &self.declared {
            declared.source().with_context(|| format!("tool {name}"))?;
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root)
            .context("create WHARFIE_DATA_ROOT")?;
        let mut tools = Vec::new();
        for (name, Declared { version, .. }) in &self.declared {
            let (tool, new) = self
                .install_one(root, name, fetch)
                .with_context(|| format!("tool {name} {version} was not installed"))?;
            tools.push(json!({
                "name": name,
                "version": version,
                "status": if new { "installed" } else { "unchanged" },
                "path": tool.path,
                "home": tool.home,
            }));
        }
        Ok(json!({ "tools": tools }))
    }

    fn login(&self, root: &Path, name: &str) -> Result<ExitCode> {
        let declared = self
            .declared
            .get(name)
            .with_context(|| format!("unknown tool {name}"))?;
        let arguments = declared.login.as_ref();
        let arguments = arguments.with_context(|| format!("tool {name} declares no login"))?;
        let tool = self.installed(root, name)?;
        let mut command = tool.command();
        if let Some(terminal) = env::var_os("TERM") {
            command.env("TERM", terminal);
        }
        // Become the vendor's program. The terminal, its signals and the exit
        // status are its own, and nothing that is typed passes through here.
        let error = command.args(arguments).current_dir(&tool.home).exec();
        Err(error).with_context(|| format!("start tool {name}"))
    }

    /// Serve `<app> wharfie tools …`.
    pub fn operate(&self, args: &[String], host: &dyn crate::Host) -> Result<ExitCode> {
        ensure!(
            !self.is_empty(),
            "this application's manifest declares no tools"
        );
        let data_root = || crate::data_root::resolve(|| host.default_data_root());
        match args {
            [action] if action == "install" => {
                let fetch = |url: &str, out: &mut dyn Write| curl(CURL.as_ref(), url, out);
                println!("{}", self.install(&data_root()?, &fetch)?);
                Ok(ExitCode::SUCCESS)
            }
            [action, name] if action == "login" => self.login(&data_root()?, name),
            _ => bail!("{USAGE}"),
        }
    }
}
