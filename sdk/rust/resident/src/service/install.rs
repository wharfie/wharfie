//! One installer per login job, for either service manager. Admission is the
//! commit record: before handoff we can put back the old job; afterwards only
//! the selected executable may start. Rollback is another reviewed handoff.
mod files;
mod launchd;
mod systemd;
#[cfg(test)]
mod tests;

use super::{Manager, Service};
use crate::{
    Host, Identity, Schedule,
    ledger::{Ledger, admission, inspect, jobs},
    login, now_ms,
    operator::USAGE,
    warning::warn,
};
use anyhow::{Context, Result, bail, ensure};
use files::Files;
use launchd::Mac;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};
use systemd::Systemd;

const WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq)]
enum Loaded {
    /// Not running, and the next login won't start it either.
    Absent,
    Stopped,
    Transition,
    Running(u32),
}

/// One service manager, as launchd sees a job. What to do with the job, in
/// which order and when to go back is decided here for all of them.
trait Supervisor {
    fn manager(&self) -> Manager;

    /// Refuse a login that can't have the job before anything is paused.
    fn prepare(&self, _: &Files) -> Result<()> {
        Ok(())
    }

    /// Why an installed job might not be running when it's expected to.
    fn advice(&self) -> Option<String> {
        None
    }

    /// Refuses any other job than the expected one.
    fn inspect(&self, files: &Files, expected: Option<&Job>) -> Result<Loaded>;

    /// The definition is in place, perhaps again. Every login must find it.
    fn published(&self, _: &Files) -> Result<()> {
        Ok(())
    }

    /// The definition of an absent job is gone.
    fn removed(&self, _: &Files) -> Result<()> {
        Ok(())
    }

    /// Ask the job to stop, now and for good. It can outlive this call.
    fn bootout(&self, files: &Files) -> Result<()>;
    fn bootstrap(&self, files: &Files, job: &Job) -> Result<()>;
    fn kickstart(&self, files: &Files, job: &Job) -> Result<()>;

    fn legacy(&self, files: &Files, executable: &Path) -> Result<String> {
        // Only the operator's explicit --adopt argument, never an executable
        // discovered in a definition. Reproduce plain settings in the
        // caller's env.
        let action = self.manager().action();
        let (status, definition) = login::capture(
            Command::new(executable)
                .args(["wharfie", "service", action])
                .env(crate::data_root::SETTING, &files.root),
            WAIT,
        )
        .with_context(|| format!("could not render the old {}", self.manager().definition()))?;
        ensure!(
            status.success(),
            "old service {action} failed; check its settings"
        );
        Ok(definition)
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Job {
    revision: String,
    program: PathBuf,
    digest: String,
    definition: String,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    // The OPEN version that will commit this change. A first install
    // already has its selected revision and needs no pause.
    version: u64,
    next: Option<Job>,
    reset: Vec<String>,
    restart: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    label: String,
    root: PathBuf,
    current: Option<Job>,
    previous: Option<PathBuf>,
    pending: Option<Pending>,
    last_reset: Vec<String>,
    adopted_from: Option<PathBuf>,
}

struct Request<'a> {
    install: bool,
    adopt: Option<&'a Path>,
    reset: &'a [String],
}

impl<'a> Request<'a> {
    fn parse(action: &str, options: &'a [String]) -> Result<Self> {
        let install = action == "install";
        let (adopt, rest) = match options {
            [flag, old, rest @ ..] if flag == "--adopt" && Path::new(old).is_absolute() => {
                (Some(Path::new(old)), rest)
            }
            _ => (None, options),
        };
        let reset = match rest {
            [] => &[][..],
            [flag, ids @ ..]
                if install
                    && flag == "--reset-schedule"
                    && !ids.is_empty()
                    && ids.iter().all(|id| wharfie_app::host::logical_id(id)) =>
            {
                ids
            }
            _ => bail!("{USAGE}"),
        };
        Ok(Self {
            install,
            adopt,
            reset,
        })
    }
}

pub(crate) fn run(host: &dyn Host, root: &Path, action: &str, options: &[String]) -> Result<Value> {
    let request = Request::parse(action, options)?;
    let manager: Box<dyn Supervisor> = if cfg!(target_os = "macos") {
        Box::new(Mac::login()?)
    } else {
        Box::new(Systemd::login()?)
    };
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .context("expected an absolute home directory")?;
    let installer = Installer::open(host, &home, root, manager.as_ref())?;
    installer.apply(&env::current_exe()?, request)
}

struct Installer<'a> {
    host: &'a dyn Host,
    id: Identity,
    schedules: Vec<Schedule>,
    files: Files,
    launch: &'a dyn Supervisor,
    wait: Duration,
}

