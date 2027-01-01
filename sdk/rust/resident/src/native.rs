//! Runs an application from its own executable. The CLI, the argument mapper
//! and every activity are roles of one program, with no other runtime.
mod exchange;
pub(crate) mod guard;
pub(crate) mod ids;
mod jobs;
pub use jobs::Jobs;
pub(crate) mod manifest;
#[cfg(feature = "mcp")]
mod mcp;
pub(crate) mod program;
#[cfg(feature = "mcp")]
pub use mcp::{RunningProgram, usage};
pub(crate) mod prune;
mod tools;
pub use tools::{Tool, ToolHealth, ToolStatus};
mod triggers;
mod watch;

use crate::{
    data_root,
    environment::Settings,
    host::{Effects, Host, HostHealth, Identity, Launch, Runner, Start},
    ledger::{Event, Request, Requests, database_path, database_path_for, layout::ATTEMPTS},
    now_ms,
    operator::operate,
    transcript::{self, MAX_FRAME, MAX_FRAMES, MAX_TRANSCRIPT},
    triggers::Triggers,
    warning,
};
use anyhow::{Context, Result, bail, ensure};
use guard::{Guard, Lease};
use manifest::Manifest;
use program::{FileId, Program, confirm_exit, limit, supervise};
use rustix::{fs::statvfs, process::Pid};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    env, fs,
    io::{self, Read, Seek, Write},
    os::{
        fd::OwnedFd,
        unix::{
            fs::DirBuilderExt,
            process::{CommandExt, ExitStatusExt},
        },
    },
    path::{Path, PathBuf, absolute},
    process::{Child, ExitCode, Stdio},
    sync::{Arc, Mutex, OnceLock, atomic::Ordering, mpsc::Receiver},
    time::Duration,
};
use tempfile::{NamedTempFile, TempDir};
use tools::Tools;
use watch::{Input, PATIENCE, Watch};
use wharfie_app::{
    App,
    host::{ACTIVITY_EFFECTS_MODE, MODE, decode, encode},
};

// Keep room for the start and every four-byte length prefix, including the
// resident's own replies. Use the same bound for disk checks and recovery.
const MAX_TRANSCRIPT_FILE: u64 = MAX_FRAME + MAX_TRANSCRIPT + 4 * MAX_FRAMES as u64;

/// Return this from `main` to make `app` durable without any other program.
/// It is [`Resident::new`] without any options.
///
/// `<app> wharfie …` is Wharfie's. Every other command line goes to the
/// application's CLI, which starts without reading `manifest`.
///
/// `manifest` is the application's `wharfie.app.json`. It must declare exactly
/// the activities that `app` registers. Its `target` and entrypoints may be
/// left out, because this program is both. Enable the `mcp` Cargo feature
/// and declare `mcp.tools` to serve those tools over `wharfie mcp` on stdio.
pub fn run(app: App, manifest: &str) -> ExitCode {
    Resident::new(app, manifest).run()
}

type OperatorArgs<'a> = Box<dyn FnOnce(Vec<String>) -> Vec<String> + 'a>;

/// A durable application with defaults of its own. [`run`] has none.
///
/// ```no_run
/// use std::{env, process::ExitCode};
/// use wharfie_resident::Resident;
///
/// # const MANIFEST: &str = "";
/// fn main() -> ExitCode {
///     Resident::new(wharfie_app::App::new(), MANIFEST)
///         .default_data_root(|| {
///             let home = env::home_dir().ok_or("no home directory")?;
///             Ok::<_, &str>(home.join(".local/share/count-words"))
///         })
///         .operator_args(|mut args| {
///             // `run --name NAME -- ARG...` prints only the result.
///             if matches!(&args[..], [run, name, _, end, ..]
///                 if run == "run" && name == "--name" && end == "--")
///             {
///                 args.insert(3, "--result-only".into());
///             }
///             args
///         })
///         .run()
/// }
/// ```
#[must_use = "return `Resident::run` from `main`"]
pub struct Resident<'a> {
    app: App,
    manifest: &'a str,
    default_data_root: Option<data_root::Default>,
    operator_args: Option<OperatorArgs<'a>>,
}

