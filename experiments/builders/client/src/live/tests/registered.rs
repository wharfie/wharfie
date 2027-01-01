use super::*;

const MODULE: &str = "dispatcher/src/commands/plan.rs";
const MANIFEST: &[u8] = include_bytes!("../../../tests/registered/mi.toml");
const LOCK: &[u8] = include_bytes!("../../../tests/registered/mi.lock");

impl Trial {
    fn register_marginal(&self, seeded: bool) {
        let mut cfg = registered_profile(MANIFEST, LOCK);
        cfg["placement"] = json!("host-review");
        if seeded {
            cfg["seed"] = json!("c".repeat(64));
        }
        let profile = self.state.join("peer.json");
        fs::write(&profile, cfg.to_string()).unwrap();
        let key = self.app.parent().unwrap().join("controller");
        store::import(&self.state, "review", &profile, &key).unwrap();
        fs::create_dir_all(self.app.join("dispatcher/src/commands")).unwrap();
        fs::write(self.app.join("Cargo.toml"), MANIFEST).unwrap();
        fs::write(self.app.join("Cargo.lock"), LOCK).unwrap();
        for (path, bytes) in [
            ("dispatcher/crew.example.json", "{}"),
            ("dispatcher/src/main.rs", "mod commands; fn main() {}"),
            ("dispatcher/src/commands.rs", "mod plan;"),
            (MODULE, "pub fn plan() { 1.lun(); }\n"),
            ("dispatcher/src/ignored.rs", "private bytes"),
            ("dispatcher/crew.json", "private bytes"),
            ("dispatcher/other.rs", "private bytes"),
        ] {
            fs::write(self.app.join(path), bytes).unwrap();
        }
    }

    fn review(&self, key: &str, approval: Option<&str>) -> Result<(Job, bool)> {
        store::prepare(&self.state, &self.app, "review", key, approval)
    }
}

#[test]
fn registered_greeting_is_pinned_before_any_transfer_including_control() {
    let t = Trial::new(false);
    t.register_marginal(true);
    let (job, _) = t.review("v2", None).unwrap();
    let mut sent = false;
    let cap = t.exchange(&job, "probe", "probe", &mut sent).unwrap();
    assert!(!sent);
    assert_eq!(cap["protocol"], 2);
    assert_eq!(cap["project"], json!(job.plan.project));
    assert_eq!(cap["recipes"], json!(["marginal-intelligence/mi-check-v2"]));
    for (op, mode) in [
        ("submit", "downgrade"),
        ("submit", "drift"),
        ("submit", "duplicate"),
        ("submit", "builds"),
        ("submit", "draining"),
        ("inspect", "downgrade"),
        ("cancel", "drift"),
    ] {
        assert!(t.exchange(&job, op, mode, &mut sent).is_err(), "{mode}");
        assert!(!sent, "{mode}");
    }
    assert!(!t.state.join("peer-ledger.json").exists());
    for field in ["profile", "project", "seed", "image", "recipe", "target"] {
        let mut wrong = cap.clone();
        wrong.as_object_mut().unwrap().remove(field);
        assert!(job.record.registration.config.verify(&wrong, true).is_err());
    }
    fs::write(job.path.join("blobs").join(digest(LOCK)), "changed").unwrap();
    assert!(t.exchange(&job, "submit", "admit", &mut sent).is_err());
    assert!(!sent);
}

