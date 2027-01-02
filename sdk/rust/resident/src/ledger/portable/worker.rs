use super::*;

pub(crate) struct Worker {
    owner: Authority,
    stage: Arc<Stage>,
    directory: PathBuf,
    handoff: Arc<Handoff>,
    #[cfg(all(feature = "portable-test", debug_assertions))]
    acquired_run: Option<String>,
}

pub(super) struct Submission {
    attempt: String,
    generation: u32,
    fence: String,
}

impl Submission {
    pub(super) fn for_run(run: &Run) -> Result<Self> {
        Ok(Self {
            attempt: run.attempt_id().context("no active attempt")?,
            generation: run.generation,
            fence: run.attempt_fence.clone().context("missing fence")?,
        })
    }
}

// A queue entry without its run is damage here, never an absent run.
fn located(tx: &Connection, d: &Descriptor, name: &str, owner: &Authority) -> Result<History> {
    load_for(tx, d, name, owner)?.context(Refusal::Integrity)
}

// Compare this run with the stored one only after replay has verified it
// and its queue entry. Under matching authority, a row that cannot be read
// is a storage failure and a missing or altered one is damage. Neither
// shows that another writer has superseded the run.
pub(super) fn fenced(
    tx: &Connection,
    d: &Descriptor,
    owner: &Authority,
    run: &Run,
) -> Result<(Authority, History)> {
    let actual = owner.require(tx, &d.id)?;
    let live = located(tx, d, run.name(), &actual)?;
    require_fence(tx, run, &d.id)?;
    Ok((actual, live))
}

// The first queued run that may start now. One that must wait for the clock
// keeps its place, but doesn't hold up the work behind it.
pub(super) fn startable(
    tx: &Connection,
    d: &Descriptor,
    owner: &Authority,
    time: u64,
) -> Result<Option<String>> {
    let mut queue =
        tx.prepare("SELECT name FROM pending WHERE phase='READY' ORDER BY due_ms,rowid")?;
    let mut rows = queue.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        if may_start(&located(tx, d, &name, owner)?.data, time) {
            return Ok(Some(name));
        }
    }
    Ok(None)
}

pub(super) fn settle(
    db: &mut Ledger,
    d: &Descriptor,
    owner: &Authority,
    run: &Run,
    report: &Submission,
    proof: Option<(&[u8], &Value)>,
) -> Result<History> {
    let epoch = owner.row.epoch;
    let tx = db.0.transaction_with_behavior(Immediate)?;
    let (_, mut h) = fenced(&tx, d, owner, run)?;
    ensure!(
        run.epoch == epoch
            && h.run.epoch == epoch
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
        Some((bytes, exit)) => {
            let change = Change::Settle { exit: exit.clone() };
            h.publish(&tx, change, bytes, epoch, now()?)?;
        }
        None => h.publish(&tx, Change::Abandon, &[], epoch, now()?)?,
    }
    commit(tx, &d.id, Some(&h))?;
    Ok(h)
}