impl<'a> Resident<'a> {
    /// See [`run`] for what `manifest` must contain.
    pub fn new(app: App, manifest: &'a str) -> Self {
        Self {
            app,
            manifest,
            default_data_root: None,
            operator_args: None,
        }
    }

    /// Choose a data root for whenever `WHARFIE_DATA_ROOT` is unset or empty.
    /// A nonempty setting always wins. The same rule holds for operator
    /// commands, MCP workflow tools and [`Jobs::open`]. The argument mapper
    /// gets the chosen root in `WHARFIE_DATA_ROOT`, and so does a generated or
    /// installed service. Activities use [`Jobs::for_activity`] instead.
    ///
    /// Return the same absolute path every time. This is called only when a
    /// data root is needed, and never in an activity, which doesn't have the
    /// operator's environment. An error is shown together with the setting.
    ///
    /// # Panics
    ///
    /// If there already is a default.
    #[track_caller]
    pub fn default_data_root<E: Into<Box<dyn std::error::Error + Send + Sync>>>(
        mut self,
        root: impl Fn() -> Result<PathBuf, E> + Send + Sync + 'static,
    ) -> Self {
        assert!(self.default_data_root.is_none(), "duplicate data root");
        self.default_data_root = Some(Arc::new(move || {
            root().map_err(|error| anyhow::Error::from_boxed(error.into()))
        }));
        self
    }

    /// Change the arguments of an operator command, for example to add an
    /// option by default. `args` are those after `<app> wharfie`, and what this
    /// returns is checked like anything that an operator typed.
    ///
    /// It gets every operator command, including the `service run` of an
    /// installed service, so return those that you don't mean to change as they
    /// are. It is not called for the ordinary CLI, the argument mapper, an
    /// activity or its guard. Their arguments never change, and neither does
    /// what follows `--` unless you change it here.
    ///
    /// # Panics
    ///
    /// If there already is such a function.
    #[track_caller]
    pub fn operator_args(mut self, args: impl FnOnce(Vec<String>) -> Vec<String> + 'a) -> Self {
        assert!(self.operator_args.is_none(), "duplicate operator arguments");
        self.operator_args = Some(Box::new(args));
        self
    }

    /// Take the role that this process was started for. Return the result from
    /// `main` without printing anything first.
    pub fn run(self) -> ExitCode {
        if env::var_os(MODE).is_some_and(|role| role == guard::ROLE) {
            return guard::run();
        }
        let args = env::args_os().skip(1).collect::<Vec<_>>();
        #[cfg(feature = "mcp")]
        let args = match mcp::launched(args) {
            Ok(args) => args,
            Err(error) => {
                warning::warn(format_args!("Error: {error:?}"));
                warning::flush();
                return ExitCode::FAILURE;
            }
        };
        // A host has already chosen a role, whatever the arguments are.
        if env::var_os(MODE).is_some() || args.first().is_none_or(|word| word != "wharfie") {
            jobs::register(&self.app, self.manifest, self.default_data_root);
            return self.app.run_with(args);
        }
        let result = args
            .into_iter()
            .skip(1)
            .map(|arg| arg.into_string().ok().context("expected UTF-8 arguments"))
            .collect::<Result<Vec<_>>>()
            .and_then(|args| self.operate(args));
        result.unwrap_or_else(|error| {
            warning::warn(format_args!("Error: {error:?}"));
            warning::flush();
            ExitCode::FAILURE
        })
    }

