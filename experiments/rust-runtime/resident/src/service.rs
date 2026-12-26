//! An OS service can restart its own worker after a crash. The lock proves
//! exclusive local possession; the ledger ties that privilege to one epoch.
use crate::{Host, ledger};
use anyhow::{Context, Result, ensure};
use rustix::fs::{Mode, OFlags, open};
use signal_hook::{
    SigId,
    consts::{SIGINT, SIGTERM},
    flag,
    low_level::unregister,
};
use std::{
    env,
    fs::File,
    os::unix::fs::MetadataExt,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

pub(crate) struct Service {
    _lock: File,
    stopping: Arc<AtomicBool>,
    signals: Vec<SigId>,
}

impl Service {
    pub fn claim(root: &Path) -> Result<Self> {
        let path = ledger::database_path(root)?.with_extension("service.lock");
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
        let mut service = Self {
            _lock: lock,
            stopping: Arc::default(),
            signals: vec![],
        };
        for signal in [SIGTERM, SIGINT] {
            service
                .signals
                .push(flag::register(signal, service.stopping.clone())?);
        }
        Ok(service)
    }

    pub fn take_stop(&self) -> bool {
        self.stopping.swap(false, Ordering::Relaxed)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        for id in self.signals.drain(..) {
            unregister(id);
        }
    }
}

// Generate data for the OS service manager. Never run a shell or mutate an
// existing installation. Restrict paths so unit expansion cannot change them.
fn unit_path(path: &Path) -> Result<String> {
    let path = path.canonicalize()?;
    let text = path.to_str().context("expected a UTF-8 service path")?;
    ensure!(
        !text.contains(['\\', '"', '$', '%']) && !text.contains(char::is_control),
        "unsupported service path; avoid control characters, quotes, backslashes, $ and %"
    );
    Ok(text.into())
}

pub(crate) fn unit(host: &dyn Host, root: &Path) -> Result<()> {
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
        "create a private data root before installing"
    );
    let program = unit_path(&env::current_exe()?)?;
    let data = unit_path(root)?;
    println!(
        r#"[Unit]
Description=Wharfie worker for {}

[Service]
Type=exec
Environment="WHARFIE_DATA_ROOT={data}"
ExecStart="{program}" wharfie service run --revision {}
UMask=0077
KillMode=mixed
TimeoutStopSec=120
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target"#,
        app.app_id, app.revision_id
    );
    Ok(())
}
