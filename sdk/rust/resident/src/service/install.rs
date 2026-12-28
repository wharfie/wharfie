//! One installer per GUI label. Admission is the commit record: before
//! handoff we can put back the old job; afterwards only the selected
//! executable may start. Rollback is another reviewed handoff.
mod files;
mod launchd;
#[cfg(test)]
mod tests;

use super::Service;
use crate::{
    Host, Identity, Schedule,
    ledger::{Ledger, admission, inspect},
    now_ms,
    operator::USAGE,
};
use anyhow::{Context, Result, bail, ensure};
use files::Files;
use launchd::{Launchd, Loaded, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

const WAIT: Duration = Duration::from_secs(30);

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
    let mac = Mac::login()?;
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .context("expected an absolute home directory")?;
    let installer = Installer::open(host, &home, root, &mac)?;
    installer.apply(&env::current_exe()?, request)
}

struct Installer<'a> {
    host: &'a dyn Host,
    id: Identity,
    schedules: Vec<Schedule>,
    files: Files,
    launch: &'a dyn Launchd,
    wait: Duration,
}

fn version(status: &Value) -> Result<u64> {
    status["version"]
        .as_u64()
        .context("missing admission version")
}

fn drainable(status: &Value) -> Result<()> {
    let q = &status["quiescence"];
    if let Some(count) = q.get("scheduledJobs") {
        ensure!(
            count == 0,
            "quiescence.scheduledJobs={count}; review `wharfie jobs` before switching"
        );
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
    fn open(host: &'a dyn Host, home: &Path, root: &Path, launch: &'a dyn Launchd) -> Result<Self> {
        let id = host.identity();
        Ok(Self {
            files: Files::open(home, root, &id.app_id)?,
            schedules: host.triggers()?.schedules,
            id,
            host,
            launch,
            wait: WAIT,
        })
    }

    fn status(&self) -> Result<Value> {
        admission::admission_status(&self.files.root, &self.id, &self.schedules, now_ms()?)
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
        let definition = self.launch.legacy(&program)?;
        ensure!(
            self.files.plist()?.as_ref() == Some(&definition),
            "old service launch-agent output does not match; check app, root and settings"
        );
        let job = Job {
            program,
            revision: revision.into(),
            digest,
            definition,
        };
        self.files.check_definition(&job)?;
        self.launch.inspect(&self.files, Some(&job))?;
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
        self.recover()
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
            if self.files.plist()?.is_some() {
                let path = request.adopt.context("unmanaged LaunchAgent; for an unedited generated plist use --adopt /absolute/path/to/old-executable")?;
                let job = self.adopt(path, status)?;
                state.adopted_from = Some(job.program.clone());
                state.current = Some(job);
            } else {
                ensure!(
                    !request.install || request.adopt.is_none(),
                    "no generated plist to adopt"
                );
            }
        } else if let Some(path) = request.adopt {
            ensure!(
                request.install
                    && state.adopted_from.as_deref() == Some(&path.canonicalize()?)
                    && status["selectedRevisionId"] == self.id.revision_id,
                "already managed; omit --adopt"
            );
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
            // A lost reply can cause an exact retry after handoff committed.
            // A previous approval can never authorize another handoff.
            if handoff || request.reset != state.last_reset {
                approve(status, request.reset)?;
            }
            super::warn_secrets(self.host);
            Some(self.files.candidate(self.host, source)?)
        } else {
            None
        };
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
                if let Err(recovery) = self.recover() {
                    return Err(error.context(format!(
                        "recovery incomplete ({recovery:#}); inspect admission status and rerun"
                    )));
                }
                return Err(error.context("service change failed; check admission status and doctor --require-worker; retry service install with the selected revision if offline"));
            }
            self.recover()
                .context("selection committed; rerun to finish publishing the job")?;
            state = self.files.load()?;
        }
        if let Some(job) = &state.current {
            self.start(job).and_then(|()| self.health(job)).with_context(|| {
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
        if dead_service(&status)
            || (handoff
                && status["quiescence"]["runsQuiescent"] != true
                && status["quiescence"]["authorityIdle"] == true)
        {
            // A stopped worker may be the only way to drain queued work.
            // service run alone can recover its own dead epoch.
            self.restart(old)?;
        }
        if handoff {
            self.wait_for(
                "work did not drain; check timers, signals and writers in admission status",
                || {
                    let status = self.paused(old, paused, true)?;
                    self.owner(old, &status)?;
                    Ok(status["quiescence"]["runsQuiescent"] == true)
                },
            )?;
        }
        self.files.require(Some(old))?;
        let status = self.paused(old, paused, handoff)?;
        self.owner(old, &status)?;
        let restart = status["recorded"]["managedWorkerActive"] == true;
        state.pending = Some(Pending {
            version: paused + 1,
            next,
            reset: reset.to_vec(),
            restart,
        });
        self.files.save(state)?;
        if !handoff && restart && old.program == self.files.copy_path(&old.revision)? {
            // Removal and settings changes keep the selection and all
            // waiting work. Drain attempts, not timers, signals or jobs.
            db.request_stop(
                status["recorded"]["epoch"]
                    .as_i64()
                    .context("missing worker epoch")?,
            )?;
            self.wait_for(
                "active attempts still draining; inspect worker-status",
                || {
                    self.launch.inspect(&self.files, Some(old))?;
                    Ok(self.paused(old, paused, false)?["quiescence"]["authorityIdle"] == true)
                },
            )?;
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
        if handoff {
            Ledger::open_with_identity(&self.files.root, false, self.id.clone(), false)?
                .handoff_revision(&old.revision, paused, &self.schedules, reset)?;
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

    fn owns(&self, job: &Job, status: &Value) -> Result<bool> {
        let recorded = &status["recorded"];
        if recorded["mode"] == "RUNNING"
            && recorded["managedWorkerActive"] == true
            && let Loaded::Running(pid) = self.launch.inspect(&self.files, Some(job))?
        {
            let epoch = recorded["epoch"].as_i64().context("missing worker epoch")?;
            // A manually generated pre-installer service has no PID receipt.
            if job.program != self.files.copy_path(&job.revision)?
                || self.files.ready(&self.id.app_id, pid, epoch)?
            {
                return Ok(true);
            }
        }
        Ok(false)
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
        self.wait_for(reason, || self.owns(job, status))
    }

    fn wait_for(&self, message: &str, mut ready: impl FnMut() -> Result<bool>) -> Result<()> {
        let started = Instant::now();
        while !ready()? {
            ensure!(started.elapsed() < self.wait, "{message}");
            thread::sleep(Duration::from_millis(250));
        }
        Ok(())
    }

    fn start(&self, job: &Job) -> Result<()> {
        self.files.require(Some(job))?;
        self.files.verify(job)?;
        let loaded = self.launch.inspect(&self.files, Some(job))?;
        if matches!(loaded, Loaded::Absent | Loaded::Stopped) {
            let status = self.status()?;
            let own_pause = status["pausedRevisionId"] == job.revision
                && self
                    .ledger(job)?
                    .service_paused(&self.files.label, version(&status)?)?;
            ensure!(
                (status["selectedRevisionId"] == job.revision || own_pause)
                    && (status["quiescence"]["authorityIdle"] == true || dead_service(&status)),
                "expected an idle store or dead managed worker for this job; inspect worker-status"
            );
            self.wait_for("another service still holds the store", || {
                Ok(self.try_claim()?.is_some())
            })?;
            if loaded == Loaded::Absent {
                self.launch.bootstrap(&self.files, job)?;
            } else {
                // The job can be loaded but stopped, with a queue that
                // cannot drain until this same worker starts again.
                self.launch.kickstart(&self.files, job)?;
            }
        }
        Ok(())
    }

    fn restart(&self, job: &Job) -> Result<()> {
        self.start(job)?;
        self.wait_for("previous worker not confirmed running; inspect worker-status and retry service install", || {
            self.owns(job, &self.status()?)
        })
    }

    fn health(&self, job: &Job) -> Result<()> {
        self.wait_for("no healthy managed worker for this LaunchAgent", || {
            let (report, healthy) = inspect::doctor(
                &self.files.root,
                &self.id,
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
                return self.files.ready(&self.id.app_id, pid, epoch);
            }
            Ok(false)
        })
    }

    // This also handles lost responses from SQLite and launchctl. Never
    // guess whether a failed call committed, or reverse a committed handoff.
    fn recover(&self) -> Result<()> {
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
                    || self.files.plist()?.as_ref() == Some(&old.definition))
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
            if let Some(pending) = state.pending.take() {
                self.files.restore(old)?;
                if pending.restart {
                    // Even a failed bootout may already be terminating the
                    // process. Never mistake that PID for a restored worker.
                    restored = self.wait_for("shutdown not confirmed; the old job may go offline; check doctor --require-worker and rerun service install", || {
                        let loaded = self.launch.inspect(&self.files, Some(old))?;
                        let status = self.status()?;
                        Ok(matches!(loaded, Loaded::Absent | Loaded::Stopped)
                            && (status["quiescence"]["authorityIdle"] == true || dead_service(&status)))
                    }).and_then(|()| self.restart(old));
                }
                self.files.save(&state)?;
            }
            if paused {
                db.resume_admission(version)?;
            }
            self.forget_manual(&mut state)?;
            return restored;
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
        } else {
            self.files.require(None)?;
        }
        if let Some(old) = &state.current
            && old.revision != selected.revision
        {
            state.previous = Some(self.files.copy_path(&old.revision)?);
            if old.program == self.files.copy_path(&old.revision)? {
                state.adopted_from = None;
            }
        }
        state.current = pending.next;
        state.last_reset = pending.reset;
        self.files.save(&state)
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