    fn operate(self, mut args: Vec<String>) -> Result<ExitCode> {
        let app = &self.app;
        let mut host = Native::open(app, self.manifest)?;
        host.default_data_root = self.default_data_root;
        host.manifest.check_mcp_tools(app.mcp_tools().names())?;
        if let Some(change) = self.operator_args {
            args = change(args);
        }
        if let [cmd, args @ ..] = args.as_slice()
            && cmd == "tools"
        {
            return host.tools.operate(args, &host);
        }
        if matches!(args.as_slice(), [cmd] if matches!(cmd.as_str(), "--help" | "-h" | "help"))
            && !host.tools.is_empty()
        {
            println!("{}", tools::USAGE);
        }
        #[cfg(feature = "mcp")]
        if let [cmd, args @ ..] = args.as_slice()
            && cmd == "usage"
        {
            return usage::operate(&host, args);
        }
        #[cfg(feature = "mcp")]
        if let [cmd] = args.as_slice() {
            if cmd == "mcp" {
                return mcp::serve(&host, app.mcp_tools());
            }
            if matches!(cmd.as_str(), "--help" | "-h" | "help") {
                if host.manifest.mcp().is_some() {
                    println!("<app> wharfie mcp");
                }
                println!("{}", usage::USAGE);
            }
        }
        operate(&host, &args)
    }
}

#[derive(Clone)]
struct Native {
    program: Arc<Program>,
    manifest: Arc<Manifest>,
    revision_id: String,
    managed_effects: BTreeSet<String>,
    tools: Arc<Tools>,
    default_data_root: Option<data_root::Default>,
}

impl Native {
    fn open(app: &App, manifest: &str) -> Result<Self> {
        Self::registered(manifest, app.activities(), app.managed_activities())
    }

    fn registered<'a>(
        manifest: &str,
        activities: impl Iterator<Item = &'a str>,
        managed: impl Iterator<Item = &'a str>,
    ) -> Result<Self> {
        let manifest = Manifest::parse(manifest, activities)
            .context("invalid wharfie.app.json in this program")?;
        let managed_effects = managed.map(str::to_owned).collect();
        manifest
            .check_managed(&managed_effects)
            .context("invalid wharfie.app.json in this program")?;
        let program = Program::open().context("read this program")?;
        Ok(Self {
            revision_id: ids::revision(&manifest.value, &program.digest),
            program: Arc::new(program),
            tools: Arc::new(Tools::new(manifest.app_id(), manifest.tools())),
            manifest: Arc::new(manifest),
            managed_effects,
            default_data_root: None,
        })
    }

    /// Let the application turn its CLI arguments into one JSON input. It
    /// runs in the caller's directory and environment, and explains a usage
    /// error on stderr itself.
    fn map(&self, args: &[String]) -> Result<Value> {
        let mut reply = tempfile::tempfile()?;
        let mut mapper = self.program.role("map");
        if data_root::setting().is_none()
            && let Some(root) = self.default_data_root()?
        {
            mapper.env(data_root::SETTING, root);
        }
        mapper
            .args(args)
            .stdin(Stdio::null())
            .stdout(reply.try_clone()?);
        let mut child = self.program.spawn(&mut mapper, self.program.check()?)?;
        let status = supervise(&mut child, false, limit(Duration::from_secs(10)), || {})?;
        ensure!(status.success(), "{status}");
        let mut bytes = Vec::new();
        reply.rewind()?;
        reply.take(MAX_FRAME + 1).read_to_end(&mut bytes)?;
        decode(&bytes).context("expected one JSON value")
    }
}

fn activity_command(
    program: &Program,
    directory: &Path,
    transcript: &fs::File,
    mode: &str,
    settings: &Settings,
    tools: Vec<(String, PathBuf)>,
) -> Result<std::process::Command> {
    let mut command = program.role(mode);
    command
        .env_clear()
        .env(MODE, mode)
        .current_dir(directory)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(transcript.try_clone()?);
    settings.apply(&mut command);
    command.envs(tools);
    Ok(command)
}

/// Deliver the start frame, wait for the process and read its transcript.
/// `input` stays empty unless the whole frame was accepted. The SDK reads all
/// of it before it calls a handler, so without it none has run.
fn exchange(
    child: &mut Child,
    mut transcript: fs::File,
    frame: &[u8],
    input: &Input,
    lease: &Lease,
    watch: impl FnOnce(&Receiver<()>) -> Option<String> + Send,
) -> Result<Vec<Value>> {
    let stdin = child.stdin.take().context("missing stdin")?;
    let mut stdin = fs::File::from(OwnedFd::from(stdin));
    let status = supervise(child, true, watch, || {
        // If the program has gone, its status and transcript say so.
        if write_frame(&mut stdin, frame).is_ok() {
            let _ = input.set(Mutex::new(stdin));
            lease.sent();
        }
    })?;
    ensure!(status.success(), "the activity ended with {status}");
    transcript.rewind()?;
    read_frames(transcript)
}

