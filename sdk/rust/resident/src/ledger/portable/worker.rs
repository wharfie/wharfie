use super::*;

pub(crate) struct Worker {
    owner: Authority,
    stage: Arc<Stage>,
    directory: PathBuf,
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
        takeover: Option<i64>,
    ) -> Result<Self> {
        let d = &stage.descriptor;
        let tx = db.0.transaction()?;
        let observed = Authority::read(&tx, &d.id)?;
        if let Some(epoch) = takeover {
            ensure!(
                observed.row.epoch == epoch && !observed.row.is_idle(),
                Refusal::Stale
            );
        } else {
            ensure!(observed.row.is_idle(), Refusal::Active);
        }
        #[cfg(all(feature = "portable-test", debug_assertions))]
        let first = members(&tx)?
            .first()
            .map(|name| ids::workflow_run(&d.id.app_id, name));
        drop(tx);
        #[cfg(all(feature = "portable-test", debug_assertions))]
        if let (Some(epoch), Some(run)) = (takeover, first) {
            control::hit("takeover-observed", &run, None, epoch, now()?, &[])?;
        }
        let tx = db.0.transaction_with_behavior(Immediate)?;
        let prior = Authority::read(&tx, &d.id)?;
        ensure!(prior == observed, Refusal::Stale);
        let runs = members(&tx).context(Refusal::Integrity)?;
        let owner = prior.acquire(&tx)?;
        for name in runs {
            let mut h = checked(&tx, d, &name)?;
            ensure!(h.run.epoch <= prior.row.epoch, Refusal::Integrity);
            if h.claimed || matches!(h.run.phase, Phase::Started) {
                ensure!(
                    h.run.epoch == prior.row.epoch && !prior.row.is_idle(),
                    Refusal::Integrity
                );
                h.publish(&tx, Change::Abandon, &[], owner.row.epoch, now()?)?;
            }
        }
        tx.commit()?;
        Ok(Self {
            owner,
            stage,
            directory,
        })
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
        tx.commit()?;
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
        tx.commit()?;
        Ok(())
    }

    // Observe eligibility without occupying the writer slot. Takeover can
    // win here. On return, under BEGIN IMMEDIATE, compare the exact head,
    // activation, due time and owner again before committing the fire.
    pub fn next(&self, db: &mut Ledger, capacity: bool) -> Result<Work> {
        let d = &self.stage.descriptor;
        let epoch = self.epoch();
        let tx = db.0.transaction()?;
        if self.require(&tx)?.row.mode == "DRAINING" {
            return Ok(Work::Draining);
        }
        let time = now()?;
        let timer = tx.query_row("SELECT name,due_ms FROM pending WHERE phase='WAITING' ORDER BY due_ms,rowid LIMIT 1",
            [],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?))).optional()?;
        if let Some((name, due)) = &timer {
            let observed = checked(&tx, d, name)?;
            ensure!(observed.run.due_ms() == Some(*due), Refusal::Integrity);
            if time >= *due {
                drop(tx);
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
                tx.commit()?;
                #[cfg(all(feature = "portable-test", debug_assertions))]
                control::hit(
                    "fire-committed",
                    &h.run.request.run_id,
                    None,
                    epoch,
                    time,
                    &[],
                )?;
                return Ok(Work::TimerFired);
            }
            #[cfg(all(feature = "portable-test", debug_assertions))]
            {
                let run_id = observed.run.request.run_id;
                drop(tx);
                control::hit("poll-empty", &run_id, None, epoch, time, &[])?;
            }
            #[cfg(not(all(feature = "portable-test", debug_assertions)))]
            drop(tx);
        } else {
            drop(tx);
        }
        if capacity && let Some(name) = writers::ready(&db.0, epoch, &d.id.revision_id, &db.3)? {
            return self.claim(db, &name);
        }
        Ok(Work::Idle {
            next_due: timer.map(|(_, due)| due),
        })
    }

    fn claim(&self, db: &mut Ledger, name: &str) -> Result<Work> {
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
        self.stage.recheck().context(Refusal::Integrity)?;
        let tx = db.0.transaction_with_behavior(Immediate)?;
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
        tx.commit()?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::hit(
            "claimed",
            &h.run.request.run_id,
            h.run.attempt_id().as_deref(),
            epoch,
            now()?,
            &[],
        )?;
        let tx = db.0.transaction_with_behavior(Immediate)?;
        let actual = self.require(&tx)?;
        require_current(&tx, &h.run, &d.id.revision_id)?;
        let mut claim = checked(&tx, d, name)?;
        ensure!(
            claim.claimed && claim.data == h.data && claim.run.attempt_fence == h.run.attempt_fence,
            Refusal::Stale
        );
        if actual.row.mode == "DRAINING" {
            claim.publish(&tx, Change::Abandon, &[], epoch, now()?)?;
            tx.commit()?;
            return Ok(Work::Draining);
        }
        let start = claim.start()?;
        claim.publish(
            &tx,
            Change::Start {
                start: start.clone(),
            },
            &[],
            epoch,
            now()?,
        )?;
        tx.commit()?;
        #[cfg(all(feature = "portable-test", debug_assertions))]
        control::delivery("started", &start)?;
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
        tx.commit()?;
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
        let (bytes, exit) = finished(&self.directory, &report.fence)?;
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
                let mut stale = Submission::for_run(run)?;
                match inject.as_str() {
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
                let rejected = self
                    .settle(db, run, &stale, proof)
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
