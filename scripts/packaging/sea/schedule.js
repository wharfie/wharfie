import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { readJson, runCommand } from '../../package-verification.js';
import {
  parsePackageSeaReceipt,
  verifyPackageSeaArtifactHandoff,
} from '../../package-sea-verification.js';
import { createPackageSeaScheduleRestartProof } from '../../package-sea-schedule-restart-proof.js';
import {
  CRASH_RECOVERY_POLL_INTERVAL_MS,
  seaCoordinatorHandoff,
  delay,
  spawnResidentService,
  residentServiceError,
  signalResidentService,
  stopResidentServiceForCleanup,
  waitForDurableLifecycle,
  waitForResidentLifecycle,
} from './children.js';
import {
  createVerifierPackagedStorageLayout,
  createInstalledLedgerLifecycleObserver,
  createInstalledScheduleControlObserver,
} from './installed-store.js';
import { createInstalledExecutionLedgerFixture } from './installed-ledger.js';
import { readPayloadReachability } from './payloads.js';

const SEA_SCHEDULE_PROOF_TIMEOUT_MS = 180_000;

const SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS = 45_000;

const SEA_SCHEDULE_PROOF_RESTART_GUARD_MS = 10_000;

export const SEA_SCHEDULE_WORKFLOW_ID = 'portable-scheduled';

export const SEA_SCHEDULE_ID = 'portable-schedule';

export const SEA_SCHEDULE_MARKER_DIRECTORY = 'scheduled-workflow-markers';

const SEA_SCHEDULE_PROOF_CRON =
  '0,2,4,6,8,10,12,14,16,18,20,22,24,26,28,30,32,34,36,38,40,42,44,46,48,50,52,54,56,58 * * * *';

/**
 * Return the next exact even UTC minute used by the schedule proof's
 * deliberately sparse canonical cron expression.
 * @param {number} observedAt - Current wall-clock timestamp.
 * @returns {number} - Next matching minute boundary.
 */
function nextSeaScheduleProofMinute(observedAt) {
  const minuteMs = 60_000;
  let minute = Math.floor(observedAt / minuteMs) + 1;
  if (minute % 2 !== 0) minute += 1;
  return minute * minuteMs;
}

/**
 * Avoid starting native packaging proof work too close to its selected due
 * minute. If necessary, cross the imminent boundary before selecting the next
 * occurrence; the resulting wait remains below one minute.
 * @returns {Promise<number>} - Due minute with enough resident-start lead.
 */
async function selectSeaScheduleProofMinute() {
  let observedAt = Date.now();
  let scheduledAt = nextSeaScheduleProofMinute(observedAt);
  if (scheduledAt - observedAt < SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS) {
    await delay(scheduledAt - observedAt + 1_000);
    observedAt = Date.now();
    scheduledAt = nextSeaScheduleProofMinute(observedAt);
  }
  assert.ok(
    scheduledAt - observedAt >= SEA_SCHEDULE_PROOF_MINIMUM_START_LEAD_MS,
    'SEA schedule proof could not reserve enough resident-start lead time',
  );
  return scheduledAt;
}

/**
 * Prove one actually due schedule through a copied Linux SEA, real process
 * death, replacement ownership, and an observer poll with Node absent from
 * PATH. The proof owns and removes only its exact work root.
 * @param {{artifactPath: string, appId: string, cleanEnvironment: Record<string, string>, installedPackageRoot: string, manifest: Record<string, any>, revisionId: string, root: string}} options - Scheduled SEA proof inputs.
 * @returns {Promise<Readonly<Record<string, any>>>} - Cleanup-complete proof evidence.
 */