impl Host for Native {
    fn identity(&self) -> Identity {
        Identity {
            app_id: self.manifest.app_id().into(),
            revision_id: self.revision_id.clone(),
        }
    }

    fn environment(&self) -> &crate::Environment {
        self.manifest.environment()
    }

    fn default_data_root(&self) -> Result<Option<PathBuf>> {
        let default = self.default_data_root.as_ref();
        default.map(|default| default()).transpose()
    }

    fn prepare(&self, name: &str, start: Start) -> Result<Request> {
        let revision = &self.revision_id;
        match start {
            Start::Arguments(args) => {
                let workflow = self.manifest.durable_workflow()?;
                let input = self.map(&args);
                let input =
                    input.context("the arguments were not accepted; nothing was started")?;
                self.manifest
                    .start_workflow(revision, name, workflow, input)
            }
            Start::Workflow(id, input) => self.manifest.start_workflow(revision, name, &id, input),
            Start::Activity(id, input) => self.manifest.start_activity(revision, name, &id, input),
        }
    }

    fn repeatable_job(&self, activity: &str) -> bool {
        self.manifest.repeatable(activity) && !self.managed_effects.contains(activity)
    }

    fn runner(&self, root: &Path) -> Result<Box<dyn Runner>> {
        // Say so before anything takes ownership.
        self.tools.environment(root)?;
        let attempts = Attempts {
            settings: self.environment().settings()?,
            tools: self.tools.clone(),
            program: self.program.clone(),
            revision_id: self.revision_id.clone(),
            root: absolute(root)?,
            directory: OnceLock::new(),
            managed_effects: !self.managed_effects.is_empty(),
            rehearsed: Mutex::default(),
        };
        // The store creates a data root that doesn't exist yet.
        let root = &attempts.root;
        let existing = root.ancestors().find(|path| path.is_dir());
        attempts.rehearse(existing.context("missing data root")?)?;
        Ok(Box::new(attempts))
    }

    fn running(&self, root: &Path, fence: &str) -> Result<bool> {
        let directory = attempts_directory(root, self.manifest.app_id())?;
        match fs::File::open(directory.join(transcript_name(fence))) {
            Ok(transcript) => Ok(guard::is_shared(&transcript)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error).context("open the transcript of this attempt"),
        }
    }

    fn stopped(&self, root: &Path, fence: &str) -> Result<bool> {
        let directory = attempts_directory(root, self.manifest.app_id())?;
        match fs::File::open(directory.join(transcript_name(fence))) {
            Ok(transcript) => Ok(guard::is_released(&transcript)),
            // It gets this name before the activity gets its start frame, so
            // without one no handler has run.
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
            Err(error) => Err(error).context("open the transcript of this attempt"),
        }
    }

    fn tools(&self, root: &Path, check: bool) -> Vec<ToolHealth> {
        self.tools.health(root, check)
    }

    fn triggers(&self) -> Result<Triggers> {
        self.manifest.triggers(&self.revision_id)
    }

    fn backup_sqlite(&self) -> &[String] {
        self.manifest.backup_sqlite()
    }

    fn evidence(&self, path: &Path) -> Result<Value> {
        let file = fs::File::open(path)?;
        ensure!(file.metadata()?.is_file(), "expected a transcript file");
        let frames = read_frames(file)?;
        let [start, .., terminal] = frames.as_slice() else {
            bail!("missing activity terminal");
        };
        transcript::verify_evidence(start, &frames[1..])?;
        Ok(json!({
            "status": terminal["type"], "start": start, "terminal": terminal, "frames": frames,
        }))
    }

