import { createCoordinatorQuiescenceBarrier } from '../../ledger/coordinator-quiescence-barrier.js';
import { createLocalApplicationActivationTransitionId } from '../../ledger/local-application-activation.js';
import { inspectScheduleHandoff } from '../../ledger/local-schedule-handoff.js';
import {
  admissionRequestId,
  localPause,
  selectedLocalRevision,
} from '../../ledger/records/local-admission.js';
import { RunStatus } from '../../ledger/records/execution-ledger-contract.js';
import { resolveManifestScheduleBindings } from '../../execution/manifest-schedule-binding.js';
import { sendResidentAdmissionChange } from '../../operator/local-admission-command.js';
import { inspectLocalApplicationQuiescence } from '../local-application-quiescence.js';
import { identifyDrain, managedClose } from './systemd-drain-fence.js';

/**
 * @typedef {{artifactId: string, revisionId: string}} Release
 * @typedef {Readonly<Record<string, any>>} Activation
 * @typedef {import('../../ledger/records/local-admission.js').AdmissionChange} Change
 * @typedef {import('../../host/embedded/revision-runtime-assets.js').EmbeddedRevisionRuntimePair} Pair
 * @typedef {{db: import('../../storage/base.js').DBClient, tableName: string}} Context
 * @typedef {{activation: Readonly<Record<string, Function>>, driver: Readonly<Record<string, Function>>, coordinator: Readonly<Record<string, Function>>, ledger: {listRuns: Function, getRun: Function}, control: Context, suspendControl: () => Promise<void>}} DrainRuntime
 */

/** A drain refused before the service or its admission could change. */
export class ServiceDrainRefusedError extends Error {
  /**
   * @param {'independent-pause'|'source-rejected-drain'|'admission-changed'} reason - Stable refusal.
   * @param {Activation} activation - Unchanged ACTIVE selection.
   * @param {string} message - Operator guidance.
   * @param {{cause?: unknown}} [options] - Underlying refusal.
   */
  constructor(reason, activation, message, options) {
    super(message, options);
    this.name = 'ServiceDrainRefusedError';
    this.reason = reason;
    this.activation = activation;
  }
}

/**
 * @param {Release} a - Exact selection.
 * @param {Release} b - Requested release.
 * @returns {boolean} - Whether the revision and artifact both match.
 */
function same(a, b) {
  return a.artifactId === b.artifactId && a.revisionId === b.revisionId;
}

/**
 * The updater reads through A's process. Losing it mid-read means A went away,
 * not that the drain failed: systemd restarts A and the next read reconnects.
 * @param {unknown} error - Failed read.
 * @returns {boolean} - Whether only the connection to the store was lost.
 */
function lostStoreHost(error) {
  return (
    /** @type {{code?: unknown}} */ (error)?.code === 'local-store-host-read'
  );
}

/**
 * Admission is closed, so the nonterminal set can only shrink. Verifying one
 * run is cheap; the directory scan verifies the complete history on the
 * resident's own store. Follow the reported runs and return when another scan
 * can change the answer: they all settled, one stalled, or time ran out.
 * @param {{runtime: DrainRuntime, pollIntervalMs: number, wait: (ms: number) => Promise<void>}} options - Drain dependencies.
 * @param {{runId: string}[]} blockers - Bounded sample from the last scan.
 * @param {() => number} remaining - Milliseconds before the drain deadline.
 */
async function followBlockers(options, blockers, remaining) {
  const { runtime, pollIntervalMs, wait } = options;
  let pending = blockers;
  while (pending.length > 0 && remaining() > 0) {
    // Do not monopolize LMDB if systemd restarts A during the wait.
    await runtime.suspendControl();
    await wait(Math.min(pollIntervalMs, remaining()));
    const next = [];
    for (const blocker of pending) {
      try {
        const run = await runtime.ledger.getRun(blocker.runId);
        if (!run || run.status === RunStatus.BLOCKED) return;
        if (run.status === RunStatus.RUNNING) next.push(blocker);
      } catch (error) {
        if (!lostStoreHost(error)) throw error;
        next.push(blocker);
      }
    }
    pending = next;
  }
}