async function verifyRelocatedSeaScheduleRestartProof(options) {
  assert.equal(
    process.platform,
    'linux',
    'the relocated SEA schedule/restart proof is Linux-only',
  );
  const {
    dataRoot,
    controlPath,
    payloadPath,
    applicationStatePath,
    tableName,
  } = createVerifierPackagedStorageLayout({
    appId: options.appId,
    root: options.root,
  });
  const markerDirectory = path.join(
    options.root,
    SEA_SCHEDULE_MARKER_DIRECTORY,
  );
  const markerPath = path.join(markerDirectory, '1.json');
  const dispatchLogPath = path.join(options.root, 'workflow-dispatch.jsonl');
  const environment = {
    ...options.cleanEnvironment,
    WHARFIE_DATA_ROOT: dataRoot,
    WHARFIE_SEA_VERIFIER_WORKFLOW_DISPATCH_LOG: dispatchLogPath,
  };
  const lifecycle = await createInstalledLedgerLifecycleObserver({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    applicationStatePath,
    tableName,
    appId: options.appId,
  });
  const schedule = await createInstalledScheduleControlObserver({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    tableName,
    appId: options.appId,
    revisionId: options.revisionId,
    manifest: options.manifest,
    scheduleId: SEA_SCHEDULE_ID,
  });
  const fixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot: options.installedPackageRoot,
    controlPath,
    tableName,
    payloadPath,
    applicationStatePath,
    revisionId: options.revisionId,
  });
  assert.equal(schedule.workflowId, SEA_SCHEDULE_WORKFLOW_ID);
  const scheduledAt = await selectSeaScheduleProofMinute();
  const scheduleIdentity = schedule.occurrenceIdentity(scheduledAt);

  /**
   * Read and independently validate every durable and physical oracle that
   * must remain byte-equivalent after resident replacement.
   * @param {Readonly<Record<string, any>>} expected - Harness-derived identity.
   * @returns {Promise<Record<string, any>>} - Exact bounded snapshot.
   */
  const readCompletedSnapshot = async (expected) => {
    assert.equal(expected.occurrenceId, scheduleIdentity.occurrenceId);
    assert.equal(expected.runId, scheduleIdentity.runId);
    const [cursor, occurrence, run, rawRows, runDirectory, readyWork] =
      await Promise.all([
        schedule.readCursor(),
        schedule.readOccurrence(expected.occurrenceId),
        fixture.readRun(expected.runId),
        fixture.readRawLedgerRunRows(expected.runId),
        fixture.listRunDirectory(options.appId),
        fixture.listReadyWork(options.appId, options.revisionId),
      ]);
    assert.ok(cursor, 'scheduled SEA proof cursor is unavailable');
    assert.ok(occurrence, 'scheduled SEA proof occurrence is unavailable');
    assert.ok(run, 'scheduled SEA proof run is unavailable');
    assert.equal(occurrence.skipped, null);
    assert.ok(
      Number.isSafeInteger(occurrence.scannedMinuteCount) &&
        occurrence.scannedMinuteCount >= 1,
    );
    assert.equal(
      occurrence.windowAfterExclusive + occurrence.scannedMinuteCount * 60_000,
      occurrence.throughInclusive,
    );
    assert.deepEqual(
      run.events.map((/** @type {Record<string, any>} */ event) => event.type),
      [
        'workflow-run-created',
        'workflow-activity-claimed',
        'workflow-activity-started',
        'workflow-activity-succeeded',
      ],
    );
    assert.deepEqual(
      run.invocations.map(
        (/** @type {Record<string, any>} */ invocation) => invocation.status,
      ),
      ['COMPLETED'],
    );
    assert.deepEqual(
      run.attempts.map(
        (/** @type {Record<string, any>} */ attempt) => attempt.status,
      ),
      ['COMPLETED'],
    );
    assert.equal(run.effects.length, 0);
    assert.equal(run.timers.length, 0);
    assert.equal(run.signalWaits.length, 0);
    assert.equal(run.signalDeliveries.length, 0);
    assert.deepEqual(readyWork, []);
    assert.equal(readPayloadReachability(payloadPath, run).orphans.length, 0);
    assert.deepEqual(readdirSync(markerDirectory).sort(), ['1.json']);
    const markerBytes = readFileSync(markerPath);
    const markerRecord = JSON.parse(markerBytes.toString('utf8'));
    assert.deepEqual(markerRecord, {
      kind: 'packaged-workflow-step',
      ordinal: 1,
      executable: realpathSync(options.artifactPath),
      result: {
        ordinal: 2,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
        secret: null,
        value: 'portable-workflow-step-1',
      },
    });
    const dispatchLogBytes = readFileSync(dispatchLogPath);
    const dispatchRecords = dispatchLogBytes
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const expectedDispatchRecord = {
      kind: 'packaged-workflow-step-dispatch',
      ordinal: 1,
      executable: realpathSync(options.artifactPath),
    };
    assert.deepEqual(dispatchRecords, [expectedDispatchRecord]);
    assert.equal(
      dispatchLogBytes.toString('utf8'),
      `${JSON.stringify(expectedDispatchRecord)}\n`,
    );
    return {
      cursor,
      occurrence,
      run,
      rawRows,
      runDirectory,
      readyWork,
      marker: {
        bytesBase64: markerBytes.toString('base64'),
        record: markerRecord,
      },
      dispatchCount: dispatchRecords.length,
    };
  };

  /**
   * Await the exact due occurrence and terminal workflow without permitting a
   * silent resident exit.
   * @param {ReturnType<typeof spawnResidentService>} service - Live SEA.
   * @param {Readonly<Record<string, any>>} expected - Exact proof identity.
   * @returns {Promise<Record<string, any>>} - Completed durable snapshot.
   */
  const waitForCompletion = async (service, expected) => {
    const deadline = Date.now() + SEA_SCHEDULE_PROOF_TIMEOUT_MS;
    /** @type {unknown} */
    let lastError;
    while (Date.now() < deadline) {
      if (service.getExit()) {
        throw residentServiceError(
          service,
          'Relocated SEA exited before its due schedule completed.',
        );
      }
      try {
        const occurrence = await schedule.readOccurrence(expected.occurrenceId);
        const run = occurrence ? await fixture.readRun(expected.runId) : null;
        if (
          occurrence &&
          run?.run?.status === 'COMPLETED' &&
          run.workflowCursor?.disposition === 'COMPLETED'
        ) {
          return await readCompletedSnapshot(expected);
        }
      } catch (error) {
        lastError = error;
      }
      await delay(CRASH_RECOVERY_POLL_INTERVAL_MS);
    }
    const detail = lastError instanceof Error ? ` ${lastError.message}` : '';
    throw residentServiceError(
      service,
      `Relocated SEA did not complete its due schedule within ${SEA_SCHEDULE_PROOF_TIMEOUT_MS}ms.${detail}`,
    );
  };

  /** @type {Map<string, Record<string, any>>} */
  const readyByPhase = new Map();
  const proof = createPackageSeaScheduleRestartProof({
    ports: {
      startResident: ({ phase }) => {
        if (phase === 'initial') {
          rmSync(options.root, { recursive: true, force: true });
          mkdirSync(markerDirectory, { recursive: true, mode: 0o700 });
        } else {
          assert.ok(
            Date.now() <
              scheduledAt + 60_000 - SEA_SCHEDULE_PROOF_RESTART_GUARD_MS,
            'too little time remains for an unchanged post-restart schedule poll',
          );
        }
        return spawnResidentService(options.artifactPath, {
          cwd: options.root,
          env: environment,
          args: ['wharfie', 'worker'],
        });
      },
      waitReady: async ({ phase, resident }) => {
        const ready = await waitForResidentLifecycle(
          lifecycle,
          (snapshot) =>
            snapshot?.status === 'READY' &&
            snapshot.revisionId === options.revisionId &&
            snapshot.generation === (phase === 'initial' ? 1 : 2),
          resident,
          `schedule proof ${phase} resident READY`,
        );
        readyByPhase.set(phase, ready);
        return ready;
      },
      waitForCompletion: async ({ resident, expected }) =>
        await waitForCompletion(resident, expected),
      signalResident: async ({ phase, resident, signal }) => {
        const exit = await signalResidentService(resident, signal);
        const ready = readyByPhase.get(phase);
        assert.ok(ready, `schedule proof ${phase} READY snapshot is missing`);
        if (signal === 'SIGKILL') {
          const ownership = await lifecycle.readOwnership();
          assert.equal(ownership?.ownerKind, 'resident');
          assert.equal(ownership?.generation, ready.generation);
          assert.equal(ownership?.sessionId, ready.sessionId);
          // The proof has observed this exact child's SIGKILL exit. Fence and
          // release only that retained owner before startResident can replace it.
          seaCoordinatorHandoff.afterSigkill({
            artifactPath: options.artifactPath,
            appId: options.appId,
            cwd: options.root,
            env: environment,
            label: `schedule proof ${phase} killed-owner handoff`,
            exit,
            ownership,
          });
        } else {
          const stopped = await waitForDurableLifecycle(
            lifecycle,
            (snapshot) =>
              snapshot?.status === 'STOPPED' &&
              snapshot.generation === ready.generation &&
              snapshot.sessionId === ready.sessionId,
            'schedule proof replacement resident STOPPED',
          );
          assert.equal(stopped.revisionId, options.revisionId);
          assert.equal(await lifecycle.readOwnership(), null);
        }
        return exit;
      },
      pollAfterRestart: async ({ resident, expected }) => {
        await delay(2_500);
        if (
          Date.now() >=
          scheduledAt + 60_000 - SEA_SCHEDULE_PROOF_RESTART_GUARD_MS
        ) {
          throw residentServiceError(
            resident,
            'Post-restart schedule poll crossed into another cursor minute.',
          );
        }
        return await readCompletedSnapshot(expected);
      },
      cleanup: async ({ residents }) => {
        await Promise.all(
          residents.map(
            async (
              /** @type {{resident: ReturnType<typeof spawnResidentService>}} */ item,
            ) => await stopResidentServiceForCleanup(item.resident),
          ),
        );
        rmSync(options.root, { recursive: true, force: true });
      },
      workRootAbsent: () => !existsSync(options.root),
    },
  });
  const result = await proof.verify({
    appId: options.appId,
    revisionId: options.revisionId,
    scheduleId: SEA_SCHEDULE_ID,
    definitionId: schedule.definitionId,
    workflowId: schedule.workflowId,
    planId: schedule.planId,
    scheduledAt,
    workRoot: path.resolve(options.root),
  });
  assert.equal(result.expected.occurrenceId, scheduleIdentity.occurrenceId);
  assert.equal(result.expected.runId, scheduleIdentity.runId);
  return result;
}