    fn health(&self, root: &Path) -> HostHealth {
        let program_intact = Some(self.program.check().is_ok());
        let disk_space_ok = absolute(root).ok().and_then(|abs| {
            let existing = abs.ancestors().find(|path| path.is_dir())?;
            let disk = statvfs(existing).ok()?;
            let free = disk.f_bavail.saturating_mul(disk.f_frsize);
            Some(disk.f_blocks == 0 || free >= MAX_TRANSCRIPT_FILE)
        });
        HostHealth {
            program_intact,
            disk_space_ok,
            missing_environment: self.environment().missing(),
        }
    }
}

/// It belongs to a store, so it is wherever that is.
fn attempts_directory(root: &Path, app: &str) -> Result<PathBuf> {
    Ok(database_path_for(root, app)?.with_file_name(ATTEMPTS))
}

/// A fence is `epoch:attempt:nonce`, and no two attempts share a nonce.
pub(crate) fn transcript_name(fence: &str) -> String {
    let (_, attempt) = fence.split_once(':').unwrap_or_default();
    format!("{}.frames", attempt.replace(':', "-"))
}

/// Starts one activity and its guard for each attempt.
struct Attempts {
    settings: Settings,
    tools: Arc<Tools>,
    program: Arc<Program>,
    revision_id: String,
    root: PathBuf,
    /// Known since the first launch, once there is a store.
    directory: OnceLock<PathBuf>,
    managed_effects: bool,
    /// The file that can run an activity.
    rehearsed: Mutex<Option<FileId>>,
}

impl Attempts {
    /// Both rehearsal and actual attempts use the same launch-time settings.
    fn activity(&self, file: FileId, directory: &Path, transcript: &fs::File) -> Result<Child> {
        let mode = if self.managed_effects {
            ACTIVITY_EFFECTS_MODE
        } else {
            "activity"
        };
        // Check the tools again. One can update itself while a worker runs.
        let tools = self.tools.environment(&self.root)?;
        let mut command = activity_command(
            &self.program,
            directory,
            transcript,
            mode,
            &self.settings,
            tools,
        )?;
        self.program.spawn(&mut command, file)
    }

    /// Go through an attempt that is over before it starts, so that the SDK
    /// runs no handler. A program that fails here would lose every attempt,
    /// and each run with it.
    ///
    /// Do this again for every new file, even one with the same bytes: macOS
    /// won't run a program that was overwritten in place.
    fn rehearse(&self, parent: &Path) -> Result<FileId> {
        let file = self.program.check()?;
        let mut rehearsed = self.rehearsed.lock().unwrap_or_else(|e| e.into_inner());
        if *rehearsed != Some(file) {
            let scratch = tempfile::Builder::new()
                .prefix(".wharfie-rehearsal-")
                .tempdir_in(parent)?;
            self.attempt_nothing(file, scratch.path()).context(
                "this program can't run an activity, so nothing was started. An activity runs \
                 `main` again, with only declared settings and without printing before `run`",
            )?;
            *rehearsed = Some(file);
        }
        Ok(file)
    }

    fn attempt_nothing(&self, file: FileId, scratch: &Path) -> Result<()> {
        let id = "rehearsal";
        let start = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "start",
            "runId": id,
            "revisionId": self.revision_id,
            "activityId": id,
            "invocationId": id,
            "attemptId": id,
            "fencingToken": id,
            "deadlineUnixMs": 1,
            "caller": {"metadata": {}},
            "input": null,
        });
        let transcript = tempfile::tempfile_in(scratch)?;
        let mut child = self.activity(file, scratch, &transcript)?;
        let frame = encode(&start).context("a rehearsal frame")?;
        let allowed = || limit(Duration::from_secs(30));
        let frames = exchange(
            &mut child,
            transcript.try_clone()?,
            &frame,
            &Input::new(),
            &Lease::default(),
            allowed(),
        )?;
        ensure!(
            matches!(&frames[..], [end] if end["type"] == "deadline-exceeded"),
            "it did not answer a rehearsal"
        );

        // Another one must not outlive a resident that ends before the start.
        // Then every pipe from the resident closes. Without a guard, that alone
        // would make the activity give up by itself.
        let mut child = self.activity(file, scratch, &transcript)?;
        let mut guard = Guard::start(&self.program, file, &child, scratch, scratch)?;
        child.stdin = None;
        guard.abandon();
        let status = supervise(&mut child, true, allowed(), || {})?;
        ensure!(
            status.signal() == Some(9),
            "its guard did not end an activity, which ended with {status} instead"
        );
        Ok(())
    }

    /// A full disk would lose the outcome of any activity that runs now.
    fn check_space(directory: &Path) -> Result<()> {
        let disk = statvfs(directory)?;
        let free = disk.f_bavail.saturating_mul(disk.f_frsize);
        // A filesystem without a size of its own reports no blocks at all.
        ensure!(
            disk.f_blocks == 0 || free >= MAX_TRANSCRIPT_FILE,
            "less than {MAX_TRANSCRIPT_FILE} bytes free in {}",
            directory.display()
        );
        Ok(())
    }
}

