//! An OS service can restart its own worker after a crash. The lock proves
//! exclusive local possession; the ledger ties that privilege to one epoch.
pub(crate) mod install;

use crate::{Host, Identity, ledger};
use anyhow::{Context, Result, ensure};
use rustix::fs::{Mode, OFlags, open};
use signal_hook::{
    SigId,
    consts::{SIGINT, SIGTERM},
    flag,
    low_level::{emulate_default_handler, unregister},
};
use std::{
    env,
    fmt::Write,
    fs::{self, File, TryLockError},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

/// A diagnostic witness, never a source of dispatch authority. A separate
/// inode per epoch lets a replacement fence a live but unresponsive worker.
pub(crate) struct Presence {
    _file: File,
    path: PathBuf,
}

impl Presence {
    fn path(control: &rusqlite::Connection, epoch: i64) -> Result<PathBuf> {
        Ok(Path::new(control.path().context("missing ledger path")?)
            .with_extension(format!("worker-{epoch}.lock")))
    }

    pub(crate) fn register(control: &rusqlite::Connection, epoch: i64) -> Result<Self> {
        let path = Self::path(control, epoch)?;
        let mut file =
            tempfile::NamedTempFile::new_in(path.parent().context("missing data root")?)?;
        file.as_file_mut().try_lock()?;
        let file = file.persist(&path)?;
        Ok(Self { _file: file, path })
    }

    pub(crate) fn alive(control: &rusqlite::Connection, epoch: i64) -> Result<bool> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let file = match open(Self::path(control, epoch)?, flags, Mode::empty()) {
            Err(rustix::io::Errno::NOENT) => return Ok(false),
            fd => File::from(fd?),
        };
        ensure!(file.metadata()?.is_file(), "invalid worker lock");
        match file.try_lock_shared() {
            Ok(()) => Ok(false),
            Err(TryLockError::WouldBlock) => Ok(true),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }

    pub(crate) fn forget_previous(control: &rusqlite::Connection, epoch: i64) {
        // SIGKILL releases the kernel lock but skips Drop. Only discard a
        // previous epoch's witness once the takeover has actually committed.
        if let Ok(path) = Self::path(control, epoch) {
            let _ = fs::remove_file(path);
        }
    }
}

impl Drop for Presence {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(crate) struct Service {
    lock: File,
}

impl Service {
    pub fn claim(root: &Path) -> Result<Self> {
        Self::claim_for(root, &ledger::identity().app_id)
    }

    fn claim_for(root: &Path, app: &str) -> Result<Self> {
        let path = ledger::database_path_for(root, app)?.with_extension("service.lock");
        let flags =
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let lock = File::from(open(path, flags, Mode::RUSR | Mode::WUSR)?);
        let meta = lock.metadata()?;
        ensure!(
            meta.is_file()
                && meta.nlink() == 1
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o077 == 0,
            "expected a private service lock"
        );
        lock.try_lock()
            .context("another service holds this store")?;
        Ok(Self { lock })
    }

    // Distinguish a job the installer's service manager actually started from
    // another supervisor holding the same store. A witness is diagnostic,
    // never a takeover key.
    pub(crate) fn ready(&self, epoch: i64) -> Result<()> {
        use std::io::Write;
        self.lock.set_len(0)?;
        writeln!(&self.lock, "{} {epoch}", std::process::id())?;
        Ok(())
    }
}

/// Both kinds of worker drain on a signal. Only a service holds the lock
/// that authorizes automatic recovery.
pub(crate) struct StopSignals {
    received: Arc<AtomicUsize>,
    terminate: Arc<AtomicBool>,
    draining: bool,
    signals: Vec<SigId>,
}

impl StopSignals {
    pub fn listen(managed: bool) -> Result<Self> {
        let mut listener = Self {
            received: Arc::default(),
            terminate: Arc::default(),
            draining: false,
            signals: vec![],
        };
        for signal in [SIGTERM, SIGINT] {
            // Record before checking terminate, so a signal racing with
            // the switch to default handling cannot fall between the two.
            listener.signals.push(flag::register_usize(
                signal,
                listener.received.clone(),
                signal as usize,
            )?);
            if !managed {
                // Check before arming: the first signal requests a drain,
                // the next one terminates even if the coordinator is stuck.
                listener.signals.push(flag::register_conditional_default(
                    signal,
                    listener.terminate.clone(),
                )?);
                listener
                    .signals
                    .push(flag::register(signal, listener.terminate.clone())?);
            }
        }
        Ok(listener)
    }

    pub fn take_stop(&mut self) -> bool {
        if self.draining || self.received.load(Ordering::Relaxed) == 0 {
            return false;
        }
        self.draining = true;
        true
    }

    /// A fenced manual worker can no longer complete its drain. Honor both
    /// a stop already requested and any signal during the remaining wait.
    pub fn terminate_on_stop(&self) -> Result<()> {
        self.terminate.store(true, Ordering::SeqCst);
        let signal = self.received.load(Ordering::SeqCst);
        if signal != 0 {
            emulate_default_handler(signal as i32)?;
        }
        Ok(())
    }
}

impl Drop for StopSignals {
    fn drop(&mut self) {
        for id in self.signals.drain(..) {
            unregister(id);
        }
    }
}

// Restrict paths so unit expansion cannot change them.
fn unit_path(path: &Path) -> Result<String> {
    let path = path.canonicalize()?;
    let text = path.to_str().context("expected a UTF-8 service path")?;
    ensure!(
        !text.contains(['\\', '"', '$', '%']) && !text.contains(char::is_control),
        "unsupported service path; avoid control characters, quotes, backslashes, $ and %"
    );
    Ok(text.into())
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Manager {
    Systemd,
    Launchd,
}

impl Manager {
    /// The `wharfie service` action that prints a definition for it.
    fn action(self) -> &'static str {
        match self {
            Self::Systemd => "unit",
            Self::Launchd => "launch-agent",
        }
    }

    fn definition(self) -> &'static str {
        match self {
            Self::Systemd => "systemd user unit",
            Self::Launchd => "LaunchAgent",
        }
    }

    /// Whether `definition` can only be what [`render`] makes of these.
    fn describes(
        self,
        definition: &str,
        app: &Identity,
        program: &Path,
        root: &Path,
    ) -> Result<bool> {
        let program = program.to_str().context("expected a UTF-8 service path")?;
        let root = root.to_str().context("expected a UTF-8 service path")?;
        let revision = &app.revision_id;
        Ok(match self {
            Self::Launchd => [
                format!("<key>Label</key><string>io.wharfie.{}</string>", app.app_id),
                format!(
                    "<string>{}</string>\n        <string>wharfie</string>",
                    xml_text(program)
                ),
                format!("<string>--revision</string>\n        <string>{revision}</string>"),
                format!(
                    "<key>WHARFIE_DATA_ROOT</key><string>{}</string>",
                    xml_text(root)
                ),
            ]
            .iter()
            .all(|part| definition.contains(part)),
            // A setting can contain any of these, but never start a line.
            Self::Systemd => [
                ("Description=", unit_description(&app.app_id)),
                ("Environment=\"WHARFIE_DATA_ROOT=", unit_root(root)),
                ("ExecStart=", unit_command(program, revision)),
            ]
            .iter()
            .all(|(key, line)| {
                definition
                    .lines()
                    .filter(|other| other.starts_with(key))
                    .eq([line])
            }),
        })
    }
}

fn unit_description(app: &str) -> String {
    format!("Description=Wharfie worker for {app}")
}

fn unit_root(root: &str) -> String {
    format!("Environment=\"WHARFIE_DATA_ROOT={root}\"")
}

fn unit_command(program: &str, revision: &str) -> String {
    format!("ExecStart=\"{program}\" wharfie service run --revision {revision}")
}

fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(crate) fn unit(host: &dyn Host, root: &Path, manager: Manager) -> Result<()> {
    let definition = render(host, root, &env::current_exe()?, manager)?;
    warn_secrets(host);
    print!("{definition}");
    Ok(())
}

fn warn_secrets(host: &dyn Host) {
    let secrets = host.environment().secrets();
    if !secrets.is_empty() {
        crate::warning::warn(format_args!(
            "Supply these secrets separately to the worker: {}",
            secrets.join(", ")
        ));
    }
}

/// Render the whole definition before emitting anything. Never read a secret
/// value here, even if the operator happens to have it in this environment.
pub(crate) fn render(
    host: &dyn Host,
    root: &Path,
    program: &Path,
    manager: Manager,
) -> Result<String> {
    let app = host.identity();
    ensure!(
        wharfie_app::host::logical_id(&app.app_id)
            && app.revision_id.starts_with("wrv1_")
            && app
                .revision_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')),
        "invalid service identity"
    );
    ensure!(
        root.is_dir(),
        "create a private data root before installing: {}",
        root.display()
    );
    let program = unit_path(program)?;
    let data = unit_path(root)?;
    let mut settings = String::new();
    for entry in host.environment().plain() {
        let (name, value) = entry?;
        ensure!(
            !value.contains(char::is_control) && !value.contains(['\u{fffe}', '\u{ffff}']),
            "unsupported service value for {name}; use printable text"
        );
        match manager {
            Manager::Launchd => writeln!(
                settings,
                "        <key>{name}</key><string>{}</string>",
                xml_text(&value)
            )?,
            Manager::Systemd => {
                // Environment= expands % specifiers and C escapes, but not $.
                let literal = value
                    .replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace('%', "%%");
                writeln!(settings, "Environment=\"{name}={literal}\"")?;
            }
        }
    }
    Ok(match manager {
        Manager::Launchd => format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>io.wharfie.{}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{}</string>
        <string>wharfie</string>
        <string>service</string>
        <string>run</string>
        <string>--revision</string>
        <string>{}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>WHARFIE_DATA_ROOT</key><string>{}</string>
{settings}    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>ExitTimeOut</key><integer>120</integer>
    <key>Umask</key><integer>63</integer>
</dict>
</plist>
"#,
            app.app_id,
            xml_text(&program),
            app.revision_id,
            xml_text(&data)
        ),
        Manager::Systemd => format!(
            r#"[Unit]
{}

[Service]
Type=exec
{}
{settings}{}
UMask=0077
KillMode=mixed
TimeoutStopSec=120
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"#,
            unit_description(&app.app_id),
            unit_root(&data),
            unit_command(&program, &app.revision_id)
        ),
    })
}