#[derive(PartialEq)]
enum Target {
    Running,
    Idle,
}

fn version(status: &Value) -> Result<u64> {
    status["version"]
        .as_u64()
        .context("missing admission version")
}

fn drainable(status: &Value) -> Result<()> {
    let q = &status["quiescence"];
    if let Some(reason) = jobs::refusal(q) {
        bail!("{reason}");
    }
    ensure!(
        q["uncertain"] == 0,
        "UNCERTAIN work; reconcile before switching"
    );
    ensure!(
        status["scheduleError"].is_null(),
        "check scheduleError in admission status"
    );
    Ok(())
}

fn dead_service(status: &Value) -> bool {
    let r = &status["recorded"];
    (r["mode"] == "RUNNING" || r["mode"] == "DRAINING")
        && r["workerAlive"] == false
        && r["epoch"].is_i64()
        && r["managedWorkerEpoch"] == r["epoch"]
}

fn approve(status: &Value, named: &[String]) -> Result<()> {
    let expected: Vec<String> = serde_json::from_value(status["resetSchedules"].clone())?;
    let mut actual = named.to_vec();
    actual.sort();
    if actual != expected {
        ensure!(!expected.is_empty(), "no schedules need --reset-schedule");
        bail!(
            "new, changed or removed schedules won't catch up; review and supply exactly --reset-schedule {}",
            expected.join(" ")
        );
    }
    Ok(())
}

impl<'a> Installer<'a> {
    fn open(
        host: &'a dyn Host,
        home: &Path,
        root: &Path,
        launch: &'a dyn Supervisor,
    ) -> Result<Self> {
        let id = host.identity();
        Ok(Self {
            files: Files::open(home, root, &id.app_id, launch.manager())?,
            schedules: host.triggers()?.schedules,
            id,
            host,
            launch,
            wait: WAIT,
        })
    }

    fn status(&self) -> Result<Value> {
        admission::host_status(&self.files.root, self.host, &self.schedules, now_ms()?)
    }

    fn ledger(&self, job: &Job) -> Result<Ledger> {
        let id = Identity {
            app_id: self.id.app_id.clone(),
            revision_id: job.revision.clone(),
        };
        Ledger::open_with_identity(&self.files.root, false, id, true)
    }

    fn adopt(&self, path: &Path, status: &Value) -> Result<Job> {
        let revision = status["selectedRevisionId"]
            .as_str()
            .context("no selected revision to adopt")?;
        let program = path.canonicalize()?;
        let digest = files::digest(std::fs::File::open(&program)?)?;
        let definition = self.launch.legacy(&self.files, &program)?;
        ensure!(
            self.files.published()?.as_ref() == Some(&definition),
            "old service {} output does not match; check app, root and settings",
            self.launch.manager().action()
        );
        let job = Job {
            program,
            revision: revision.into(),
            digest,
            definition,
        };
        self.files.check_definition(&job)?;
        if let Loaded::Running(pid) = self.launch.inspect(&self.files, Some(&job))? {
            ensure!(
                self.owns(&job, status, pid)?,
                "cannot verify the worker of the {} to adopt",
                self.launch.manager().definition()
            );
        }
        self.files.stage(&job.program, revision, &job.digest, || {
            ensure!(
                files::digest(std::fs::File::open(&job.program)?)? == job.digest,
                "adopted executable changed"
            );
            Ok(())
        })?;
        Ok(job)
    }

    fn apply(&self, source: &Path, request: Request<'_>) -> Result<Value> {
        self.launch.prepare(&self.files)?;
        self.recover(Some(&request))
            .context("interrupted service change; inspect admission status and the login job")?;
        self.apply_at(source, request, &self.status()?)
    }