/**
 * Hold the service operation lock throughout. The holder publishes the
 * ordinary QUIESCING transition *with* the pause. The ordinary activation
 * coordinator owns every stop, selection, start and restoration thereafter.
 * ACTIVE alone is insufficient: a crash can leave the admission half closed.
 * @param {{runtime: DrainRuntime, pair: Pair, sessionRoot: string, target: Release, fromArtifactId?: string, retainedTransition?: string, drainGuard?:import('./systemd-drain-fence.js').DrainGuard, recover: boolean, timeoutMs: number, pollIntervalMs: number, now: () => number, wait: (ms: number) => Promise<void>, send?: typeof sendResidentAdmissionChange}} options - Locked update.
 * @returns {Promise<Activation>} - Activation result, including pending blockers.
 */
export async function drainSystemdService(options) {
  const {
    runtime,
    pair,
    target,
    sessionRoot,
    fromArtifactId,
    recover,
    retainedTransition,
    drainGuard,
  } = options;
  const { control, activation, driver, coordinator, ledger } = runtime;
  const { appId } = pair.runtime;
  const barrier = createCoordinatorQuiescenceBarrier(control);
  const operation = recover ? 'recover' : 'update';
  const send = options.send ?? sendResidentAdmissionChange;
  let current = await activation.get({ appId });
  let generation = await barrier.get({ appId });
  let pause = localPause(generation);
  const resuming = !!pause;
  let retire = false;
  if (drainGuard) {
    const forward = same(target, drainGuard.target);
    const state = identifyDrain(
      {
        appId,
        activation: {
          ...current,
          action: current?.transition?.action ?? null,
          lastOutcome: current?.lastTransition?.outcome,
        },
        retainedTransition: {
          pending: current?.transition?.transitionId ?? null,
          last: current?.lastTransition?.transitionId ?? null,
        },
        admission: {
          state: generation?.state ?? 'OPEN',
          version: generation?.version ?? 0,
          revisionId: pause?.revisionId ?? selectedLocalRevision(generation),
          drain: pause?.drain ?? null,
        },
        drainGeneration: {
          recordVersion: current?.recordVersion,
          selectionGeneration: current?.selectionGeneration,
          managedClose: await managedClose(control, generation),
        },
      },
      drainGuard,
    );
    if (
      (!forward && !same(target, drainGuard.source)) ||
      fromArtifactId !==
        (forward ? drainGuard.source : drainGuard.target).artifactId ||
      (forward && (state === 'reopened' || state === 'retired')) ||
      (!forward && state === 'selected')
    )
      throw new Error('Stale or mismatched deployment drain request.');
    if (state === 'superseded' || state === 'superseded-unstarted') {
      // Manual admission is never ours to change. Only a currently healthy
      // source can retire an obsolete request; do not start or stop it here.
      await driver.verifyActiveRelease({ appId, release: drainGuard.source });
      if (state === 'superseded-unstarted') {
        current = (
          await activation.retireDrain({
            appId,
            transitionId: drainGuard.transitionId,
            target: drainGuard.target,
            barrier: generation,
          })
        ).activation;
      }
      if (pause || forward)
        throw new ServiceDrainRefusedError(
          pause ? 'independent-pause' : 'admission-changed',
          current,
          'Independent admission change superseded the managed drain.',
        );
      return {
        operation,
        activation: current,
        requestStatus: 'fulfilled',
        settledOutcome: 'target-active',
        reason: null,
      };
    }
    retire = !forward && state === 'unstarted';
  }
  if (!current || (pause && !pause.drain)) {
    const message =
      'Drain requires an installed service without an independent admission pause.';
    if (current?.phase === 'ACTIVE' && current.selected)
      throw new ServiceDrainRefusedError('independent-pause', current, message);
    throw new Error(message);
  }

  // Never infer a successful change from an RPC result (or retry a lost
  // message against a new version). Require the durable exact successor.
  const change = async (
    /** @type {Change} */ request,
    /** @type {string} */ artifactId,
  ) => {
    const receipt = await send(control, sessionRoot, request, artifactId);
    const observed = await barrier.get({ appId });
    const id = admissionRequestId(request);
    if (
      !observed ||
      observed.version !== receipt.version ||
      observed.lastRequestId !==
        (request.action === 'pause'
          ? `${id}:${localPause(observed)?.watermarkId}`
          : id)
    ) {
      throw new Error('Service admission changed. Retry the exact drain.');
    }
    return observed;
  };

  const ensureHealthy = async (/** @type {Release} */ release) => {
    await runtime.suspendControl();
    const outcome = await driver.activateRelease({ appId, release });
    if (outcome.status !== 'healthy')
      throw new Error('Drain could not start the exact selected service.');
    await driver.verifyActiveRelease({ appId, release });
  };

  if (!pause) {
    if (recover || current.phase !== 'ACTIVE' || !current.selected) {
      throw new Error(
        'Drain requires the exact ACTIVE source or its own pending transition.',
      );
    }
    const source = current.selected;
    const selected = selectedLocalRevision(generation);
    if (selected !== null && selected !== source.revisionId) {
      throw new Error('Service selection disagrees with admission.');
    }
    if (same(source, target)) {
      if (retainedTransition) {
        throw new Error('Retained drain no longer has its exact source.');
      }
      await ensureHealthy(source);
      if (retire && drainGuard) {
        current = (
          await activation.retireDrain({
            appId,
            transitionId: drainGuard.transitionId,
            target: drainGuard.target,
            barrier: generation,
          })
        ).activation;
      }
      return {
        operation,
        activation: current,
        requestStatus: 'fulfilled',
        settledOutcome: 'target-active',
        reason: null,
      };
    }
    if (fromArtifactId && fromArtifactId !== source.artifactId) {
      throw new Error('Drain source differs from the committed release.');
    }
    const transitionId = createLocalApplicationActivationTransitionId({
      appId,
      action: 'update',
      source,
      target,
      sourceRecordVersion: current.recordVersion,
      sourceSelectionGeneration: current.selectionGeneration,
    });
    if (retainedTransition && retainedTransition !== transitionId) {
      throw new Error(
        'Retained drain conflicts with the activation generation.',
      );
    }
    await runtime.suspendControl();
    if (!retainedTransition)
      await driver.stageRelease({ appId, release: target });
    await driver.verifyRelease({ appId, release: target });
    await ensureHealthy(source);
    const before = generation;
    try {
      generation = await change(
        {
          action: 'pause',
          appId,
          revisionId: source.revisionId,
          expectedVersion: before?.version ?? 0,
          drain: { transitionId, target },
        },
        source.artifactId,
      );
    } catch (error) {
      // The handler has finished once A answers. Its single transaction either
      // committed or never will, so unchanged state proves a refusal. A
      // timeout proves nothing: the handler can still commit.
      if (
        /** @type {{code?: unknown}} */ (error)?.code !==
        'local-owner-command-rejected'
      )
        throw error;
      const observed = await barrier.get({ appId });
      const retained = await activation.get({ appId });
      if (
        observed?.version !== before?.version ||
        observed?.lastRequestId !== before?.lastRequestId ||
        retained?.phase !== 'ACTIVE' ||
        retained.recordVersion !== current.recordVersion
      )
        throw error;
      const refused = drainGuard
        ? (
            await activation.retireDrain({
              appId,
              transitionId,
              target,
              barrier: before,
            })
          ).activation
        : retained;
      throw new ServiceDrainRefusedError(
        'source-rejected-drain',
        refused,
        'The installed release rejected a managed drain. It may predate managed drains.',
        { cause: error },
      );
    }
    pause = localPause(generation);
    current = await activation.get({ appId });
  }

  const drain = pause?.drain;
  const transition = current?.transition;
  if (
    !generation ||
    !pause ||
    !drain ||
    !current ||
    (retainedTransition &&
      (drain.transitionId !== retainedTransition ||
        !same(target, drain.target))) ||
    (transition ?? current.lastTransition)?.transitionId !==
      drain.transitionId ||
    (transition &&
      (transition.action !== 'update' ||
        !same(transition.target, drain.target) ||
        transition.source?.revisionId !== pause.revisionId))
  ) {
    throw new Error('Service drain does not match the durable activation.');
  }
  const forward = same(target, drain.target);
  const source =
    transition?.source ??
    (current.lastTransition.outcome === 'target-active'
      ? current.rollbackCandidate
      : current.selected);
  if (
    !source ||
    source.revisionId !== pause.revisionId ||
    (!forward && (!same(target, source) || (!recover && !fromArtifactId))) ||
    (fromArtifactId &&
      fromArtifactId !== (forward ? source : drain.target).artifactId)
  ) {
    throw new Error(
      'Retry the drain from the exact target or recover the exact source.',
    );
  }
  let reason = null;
  const beforeStop =
    current.phase === 'QUIESCING' && same(current.desired, drain.target);
  // A refusal can be interrupted after A is retained but before it reopens.
  // The paused schedules and sealed target have not changed, so review them
  // again: callers need the reason to tell a refusal from an unknown outcome.
  const retained =
    current.phase === 'ACTIVE' &&
    current.lastTransition?.outcome === 'source-retained';
  if (forward && (beforeStop || retained)) {
    const bindings = resolveManifestScheduleBindings({
      kind: 'embedded',
      manifest: pair.revision.contract,
      embeddedRevision: pair,
    });
    const review = await inspectScheduleHandoff(
      control,
      appId,
      pause,
      bindings,
    );
    if (review.resetSchedules.length) reason = 'schedule-reset-required';
  }
  if (beforeStop) {
    if (!forward || reason) {
      // Source recovery is explicit and possible only while selection still
      // belongs to A. Prove it healthy before releasing either fence.
      await ensureHealthy(source);
      current = (
        await activation.abortChange({
          appId,
          transitionId: drain.transitionId,
        })
      ).activation;
    } else {
      let deadline = options.now() + options.timeoutMs;
      const remaining = () => deadline - options.now();
      let checkSource = resuming;
      for (;;) {
        let report;
        try {
          report = await inspectLocalApplicationQuiescence({
            ledger,
            appId,
            drainingRevisionId: source.revisionId,
          });
        } catch (error) {
          if (!lostStoreHost(error) || remaining() <= 0) throw error;
          await runtime.suspendControl();
          await options.wait(Math.min(options.pollIntervalMs, remaining()));
          continue;
        }
        if (report.quiescent) break;
        const blocked = report.blockers.some(
          (run) =>
            run.status === 'BLOCKED' || run.revisionId !== source.revisionId,
        );
        // A long first scan can exhaust every retry. The deadline bounds
        // polling, not restarting A so its accepted work can make progress.
        if (blocked || (!checkSource && remaining() <= 0)) {
          await runtime.suspendControl();
          return {
            operation,
            activation: current,
            requestStatus: 'pending',
            settledOutcome: 'in-flight',
            reason: blocked ? 'drain-blocked' : 'drain-timeout',
            quiescence: report,
          };
        }
        // A previous updater may have gone away while A was stopped. Start
        // only its proven projection when there is still work to dispatch.
        // The wait is for accepted work, so starting A does not use it up.
        if (checkSource) {
          const startedAt = options.now();
          await ensureHealthy(source);
          deadline += options.now() - startedAt;
          checkSource = false;
          continue;
        }
        await followBlockers(options, report.blockers, remaining);
      }
    }
  }
  let quiescence = null;
  if (current.phase !== 'ACTIVE') {
    if (!forward && !same(current.desired, source)) {
      throw new Error(
        'Source selection already changed. Finish the exact target drain first.',
      );
    }
    const result = await coordinator.recover({ appId });
    if (result.requestStatus !== 'fulfilled') {
      await runtime.suspendControl();
      return { ...result, operation };
    }
    current = result.activation;
    reason ??= result.reason ?? null;
    quiescence = result.quiescence ?? null;
  }
  const outcome = current.lastTransition?.outcome;
  const release = outcome === 'target-active' ? drain.target : source;
  if (
    current.phase !== 'ACTIVE' ||
    current.lastTransition?.transitionId !== drain.transitionId ||
    !same(current.selected, release) ||
    (!forward && !same(release, source))
  ) {
    throw new Error('Drain did not settle the exact requested activation.');
  }
  await ensureHealthy(release);
  const identity = {
    appId,
    revisionId: release.revisionId,
    expectedVersion: generation.version,
    drain,
  };
  const opened = await change(
    release.revisionId === pause.revisionId
      ? { ...identity, action: 'resume' }
      : {
          ...identity,
          action: 'handoff',
          fromRevisionId: pause.revisionId,
          resetSchedules: [],
        },
    release.artifactId,
  );
  if (selectedLocalRevision(opened) !== release.revisionId) {
    throw new Error('Drain did not reopen the selected revision.');
  }
  await driver.verifyActiveRelease({ appId, release });
  const fulfilled = recover || same(target, release);
  return {
    operation,
    activation: current,
    reason,
    ...(quiescence ? { quiescence } : {}),
    requestStatus: fulfilled
      ? 'fulfilled'
      : outcome === 'source-restored'
        ? 'failed'
        : 'refused',
    settledOutcome: fulfilled && !recover ? 'target-active' : outcome,
  };
}