#[test]
fn registered_packets_diagnostics_and_winning_receipts_match_the_original_bytes() {
    for broken in [false, true] {
        let t = Trial::new(false);
        t.register_marginal(broken);
        let plan = store::preview(&t.state, &t.app, "review").unwrap();
        let (job, new) = t.review("Edit", plan["digest"].as_str()).unwrap();
        assert!(new);
        assert_eq!(plan["requestDigest"], job.record.digest);
        assert_eq!(plan["digest"], job.record.plan_digest);
        assert_ne!(plan["digest"], plan["requestDigest"]);
        assert!(store::current(&job, &t.app));
        fs::write(t.app.join(MODULE), "fn fixed() {}").unwrap();
        assert!(!store::current(&job, &t.app));
        assert!(t.review("other", plan["digest"].as_str()).is_err());
        assert!(t.review("Edit", None).is_err());
        assert!(!t.state.join("job-other").exists());
        let mut calls = Vec::new();
        let row = waiter("check")
            .drive(&job, new, |job, op, _, sent| {
                calls.push(op.to_owned());
                let mode = match op {
                    "submit" => "admit",
                    "inspect" => {
                        assert!(Job::load(&t.state, "Edit")?.attempt()?.is_some());
                        if broken { "broken" } else { "success" }
                    }
                    _ => unreachable!(),
                };
                t.exchange(job, op, mode, sent)
            })
            .unwrap();
        assert_eq!(calls, ["submit", "inspect"]);
        assert_eq!(check_exit(&row), if broken { 2 } else { 0 });
        assert_eq!(row["check"]["source"], plan["sourceDigest"]);
        assert_eq!(row["check"]["reused_dependency"], broken);
        assert_eq!(row["check"]["project"], plan["host"]["project"]);
        assert!(!job.path.join("blobs").exists());
        if broken {
            assert_eq!(row["diagnostics"][0]["path"], MODULE);
            for path in [
                "src/main.rs",
                "dispatcher/crew.json",
                "dispatcher/src/ignored.rs",
            ] {
                let mut stale = row.clone();
                stale["diagnostics"][0]["path"] = json!(path);
                assert!(wire::validate(&job, "inspect", &stale, false).is_err());
            }
            let mut missing = row.clone();
            missing["diagnostics"] = json!([]);
            assert!(wire::validate(&job, "inspect", &missing, false).is_err());
        }
        for (field, wrong) in [
            ("kind", json!("wharfie.builder.check.v1")),
            ("recipe", json!("count-words/resident-check-v1")),
            ("project", Value::Null),
            ("fresh", json!(true)),
            ("exit_code", json!(if broken { 0 } else { 101 })),
            ("source", plan["requestDigest"].clone()),
            ("reused_dependency", json!(!broken)),
            ("seed", json!("a".repeat(64))),
        ] {
            let mut stale = row.clone();
            stale["check"][field] = wrong;
            assert!(
                wire::validate(&job, "inspect", &stale, false).is_err(),
                "{field}"
            );
        }
        let mut stale = row.clone();
        stale["check"].as_object_mut().unwrap().remove("project");
        assert!(wire::validate(&job, "cancel", &stale, false).is_err());
        assert!(wire::validate(&job, "inspect", &row, true).is_err());
        stale.as_object_mut().unwrap().remove("check");
        wire::validate(&job, "inspect", &stale, false).unwrap();
        assert_eq!(check_exit(&stale), 1);
        let original = Job::load(&t.state, "Edit").unwrap();
        let late = waiter("cancel")
            .drive(&original, false, |job, op, _, sent| {
                t.exchange(job, op, "draining", sent)
            })
            .unwrap();
        assert_eq!(late, row);
    }
}

#[test]
fn contradictory_diagnostics_do_not_settle_a_registered_job() {
    let t = Trial::new(false);
    t.register_marginal(false);
    let (job, _) = t.review("diag", None).unwrap();
    t.exchange(&job, "submit", "admit", &mut false).unwrap();
    let winner = t.exchange(&job, "inspect", "broken", &mut false).unwrap();
    let mut running = winner.clone();
    running.as_object_mut().unwrap().remove("check");
    running["outcome"] = Value::Null;
    running["releases"] = json!(0);
    running["state"] = json!("claimed");
    wire::validate(&job, "inspect", &running, false).unwrap();
    let mut fence = running.clone();
    fence["state"] = json!("cancelled");
    fence["deadline"] = json!(0);
    fence["releases"] = json!(1);
    assert!(wire::validate(&job, "cancel", &fence, false).is_err());

    let mut changed = winner.clone();
    changed["diagnostics"][0]["line"] = json!(2);
    let mut replies = [running, changed].into_iter();
    let error = waiter("check")
        .drive(&job, false, |job, op, _, _| {
            let row = replies.next().unwrap();
            wire::validate(job, op, &row, false)?;
            Ok(row)
        })
        .unwrap_err();
    assert!(error.to_string().contains("diagnostic history"));
    assert!(job.path.join("blobs").exists());
    assert!(!job.path.join("settled").exists());
    let recovered = waiter("inspect")
        .drive(&job, false, |job, op, _, sent| {
            t.exchange(job, op, "draining", sent)
        })
        .unwrap();
    assert_eq!(recovered, winner);
    assert!(!job.path.join("blobs").exists());
}

