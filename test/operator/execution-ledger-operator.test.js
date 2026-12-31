/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { describe, expect, it, jest } from '@jest/globals';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import createLMDB from '../../src/storage/adapters/lmdb.js';
import createVanillaDB from '../../src/storage/adapters/vanilla.js';
import {
  APPLICATION_STATE_TABLE_NAME,
  createApplicationStateDBClient,
  resolveExecutionPayloadStoreId,
} from '../../src/storage/db.js';
import {
  AttemptStatus,
  EffectStatus,
  ExecutionLedgerTransitionConflictError,
  InvocationStatus,
  RunStatus,
  createExecutionLedger,
} from '../../src/ledger/execution-ledger.js';
import {
  CoordinatorAuthorityConflictError,
  CoordinatorAuthorityStatus,
  createCoordinatorAuthority,
  createCoordinatorAuthorityToken,
} from '../../src/ledger/coordinator-authority.js';
import {
  APPLICATION_STATE_KEY_NAME,
  APPLICATION_STATE_SORT_KEY_NAME,
  createApplicationStateTable,
} from '../../src/ledger/destinations/application-state.js';
import {
  createApplicationStateCoordinatorAuthorityKey,
  createApplicationStateCoordinatorAuthorityRecord,
} from '../../src/ledger/destinations/application-state-authority.js';
import { createApplicationStateReadinessStore } from '../../src/ledger/destinations/application-state-readiness.js';
import {
  createLedgerServiceId,
  createLedgerServiceOwnership,
} from '../../src/ledger/ledger-service-lifecycle.js';
import {
  WorkflowCursorDisposition,
  createWorkflowRunId,
} from '../../src/ledger/records/workflow-execution-contract.js';
import { createLocalExecutionPayloadStore } from '../../src/storage/payloads/local.js';
import {
  APPLICATION_STATE_ADAPTER_DESCRIPTOR,
  APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
} from '../../src/ledger/destinations/application-state-effect.js';
import {
  createBuiltinManagedEffectCatalog,
  createBuiltinManagedEffectReconciliationCatalog,
} from '../../src/execution/builtin-catalog.js';
import { executeManagedEffectSuccessorRun } from '../../src/execution/managed-effect-successor.js';
import {
  MANUAL_LEDGER_INVOCATION_ID,
  createManualLedgerRunId,
  reconcileManualLedgerActivity,
} from '../../src/execution/manual-ledger-run.js';
import { ActivityProtocolTranscriptValidator } from '../../src/contracts/activity-protocol.js';
import { prepareApplicationStateReadiness } from '../../src/application-state/application-state-readiness.js';
import {
  ExecutionLedgerOperatorScopeError,
  inspectExecutionLedgerRun,
} from '../../src/operator/operations/inspection.js';
import { EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES } from '../../src/operator/operations/reconciliation-input.js';
import { cancelExecutionLedgerRun } from '../../src/operator/operations/cancellation.js';
import { readExecutionLedgerReconciliationEvidenceFile } from '../../src/operator/reconciliation-evidence.js';
import {
  reconcileExecutionLedgerEffect,
  reconcileUncertainManagedEffectAtOperatorBoundary,
} from '../../src/operator/operations/effect-reconciliation.js';
import { reconcileExecutionLedgerRun } from '../../src/operator/operations/run-reconciliation.js';
import { recoverExecutionLedgerRun } from '../../src/operator/operations/recovery.js';
import { recoverStoppedManagedEffectsAtOperatorBoundary } from '../../src/execution/stopped-effect-recovery.js';
import { retryExecutionLedgerEffect } from '../../src/operator/operations/successor-retry.js';
import { withExecutionLedger } from '../../src/service/execution-ledger-store.js';
import {
  createExecutionLedgerEffectReconciliationOperatorView,
  createExecutionLedgerEffectSuccessorOperatorView,
  createExecutionLedgerOperatorView,
  createExecutionLedgerRecoveryOperatorView,
} from '../../src/operator/execution-ledger-view.js';

const RUN_REVISION_ID = `wrv1_${'A'.repeat(43)}`;
const OPERATOR_REVISION_ID = `wrv1_${'B'.repeat(43)}`;

/** @typedef {{adapterName: 'vanilla', controlPath: string, tableName: string, payloadPath: string, payloadStoreId: string, sessionPath: string}} OperatorConfiguration */

/**
 * @param {string} root
 * @param {string} tableName
 * @returns {Readonly<OperatorConfiguration>}
 */
function createConfiguration(root, tableName) {
  const payloadPath = path.join(root, 'execution-payloads');
  return Object.freeze({
    adapterName: 'vanilla',
    controlPath: root,
    tableName,
    payloadPath,
    payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
    sessionPath: path.join(root, 'ledger-service-sessions'),
  });
}

/**
 * @param {string} root
 * @param {string} tableName
 */
function createLmdbConfiguration(root, tableName) {
  const controlPath = path.join(root, 'control');
  const payloadPath = path.join(root, 'execution-payloads');
  return Object.freeze({
    adapterName: /** @type {const} */ ('lmdb'),
    controlPath,
    tableName,
    payloadPath,
    payloadStoreId: resolveExecutionPayloadStoreId(payloadPath),
    sessionPath: path.join(root, 'ledger-service-sessions'),
  });
}

/**
 * @param {ReturnType<typeof createLmdbConfiguration>} configuration
 * @param {{readOnly?: boolean}} [options]
 */
function createLmdbLedger(configuration, options = {}) {
  const db = createLMDB({ path: configuration.controlPath, ...options });
  return {
    db,
    ledger: createExecutionLedger({
      db,
      tableName: configuration.tableName,
      payloadStore: createLocalExecutionPayloadStore({
        path: configuration.payloadPath,
        storeId: configuration.payloadStoreId,
      }),
      effectEvidenceVerifiers: [...APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS],
    }),
  };
}

/** @param {string} attemptId @param {string} effectId @param {number} sequence */
function applicationStateEffectRequest(attemptId, effectId, sequence) {
  return {
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId,
    sequence,
    effectId,
    capability: 'application-state',
    operation: 'put-if-absent',
    input: {
      key: `key-${effectId}`,
      value: { credential: `state-secret-${effectId}` },
    },
    requestedReplayProperties: ['idempotent', 'transactional'],
  };
}

/**
 * @param {string} root
 * @param {{effectStates?: Array<'PENDING'|'STARTED'>, commitReceipt?: boolean, receiptIndexes?: number[], overridePendingContract?: boolean, overrideStartedContract?: boolean}} [options]
 */
async function seedApplicationStateRecoveryRun(root, options = {}) {
  const appId = 'application-state-recovery-operator';
  const configuration = createLmdbConfiguration(
    root,
    'operator-application-state-recovery',
  );
  const applicationStateConfiguration = Object.freeze({
    adapterName: /** @type {const} */ ('lmdb'),
    storePath: path.join(root, 'application-state'),
    tableName: APPLICATION_STATE_TABLE_NAME,
  });
  const { db, ledger } = createLmdbLedger(configuration);
  const applicationDb = await createApplicationStateDBClient('lmdb', {
    path: applicationStateConfiguration.storePath,
  });
  try {
    const catalog = await createBuiltinManagedEffectCatalog({
      db: applicationDb,
      appId,
      adapterName: 'lmdb',
    });
    const runId = createManualLedgerRunId({
      appId,
      idempotencyKey: `recover-${options.effectStates?.join('-') || 'started'}-${
        options.commitReceipt === true ? 'receipt' : 'absent'
      }`,
    });
    await ledger.createManualRun({
      runId,
      appId,
      revisionId: RUN_REVISION_ID,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      activityId: 'work',
      input: { credential: 'input-secret' },
      callerMetadata: { credential: 'caller-secret' },
      transitionId: 'create',
    });
    const claimed = await ledger.claimInvocation({
      runId,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      fencingToken: 'recovery-fence-secret',
      expectedGeneration: 0,
      expectedVersion: 1,
      transitionId: 'claim:1',
    });
    const started = await ledger.markAttemptStarted({
      runId,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      attemptId: claimed.attempt.attemptId,
      fencingToken: claimed.attempt.fencingToken,
      generation: claimed.attempt.generation,
      expectedVersion: claimed.run.version,
      transitionId: `start:${claimed.attempt.attemptId}`,
    });

    const effectStates = options.effectStates || ['STARTED'];
    /** @type {string[]} */
    const effectIds = [];
    for (let index = 0; index < effectStates.length; index += 1) {
      const effectId =
        index === 0 ? 'remember-value' : `remember-value-${index + 1}`;
      effectIds.push(effectId);
      const request = applicationStateEffectRequest(
        started.attempt.attemptId,
        effectId,
        index + 1,
      );
      const adapter = catalog.resolve(request);
      const beforeRequest = await ledger.rebuildRun(runId);
      if (!beforeRequest) throw new Error('Expected seeded recovery run.');
      const requested = await ledger.recordManagedEffectRequest({
        runId,
        invocationId: MANUAL_LEDGER_INVOCATION_ID,
        attemptId: started.attempt.attemptId,
        fencingToken: started.attempt.fencingToken,
        generation: started.attempt.generation,
        expectedVersion: beforeRequest.run.version,
        transitionId: `request:${effectId}`,
        request,
        adapter:
          (options.overridePendingContract &&
            effectStates[index] === 'PENDING') ||
          (options.overrideStartedContract && effectStates[index] === 'STARTED')
            ? { id: 'unsupported-managed-adapter', version: 7 }
            : adapter.descriptor,
        destination:
          options.overridePendingContract && effectStates[index] === 'PENDING'
            ? {
                kind: 'unsupported-store',
                version: 3,
                bindingId: 'foreign',
                configuration: { provider: 'unavailable' },
              }
            : adapter.destination,
        verifier: adapter.verifier,
        substantiatedReplayProperties: adapter.substantiatedReplayProperties,
      });
      if (effectStates[index] === 'STARTED') {
        const effectStarted = await ledger.markManagedEffectStarted({
          runId,
          invocationId: MANUAL_LEDGER_INVOCATION_ID,
          attemptId: started.attempt.attemptId,
          effectId,
          fencingToken: started.attempt.fencingToken,
          generation: started.attempt.generation,
          expectedVersion: requested.run.version,
          expectedEffectVersion: requested.effect.version,
          transitionId: `effect-start:${effectId}`,
        });
        const receiptIndexes =
          options.receiptIndexes || (options.commitReceipt === true ? [0] : []);
        if (receiptIndexes.includes(index)) {
          await adapter.execute({
            destinationEffectId: effectStarted.effect.destinationEffectId,
            destination: adapter.destination,
            identity: {
              runId,
              invocationId: MANUAL_LEDGER_INVOCATION_ID,
              attemptId: started.attempt.attemptId,
              effectId,
            },
            request,
          });
        }
      }
    }
    return {
      appId,
      runId,
      effectIds,
      storeId: catalog.storeId,
      configuration,
      applicationStateConfiguration,
    };
  } finally {
    await applicationDb.close();
    await db.close();
  }
}

/**
 * @param {ReturnType<typeof createLmdbConfiguration>} configuration
 * @param {string} runId
 */
async function readLmdbRun(configuration, runId) {
  const { db, ledger } = createLmdbLedger(configuration, { readOnly: true });
  try {
    return await ledger.rebuildRun(runId);
  } finally {
    await db.close();
  }
}

/** @param {Awaited<ReturnType<typeof seedApplicationStateRecoveryRun>>} fixture */
async function readApplicationStateAuthority(fixture) {
  const db = await createApplicationStateDBClient('lmdb', {
    path: fixture.applicationStateConfiguration.storePath,
    readOnly: true,
  });
  try {
    return await createApplicationStateTable({
      db,
      tableName: fixture.applicationStateConfiguration.tableName,
    }).readCoordinatorAuthority({
      storeId: fixture.storeId,
      namespace: fixture.appId,
    });
  } finally {
    await db.close();
  }
}

