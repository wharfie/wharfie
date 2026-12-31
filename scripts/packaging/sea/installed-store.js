import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPackageSeaApplicationStateReadinessProof } from '../../application-state-readiness-proof.js';
import { openInstalledStore as openInstalledStoreUnderLock } from '../../installed-store-open.js';
import { isSeaProcessPausedByInspector } from '../../sea-inspector.js';

const SEA_EXECUTION_LEDGER_TABLE = 'wharfie-execution-ledger-v10';

/**
 * Independently derive the packaged app's sealed local-storage layout. Every
 * relocated SEA receives only the public data-root authority; the host-side
 * verifier uses these derived paths to seed and inspect the same stores.
 * @param {{appId: string, root: string}} options - App identity and isolated proof root.
 * @returns {Readonly<Record<string, string>>} - Canonical packaged storage paths.
 */
export function createVerifierPackagedStorageLayout(options) {
  assert.ok(
    path.isAbsolute(options.root),
    'SEA verifier root must be absolute',
  );
  const dataRoot = path.join(options.root, 'wharfie-data');
  const stateRoot = path.join(dataRoot, 'applications', options.appId, 'state');
  const controlPath = path.join(stateRoot, 'control');
  return Object.freeze({
    dataRoot,
    controlPath,
    payloadPath: path.join(controlPath, 'execution-payloads'),
    sessionPath: path.join(controlPath, 'ledger-service-sessions'),
    applicationStatePath: path.join(stateRoot, 'application-state'),
    tableName: SEA_EXECUTION_LEDGER_TABLE,
  });
}

/**
 * How observer reads of control stores were served, printed at the end so a
 * run shows that packaged hosts answered.
 */
export const observerControlReads = {
  hosted: 0,
  directWithoutHost: 0,
  directWhilePaused: 0,
  // Application-state reads beside a live, unpaused holder. That store has
  // no read host, so these still open it under its writer (lmdb-js #370).
  applicationStateBesideHolder: 0,
  // The same reads by code path; see assertApplicationStateResidual.
  applicationStateBesideHolderByPath: {
    readyProof: 0,
    fixture: 0,
  },
};

/**
 * Ceilings for the declared residual: reads of the application-state store
 * beside a live holder, by the code path that makes them. The verifier's
 * scenarios are fixed, so these counts are fixed per platform:
 * - readyProof: one per READY observation of a live resident (every
 *   resident boot that reaches READY, plus the explicit post-recovery
 *   checks); Linux adds the schedule-restart proof's boots;
 * - fixture: crash-matrix and recovery readbacks of receipts and
 *   destinations taken while a SEA process still holds the store.
 * A larger count means a new read beside a writer, which must be reviewed,
 * not absorbed. Remove the residual by hosting the application-state store
 * (follow-up to PR #182); then these ceilings become zero.
 */
const APPLICATION_STATE_RESIDUAL_CEILING = Object.freeze({
  // macOS: 11 READY observations (measured on 73505cf1 and after); Linux adds
  // the schedule-restart proof's two resident boots.
  readyProof: process.platform === 'linux' ? 13 : 11,
  // One application-state readback by the crash-matrix fixture while a
  // live, unpaused SEA process holds that store. A holder that is merely
  // exiting is waited out first (installed-store-open.js unhostedGraceMs);
  // without that wait this count varied with timing (2 on one hosted run).
  fixture: 1,
});

/** @returns {void} - Fails the verification when the residual grows. */
export function assertApplicationStateResidual() {
  const { applicationStateBesideHolderByPath: byPath } = observerControlReads;
  for (const path of /** @type {const} */ (['readyProof', 'fixture'])) {
    assert.ok(
      byPath[path] <= APPLICATION_STATE_RESIDUAL_CEILING[path],
      `Application-state reads beside a live holder from ${path} grew to ${byPath[path]} (ceiling ${APPLICATION_STATE_RESIDUAL_CEILING[path]}; all paths: ${JSON.stringify(byPath)}). Route the new read, or review and raise the ceiling with its reason.`,
    );
  }
}

/**
 * Open an installed store under its holder lock (installed-store-open.js),
 * with this verifier's paused processes and read counter.
 * @param {{default: (options: Record<string, any>) => Record<string, any>}} adapterModule - Installed LMDB adapter.
 * @param {string} storePath - Store path.
 * @param {boolean} readOnly - Access mode.
 * @param {{unhostedStore?: boolean}} [options] - The store has no read host.
 * @returns {Promise<Record<string, any>>} - Open DB client.
 */