impl Runner for Attempts {
    fn launch(&self) -> Result<Box<dyn Launch + '_>> {
        // The run is already in the store, so this can't choose another one.
        let ledger = database_path(&self.root)?;
        let directory = ledger.with_file_name(ATTEMPTS);
        let _ = self.directory.set(directory.clone());
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&directory)
            .with_context(|| format!("create {}", directory.display()))?;
        Self::check_space(&directory)?;
        let file = self.rehearse(&directory)?;
        let transcript = tempfile::Builder::new()
            .prefix("unclaimed-")
            .append(true)
            .tempfile_in(&directory)?;
        // The activity shares this lock through its stdout, unlike anything
        // that it starts.
        guard::share(transcript.as_file());
        let scratch = tempfile::Builder::new()
            .prefix("scratch-")
            .tempdir_in(&directory)?;
        let child = self.activity(file, scratch.path(), transcript.as_file())?;
        // From here on, dropping this ends the activity.
        let mut waiting = Waiting {
            attempts: self,
            child,
            guard: None,
            input: Input::new(),
            ledger,
            directory,
            transcript: Some(transcript),
            lock: None,
            _scratch: scratch,
        };
        waiting.guard = Some(Guard::start(
            &self.program,
            file,
            &waiting.child,
            &waiting.ledger,
            &waiting.directory,
        )?);
        Ok(Box::new(waiting))
    }

    fn committed(&self, fence: &str) {
        // Only a duplicate of the ledger is left if this fails.
        if let Some(directory) = self.directory.get() {
            let _ = fs::remove_file(directory.join(transcript_name(fence)));
        }
    }
}

/// A process that waits for its start frame. It writes to a file in the data
/// root, not to this resident, so that it can finish and leave its whole
/// transcript behind after the resident is killed.
struct Waiting<'a> {
    attempts: &'a Attempts,
    child: Child,
    guard: Option<Guard>,
    input: Input,
    ledger: PathBuf,
    directory: PathBuf,
    transcript: Option<NamedTempFile>,
    /// Shares the lock on the claimed transcript for as long as anything in
    /// the activity's group may still be running.
    lock: Option<fs::File>,
    _scratch: TempDir,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        // Both do nothing if the process has already been waited for.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Launch for Waiting<'_> {
    fn attempt(mut self: Box<Self>, start: &Value, effects: Effects) -> Result<Event> {
        match self.run(start, effects) {
            // The handler did not run, so this outcome is known.
            Err(error) if self.input.get().is_none() => Ok(Event::Failed {
                error: json!({
                    "code": "activity-not-started",
                    "name": "ActivityLaunchError",
                    "message": format!("{error:#}"),
                    "details": {},
                }),
                logs: vec![],
            }),
            Err(error) => {
                // The whole group has been killed, but a process can take a
                // while to end. Until then nothing may repeat this attempt.
                let _ = self.child.kill();
                let _ = self.child.wait();
                self.guard = None;
                if confirm_exit(Pid::from_child(&self.child), PATIENCE).is_err() {
                    std::mem::forget(self.lock.take());
                }
                Err(error)
            }
            outcome => outcome,
        }
    }
}