    fn apply_at(&self, source: &Path, request: Request<'_>, status: &Value) -> Result<Value> {
        let mut state = self.files.load()?;
        ensure!(
            status["state"] == "OPEN",
            "admission already paused; inspect admission status"
        );
        let unmanaged = state.current.is_none();
        if unmanaged {
            state.root = self.files.root.clone();
            state.label = self.files.label.clone();
            if self.files.published()?.is_some() {
                let path = request.adopt.with_context(|| {
                    format!("unmanaged {}; for an unedited generated one use --adopt /absolute/path/to/old-executable",
                        self.launch.manager().definition())
                })?;
                let job = self.adopt(path, status)?;
                state.adopted_from = Some(path.to_owned());
                state.current = Some(job);
            } else {
                ensure!(
                    request.adopt.is_none(),
                    "no generated {} to adopt at {}",
                    self.launch.manager().definition(),
                    self.files.path.display()
                );
            }
        }
        let old = state.current.as_ref();
        self.files.require(old)?;
        let loaded = self.launch.inspect(&self.files, old)?;
        if let Some(job) = old {
            self.files.verify(job)?;
            ensure!(
                status["selectedRevisionId"] == job.revision,
                "installed job disagrees with admission status"
            );
        } else {
            ensure!(loaded == Loaded::Absent, "unmanaged login job");
            if !request.install {
                return Ok(self.receipt(&state));
            }
            ensure!(
                status["controlStore"] == "absent"
                    || status["selectedRevisionId"] == self.id.revision_id,
                "install the selected executable first"
            );
        }
        let handoff = request.install && old.is_some_and(|job| job.revision != self.id.revision_id);
        if handoff {
            drainable(status)?;
        }
        let next = if request.install {
            // On macOS the installer itself needs the session this worker does.
            ensure!(
                self.launch.manager() == Manager::Launchd
                    || !self.schedules.iter().any(|schedule| schedule.run_at_login),
                "a schedule with runAtLogin requires a macOS GUI user session; this revision's worker can't start here"
            );
            if handoff || unmanaged {
                approve(status, request.reset)?;
            }
            super::warn_secrets(self.host);
            if let Some(advice) = self.launch.advice() {
                warn(format_args!("{advice}"));
            }
            Some(self.files.candidate(self.host, source)?)
        } else {
            None
        };
        if !unmanaged && (request.adopt.is_some() || (!handoff && !request.reset.is_empty())) {
            // Lost reply: the entire rendered job and both options must match
            // the same commit. A settings refresh is a new operation.
            ensure!(
                old == next.as_ref()
                    && request.reset == state.last_reset
                    && request.adopt == state.adopted_from.as_deref(),
                "already managed; omit --adopt and --reset-schedule"
            );
        }
        if old != next.as_ref() || unmanaged {
            ensure!(
                status["scheduleError"].is_null(),
                "check scheduleError in admission status"
            );
        }
        if unmanaged && old.is_some() {
            self.files.save(&state)?;
        }
        if old != next.as_ref() {
            let change = self.change(&mut state, next, request.reset, status);
            if let Err(error) = change {
                if let Err(recovery) = self.recover(None) {
                    return Err(error.context(format!(
                        "recovery incomplete ({recovery:#}); inspect admission status and rerun"
                    )));
                }
                return Err(error.context("service change failed; check admission status and doctor --require-worker; retry service install with the selected revision if offline"));
            }
            self.recover(None)
                .context("selection committed; rerun to finish publishing the job")?;
            state = self.files.load()?;
        }
        if let Some(job) = &state.current {
            // Someone may have turned an installed job off for later logins.
            let started = self
                .launch
                .published(&self.files)
                .and_then(|()| self.worker(job, Target::Running));
            started.and_then(|()| self.health(job)).with_context(|| {
                format!("{} is selected; inspect doctor --require-worker and retry service install; previous executable: {}",
                    job.revision, state.previous.as_deref().map_or_else(|| "none".into(), |p| p.display().to_string()))
            })?;
        }
        Ok(self.receipt(&state))
    }

    fn receipt(&self, state: &State) -> Value {
        json!({
            "kind": "wharfie.resident.service", "schemaVersion": 1, "label": self.files.label,
            "installed": state.current.is_some(), "dataRoot": self.files.root,
            "executable": state.current.as_ref().map(|j| &j.program),
            "revisionId": state.current.as_ref().map(|j| &j.revision),
            "previousExecutable": state.previous,
        })
    }