/** @param {Awaited<ReturnType<typeof seedApplicationStateRecoveryRun>>} fixture */
async function seedApplicationStateReadiness(fixture) {
  const { db, ledger } = createLmdbLedger(fixture.configuration);
  const authorityStore = createCoordinatorAuthority({
    db,
    tableName: fixture.configuration.tableName,
  });
  const acquired = await authorityStore.acquire({
    appId: fixture.appId,
    coordinatorId: 'operator-readiness-seed',
    requestId: 'operator-readiness-seed-acquire',
  });
  const authority = createCoordinatorAuthorityToken(acquired.authority);
  try {
    const readiness = await prepareApplicationStateReadiness({
      ledger: ledger.bindCoordinatorAuthority(authority),
      appId: fixture.appId,
      controlContext: {
        db,
        tableName: fixture.configuration.tableName,
        adapterName: 'lmdb',
        controlPath: fixture.configuration.controlPath,
      },
      configuration: fixture.applicationStateConfiguration,
    });
    await authorityStore.release({
      authority,
      requestId: 'operator-readiness-seed-release',
    });
    return { readiness, authority };
  } finally {
    await db.close();
  }
}

/** @param {Awaited<ReturnType<typeof seedApplicationStateRecoveryRun>>} fixture */
async function readApplicationStateReadiness(fixture) {
  const { db } = createLmdbLedger(fixture.configuration, { readOnly: true });
  try {
    return await createApplicationStateReadinessStore({
      db,
      tableName: fixture.configuration.tableName,
    }).get({ appId: fixture.appId });
  } finally {
    await db.close();
  }
}

/** @param {Awaited<ReturnType<typeof seedApplicationStateRecoveryRun>>} fixture @param {Readonly<Record<string, any>> | null} barrier */
async function replaceApplicationStateAuthority(fixture, barrier) {
  const db = await createApplicationStateDBClient('lmdb', {
    path: fixture.applicationStateConfiguration.storePath,
  });
  try {
    const key = createApplicationStateCoordinatorAuthorityKey(fixture.appId);
    if (barrier === null) {
      await db.remove({
        tableName: fixture.applicationStateConfiguration.tableName,
        keyName: APPLICATION_STATE_KEY_NAME,
        keyValue: key.resourceId,
        sortKeyName: APPLICATION_STATE_SORT_KEY_NAME,
        sortKeyValue: key.sortKey,
      });
    } else {
      await db.put({
        tableName: fixture.applicationStateConfiguration.tableName,
        keyName: APPLICATION_STATE_KEY_NAME,
        sortKeyName: APPLICATION_STATE_SORT_KEY_NAME,
        record: barrier,
      });
    }
  } finally {
    await db.close();
  }
}

/** @param {Record<string, any>} cursor */
function workflowCursorGuard(cursor) {
  return {
    version: cursor.version,
    continuationId: cursor.continuationId,
    stepId: cursor.stepId,
    stepIndex: cursor.stepIndex,
  };
}

/**
 * @param {string} root
 * @param {OperatorConfiguration} configuration
 * @param {{readOnly?: boolean}} [options]
 */
function createLedger(root, configuration, options = {}) {
  const db = createVanillaDB({ path: root, ...options });
  return {
    db,
    ledger: createExecutionLedger({
      db,
      tableName: configuration.tableName,
      payloadStore: createLocalExecutionPayloadStore({
        path: configuration.payloadPath,
        storeId: configuration.payloadStoreId,
      }),
    }),
  };
}

/**
 * @param {string} root
 * @param {OperatorConfiguration} configuration
 * @param {string} appId
 * @param {string} key
 */
async function seedClaimedRun(root, configuration, appId, key) {
  const { db, ledger } = createLedger(root, configuration);
  const runId = createManualLedgerRunId({ appId, idempotencyKey: key });
  try {
    await ledger.createManualRun({
      runId,
      appId,
      revisionId: RUN_REVISION_ID,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      activityId: 'work',
      input: { credential: 'input-secret' },
      callerMetadata: { credential: 'caller-secret' },
      transitionId: 'create',
      actor: { kind: 'local', id: 'test' },
    });
    await ledger.claimInvocation({
      runId,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      fencingToken: 'fence-secret',
      expectedGeneration: 0,
      expectedVersion: 1,
      transitionId: 'claim:1',
      actor: { kind: 'local', id: 'test' },
    });
    return runId;
  } finally {
    await db.close();
  }
}

/**
 * @param {string} root
 * @param {OperatorConfiguration} configuration
 * @param {string} runId
 */
async function readRun(root, configuration, runId) {
  const { db, ledger } = createLedger(root, configuration, { readOnly: true });
  try {
    return await ledger.rebuildRun(runId);
  } finally {
    await db.close();
  }
}

/**
 * @param {OperatorConfiguration | ReturnType<typeof createLmdbConfiguration>} configuration
 * @param {string} appId
 */
async function readOperatorAuthorityState(configuration, appId) {
  return await withExecutionLedger(
    async (_ledger, context) => ({
      authority: await createCoordinatorAuthority({
        db: context.db,
        tableName: context.tableName,
      }).get({ appId }),
      ownership: await createLedgerServiceOwnership({
        db: context.db,
        tableName: context.tableName,
      }).getOwnership({ serviceId: createLedgerServiceId({ appId }) }),
    }),
    { configuration, readOnly: true },
  );
}

/**
 * @param {OperatorConfiguration | ReturnType<typeof createLmdbConfiguration>} configuration
 * @param {string} appId
 */
async function acquireRetainedOperatorAuthority(configuration, appId) {
  return await withExecutionLedger(
    async (_ledger, context) => {
      const result = await createCoordinatorAuthority({
        db: context.db,
        tableName: context.tableName,
      }).acquire({
        appId,
        coordinatorId: 'retained-operator-predecessor',
        requestId: 'retained-operator-predecessor-acquire',
      });
      return result.authority;
    },
    { configuration },
  );
}