// Change a single expected binding for one real writer call. In particular,
// leave the run, token and live authority untouched when challenging the
// epoch or private session.
#[cfg(all(feature = "portable-test", debug_assertions))]
pub(super) fn challenge(
    db: &mut Ledger,
    d: &Descriptor,
    owner: &Authority,
    run: &Run,
    inject: &str,
    proof: Option<(&[u8], &Value)>,
) -> Result<()> {
    let mut writer = owner.clone();
    let mut expected = run.clone();
    let mut stale = Submission::for_run(run)?;
    match inject {
        "stale-epoch" => writer.row.epoch -= 1,
        "stale-session" => {
            let token = writer.session.as_mut().context("missing session")?;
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
    let rejected = settle(db, d, &writer, &expected, &stale, proof)
        .err()
        .context("stale report accepted")?;
    // The comparison itself must have refused. A storage failure or damage
    // says nothing about this binding, even under a later stale label.
    let cause = rejected.root_cause().downcast_ref::<Refusal>();
    if !matches!(cause, Some(Refusal::Stale)) {
        return Err(rejected);
    }
    Ok(())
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
        self.owner.require(tx, &self.stage.descriptor.id)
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

    /// The run that this worker may claim now. A reader is enough to decide.
    pub fn ready(&self, db: &mut Ledger) -> Result<Option<String>> {
        let tx = db.0.transaction()?;
        let actual = self.require(&tx)?;
        if actual.row.mode == "DRAINING" {
            return Ok(None);
        }
        startable(&tx, &self.stage.descriptor, &actual, now()?)
    }

    // Observe eligibility without occupying the writer slot. Takeover can
    // win here. On return, under BEGIN IMMEDIATE, compare the exact head,
    // activation, due time and owner again before committing the fire.
    pub fn next(&self, db: &mut Ledger, launch: Option<&dyn crate::Launch>) -> Result<Work> {
        let d = &self.stage.descriptor;
        let epoch = self.epoch();
        let tx = db.0.transaction()?;
        let actual = self.require(&tx)?;
        if actual.row.mode == "DRAINING" {
            return Ok(Work::Draining);
        }
        let timer = tx.query_row("SELECT name,due_ms FROM pending WHERE phase='WAITING' ORDER BY due_ms,rowid LIMIT 1",
            [],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?))).optional()?;
        if let Some((name, due)) = &timer {
            let observed = located(&tx, d, name, &actual)?;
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
                let actual = self.require(&tx)?;
                if actual.row.mode == "DRAINING" {
                    return Ok(Work::Draining);
                }
                let mut h = located(&tx, d, name, &actual)?;
                ensure!(
                    h.data == observed.data && h.run.due_ms() == Some(*due),
                    Refusal::Stale
                );
                h.run.epoch = epoch;
                require_fence(&tx, &h.run, &d.id)?;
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
            && let Some(name) = self.ready(db)?
            && let Some(work) = self.claim(db, &name, launch)?
        {
            return Ok(work);
        }
        Ok(Work::Idle {
            next_due: timer.map(|(_, due)| due),
        })
    }

    // `None` means that the clock has stepped back behind the run's last fire
    // since it was selected. Nothing has started then and the run is READY.
    fn claim(
        &self,
        db: &mut Ledger,
        name: &str,
        launch: &dyn crate::Launch,
    ) -> Result<Option<Work>> {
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
        let actual = self.require(&tx)?;
        if actual.row.mode == "DRAINING" {
            return Ok(Some(Work::Draining));
        }
        // Verify the queue entry first. Losing it is not losing the turn.
        // Ignore its position, because which run may go first depends on the
        // clock.
        let mut h = located(&tx, d, name, &actual)?;
        ensure!(h.status() == "READY", Refusal::Stale);
        h.run.epoch = epoch;
        require_fence(&tx, &h.run, &d.id)?;
        let time = now()?;
        if !may_start(&h.data, time) {
            return Ok(None);
        }
        let change = Change::Claim { nonce: nonce(&tx)? };
        h.publish(&tx, change, &[], epoch, time)?;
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
        let (actual, mut claim) = fenced(&tx, d, &self.owner, &h.run)?;
        ensure!(
            claim.claimed && claim.data == h.data && claim.run.attempt_fence == h.run.attempt_fence,
            Refusal::Stale
        );
        // Nothing has started yet. A drain, or a clock that is behind the
        // fire again, only costs this claim: the run returns to the queue
        // with its next generation.
        let draining = actual.row.mode == "DRAINING";
        let time = now()?;
        if draining || !may_start(&claim.data, time) {
            claim.publish(&tx, Change::Abandon, &[], epoch, time)?;
            commit(tx, &d.id, Some(&claim))?;
            return Ok(draining.then_some(Work::Draining));
        }
        // Verify the final ACK at the commit boundary, after constructing
        // the tentative start. A failed challenge abandons only the claim.
        let start = claim.start()?;
        tx.execute_batch("SAVEPOINT tentative_start")?;
        let change = Change::Start {
            start: start.clone(),
        };
        claim.publish(&tx, change, &[], epoch, time)?;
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
        let (_, live) = fenced(&tx, d, &self.owner, &claim.run)?;
        let mode: String = tx.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        ensure!(mode == "delete", Refusal::Store);
        ensure!(
            matches!(live.run.phase, Phase::Started)
                && live.data == claim.data
                && live.run.start_frame()? == start,
            Refusal::Stale
        );
        self.stage.recheck()?;
        self.handoff.release(&start)?;
        drop(tx);
        let session = Box::new(Session { run: claim.run });
        Ok(Some(Work::Attempt(session, start)))
    }

    pub fn finish(
        &self,
        db: &mut Ledger,
        runner: &dyn Runner,
        session: &Session,
        event: Option<Event>,
    ) -> Result<()> {
        let d = &self.stage.descriptor;
        let run = &session.run;
        let report = Submission::for_run(run)?;
        let path = self
            .directory
            .join(crate::native::transcript_name(&report.fence));
        let receipt = path.with_extension("exit");
        let Some(event) = event else {
            settle(db, d, &self.owner, run, &report, None)?;
            // This launch has already reaped its guard. Frames without a
            // synced receipt can never prove a clean exit, so nobody can
            // use them. A late or unconfirmed pair stays as evidence.
            if !receipt.try_exists()? {
                runner.committed(&report.fence);
                ensure!(!path.try_exists()?, Refusal::Io);
            }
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
                challenge(db, d, &self.owner, run, &inject, proof)?;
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
        let settled = settle(db, d, &self.owner, run, &report, proof)?;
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
        ensure!(!path.try_exists()? && !receipt.try_exists()?, Refusal::Io);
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
