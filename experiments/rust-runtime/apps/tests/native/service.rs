use super::{
    TYPED,
    support::{Gate, Resident, Sandbox, wait},
};
use anyhow::{Context, Result, ensure};
use rustix::process::{Pid, Signal, kill_process, kill_process_group};
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::process::{CommandExt, ExitStatusExt},
    process::Command,
    time::Duration,
};
use wait_timeout::ChildExt;

fn wait_for_drain(app: &Sandbox, worker: &mut Resident) -> Result<()> {
    wait(|| {
        if let Some(exit) = worker.0.try_wait()? {
            anyhow::bail!("worker exited before draining: {exit}");
        }
        Ok(app.call(&["worker-status"])?["status"] == "DRAINING")
    })
}

#[test]
fn manual_workers_drain_on_ctrl_c_and_term_then_restart_without_takeover() -> Result<()> {
    for signal in [Signal::INT, Signal::TERM] {
        let app = Sandbox::new(TYPED)?;
        let gate = Gate::new()?;
        app.start("working", "gated", gate.input("once"))?;
        app.start("later", "fixed", Value::Null)?;
        // Ctrl-C reaches the whole foreground group, not just the worker.
        let mut command = app.command(&["worker", "--concurrency", "1"]);
        command.process_group(0);
        let mut busy = Resident(command.spawn()?);
        gate.entered(1)?;
        // The reader of the startup receipt may already have gone away.
        drop(busy.0.stdout.take());
        assert_eq!(
            app.call(&["doctor", "--require-worker"])?["recorded"]["managedWorkerActive"],
            false
        );
        let group = Pid::from_child(&busy.0);
        kill_process_group(group, signal)?;
        wait_for_drain(&app, &mut busy)?;
        gate.release()?;
        assert!(busy.exit()?.success());
        assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
        assert_eq!(app.output("working")?, "once");
        assert_eq!(app.inspect("later")?["eventCount"], 0);

        let mut idle = Resident(command.spawn()?);
        app.until("later", "COMPLETED")?;
        kill_process_group(Pid::from_child(&idle.0), signal)?;
        assert!(idle.exit()?.success());
        let stdout = idle.0.stdout.take().context("stdout")?;
        let receipts = serde_json::Deserializer::from_reader(stdout)
            .into_iter::<Value>()
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(receipts.len(), 2);
        assert_eq!(receipts[1], json!({"status":"IDLE", "epoch":2}));
        assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
        assert_eq!(gate.visits(), "once\n");
    }
    Ok(())
}

#[test]
fn a_fenced_manual_worker_honors_pending_and_later_stop_signals() -> Result<()> {
    for (signal, pending) in [(Signal::INT, true), (Signal::TERM, false)] {
        let app = Sandbox::new(TYPED)?;
        let gate = Gate::new()?;
        app.start("work", "gated", gate.input("once"))?;
        let warning = app.path("warning");
        let mut old = Resident(
            app.command(&["worker"])
                .stderr(fs::File::create(&warning)?)
                .spawn()?,
        );
        gate.entered(1)?;
        let pid = Pid::from_child(&old.0);
        if pending {
            kill_process(pid, signal)?;
            wait_for_drain(&app, &mut old)?;
        }
        let new = app.worker(&["--takeover", "1"])?;
        let blocked = app.until("work", "UNCERTAIN")?;
        if !pending {
            wait(|| Ok(fs::read_to_string(&warning)?.contains("only waits for")))?;
            kill_process(pid, signal)?;
        }
        let status = old.0.wait_timeout(Duration::from_secs(5))?;
        gate.release()?;
        let status = status.context("the fenced worker ignored the signal")?;
        assert_eq!(status.signal(), Some(signal.as_raw()));
        app.drain(new, "2")?;
        assert_eq!(app.inspect("work")?, blocked);
        let decision = app.reconcile("work", &app.transcript()?).output()?;
        assert!(decision.status.success(), "{decision:?}");
        assert_eq!(app.output("work")?, "once");
        assert_eq!(gate.visits(), "once\n");
    }
    Ok(())
}

#[test]
fn killing_a_draining_manual_worker_requires_takeover_and_fences_the_writer() -> Result<()> {
    interrupt_drain(Signal::INT)?;
    interrupt_drain(Signal::KILL)
}