export async function openInstalledStore(
  adapterModule,
  storePath,
  readOnly,
  options = {},
) {
  return await openInstalledStoreUnderLock(adapterModule, storePath, readOnly, {
    isPausedHere: isSeaProcessPausedByInspector,
    ...(options.unhostedStore === true ? { unhostedStore: true } : {}),
    onUnhostedRead: () => {
      observerControlReads.applicationStateBesideHolder += 1;
      observerControlReads.applicationStateBesideHolderByPath.fixture += 1;
    },
  });
}

/**
 * Read the installed package's control store the way an operator command
 * does: through its live host when a SEA process hosts it, so the observer
 * never opens and closes the store under a writer (lmdb-js #370), and
 * directly only when no process holds it. A host that does not answer fails
 * the read; it is never bypassed.
 *
 * The one exception is a host this verifier itself holds at a debugger
 * breakpoint. It cannot answer, so routing to it would deadlock the
 * verifier against its own pause, and it cannot write while stopped, so a
 * direct read cannot race its writes. Only that store is read directly;
 * a store hosted by another, running process still goes through its host.
 * @param {string} installedPackageRoot - Installed tarball root.
 * @param {string} controlPath - Control store path.
 * @returns {Promise<(read: (db: Record<string, any>) => Promise<any>) => Promise<any>>} - Control reader.
 */
export async function createInstalledControlReader(
  installedPackageRoot,
  controlPath,
) {
  const [adapterModule, hostModule] = await Promise.all(
    [
      ['src', 'storage', 'adapters', 'lmdb.js'],
      ['src', 'storage', 'local-store-host.js'],
    ].map(
      async (segments) =>
        await import(
          pathToFileURL(path.join(installedPackageRoot, ...segments)).href
        ),
    ),
  );
  return async (read) => {
    const endpoint = await hostModule.findLocalStoreHost({
      storePath: controlPath,
    });
    const hostPid = Number(/-(\d+)-[0-9a-f]+\.sock$/.exec(endpoint ?? '')?.[1]);
    const hostPausedHere =
      Number.isSafeInteger(hostPid) && isSeaProcessPausedByInspector(hostPid);
    const hosted = hostPausedHere
      ? undefined
      : await hostModule.connectLocalStoreHost({ storePath: controlPath });
    if (hosted) {
      try {
        const value = await read(hosted);
        observerControlReads.hosted += 1;
        return value;
      } finally {
        await hosted.close();
      }
    }
    const direct = await openInstalledStore(adapterModule, controlPath, true);
    try {
      const value = await read(direct);
      if (hostPausedHere) observerControlReads.directWhilePaused += 1;
      else observerControlReads.directWithoutHost += 1;
      return value;
    } finally {
      await direct.close();
    }
  };
}

/**
 * @typedef {{
 *   serviceId: string,
 *   getSessionEndpoint: (sessionId: string, sessionRoot: string) => string,
 *   read: () => Promise<Record<string, any> | null>,
 *   readOwnership: () => Promise<Record<string, any> | null>,
 *   assertReady: (snapshot: Record<string, any> | null) => Promise<Readonly<Record<string, any>>>
 * }} InstalledLedgerLifecycleObserver
 */

/**
 * Load a host-side durable lifecycle reader from the installed tarball. The
 * observer is intentionally not part of the clean process environment; it
 * only reads the control and separate application stores written by the copied
 * standalone SEA. Live READY observations also require the exact adopted pin.
 * @param {{installedPackageRoot: string, controlPath: string, applicationStatePath: string, tableName: string, appId: string}} options - Observer inputs.
 * @returns {Promise<InstalledLedgerLifecycleObserver>} - Lifecycle observer.
 */
