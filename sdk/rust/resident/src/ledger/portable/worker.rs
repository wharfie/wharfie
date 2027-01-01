use super::*;

#[cfg_attr(all(feature = "portable-test", debug_assertions), derive(Clone))]
pub(crate) struct Worker {
    owner: Authority,
    stage: Arc<Stage>,
    directory: PathBuf,
    handoff: Arc<Handoff>,
    #[cfg(all(feature = "portable-test", debug_assertions))]
    acquired_run: Option<String>,
}

struct Submission {
    attempt: String,
    generation: u32,
    fence: String,
}

impl Submission {
    fn for_run(run: &Run) -> Result<Self> {
        Ok(Self {
            attempt: run.attempt_id().context("no active attempt")?,
            generation: run.generation,
            fence: run.attempt_fence.clone().context("missing fence")?,
        })
    }
}

impl Worker {
    pub fn acquire(
        db: &mut Ledger,
        stage: Arc<Stage>,
        directory: PathBuf,
        handoff: Arc<Handoff>,
        takeover: Option<i64>,
    ) -> Result<Self> {
        let d = &stage.descriptor;
        let observed = if let Some(epoch) = takeover {
            let tx = db.0.transaction()?;
            let observed = Authority::read(&tx, &d.id)?;
            ensure!(
                observed.row.epoch == epoch && !observed.row.is_idle(),
                Refusal::Stale
            );
            #[cfg(all(feature = "portable-test", debug_assertions))]
            let first = members(&tx)
                .map_err(history_error)?
                .first()
                .map(|name| ids::workflow_run(&d.id.app_id, name));
            drop(tx);
            #[cfg(all(feature = "portable-test", debug_assertions))]
            if let Some(run) = first {
                control::hit("takeover-observed", &run, None, epoch, now()?, &[])?;
            }
            Some(observed)
        } else {
            None
        };
        let tx = db.0.transaction_with_behavior(Immediate)?;
        let prior = Authority::read(&tx, &d.id)?;
        if let Some(observed) = observed {
            ensure!(prior == observed, Refusal::Stale);
        } else {
            ensure!(prior.row.is_idle(), Refusal::Active);
        }
        let runs = members(&tx).map_err(history_error)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let acquired_run = takeover
            .and_then(|_| runs.first())
            .map(|name| ids::workflow_run(&d.id.app_id, name));
        let owner = prior.acquire(&tx)?;
        for name in runs {
            // These are still the predecessor's live attempts. Replacing
            // them and the authority row is one indivisible transaction.
            let mut h = checked_for(&tx, d, &name, &prior)?;
            if h.claimed || matches!(h.run.phase, Phase::Started) {
                h.publish(&tx, Change::Abandon, &[], owner.row.epoch, now()?)?;
            }
        }
        commit(tx, &d.id, None)?;
        Ok(Self {
            owner,
            stage,
            directory,
            handoff,
            #[cfg(all(feature = "portable-test", debug_assertions))]
            acquired_run,
        })
    }

    #[cfg(all(feature = "portable-test", debug_assertions))]
    pub fn acknowledged(&self) -> Result<()> {
        // The replacement transaction and the flushed receipt both precede
        // this cut. The successor hasn't sampled eligibility or held a writer
        // lock across the losing worker's attempted fire.
        if let Some(run) = &self.acquired_run {
            control::hit("takeover-acquired", run, None, self.epoch(), now()?, &[])?;
        }
        Ok(())
    }

    pub fn epoch(&self) -> i64 {
        self.owner.row.epoch
    }

    fn require(&self, tx: &Connection) -> Result<Authority> {
        let actual = Authority::read(tx, &self.stage.descriptor.id)?;
        ensure!(
            actual.row.epoch == self.epoch()
                && actual.session == self.owner.session
                && matches!(actual.row.mode.as_str(), "RUNNING" | "DRAINING"),
            Refusal::Stale
        );
        Ok(actual)
    }

    pub fn stop(&self, db: &mut Ledger) -> Result<()> {
        let tx = db.0.transaction_with_behavior(Immediate)?;
        let actual = self.require(&tx)?;
        if actual.row.mode == "RUNNING" {
            actual.transition(&tx, "DRAINING")?;
        }
        commit(tx, &db.1, None)?;
        Ok(())
    }