#[test]
fn busy_settles_once_even_if_the_submission_reply_was_lost() {
    for dropped in [false, true] {
        let t = Trial::new(false);
        t.register_marginal(false);
        let (job, new) = t.review("full", None).unwrap();
        let mut wait = waiter("check");
        let result = wait.drive(&job, new, |job, op, _, sent| {
            assert_eq!(op, "submit");
            t.exchange(job, op, if dropped { "drop-busy" } else { "busy" }, sent)
        });
        if dropped {
            assert!(result.is_err() && wait.uncertain);
            assert!(job.attempt().unwrap().is_none());
            assert!(job.path.join("blobs").exists());
        } else {
            assert_eq!(check_exit(&result.unwrap()), 1);
            assert!(job.path.join("settled").exists());
            assert!(!job.path.join("blobs").exists());
        }
        let (retry, new) = t.review("full", None).unwrap();
        assert!(!new);
        let busy = waiter("check")
            .drive(&retry, new, |job, op, _, sent| {
                assert_eq!(op, "inspect");
                t.exchange(job, op, "offline", sent)
            })
            .unwrap();
        assert_eq!(check_exit(&busy), 1);
        assert_eq!(busy["state"], "busy");
        assert_eq!(busy["releases"], 1);
        assert_eq!(busy["deadline"], 0);
        assert_eq!(busy["diagnostics"], json!([]));
        assert!(busy.get("check").is_none());
        assert_eq!(
            retry.attempt().unwrap().as_deref(),
            busy["attempt"].as_str()
        );
        assert!(!job.path.join("blobs").exists());
        assert_eq!(store::outstanding(&t.state).unwrap()["jobs"], json!([]));
        let late = waiter("cancel")
            .drive(&retry, false, |job, op, _, sent| {
                t.exchange(job, op, "revoked", sent)
            })
            .unwrap();
        assert_eq!(late, busy);
        for (field, wrong) in [
            ("deadline", json!(job.plan.expires)),
            ("releases", json!(0)),
            ("attempt", json!("")),
            ("outcome", json!("success")),
            ("diagnostics", json!([{}])),
            ("check", Value::Null),
        ] {
            let mut invalid = busy.clone();
            invalid[field] = wrong;
            assert!(
                wire::validate(&job, "inspect", &invalid, false).is_err(),
                "{field}"
            );
        }
        let mut bare = busy.clone();
        bare.as_object_mut().unwrap().remove("diagnostics");
        assert!(wire::validate(&job, "cancel", &bare, false).is_err());
        assert!(wire::validate(&job, "submit", &busy, false).is_err());
        wire::validate(&job, "submit", &bare, false).unwrap();
        bare["state"] = json!("cancelled");
        assert!(job.remember(&bare).is_err());
    }
}

#[test]
fn interrupted_pruning_stays_visible_until_the_same_winner_is_reconciled() {
    let t = Trial::new(false);
    t.register_marginal(false);
    for id in ["prune", "after-prune", "legacy"] {
        let (job, _) = t.review(id, None).unwrap();
        let busy = t.exchange(&job, "submit", "busy", &mut false).unwrap();
        let blobs = job.path.join("blobs");
        let saved = job.path.join("saved");
        fs::rename(&blobs, &saved).unwrap();
        fs::write(&blobs, b"blocked cleanup").unwrap();
        assert!(job.remember(&busy).is_err());
        assert!(job.path.join("settling").is_file());
        assert!(!job.path.join("settled").exists());
        fs::remove_file(&blobs).unwrap();
        fs::rename(&saved, &blobs).unwrap();
        if id == "after-prune" {
            // Crash after removal but before publishing the final marker.
            fs::remove_dir_all(&blobs).unwrap();
        } else if id == "legacy" {
            fs::rename(job.path.join("settling"), job.path.join("settled")).unwrap();
        }
        let reopened = Job::load(&t.state, id).unwrap();
        let mut conflict = busy.clone();
        conflict["state"] = json!("cancelled");
        assert!(reopened.remember(&conflict).is_err());
        assert_eq!(blobs.is_dir(), id != "after-prune");
        let list = store::outstanding(&t.state).unwrap();
        assert_eq!(list["jobs"][0]["submission"], id);
        assert_eq!(list["jobs"][0]["attempt"], busy["attempt"]);
        for _ in 0..2 {
            let (retry, new) = t.review(id, None).unwrap();
            assert!(!new);
            let row = waiter("check")
                .drive(&retry, new, |job, op, _, sent| {
                    assert_eq!(op, "inspect");
                    t.exchange(job, op, "revoked", sent)
                })
                .unwrap();
            assert_eq!(row["attempt"], busy["attempt"]);
            assert!(!blobs.exists());
            assert!(job.path.join("settled").is_file());
            assert_eq!(store::outstanding(&t.state).unwrap()["jobs"], json!([]));
        }
    }
}