    fn change(
        &self,
        state: &mut State,
        next: Option<Job>,
        reset: &[String],
        status: &Value,
    ) -> Result<()> {
        let version = version(status)?;
        let Some(old) = state.current.as_ref() else {
            ensure!(
                status["controlStore"] == "absent" || status["quiescence"]["authorityIdle"] == true,
                "stop the current worker or foreground run first"
            );
            let db = Ledger::open_with_identity(&self.files.root, true, self.id.clone(), true)?;
            let _exclusive = Service::claim_for(&self.files.root, &self.id.app_id)?;
            let current = self.status()?;
            ensure!(
                current["state"] == "OPEN"
                    && current["version"] == version
                    && db.worker_status()?["status"] == "IDLE",
                "store changed during installation"
            );
            state.pending = Some(Pending {
                version,
                next,
                reset: vec![],
                restart: false,
            });
            return self.files.save(state);
        };
        let handoff = next
            .as_ref()
            .is_some_and(|job| job.revision != old.revision);
        if !dead_service(status) {
            self.owner(old, status)?;
        }
        let mut db = self.ledger(old)?;
        db.pause(version, Some(&self.files.label))?;
        let paused = version + 1;
        let status = self.paused(old, paused, handoff)?;
        if handoff {
            if status["quiescence"]["runsQuiescent"] != true
                && (dead_service(&status) || status["quiescence"]["authorityIdle"] == true)
            {
                // Only run the previous queue when there's work to finish.
                self.worker(old, Target::Running)?;
            }
            self.wait_for(
                "work did not drain; check timers, signals and writers in admission status",
                || {
                    let status = self.paused(old, paused, true)?;
                    if status["quiescence"]["runsQuiescent"] == true {
                        return Ok(true);
                    }
                    self.owner(old, &status)?;
                    Ok(false)
                },
            )?;
        }
        self.files.require(Some(old))?;
        let status = self.paused(old, paused, handoff)?;
        let dead = dead_service(&status);
        if !dead {
            self.owner(old, &status)?;
        }
        let restart = status["recorded"]["managedWorkerActive"] == true;
        state.pending = Some(Pending {
            version: paused + 1,
            next,
            reset: reset.to_vec(),
            restart,
        });
        self.files.save(state)?;
        if dead || (!handoff && restart && old.program == self.files.copy_path(&old.revision)?) {
            // Fence even a dead managed epoch *before* waking it. Admission
            // pause alone doesn't stop a worker taking queued work.
            let guard = dead
                .then(|| Service::claim_for(&self.files.root, &self.id.app_id))
                .transpose()?;
            db.request_stop(
                status["recorded"]["epoch"]
                    .as_i64()
                    .context("missing worker epoch")?,
            )?;
            drop(guard);
            self.worker(old, Target::Idle)?;
            self.paused(old, paused, handoff)?;
        }
        self.files.require(Some(old))?;
        if self.launch.inspect(&self.files, Some(old))? != Loaded::Absent {
            self.launch.bootout(&self.files)?;
        }
        let mut exclusive = None;
        self.wait_for(
            "worker did not stop or store not ready for handoff; inspect admission status",
            || {
                let status = self.paused(old, paused, handoff)?;
                if self.launch.inspect(&self.files, Some(old))? != Loaded::Absent
                    || status["quiescence"]["authorityIdle"] != true
                    || (handoff && status["quiescence"]["readyForHandoff"] != true)
                {
                    return Ok(false);
                }
                // release_worker commits IDLE before the service lock drops.
                exclusive = self.try_claim()?;
                Ok(exclusive.is_some())
            },
        )?;
        let status = self.paused(old, paused, handoff)?;
        ensure!(
            status["quiescence"]["authorityIdle"] == true
                && (!handoff || status["quiescence"]["readyForHandoff"] == true),
            "store no longer ready"
        );
        if let Some(job) = state.pending.as_ref().and_then(|p| p.next.as_ref()) {
            self.files.verify(job)?;
        }
        if handoff {
            approve(&status, reset)?;
        }
        // During the gap, even a new login must not reload the old job.
        self.files.remove(old)?;
        self.launch.removed(&self.files)?;
        if handoff {
            Ledger::open_with_identity(&self.files.root, false, self.id.clone(), false)?
                .take_over(
                    Some(self.host),
                    &old.revision,
                    paused,
                    &self.schedules,
                    reset,
                )?;
        } else {
            db.resume_admission(paused)?;
        }
        Ok(())
    }