export async function createInstalledLedgerLifecycleObserver(options) {
  const lifecycleModule = await import(
    pathToFileURL(
      path.join(
        options.installedPackageRoot,
        'src',
        'ledger',
        'ledger-service-lifecycle.js',
      ),
    ).href
  );
  const localSessionModule = await import(
    pathToFileURL(
      path.join(
        options.installedPackageRoot,
        'src',
        'storage',
        'local-service-session.js',
      ),
    ).href
  );
  const withControl = await createInstalledControlReader(
    options.installedPackageRoot,
    options.controlPath,
  );
  const serviceId = lifecycleModule.createLedgerServiceId({
    appId: options.appId,
  });
  const readinessProof = await createPackageSeaApplicationStateReadinessProof(
    options,
    {
      // The application-state store has no read host; this proof reads it
      // beside the live READY resident.
      onUnhostedRead: () => {
        observerControlReads.applicationStateBesideHolder += 1;
        observerControlReads.applicationStateBesideHolderByPath.readyProof += 1;
      },
    },
  );
  return {
    serviceId,
    assertReady: readinessProof.assertReady,
    getSessionEndpoint: (sessionId, sessionRoot) =>
      localSessionModule.getLocalServiceSessionEndpoint({
        serviceId,
        sessionId,
        sessionRoot,
      }),
    read: async () =>
      await withControl(
        async (db) =>
          await lifecycleModule
            .createLedgerServiceLifecycle({ db, tableName: options.tableName })
            .get({ serviceId }),
      ),
    readOwnership: async () =>
      await withControl(
        async (db) =>
          await lifecycleModule
            .createLedgerServiceOwnership({ db, tableName: options.tableName })
            .getOwnership({ serviceId }),
      ),
  };
}

/**
 * Load the installed schedule-control identity and read paths without exposing
 * Node to the relocated SEA. This host observer derives the same sealed
 * workflow and schedule identities as the packaged resident, then performs
 * read-only LMDB observations after the SEA has created the control volume.
 * @param {{installedPackageRoot: string, controlPath: string, tableName: string, appId: string, revisionId: string, manifest: Record<string, any>, scheduleId: string}} options - Exact scheduled-artifact inputs.
 * @returns {Promise<{scheduleId: string, workflowId: string, planId: string, definitionId: string, occurrenceIdentity: (scheduledAt: number) => Readonly<{scheduledAt: number, occurrenceId: string, runId: string}>, readCursor: () => Promise<Record<string, any> | null>, readOccurrence: (occurrenceId: string) => Promise<Record<string, any> | null>}>} - Read-only schedule observer.
 */
export async function createInstalledScheduleControlObserver(options) {
  const installedModule = async (/** @type {string} */ relativePath) =>
    await import(
      pathToFileURL(path.join(options.installedPackageRoot, relativePath)).href
    );
  const [
    scheduleControlModule,
    scheduleOccurrenceModule,
    workflowHostModule,
    workflowContractModule,
  ] = await Promise.all([
    installedModule('src/ledger/schedule-control.js'),
    installedModule('src/ledger/records/schedule-occurrence.js'),
    installedModule('src/execution/durable-workflow-host.js'),
    installedModule('src/ledger/records/workflow-execution-contract.js'),
  ]);
  const scheduleDefinition = options.manifest.schedules?.[options.scheduleId];
  if (!scheduleDefinition) {
    throw new Error(
      `Installed schedule observer cannot find ${options.scheduleId}.`,
    );
  }
  const workflowId = scheduleDefinition.workflow;
  const workflow = workflowHostModule.resolveManifestWorkflowStartBinding({
    identity: {
      appId: options.appId,
      revisionId: options.revisionId,
      manifest: options.manifest,
    },
    workflowId,
  });
  const definitionId = scheduleOccurrenceModule.createScheduleDefinitionId({
    appId: options.appId,
    revisionId: options.revisionId,
    scheduleId: options.scheduleId,
    planId: workflow.planId,
    definition: scheduleDefinition,
  });
  const withControl = await createInstalledControlReader(
    options.installedPackageRoot,
    options.controlPath,
  );
  const withScheduleControl = async (
    /** @type {(control: Record<string, any>) => Promise<Record<string, any> | null>} */ observe,
  ) =>
    await withControl(
      async (db) =>
        await observe(
          scheduleControlModule.createScheduleControl({
            db,
            tableName: options.tableName,
          }),
        ),
    );
  return Object.freeze({
    scheduleId: options.scheduleId,
    workflowId,
    planId: workflow.planId,
    definitionId,
    occurrenceIdentity: (scheduledAt) => {
      const occurrenceId = scheduleOccurrenceModule.createScheduleOccurrenceId({
        appId: options.appId,
        scheduleId: options.scheduleId,
        scheduledAt,
      });
      return Object.freeze({
        scheduledAt,
        occurrenceId,
        runId: workflowContractModule.createWorkflowRunId({
          appId: options.appId,
          idempotencyKey: occurrenceId,
        }),
      });
    },
    readCursor: async () =>
      await withScheduleControl(async (control) =>
        control.getCursor({
          appId: options.appId,
          scheduleId: options.scheduleId,
        }),
      ),
    readOccurrence: async (occurrenceId) =>
      await withScheduleControl(async (control) =>
        control.getOccurrence({ occurrenceId }),
      ),
  });
}
