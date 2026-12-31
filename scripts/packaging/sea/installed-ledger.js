import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  openInstalledStore,
  createInstalledControlReader,
} from './installed-store.js';

/**
 * @typedef {{
 *   payloadStoreId: string,
 *   createDestinationEffectId: (appId: string, runId: string, effectId: string) => string,
 *   createRunId: (appId: string, idempotencyKey: string) => string,
 *   createWorkflowRunId: (appId: string, idempotencyKey: string) => string,
 *   createCompletedWorkflowEvidence: (runId: string, result: unknown) => Promise<Record<string, any>>,
 *   listReadyWork: (appId: string, revisionId: string, observedAt?: number) => Promise<Record<string, any>[]>,
 *   createClaimedRun: (appId: string, idempotencyKey: string) => Promise<string>,
 *   createApplicationStateRecoveryBatchRun: (appId: string, idempotencyKey: string, effectSpecs: {effectId: string, state: 'PENDING'|'STARTED_RECEIPT'|'STARTED_ABSENT'|'TERMINAL'}[], fixtureOptions?: {actor?: {kind: string, id: string}}) => Promise<{runId: string, attemptId: string, storeId: string, payloadStoreId: string, effects: {effectId: string, initialStatus: string, destinationEffectId: string, requestKey: string, receiptPresent: boolean, recoveryAction?: string, recoveredStatus?: string}[], secrets: string[]}>,
 *   materializeApplicationStateReceipt: (appId: string, runId: string, effectId: string) => Promise<Readonly<Record<string, any>>>,
 *   readApplicationStateDestination: (appId: string, destinationEffectId: string, logicalKey: string) => Promise<{receipt: Record<string, any> | null, resolution: Record<string, any> | null, business: Record<string, any> | null}>,
 *   readApplicationStateReceipt: (appId: string, destinationEffectId: string) => Promise<Record<string, any> | null>,
 *   readApplicationStateReceipts: (appId: string, destinationEffectIds: string[]) => Promise<Map<string, Record<string, any> | null>>,
 *   writeApplicationStateExternalValue: (appId: string, logicalKey: string, value: Record<string, any>, suffix: string, expectedStoreId: string) => Promise<{destinationEffectId: string, value: Record<string, any>, outcome: Record<string, any>}>,
 *   readExecutionPayload: (reference: Record<string, any>) => Promise<any>,
 *   readManagedEffectDelivery: (runId: string, effectId: string) => Promise<Record<string, any> | null>,
 *   readRawLedgerRunRows: (runId: string) => Promise<Record<string, any>[]>,
 *   listRunDirectory: (appId: string) => Promise<Record<string, any>[]>,
 *   readCoordinatorAuthority: (appId: string) => Promise<Record<string, any> | null>,
 *   readSuccessorIdentity: (appId: string, successorId: string) => Promise<Record<string, any> | null>,
 *   readRun: (runId: string) => Promise<Record<string, any> | null>,
 *   createManagedEffectSuccessorAuthorization: (options: Record<string, any>) => Record<string, any>,
 *   encodeCanonicalJsonPayload: (value: unknown) => Buffer,
 *   createExecutionPayloadReference: (options: {bytes: Buffer, payloadSchema: string, storeId: string}) => Record<string, any>,
 *   ApplicationStateAdapterDescriptor: Record<string, any>,
 *   ApplicationStateReconciliationVerifierDescriptor: Record<string, any>,
 *   AttemptStatus: Record<string, string>,
 *   EffectStatus: Record<string, string>,
 *   InvocationStatus: Record<string, string>,
 *   RunStatus: Record<string, string>
 * }} InstalledExecutionLedgerFixture
 */

/**
 * Load the installed ledger implementation used to seed and observe exact-run
 * operator fixtures. The moved SEA still performs every operation under test;
 * this host helper only prepares independently verifiable durable state.
 * @param {{installedPackageRoot: string, controlPath: string, tableName: string, payloadPath: string, applicationStatePath: string, revisionId: string}} options - Installed-package fixture inputs.
 * @returns {Promise<InstalledExecutionLedgerFixture>} - Exact-run fixture API.
 */