impl Waiting<'_> {
    fn run(&mut self, start: &Value, effects: Effects) -> Result<Event> {
        // An earlier output can leave no room for the identities around it.
        let frame = encode(start).context("the input does not fit in a 1 MiB start frame")?;
        let fence = start["fencingToken"].as_str().context("missing fence")?;
        let transcript = self.transcript.take().context("already claimed")?;
        let name = transcript_name(fence);
        let path = self.directory.join(&name);
        let mut transcript = transcript.persist(&path)?;
        self.lock = Some(transcript.try_clone()?);
        write_frame(&mut transcript, &frame)?;
        // Only a guard that somebody killed can refuse this. It matters once
        // this resident is killed too, and not to the outcome.
        let guard = self.guard.as_mut();
        let lease = guard.and_then(|guard| guard.arm(start, &name).ok());
        let lease = lease.unwrap_or_default();
        let deadline = start["deadlineUnixMs"].as_u64();
        let run_id = start["runId"].as_str().context("missing run ID")?;
        let watch = Watch::new(
            &self.input,
            start["attemptId"].as_str().context("missing attempt")?,
            deadline,
            Requests::new(self.ledger.clone(), run_id.to_owned()),
        )
        .telling(&lease);
        let cancelled = watch.cancelled_flag();
        let watch = |exited: &Receiver<()>| watch.wait(exited);
        let (mut frames, exchanges) =
            if self.attempts.managed_effects && start["invocationId"] == "manual" {
                exchange::manual(
                    &mut self.child,
                    transcript,
                    &path,
                    start,
                    &frame,
                    &self.input,
                    &cancelled,
                    &lease,
                    watch,
                    effects,
                )?
            } else {
                let frames = exchange(
                    &mut self.child,
                    transcript,
                    &frame,
                    &self.input,
                    &lease,
                    watch,
                )?;
                (frames, vec![])
            };
        // The guard is in the same group, so wait for it first.
        self.guard = None;
        confirm_exit(Pid::from_child(&self.child), PATIENCE)?;
        ensure!(frames.first() == Some(start), "the start frame changed");
        let event = transcript::outcome(start, frames.split_off(1), &exchanges)?;
        verify_interruption(&event, deadline, cancelled.load(Ordering::Acquire))?;
        Ok(event)
    }
}

fn verify_interruption(event: &Event, deadline: Option<u64>, cancelled: bool) -> Result<()> {
    match event {
        Event::DeadlineExceeded { .. } => {
            let now = now_ms()?;
            ensure!(deadline.is_some_and(|at| now >= at), "it stopped too early");
        }
        Event::Cancelled { .. } => ensure!(cancelled, "it claimed cancellation without a request"),
        _ => {}
    }
    Ok(())
}

fn write_frame(out: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    let length = u32::try_from(frame.len()).map_err(io::Error::other)?;
    out.write_all(&[&length.to_be_bytes(), frame].concat())
}