    fn try_claim(&self) -> Result<Option<Service>> {
        match Service::claim_for(&self.files.root, &self.id.app_id) {
            Ok(service) => Ok(Some(service)),
            Err(e)
                if matches!(
                    e.downcast_ref::<std::fs::TryLockError>(),
                    Some(std::fs::TryLockError::WouldBlock)
                ) =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    fn paused(&self, old: &Job, paused: u64, handoff: bool) -> Result<Value> {
        let status = self.status()?;
        ensure!(
            status["pausedRevisionId"] == old.revision && status["version"] == paused,
            "admission changed during drain"
        );
        if handoff {
            drainable(&status)?;
        }
        Ok(status)
    }

    fn owns(&self, job: &Job, status: &Value, pid: u32) -> Result<bool> {
        let recorded = &status["recorded"];
        if recorded["mode"] != "RUNNING" || recorded["managedWorkerActive"] != true {
            return Ok(false);
        }
        let epoch = recorded["epoch"].as_i64().context("missing worker epoch")?;
        let legacy = job.program != self.files.copy_path(&job.revision)?;
        self.files.ready(&self.id.app_id, pid, epoch, legacy)
    }

    fn owner(&self, job: &Job, status: &Value) -> Result<()> {
        if status["recorded"]["mode"] == "IDLE" {
            return Ok(());
        }
        let reason = "cannot prove the login job owns the store; inspect worker-status";
        ensure!(
            status["recorded"]["managedWorkerActive"] == true
                && status["recorded"]["mode"] == "RUNNING",
            "{reason}"
        );
        // An automatic restart acquires its epoch before starting triggers
        // and publishing readiness. Only accept a witness for this epoch.
        self.wait_for(reason, || {
            match self.launch.inspect(&self.files, Some(job))? {
                Loaded::Running(pid) => self.owns(job, status, pid),
                _ => Ok(false),
            }
        })
    }

    fn wait_for(&self, message: &str, mut ready: impl FnMut() -> Result<bool>) -> Result<()> {
        let started = Instant::now();
        while !ready()? {
            ensure!(started.elapsed() < self.wait, "{message}");
            thread::sleep(Duration::from_millis(250));
        }
        Ok(())
    }

    fn worker(&self, job: &Job, target: Target) -> Result<()> {
        self.files.require(Some(job))?;
        self.files.verify(job)?;
        let message = match target {
            Target::Running => {
                "worker not confirmed running; inspect worker-status and retry service install"
            }
            Target::Idle => "active attempts still draining; inspect worker-status",
        };
        let mut launched = false;
        let mut drain_epoch = None;
        self.wait_for(message, || {
            loop {
                let loaded = self.launch.inspect(&self.files, Some(job))?;
                let status = self.status()?;
                let own_pause = status["pausedRevisionId"] == job.revision
                    && self
                        .ledger(job)?
                        .service_paused(&self.files.label, version(&status)?)?;
                ensure!(
                    status["selectedRevisionId"] == job.revision || own_pause,
                    "job no longer selected; inspect admission status"
                );
                let idle = status["quiescence"]["authorityIdle"] == true;
                if target == Target::Idle && idle {
                    return Ok(true);
                }
                match loaded {
                    Loaded::Transition => return Ok(false),
                    Loaded::Running(pid) => {
                        return Ok(target == Target::Running && self.owns(job, &status, pid)?);
                    }
                    Loaded::Absent | Loaded::Stopped => {}
                }
                let recorded = &status["recorded"];
                let epoch = recorded["epoch"].as_i64().context("missing worker epoch")?;
                // A durable stop survives acquisition. The first service may
                // finish that drain and exit successfully (no KeepAlive restart).
                // Allow one more launch only after that new epoch reached IDLE.
                if launched && !(idle && drain_epoch.is_some_and(|old| epoch > old)) {
                    return Ok(false);
                }
                if (!idle && !dead_service(&status)) || self.try_claim()?.is_none() {
                    return Ok(false);
                }
                let draining = recorded["mode"] == "DRAINING";
                ensure!(
                    target == Target::Running || draining,
                    "expected a stopped worker epoch"
                );
                launched = true;
                drain_epoch = draining.then_some(epoch);
                if loaded == Loaded::Absent {
                    self.launch.bootstrap(&self.files, job)?;
                } else {
                    self.launch.kickstart(&self.files, job)?;
                }
            }
        })
    }

    fn health(&self, job: &Job) -> Result<()> {
        self.wait_for("no healthy managed worker for this login job", || {
            let (report, healthy) = inspect::doctor(
                &self.files.root,
                &self.id,
                Some(self.host),
                self.host.health(&self.files.root),
                now_ms()?,
                true,
            )?;
            let recorded = &report["recorded"];
            if healthy
                && recorded["managedWorkerActive"] == true
                && let Loaded::Running(pid) = self.launch.inspect(&self.files, Some(job))?
            {
                let epoch = recorded["epoch"].as_i64().context("missing worker epoch")?;
                return self.files.ready(&self.id.app_id, pid, epoch, false);
            }
            Ok(false)
        })
    }

    // This also handles lost responses from SQLite and the service manager.
    // Never guess whether a failed call committed, or reverse a committed
    // handoff.
    fn recover(&self, retry: Option<&Request<'_>>) -> Result<()> {
        let mut state = self.files.load()?;
        if state.current.is_none() && state.pending.is_none() {
            return Ok(());
        }
        let status = self.status()?;
        let version = version(&status)?;
        let paused = status["state"] == "PAUSED";
        // The operator may have followed the manual recovery procedure
        // (resume OLD) while our pre-handoff receipt was still on disk.
        let resumed = if let (Some(old), Some(pending)) = (&state.current, &state.pending) {
            !paused
                && version == pending.version
                && status["selectedRevisionId"] == old.revision
                && (pending
                    .next
                    .as_ref()
                    .is_some_and(|job| job.revision != old.revision)
                    || self.files.published()?.as_ref() == Some(&old.definition))
        } else {
            false
        };
        if paused || resumed {
            let old = state
                .current
                .as_ref()
                .context("unexpected pause on initial install")?;
            let mut db = self.ledger(old)?;
            let pause_version = if paused {
                version
            } else {
                version.checked_sub(1).context("invalid resume")?
            };
            ensure!(
                db.service_paused(&self.files.label, pause_version)?
                    && state
                        .pending
                        .as_ref()
                        .is_none_or(|p| p.version == pause_version + 1),
                "admission already paused by another operator"
            );
            let mut restored = Ok(());
            if let Some(pending) = &state.pending {
                self.files.restore(old)?;
                restored = self.launch.published(&self.files);
                if restored.is_ok() && pending.restart {
                    restored = self.restore_worker(old, retry);
                }
            }
            if paused {
                db.resume_admission(version)?;
            }
            // A slow stop may finish after the timeout. Keep the receipt
            // until a retry can confirm the worker's actual state.
            restored?;
            if state.pending.take().is_some() {
                self.files.save(&state)?;
            }
            self.forget_manual(&mut state)?;
            return Ok(());
        }
        let Some(pending) = state.pending.take() else {
            return self.forget_manual(&mut state);
        };
        let selected = pending
            .next
            .as_ref()
            .or(state.current.as_ref())
            .context("missing service revision")?;
        ensure!(
            status["selectedRevisionId"] == selected.revision && version == pending.version,
            "admission changed outside the installer; inspect the store"
        );
        self.launch.inspect(&self.files, pending.next.as_ref())?;
        if let Some(job) = &pending.next {
            self.files.restore(job)?;
            self.launch.published(&self.files)?;
        } else {
            self.files.require(None)?;
        }
        if let Some(old) = &state.current {
            if old.revision != selected.revision {
                state.previous = Some(self.files.copy_path(&old.revision)?);
            }
            if old.program == self.files.copy_path(&old.revision)? {
                state.adopted_from = None;
            }
        }
        state.current = pending.next;
        state.last_reset = pending.reset;
        self.files.save(&state)
    }

    fn restore_worker(&self, old: &Job, retry: Option<&Request<'_>>) -> Result<()> {
        if retry.is_some_and(|request| !request.install || self.id.revision_id == old.revision) {
            // Removal and same-revision installs decide their own target
            // after rendering settings. Don't run a queue just to stop it.
            return self.wait_for("previous worker still draining; rerun once stopped", || {
                self.launch.inspect(&self.files, Some(old))?;
                let status = self.status()?;
                Ok(status["recorded"]["mode"] != "DRAINING" || dead_service(&status))
            });
        }
        if retry.is_none() {
            // In the failing command a lost bootout reply can still mean
            // termination is in flight. On a later invocation the interruption
            // might have preceded shutdown entirely: accept a verified owner.
            self.wait_for(
                "shutdown not confirmed; check worker-status and rerun service install",
                || {
                    Ok(matches!(
                        self.launch.inspect(&self.files, Some(old))?,
                        Loaded::Absent | Loaded::Stopped
                    ))
                },
            )?;
        }
        self.worker(old, Target::Running)
    }

    // Adoption is not permanent until the managed copy becomes current.
    fn forget_manual(&self, state: &mut State) -> Result<()> {
        if let Some(job) = &state.current
            && job.program != self.files.copy_path(&job.revision)?
        {
            state.current = None;
            self.files.save(state)?;
        }
        Ok(())
    }
}