export async function createInstalledExecutionLedgerFixture(options) {
  const installedModule = async (/** @type {string} */ relativePath) =>
    await import(
      pathToFileURL(path.join(options.installedPackageRoot, relativePath)).href
    );
  const [
    adapterModule,
    ledgerModule,
    payloadModule,
    manualModule,
    dbConfigModule,
    applicationStateTableModule,
    ledgerContractModule,
    applicationStateEffectModule,
    builtinCatalogModule,
    dbBaseModule,
    runDirectoryModule,
    contentIdModule,
    successorContractModule,
    executionPayloadModule,
    recordKeyModule,
    workflowContractModule,
    activityProtocolModule,
    ledgerStoreModule,
  ] = await Promise.all([
    installedModule('src/storage/adapters/lmdb.js'),
    installedModule('src/ledger/execution-ledger.js'),
    installedModule('src/storage/payloads/local.js'),
    installedModule('src/execution/manual-ledger-run.js'),
    installedModule('src/storage/db.js'),
    installedModule('src/ledger/destinations/application-state.js'),
    installedModule('src/ledger/records/execution-ledger-contract.js'),
    installedModule('src/ledger/destinations/application-state-effect.js'),
    installedModule('src/execution/builtin-catalog.js'),
    installedModule('src/storage/base.js'),
    installedModule('src/ledger/records/run-directory.js'),
    installedModule('src/contracts/content-id.js'),
    installedModule('src/ledger/records/managed-effect-successor-contract.js'),
    installedModule('src/contracts/execution-payload.js'),
    installedModule('src/ledger/records/record-key.js'),
    installedModule('src/ledger/records/workflow-execution-contract.js'),
    installedModule('src/contracts/activity-protocol.js'),
    installedModule('src/service/execution-ledger-store.js'),
  ]);
  const payloadStoreId = `payload-${createHash('sha256')
    .update(path.resolve(options.payloadPath), 'utf8')
    .digest('hex')
    .slice(0, 55)}`;
  const createPayloadStore = () =>
    payloadModule.createLocalExecutionPayloadStore({
      path: options.payloadPath,
      storeId: payloadStoreId,
    });

  // Fixture reads go where an operator's would: through the live host of
  // the control store, or directly under the holder lock when nobody holds
  // it (createInstalledControlReader). Fixture writes do what service
  // activation does: through a live holder's writable host connection, or
  // directly under the exclusive holder lock when nobody holds the store.
  // Either way the verifier never opens and closes the store under a writer.
  const withControl = await createInstalledControlReader(
    options.installedPackageRoot,
    options.controlPath,
  );
  const hostModule = await installedModule('src/storage/local-store-host.js');
  /** @returns {Record<string, any>} - Write client, resolved on first use. */
  const openRoutedWriter = () => {
    /** @type {Promise<Record<string, any>> | undefined} */
    let current;
    const resolveCurrent = () =>
      (current ??= (async () =>
        (await hostModule.connectLocalStoreHost({
          storePath: options.controlPath,
          writable: true,
        })) ??
        (await openInstalledStore(
          adapterModule,
          options.controlPath,
          false,
        )))());
    /**
     * @param {string} method - DB method.
     * @returns {(params: any) => Promise<any>} - Call on the resolved client.
     */
    const call = (method) => async (params) =>
      await (await resolveCurrent())[method](params);
    return dbBaseModule.brandDBClient(
      {
        get: call('get'),
        query: call('query'),
        queryPage: call('queryPage'),
        put: call('put'),
        update: call('update'),
        remove: call('remove'),
        batchWrite: call('batchWrite'),
        transactionWrite: call('transactionWrite'),
        close: async () => {
          const pending = current;
          current = undefined;
          if (pending) await (await pending).close?.();
        },
      },
      dbBaseModule.DB_ADAPTER_NAMES.LMDB,
    );
  };
  /**
   * @param {string} method - Read method.
   * @returns {(params: any) => Promise<any>} - One routed read.
   */
  const routedRead = (method) => async (params) =>
    await withControl(async (db) => await db[method](params));
  /** @returns {Promise<never>} - Always refuses. */
  const readOnlyRefusal = async () => {
    throw new Error('LMDB client is read-only.');
  };
  const openLedger = (/** @type {boolean} */ readOnly) => {
    const db = readOnly
      ? dbBaseModule.brandDBClient(
          {
            get: routedRead('get'),
            query: routedRead('query'),
            queryPage: routedRead('queryPage'),
            put: readOnlyRefusal,
            update: readOnlyRefusal,
            remove: readOnlyRefusal,
            batchWrite: readOnlyRefusal,
            transactionWrite: readOnlyRefusal,
            close: async () => undefined,
          },
          dbBaseModule.DB_ADAPTER_NAMES.LMDB,
        )
      : openRoutedWriter();
    return {
      db,
      ledger: ledgerModule.createExecutionLedger({
        db,
        tableName: options.tableName,
        payloadStore: createPayloadStore(),
        effectEvidenceVerifiers: [
          ...applicationStateEffectModule.APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
        ],
      }),
    };
  };

  /**
   * Give trusted destination setup its own fresh control-authority lifetime.
   * This deliberately refuses a live authority instead of borrowing its token
   * or taking it over. The unbound fixture ledger preserves historical
   * epoch-zero seed coordinates; destination catalogs receive the acquired
   * token and use the same adoption and write fences as production.
   * @template T
   * @param {string} appId - Exact fixture application.
   * @param {(authority: Readonly<Record<string, any>>, ledger: Record<string, any>) => Promise<T>} handler - Isolated trusted setup using the installed runtime's validated authority snapshot.
   * @returns {Promise<T>} - Setup result after authority release.
   */
  async function withFixtureDestinationAuthority(appId, handler) {
    const { db, ledger } = openLedger(false);
    try {
      return await ledgerStoreModule.withExecutionLedgerCoordinatorAuthority({
        appId,
        coordinatorId: `sea-fixture:${randomUUID()}`,
        ledger,
        context: { db, tableName: options.tableName, readOnly: false },
        handler: async (_boundLedger, authority) =>
          await handler(authority, ledger),
      });
    } finally {
      await db.close();
    }
  }

  const createRunId = (appId, idempotencyKey) =>
    manualModule.createManualLedgerRunId({ appId, idempotencyKey });
  const createWorkflowRunId = (appId, idempotencyKey) =>
    workflowContractModule.createWorkflowRunId({ appId, idempotencyKey });
  const seedClaimedRun = async (
    /** @type {Record<string, any>} */ ledger,
    /** @type {{appId: string, idempotencyKey: string, inputSecret: string, callerSecret: string, fencingToken: string, actor?: {kind: string, id: string}}} */ seed,
  ) => {
    const actor = seed.actor || { kind: 'local', id: 'sea-verifier' };
    const runId = createRunId(seed.appId, seed.idempotencyKey);
    const created = await ledger.createManualRun({
      runId,
      appId: seed.appId,
      revisionId: options.revisionId,
      invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
      activityId: 'greet',
      input: { credential: seed.inputSecret },
      callerMetadata: { credential: seed.callerSecret },
      transitionId: 'create',
      actor,
    });
    const claimed = await ledger.claimInvocation({
      runId,
      invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
      fencingToken: seed.fencingToken,
      expectedGeneration: 0,
      expectedVersion: created.run.version,
      transitionId: 'claim:1',
      actor,
    });
    return { runId, claimed };
  };
  const readApplicationStateReceipts = async (
    /** @type {string} */ appId,
    /** @type {string[]} */ destinationEffectIds,
  ) => {
    // Read beside a crash-matrix process this verifier may hold paused.
    const applicationDb = await openInstalledStore(
      adapterModule,
      options.applicationStatePath,
      true,
      { unhostedStore: true },
    );
    try {
      const catalog =
        await builtinCatalogModule.createBuiltinManagedEffectRecoveryCatalog({
          db: applicationDb,
          appId,
          adapterName: 'lmdb',
        });
      const receipts = new Map();
      for (const destinationEffectId of destinationEffectIds) {
        receipts.set(
          destinationEffectId,
          await catalog.readReceipt(destinationEffectId),
        );
      }
      return receipts;
    } finally {
      await applicationDb.close();
    }
  };
  const writeApplicationStateExternalValue = async (
    /** @type {string} */ appId,
    /** @type {string} */ logicalKey,
    /** @type {Record<string, any>} */ value,
    /** @type {string} */ suffix,
    /** @type {string} */ expectedStoreId,
  ) => {
    const identity = {
      runId: `sea-external-run-${suffix}`,
      invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
      attemptId: `sea-external-attempt-${suffix}`,
      effectId: `sea-external-effect-${suffix}`,
    };
    const request = {
      protocol: 'wharfie.activity',
      protocolVersion: 1,
      type: 'effect-request',
      attemptId: identity.attemptId,
      sequence: 1,
      effectId: identity.effectId,
      capability: 'application-state',
      operation: 'put-if-absent',
      input: { key: logicalKey, value },
      requestedReplayProperties: ['idempotent', 'transactional'],
    };
    return await withFixtureDestinationAuthority(appId, async (authority) => {
      const applicationDb = await dbConfigModule.createApplicationStateDBClient(
        'lmdb',
        { path: options.applicationStatePath },
      );
      try {
        const catalog =
          await builtinCatalogModule.createBuiltinManagedEffectCatalog({
            db: applicationDb,
            appId,
            adapterName: 'lmdb',
            coordinatorAuthority: authority,
            expectedStoreId,
          });
        const adapter = catalog.resolve(request);
        const destinationEffectId =
          ledgerContractModule.createManagedEffectDestinationId({
            appId,
            runId: identity.runId,
            invocationId: identity.invocationId,
            effectId: identity.effectId,
          });
        const outcome = await adapter.execute({
          destinationEffectId,
          destination: adapter.destination,
          identity,
          request,
        });
        return {
          destinationEffectId,
          value: JSON.parse(JSON.stringify(value)),
          outcome: JSON.parse(JSON.stringify(outcome)),
        };
      } finally {
        await applicationDb.close();
      }
    });
  };
  const readRawLedgerRunRows = async (/** @type {string} */ runId) => {
    const { db } = openLedger(true);
    try {
      const rows = [];
      let startAfter;
      do {
        const page = await db.queryPage({
          tableName: options.tableName,
          consistentRead: true,
          keyConditions: [
            {
              keyType: dbBaseModule.KEY_TYPE.PRIMARY,
              conditionType: dbBaseModule.CONDITION_TYPE.EQUALS,
              propertyName: 'run_id',
              propertyValue: runId,
            },
            {
              keyType: dbBaseModule.KEY_TYPE.SORT,
              conditionType: dbBaseModule.CONDITION_TYPE.BEGINS_WITH,
              propertyName: 'sort_key',
              propertyValue: recordKeyModule.EXECUTION_LEDGER_SORT_KEY_PREFIX,
            },
          ],
          limit: 100,
          ...(startAfter === undefined ? {} : { startAfter }),
        });
        rows.push(...page.items);
        startAfter = page.nextStartAfter;
      } while (startAfter !== undefined);
      return rows;
    } finally {
      await db.close();
    }
  };
  const listRunDirectory = async (/** @type {string} */ appId) => {
    const { db, ledger } = openLedger(true);
    try {
      const items = [];
      let cursor;
      do {
        const page = await ledger.listRuns({
          appId,
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return items;
    } finally {
      await db.close();
    }
  };
  const [coordinatorAuthorityModule, coordinatorCommandModule] =
    await Promise.all([
      installedModule('src/ledger/coordinator-authority.js'),
      installedModule('src/operator/coordinator-authority-command.js'),
    ]);
  /**
   * The coordinator authority exactly as `wharfie coordinator inspect`
   * reports it. A public command cannot read a store that a paused direct
   * writer holds (it waits, then refuses, naming that process), so the
   * verifier reads it itself while it holds such a process paused.
   * @param {string} appId - Exact fixture application.
   * @returns {Promise<Record<string, any> | null>} - Observed authority.
   */
  const readCoordinatorAuthority = async (appId) => {
    const { db } = openLedger(true);
    try {
      const snapshot = await coordinatorAuthorityModule
        .createCoordinatorAuthority({ db, tableName: options.tableName })
        .get({ appId });
      return coordinatorCommandModule.createCoordinatorAuthorityInspectionDocument(
        appId,
        snapshot,
      ).observedAuthority;
    } finally {
      await db.close();
    }
  };
  const readSuccessorIdentity = async (
    /** @type {string} */ appId,
    /** @type {string} */ successorId,
  ) => {
    const { db } = openLedger(true);
    try {
      const scope = runDirectoryModule.createExecutionLedgerRunDirectoryScope({
        appId,
      });
      const sortKey = `successor-identity/v1/${contentIdModule.createCanonicalJsonSha256Id(
        {
          domain: 'wharfie:managed-effect-successor-public-id:v1',
          prefix: 'wsu',
          value: successorId,
          valuePath: 'managed effect successor public identity',
        },
      )}`;
      return (
        (await db.get({
          tableName: options.tableName,
          keyName: 'run_id',
          keyValue: scope.directoryId,
          sortKeyName: 'sort_key',
          sortKeyValue: sortKey,
          consistentRead: true,
        })) || null
      );
    } finally {
      await db.close();
    }
  };
  const listReadyWork = async (
    /** @type {string} */ appId,
    /** @type {string} */ revisionId,
    /** @type {number | undefined} */ observedAt = undefined,
  ) => {
    const { db, ledger } = openLedger(true);
    try {
      const items = [];
      let cursor;
      do {
        const page = await ledger.listReadyWork({
          appId,
          revisionId,
          limit: 100,
          ...(observedAt === undefined ? {} : { observedAt }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return items;
    } finally {
      await db.close();
    }
  };
  const createCompletedWorkflowEvidence = async (
    /** @type {string} */ runId,
    /** @type {unknown} */ result,
  ) => {
    const beforeRun = await (async () => {
      const { db, ledger } = openLedger(true);
      try {
        return await ledger.rebuildRun(runId);
      } finally {
        await db.close();
      }
    })();
    assert.ok(beforeRun, `Workflow evidence run is unavailable: ${runId}`);
    const startedEvents = beforeRun.events.filter(
      (/** @type {Record<string, any>} */ event) =>
        event.type === 'workflow-activity-started',
    );
    assert.equal(
      startedEvents.length,
      1,
      'Workflow evidence fixture requires one exact STARTED event.',
    );
    const startedEvent = startedEvents[0];
    const claimEvent = beforeRun.events[startedEvent.sequence - 2];
    const startedAttempt = startedEvent.payload?.attempt;
    const claimCursor = claimEvent?.payload?.workflowCursor;
    assert.equal(claimEvent?.type, 'workflow-activity-claimed');
    assert.ok(startedAttempt && claimCursor);
    const beforeReady = await listReadyWork(
      beforeRun.run.appId,
      beforeRun.run.revisionId,
    );
    const beforeRows = await readRawLedgerRunRows(runId);
    const { db, ledger } = openLedger(true);
    /** @type {Record<string, any> | undefined} */
    let replay;
    try {
      replay = await ledger.markWorkflowActivityStarted({
        runId,
        invocationId: startedAttempt.invocationId,
        cursor: {
          version: claimCursor.version,
          continuationId: claimCursor.continuationId,
          stepId: claimCursor.stepId,
          stepIndex: claimCursor.stepIndex,
        },
        attemptId: startedAttempt.attemptId,
        fencingToken: startedAttempt.fencingToken,
        generation: startedAttempt.generation,
        expectedVersion: startedEvent.payload.run.version - 1,
        transitionId: startedEvent.transition_id,
        actor: startedEvent.actor,
        coordinatorEpoch: startedAttempt.coordinatorEpoch,
        observedAt: startedEvent.observed_at,
      });
    } finally {
      await db.close();
    }
    assert.ok(replay, 'STARTED receipt replay returned no durable receipt.');
    assert.equal(replay.applied, false);
    assert.equal(replay.dispatchAuthorized, false);
    assert.deepEqual(
      await (async () => {
        const { db: readDb, ledger: readLedger } = openLedger(true);
        try {
          return await readLedger.rebuildRun(runId);
        } finally {
          await readDb.close();
        }
      })(),
      beforeRun,
      'STARTED receipt replay changed workflow state.',
    );
    assert.deepEqual(
      await listReadyWork(beforeRun.run.appId, beforeRun.run.revisionId),
      beforeReady,
      'STARTED receipt replay changed workflow ready work.',
    );
    assert.deepEqual(
      await readRawLedgerRunRows(runId),
      beforeRows,
      'STARTED receipt replay changed physical workflow rows.',
    );
    const transcript =
      new activityProtocolModule.ActivityProtocolTranscriptValidator();
    const acceptedStart = transcript.acceptHostFrame(replay.startFrame);
    const terminal = transcript.acceptComponentFrame({
      protocol: activityProtocolModule.ACTIVITY_PROTOCOL_NAME,
      protocolVersion: activityProtocolModule.ACTIVITY_PROTOCOL_VERSION,
      type: 'completed',
      attemptId: acceptedStart.attemptId,
      sequence: 1,
      result,
    });
    return {
      status: terminal.type,
      start: acceptedStart,
      terminal,
      frames: [acceptedStart, terminal],
      transcript: transcript.snapshot(),
    };
  };
  return {
    payloadStoreId,
    createDestinationEffectId: (appId, runId, effectId) =>
      ledgerContractModule.createManagedEffectDestinationId({
        appId,
        runId,
        invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
        effectId,
      }),
    createRunId,
    createWorkflowRunId,
    createCompletedWorkflowEvidence,
    listReadyWork,
    createClaimedRun: async (appId, idempotencyKey) => {
      const { db, ledger } = openLedger(false);
      try {
        const seeded = await seedClaimedRun(ledger, {
          appId,
          idempotencyKey,
          inputSecret: 'sea-input-secret',
          callerSecret: 'sea-caller-secret',
          fencingToken: 'sea-fencing-secret',
        });
        return seeded.runId;
      } finally {
        await db.close();
      }
    },
    createApplicationStateRecoveryBatchRun: async (
      appId,
      idempotencyKey,
      effectSpecs,
      fixtureOptions = {},
    ) => {
      assert.ok(effectSpecs.length > 0);
      const actor = fixtureOptions.actor || {
        kind: 'local',
        id: 'sea-verifier',
      };
      const inputSecret = `sea-effect-input-secret-${idempotencyKey}`;
      const callerSecret = `sea-effect-caller-secret-${idempotencyKey}`;
      const fencingToken = `sea-effect-fencing-secret-${idempotencyKey}`;
      const secrets = [inputSecret, callerSecret, fencingToken];
      return await withFixtureDestinationAuthority(
        appId,
        async (authority, ledger) => {
          const applicationDb =
            await dbConfigModule.createApplicationStateDBClient('lmdb', {
              path: options.applicationStatePath,
            });
          try {
            const catalog =
              await builtinCatalogModule.createBuiltinManagedEffectCatalog({
                db: applicationDb,
                appId,
                adapterName: 'lmdb',
                coordinatorAuthority: authority,
              });
            const seeded = await seedClaimedRun(ledger, {
              appId,
              idempotencyKey,
              inputSecret,
              callerSecret,
              fencingToken,
              actor,
            });
            const started = await ledger.markAttemptStarted({
              runId: seeded.runId,
              invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
              attemptId: seeded.claimed.attempt.attemptId,
              fencingToken,
              generation: seeded.claimed.attempt.generation,
              expectedVersion: seeded.claimed.run.version,
              transitionId: `start:${seeded.claimed.attempt.attemptId}`,
              actor,
            });
            let currentRun = started.run;
            const effects = [];
            for (const [index, spec] of effectSpecs.entries()) {
              assert.match(spec.effectId, /^[A-Za-z0-9-]+$/);
              assert.ok(
                [
                  'PENDING',
                  'STARTED_RECEIPT',
                  'STARTED_ABSENT',
                  'TERMINAL',
                ].includes(spec.state),
              );
              const stateSecret = `sea-application-state-secret-${spec.effectId}`;
              const requestKey = `sea-recovery-key-${spec.effectId}`;
              secrets.push(stateSecret);
              const request = {
                protocol: 'wharfie.activity',
                protocolVersion: 1,
                type: 'effect-request',
                attemptId: started.attempt.attemptId,
                sequence: index + 1,
                effectId: spec.effectId,
                capability: 'application-state',
                operation: 'put-if-absent',
                input: {
                  key: requestKey,
                  value: { credential: stateSecret },
                },
                requestedReplayProperties: ['idempotent', 'transactional'],
              };
              const adapter = catalog.resolve(request);
              const requested = await ledger.recordManagedEffectRequest({
                runId: seeded.runId,
                invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
                attemptId: started.attempt.attemptId,
                fencingToken,
                generation: started.attempt.generation,
                expectedVersion: currentRun.version,
                transitionId: `effect-request:${spec.effectId}`,
                request,
                adapter: adapter.descriptor,
                destination: adapter.destination,
                verifier: adapter.verifier,
                substantiatedReplayProperties:
                  adapter.substantiatedReplayProperties,
                actor,
              });
              currentRun = requested.run;
              let effect = requested.effect;
              let receiptPresent = false;
              if (spec.state !== 'PENDING') {
                const effectStarted = await ledger.markManagedEffectStarted({
                  runId: seeded.runId,
                  invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
                  attemptId: started.attempt.attemptId,
                  effectId: spec.effectId,
                  fencingToken,
                  generation: started.attempt.generation,
                  expectedVersion: currentRun.version,
                  expectedEffectVersion: effect.version,
                  transitionId: `effect-start:${spec.effectId}`,
                  actor,
                });
                currentRun = effectStarted.run;
                effect = effectStarted.effect;
                if (spec.state !== 'STARTED_ABSENT') {
                  const outcome = await adapter.execute({
                    destinationEffectId: effect.destinationEffectId,
                    destination: adapter.destination,
                    identity: {
                      runId: seeded.runId,
                      invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
                      attemptId: started.attempt.attemptId,
                      effectId: spec.effectId,
                    },
                    request,
                  });
                  receiptPresent = true;
                  if (spec.state === 'TERMINAL') {
                    const committed = await ledger.commitManagedEffectOutcome({
                      runId: seeded.runId,
                      invocationId: manualModule.MANUAL_LEDGER_INVOCATION_ID,
                      attemptId: started.attempt.attemptId,
                      effectId: spec.effectId,
                      fencingToken,
                      generation: started.attempt.generation,
                      expectedVersion: currentRun.version,
                      expectedEffectVersion: effect.version,
                      transitionId: `effect-outcome:${spec.effectId}`,
                      outcome,
                      actor,
                    });
                    currentRun = committed.run;
                    effect = committed.effect;
                  }
                }
              }
              effects.push({
                effectId: spec.effectId,
                initialStatus: effect.status,
                destinationEffectId: effect.destinationEffectId,
                requestKey,
                receiptPresent,
                ...(spec.state === 'PENDING'
                  ? {
                      recoveryAction: 'cancelled-before-start',
                      recoveredStatus: ledgerModule.EffectStatus.CANCELLED,
                    }
                  : spec.state === 'STARTED_RECEIPT'
                    ? {
                        recoveryAction: 'outcome-recovered',
                        recoveredStatus: ledgerModule.EffectStatus.COMPLETED,
                      }
                    : spec.state === 'STARTED_ABSENT'
                      ? {
                          recoveryAction: 'outcome-uncertain',
                          recoveredStatus: ledgerModule.EffectStatus.UNCERTAIN,
                        }
                      : {}),
              });
            }
            return {
              runId: seeded.runId,
              attemptId: started.attempt.attemptId,
              storeId: catalog.storeId,
              payloadStoreId,
              effects,
              secrets,
            };
          } finally {
            await applicationDb.close();
          }
        },
      );
    },
    readApplicationStateReceipt: async (appId, destinationEffectId) =>
      (await readApplicationStateReceipts(appId, [destinationEffectId])).get(
        destinationEffectId,
      ) || null,
    writeApplicationStateExternalValue,
    materializeApplicationStateReceipt: async (appId, runId, effectId) => {
      const { db, ledger } = openLedger(true);
      let delivery;
      try {
        delivery = await ledger.readManagedEffectDelivery(
          runId,
          manualModule.MANUAL_LEDGER_INVOCATION_ID,
          effectId,
        );
      } finally {
        await db.close();
      }
      if (
        !delivery ||
        delivery.effect.status !== ledgerModule.EffectStatus.UNCERTAIN
      ) {
        throw new Error(
          `Late application-state receipt requires one retained UNCERTAIN effect: ${effectId}.`,
        );
      }
      assert.equal(delivery.effect.destination.configuration.namespace, appId);
      const request = {
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        type: 'effect-request',
        attemptId: delivery.effect.requestedBy.attemptId,
        sequence: delivery.effect.requestedBy.protocolSequence,
        effectId: delivery.effect.effectId,
        capability: delivery.request.capability,
        operation: delivery.request.operation,
        input: delivery.request.input,
        requestedReplayProperties: delivery.request.requestedReplayProperties,
      };
      return await withFixtureDestinationAuthority(appId, async (authority) => {
        const applicationDb =
          await dbConfigModule.createApplicationStateDBClient('lmdb', {
            path: options.applicationStatePath,
          });
        try {
          const catalog =
            await builtinCatalogModule.createBuiltinManagedEffectCatalog({
              db: applicationDb,
              appId,
              adapterName: 'lmdb',
              coordinatorAuthority: authority,
              expectedStoreId:
                delivery.effect.destination.configuration.storeId,
            });
          const adapter = catalog.resolve(request);
          assert.deepEqual(adapter.destination, delivery.effect.destination);
          return await adapter.execute({
            destinationEffectId: delivery.effect.destinationEffectId,
            destination: delivery.effect.destination,
            identity: {
              runId,
              invocationId: delivery.effect.invocationId,
              attemptId: delivery.effect.startedBy.attemptId,
              effectId,
            },
            request,
          });
        } finally {
          await applicationDb.close();
        }
      });
    },
    readApplicationStateDestination: async (
      appId,
      destinationEffectId,
      logicalKey,
    ) => {
      // Read beside a crash-matrix process this verifier may hold paused.
      const applicationDb = await openInstalledStore(
        adapterModule,
        options.applicationStatePath,
        true,
        { unhostedStore: true },
      );
      try {
        const catalog =
          await builtinCatalogModule.createBuiltinManagedEffectRecoveryCatalog({
            db: applicationDb,
            appId,
            adapterName: 'lmdb',
          });
        const table = applicationStateTableModule.createApplicationStateTable({
          db: applicationDb,
          tableName: dbConfigModule.APPLICATION_STATE_TABLE_NAME,
        });
        const receipt = await catalog.readReceipt(destinationEffectId);
        const businessKey =
          applicationStateTableModule.createApplicationStateBusinessKey(
            appId,
            logicalKey,
          );
        const business = await table.readBusinessByPhysicalKey(
          businessKey.resourceId,
          businessKey.sortKey,
        );
        const resolution =
          await table.readNotAppliedResolution(destinationEffectId);
        return { receipt, resolution, business };
      } finally {
        await applicationDb.close();
      }
    },
    readApplicationStateReceipts,
    readExecutionPayload: async (reference) =>
      await createPayloadStore().readJson(reference),
    readManagedEffectDelivery: async (runId, effectId) => {
      const { db, ledger } = openLedger(true);
      try {
        return await ledger.readManagedEffectDelivery(
          runId,
          manualModule.MANUAL_LEDGER_INVOCATION_ID,
          effectId,
        );
      } finally {
        await db.close();
      }
    },
    readRawLedgerRunRows,
    listRunDirectory,
    readCoordinatorAuthority,
    readSuccessorIdentity,
    readRun: async (runId) => {
      const { db, ledger } = openLedger(true);
      try {
        return await ledger.rebuildRun(runId);
      } finally {
        await db.close();
      }
    },
    createManagedEffectSuccessorAuthorization:
      successorContractModule.createManagedEffectSuccessorAuthorization,
    encodeCanonicalJsonPayload:
      executionPayloadModule.encodeCanonicalJsonPayload,
    createExecutionPayloadReference:
      executionPayloadModule.createExecutionPayloadReference,
    ApplicationStateAdapterDescriptor:
      applicationStateEffectModule.APPLICATION_STATE_ADAPTER_DESCRIPTOR,
    ApplicationStateReconciliationVerifierDescriptor:
      applicationStateEffectModule.APPLICATION_STATE_RECONCILIATION_VERIFIER_DESCRIPTOR,
    AttemptStatus: ledgerModule.AttemptStatus,
    EffectStatus: ledgerModule.EffectStatus,
    InvocationStatus: ledgerModule.InvocationStatus,
    RunStatus: ledgerModule.RunStatus,
  };
}
