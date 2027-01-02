//! Explicitly staged Linux host, separate from the embedded CLI and store.
pub(crate) mod codec;
#[cfg(all(feature = "portable-test", debug_assertions))]
pub(crate) mod control;
pub(crate) mod descriptor;
pub(crate) mod evidence;
mod operator;
#[cfg(all(feature = "portable-test", debug_assertions))]
mod probe;
pub(crate) mod stage;
#[cfg(test)]
mod tests;

use crate::{
    Host, Identity, Runner, Start,
    ledger::Request,
    native::guard::portable::{self as guard, External},
};
use anyhow::{Context, Result, bail, ensure};
use descriptor::SETTING;
use serde_json::Value;
use stage::Stage;
use std::{env, fmt, fs, os::unix::process::CommandExt, path::Path, process::ExitCode, sync::Arc};

#[derive(Clone, Copy, Debug)]
pub(crate) enum Refusal {
    Usage,
    Consent,
    Mapper,
    Descriptor,
    Settings,
    NotFound,
    Conflict,
    Stale,
    Active,
    Unsupported,
    Store,
    Integrity,
    Io,
}

impl Refusal {
    fn status(self) -> (u8, &'static str) {
        match self {
            Self::Usage => (2, "USAGE"),
            Self::Consent => (2, "CONSENT"),
            Self::Mapper => (2, "MAPPER"),
            Self::Descriptor => (2, "DESCRIPTOR"),
            Self::Settings => (2, "SETTINGS"),
            Self::NotFound => (3, "NOT_FOUND"),
            Self::Conflict => (4, "CONFLICT"),
            Self::Stale => (4, "STALE_EPOCH"),
            Self::Active => (4, "OWNER_ACTIVE"),
            Self::Unsupported => (5, "UNSUPPORTED"),
            Self::Store => (5, "WRONG_STORE"),
            Self::Integrity => (6, "INTEGRITY"),
            Self::Io => (6, "IO"),
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.status().1)
    }
}
impl std::error::Error for Refusal {}

pub(crate) fn diagnostic(error: &anyhow::Error) -> (u8, &'static str) {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    let refusal = error.downcast_ref::<Refusal>().copied();
    refusal
        .unwrap_or_else(|| {
            // The probe has already refused every foreign or unreadable root.
            // Damage that a later query finds is in a store we own.
            let code = error
                .downcast_ref::<rusqlite::Error>()
                .and_then(rusqlite::Error::sqlite_error_code);
            match code {
                Some(DatabaseCorrupt | NotADatabase) => Refusal::Integrity,
                _ => Refusal::Io,
            }
        })
        .status()
}

struct Application {
    stage: Arc<Stage>,
    workflow: String,
    handoff: Arc<guard::Handoff>,
}

impl Host for Application {
    fn identity(&self) -> Identity {
        self.stage.descriptor.id.clone()
    }

    fn prepare(&self, name: &str, start: Start) -> Result<Request> {
        let Start::Arguments(args) = start else {
            bail!(Refusal::Unsupported)
        };
        self.stage.descriptor.definition(&self.workflow)?;
        let input = guard::mapper(&self.stage, &args)?;
        self.stage.descriptor.request(name, &self.workflow, input)
    }

    fn runner(&self, root: &Path) -> Result<Box<dyn Runner>> {
        let setting = env::var(SETTING).context(Refusal::Settings)?;
        stage::private(Path::new(&setting)).context(Refusal::Settings)?;
        Ok(Box::new(External {
            stage: self.stage.clone(),
            directory: root.join("attempts"),
            setting,
            handoff: self.handoff.clone(),
        }))
    }

    fn evidence(&self, path: &Path) -> Result<Value> {
        ensure!(
            path.metadata()?.len() <= evidence::MAX_FILE as u64,
            "oversized evidence"
        );
        evidence::decode(&fs::read(path)?)
    }
}

fn isolate() -> Result<()> {
    // SAFETY: mark inherited non-stdio descriptors close-on-exec before
    // opening any files or starting threads. Fail closed on older kernels.
    let status = unsafe {
        libc::syscall(
            libc::SYS_close_range,
            3u32,
            u32::MAX,
            libc::CLOSE_RANGE_CLOEXEC,
        )
    };
    ensure!(status == 0, Refusal::Unsupported);
    Ok(())
}

fn run() -> Result<()> {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    if args.first().is_none_or(|v| v != "wharfie") {
        let stage = Stage::resolve(true)?;
        let mut cli = stage.command("cli")?;
        cli.args(args)
            .envs(env::vars_os().filter(|(k, _)| !k.as_encoded_bytes().starts_with(b"WHARFIE_")));
        return Err(cli.exec().into());
    }
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    operator::run(&args[1..])
}

pub fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    if isolate().is_err() {
        eprintln!("UNSUPPORTED");
        return ExitCode::from(5);
    }
    if env::args_os().eq([std::ffi::OsString::from(guard::ROLE)]) {
        return if guard::guard().is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let (status, class) = diagnostic(&error);
            eprintln!("{class}");
            ExitCode::from(status)
        }
    }
}

#[cfg(all(feature = "portable-test", debug_assertions))]
pub fn probe() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    match isolate().and_then(|()| probe::run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(2),
    }
}

#[cfg(all(feature = "portable-test", debug_assertions))]
pub fn observe(verify: bool) -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    match isolate().and_then(|()| crate::ledger::portable::observe::run(verify)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) if verify => ExitCode::FAILURE,
        Err(_) => {
            eprintln!("INTEGRITY");
            ExitCode::from(6)
        }
    }
}