describe('shared execution-ledger operator boundary', () => {
  it('reads only a bounded regular JSON evidence file', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-evidence-file-'),
    );
    const evidenceFile = path.join(root, 'evidence.json');
    const oversizedFile = path.join(root, 'oversized.json');
    try {
      const evidence = {
        protocol: 'wharfie.activity',
        transcript: { terminal: 'completed' },
      };
      writeFileSync(evidenceFile, JSON.stringify(evidence), 'utf8');
      await expect(
        readExecutionLedgerReconciliationEvidenceFile(evidenceFile),
      ).resolves.toEqual(evidence);

      writeFileSync(evidenceFile, '{not-json', 'utf8');
      await expect(
        readExecutionLedgerReconciliationEvidenceFile(evidenceFile),
      ).rejects.toThrow(/valid UTF-8 JSON evidence/i);

      writeFileSync(oversizedFile, '', 'utf8');
      truncateSync(
        oversizedFile,
        EXECUTION_LEDGER_RECONCILIATION_EVIDENCE_FILE_MAX_BYTES + 1,
      );
      await expect(
        readExecutionLedgerReconciliationEvidenceFile(oversizedFile),
      ).rejects.toThrow(/must not exceed/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('projects only bounded host observations and keeps legacy or malformed transport facts unknown', () => {
    const diagnostic = {
      schemaVersion: 1,
      category: 'worker-exit',
      stage: 'execution',
      startFrame: 'sent',
      terminalFrame: 'none',
      exitClass: 'nonzero',
      elapsedMs: 42,
    };
    const secret = 'private-transport-sentinel';
    const candidates = [
      { ...diagnostic, stack: secret, cause: { stdout: secret }, path: secret },
      undefined,
      { ...diagnostic, schemaVersion: 2 },
      { ...diagnostic, category: secret },
      { ...diagnostic, stage: secret },
      { ...diagnostic, startFrame: secret },
      { ...diagnostic, terminalFrame: secret },
      { ...diagnostic, exitClass: secret },
      { ...diagnostic, termination: secret },
      { ...diagnostic, elapsedMs: -1 },
      { ...diagnostic, elapsedMs: Number.MAX_SAFE_INTEGER + 1 },
    ];
    const view = createExecutionLedgerOperatorView({
      run: { status: 'BLOCKED', trigger: { kind: 'manual' } },
      invocations: [],
      events: [],
      attempts: candidates.map((value) => ({
        status: 'ABANDONED',
        startedAt: 0,
        abandonment: {
          kind: 'local-attempt-uncertain',
          phase: 'runtime-dispatch',
          error: { code: 'activity-attempt-transport-failed', message: secret },
          diagnostic: value,
        },
      })),
    });
    expect(view.attempts[0].diagnostic).toEqual(diagnostic);
    for (const attempt of view.attempts.slice(1)) {
      expect(attempt.diagnostic).toEqual({
        schemaVersion: 1,
        category: 'transport-unknown',
        startFrame: 'unknown',
        terminalFrame: 'unknown',
      });
    }
    expect(JSON.stringify(view)).not.toContain(secret);
  });

  it('exposes cancellation ordering while redacting its reason', () => {
    const requestedAt = 1_700_000_000_000;
    const view = createExecutionLedgerOperatorView({
      run: {
        runId: 'run-with-cancellation',
        appId: 'application-a',
        revisionId: RUN_REVISION_ID,
        trigger: { kind: 'manual' },
        status: 'RUNNING',
        version: 4,
        lastSequence: 4,
        createdAt: requestedAt - 3,
        updatedAt: requestedAt,
        cancellationRequest: {
          requestId: 'cancel-request-1',
          requestedAt,
          actor: { kind: 'local', id: 'operator' },
          reason: {
            code: 'operator-cancel-requested',
            name: 'CancellationRequested',
            message: 'reason-secret',
            details: { credential: 'reason-details-secret' },
          },
        },
      },
      invocations: [],
      attempts: [],
      events: [
        {
          sequence: 4,
          type: 'manual-cancellation-requested',
          observed_at: requestedAt,
          actor: { kind: 'local', id: 'operator' },
          fence: { coordinatorEpoch: 0, invocationGeneration: 1 },
        },
      ],
    });

    expect(view).toMatchObject({
      schemaVersion: 8,
      run: {
        cancellationRequest: {
          requestId: 'cancel-request-1',
          requestedAt,
        },
      },
      history: [{ type: 'manual-cancellation-requested' }],
    });
    expect(view.history[0]).toEqual({
      sequence: 4,
      type: 'manual-cancellation-requested',
      observedAt: requestedAt,
      actor: { kind: 'local', id: 'operator' },
    });
    expect(JSON.stringify(view)).not.toContain('reason-secret');
    expect(JSON.stringify(view)).not.toContain('reason-details-secret');
  });

  it('exposes exact workflow position while redacting payload and fence authority', () => {
    const view = createExecutionLedgerOperatorView({
      run: {
        runId: 'workflow-run',
        appId: 'application-a',
        revisionId: RUN_REVISION_ID,
        trigger: {
          kind: 'workflow',
          workflowId: 'main',
          planId: 'plan-1',
          planRef: { payloadId: 'plan-payload-secret' },
          cause: {
            schemaVersion: 1,
            kind: 'schedule',
            scheduleId: 'nightly',
            definitionId: 'wsd_schedule-definition',
            occurrenceId: 'wso_schedule-occurrence',
            scheduledAt: 1_700_000_000_000,
          },
        },
        requestRef: { payloadId: 'start-payload-secret' },
        status: 'BLOCKED',
        version: 4,
        lastSequence: 4,
        createdAt: 1,
        updatedAt: 4,
      },
      workflowCursor: {
        runId: 'workflow-run',
        appId: 'application-a',
        revisionId: RUN_REVISION_ID,
        workflowId: 'main',
        planId: 'plan-1',
        planRef: { payloadId: 'plan-payload-secret' },
        startRef: { payloadId: 'start-payload-secret' },
        stepId: 'second',
        stepIndex: 1,
        continuationId: 'continuation-2',
        invocationId: 'invocation-2',
        disposition: 'ACTIVITY_UNCERTAIN',
        outputs: [
          {
            stepId: 'first',
            stepIndex: 0,
            outputRef: { payloadId: 'output-payload-secret' },
          },
        ],
        version: 4,
        lastSequence: 4,
        createdAt: 1,
        updatedAt: 4,
      },
      invocations: [
        {
          invocationId: 'invocation-2',
          activityId: 'second-activity',
          requestRef: { payloadId: 'activity-input-secret' },
          status: 'UNCERTAIN',
          generation: 1,
          version: 4,
          lastSequence: 4,
          createdAt: 2,
          updatedAt: 4,
          uncertainty: { message: 'uncertainty-reason-secret' },
          workflow: {
            workflowId: 'main',
            planId: 'plan-1',
            continuationId: 'continuation-2',
            stepId: 'second',
            stepIndex: 1,
          },
        },
      ],
      attempts: [
        {
          invocationId: 'invocation-2',
          attemptId: 'attempt-1',
          status: 'ABANDONED',
          generation: 1,
          version: 2,
          fencingToken: 'fencing-token-secret',
          claimedAt: 2,
          updatedAt: 4,
          lastSequence: 4,
        },
      ],
      effects: [],
      events: [
        {
          sequence: 4,
          type: 'workflow-activity-became-uncertain',
          observed_at: 4,
          actor: { kind: 'resident', id: 'worker' },
          payload: { evidence: 'event-payload-secret' },
        },
      ],
    });

    expect(view).toMatchObject({
      schemaVersion: 8,
      run: {
        trigger: {
          kind: 'workflow',
          workflowId: 'main',
          planId: 'plan-1',
          cause: {
            schemaVersion: 1,
            kind: 'schedule',
            scheduleId: 'nightly',
            definitionId: 'wsd_schedule-definition',
            occurrenceId: 'wso_schedule-occurrence',
            scheduledAt: 1_700_000_000_000,
          },
        },
      },
      workflowCursor: {
        runId: 'workflow-run',
        workflowId: 'main',
        planId: 'plan-1',
        stepId: 'second',
        stepIndex: 1,
        continuationId: 'continuation-2',
        invocationId: 'invocation-2',
        disposition: 'ACTIVITY_UNCERTAIN',
        outputs: [{ stepId: 'first', stepIndex: 0 }],
      },
      invocations: [
        {
          workflow: {
            workflowId: 'main',
            planId: 'plan-1',
            continuationId: 'continuation-2',
            stepId: 'second',
            stepIndex: 1,
          },
        },
      ],
    });
    const serialized = JSON.stringify(view);
    for (const secret of [
      'plan-payload-secret',
      'start-payload-secret',
      'output-payload-secret',
      'activity-input-secret',
      'uncertainty-reason-secret',
      'fencing-token-secret',
      'event-payload-secret',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('exposes timer and signal lifecycle without payload references or values', () => {
    const view = createExecutionLedgerOperatorView({
      run: {
        runId: 'workflow-signal-run',
        appId: 'application-a',
        revisionId: RUN_REVISION_ID,
        trigger: { kind: 'workflow', workflowId: 'main', planId: 'plan-1' },
        status: 'RUNNING',
        version: 3,
        lastSequence: 3,
        createdAt: 1,
        updatedAt: 3,
      },
      workflowCursor: {
        runId: 'workflow-signal-run',
        appId: 'application-a',
        revisionId: RUN_REVISION_ID,
        workflowId: 'main',
        planId: 'plan-1',
        signalWaitId: 'signal-wait-1',
        continuationId: 'continuation-2',
        stepId: 'approval',
        stepIndex: 1,
        disposition: 'SIGNAL_WAITING',
        outputs: [
          {
            stepId: 'pause',
            stepIndex: 0,
            outputRef: { payloadId: 'private-timer-output' },
          },
        ],
        version: 3,
        lastSequence: 3,
        createdAt: 1,
        updatedAt: 3,
      },
      invocations: [],
      attempts: [],
      effects: [],
      timers: [
        {
          timerId: 'timer-1',
          workflowId: 'main',
          planId: 'plan-1',
          continuationId: 'continuation-1',
          stepId: 'pause',
          stepIndex: 0,
          status: 'FIRED',
          scheduledAt: 1,
          dueAt: 2,
          firedAt: 2,
          outputRef: { payloadId: 'private-timer-output' },
          version: 2,
          lastSequence: 2,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      signalWaits: [
        {
          signalWaitId: 'signal-wait-1',
          workflowId: 'main',
          planId: 'plan-1',
          continuationId: 'continuation-2',
          stepId: 'approval',
          stepIndex: 1,
          signalId: 'approval',
          status: 'WAITING',
          payloadRef: { payloadId: 'private-signal-payload' },
          version: 1,
          lastSequence: 3,
          createdAt: 3,
          updatedAt: 3,
        },
      ],
      signalDeliveries: [
        {
          runId: 'workflow-signal-run',
          deliveryId: 'early-delivery',
          signalId: 'approval',
          status: 'REJECTED',
          rejectionReason: 'early-signal',
          payloadRef: { payloadId: 'private-rejected-payload' },
          actor: { kind: 'operator', id: 'private-actor' },
          version: 1,
          lastSequence: 2,
          observedAt: 2,
        },
      ],
      events: [],
    });

    expect(view).toMatchObject({
      schemaVersion: 8,
      workflowCursor: {
        signalWaitId: 'signal-wait-1',
        disposition: 'SIGNAL_WAITING',
      },
      timers: [{ timerId: 'timer-1', status: 'FIRED', dueAt: 2 }],
      signalWaits: [
        {
          signalWaitId: 'signal-wait-1',
          signalId: 'approval',
          status: 'WAITING',
        },
      ],
      signalDeliveries: [
        {
          deliveryId: 'early-delivery',
          signalId: 'approval',
          status: 'REJECTED',
          rejectionReason: 'early-signal',
        },
      ],
    });
    expect(JSON.stringify(view)).not.toMatch(
      /private-timer-output|private-signal-payload|private-rejected-payload|private-actor|payloadRef/,
    );
  });

  it('rejects cross-app inspection, recovery, and reconciliation before changing the run', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wharfie-operator-scope-'));
    const configuration = createConfiguration(root, 'operator-scope');
    try {
      const runId = await seedClaimedRun(
        root,
        configuration,
        'application-b',
        'cross-app',
      );
      const before = await readRun(root, configuration, runId);

      await expect(
        inspectExecutionLedgerRun({
          runId,
          expectedAppId: 'application-a',
          configuration,
        }),
      ).rejects.toBeInstanceOf(ExecutionLedgerOperatorScopeError);
      await expect(
        recoverExecutionLedgerRun({
          runId,
          expectedAppId: 'application-a',
          configuration,
        }),
      ).rejects.toBeInstanceOf(ExecutionLedgerOperatorScopeError);
      await expect(
        reconcileExecutionLedgerRun({
          runId,
          reconciliationId: 'cross-app-reconciliation',
          evidence: { credential: 'must-not-be-persisted' },
          expectedAppId: 'application-a',
          configuration,
        }),
      ).rejects.toBeInstanceOf(ExecutionLedgerOperatorScopeError);

      const after = await readRun(root, configuration, runId);
      expect(after).toEqual(before);
      expect(after?.attempts).toEqual([
        expect.objectContaining({ status: AttemptStatus.CLAIMED }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets a successor artifact recover an older same-app run without relabelling it', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-revision-'),
    );
    const configuration = createConfiguration(root, 'operator-revision');
    try {
      const runId = await seedClaimedRun(
        root,
        configuration,
        'application-a',
        'older-revision',
      );
      const result = await recoverExecutionLedgerRun({
        runId,
        expectedAppId: 'application-a',
        actor: {
          kind: 'packaged-operator',
          id: OPERATOR_REVISION_ID,
        },
        configuration,
      });

      expect(result).toMatchObject({
        recovery: { action: 'released-unstarted-claim', changed: true },
        view: {
          run: { runId, revisionId: RUN_REVISION_ID },
          attempts: [
            expect.objectContaining({ status: AttemptStatus.ABANDONED }),
          ],
        },
      });
      expect(result?.view.events.at(-1)).toMatchObject({
        actor: {
          kind: 'packaged-operator',
          id: OPERATOR_REVISION_ID,
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses fresh released authority epochs for non-LMDB recovery and its idempotent replay', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-authority-epochs-'),
    );
    const configuration = createConfiguration(
      root,
      'operator-authority-epochs',
    );
    const appId = 'operator-authority-epochs-app';
    try {
      const runId = await seedClaimedRun(root, configuration, appId, 'recover');
      const request = { runId, expectedAppId: appId, configuration };
      const first = await recoverExecutionLedgerRun(request);
      const firstState = await readOperatorAuthorityState(configuration, appId);
      expect(firstState).toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 1 },
        ownership: null,
      });
      expect(firstState.authority?.coordinatorId).toMatch(
        /^wss_[A-Za-z0-9_-]{43}$/u,
      );

      const replay = await recoverExecutionLedgerRun(request);
      const replayState = await readOperatorAuthorityState(
        configuration,
        appId,
      );
      expect(replay?.view).toEqual(first?.view);
      expect(replay?.recovery).toMatchObject({
        changed: false,
        action: 'none',
      });
      expect(replayState).toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 2 },
        ownership: null,
      });
      expect(replayState.authority?.coordinatorId).toMatch(
        /^wss_[A-Za-z0-9_-]{43}$/u,
      );
      expect(replayState.authority?.coordinatorId).not.toBe(
        firstState.authority?.coordinatorId,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cancels an offline runnable workflow and replays without duplicate authority', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-workflow-cancel-'),
    );
    const configuration = createLmdbConfiguration(
      root,
      'operator-workflow-cancel',
    );
    const appId = 'operator-workflow-cancel-app';
    const runId = createWorkflowRunId({
      appId,
      idempotencyKey: 'offline-cancellation',
    });
    try {
      const seeded = createLmdbLedger(configuration);
      try {
        await seeded.ledger.createWorkflowRun({
          runId,
          appId,
          revisionId: RUN_REVISION_ID,
          workflowId: 'cancel-workflow',
          definition: {
            steps: [
              {
                id: 'work',
                kind: 'activity',
                activity: 'work',
                input: { kind: 'workflow-input' },
              },
            ],
          },
          input: {},
          callerMetadata: {},
          transitionId: 'create-workflow-cancel-test',
        });
      } finally {
        await seeded.db.close();
      }

      const request = {
        runId,
        requestId: 'workflow-cancel-request',
        expectedAppId: appId,
        configuration,
      };
      await expect(
        cancelExecutionLedgerRun({
          ...request,
          expectedAppId: 'different-packaged-app',
        }),
      ).rejects.toBeInstanceOf(ExecutionLedgerOperatorScopeError);
      await expect(readLmdbRun(configuration, runId)).resolves.toMatchObject({
        run: { status: RunStatus.RUNNING },
      });
      const first = await cancelExecutionLedgerRun(request);
      expect(first).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId,
        requestId: request.requestId,
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: RunStatus.CANCELLED,
        invocationStatus: InvocationStatus.CANCELLED,
      });
      const firstAuthority = await readOperatorAuthorityState(
        configuration,
        appId,
      );
      expect(firstAuthority).toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 1 },
        ownership: null,
      });
      await expect(cancelExecutionLedgerRun(request)).resolves.toEqual(first);
      await expect(
        cancelExecutionLedgerRun({
          ...request,
          requestId: 'competing-workflow-cancel-request',
        }),
      ).resolves.toEqual({
        ...first,
        requestId: 'competing-workflow-cancel-request',
      });

      const after = await readLmdbRun(configuration, runId);
      expect(after).toMatchObject({
        run: {
          status: RunStatus.CANCELLED,
          cancellationRequest: { requestId: request.requestId },
        },
        workflowCursor: {
          disposition: WorkflowCursorDisposition.CANCELLED,
        },
        invocations: [
          expect.objectContaining({ status: InvocationStatus.CANCELLED }),
        ],
      });
      expect(
        after?.events.filter(
          (/** @type {Record<string, any>} */ event) =>
            event.type === 'workflow-cancellation-requested',
        ),
      ).toHaveLength(1);
      await expect(
        readOperatorAuthorityState(configuration, appId),
      ).resolves.toEqual(firstAuthority);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { id: 'delay', kind: 'timer', delayMs: 60_000 },
    { id: 'approval', kind: 'signal' },
  ])(
    'cancels an offline $kind wait even when its owner cleanup fails after the commit',
    async (wait) => {
      const root = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-operator-wait-cancel-'),
      );
      const configuration = createLmdbConfiguration(
        root,
        'operator-wait-cancel',
      );
      const appId = 'operator-wait-cancel-app';
      const runIds = ['released', 'cleanup-failed'].map((idempotencyKey) =>
        createWorkflowRunId({ appId, idempotencyKey }),
      );
      try {
        const seeded = createLmdbLedger(configuration);
        try {
          for (const runId of runIds) {
            await seeded.ledger.createWorkflowRun({
              runId,
              appId,
              revisionId: RUN_REVISION_ID,
              workflowId: 'waiting-workflow',
              definition: { steps: [wait] },
              input: {},
              callerMetadata: {},
              transitionId: 'create-waiting-workflow',
            });
          }
        } finally {
          await seeded.db.close();
        }

        for (const [index, runId] of runIds.entries()) {
          const request = {
            runId,
            requestId: 'offline-wait-cancel',
            expectedAppId: appId,
            configuration,
          };
          const close = Server.prototype.close;
          // Release the owner endpoint, then report a failure to its caller.
          const cleanup = jest
            .spyOn(Server.prototype, 'close')
            .mockImplementation(
              /** @this {Server} */ function (callback) {
                return close.call(this, (error) =>
                  callback?.(
                    index === 1 ? new Error('endpoint cleanup failed') : error,
                  ),
                );
              },
            );
          let first;
          try {
            first = await cancelExecutionLedgerRun(request);
            expect(cleanup).toHaveBeenCalledTimes(1);
          } finally {
            cleanup.mockRestore();
          }
          expect(first).toEqual({
            schemaVersion: 1,
            kind: 'wharfie.execution-ledger.cancel',
            runId,
            requestId: request.requestId,
            outcome: 'cancellation-requested',
            delivery: 'not-required',
            runStatus: RunStatus.CANCELLED,
            activationKind: wait.kind,
            activationStatus: 'CANCELLED',
          });
          await expect(cancelExecutionLedgerRun(request)).resolves.toEqual(
            first,
          );
          expect((await readLmdbRun(configuration, runId))?.events).toEqual([
            expect.objectContaining({ type: 'workflow-run-created' }),
            expect.objectContaining({
              type: 'workflow-cancellation-requested',
            }),
          ]);
          // Replays never reacquire authority: one epoch per cancelled run.
          await expect(
            readOperatorAuthorityState(configuration, appId),
          ).resolves.toMatchObject({
            authority: {
              status: CoordinatorAuthorityStatus.RELEASED,
              epoch: index + 1,
            },
            ownership: null,
          });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it('fails closed on an active predecessor during offline workflow cancellation and releases local ownership', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-cancel-authority-conflict-'),
    );
    const configuration = createLmdbConfiguration(
      root,
      'operator-cancel-authority-conflict',
    );
    const appId = 'operator-cancel-authority-conflict-app';
    const runId = createWorkflowRunId({
      appId,
      idempotencyKey: 'active-predecessor',
    });
    try {
      const seeded = createLmdbLedger(configuration);
      try {
        await seeded.ledger.createWorkflowRun({
          runId,
          appId,
          revisionId: RUN_REVISION_ID,
          workflowId: 'cancel-workflow',
          definition: {
            steps: [
              {
                id: 'work',
                kind: 'activity',
                activity: 'work',
                input: { kind: 'workflow-input' },
              },
            ],
          },
          input: {},
          callerMetadata: {},
          transitionId: 'create-workflow-cancel-conflict',
        });
      } finally {
        await seeded.db.close();
      }
      const predecessor = await acquireRetainedOperatorAuthority(
        configuration,
        appId,
      );
      const before = await readLmdbRun(configuration, runId);

      await expect(
        cancelExecutionLedgerRun({
          runId,
          requestId: 'blocked-workflow-cancel',
          expectedAppId: appId,
          configuration,
        }),
      ).resolves.toMatchObject({
        outcome: 'owner-unreachable',
        delivery: 'not-delivered',
        runStatus: RunStatus.RUNNING,
      });

      await expect(readLmdbRun(configuration, runId)).resolves.toEqual(before);
      await expect(
        readOperatorAuthorityState(configuration, appId),
      ).resolves.toEqual({ authority: predecessor, ownership: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains cancellation on an uncertain workflow without relabelling its outcome', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-workflow-uncertain-cancel-'),
    );
    const configuration = createLmdbConfiguration(
      root,
      'operator-workflow-uncertain-cancel',
    );
    const appId = 'operator-workflow-uncertain-cancel-app';
    const runId = createWorkflowRunId({
      appId,
      idempotencyKey: 'uncertain-cancellation',
    });
    let abandonedAttempt;
    try {
      const seeded = createLmdbLedger(configuration);
      try {
        const created = await seeded.ledger.createWorkflowRun({
          runId,
          appId,
          revisionId: RUN_REVISION_ID,
          workflowId: 'uncertain-workflow',
          definition: {
            steps: [
              {
                id: 'work',
                kind: 'activity',
                activity: 'work',
                input: { kind: 'workflow-input' },
              },
            ],
          },
          input: {},
          callerMetadata: {},
          transitionId: 'create-uncertain-workflow-cancel-test',
        });
        const claimed = await seeded.ledger.claimWorkflowActivity({
          runId,
          invocationId: created.invocation.invocationId,
          cursor: workflowCursorGuard(created.workflowCursor),
          fencingToken: 'uncertain-workflow-fence',
          expectedGeneration: 0,
          expectedVersion: created.run.version,
          transitionId: 'claim-uncertain-workflow-cancel-test',
        });
        const started = await seeded.ledger.markWorkflowActivityStarted({
          runId,
          invocationId: claimed.invocation.invocationId,
          cursor: workflowCursorGuard(claimed.workflowCursor),
          attemptId: claimed.attempt.attemptId,
          fencingToken: claimed.attempt.fencingToken,
          generation: claimed.attempt.generation,
          expectedVersion: claimed.run.version,
          transitionId: 'start-uncertain-workflow-cancel-test',
        });
        const uncertain =
          await seeded.ledger.markWorkflowActivityAttemptUncertain({
            runId,
            invocationId: started.invocation.invocationId,
            cursor: workflowCursorGuard(started.workflowCursor),
            attemptId: started.attempt.attemptId,
            fencingToken: started.attempt.fencingToken,
            generation: started.attempt.generation,
            expectedVersion: started.run.version,
            transitionId: 'uncertain-workflow-cancel-test',
            reason: { code: 'operator-test-outcome-lost' },
          });
        abandonedAttempt = structuredClone(uncertain.attempt);
      } finally {
        await seeded.db.close();
      }

      const request = {
        runId,
        requestId: 'uncertain-workflow-cancel-request',
        expectedAppId: appId,
        configuration,
      };
      const result = await cancelExecutionLedgerRun(request);
      expect(result).toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId,
        requestId: request.requestId,
        outcome: 'cancellation-requested',
        delivery: 'not-required',
        runStatus: RunStatus.BLOCKED,
        invocationStatus: InvocationStatus.UNCERTAIN,
      });
      await expect(cancelExecutionLedgerRun(request)).resolves.toEqual(result);

      const after = await readLmdbRun(configuration, runId);
      expect(after).toMatchObject({
        run: {
          status: RunStatus.BLOCKED,
          cancellationRequest: { requestId: request.requestId },
        },
        workflowCursor: {
          disposition: WorkflowCursorDisposition.ACTIVITY_UNCERTAIN,
        },
        invocations: [
          expect.objectContaining({
            status: InvocationStatus.UNCERTAIN,
            cancellationRequest: expect.objectContaining({
              requestId: request.requestId,
            }),
          }),
        ],
      });
      expect(after?.attempts).toEqual([abandonedAttempt]);
      expect(
        after?.events.filter(
          (/** @type {Record<string, any>} */ event) =>
            event.type === 'workflow-cancellation-requested',
        ),
      ).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a terminal workflow without acquiring cancellation authority', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-workflow-terminal-cancel-'),
    );
    const configuration = createLmdbConfiguration(
      root,
      'operator-workflow-terminal-cancel',
    );
    const appId = 'operator-workflow-terminal-cancel-app';
    const runId = createWorkflowRunId({
      appId,
      idempotencyKey: 'terminal-cancellation',
    });
    try {
      const seeded = createLmdbLedger(configuration);
      try {
        const created = await seeded.ledger.createWorkflowRun({
          runId,
          appId,
          revisionId: RUN_REVISION_ID,
          workflowId: 'terminal-workflow',
          definition: {
            steps: [
              {
                id: 'work',
                kind: 'activity',
                activity: 'work',
                input: { kind: 'workflow-input' },
              },
            ],
          },
          input: {},
          callerMetadata: {},
          transitionId: 'create-terminal-workflow-cancel-test',
        });
        const claimed = await seeded.ledger.claimWorkflowActivity({
          runId,
          invocationId: created.invocation.invocationId,
          cursor: workflowCursorGuard(created.workflowCursor),
          fencingToken: 'terminal-workflow-fence',
          expectedGeneration: 0,
          expectedVersion: created.run.version,
          transitionId: 'claim-terminal-workflow-cancel-test',
        });
        const started = await seeded.ledger.markWorkflowActivityStarted({
          runId,
          invocationId: claimed.invocation.invocationId,
          cursor: workflowCursorGuard(claimed.workflowCursor),
          attemptId: claimed.attempt.attemptId,
          fencingToken: claimed.attempt.fencingToken,
          generation: claimed.attempt.generation,
          expectedVersion: claimed.run.version,
          transitionId: 'start-terminal-workflow-cancel-test',
        });
        const transcript = new ActivityProtocolTranscriptValidator();
        const acceptedStart = transcript.acceptHostFrame(started.startFrame);
        const terminal = transcript.acceptComponentFrame({
          protocol: 'wharfie.activity',
          protocolVersion: 1,
          type: 'completed',
          attemptId: started.attempt.attemptId,
          sequence: 1,
          result: { ok: true },
        });
        await seeded.ledger.commitVerifiedWorkflowActivityTerminal({
          runId,
          invocationId: started.invocation.invocationId,
          cursor: workflowCursorGuard(started.workflowCursor),
          attemptId: started.attempt.attemptId,
          fencingToken: started.attempt.fencingToken,
          generation: started.attempt.generation,
          expectedVersion: started.run.version,
          transitionId: 'complete-terminal-workflow-cancel-test',
          evidence: {
            status: terminal.type,
            start: acceptedStart,
            terminal,
            frames: [acceptedStart, terminal],
            transcript: transcript.snapshot(),
          },
        });
      } finally {
        await seeded.db.close();
      }

      await expect(
        cancelExecutionLedgerRun({
          runId,
          requestId: 'terminal-workflow-cancel-request',
          expectedAppId: appId,
          configuration,
        }),
      ).resolves.toEqual({
        schemaVersion: 1,
        kind: 'wharfie.execution-ledger.cancel',
        runId,
        requestId: 'terminal-workflow-cancel-request',
        outcome: 'terminal-authoritative',
        delivery: 'not-required',
        runStatus: RunStatus.COMPLETED,
        invocationStatus: InvocationStatus.COMPLETED,
      });
      const after = await readLmdbRun(configuration, runId);
      expect(after?.run).not.toHaveProperty('cancellationRequest');
      expect(after?.events).toHaveLength(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles a PENDING-only set without opening application state', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-pending-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['PENDING'],
        overridePendingContract: true,
      });
      const missingStorePath = path.join(root, 'must-remain-absent');
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      const result = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: Object.freeze({
          ...fixture.applicationStateConfiguration,
          storePath: missingStorePath,
        }),
      });

      expect(existsSync(missingStorePath)).toBe(false);
      if (!result) throw new Error('Expected stopped-effect recovery.');
      expect(
        createExecutionLedgerOperatorView(result.view).attempts[0].diagnostic,
      ).toEqual({
        schemaVersion: 1,
        category: 'operator-recovery-after-start',
        startFrame: 'unknown',
        terminalFrame: 'unknown',
      });
      expect(result).toMatchObject({
        recovery: {
          action: 'settled-managed-effect-set',
          changed: true,
          managedEffects: [
            {
              effectId: fixture.effectIds[0],
              action: 'cancelled-before-start',
              status: EffectStatus.CANCELLED,
            },
          ],
        },
        view: {
          run: { status: RunStatus.BLOCKED },
          invocations: [
            expect.objectContaining({ status: InvocationStatus.UNCERTAIN }),
          ],
          attempts: [
            expect.objectContaining({ status: AttemptStatus.ABANDONED }),
          ],
          effects: [
            expect.objectContaining({ status: EffectStatus.CANCELLED }),
          ],
        },
      });
      expect(result?.view.events).toHaveLength(
        (before?.events.length || 0) + 1,
      );
      expect(result?.view.events.at(-1)).toMatchObject({
        type: 'attempt-became-uncertain',
        actor: { kind: 'local', id: 'cli' },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('reports a competing stopped-effect settlement as generic authoritative state', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-competing-settlement-'),
    );
    const competitor = Object.freeze({
      kind: 'packaged-operator',
      id: OPERATOR_REVISION_ID,
    });
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['PENDING'],
      });
      const { db, ledger } = createLmdbLedger(fixture.configuration);
      try {
        const before = await ledger.rebuildRun(fixture.runId);
        if (!before) throw new Error('Expected competing recovery run.');
        const invocation = before.invocations.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.invocationId === MANUAL_LEDGER_INVOCATION_ID,
        );
        const attempt = before.attempts.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.invocationId === MANUAL_LEDGER_INVOCATION_ID &&
            candidate.generation === invocation?.generation,
        );
        if (!attempt) throw new Error('Expected competing recovery attempt.');
        const target = {
          invocationId: MANUAL_LEDGER_INVOCATION_ID,
          attemptId: attempt.attemptId,
          attempt,
          effects: before.effects,
        };
        const competingLedger = {
          ...ledger,
          async settleStoppedAttemptManagedEffects(
            /** @type {Record<string, any>} */ options,
          ) {
            await ledger.settleStoppedAttemptManagedEffects({
              ...options,
              transitionId: 'competing-stopped-effect-settlement',
              actor: competitor,
            });
            throw new Error('operator settlement lost to competing authority');
          },
        };

        await expect(
          recoverStoppedManagedEffectsAtOperatorBoundary({
            ledger: /** @type {any} */ (competingLedger),
            runId: fixture.runId,
            target,
            actor: { kind: 'local', id: 'cli' },
          }),
        ).resolves.toMatchObject({
          found: true,
          mayExecute: false,
          action: 'none',
          changed: false,
          outcome: {
            disposition: 'blocked',
            reused: true,
            run: { status: RunStatus.BLOCKED },
            invocation: { status: InvocationStatus.UNCERTAIN },
            attempt: { status: AttemptStatus.ABANDONED },
          },
        });
        const after = await ledger.rebuildRun(fixture.runId);
        expect(after?.events).toHaveLength(before.events.length + 1);
        expect(after?.events.at(-1)).toMatchObject({
          transition_id: 'competing-stopped-effect-settlement',
          type: 'attempt-became-uncertain',
          actor: competitor,
        });
      } finally {
        await db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('rethrows a stopped-effect recovery failure while its set remains active', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-active-failure-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['PENDING'],
      });
      const { db, ledger } = createLmdbLedger(fixture.configuration);
      try {
        const before = await ledger.rebuildRun(fixture.runId);
        if (!before) throw new Error('Expected active recovery run.');
        const invocation = before.invocations.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.invocationId === MANUAL_LEDGER_INVOCATION_ID,
        );
        const attempt = before.attempts.find(
          (/** @type {Record<string, any>} */ candidate) =>
            candidate.invocationId === MANUAL_LEDGER_INVOCATION_ID &&
            candidate.generation === invocation?.generation,
        );
        if (!attempt) throw new Error('Expected active recovery attempt.');
        const failedLedger = {
          ...ledger,
          async settleStoppedAttemptManagedEffects() {
            throw new Error('uncommitted stopped-effect settlement failure');
          },
        };

        await expect(
          recoverStoppedManagedEffectsAtOperatorBoundary({
            ledger: /** @type {any} */ (failedLedger),
            runId: fixture.runId,
            target: {
              invocationId: MANUAL_LEDGER_INVOCATION_ID,
              attemptId: attempt.attemptId,
              attempt,
              effects: before.effects,
            },
            actor: { kind: 'local', id: 'cli' },
          }),
        ).rejects.toThrow('uncommitted stopped-effect settlement failure');
        await expect(ledger.rebuildRun(fixture.runId)).resolves.toEqual(before);
      } finally {
        await db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('settles a mixed PENDING/receipt/null set in one redacted transition', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-mixed-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['PENDING', 'STARTED', 'STARTED'],
        receiptIndexes: [1],
      });
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      const result = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        actor: { kind: 'packaged-operator', id: OPERATOR_REVISION_ID },
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!result) throw new Error('Expected managed-effect recovery result.');
      // Control-ledger recovery may acquire authority, but receipt recovery
      // must not install or advance a destination-local application fence.
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();

      expect(result.recovery).toEqual({
        found: true,
        mayExecute: false,
        action: 'settled-managed-effect-set',
        changed: true,
        managedEffects: [
          {
            effectId: fixture.effectIds[0],
            action: 'cancelled-before-start',
            status: EffectStatus.CANCELLED,
          },
          {
            effectId: fixture.effectIds[1],
            action: 'outcome-recovered',
            status: EffectStatus.COMPLETED,
          },
          {
            effectId: fixture.effectIds[2],
            action: 'outcome-uncertain',
            status: EffectStatus.UNCERTAIN,
          },
        ],
      });
      expect(
        result.view.effects.map(
          (/** @type {Record<string, any>} */ effect) => effect.status,
        ),
      ).toEqual([
        EffectStatus.CANCELLED,
        EffectStatus.COMPLETED,
        EffectStatus.UNCERTAIN,
      ]);
      expect(result.view.events).toHaveLength((before?.events.length || 0) + 1);
      expect(result.view.events.at(-1)).toMatchObject({
        type: 'attempt-became-uncertain',
        actor: { kind: 'packaged-operator', id: OPERATOR_REVISION_ID },
        payload: { effects: expect.any(Array) },
      });

      const operatorView = createExecutionLedgerRecoveryOperatorView(
        /** @type {{action: string, changed: boolean, managedEffects: Array<{effectId: string, action: string, status: string}>}} */ ({
          ...result.recovery,
          managedEffects: [...result.recovery.managedEffects].reverse(),
        }),
        result.view,
      );
      expect(operatorView).toMatchObject({
        schemaVersion: 8,
        recovery: {
          action: 'settled-managed-effect-set',
          changed: true,
          managedEffects: result.recovery.managedEffects,
        },
        effects: fixture.effectIds.map((effectId, index) => ({
          invocationId: MANUAL_LEDGER_INVOCATION_ID,
          effectId,
          status: [
            EffectStatus.CANCELLED,
            EffectStatus.COMPLETED,
            EffectStatus.UNCERTAIN,
          ][index],
          adapter: {
            id: APPLICATION_STATE_ADAPTER_DESCRIPTOR.id,
            version: APPLICATION_STATE_ADAPTER_DESCRIPTOR.version,
          },
        })),
      });
      const serialized = JSON.stringify(operatorView);
      for (const secret of [
        fixture.storeId,
        'state-secret',
        'recovery-fence-secret',
        'destinationEffectId',
        'evidence',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('rejects a mismatched retained destination during read-only reconciliation preflight without adopting either store', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-destination-preflight-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root);
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      const otherConfiguration = Object.freeze({
        ...fixture.applicationStateConfiguration,
        storePath: path.join(root, 'other-application-state'),
      });
      const otherDb = await createApplicationStateDBClient('lmdb', {
        path: otherConfiguration.storePath,
      });
      let otherStoreId;
      try {
        const catalog = await createBuiltinManagedEffectCatalog({
          db: otherDb,
          appId: fixture.appId,
          adapterName: 'lmdb',
        });
        otherStoreId = catalog.storeId;
      } finally {
        await otherDb.close();
      }
      expect(otherStoreId).not.toBe(fixture.storeId);
      const otherFixture = {
        ...fixture,
        storeId: otherStoreId,
        applicationStateConfiguration: otherConfiguration,
      };
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
      await expect(
        readApplicationStateAuthority(otherFixture),
      ).resolves.toBeNull();

      await expect(
        reconcileExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: fixture.effectIds[0],
          reconciliationId: 'wrong-destination-must-not-adopt',
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: otherConfiguration,
        }),
      ).rejects.toThrow(/store identity does not match expected store/i);

      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
      await expect(
        readApplicationStateAuthority(otherFixture),
      ).resolves.toBeNull();
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(recovered.view);
      await expect(
        readOperatorAuthorityState(fixture.configuration, fixture.appId),
      ).resolves.toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 2 },
        ownership: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('refuses reconciliation when an ADOPTED destination barrier was deleted without repairing the destination or ledger', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-deleted-readiness-barrier-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const seeded = await seedApplicationStateReadiness(fixture);
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      await replaceApplicationStateAuthority(fixture, null);

      await expect(
        reconcileExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: fixture.effectIds[0],
          reconciliationId: 'deleted-readiness-barrier',
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: fixture.applicationStateConfiguration,
        }),
      ).rejects.toMatchObject({
        code: 'WHARFIE_APPLICATION_STATE_COORDINATOR_AUTHORITY_STALE',
      });

      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(recovered.view);
      await expect(readApplicationStateReadiness(fixture)).resolves.toEqual(
        seeded.readiness,
      );
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('refuses successor authorization when an ADOPTED destination barrier was deleted after reconciliation', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-successor-deleted-barrier-'),
    );
    const actor = {
      kind: 'packaged-operator',
      id: OPERATOR_REVISION_ID,
    };
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const seeded = await seedApplicationStateReadiness(fixture);
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      const sourceEffect = recovered.view.effects[0];
      const reconciled = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        reconciliationId: 'successor-deleted-barrier-source',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!reconciled) throw new Error('Expected source reconciliation.');
      await replaceApplicationStateAuthority(fixture, null);

      await expect(
        retryExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: sourceEffect.effectId,
          successorId: 'deleted-barrier-successor',
          actor,
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: fixture.applicationStateConfiguration,
        }),
      ).rejects.toMatchObject({
        code: 'WHARFIE_APPLICATION_STATE_COORDINATOR_AUTHORITY_STALE',
      });

      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(reconciled.view);
      await expect(readApplicationStateReadiness(fixture)).resolves.toEqual(
        seeded.readiness,
      );
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('replays a destination not-applied resolution after the ledger append is lost', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-resolution-loss-'),
    );
    const reconciliationId = 'not-applied-after-ledger-loss';
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      const before = recovered.view;
      const targetEffect = before.effects[0];
      const targetAttempt = before.attempts[0];
      expect(targetEffect.status).toBe(EffectStatus.UNCERTAIN);

      const { db, ledger } = createLmdbLedger(fixture.configuration);
      const applicationDb = await createApplicationStateDBClient('lmdb', {
        path: fixture.applicationStateConfiguration.storePath,
      });
      try {
        const catalog = await createBuiltinManagedEffectReconciliationCatalog({
          db: applicationDb,
          appId: fixture.appId,
          adapterName: 'lmdb',
        });
        const failedLedger = {
          ...ledger,
          async reconcileUncertainManagedEffect() {
            throw new Error('simulated control-ledger append loss');
          },
        };
        await expect(
          reconcileUncertainManagedEffectAtOperatorBoundary({
            ledger: /** @type {any} */ (failedLedger),
            runId: fixture.runId,
            effectId: targetEffect.effectId,
            reconciliationId,
            reconcileEffect: catalog.reconcileEffect,
            actor: { kind: 'local', id: 'test' },
            reason: {
              kind: 'operator-managed-effect-reconciliation',
              reconciliationId,
            },
          }),
        ).rejects.toThrow('simulated control-ledger append loss');
        await expect(ledger.rebuildRun(fixture.runId)).resolves.toEqual(before);

        const delivery = await ledger.readManagedEffectDelivery(
          fixture.runId,
          targetEffect.invocationId,
          targetEffect.effectId,
        );
        if (!delivery) throw new Error('Expected retained effect delivery.');
        const request = applicationStateEffectRequest(
          targetAttempt.attemptId,
          targetEffect.effectId,
          targetEffect.requestedBy.protocolSequence,
        );
        await expect(
          catalog.reconcileEffect({
            destinationEffectId: targetEffect.destinationEffectId,
            destination: targetEffect.destination,
            identity: {
              runId: fixture.runId,
              invocationId: targetEffect.invocationId,
              effectId: targetEffect.effectId,
            },
            request,
          }),
        ).resolves.toMatchObject({ kind: 'not-applied' });
      } finally {
        await applicationDb.close();
        await db.close();
      }

      const result = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: targetEffect.effectId,
        reconciliationId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!result) throw new Error('Expected effect reconciliation result.');
      expect(result.reconciliation).toEqual({
        reconciliationId,
        effectId: targetEffect.effectId,
        status: EffectStatus.NOT_APPLIED,
        changed: true,
      });
      expect(result.view.run).toMatchObject({
        status: RunStatus.BLOCKED,
        version: before.run.version + 1,
        lastSequence: before.run.lastSequence + 1,
      });
      expect(result.view.invocations[0]).toMatchObject({
        status: InvocationStatus.UNCERTAIN,
        version: before.invocations[0].version + 1,
        lastSequence: before.run.lastSequence + 1,
      });
      expect(result.view.attempts).toEqual(before.attempts);
      expect(result.view.effects[0]).toMatchObject({
        status: EffectStatus.NOT_APPLIED,
        version: targetEffect.version + 1,
        lastSequence: before.run.lastSequence + 1,
      });
      expect(result.view.events.at(-1)).toMatchObject({
        type: 'uncertain-effect-reconciled',
        payload: {
          reconciliation: {
            reconciliationId,
            resolutionStatus: EffectStatus.NOT_APPLIED,
          },
        },
      });

      const replayStorePath = path.join(root, 'replay-must-remain-absent');
      const replayApplicationStateConfiguration = Object.freeze({
        ...fixture.applicationStateConfiguration,
        storePath: replayStorePath,
      });
      const repeated = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: targetEffect.effectId,
        reconciliationId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: replayApplicationStateConfiguration,
      });
      expect(repeated).toEqual({
        reconciliation: {
          reconciliationId,
          effectId: targetEffect.effectId,
          status: EffectStatus.NOT_APPLIED,
          changed: false,
        },
        view: result.view,
      });
      expect(existsSync(replayStorePath)).toBe(false);
      await expect(
        reconcileExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: targetEffect.effectId,
          reconciliationId: 'different-reconciliation-id',
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: replayApplicationStateConfiguration,
        }),
      ).rejects.toThrow(/already reconciled.*reuse that reconciliation ID/i);
      await expect(
        reconcileExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: targetEffect.effectId,
          reconciliationId,
          reason: 'changed replay reason',
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: replayApplicationStateConfiguration,
        }),
      ).rejects.toThrow(/does not match its retained durable request/i);
      expect(existsSync(replayStorePath)).toBe(false);
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(result.view);

      const transcript = new ActivityProtocolTranscriptValidator();
      const acceptedStart = transcript.acceptHostFrame({
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        type: 'start',
        revisionId: RUN_REVISION_ID,
        activityId: 'work',
        runId: fixture.runId,
        invocationId: MANUAL_LEDGER_INVOCATION_ID,
        attemptId: targetAttempt.attemptId,
        fencingToken: targetAttempt.fencingToken,
        input: { credential: 'input-secret' },
        caller: { metadata: { credential: 'caller-secret' } },
      });
      const acceptedRequest = transcript.acceptComponentFrame(
        applicationStateEffectRequest(
          targetAttempt.attemptId,
          targetEffect.effectId,
          targetEffect.requestedBy.protocolSequence,
        ),
      );
      const acceptedTerminal = transcript.acceptComponentFrame({
        protocol: 'wharfie.activity',
        protocolVersion: 1,
        type: 'failed',
        attemptId: targetAttempt.attemptId,
        sequence: 2,
        error: {
          code: 'activity-failed-after-effect-loss',
          name: 'ActivityError',
          message: 'The activity failed after its effect response was lost.',
          details: {},
        },
      });
      const { db: terminalDb, ledger: terminalLedger } = createLmdbLedger(
        fixture.configuration,
      );
      let terminalized;
      try {
        terminalized = await reconcileManualLedgerActivity({
          ledger: terminalLedger,
          runId: fixture.runId,
          reconciliationId: 'terminal-after-effect-reconciliation',
          evidence: {
            status: acceptedTerminal.type,
            start: acceptedStart,
            terminal: acceptedTerminal,
            frames: [acceptedStart, acceptedRequest, acceptedTerminal],
            transcript: transcript.snapshot(),
          },
        });
      } finally {
        await terminalDb.close();
      }
      expect(terminalized).toMatchObject({
        found: true,
        changed: true,
        view: {
          run: { status: RunStatus.FAILED },
          invocations: [{ status: InvocationStatus.FAILED }],
          attempts: [targetAttempt],
          effects: [
            expect.objectContaining({ status: EffectStatus.NOT_APPLIED }),
          ],
        },
      });

      const replayAfterTerminal = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: targetEffect.effectId,
        reconciliationId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: replayApplicationStateConfiguration,
      });
      expect(replayAfterTerminal).toEqual({
        reconciliation: {
          reconciliationId,
          effectId: targetEffect.effectId,
          status: EffectStatus.NOT_APPLIED,
          changed: false,
        },
        view: terminalized.view,
      });
      expect(existsSync(replayStorePath)).toBe(false);

      const verifyApplicationDb = await createApplicationStateDBClient('lmdb', {
        path: fixture.applicationStateConfiguration.storePath,
      });
      const { db: verifyDb, ledger: verifyLedger } = createLmdbLedger(
        fixture.configuration,
        {
          readOnly: true,
        },
      );
      try {
        const catalog = await createBuiltinManagedEffectCatalog({
          db: verifyApplicationDb,
          appId: fixture.appId,
          adapterName: 'lmdb',
        });
        const delivery = await verifyLedger.readManagedEffectDelivery(
          fixture.runId,
          targetEffect.invocationId,
          targetEffect.effectId,
        );
        if (!delivery) throw new Error('Expected reconciled effect delivery.');
        const request = applicationStateEffectRequest(
          targetAttempt.attemptId,
          targetEffect.effectId,
          targetEffect.requestedBy.protocolSequence,
        );
        await expect(
          catalog.resolve(request).execute({
            destinationEffectId: targetEffect.destinationEffectId,
            destination: targetEffect.destination,
            identity: {
              runId: fixture.runId,
              invocationId: targetEffect.invocationId,
              attemptId: targetAttempt.attemptId,
              effectId: targetEffect.effectId,
            },
            request,
          }),
        ).rejects.toThrow(/permanently resolved as not applied/i);
      } finally {
        await verifyDb.close();
        await verifyApplicationDb.close();
      }

      const operatorView =
        createExecutionLedgerEffectReconciliationOperatorView(
          result.reconciliation,
          result.view,
        );
      expect(operatorView).toMatchObject({
        schemaVersion: 8,
        kind: 'wharfie.execution-ledger.effect-reconciliation',
        effectReconciliation: result.reconciliation,
        run: { status: RunStatus.BLOCKED },
        effects: [
          expect.objectContaining({ status: EffectStatus.NOT_APPLIED }),
        ],
      });
      const serialized = JSON.stringify(operatorView);
      expect(operatorView.attempts[0]).not.toHaveProperty('coordinatorEpoch');
      for (const event of operatorView.history) {
        expect(event).not.toHaveProperty('fence');
      }
      for (const secret of [
        fixture.storeId,
        'state-secret',
        'recovery-fence-secret',
        'coordinatorEpoch',
        'fencingToken',
        'resolutionDigest',
        'businessObservation',
        'evidenceRef',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('runs a not-applied managed effect as a fresh framework-owned successor and redacts both runs', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-successor-'),
    );
    const reconciliationId = 'successor-source-reconciliation';
    const successorId = 'remember-value-successor-1';
    const actor = {
      kind: 'packaged-operator',
      id: OPERATOR_REVISION_ID,
    };
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      await expect(readApplicationStateAuthority(fixture)).resolves.toBeNull();
      const sourceEffect = recovered.view.effects[0];
      expect(sourceEffect.destination).toEqual({
        kind: 'application-state',
        version: 2,
        bindingId: 'primary',
        configuration: {
          provider: 'lmdb',
          storeId: fixture.storeId,
          tableName: APPLICATION_STATE_TABLE_NAME,
          namespace: fixture.appId,
        },
      });
      const reconciled = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        reconciliationId,
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!reconciled) {
        throw new Error('Expected not-applied source reconciliation.');
      }
      expect(reconciled.reconciliation.status).toBe(EffectStatus.NOT_APPLIED);
      const reconciliationAuthority = await readOperatorAuthorityState(
        fixture.configuration,
        fixture.appId,
      );
      expect(reconciliationAuthority).toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 2 },
        ownership: null,
      });
      await expect(readApplicationStateAuthority(fixture)).resolves.toEqual(
        createApplicationStateCoordinatorAuthorityRecord({
          storeId: fixture.storeId,
          namespace: fixture.appId,
          authority: reconciliationAuthority.authority,
        }),
      );
      expect(reconciled.view.effects[0].destination).toEqual(
        sourceEffect.destination,
      );
      const sourceBefore = reconciled.view;

      const result = await retryExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        successorId,
        reason: 'private-successor-reason',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!result) throw new Error('Expected managed-effect successor result.');

      expect(result.successor).toMatchObject({
        successorId,
        intent: 'retry',
        authorizationApplied: true,
        sourceEffectId: sourceEffect.effectId,
        targetDisposition: 'completed',
      });
      expect(result.successor.targetEffectId).not.toBe(sourceEffect.effectId);
      expect(result.sourceView.run).toMatchObject({
        runId: fixture.runId,
        status: RunStatus.BLOCKED,
        version: sourceBefore.run.version + 1,
      });
      expect(result.sourceView.attempts).toEqual(sourceBefore.attempts);
      expect(result.sourceView.effects).toEqual(sourceBefore.effects);
      expect(result.sourceView.events).toHaveLength(
        sourceBefore.events.length + 1,
      );
      expect(result.sourceView.events.at(-1)).toMatchObject({
        type: 'effect-successor-authorized',
        actor,
      });
      expect(result.targetView).toMatchObject({
        run: { status: RunStatus.COMPLETED },
        invocations: [{ status: InvocationStatus.COMPLETED }],
        attempts: [expect.objectContaining({ coordinatorEpoch: 3 })],
        effects: [
          expect.objectContaining({
            effectId: result.successor.targetEffectId,
            status: EffectStatus.COMPLETED,
          }),
        ],
      });
      const successorAuthority = await readOperatorAuthorityState(
        fixture.configuration,
        fixture.appId,
      );
      expect(successorAuthority).toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 3 },
        ownership: null,
      });
      const expectedDestinationAuthority =
        createApplicationStateCoordinatorAuthorityRecord({
          storeId: fixture.storeId,
          namespace: fixture.appId,
          authority: successorAuthority.authority,
        });
      await expect(readApplicationStateAuthority(fixture)).resolves.toEqual(
        expectedDestinationAuthority,
      );
      expect(result.targetView.effects[0].destination).toEqual(
        sourceEffect.destination,
      );

      const applicationDb = await createApplicationStateDBClient('lmdb', {
        path: fixture.applicationStateConfiguration.storePath,
        readOnly: true,
      });
      try {
        const receipt = await createApplicationStateTable({
          db: applicationDb,
          tableName: APPLICATION_STATE_TABLE_NAME,
        }).readReceipt(result.targetView.effects[0].destinationEffectId);
        expect(receipt).toMatchObject({
          record_kind: 'application-state-effect-receipt',
          schema_version: 2,
          store_id: fixture.storeId,
          destination_effect_id:
            result.targetView.effects[0].destinationEffectId,
          inserted: true,
        });
        // Destination authority is a separate local fence, not new logical
        // receipt data or a change to the existing v2 digest/schema contract.
        expect(Object.keys(receipt || {}).sort()).toEqual(
          [
            'resource_id',
            'sort_key',
            'record_kind',
            'schema_version',
            'store_id',
            'destination_effect_id',
            'operation',
            'contract_digest',
            'business_resource_id',
            'business_sort_key',
            'business_record_digest',
            'outcome_code',
            'inserted',
            'receipt_digest',
          ].sort(),
        );
      } finally {
        await applicationDb.close();
      }

      const operatorView = createExecutionLedgerEffectSuccessorOperatorView(
        result.successor,
        result.sourceView,
        result.targetView,
      );
      expect(operatorView).toMatchObject({
        schemaVersion: 8,
        kind: 'wharfie.execution-ledger.effect-successor',
        effectSuccessor: {
          successorId,
          authorizationApplied: true,
          source: {
            runId: fixture.runId,
            effectId: sourceEffect.effectId,
            status: RunStatus.BLOCKED,
          },
          target: {
            runId: result.targetView.run.runId,
            effectId: result.successor.targetEffectId,
            status: RunStatus.COMPLETED,
            disposition: 'completed',
          },
        },
      });
      const serialized = JSON.stringify(operatorView);
      for (const secret of [
        fixture.storeId,
        expectedDestinationAuthority.coordinator_id,
        expectedDestinationAuthority.authority_id,
        expectedDestinationAuthority.record_digest,
        'state-secret-remember-value',
        'private-successor-reason',
        'destinationEffectId',
        'fencingToken',
        'coordinatorAuthority',
        'coordinatorEpoch',
        'coordinator_id',
        'authority_id',
        'application-state-coordinator-authority',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      rmSync(fixture.applicationStateConfiguration.storePath, {
        recursive: true,
        force: true,
      });
      const replay = await retryExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        successorId,
        reason: 'private-successor-reason',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      expect(replay).toMatchObject({
        successor: {
          successorId,
          authorizationApplied: false,
        },
        sourceView: result.sourceView,
        targetView: result.targetView,
      });
      await expect(
        readOperatorAuthorityState(fixture.configuration, fixture.appId),
      ).resolves.toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 4 },
        ownership: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('makes successor authorization first-wins and admits only its dedicated atomic lifecycle', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-successor-contract-'),
    );
    const actor = {
      kind: 'packaged-operator',
      id: OPERATOR_REVISION_ID,
    };
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      const sourceEffect = recovered.view.effects[0];
      const reconciled = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        reconciliationId: 'successor-contract-reconciliation',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!reconciled) throw new Error('Expected source reconciliation.');

      const { db, ledger } = createLmdbLedger(fixture.configuration);
      try {
        const request = {
          sourceRunId: fixture.runId,
          sourceEffectId: sourceEffect.effectId,
          successorId: 'sole-effect-successor',
          reason: { kind: 'contract-test' },
          actor,
        };
        const handoff =
          await ledger.authorizeManagedEffectSuccessorRetry(request);
        expect(handoff.applied).toBe(true);
        const runnableBeforeCancellation = await ledger.rebuildRun(
          handoff.authorization.target.runId,
        );
        await expect(
          cancelExecutionLedgerRun({
            runId: handoff.authorization.target.runId,
            requestId: 'cancel-successor-before-start',
            expectedAppId: fixture.appId,
            configuration: fixture.configuration,
          }),
        ).rejects.toThrow(
          /cancellation is not supported for a managed-effect successor/i,
        );
        await expect(
          ledger.rebuildRun(handoff.authorization.target.runId),
        ).resolves.toEqual(runnableBeforeCancellation);
        await expect(
          ledger.authorizeManagedEffectSuccessorRetry(request),
        ).resolves.toMatchObject({ applied: false });
        await expect(
          ledger.authorizeManagedEffectSuccessorRetry({
            ...request,
            successorId: 'competing-successor',
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);
        await expect(
          ledger.authorizeManagedEffectSuccessorRetry({
            ...request,
            reason: { kind: 'different-work' },
          }),
        ).rejects.toBeInstanceOf(ExecutionLedgerTransitionConflictError);

        const aborted = new AbortController();
        aborted.abort(new Error('do not consume the successor slot'));
        await expect(
          executeManagedEffectSuccessorRun(
            /** @type {any} */ ({
              ledger,
              authorization: handoff.authorization,
              request: handoff.request,
              signal: aborted.signal,
            }),
          ),
        ).rejects.toThrow(/does not support cancellation/i);

        const cancellationReason = {
          code: 'operator-requested-cancellation',
          name: 'CancellationError',
          message: 'Successor cancellation is intentionally unsupported.',
          details: { requestId: 'cancel-successor-before-claim' },
        };
        await expect(
          ledger.requestManualRunCancellation({
            runId: handoff.authorization.target.runId,
            invocationId: handoff.authorization.target.invocationId,
            expectedGeneration: 0,
            expectedVersion: handoff.targetRun.version,
            transitionId: 'cancel:successor-before-claim',
            requestId: 'cancel-successor-before-claim',
            reason: cancellationReason,
          }),
        ).rejects.toThrow(/authorized only for a manual activity run/i);

        await expect(
          ledger.claimInvocation({
            runId: handoff.authorization.target.runId,
            invocationId: handoff.authorization.target.invocationId,
            fencingToken: 'successor-contract-fence',
            expectedGeneration: 0,
            expectedVersion: handoff.targetRun.version,
            transitionId: 'claim:successor-contract',
          }),
        ).rejects.toThrow(/authorized only for a manual activity run/i);

        const started = await ledger.startManagedEffectSuccessor({
          runId: handoff.authorization.target.runId,
          fencingToken: 'successor-contract-fence',
          expectedVersion: handoff.targetRun.version,
          transitionId: 'start:successor-contract',
          actor,
        });
        expect(started).toMatchObject({
          applied: true,
          dispatchAuthorized: true,
          run: { status: RunStatus.RUNNING },
          invocation: { status: InvocationStatus.RUNNING, generation: 1 },
          attempt: { status: AttemptStatus.STARTED, generation: 1 },
          effect: {
            effectId: handoff.authorization.target.effectId,
            status: EffectStatus.STARTED,
          },
        });
        const startedBeforeCancellation = await ledger.rebuildRun(
          handoff.authorization.target.runId,
        );
        await expect(
          cancelExecutionLedgerRun({
            runId: handoff.authorization.target.runId,
            requestId: 'cancel-successor-after-start',
            expectedAppId: fixture.appId,
            configuration: fixture.configuration,
          }),
        ).rejects.toThrow(
          /cancellation is not supported for a managed-effect successor/i,
        );
        await expect(
          ledger.rebuildRun(handoff.authorization.target.runId),
        ).resolves.toEqual(startedBeforeCancellation);
        await expect(
          ledger.markAttemptUncertain({
            runId: handoff.authorization.target.runId,
            invocationId: handoff.authorization.target.invocationId,
            attemptId: started.attempt.attemptId,
            fencingToken: started.attempt.fencingToken,
            generation: started.attempt.generation,
            expectedVersion: started.run.version,
            transitionId: 'uncertain:successor-contract',
            reason: { kind: 'ordinary-lifecycle-must-not-run' },
            actor,
          }),
        ).rejects.toThrow(/authorized only for a manual activity run/i);
        await expect(
          ledger.recordManagedEffectRequest({
            runId: handoff.authorization.target.runId,
            invocationId: handoff.authorization.target.invocationId,
            attemptId: started.attempt.attemptId,
            fencingToken: started.attempt.fencingToken,
            generation: started.attempt.generation,
            expectedVersion: started.run.version,
            transitionId: 'request:successor-contract',
            request: {
              protocol: 'wharfie.activity',
              protocolVersion: 1,
              type: 'effect-request',
              attemptId: started.attempt.attemptId,
              sequence: 1,
              effectId: handoff.authorization.target.effectId,
              capability: handoff.request.capability,
              operation: handoff.request.operation,
              input: handoff.request.input,
              requestedReplayProperties:
                handoff.request.requestedReplayProperties,
            },
            adapter: handoff.authorization.contract.adapter,
            destination: handoff.authorization.contract.destination,
            verifier: handoff.authorization.contract.verifier,
            substantiatedReplayProperties:
              handoff.authorization.contract.substantiatedReplayProperties,
            actor,
          }),
        ).rejects.toThrow(/authorized only for a manual activity run/i);
        const replayedStart = await ledger.startManagedEffectSuccessor({
          runId: handoff.authorization.target.runId,
          fencingToken: 'successor-contract-fence',
          expectedVersion: handoff.targetRun.version,
          transitionId: 'start:successor-contract',
          actor,
        });
        expect(replayedStart).toMatchObject({
          applied: false,
          dispatchAuthorized: false,
          attempt: { attemptId: started.attempt.attemptId },
          effect: { effectId: started.effect.effectId },
        });
        const target = await ledger.rebuildRun(
          handoff.authorization.target.runId,
        );
        expect(target).toMatchObject({
          events: [
            expect.objectContaining({ type: 'effect-successor-run-created' }),
            expect.objectContaining({ type: 'effect-successor-started' }),
          ],
        });
        expect(target?.attempts).toHaveLength(1);
        expect(target?.effects).toHaveLength(1);
      } finally {
        await db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('authorizes S1 -> S2 only after the first successor is permanently reconciled', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-successor-chain-'),
    );
    const actor = {
      kind: 'packaged-operator',
      id: OPERATOR_REVISION_ID,
    };
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain source recovery.');
      const sourceEffect = recovered.view.effects[0];
      const sourceReconciled = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: sourceEffect.effectId,
        reconciliationId: 'successor-chain-source-not-applied',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!sourceReconciled) {
        throw new Error('Expected not-applied source reconciliation.');
      }

      /** @type {Record<string, any> | undefined} */
      let firstHandoff;
      /** @type {Record<string, any> | null | undefined} */
      let firstBlocked;
      const { db, ledger } = createLmdbLedger(fixture.configuration);
      const applicationDb = await createApplicationStateDBClient('lmdb', {
        path: fixture.applicationStateConfiguration.storePath,
      });
      try {
        const catalog = await createBuiltinManagedEffectCatalog({
          db: applicationDb,
          appId: fixture.appId,
          adapterName: 'lmdb',
        });
        const handoff = await ledger.authorizeManagedEffectSuccessorRetry({
          sourceRunId: fixture.runId,
          sourceEffectId: sourceEffect.effectId,
          successorId: 'successor-chain-one',
          reason: { kind: 'successor-chain-test' },
          actor,
        });
        firstHandoff = handoff;
        let adapterCalls = 0;
        const failingCatalog = {
          ...catalog,
          /** @param {Record<string, any>} frame */
          resolve(frame) {
            const adapter = catalog.resolve(frame);
            return Object.freeze({
              ...adapter,
              async execute() {
                adapterCalls += 1;
                throw new Error('simulated first-successor adapter failure');
              },
            });
          },
        };
        const firstExecution = await executeManagedEffectSuccessorRun({
          ledger,
          authorization: handoff.authorization,
          request: handoff.request,
          catalog: failingCatalog,
          actor,
          createFencingToken: () => 'successor-chain-one-fence',
        });
        expect(firstExecution.outcome).toMatchObject({
          disposition: 'blocked',
        });
        expect(adapterCalls).toBe(1);
        const blocked = await ledger.rebuildRun(
          handoff.authorization.target.runId,
        );
        if (!blocked) {
          throw new Error('Expected a blocked first managed-effect successor.');
        }
        firstBlocked = blocked;
        expect(firstBlocked).toMatchObject({
          run: { status: RunStatus.BLOCKED },
          invocations: [
            expect.objectContaining({ status: InvocationStatus.UNCERTAIN }),
          ],
          attempts: [
            expect.objectContaining({ status: AttemptStatus.ABANDONED }),
          ],
          effects: [
            expect.objectContaining({ status: EffectStatus.UNCERTAIN }),
          ],
        });
      } finally {
        await applicationDb.close();
        await db.close();
      }
      if (!firstHandoff || !firstBlocked) {
        throw new Error('Expected a blocked first managed-effect successor.');
      }

      const firstReconciled = await reconcileExecutionLedgerEffect({
        runId: firstHandoff.authorization.target.runId,
        effectId: firstHandoff.authorization.target.effectId,
        reconciliationId: 'successor-chain-one-not-applied',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!firstReconciled) {
        throw new Error('Expected first-successor destination reconciliation.');
      }
      expect(firstReconciled).toMatchObject({
        reconciliation: { status: EffectStatus.NOT_APPLIED },
        view: {
          run: { status: RunStatus.FAILED },
          invocations: [
            expect.objectContaining({ status: InvocationStatus.FAILED }),
          ],
          attempts: [
            expect.objectContaining({ status: AttemptStatus.ABANDONED }),
          ],
          effects: [
            expect.objectContaining({ status: EffectStatus.NOT_APPLIED }),
          ],
        },
      });

      const second = await retryExecutionLedgerEffect({
        runId: firstHandoff.authorization.target.runId,
        effectId: firstHandoff.authorization.target.effectId,
        successorId: 'successor-chain-two',
        reason: 'second successor after permanent first not-applied decision',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!second) throw new Error('Expected second managed-effect successor.');
      expect(second).toMatchObject({
        successor: {
          successorId: 'successor-chain-two',
          authorizationApplied: true,
          sourceEffectId: firstHandoff.authorization.target.effectId,
          targetDisposition: 'completed',
        },
        sourceView: {
          run: { status: RunStatus.FAILED },
          attempts: [
            expect.objectContaining({ status: AttemptStatus.ABANDONED }),
          ],
          effects: [
            expect.objectContaining({ status: EffectStatus.NOT_APPLIED }),
          ],
        },
        targetView: {
          run: { status: RunStatus.COMPLETED },
          invocations: [
            expect.objectContaining({ status: InvocationStatus.COMPLETED }),
          ],
          effects: [
            expect.objectContaining({ status: EffectStatus.COMPLETED }),
          ],
        },
      });
      expect(second.sourceView.attempts).toEqual(firstReconciled.view.attempts);
      expect(second.sourceView.effects).toEqual(firstReconciled.view.effects);
      expect(second.targetView.run.trigger).toMatchObject({
        kind: 'effect-successor',
        source: {
          runId: firstHandoff.authorization.target.runId,
          effectId: firstHandoff.authorization.target.effectId,
          reconciliationId: 'successor-chain-one-not-applied',
          disposition: EffectStatus.NOT_APPLIED,
        },
      });

      const replay = await retryExecutionLedgerEffect({
        runId: firstHandoff.authorization.target.runId,
        effectId: firstHandoff.authorization.target.effectId,
        successorId: 'successor-chain-two',
        reason: 'second successor after permanent first not-applied decision',
        actor,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      expect(replay).toMatchObject({
        successor: {
          successorId: 'successor-chain-two',
          authorizationApplied: false,
          targetDisposition: 'completed',
        },
        sourceView: second.sourceView,
        targetView: second.targetView,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('reconciles an uncertain effect from a late permanent receipt without resolving its attempt', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-late-receipt-'),
    );
    const reconciliationId = 'late-receipt-reconciliation';
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      const before = recovered.view;
      const effect = before.effects[0];
      const attempt = before.attempts[0];

      const { db, ledger } = createLmdbLedger(fixture.configuration, {
        readOnly: true,
      });
      const applicationDb = await createApplicationStateDBClient('lmdb', {
        path: fixture.applicationStateConfiguration.storePath,
      });
      try {
        const delivery = await ledger.readManagedEffectDelivery(
          fixture.runId,
          effect.invocationId,
          effect.effectId,
        );
        if (!delivery) throw new Error('Expected uncertain effect delivery.');
        const request = applicationStateEffectRequest(
          attempt.attemptId,
          effect.effectId,
          effect.requestedBy.protocolSequence,
        );
        const catalog = await createBuiltinManagedEffectCatalog({
          db: applicationDb,
          appId: fixture.appId,
          adapterName: 'lmdb',
        });
        await expect(
          catalog.resolve(request).execute({
            destinationEffectId: effect.destinationEffectId,
            destination: effect.destination,
            identity: {
              runId: fixture.runId,
              invocationId: effect.invocationId,
              attemptId: attempt.attemptId,
              effectId: effect.effectId,
            },
            request,
          }),
        ).resolves.toMatchObject({ ok: true, result: { inserted: true } });
      } finally {
        await db.close();
        await applicationDb.close();
      }

      const result = await reconcileExecutionLedgerEffect({
        runId: fixture.runId,
        effectId: effect.effectId,
        reconciliationId,
        actor: { kind: 'packaged-operator', id: OPERATOR_REVISION_ID },
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!result) throw new Error('Expected late-receipt reconciliation.');
      expect(result.reconciliation).toEqual({
        reconciliationId,
        effectId: effect.effectId,
        status: EffectStatus.COMPLETED,
        changed: true,
      });
      expect(result.view.run.status).toBe(RunStatus.BLOCKED);
      expect(result.view.invocations[0].status).toBe(
        InvocationStatus.UNCERTAIN,
      );
      expect(result.view.attempts).toEqual(before.attempts);
      expect(result.view.effects[0]).toMatchObject({
        status: EffectStatus.COMPLETED,
        terminal: { ok: true },
        reconciliation: {
          reconciliationId,
          resolutionStatus: EffectStatus.COMPLETED,
        },
      });
      expect(result.view.events.at(-1)).toMatchObject({
        type: 'uncertain-effect-reconciled',
        actor: { kind: 'packaged-operator', id: OPERATOR_REVISION_ID },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it.each(['recover', 'reconcile', 'reconcile-effect', 'retry-effect'])(
    'fails closed on an ACTIVE predecessor for direct %s and releases local ownership',
    async (command) => {
      const root = mkdtempSync(
        path.join(
          os.tmpdir(),
          `wharfie-operator-${command}-authority-conflict-`,
        ),
      );
      try {
        const fixture = await seedApplicationStateRecoveryRun(root, {
          effectStates: command === 'reconcile' ? [] : ['STARTED'],
        });
        const request = {
          runId: fixture.runId,
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: fixture.applicationStateConfiguration,
        };
        if (command !== 'recover') {
          await recoverExecutionLedgerRun(request);
        }
        if (command === 'retry-effect') {
          await reconcileExecutionLedgerEffect({
            ...request,
            effectId: fixture.effectIds[0],
            reconciliationId: 'authority-conflict-source-not-applied',
          });
        }
        const predecessor = await acquireRetainedOperatorAuthority(
          fixture.configuration,
          fixture.appId,
        );
        const before = await readLmdbRun(fixture.configuration, fixture.runId);

        /** @type {Promise<unknown>} */
        let operation;
        switch (command) {
          case 'recover':
            operation = recoverExecutionLedgerRun(request);
            break;
          case 'reconcile':
            operation = reconcileExecutionLedgerRun({
              ...request,
              reconciliationId: 'authority-conflict-run',
              evidence: {},
            });
            break;
          case 'reconcile-effect':
            operation = reconcileExecutionLedgerEffect({
              ...request,
              effectId: fixture.effectIds[0],
              reconciliationId: 'authority-conflict-effect',
            });
            break;
          case 'retry-effect':
            operation = retryExecutionLedgerEffect({
              ...request,
              effectId: fixture.effectIds[0],
              successorId: 'authority-conflict-successor',
            });
            break;
          default:
            throw new Error('Unsupported authority-conflict test command.');
        }
        await expect(operation).rejects.toBeInstanceOf(
          CoordinatorAuthorityConflictError,
        );
        await expect(
          readLmdbRun(fixture.configuration, fixture.runId),
        ).resolves.toEqual(before);
        await expect(
          readOperatorAuthorityState(fixture.configuration, fixture.appId),
        ).resolves.toEqual({ authority: predecessor, ownership: null });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    20000,
  );

  it('releases authority and local ownership after a direct reconciliation failure', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-authority-failure-cleanup-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: [],
      });
      const request = {
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
      };
      await recoverExecutionLedgerRun(request);
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      await expect(
        reconcileExecutionLedgerRun({
          ...request,
          reconciliationId: 'invalid-evidence-must-release-authority',
          evidence: {},
        }),
      ).rejects.toThrow();
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(before);
      await expect(
        readOperatorAuthorityState(fixture.configuration, fixture.appId),
      ).resolves.toMatchObject({
        authority: { status: CoordinatorAuthorityStatus.RELEASED, epoch: 2 },
        ownership: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an unsupported STARTED effect during read-only preflight', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-unsupported-started-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
        overrideStartedContract: true,
      });
      const missingStorePath = path.join(root, 'must-remain-absent');
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      await expect(
        recoverExecutionLedgerRun({
          runId: fixture.runId,
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: Object.freeze({
            ...fixture.applicationStateConfiguration,
            storePath: missingStorePath,
          }),
        }),
      ).rejects.toThrow(/not the exact built-in LMDB application-state/i);
      expect(existsSync(missingStorePath)).toBe(false);
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('leaves a STARTED effect unchanged when the configured application-state store is missing', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-effect-missing-store-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        commitReceipt: true,
      });
      const missingStorePath = path.join(root, 'missing-application-state');
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      await expect(
        recoverExecutionLedgerRun({
          runId: fixture.runId,
          configuration: fixture.configuration,
          applicationStateConfiguration: Object.freeze({
            ...fixture.applicationStateConfiguration,
            storePath: missingStorePath,
          }),
        }),
      ).rejects.toThrow(/read-only local volume does not exist/i);
      expect(existsSync(missingStorePath)).toBe(false);
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('does not materialize a missing application-state store while reconciling an uncertain effect', async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-reconcile-missing-store-'),
    );
    try {
      const fixture = await seedApplicationStateRecoveryRun(root, {
        effectStates: ['STARTED'],
      });
      const recovered = await recoverExecutionLedgerRun({
        runId: fixture.runId,
        expectedAppId: fixture.appId,
        configuration: fixture.configuration,
        applicationStateConfiguration: fixture.applicationStateConfiguration,
      });
      if (!recovered) throw new Error('Expected uncertain recovery result.');
      expect(recovered.view.effects[0].status).toBe(EffectStatus.UNCERTAIN);

      const missingStorePath = path.join(root, 'missing-reconciliation-store');
      const before = await readLmdbRun(fixture.configuration, fixture.runId);
      await expect(
        reconcileExecutionLedgerEffect({
          runId: fixture.runId,
          effectId: recovered.view.effects[0].effectId,
          reconciliationId: 'missing-store-reconciliation',
          expectedAppId: fixture.appId,
          configuration: fixture.configuration,
          applicationStateConfiguration: Object.freeze({
            ...fixture.applicationStateConfiguration,
            storePath: missingStorePath,
          }),
        }),
      ).rejects.toThrow(/read-only local volume does not exist/i);
      expect(existsSync(missingStorePath)).toBe(false);
      await expect(
        readLmdbRun(fixture.configuration, fixture.runId),
      ).resolves.toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it.each(['vanilla', 'lmdb'])(
    'does not materialize a missing %s store during operator preflight',
    async (adapterName) => {
      const parent = mkdtempSync(
        path.join(os.tmpdir(), 'wharfie-operator-missing-'),
      );
      const root = path.join(parent, 'absent-control-store');
      const configuration =
        adapterName === 'lmdb'
          ? createLmdbConfiguration(root, 'operator-missing')
          : createConfiguration(root, 'operator-missing');
      const runId = createManualLedgerRunId({
        appId: 'application-a',
        idempotencyKey: 'missing-run',
      });
      try {
        await expect(
          inspectExecutionLedgerRun({ runId, configuration }),
        ).resolves.toBeNull();
        await expect(
          recoverExecutionLedgerRun({ runId, configuration }),
        ).resolves.toBeNull();
        await expect(
          reconcileExecutionLedgerRun({
            runId,
            reconciliationId: 'missing-run-reconciliation',
            evidence: {},
            configuration,
          }),
        ).resolves.toBeNull();
        await expect(
          reconcileExecutionLedgerEffect({
            runId,
            effectId: 'missing-effect',
            reconciliationId: 'missing-effect-reconciliation',
            configuration,
          }),
        ).resolves.toBeNull();
        if (adapterName === 'lmdb') {
          await expect(
            retryExecutionLedgerEffect({
              runId,
              effectId: 'missing-effect',
              successorId: 'missing-effect-successor',
              configuration,
            }),
          ).resolves.toBeNull();
          await expect(
            cancelExecutionLedgerRun({
              runId,
              requestId: 'missing-workflow-cancellation',
              configuration,
            }),
          ).resolves.toBeNull();
        }
        expect(existsSync(root)).toBe(false);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it('does not let packaged recovery or reconciliation downgrade to an unfenced adapter', async () => {
    const parent = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-operator-adapter-'),
    );
    const root = path.join(parent, 'absent-control-store');
    const configuration = createConfiguration(root, 'operator-adapter');
    const runId = createManualLedgerRunId({
      appId: 'application-a',
      idempotencyKey: 'unfenced-adapter',
    });
    try {
      await expect(
        recoverExecutionLedgerRun({
          runId,
          requireLocalOwnership: true,
          configuration,
        }),
      ).rejects.toThrow(/requires the LMDB control adapter/i);
      await expect(
        reconcileExecutionLedgerRun({
          runId,
          reconciliationId: 'unfenced-adapter-reconciliation',
          evidence: {},
          requireLocalOwnership: true,
          configuration,
        }),
      ).rejects.toThrow(/requires the LMDB control adapter/i);
      await expect(
        retryExecutionLedgerEffect({
          runId,
          effectId: 'effect-1',
          successorId: 'successor-1',
          configuration,
        }),
      ).rejects.toThrow(/requires the LMDB local-owner protocol/i);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