    pub fn release(&self, db: &mut Ledger) -> Result<()> {
        let tx = db.0.transaction_with_behavior(Immediate)?;
        let actual = self.require(&tx)?;
        ensure!(actual.row.mode == "DRAINING", Refusal::Stale);
        ensure!(
            !tx.prepare("SELECT 1 FROM pending WHERE phase IN ('CLAIMED','STARTED')")?
                .exists([])?,
            Refusal::Integrity
        );
        actual.transition(&tx, "IDLE")?;
        // Only a worker finishing DRAINING writes this fact. Neither an
        // offline admission nor a direct takeover acknowledges a drain.
        tx.execute(
            "INSERT INTO worker_releases(epoch,session_digest) VALUES(?1,?2)",
            actual.release_key()?,
        )?;
        commit_checked(tx, &db.1, None, Some(&actual))?;
        Ok(())
    }

    // Observe eligibility without occupying the writer slot. Takeover can
    // win here. On return, under BEGIN IMMEDIATE, compare the exact head,
    // activation, due time and owner again before committing the fire.
    pub fn next(&self, db: &mut Ledger, launch: Option<&dyn crate::Launch>) -> Result<Work> {
        let d = &self.stage.descriptor;
        let epoch = self.epoch();
        let tx = db.0.transaction()?;
        if self.require(&tx)?.row.mode == "DRAINING" {
            return Ok(Work::Draining);
        }
        let timer = tx.query_row("SELECT name,due_ms FROM pending WHERE phase='WAITING' ORDER BY due_ms,rowid LIMIT 1",
            [],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?))).optional()?;
        if let Some((name, due)) = &timer {
            let observed = checked(&tx, d, name)?;
            ensure!(observed.run.due_ms() == Some(*due), Refusal::Integrity);
            drop(tx);
            let time = now()?;
            if time >= *due {
                #[cfg(all(feature = "portable-test", debug_assertions))]
                control::hit(
                    "fire-before-commit",
                    &observed.run.request.run_id,
                    None,
                    epoch,
                    time,
                    &[],
                )?;
                let tx = db.0.transaction_with_behavior(Immediate)?;
                if self.require(&tx)?.row.mode == "DRAINING" {
                    return Ok(Work::Draining);
                }
                let mut h = checked(&tx, d, name)?;
                ensure!(
                    h.data == observed.data && h.run.due_ms() == Some(*due),
                    Refusal::Stale
                );
                h.run.epoch = epoch;
                require_current(&tx, &h.run, &d.id.revision_id)?;
                h.publish(&tx, Change::Fire, &[], epoch, time)?;
                commit(tx, &d.id, Some(&h))?;
                #[cfg(all(feature = "portable-test", debug_assertions))]
                control::decision(
                    &observed.data,
                    epoch,
                    time,
                    control::Decision::Fired(h.run.seq),
                )?;
                return Ok(Work::TimerFired);
            }
            #[cfg(all(feature = "portable-test", debug_assertions))]
            control::decision(&observed.data, epoch, time, control::Decision::Defer(*due))?;
        } else {
            drop(tx);
        }
        if let Some(launch) = launch
            && let Some(name) = writers::ready(&db.0, epoch, &d.id.revision_id, &db.3)?
        {
            return self.claim(db, &name, launch);
        }
        Ok(Work::Idle {
            next_due: timer.map(|(_, due)| due),
        })
    }

    fn claim(&self, db: &mut Ledger, name: &str, launch: &dyn crate::Launch) -> Result<Work> {
        use rusqlite::TransactionBehavior::Exclusive;

        let d = &self.stage.descriptor;
        let epoch = self.epoch();
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::hit(
            "prepared",
            &ids::workflow_run(&d.id.app_id, name),
            None,
            epoch,
            now()?,
            &[],
        )?;
        // In rollback mode get past any competing readers *before* the
        // final live-guard checks. Otherwise COMMIT can spend the whole
        // busy timeout waiting with an already obsolete acknowledgement.
        let tx = db.0.transaction_with_behavior(Exclusive)?;
        if self.require(&tx)?.row.mode == "DRAINING" {
            return Ok(Work::Draining);
        }
        ensure!(
            writers::ready(&tx, epoch, &d.id.revision_id, &db.3)?.as_deref() == Some(name),
            Refusal::Stale
        );
        let mut h = checked(&tx, d, name)?;
        h.run.epoch = epoch;
        require_current(&tx, &h.run, &d.id.revision_id)?;
        h.publish(
            &tx,
            Change::Claim { nonce: nonce(&tx)? },
            &[],
            epoch,
            now()?,
        )?;
        launch.check_ready()?;
        commit(tx, &d.id, Some(&h))?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::hit(
            "claimed",
            &h.run.request.run_id,
            h.run.attempt_id().as_deref(),
            epoch,
            now()?,
            &[],
        )?;
        let tx = db.0.transaction_with_behavior(Exclusive)?;
        let actual = self.require(&tx)?;
        require_current(&tx, &h.run, &d.id.revision_id)?;
        let mut claim = checked(&tx, d, name)?;
        ensure!(
            claim.claimed && claim.data == h.data && claim.run.attempt_fence == h.run.attempt_fence,
            Refusal::Stale
        );
        if actual.row.mode == "DRAINING" {
            claim.publish(&tx, Change::Abandon, &[], epoch, now()?)?;
            commit(tx, &d.id, Some(&claim))?;
            return Ok(Work::Draining);
        }
        // Verify the final ACK at the commit boundary, after constructing
        // the tentative start. A failed challenge abandons only the claim.
        let start = claim.start()?;
        tx.execute_batch("SAVEPOINT tentative_start")?;
        claim.publish(
            &tx,
            Change::Start {
                start: start.clone(),
            },
            &[],
            epoch,
            now()?,
        )?;
        if let Err(error) = launch.check_ready() {
            tx.execute_batch("ROLLBACK TO tentative_start; RELEASE tentative_start")?;
            h.publish(&tx, Change::Abandon, &[], epoch, now()?)?;
            commit(tx, &d.id, Some(&h))?;
            return Err(error);
        }
        tx.execute_batch("RELEASE tentative_start")?;
        commit(tx, &d.id, Some(&claim))?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::delivery("started", &start)?;

        // STARTED is durable, but an explicit takeover may already have
        // abandoned it. Hold a fresh rollback-journal *reader* through the
        // one-shot release grant and guard's launch ACK. A replacement
        // can commit before this read or after the grant, never between
        // the authority check and the irreversible write.
        // The guard is still waiting for permission to deliver any input.
        let tx = db.0.transaction()?;
        let current = self.require(&tx)?;
        let mode: String = tx.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        ensure!(mode == "delete", Refusal::Store);
        require_current(&tx, &claim.run, &d.id.revision_id).context(Refusal::Stale)?;
        let live = checked_for(&tx, d, name, &current)?;
        ensure!(
            matches!(live.run.phase, Phase::Started)
                && live.data == claim.data
                && live.run.start_frame()? == start,
            Refusal::Stale
        );
        self.stage.recheck()?;
        self.handoff.release(&start)?;
        drop(tx);
        Ok(Work::Attempt(Box::new(Session { run: claim.run }), start))
    }

    fn settle(
        &self,
        db: &mut Ledger,
        run: &Run,
        report: &Submission,
        proof: Option<(&[u8], &Value)>,
    ) -> Result<History> {
        let tx = db.0.transaction_with_behavior(Immediate)?;
        self.require(&tx)?;
        require_current(&tx, run, &db.1.revision_id).context(Refusal::Stale)?;
        let mut h = checked(&tx, &self.stage.descriptor, run.name())?;
        ensure!(
            run.epoch == self.epoch()
                && h.run.epoch == self.epoch()
                && h.run.request == run.request
                && h.run.seq == run.seq
                && h.run.cursor == run.cursor
                && matches!(h.run.phase, Phase::Started)
                && h.run.attempt_id().as_ref() == Some(&report.attempt)
                && h.run.generation == report.generation
                && h.run.attempt_fence.as_ref() == Some(&report.fence),
            Refusal::Stale
        );
        match proof {
            Some((bytes, exit)) => h.publish(
                &tx,
                Change::Settle { exit: exit.clone() },
                bytes,
                self.epoch(),
                now()?,
            )?,
            None => h.publish(&tx, Change::Abandon, &[], self.epoch(), now()?)?,
        }
        commit(tx, &db.1, Some(&h))?;
        Ok(h)
    }

    pub fn finish(
        &self,
        db: &mut Ledger,
        runner: &dyn Runner,
        session: &Session,
        event: Option<Event>,
    ) -> Result<()> {
        let run = &session.run;
        let report = Submission::for_run(run)?;
        let Some(event) = event else {
            self.settle(db, run, &report, None)?;
            return Ok(());
        };
        let (bytes, exit) = self.handoff.take()?;
        let verified = crate::portable::evidence::verify(&run.start_frame()?, &bytes, &exit)?
            .context(Refusal::Integrity)?;
        ensure!(
            serde_json::to_value(&event)? == serde_json::to_value(verified.event)?,
            Refusal::Integrity
        );
        let proof = Some((bytes.as_slice(), &exit));
        #[cfg(all(feature = "portable-test", debug_assertions))]
        {
            control::hit(
                "reporter-ready",
                &run.request.run_id,
                Some(&report.attempt),
                self.epoch(),
                now()?,
                &[],
            )?;
            if let Some(inject) = control::injection() {
                // Change a single expected binding for one real writer call.
                // In particular, leave the run, token and live authority
                // untouched when challenging the epoch or private session.
                let mut writer = self.clone();
                let mut expected = run.clone();
                let mut stale = Submission::for_run(run)?;
                match inject.as_str() {
                    "stale-epoch" => writer.owner.row.epoch -= 1,
                    "stale-session" => {
                        let token = writer.owner.session.as_mut().context("missing session")?;
                        let digit = if token.starts_with('0') { "1" } else { "0" };
                        token.replace_range(..1, digit);
                    }
                    "stale-head" => {
                        expected.seq = expected.seq.checked_sub(1).context("missing prior head")?;
                    }
                    "stale-fence" => stale.fence.push('x'),
                    "stale-attempt" => {
                        stale.attempt = ids::repeated_attempt(
                            &run.request.run_id,
                            run.start_frame()?["invocationId"]
                                .as_str()
                                .context("missing invocation")?,
                            stale.generation + 1,
                        )
                    }
                    "stale-generation" => stale.generation += 1,
                    _ => bail!(Refusal::Io),
                }
                let rejected = writer
                    .settle(db, &expected, &stale, proof)
                    .err()
                    .context("stale report accepted")?;
                ensure!(
                    matches!(rejected.downcast_ref::<Refusal>(), Some(Refusal::Stale)),
                    Refusal::Io
                );
                control::hit(
                    "stale-rejected",
                    &run.request.run_id,
                    Some(&report.attempt),
                    self.epoch(),
                    now()?,
                    &[],
                )?;
            }
        }
        let settled = self.settle(db, run, &report, proof)?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let capture = control::hit(
            "capture-before-cleanup",
            &run.request.run_id,
            Some(&report.attempt),
            self.epoch(),
            settled
                .run
                .last_observed_ms
                .context("missing observation")?,
            &bytes,
        );
        runner.committed(&report.fence);
        let path = self
            .directory
            .join(crate::native::transcript_name(&report.fence));
        ensure!(
            !path.try_exists()? && !path.with_extension("exit").try_exists()?,
            Refusal::Io
        );
        #[cfg(all(feature = "portable-test", debug_assertions))]
        {
            capture?;
            if settled.run.due_ms().is_some() {
                control::hit(
                    "wait-committed",
                    &run.request.run_id,
                    Some(&report.attempt),
                    self.epoch(),
                    now()?,
                    &[],
                )?;
            }
        }
        #[cfg(not(all(feature = "portable-test", debug_assertions)))]
        drop(settled);
        Ok(())
    }
}