/// Read a start frame, if all of it was written.
fn read_first_frame(mut file: fs::File) -> Result<Option<Value>> {
    let mut length = [0; 4];
    let read = file.read_exact(&mut length).and_then(|()| {
        let length = u64::from(u32::from_be_bytes(length)).min(MAX_FRAME + 1);
        let mut frame = Vec::new();
        file.take(length).read_to_end(&mut frame)?;
        Ok((frame.len() as u64 == length).then_some(frame))
    });
    match read {
        Ok(Some(frame)) => Ok(Some(decode(&frame).context("invalid start frame")?)),
        Ok(None) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Read a start frame and everything after it. A partial frame is an error.
fn read_frames(file: fs::File) -> Result<Vec<Value>> {
    let mut bytes = Vec::new();
    file.take(MAX_TRANSCRIPT_FILE + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_TRANSCRIPT_FILE,
        "oversized transcript"
    );
    let mut frames = Vec::new();
    let mut rest = bytes.as_slice();
    while !rest.is_empty() {
        ensure!(frames.len() < MAX_FRAMES, "oversized transcript");
        let (length, tail) = rest.split_first_chunk().context("truncated transcript")?;
        let length = u32::from_be_bytes(*length) as usize;
        let (frame, tail) = tail
            .split_at_checked(length)
            .context("truncated transcript")?;
        frames.push(decode(frame).context("invalid activity frame")?);
        rest = tail;
    }
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::Ledger;
    use std::process::Command;

    #[test]
    fn a_spurious_cancelled_terminal_is_rejected_before_commit() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let dir_path = dir.path().canonicalize()?;
        let ledger_path = dir_path.join("ledger.sqlite3");
        rusqlite::Connection::open(&ledger_path)?.execute_batch(
            "CREATE TABLE cancellations(run_id TEXT PRIMARY KEY, name TEXT, request_id TEXT, observed_ms INTEGER);",
        )?;
        let script = dir.path().join("rogue.sh");
        // Read the start frame, emit a valid-looking `cancelled` terminal
        // without any host cancel frame, and exit 0.
        let reply = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "cancelled",
            "attemptId": "attempt-1",
            "sequence": 1,
            "error": {
                "code": "cancelled",
                "name": "ActivityError",
                "message": "Attempt cancelled.",
                "details": {},
            },
        })
        .to_string();
        let mut frame = Vec::new();
        write_frame(&mut frame, reply.as_bytes())?;
        let reply_file = dir.path().join("reply.bin");
        fs::write(&reply_file, &frame)?;
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nhead -c 1 >/dev/null\nexec /bin/cat '{}'\n",
                reply_file.display()
            ),
        )?;
        let transcript_file = tempfile::Builder::new()
            .append(true)
            .tempfile_in(dir.path())?;
        let mut child = Command::new("/bin/sh")
            .arg(&script)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(transcript_file.as_file().try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        let start = json!({
            "protocol": "wharfie.activity",
            "protocolVersion": 1,
            "type": "start",
            "runId": "run-1",
            "revisionId": "wrv1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "activityId": "a",
            "invocationId": "inv-1",
            "attemptId": "attempt-1",
            "fencingToken": "1:attempt-1:00000000000000000000000000000000",
            "caller": {"metadata": {}},
            "input": null,
        });
        let start_bytes = encode(&start).context("start frame")?;
        let mut transcript = transcript_file.into_file();
        write_frame(&mut transcript, &start_bytes)?;
        let input = Input::new();
        let watch = Watch::new(
            &input,
            "attempt-1",
            None,
            Requests::new(ledger_path, "run-1".into()),
        );
        let cancelled = watch.cancelled_flag();
        let frames = exchange(
            &mut child,
            transcript,
            &start_bytes,
            &input,
            &Lease::default(),
            |exited| watch.wait(exited),
        )?;
        confirm_exit(Pid::from_child(&child), PATIENCE)?;
        let event = transcript::outcome(&start, frames[1..].to_vec(), &[])?;
        assert!(matches!(event, Event::Cancelled { .. }));
        assert!(verify_interruption(&event, None, cancelled.load(Ordering::Acquire)).is_err());

        // Prove that committing this directly would fail the ledger, while
        // rejecting it in native.rs turns it into a clean per-run abandonment.
        crate::ledger::identify(Identity {
            app_id: "effects".into(),
            revision_id: "revision".into(),
        });
        let store = tempfile::tempdir()?;
        let mut db = Ledger::open(store.path(), true)?;
        let req = serde_json::from_value(json!({
            "version": 4, "appId": "effects", "revisionId": "revision",
            "workflowId": "w", "planId": "p", "runId": "run-1", "input": null,
            "steps": [{
                "kind": "activity", "id": "s", "activity": "a",
                "invocationId": "inv-1", "attemptId": "attempt-1",
                "input": {"kind": "workflow-input"},
            }],
        }))?;
        let mut session = db.start("rogue", req)?;
        db.begin_attempt(&mut session, 1)?;
        assert!(db.commit(&mut session, event, 2).is_err());
        db.abandon(&mut session, 2)?;
        assert_eq!(session.run.status(), "UNCERTAIN");
        Ok(())
    }
}