/**
 * Build a dedicated frequent-schedule revision on Linux, relocate its only
 * executable, remove the original publication, and run the restart proof.
 * The main verifier artifact remains on its inert leap-day definition.
 * @param {{wharfieBin: string, appDirectory: string, cleanEnvironment: Record<string, string>, cleanRunDirectory: string, installedPackageRoot: string, baseRevisionId: string}} options - Installed-package build inputs.
 * @returns {Promise<Readonly<Record<string, any>>>} - Schedule proof evidence.
 */
export async function packageAndVerifyRelocatedSeaScheduleRestart(options) {
  assert.equal(process.platform, 'linux');
  const outputDirectory = path.join(
    options.appDirectory,
    'schedule-proof-dist',
  );
  const publicationRoot = path.join(
    options.cleanRunDirectory,
    'schedule-proof-publication',
  );
  const proofRoot = path.join(
    options.cleanRunDirectory,
    'schedule-proof-state',
  );
  rmSync(outputDirectory, { recursive: true, force: true });
  rmSync(publicationRoot, { recursive: true, force: true });
  rmSync(proofRoot, { recursive: true, force: true });
  mkdirSync(publicationRoot, { recursive: true, mode: 0o700 });
  try {
    const packageReceipt = parsePackageSeaReceipt(
      runCommand(
        options.wharfieBin,
        [
          'app',
          'package',
          options.appDirectory,
          '--output-dir',
          outputDirectory,
          '--json',
          '--no-pretty',
        ],
        {
          cwd: options.appDirectory,
          capture: true,
          env: {
            ...process.env,
            WHARFIE_SEA_VERIFIER_SCHEDULE_CRON: SEA_SCHEDULE_PROOF_CRON,
          },
        },
      ).stdout,
    );
    assert.equal(packageReceipt.artifacts.length, 1);
    assert.notEqual(packageReceipt.revisionId, options.baseRevisionId);
    const packagedArtifact = packageReceipt.artifacts[0];
    const artifactRecord = readJson(packagedArtifact.recordPath);
    const movedArtifactPath = path.join(
      publicationRoot,
      'wharfie-schedule-proof',
    );
    copyFileSync(packagedArtifact.path, movedArtifactPath);
    chmodSync(movedArtifactPath, 0o755);
    assert.equal(
      createHash('sha256')
        .update(readFileSync(movedArtifactPath))
        .digest('base64url'),
      packagedArtifact.byteDigest.value,
    );

    // Execution below must depend only on the relocated bytes. Removing the
    // original output also bounds the second native build's disk lifetime.
    rmSync(outputDirectory, { recursive: true, force: true });
    assert.equal(existsSync(outputDirectory), false);
    const manifest = JSON.parse(
      runCommand(movedArtifactPath, ['wharfie', 'manifest', '--no-pretty'], {
        cwd: publicationRoot,
        capture: true,
        env: options.cleanEnvironment,
      }).stdout,
    );
    assert.deepEqual(manifest.schedules[SEA_SCHEDULE_ID], {
      cron: SEA_SCHEDULE_PROOF_CRON,
      workflow: SEA_SCHEDULE_WORKFLOW_ID,
      input: {
        ordinal: 1,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
      },
      missed: 'latest',
      overlap: 'allow',
    });
    const metadata = JSON.parse(
      runCommand(movedArtifactPath, ['wharfie', 'metadata', '--no-pretty'], {
        cwd: publicationRoot,
        capture: true,
        env: options.cleanEnvironment,
      }).stdout,
    );
    const authority = verifyPackageSeaArtifactHandoff({
      receipt: packageReceipt,
      artifactBytes: readFileSync(movedArtifactPath),
      artifactRecord,
      embeddedManifest: manifest,
      embeddedMetadata: metadata,
    });
    assert.equal(authority.revision.revisionId, packageReceipt.revisionId);
    const proof = await verifyRelocatedSeaScheduleRestartProof({
      artifactPath: movedArtifactPath,
      appId: manifest.app.id,
      cleanEnvironment: options.cleanEnvironment,
      installedPackageRoot: options.installedPackageRoot,
      manifest,
      revisionId: authority.revision.revisionId,
      root: proofRoot,
    });
    assert.deepEqual(proof.cleanup, { workRootRemoved: true });
    return proof;
  } finally {
    rmSync(outputDirectory, { recursive: true, force: true });
    rmSync(proofRoot, { recursive: true, force: true });
    rmSync(publicationRoot, { recursive: true, force: true });
  }
}