fn interrupt_drain(second: Signal) -> Result<()> {
    let app = Sandbox::new(env!("CARGO_BIN_EXE_writers"))?;
    let release = app.path("release");
    app.start("working", "import", json!({"wait": release}))?;
    app.start("later", "import", Value::Null)?;
    let mut worker = Resident(app.command(&["worker"]).process_group(0).spawn()?);
    wait(|| Ok(app.transcript().is_ok()))?;
    let transcript = fs::File::open(app.transcript()?)?;
    let group = Pid::from_child(&worker.0);
    let exit = (|| -> Result<_> {
        kill_process_group(group, Signal::INT)?;
        wait_for_drain(&app, &mut worker)?;
        kill_process_group(group, second)?;
        worker
            .0
            .wait_timeout(Duration::from_secs(5))?
            .context("the second signal did not stop the worker")
    })();
    // Even once the orphan and its guard are gone, the writer stays fenced.
    fs::write(release, "")?;
    wait(|| Ok(transcript.try_lock().is_ok()))?;
    drop(transcript);
    assert_eq!(exit?.signal(), Some(second.as_raw()));

    let status = app.call(&["worker-status"])?;
    assert_eq!(status["status"], "DRAINING");
    let epoch = status["epoch"].to_string();
    for args in [
        &["worker"][..],
        &["worker", "--takeover", "0"],
        &["service", "run"],
    ] {
        let mut refused = Resident(app.command(args).spawn()?);
        assert_eq!(refused.exit()?.code(), Some(1), "{args:?}");
        let error = io::read_to_string(refused.0.stderr.take().context("stderr")?)?;
        assert!(error.contains("takeover"), "{error}");
    }
    let replacement = app.worker(&["--takeover", &epoch])?;
    assert_eq!(app.until("working", "UNCERTAIN")?["holdsWriterGroup"], true);
    let read = ["submit", "--name", "reader", "--activity", "read"];
    app.call(&[&read[..], &["--input", "null"]].concat())?;
    app.until("reader", "COMPLETED")?;
    app.drain(replacement, "2")?;
    assert_eq!(app.inspect("later")?["eventCount"], 0);
    Ok(())
}

#[test]
fn a_service_recovers_only_its_own_dead_worker_and_drains_on_term() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let run = ["service", "run", "--concurrency", "1"];
    app.start("pending", "approval", Value::Null)?;
    let mut first = Resident(app.command(&run).spawn()?);
    wait(|| Ok(app.call(&["worker-status"])?["epoch"] == 1))?;
    assert!(app.refused(&run)?.1.contains("another service"));
    first.crash()?;
    let dead = app.command(&["doctor", "--require-worker"]).output()?;
    assert_eq!(dead.status.code(), Some(2));
    let report: Value = serde_json::from_slice(&dead.stdout)?;
    assert_eq!(report["recorded"]["mode"], "RUNNING");
    assert_eq!(report["recorded"]["workerAlive"], false);
    assert_eq!(report["recorded"]["managedWorkerActive"], false);
    let mut second = Resident(app.command(&run).spawn()?);
    wait(|| Ok(app.call(&["worker-status"])?["epoch"] == 2))?;
    assert_eq!(
        app.call(&["doctor", "--require-worker"])?["recorded"]["managedWorkerActive"],
        true
    );
    assert_eq!(app.inspect("pending")?["status"], "SIGNAL_WAITING");
    let gate = Gate::new()?;
    app.start("working", "gated", gate.input("once"))?;
    gate.entered(1)?;
    app.start("later", "fixed", Value::Null)?;
    terminate(&second)?;
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "DRAINING"))?;
    // A service manager may repeat SIGTERM without forcing an exit.
    terminate(&second)?;
    gate.release()?;
    assert!(second.exit()?.success());
    assert_eq!(app.inspect("working")?["status"], "COMPLETED");
    assert_eq!(gate.visits(), "once\n");
    assert_eq!(app.inspect("later")?["status"], "READY");

    // A normal worker now owns the same store. Even its death cannot let
    // the service automatically take over its unreviewed epoch.
    let mut manual = app.worker(&[])?;
    app.until("later", "COMPLETED")?;
    manual.crash()?;
    assert!(app.refused(&run)?.1.contains("takeover"));
    assert_eq!(app.call(&["worker-status"])?["epoch"], 3);
    let replacement = app.worker(&["--takeover", "3"])?;
    wait(|| Ok(app.call(&["worker-status"])?["epoch"] == 4))?;
    app.drain(replacement, "4")
}

