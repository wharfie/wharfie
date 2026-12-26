use super::{
    TYPED,
    support::{Gate, Resident, Sandbox, wait},
};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::process::Command;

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
    ensure!(
        Command::new("kill")
            .arg("-TERM")
            .arg(second.0.id().to_string())
            .status()?
            .success()
    );
    wait(|| Ok(app.call(&["worker-status"])?["status"] == "DRAINING"))?;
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