#[test]
fn a_known_admission_cannot_turn_into_a_capacity_refusal_after_restart() {
    let t = Trial::new(false);
    t.register_marginal(false);
    let (job, _) = t.review("active", None).unwrap();
    let mut row = t.exchange(&job, "submit", "admit", &mut false).unwrap();
    job.remember(&row).unwrap();

    let active = Job::load(&t.state, "active").unwrap();
    row["state"] = json!("busy");
    row["deadline"] = json!(0);
    row["releases"] = json!(1);
    row["diagnostics"] = json!([]);
    let result = waiter("inspect").drive(&active, false, |job, op, _, _| {
        wire::validate(job, op, &row, false)?;
        Ok(row.clone())
    });
    assert!(result.is_err());
    assert!(active.path.join("blobs").exists());
    assert!(!active.path.join("settled").exists());
    let winner = waiter("cancel")
        .drive(&active, false, |job, op, _, sent| {
            t.exchange(job, op, "draining", sent)
        })
        .unwrap();
    assert_eq!(winner["state"], "cancelled");
    assert_eq!(winner["deadline"], active.plan.expires);
}

#[test]
fn unresolved_checks_recover_from_the_original_spool_alongside_v1() {
    let t = Trial::new(false);
    let (v1, _) = t.prepare("old");
    t.register_marginal(true);
    assert!(t.review("old", None).is_err());
    let (lost, new) = t.review("lost", None).unwrap();
    let mut wait = waiter("check");
    assert!(
        wait.drive(&lost, new, |job, op, _, sent| t
            .exchange(job, op, "drop", sent))
            .is_err()
    );
    assert!(wait.uncertain && lost.attempt().unwrap().is_none());
    let (retry, new) = t.review("lost", None).unwrap();
    assert!(!new);
    assert!(
        waiter("check")
            .drive(&retry, new, |job, op, _, sent| {
                assert_eq!(op, "inspect");
                t.exchange(job, op, "bad-receipt", sent)
            })
            .is_err()
    );
    assert!(retry.attempt().unwrap().is_none());
    assert!(retry.path.join("blobs").exists());
    assert_eq!(
        store::outstanding(&t.state).unwrap()["jobs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let (absent, _) = t.review("absent", None).unwrap();
    fs::remove_dir_all(&t.app).unwrap();
    fs::remove_file(t.state.join("host-review.json")).unwrap();
    let recovered = Job::load(&t.state, "lost").unwrap();
    let row = waiter("inspect")
        .drive(&recovered, false, |job, op, _, sent| {
            t.exchange(job, op, "draining", sent)
        })
        .unwrap();
    assert_eq!(check_exit(&row), 0);
    let mut different = row.clone();
    different["attempt"] = json!("0".repeat(32));
    assert!(recovered.remember(&different).is_err());
    let unknown = t
        .exchange(&absent, "inspect", "offline", &mut false)
        .unwrap();
    assert_eq!(check_exit(&unknown), 3);
    let stop = waiter("cancel").drive(&absent, false, |job, op, _, sent| {
        assert!(job.fenced()?);
        t.exchange(job, op, "drop", sent)
    });
    assert!(stop.is_err());
    let retry = Job::load(&t.state, "absent").unwrap();
    assert!(retry.fenced().unwrap() && retry.authorize().is_err());
    let cancelled = waiter("cancel")
        .drive(&retry, false, |job, op, _, sent| {
            t.exchange(job, op, "offline", sent)
        })
        .unwrap();
    assert_eq!(cancelled["state"], "cancelled");
    assert_eq!(cancelled["deadline"], 0);
    let list = store::outstanding(&t.state).unwrap();
    assert_eq!(list["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(list["jobs"][0]["digest"], v1.record.digest);
}