#[test]
fn a_crash_during_drain_cannot_restart_dispatch() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("working", "gated", gate.input("once"))?;
    app.start("later", "fixed", Value::Null)?;
    let run = ["service", "run", "--concurrency", "1"];
    let mut first = Resident(app.command(&run).spawn()?);
    gate.entered(1)?;
    app.call(&["worker-stop", "--epoch", "1"])?;
    first.crash()?;
    gate.release()?;
    let mut replacement = Resident(app.command(&run).spawn()?);
    assert!(replacement.exit()?.success());
    let status = app.call(&["worker-status"])?;
    assert_eq!(status["status"], "IDLE");
    assert_eq!(status["epoch"], 2);
    assert_eq!(app.inspect("working")?["status"], "UNCERTAIN");
    assert_eq!(app.inspect("later")?["eventCount"], 0);
    assert_eq!(gate.visits(), "once\n");
    Ok(())
}

fn terminate(resident: &Resident) -> Result<()> {
    let pid = resident.0.id().to_string();
    let status = Command::new("kill").args(["-TERM", &pid]).status()?;
    ensure!(status.success(), "{status}");
    Ok(())
}

/// A shutdown terminates the service, but kills it before a long activity ends.
/// Its manager must find it running after the next start, not successfully done.
#[test]
fn a_service_that_was_killed_while_it_shut_down_runs_again() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("working", "gated", gate.input("once"))?;
    app.start("later", "fixed", Value::Null)?;
    let run = ["service", "run", "--concurrency", "1"];
    let mut first = Resident(app.command(&run).spawn()?);
    gate.entered(1)?;
    terminate(&first)?;
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "DRAINING"))?;
    first.crash()?;
    gate.release()?;

    let mut second = Resident(app.command(&run).spawn()?);
    app.until("later", "COMPLETED")?;
    let status = app.call(&["worker-status"])?;
    assert_eq!(
        (&status["status"], &status["epoch"]),
        (&"RUNNING".into(), &2.into())
    );
    assert_eq!(app.inspect("working")?["status"], "UNCERTAIN");
    assert_eq!(gate.visits(), "once\n");

    // An operator's decision outlasts a crash, whichever of the two is first.
    for (epoch, operator_first) in [("2", true), ("4", false)] {
        let gate = Gate::new()?;
        app.start(epoch, "gated", gate.input("once"))?;
        gate.entered(1)?;
        let stop = || app.call(&["worker-stop", "--epoch", epoch]);
        if operator_first {
            stop()?;
        }
        terminate(&second)?;
        wait(|| Ok(app.call(&["worker-status"])?["status"] == "DRAINING"))?;
        // Give the signal time to arrive after the operator's request too.
        std::thread::sleep(std::time::Duration::from_millis(300));
        if !operator_first {
            stop()?;
        }
        second.crash()?;
        gate.release()?;
        second = Resident(app.command(&run).spawn()?);
        assert!(second.exit()?.success());
        assert_eq!(app.call(&["worker-status"])?["status"], "IDLE");
        second = Resident(app.command(&run).spawn()?);
        wait(|| Ok(app.call(&["worker-status"])?["status"] == "RUNNING"))?;
    }
    terminate(&second)?;
    assert!(second.exit()?.success());
    Ok(())
}

#[test]
fn the_unit_pins_the_executable_revision_before_opening_a_store() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let unit = app.command(&["service", "unit"]).output()?;
    ensure!(unit.status.success(), "{unit:?}");
    let text = String::from_utf8(unit.stdout)?;
    assert!(text.contains(" wharfie service run --revision wrv1_"));
    assert!(
        app.refused(&["service", "run", "--revision", "other"])?
            .1
            .contains("mismatch")
    );
    assert!(!app.path("rust-demo").exists());
    Ok(())
}

#[test]
fn a_draining_service_still_passes_on_a_cancellation() -> Result<()> {
    let app = Sandbox::new(TYPED)?;
    let gate = Gate::new()?;
    app.start("work", "patient", gate.input("once"))?;
    let mut service = Resident(app.command(&["service", "run"]).spawn()?);
    gate.entered(1)?;
    let pid = service.0.id().to_string();
    ensure!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()?
            .success()
    );
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "DRAINING"))?;
    assert_eq!(app.cancel("work")?["outcome"], "cancellation-requested");
    assert!(service.exit()?.success());
    assert_eq!(app.inspect("work")?["status"], "CANCELLED");
    Ok(())
}
