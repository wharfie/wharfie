/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createVanillaDB from '../../src/storage/adapters/vanilla.js';
import {
  CoordinatorAuthorityStaleError,
  createCoordinatorAuthority,
  createCoordinatorAuthorityFence,
} from '../../src/ledger/coordinator-authority.js';
import { createCoordinatorQuiescenceBarrier } from '../../src/ledger/coordinator-quiescence-barrier.js';
import {
  admissionRequestId,
  localPause,
} from '../../src/ledger/records/local-admission.js';
import {
  changeLocalAdmission,
  checkLocalWorkerSelection,
} from '../../src/service/local-admission.js';
import { inspectScheduleHandoff } from '../../src/ledger/local-schedule-handoff.js';
import { createExecutionLedger } from '../../src/ledger/execution-ledger.js';
import {
  LocalApplicationActivationAction,
  LocalApplicationActivationDestination,
  LocalApplicationActivationPhase,
  LocalApplicationAdmissionClosedError,
  createLocalApplicationActivation,
} from '../../src/ledger/local-application-activation.js';
import {
  LedgerServiceOwnerKind,
  createLedgerServiceId,
  createLedgerServiceOwnership,
  createLedgerServiceSessionId,
} from '../../src/ledger/ledger-service-lifecycle.js';
import {
  createScheduleControl,
  scheduleCursorFence,
} from '../../src/ledger/schedule-control.js';
import { createLocalExecutionPayloadStore } from '../../src/storage/payloads/local.js';
import { createScheduleRunCause } from '../../src/ledger/records/schedule-occurrence.js';
import { createWorkflowRunId } from '../../src/ledger/records/workflow-execution-contract.js';
import {
  ARTIFACT_RUNTIME_KIND,
  ARTIFACT_RUNTIME_SCHEMA_VERSION,
} from '../../src/host/embedded/revision-runtime-assets.js';
import {
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
  createApplicationRevision,
  getApplicationRevisionId,
} from '../../src/contracts/application-revision.js';
import { resolveManifestScheduleBindings } from '../../src/execution/manifest-schedule-binding.js';
import { inspectScheduleWindow } from '../../src/operator/local-admission-command.js';
import { createExecutionLedgerOperatorView } from '../../src/operator/execution-ledger-view.js';
import {
  requestWorkflowLedgerRunCancellation,
  runWorkflowLedgerActivity,
} from '../../src/execution/workflow-ledger-run.js';
import {
  ResidentScheduleOwnershipLostError,
  createResidentScheduleObserver,
  runResidentScheduleObserver,
} from '../../src/service/resident-schedule-observer.js';
import { runResidentActivityWorker } from '../../src/service/resident-activity-worker.js';

/** @typedef {import('../../src/execution/app-runs.js').ManifestActivityExecution} ManifestActivityExecution */
/** @typedef {Extract<ManifestActivityExecution, {kind: 'embedded'}>} EmbeddedExecution */

const TABLE_NAME = 'resident-schedule-observer-test';
const APP_ID = 'resident-schedule-app';
const SCHEDULE_ID = 'minute-work';
const WORKFLOW_ID = 'scheduled-work';
const MINUTE = 60_000;
const ACTIVATION_AT = 2 * MINUTE + 123;
const ARTIFACT_A = `waf1_${'A'.repeat(43)}`;
const ARTIFACT_B = `waf1_${'B'.repeat(42)}A`;
const REVISION_B = `wrv1_${'B'.repeat(42)}A`;
const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
const WORKFLOW_DEFINITION = Object.freeze({
  steps: Object.freeze([
    Object.freeze({
      id: 'work',
      kind: 'activity',
      activity: 'work',
      input: Object.freeze({ kind: 'workflow-input' }),
    }),
  ]),
});

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    // eslint-disable-next-line no-await-in-loop
    await cleanups.pop()?.();
  }
});

function createHarness() {
  const dbRoot = mkdtempSync(
    join(tmpdir(), 'wharfie-resident-schedule-observer-db-'),
  );
  const payloadRoot = mkdtempSync(
    join(tmpdir(), 'wharfie-resident-schedule-observer-payload-'),
  );
  const db = createVanillaDB({ path: dbRoot });
  const payloadStore = createLocalExecutionPayloadStore({
    path: payloadRoot,
    storeId: 'resident-schedule-observer-test',
  });
  const ledger = createExecutionLedger({
    db,
    tableName: TABLE_NAME,
    payloadStore,
  });
  const ownershipStore = createLedgerServiceOwnership({
    db,
    tableName: TABLE_NAME,
  });
  const scheduleControl = createScheduleControl({
    db,
    tableName: TABLE_NAME,
  });
  const activation = createLocalApplicationActivation({
    db,
    tableName: TABLE_NAME,
  });
  cleanups.push(async () => {
    await db.close();
    rmSync(dbRoot, { recursive: true, force: true });
    rmSync(payloadRoot, { recursive: true, force: true });
  });
  return {
    db,
    ledger,
    payloadStore,
    ownershipStore,
    scheduleControl,
    activation,
    controlContext: { db, tableName: TABLE_NAME },
  };
}

/** @param {ReturnType<typeof createLedgerServiceOwnership>} ownershipStore */
async function claimResident(ownershipStore) {
  return (
    await ownershipStore.claimOwnership({
      serviceId: createLedgerServiceId({ appId: APP_ID }),
      appId: APP_ID,
      scopeId: 'local-root',
      principalId: 'developer',
      sessionId: createLedgerServiceSessionId(),
      ownerKind: LedgerServiceOwnerKind.RESIDENT,
      expected: null,
      claimedAt: 10,
    })
  ).ownership;
}

/**
 * @param {ReturnType<typeof createLedgerServiceOwnership>} ownershipStore
 * @param {Readonly<Record<string, any>>} ownership
 */
async function releaseResident(ownershipStore, ownership) {
  await ownershipStore.releaseOwnership({
    serviceId: ownership.serviceId,
    scopeId: ownership.scopeId,
    principalId: ownership.principalId,
    sessionId: ownership.sessionId,
    generation: ownership.generation,
  });
}

/**
 * @param {ReturnType<typeof createLocalApplicationActivation>} activation
 * @param {string} revisionId
 */
async function activateManagedRevision(activation, revisionId) {
  const transitionId = await prepareManagedRevisionActivation(
    activation,
    revisionId,
  );
  await activation.completeActivation({
    appId: APP_ID,
    transitionId,
    observedAt: 5,
  });
}

/**
 * @param {ReturnType<typeof createLocalApplicationActivation>} activation
 * @param {string} revisionId
 */
async function prepareManagedRevisionActivation(activation, revisionId) {
  const begun = await activation.beginInstall({
    appId: APP_ID,
    target: { artifactId: ARTIFACT_A, revisionId },
    observedAt: 1,
  });
  const transitionId = begun.activation.transition.transitionId;
  await activation.markQuiescent({
    appId: APP_ID,
    transitionId,
    observedAt: 2,
  });
  await activation.markSelected({
    appId: APP_ID,
    transitionId,
    destination: LocalApplicationActivationDestination.TARGET,
    observedAt: 3,
  });
  await activation.markActivating({
    appId: APP_ID,
    transitionId,
    observedAt: 4,
  });
  return transitionId;
}

/** @param {string} value */
function digest(value) {
  return {
    algorithm: /** @type {const} */ ('sha256'),
    value: createHash('sha256').update(value).digest('base64url'),
  };
}

/**
 * @param {string} [cron]
 * @param {{overlap?: 'allow'|'coalesce', source?: string, second?: boolean, input?: string, extraSchedules?: string[], timeZone?: string, runAtLogin?: true}} [changes]
 * @returns {{binding: import('../../src/contracts/schedule-definition.js').ManifestScheduleBinding, execution: EmbeddedExecution}}
 */
function createExecutionContext(cron = '* * * * *', changes = {}) {
  const scheduleDefinition = Object.freeze({
    cron,
    ...(changes.timeZone ? { timeZone: changes.timeZone } : {}),
    ...(changes.runAtLogin ? { runAtLogin: true } : {}),
    workflow: WORKFLOW_ID,
    input: Object.freeze({ requestedBy: changes.input ?? 'schedule' }),
    missed: 'latest',
    overlap: changes.overlap ?? 'allow',
  });
  const contract = {
    schemaVersion: 4,
    app: { id: APP_ID },
    cli: {
      entrypoint: { kind: 'node', path: 'cli.js', export: 'main' },
    },
    activities: {
      work: {
        entrypoint: {
          kind: 'node',
          path: 'activities/work.js',
          export: 'work',
        },
      },
    },
    workflows: {
      [WORKFLOW_ID]: WORKFLOW_DEFINITION,
    },
    schedules: {
      [SCHEDULE_ID]: scheduleDefinition,
      ...Object.fromEntries(
        (changes.extraSchedules ?? []).map((id) => [id, scheduleDefinition]),
      ),
      ...(changes.second
        ? {
            independent: {
              ...scheduleDefinition,
              cron: '5 * * * *',
              input: {},
            },
          }
        : {}),
    },
  };
  const revision = createApplicationRevision({
    contract,
    inputs: {
      source: {
        format: SOURCE_TREE_INPUT_FORMAT,
        digest: digest(changes.source ?? 'source'),
      },
      dependencies: {
        format: DEPENDENCY_LOCK_INPUT_FORMAT,
        digest: digest('dependencies'),
      },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
    },
  });
  const execution = /** @type {EmbeddedExecution} */ ({
    kind: /** @type {const} */ ('embedded'),
    manifest: { ...contract, targets: [{ ...TARGET }] },
    embeddedRevision: {
      revision,
      runtime: {
        schemaVersion: ARTIFACT_RUNTIME_SCHEMA_VERSION,
        kind: ARTIFACT_RUNTIME_KIND,
        appId: APP_ID,
        revisionId: revision.revisionId,
        target: { ...TARGET },
      },
    },
  });
  const binding = resolveManifestScheduleBindings(execution).find(
    (item) => item.scheduleId === SCHEDULE_ID,
  );
  if (!binding) throw new Error('Missing fixture schedule.');
  return { binding, execution };
}

/** @returns {EmbeddedExecution} */
function createUnscheduledExecution() {
  const contract = {
    schemaVersion: 4,
    app: { id: APP_ID },
    cli: {
      entrypoint: { kind: 'node', path: 'cli.js', export: 'main' },
    },
  };
  const revision = createApplicationRevision({
    contract,
    inputs: {
      source: {
        format: SOURCE_TREE_INPUT_FORMAT,
        digest: digest('unscheduled-source'),
      },
      dependencies: {
        format: DEPENDENCY_LOCK_INPUT_FORMAT,
        digest: digest('dependencies'),
      },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
    },
  });
  return /** @type {EmbeddedExecution} */ ({
    kind: 'embedded',
    manifest: { ...contract, targets: [{ ...TARGET }] },
    embeddedRevision: {
      revision,
      runtime: {
        schemaVersion: ARTIFACT_RUNTIME_SCHEMA_VERSION,
        kind: ARTIFACT_RUNTIME_KIND,
        appId: APP_ID,
        revisionId: revision.revisionId,
        target: { ...TARGET },
      },
    },
  });
}

/**
 * @param {EmbeddedExecution} embedded
 * @param {() => Promise<void>} verifyRuntime
 */
function createPreparedExecution(embedded, verifyRuntime) {
  return {
    kind: /** @type {const} */ ('prepared-source'),
    prepared: {
      revision: embedded.embeddedRevision.revision,
      appDir: process.cwd(),
      manifest: structuredClone(embedded.manifest),
      assets: {},
      dependencyLock: {
        path: join(tmpdir(), 'resident-schedule-observer-package-lock.json'),
        input: embedded.embeddedRevision.revision.inputs.dependencies,
      },
      verifyRuntime,
      cleanup: async () => undefined,
    },
  };
}

/** @param {Readonly<Record<string, any>>} binding @param {number} scheduledAt */
function expectedOccurrence(binding, scheduledAt) {
  const cause = createScheduleRunCause({
    appId: APP_ID,
    scheduleId: SCHEDULE_ID,
    definitionId: binding.definitionId,
    scheduledAt,
  });
  return {
    cause,
    runId: createWorkflowRunId({
      appId: APP_ID,
      idempotencyKey: cause.occurrenceId,
    }),
  };
}

/**
 * @typedef {import('../../src/ledger/records/local-admission.js').AdmissionChange} AdmissionChange
 * @param {ReturnType<typeof createHarness>} harness
 * @param {EmbeddedExecution} execution
 * @param {Awaited<ReturnType<ReturnType<typeof createCoordinatorAuthority>['acquire']>>['authority']} [predecessor]
 * @param {string} [loginSessionId]
 */
async function selectResident(harness, execution, predecessor, loginSessionId) {
  const ownership = await claimResident(harness.ownershipStore);
  const authority = createCoordinatorAuthority(harness.controlContext);
  const request = {
    appId: APP_ID,
    coordinatorId: ownership.sessionId,
    requestId: `acquire:${ownership.sessionId}`,
  };
  const acquired = predecessor
    ? await authority.takeover({
        ...request,
        observedAuthority: predecessor,
        confirmAuthorityReplacement: true,
      })
    : await authority.acquire(request);
  const ledger = harness.ledger.bindCoordinatorAuthority(acquired.authority);
  const options = {
    ledger,
    ownership,
    execution,
    ...(loginSessionId ? { readLoginSession: () => loginSessionId } : {}),
    controlContext: harness.controlContext,
  };
  const revisionId = execution.embeddedRevision.runtime.revisionId;
  /**
   * @param {AdmissionChange['action']} action
   * @param {number} expectedVersion
   * @param {number} minute
   * @param {{fromRevisionId?: string, resetSchedules?: string[], db?: import('../../src/storage/base.js').DBClient}} [overrides]
   */
  function change(action, expectedVersion, minute, overrides = {}) {
    const identity = { appId: APP_ID, revisionId, expectedVersion };
    const intent =
      action === 'handoff'
        ? {
            ...identity,
            action,
            fromRevisionId: overrides.fromRevisionId ?? '',
            resetSchedules: overrides.resetSchedules ?? [],
          }
        : { ...identity, action };
    return changeLocalAdmission({
      ...options,
      controlContext: {
        ...harness.controlContext,
        db: overrides.db ?? harness.db,
      },
      request: intent,
      requestId: admissionRequestId(intent),
      now: () => minute * MINUTE,
    });
  }
  return {
    ...options,
    revisionId,
    change,
    observer: createResidentScheduleObserver(options),
    async stop() {
      await releaseResident(harness.ownershipStore, ownership);
      return acquired.authority;
    },
  };
}

describe('resident schedule observer', () => {
  test('refuses a retained policy only the Rust worker can enforce', async () => {
    const { execution } = createExecutionContext('* * * * *', {
      overlap: 'coalesce',
    });
    const { revision, runtime } = execution.embeddedRevision;
    const contract = structuredClone(revision.contract);
    contract.schedules[SCHEDULE_ID].waitForFullWake = true;
    const revisionId = getApplicationRevisionId({ ...revision, contract });
    execution.manifest.schedules = contract.schedules;
    execution.embeddedRevision = {
      revision: { ...revision, contract, revisionId },
      runtime: { ...runtime, revisionId },
    };
    await expect(selectResident(createHarness(), execution)).rejects.toThrow(
      /waitForFullWake requires the Rust resident/,
    );
  });

  test('admits a login only once, coalesces missed cron slots, and keeps the session across an upgrade', async () => {
    const harness = createHarness();
    const calendar = {
      runAtLogin: /** @type {const} */ (true),
      overlap: /** @type {const} */ ('coalesce'),
    };
    const first = createExecutionContext('10,20,30 * * * *', calendar);
    const session = `wls1_${digest('session-a').value}`;
    const a = await selectResident(
      harness,
      first.execution,
      undefined,
      session,
    );
    await expect(
      a.observer.observe({ observedAt: ACTIVATION_AT }),
    ).resolves.toMatchObject({ admitted: 1 });
    const runs = async () =>
      (await harness.ledger.listRuns({ appId: APP_ID })).items;
    const initial = await harness.ledger.getRun((await runs())[0].runId);
    if (!initial) throw new Error('Missing initial login workflow.');
    expect(initial.trigger.cause).toMatchObject({
      loginMode: 'only',
      scheduledAt: 2 * MINUTE,
    });
    const cursor = await harness.scheduleControl.getCursor({
      appId: APP_ID,
      scheduleId: SCHEDULE_ID,
    });
    expect(cursor).toMatchObject({
      horizon: 2 * MINUTE,
      loginOccurrenceId: initial.trigger.cause.occurrenceId,
    });
    const info = await inspectScheduleWindow(
      harness.scheduleControl,
      first.binding,
      2 * MINUTE,
    );
    expect(info).toMatchObject({
      runAtLogin: true,
      last: { loginMode: 'only', runId: initial.runId },
    });
    expect(JSON.stringify(info)).not.toContain(session);
    const rebuilt = await harness.ledger.rebuildRun(initial.runId);
    if (!rebuilt) throw new Error('Missing login history.');
    const view = createExecutionLedgerOperatorView(rebuilt);
    expect(view.run.trigger.cause.loginMode).toBe('only');
    expect(JSON.stringify(view)).not.toContain(session);
    const restart = await selectResident(
      harness,
      first.execution,
      await a.stop(),
      session,
    );
    await expect(
      restart.observer.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 0 });
    await requestWorkflowLedgerRunCancellation({
      ledger: restart.ledger,
      runId: initial.runId,
      requestId: 'settle-login',
    });
    await restart.observer.observe({ observedAt: 4 * MINUTE });
    expect(
      await inspectScheduleWindow(
        harness.scheduleControl,
        first.binding,
        4 * MINUTE,
      ),
    ).toMatchObject({ last: { loginMode: 'only', runId: initial.runId } });
    await restart.change('pause', 0, 4);
    const second = createExecutionContext('10,20,30 * * * *', {
      ...calendar,
      source: 'replacement',
    });
    const b = await selectResident(
      harness,
      second.execution,
      await restart.stop(),
      session,
    );
    await b.change('handoff', 1, 5, { fromRevisionId: restart.revisionId });
    await expect(
      b.observer.observe({ observedAt: 6 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0 });
    expect(await runs()).toHaveLength(1);
    const newSession = `wls1_${digest('session-b').value}`;
    const relogin = await selectResident(
      harness,
      second.execution,
      await b.stop(),
      newSession,
    );
    await expect(
      relogin.observer.observe({ observedAt: 25 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    const latest = expectedOccurrence(second.binding, 20 * MINUTE);
    const receipt = await harness.scheduleControl.getOccurrence({
      occurrenceId: latest.cause.occurrenceId,
    });
    expect(receipt).toMatchObject({
      runId: latest.runId,
      cause: { loginMode: 'catch-up' },
      skipped: { count: 1, firstScheduledAtMs: 10 * MINUTE },
    });
    const held = await inspectScheduleWindow(
      harness.scheduleControl,
      second.binding,
      30 * MINUTE,
      false,
      relogin.ledger,
    );
    expect(held).toMatchObject({
      coalescing: true,
      last: { loginMode: 'catch-up', scheduledAt: 20 * MINUTE },
      due: 30 * MINUTE,
    });
    expect(JSON.stringify(held)).not.toContain(newSession);
    expect(await runs()).toHaveLength(2);
    await requestWorkflowLedgerRunCancellation({
      ledger: relogin.ledger,
      runId: latest.runId,
      requestId: 'settle-catch-up',
    });
    const after = await selectResident(
      harness,
      second.execution,
      await relogin.stop(),
      newSession,
    );
    await expect(
      after.observer.observe({ observedAt: 26 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0, advanced: 1 });
    await expect(
      after.observer.observe({ observedAt: 30 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    const next = await harness.ledger.getRun(
      expectedOccurrence(second.binding, 30 * MINUTE).runId,
    );
    expect(next?.trigger.cause).not.toHaveProperty('loginMode');
    expect(
      await inspectScheduleWindow(
        harness.scheduleControl,
        second.binding,
        30 * MINUTE,
      ),
    ).toMatchObject({ last: { runId: next?.runId } });
    expect(await runs()).toHaveLength(3);
  });

  test('commit loss preserves a single login, and a missing index after cursor advancement blocks another dispatch', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext('3 * * * *', {
      runAtLogin: true,
      overlap: 'coalesce',
    });
    const session = `wls1_${digest('same-login').value}`;
    const owner = await selectResident(harness, execution, undefined, session);
    const authority = owner.ledger.getCoordinatorAuthority();
    if (!authority) throw new Error('Missing authority.');
    let lost = false;
    let removeIndex = false;
    const db = {
      ...harness.db,
      async transactionWrite(
        /** @type {Parameters<typeof harness.db.transactionWrite>[0]} */ params,
      ) {
        await harness.db.transactionWrite(params);
        if (
          params.putRequests?.some((item) =>
            String(item.record.sort_key).endsWith(session),
          )
        ) {
          lost = true;
          throw new Error('lost login reply');
        }
      },
      async get(/** @type {Parameters<typeof harness.db.get>[0]} */ params) {
        if (removeIndex && String(params.sortKeyValue).endsWith(session))
          return undefined;
        return await harness.db.get(params);
      },
    };
    const ledger = createExecutionLedger({
      db,
      tableName: TABLE_NAME,
      payloadStore: harness.payloadStore,
    }).bindCoordinatorAuthority(authority);
    const resident = () =>
      createResidentScheduleObserver({
        ...owner,
        ledger,
        controlContext: { db, tableName: TABLE_NAME },
      });
    const one = resident();
    await one.observe({ observedAt: ACTIVATION_AT });
    expect(lost).toBe(true);
    const [entry] = (await ledger.listRuns({ appId: APP_ID })).items;
    await requestWorkflowLedgerRunCancellation({
      ledger,
      runId: entry.runId,
      requestId: 'settle',
    });
    const two = resident();
    await expect(
      two.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    removeIndex = true;
    await expect(
      resident().observe({ observedAt: 4 * MINUTE }),
    ).rejects.toThrow(/index/);
    expect((await ledger.listRuns({ appId: APP_ID })).items).toHaveLength(2);
  });

  test.each(['before', 'after'])(
    'a lost catch-up login index %s handoff cannot admit a second login',
    async (when) => {
      const harness = createHarness();
      const calendar = {
        overlap: /** @type {const} */ ('coalesce'),
        runAtLogin: /** @type {const} */ (true),
      };
      const first = createExecutionContext('3,5 * * * *', calendar);
      const session = `wls1_${digest('catch-up').value}`;
      const login = await selectResident(
        harness,
        first.execution,
        undefined,
        session,
      );
      const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      await harness.scheduleControl.activate({
        ...schedule,
        revisionId: login.revisionId,
        definitionId: first.binding.definitionId,
        owner: login.ownership,
        observedAt: ACTIVATION_AT,
      });
      await login.observer.observe({ observedAt: 4 * MINUTE });
      const receipt = await harness.scheduleControl.getLoginOccurrence({
        ...schedule,
        sessionId: session,
      });
      if (!receipt) throw new Error('Missing fixture login.');
      expect(receipt.cause.loginMode).toBe('catch-up');
      await requestWorkflowLedgerRunCancellation({
        ledger: login.ledger,
        runId: receipt.runId,
        requestId: 'settle-catch-up',
      });
      await login.change('pause', 0, 4);
      const barrier = createCoordinatorQuiescenceBarrier(
        harness.controlContext,
      );
      const closed = await barrier.get({ appId: APP_ID });
      const cursor = await harness.scheduleControl.getCursor(schedule);
      if (!cursor) throw new Error('Missing fixture cursor.');
      const next = createExecutionContext('3,5 * * * *', {
        ...calendar,
        source: 'upgrade',
      });
      const replacement = await selectResident(
        harness,
        next.execution,
        await login.stop(),
        session,
      );
      const switchRevision = () =>
        replacement.change('handoff', 1, 5, {
          fromRevisionId: login.revisionId,
        });
      if (when === 'after') {
        await switchRevision();
        // A past login corroborates the session index. It is not a fresh
        // occurrence of the new definition, even at the exclusive boundary.
        expect(
          await inspectScheduleWindow(
            harness.scheduleControl,
            next.binding,
            5 * MINUTE,
          ),
        ).toMatchObject({
          last: null,
          due: 5 * MINUTE,
          binding: 'current',
        });
      }
      await harness.db.transactionWrite({
        tableName: TABLE_NAME,
        deleteRequests: [
          {
            keyName: 'run_id',
            keyValue: scheduleCursorFence(cursor).keyValue,
            sortKeyName: 'sort_key',
            sortKeyValue: `schedule-control/v1/login/${session}`,
          },
        ],
      });
      expect(
        await harness.scheduleControl.getLoginOccurrence({
          ...schedule,
          sessionId: session,
        }),
      ).toBeNull();
      // The next missed minute has a different ordinary occurrence ID. Reopening
      // here would let it satisfy the *same* session for a second time.
      if (when === 'before') {
        await expect(switchRevision()).rejects.toThrow(/index/);
        expect(await barrier.get({ appId: APP_ID })).toEqual(closed);
        expect(await harness.scheduleControl.getCursor(schedule)).toEqual(
          cursor,
        );
      } else {
        await expect(
          replacement.observer.observe({ observedAt: 5 * MINUTE }),
        ).rejects.toThrow(/index/);
      }
      expect(
        (await harness.ledger.listRuns({ appId: APP_ID })).items,
      ).toHaveLength(1);
    },
  );

  test('a paused login waits for prior work, and distinct sessions in one minute have distinct runs', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext('15 3 * * 0', {
      runAtLogin: true,
      overlap: 'coalesce',
    });
    const first = `wls1_${digest('first').value}`;
    const second = `wls1_${digest('next').value}`;
    const a = await selectResident(harness, execution, undefined, first);
    await a.observer.observe({ observedAt: ACTIVATION_AT });
    const runs = async () =>
      (await harness.ledger.listRuns({ appId: APP_ID })).items;
    const original = (await runs())[0];
    await a.change('pause', 0, 2);
    const b = await selectResident(harness, execution, await a.stop(), second);
    await expect(
      b.observer.observe({ observedAt: ACTIVATION_AT + 10 }),
    ).resolves.toMatchObject({ admitted: 0 });
    await b.change('resume', 1, 2);
    await expect(
      b.observer.observe({ observedAt: ACTIVATION_AT + 20 }),
    ).resolves.toMatchObject({ admitted: 0 });
    await requestWorkflowLedgerRunCancellation({
      ledger: b.ledger,
      runId: original.runId,
      requestId: 'finish',
    });
    await expect(
      b.observer.observe({ observedAt: ACTIVATION_AT + 30 }),
    ).resolves.toMatchObject({ admitted: 1 });
    const c = await selectResident(harness, execution, await b.stop(), first);
    await expect(
      c.observer.observe({ observedAt: ACTIVATION_AT + 40 }),
    ).resolves.toMatchObject({ admitted: 0 });
    expect(new Set((await runs()).map((run) => run.runId)).size).toBe(2);
  });

  test('a repeated wall time is not admitted again on restart, clock rollback or handoff', async () => {
    const harness = createHarness();
    const cron = '30 1 * * *';
    const ny = createExecutionContext(cron, {
      timeZone: 'America/New_York',
      overlap: 'coalesce',
    });
    const one = await selectResident(harness, ny.execution);
    const first = Date.parse('2026-11-01T05:30Z');
    const second = first + 60 * MINUTE;
    await one.observer.observe({ observedAt: first - MINUTE });
    await expect(
      one.observer.observe({ observedAt: first }),
    ).resolves.toMatchObject({ admitted: 1 });
    const { runId } = expectedOccurrence(ny.binding, first);
    await requestWorkflowLedgerRunCancellation({
      ledger: one.ledger,
      runId,
      requestId: 'settled',
    });
    const next = await selectResident(harness, ny.execution, await one.stop());
    for (const observedAt of [first - MINUTE, first, second, first, second]) {
      await expect(
        next.observer.observe({ observedAt }),
      ).resolves.toMatchObject({ admitted: 0 });
    }
    expect(
      await inspectScheduleWindow(harness.scheduleControl, ny.binding, second),
    ).toMatchObject({
      timeZone: 'America/New_York',
      horizon: second,
      last: { scheduledAt: first, runId },
      due: null,
      next: Date.parse('2026-11-02T06:30Z'),
    });
    await next.change('pause', 0, second / MINUTE);
    const west = createExecutionContext(cron, {
      timeZone: 'America/Los_Angeles',
      overlap: 'coalesce',
    });
    expect(west.binding.definitionId).not.toBe(ny.binding.definitionId);
    const replacement = await selectResident(
      harness,
      west.execution,
      await next.stop(),
    );
    const source = { fromRevisionId: next.revisionId };
    await expect(
      replacement.change('handoff', 1, second / MINUTE, source),
    ).rejects.toThrow(/boundaries/);
    await replacement.change('handoff', 1, second / MINUTE, {
      ...source,
      resetSchedules: [SCHEDULE_ID],
    });
    const pacific = Date.parse('2026-11-01T08:30Z');
    await expect(
      replacement.observer.observe({ observedAt: pacific + 60 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    expect(
      await inspectScheduleWindow(
        harness.scheduleControl,
        west.binding,
        pacific + 60 * MINUTE,
      ),
    ).toMatchObject({
      timeZone: 'America/Los_Angeles',
      last: { scheduledAt: pacific, skipped: null },
      due: null,
    });
    expect(
      (await harness.ledger.listRuns({ appId: APP_ID })).items,
    ).toHaveLength(2);
  });

  test.each(['allow', 'coalesce'])(
    'bounds outstanding work only for opt-in coalescing: %s',
    async (overlap) => {
      const harness = createHarness();
      const ownership = await claimResident(harness.ownershipStore);
      const { binding, execution } = createExecutionContext('* * * * *', {
        overlap: overlap === 'allow' ? 'allow' : 'coalesce',
        second: true,
      });
      const options = {
        ledger: harness.ledger,
        execution,
        controlContext: harness.controlContext,
        ownership,
      };
      const observer = createResidentScheduleObserver(options);
      await observer.observe({ observedAt: ACTIVATION_AT });
      await observer.observe({ observedAt: 3 * MINUTE });
      await observer.observe({ observedAt: 4 * MINUTE });
      const replacement = createResidentScheduleObserver(options);
      await replacement.observe({ observedAt: 5 * MINUTE });
      await replacement.observe({ observedAt: 6 * MINUTE });
      const history = await harness.ledger.listRuns({ appId: APP_ID });
      expect(history.items).toHaveLength(overlap === 'allow' ? 5 : 2);
      const initial = expectedOccurrence(binding, 3 * MINUTE);
      const pending = await inspectScheduleWindow(
        harness.scheduleControl,
        binding,
        6 * MINUTE,
      );
      if (overlap === 'allow') {
        expect(pending).toMatchObject({ horizon: 6 * MINUTE, due: null });
        return;
      }
      expect(pending).toMatchObject({
        last: { scheduledAt: 3 * MINUTE, runId: initial.runId },
        horizon: 3 * MINUTE,
        due: 6 * MINUTE,
        earlierDueCount: 2,
        next: 7 * MINUTE,
      });
      expect(JSON.stringify(pending)).not.toContain('requestedBy');
      await requestWorkflowLedgerRunCancellation({
        ledger: harness.ledger,
        runId: initial.runId,
        requestId: 'finish-active',
      });
      await expect(
        replacement.observe({ observedAt: 6 * MINUTE + 1 }),
      ).resolves.toMatchObject({ admitted: 1 });
      const latest = expectedOccurrence(binding, 6 * MINUTE);
      expect(
        await harness.scheduleControl.getOccurrence({
          occurrenceId: latest.cause.occurrenceId,
        }),
      ).toMatchObject({
        scheduledAt: 6 * MINUTE,
        skipped: {
          count: 2,
          firstScheduledAtMs: 4 * MINUTE,
          lastScheduledAtMs: 5 * MINUTE,
        },
      });
      expect(
        (await harness.ledger.listRuns({ appId: APP_ID })).items,
      ).toHaveLength(3);
    },
  );

  test('keeps a sparse coalescing cursor at its blocked slot until audited retirement', async () => {
    const harness = createHarness();
    const { binding, execution } = createExecutionContext('3,8,16 * * * *', {
      overlap: 'coalesce',
    });
    const first = await selectResident(harness, execution);
    await first.observer.observe({ observedAt: ACTIVATION_AT });
    await first.observer.observe({ observedAt: 6 * MINUTE });
    const { runId } = expectedOccurrence(binding, 3 * MINUTE);
    const ready = await first.ledger.rebuildRun(runId);
    if (!ready?.workflowCursor) throw new Error('Missing scheduled workflow.');
    const { continuationId, version, stepId, stepIndex } = ready.workflowCursor;
    const { invocationId, generation, activityId } = ready.invocations[0];
    const result = await runWorkflowLedgerActivity({
      ledger: first.ledger,
      appId: APP_ID,
      revisionId: binding.revisionId,
      runId,
      workflowId: WORKFLOW_ID,
      planId: binding.planId,
      invocationId,
      generation,
      activityId,
      cursor: { continuationId, version, stepId, stepIndex },
      async executeAttempt() {
        throw new Error('lost response');
      },
    });
    expect(result.run.status).toBe('BLOCKED');
    const next = await selectResident(harness, execution, await first.stop());
    for (const minute of [4, 7, 8, 17]) {
      await expect(
        next.observer.observe({ observedAt: minute * MINUTE }),
      ).resolves.toMatchObject({ advanced: 0, admitted: 0 });
    }
    expect(
      await inspectScheduleWindow(
        harness.scheduleControl,
        binding,
        17 * MINUTE,
      ),
    ).toMatchObject({
      horizon: 3 * MINUTE,
      due: 16 * MINUTE,
      earlierDueCount: 1,
      next: 63 * MINUTE,
    });
    await next.change('pause', 0, 17);
    await expect(
      checkLocalWorkerSelection(harness.ledger, harness.controlContext, {
        appId: APP_ID,
        revisionId: REVISION_B,
      }),
    ).rejects.toThrow(/not quiescent/);
    await next.change('resume', 1, 17);
    const blocked = await next.ledger.rebuildRun(runId);
    if (!blocked) throw new Error('Missing blocked run.');
    const retired = await next.ledger.retireUnknownWorkflowActivity({
      actor: { kind: 'local', id: 'operator' },
      decision: {
        runId,
        requestId: 'retire-blocked-slot',
        expectedVersion: blocked.run.version,
        attemptId: blocked.attempts[0].attemptId,
        uncertaintyEventId: blocked.events.at(-1)?.event_id,
        reason: 'no transcript',
        effectCheckRef: 'private-check',
        runnerStopped: true,
        helpersStopped: true,
        noTranscript: true,
      },
    });
    expect(retired.run.status).toBe('RETIRED_UNKNOWN');
    await expect(
      next.observer.observe({ observedAt: 17 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    const latest = expectedOccurrence(binding, 16 * MINUTE);
    expect(
      await harness.scheduleControl.getOccurrence({
        occurrenceId: latest.cause.occurrenceId,
      }),
    ).toMatchObject({
      throughInclusive: 16 * MINUTE,
      skipped: { count: 1, firstScheduledAtMs: 8 * MINUTE },
    });
    expect((await harness.ledger.rebuildRun(runId))?.attempts).toEqual(
      blocked.attempts,
    );
    await requestWorkflowLedgerRunCancellation({
      ledger: next.ledger,
      runId: latest.runId,
      requestId: 'done',
    });
    await expect(
      next.observer.observe({ observedAt: 19 * MINUTE }),
    ).resolves.toMatchObject({ advanced: 1, admitted: 0 });
    await expect(
      next.observer.observe({ observedAt: 63 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
  });

  test.each(['absent', 'workflow', 'run', 'window'])(
    'refuses to admit after unverifiable coalesced evidence: %s',
    async (fault) => {
      const harness = createHarness();
      const { binding, execution } = createExecutionContext(undefined, {
        overlap: 'coalesce',
      });
      const owner = await selectResident(harness, execution);
      await owner.observer.observe({ observedAt: ACTIVATION_AT });
      await owner.observer.observe({ observedAt: 3 * MINUTE });
      const slot = expectedOccurrence(binding, 3 * MINUTE);
      await requestWorkflowLedgerRunCancellation({
        ledger: owner.ledger,
        runId: slot.runId,
        requestId: 'finish',
      });
      const db = {
        ...harness.db,
        async get(/** @type {Parameters<typeof harness.db.get>[0]} */ params) {
          const row = await harness.db.get(params);
          if (
            row?.record_kind !== 'schedule-occurrence' ||
            row.occurrence_id !== slot.cause.occurrenceId
          )
            return row;
          if (fault === 'absent') return undefined;
          if (fault === 'workflow')
            return { ...row, workflow_id: 'another-workflow' };
          if (fault === 'window')
            return {
              ...row,
              through_inclusive: 4 * MINUTE,
              scanned_minute_count: 2,
              created_at: 4 * MINUTE,
            };
          return row;
        },
      };
      const authority = owner.ledger.getCoordinatorAuthority();
      if (!authority) throw new Error('Missing authority.');
      const ledger = createExecutionLedger({
        db,
        tableName: TABLE_NAME,
        payloadStore: harness.payloadStore,
      }).bindCoordinatorAuthority(authority);
      const observer = createResidentScheduleObserver({
        ...owner,
        controlContext: { ...harness.controlContext, db },
        ledger:
          fault === 'run' ? { ...ledger, getRun: async () => null } : ledger,
      });
      await expect(
        observer.observe({ observedAt: 6 * MINUTE }),
      ).rejects.toThrow(/preceding schedule occurrence/);
      expect(
        (await harness.ledger.listRuns({ appId: APP_ID })).items,
      ).toHaveLength(1);
      expect(
        await harness.scheduleControl.getCursor({
          appId: APP_ID,
          scheduleId: SCHEDULE_ID,
        }),
      ).toMatchObject({ horizon: 3 * MINUTE });
    },
  );

  test('does not reopen a coordinator recovery barrier as a local pause', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext();
    const owner = await selectResident(harness, execution);
    await owner.observer.observe({ observedAt: ACTIVATION_AT });
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const authority = owner.ledger.getCoordinatorAuthority();
    if (!authority) throw new Error('Missing authority.');
    const closed = await barrier.close({
      authority,
      predecessor: null,
      requestId: 'snapshot-seal',
    });
    await expect(owner.change('resume', 1, 4)).rejects.toThrow(
      /coordinator recovery/,
    );
    await expect(
      owner.observer.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toThrow(/coordinator recovery/);
    expect(await barrier.get({ appId: APP_ID })).toEqual(closed.barrier);
    expect(
      (await harness.ledger.listRuns({ appId: APP_ID })).items,
    ).toHaveLength(0);
  });

  test('generic barrier transitions cannot discard a local pause or its selected revision', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext();
    const owner = await selectResident(harness, execution);
    await owner.observer.observe({ observedAt: ACTIVATION_AT });
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const authority = owner.ledger.getCoordinatorAuthority();
    if (!authority) throw new Error('Missing authority.');
    await expect(
      barrier.close({
        authority,
        predecessor: null,
        requestId: 'local-admission:pause:unbound',
      }),
    ).rejects.toThrow(/local admission/i);
    await owner.change('pause', 0, 3);
    const paused = await barrier.get({ appId: APP_ID });
    if (!paused) throw new Error('Missing pause.');
    await expect(
      barrier.reopen({
        authority,
        predecessor: paused,
        requestId: 'recovery-reopen',
      }),
    ).rejects.toThrow(/local admission/i);
    expect(await barrier.get({ appId: APP_ID })).toEqual(paused);

    const next = await selectResident(harness, execution, await owner.stop());
    const replacement = next.ledger.getCoordinatorAuthority();
    if (!replacement) throw new Error('Missing replacement.');
    await expect(
      barrier.adopt({
        authority: replacement,
        predecessor: paused,
        requestId: 'recovery-adopt',
      }),
    ).rejects.toThrow(/local admission/i);
    await next.change('resume', 1, 4);
    const selected = await barrier.get({ appId: APP_ID });
    await expect(
      barrier.close({
        authority: replacement,
        predecessor: selected,
        requestId: 'recovery-close',
      }),
    ).rejects.toThrow(/local admission/i);
    expect(await barrier.get({ appId: APP_ID })).toEqual(selected);
    await expect(
      checkLocalWorkerSelection(harness.ledger, harness.controlContext, {
        appId: APP_ID,
        revisionId: REVISION_B,
      }),
    ).rejects.toThrow(/selected local/);
  });

  test('racing observation invalidates a prepared pause and a lost close reply retains the winning cursor', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext(undefined, {
      overlap: 'coalesce',
    });
    const owner = await selectResident(harness, execution);
    await owner.observer.observe({ observedAt: ACTIVATION_AT });
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const race = {
      ...harness.db,
      async transactionWrite(
        /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
      ) {
        await owner.observer.observe({ observedAt: 3 * MINUTE });
        await harness.db.transactionWrite(params);
      },
    };
    await expect(owner.change('pause', 0, 3, { db: race })).rejects.toThrow();
    expect(await barrier.get({ appId: APP_ID })).toBeNull();
    const lostReply = {
      ...harness.db,
      async transactionWrite(
        /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
      ) {
        await harness.db.transactionWrite(params);
        throw new Error('lost close response');
      },
    };
    await expect(
      owner.change('pause', 0, 4, { db: lostReply }),
    ).resolves.toMatchObject({ version: 1, state: 'CLOSED' });
    const pause = localPause(await barrier.get({ appId: APP_ID }));
    if (!pause) throw new Error('Missing durable pause.');
    const review = await inspectScheduleHandoff(
      harness.controlContext,
      APP_ID,
      pause,
      resolveManifestScheduleBindings(execution),
    );
    expect(review.previous.get(SCHEDULE_ID)?.horizon).toBe(3 * MINUTE);
    const changed = {
      ...harness.db,
      async transactionWrite(
        /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
      ) {
        await harness.db.update({
          tableName: TABLE_NAME,
          keyName: 'run_id',
          sortKeyName: 'sort_key',
          keyValue: review.fence.keyValue,
          sortKeyValue: review.fence.sortKeyValue,
          updates: [{ property: ['watermark'], propertyValue: '{}' }],
        });
        await harness.db.transactionWrite(params);
      },
    };
    await expect(
      owner.change('resume', 1, 5, { db: changed }),
    ).rejects.toThrow();
    await expect(owner.change('resume', 1, 5)).rejects.toThrow(
      /Invalid local admission watermark/,
    );
    expect(await barrier.get({ appId: APP_ID })).toMatchObject({
      state: 'CLOSED',
      version: 1,
    });
  });

  test('resuming requires the exact cursors captured at pause', async () => {
    const harness = createHarness();
    const { execution } = createExecutionContext();
    const owner = await selectResident(harness, execution);
    await owner.observer.observe({ observedAt: ACTIVATION_AT });
    await owner.change('pause', 0, 3);
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const closed = await barrier.get({ appId: APP_ID });
    const db = {
      ...harness.db,
      async transactionWrite(
        /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
      ) {
        // Lose the durable cursor after the operator has reviewed the watermark.
        const cursor = await harness.scheduleControl.getCursor({
          appId: APP_ID,
          scheduleId: SCHEDULE_ID,
        });
        if (!cursor) throw new Error('Missing cursor.');
        await harness.db.transactionWrite({
          tableName: TABLE_NAME,
          deleteRequests: [scheduleCursorFence(cursor)],
        });
        await harness.db.transactionWrite(params);
      },
    };
    await expect(owner.change('resume', 1, 6, { db })).rejects.toThrow();
    expect(await barrier.get({ appId: APP_ID })).toEqual(closed);
    expect(
      await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).toBeNull();
  });

  test.each(['resume', 'handoff'])(
    'a restart cannot silently reset a lost cursor after %s',
    async (action) => {
      const harness = createHarness();
      const original = createExecutionContext().execution;
      const first = await selectResident(harness, original);
      await first.observer.observe({ observedAt: ACTIVATION_AT });
      await first.change('pause', 0, 3);
      const selected =
        action === 'resume'
          ? first
          : await selectResident(
              harness,
              createExecutionContext('* * * * *', { source: 'replacement' })
                .execution,
              await first.stop(),
            );
      if (action === 'resume') await selected.change('resume', 1, 4);
      else
        await selected.change('handoff', 1, 4, {
          fromRevisionId: first.revisionId,
        });
      const scope = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      const cursor = await harness.scheduleControl.getCursor(scope);
      if (!cursor) throw new Error('Missing fixture cursor.');
      expect(cursor.horizon).toBe(2 * MINUTE);
      const predecessor = await selected.stop();
      await harness.db.transactionWrite({
        tableName: TABLE_NAME,
        deleteRequests: [scheduleCursorFence(cursor)],
      });
      const restart = await selectResident(
        harness,
        selected.execution,
        predecessor,
      );
      // Re-activating at minute six would discard four unobserved slots.
      await expect(
        restart.observer.observe({ observedAt: 6 * MINUTE }),
      ).rejects.toThrow(/cursor/);
      expect(await harness.scheduleControl.getCursor(scope)).toBeNull();
      expect(
        (await harness.ledger.listRuns({ appId: APP_ID })).items,
      ).toHaveLength(0);
    },
  );

  test('drains through a local admission pause and catches up only after explicit reopen', async () => {
    const harness = createHarness();
    const { binding, execution } = createExecutionContext();
    const first = await selectResident(harness, execution);
    const { observer, ledger } = first;
    await observer.observe({ observedAt: ACTIVATION_AT });
    const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
    const before = await harness.scheduleControl.getCursor(schedule);
    const closed = await first.change('pause', 0, 2);
    expect(await first.change('pause', 0, 3)).toEqual(closed);
    await expect(
      observer.observe({ observedAt: 3 * MINUTE }),
    ).resolves.toMatchObject({
      admitted: 0,
      advanced: 0,
    });
    const second = await selectResident(harness, execution, await first.stop());
    const fresh = second.observer;
    await expect(
      observer.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toBeInstanceOf(ResidentScheduleOwnershipLostError);
    await expect(
      fresh.observe({ observedAt: 4 * MINUTE }),
    ).resolves.toMatchObject({
      admitted: 0,
      advanced: 0,
    });
    expect(await harness.scheduleControl.getCursor(schedule)).toEqual(before);
    expect((await ledger.listRuns({ appId: APP_ID })).items).toEqual([]);
    const resumed = await second.change('resume', 1, 5);
    expect(resumed).toMatchObject({ version: 3, state: 'OPEN' });
    expect(await second.change('resume', 1, 5)).toEqual(resumed);
    await expect(second.change('pause', 0, 5)).rejects.toThrow(/changed/);
    await expect(
      fresh.observe({ observedAt: 5 * MINUTE }),
    ).resolves.toMatchObject({
      admitted: 1,
      advanced: 0,
    });
    const latest = expectedOccurrence(binding, 5 * MINUTE);
    expect((await ledger.listRuns({ appId: APP_ID })).items).toMatchObject([
      { runId: latest.runId },
    ]);
    expect(
      await harness.scheduleControl.getOccurrence({
        occurrenceId: latest.cause.occurrenceId,
      }),
    ).toMatchObject({
      skipped: { count: 2 },
      windowAfterExclusive: 2 * MINUTE,
    });
  });

  test('the 94-schedule transaction limit counts removed as well as added calendars before adoption', async () => {
    const harness = createHarness();
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const extraSchedules = Array.from({ length: 93 }, (_, i) => `daily-${i}`);
    const { execution } = createExecutionContext(undefined, { extraSchedules });
    const first = await selectResident(harness, execution);
    await first.observer.observe({ observedAt: ACTIVATION_AT });
    await first.change('pause', 0, 3);
    await first.change('resume', 1, 3);
    await first.change('pause', 2, 3);
    const closed = await barrier.get({ appId: APP_ID });
    const tooMany = await selectResident(
      harness,
      createExecutionContext(undefined, {
        extraSchedules: [...extraSchedules.slice(1), 'new-name'],
      }).execution,
      await first.stop(),
    );
    await expect(
      tooMany.change('handoff', 3, 4, {
        fromRevisionId: first.revisionId,
        resetSchedules: ['daily-0', 'new-name'],
      }),
    ).rejects.toThrow(/94 distinct schedules/);
    expect(await barrier.get({ appId: APP_ID })).toEqual(closed);
    expect(
      await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: 'new-name',
      }),
    ).toBeNull();
    const next = await selectResident(
      harness,
      createExecutionContext(undefined, { extraSchedules, source: 'upgrade' })
        .execution,
      await tooMany.stop(),
    );
    await expect(
      next.change('handoff', 3, 5, { fromRevisionId: first.revisionId }),
    ).resolves.toMatchObject({ state: 'OPEN', version: 5 });
    for (const scheduleId of [SCHEDULE_ID, ...extraSchedules]) {
      expect(
        await harness.scheduleControl.getCursor({ appId: APP_ID, scheduleId }),
      ).toMatchObject({ horizon: 2 * MINUTE, revisionId: next.revisionId });
    }
  });

  test('handoff and rollback preserve the closed watermark, reject outstanding work and fence the old revision', async () => {
    const harness = createHarness();
    const a = createExecutionContext('* * * * *', { overlap: 'coalesce' });
    const b = createExecutionContext('* * * * *', {
      overlap: 'coalesce',
      source: 'upgraded',
    });
    const old = await selectResident(harness, a.execution);
    const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
    await old.observer.observe({ observedAt: ACTIVATION_AT });
    await old.observer.observe({ observedAt: 3 * MINUTE });
    await old.change('pause', 0, 3);
    const select = () =>
      checkLocalWorkerSelection(
        harness.ledger,
        harness.controlContext,
        b.binding,
      );
    await expect(select()).rejects.toThrow(/nonterminal|quiescent/i);
    const first = expectedOccurrence(a.binding, 3 * MINUTE);
    await requestWorkflowLedgerRunCancellation({
      ledger: old.ledger,
      runId: first.runId,
      requestId: 'cancel-first',
    });
    await select();
    const candidate = await selectResident(
      harness,
      b.execution,
      await old.stop(),
    );
    await candidate.observer.observe({ observedAt: 5 * MINUTE });
    await expect(candidate.change('resume', 1, 5)).rejects.toThrow(
      /exact paused/,
    );
    expect(await harness.scheduleControl.getCursor(schedule)).toMatchObject({
      horizon: 3 * MINUTE,
      revisionId: old.revisionId,
    });
    const swap = { fromRevisionId: old.revisionId };
    const switched = await candidate.change('handoff', 1, 6, swap);
    expect(switched).toMatchObject({
      version: 3,
      state: 'OPEN',
      revisionId: candidate.revisionId,
    });
    expect(await candidate.change('handoff', 1, 7, swap)).toEqual(switched);
    await expect(
      checkLocalWorkerSelection(
        harness.ledger,
        harness.controlContext,
        a.binding,
      ),
    ).rejects.toThrow(/selected local/);
    await expect(
      harness.scheduleControl.activate({
        ...schedule,
        revisionId: old.revisionId,
        definitionId: a.binding.definitionId,
        owner: candidate.ownership,
        observedAt: 7 * MINUTE,
      }),
    ).rejects.toThrow(/selected local/);
    await expect(
      harness.ledger.createWorkflowRun({
        appId: APP_ID,
        runId: createWorkflowRunId({
          appId: APP_ID,
          idempotencyKey: 'late-start',
        }),
        revisionId: old.revisionId,
        workflowId: WORKFLOW_ID,
        definition: a.binding.workflowPlanPayload.definition,
        input: {},
        callerMetadata: {},
        transitionId: 'late-start',
        actor: { kind: 'operator', id: 'tester' },
      }),
    ).rejects.toThrow(/selected local/);
    // Crash after the atomic switch and before the first poll.
    const next = await selectResident(
      harness,
      b.execution,
      await candidate.stop(),
    );
    await expect(
      next.observer.observe({ observedAt: 7 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    await expect(
      next.observer.observe({ observedAt: 7 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 0 });
    const latest = expectedOccurrence(b.binding, 7 * MINUTE);
    expect(
      await harness.scheduleControl.getOccurrence({
        occurrenceId: latest.cause.occurrenceId,
      }),
    ).toMatchObject({
      revisionId: next.revisionId,
      skipped: { count: 3 },
      windowAfterExclusive: 3 * MINUTE,
    });
    await requestWorkflowLedgerRunCancellation({
      ledger: next.ledger,
      runId: latest.runId,
      requestId: 'cancel-second',
    });
    await next.change('pause', 3, 7);
    const rollback = await selectResident(
      harness,
      a.execution,
      await next.stop(),
    );
    await rollback.change('handoff', 4, 10, {
      fromRevisionId: next.revisionId,
    });
    await rollback.observer.observe({ observedAt: 10 * MINUTE });
    const restored = expectedOccurrence(a.binding, 10 * MINUTE);
    expect(
      await harness.scheduleControl.getOccurrence({
        occurrenceId: restored.cause.occurrenceId,
      }),
    ).toMatchObject({
      revisionId: old.revisionId,
      skipped: { count: 2 },
      windowAfterExclusive: 7 * MINUTE,
    });
    expect(
      (await harness.ledger.listRuns({ appId: APP_ID })).items,
    ).toHaveLength(3);
  });

  test('requires exact reset names, stays closed on interrupted adoption and reconciles a lost compound reply', async () => {
    const harness = createHarness();
    const a = createExecutionContext(undefined, { second: true });
    const b = createExecutionContext(undefined, {
      second: true,
      input: 'new-input',
    });
    const old = await selectResident(harness, a.execution);
    await old.observer.observe({ observedAt: ACTIVATION_AT });
    await old.change('pause', 0, 2);
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const pause = localPause(await barrier.get({ appId: APP_ID }));
    if (!pause) throw new Error('Missing pause');
    const report = await inspectScheduleHandoff(
      harness.controlContext,
      APP_ID,
      pause,
      resolveManifestScheduleBindings(b.execution),
    );
    expect(report.resetSchedules).toEqual([SCHEDULE_ID]);
    const candidate = await selectResident(
      harness,
      b.execution,
      await old.stop(),
    );
    const source = { fromRevisionId: old.revisionId };
    await expect(candidate.change('handoff', 1, 4, source)).rejects.toThrow(
      /boundaries/,
    );
    await expect(
      candidate.change('handoff', 1, 4, {
        ...source,
        resetSchedules: ['independent', SCHEDULE_ID],
      }),
    ).rejects.toThrow(/boundaries/);
    const swap = { ...source, resetSchedules: [SCHEDULE_ID] };
    const fault = (/** @type {boolean} */ after) => ({
      ...harness.db,
      async transactionWrite(
        /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
      ) {
        const reopened = params.putRequests?.some(
          (item) => item.record.last_action === 'reopen',
        );
        if (!reopened || after) await harness.db.transactionWrite(params);
        if (reopened) throw new Error('simulated interruption');
      },
    });
    await expect(
      candidate.change('handoff', 1, 4, { ...swap, db: fault(false) }),
    ).rejects.toThrow();
    expect(await barrier.get({ appId: APP_ID })).toMatchObject({
      version: 2,
      state: 'CLOSED',
      lastAction: 'adopt',
    });
    expect(
      await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).toMatchObject({ horizon: 2 * MINUTE, revisionId: old.revisionId });
    const replacement = await selectResident(
      harness,
      b.execution,
      await candidate.stop(),
    );
    await expect(
      replacement.change('handoff', 2, 6, { ...swap, db: fault(true) }),
    ).resolves.toMatchObject({ state: 'OPEN', version: 4 });
    expect(
      await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).toMatchObject({
      horizon: 6 * MINUTE,
      revisionId: replacement.revisionId,
    });
    expect(
      await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: 'independent',
      }),
    ).toMatchObject({
      horizon: 2 * MINUTE,
      revisionId: replacement.revisionId,
    });
    await expect(
      replacement.observer.observe({ observedAt: 6 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
    await expect(
      replacement.observer.observe({ observedAt: 7 * MINUTE }),
    ).resolves.toMatchObject({ admitted: 1 });
  });

  test.each([
    {
      label: 'due occurrence admission',
      cron: '* * * * *',
      expected: { admitted: 1, advanced: 0 },
    },
    {
      label: 'empty-window cursor advancement',
      cron: '0 * * * *',
      expected: { admitted: 0, advanced: 1 },
    },
  ])(
    'uses its ledger authority exactly once per transaction for $label and stops after takeover',
    async ({ cron, expected }) => {
      const harness = createHarness();
      const ownership = await claimResident(harness.ownershipStore);
      const { execution } = createExecutionContext(cron);
      const authority = createCoordinatorAuthority({
        db: harness.db,
        tableName: TABLE_NAME,
      });
      const acquired = await authority.acquire({
        appId: APP_ID,
        coordinatorId: ownership.sessionId,
        requestId: 'schedule-observer-authority-a',
      });
      /** @type {import('../../src/storage/base.js').TransactionWriteParams[]} */
      const transactions = [];
      const observedDb = {
        ...harness.db,
        async transactionWrite(
          /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
        ) {
          transactions.push(params);
          return await harness.db.transactionWrite(params);
        },
      };
      const ledger = createExecutionLedger({
        db: observedDb,
        tableName: TABLE_NAME,
        payloadStore: harness.payloadStore,
        coordinatorAuthority: acquired.authority,
      });
      const observer = createResidentScheduleObserver({
        ledger,
        execution,
        controlContext: { db: observedDb, tableName: TABLE_NAME },
        ownership,
      });

      await observer.observe({ observedAt: ACTIVATION_AT });
      await expect(
        observer.observe({ observedAt: 3 * MINUTE + 999 }),
      ).resolves.toMatchObject(expected);

      const fence = createCoordinatorAuthorityFence(acquired.authority);
      expect(transactions).toHaveLength(2);
      for (const transaction of transactions) {
        const authorityChecks = (transaction.conditionChecks || []).filter(
          (check) =>
            check.keyName === fence.keyName &&
            check.keyValue === fence.keyValue &&
            check.sortKeyName === fence.sortKeyName &&
            check.sortKeyValue === fence.sortKeyValue,
        );
        expect(authorityChecks).toEqual([fence]);
      }
      const cursor = await harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      });
      await authority.takeover({
        appId: APP_ID,
        coordinatorId: 'schedule-observer-authority-b',
        requestId: 'schedule-observer-takeover-b',
        observedAuthority: acquired.authority,
        confirmAuthorityReplacement: true,
      });

      // No new minute or due work is needed to stop a taken-over observer.
      await expect(
        observer.observe({ observedAt: 3 * MINUTE + 1_999 }),
      ).rejects.toBeInstanceOf(CoordinatorAuthorityStaleError);
      expect(transactions).toHaveLength(2);
      await expect(
        harness.scheduleControl.getCursor({
          appId: APP_ID,
          scheduleId: SCHEDULE_ID,
        }),
      ).resolves.toEqual(cursor);
    },
  );

  test('rejects ledger authority for another application before observing', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const authority = createCoordinatorAuthority({
      db: harness.db,
      tableName: TABLE_NAME,
    });
    const acquired = await authority.acquire({
      appId: 'another-scheduled-application',
      coordinatorId: 'another-coordinator',
      requestId: 'another-coordinator-acquire',
    });

    expect(() =>
      createResidentScheduleObserver({
        ledger: harness.ledger.bindCoordinatorAuthority(acquired.authority),
        execution,
        controlContext: harness.controlContext,
        ownership,
      }),
    ).toThrow(/coordinator authority must match its execution application/i);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toBeNull();
  });

  test('becomes ready without inventing work for an unscheduled application', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const execution = createUnscheduledExecution();
    const controller = new AbortController();
    let readyCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        now: () => ACTIVATION_AT,
        wait: () => controller.abort(),
        onReady: () => {
          readyCount += 1;
        },
      }),
    ).resolves.toEqual({
      observations: 1,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    expect(readyCount).toBe(1);
  });

  test('uses its first observation as an exclusive activation horizon', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { binding, execution } = createExecutionContext();
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
    });

    await expect(
      observer.observe({ observedAt: ACTIVATION_AT }),
    ).resolves.toEqual({
      observedAt: ACTIVATION_AT,
      throughInclusive: 2 * MINUTE,
      scheduleCount: 1,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      activationBoundary: 2 * MINUTE,
      horizon: 2 * MINUTE,
      version: 1,
    });

    const activationOccurrence = expectedOccurrence(binding, 2 * MINUTE);
    await expect(
      harness.scheduleControl.getOccurrence({
        occurrenceId: activationOccurrence.cause.occurrenceId,
      }),
    ).resolves.toBeNull();
    await expect(
      harness.ledger.rebuildRun(activationOccurrence.runId),
    ).resolves.toBeNull();
  });

  test('rejects overlapping calls against its stateful cursor snapshot', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
    });

    const first = observer.observe({ observedAt: ACTIVATION_AT });
    await expect(
      observer.observe({ observedAt: ACTIVATION_AT }),
    ).rejects.toThrow(/does not permit concurrent observations/i);
    await expect(first).resolves.toMatchObject({
      throughInclusive: 2 * MINUTE,
    });
  });

  test('atomically admits the next due occurrence and wakes ready work', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { binding, execution } = createExecutionContext();
    let wakeCount = 0;
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
      onWorkflowReady: () => {
        wakeCount += 1;
      },
    });
    await observer.observe({ observedAt: ACTIVATION_AT });

    await expect(
      observer.observe({ observedAt: 3 * MINUTE + 999 }),
    ).resolves.toMatchObject({
      throughInclusive: 3 * MINUTE,
      admitted: 1,
      replayed: 0,
      advanced: 0,
    });

    const occurrence = expectedOccurrence(binding, 3 * MINUTE);
    await expect(
      harness.scheduleControl.getOccurrence({
        occurrenceId: occurrence.cause.occurrenceId,
      }),
    ).resolves.toMatchObject({
      runId: occurrence.runId,
      planId: binding.planId,
      cause: occurrence.cause,
    });
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      horizon: 3 * MINUTE,
      version: 2,
    });
    await expect(
      harness.ledger.rebuildRun(occurrence.runId),
    ).resolves.toMatchObject({
      run: {
        runId: occurrence.runId,
        revisionId: binding.revisionId,
        trigger: {
          kind: 'workflow',
          workflowId: WORKFLOW_ID,
          planId: binding.planId,
          cause: occurrence.cause,
        },
        status: 'RUNNING',
      },
      invocations: [
        {
          activityId: 'work',
          status: 'RUNNABLE',
        },
      ],
      events: [{ type: 'workflow-run-created' }],
    });
    expect(wakeCount).toBe(1);
  });

  test('rejects a post-admission cursor replaced by another revision', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const first = createExecutionContext();
    const replacement = createExecutionContext('0 * * * *');
    expect(replacement.binding.revisionId).not.toBe(first.binding.revisionId);
    expect(replacement.binding.definitionId).not.toBe(
      first.binding.definitionId,
    );

    const replacementObserver = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution: replacement.execution,
      controlContext: harness.controlContext,
      ownership,
    });
    const observedAt = 3 * MINUTE + 999;
    const interleavingLedger = {
      ...harness.ledger,
      createWorkflowRun: async (
        /** @type {Parameters<typeof harness.ledger.createWorkflowRun>[0]} */ request,
      ) => {
        const outcome = await harness.ledger.createWorkflowRun(request);
        await replacementObserver.observe({ observedAt });
        return outcome;
      },
    };
    const firstObserver = createResidentScheduleObserver({
      ledger: interleavingLedger,
      execution: first.execution,
      controlContext: harness.controlContext,
      ownership,
    });
    await firstObserver.observe({ observedAt: ACTIVATION_AT });

    await expect(firstObserver.observe({ observedAt })).rejects.toThrow(
      /does not match its exact binding/i,
    );
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      revisionId: replacement.binding.revisionId,
      definitionId: replacement.binding.definitionId,
      activationBoundary: 3 * MINUTE,
      horizon: 3 * MINUTE,
    });
  });

  test('advances a no-due cursor without inventing workflow work', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { binding, execution } = createExecutionContext('0 * * * *');
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
    });
    await observer.observe({ observedAt: ACTIVATION_AT });

    await expect(
      observer.observe({ observedAt: 3 * MINUTE + 999 }),
    ).resolves.toMatchObject({
      throughInclusive: 3 * MINUTE,
      admitted: 0,
      replayed: 0,
      advanced: 1,
    });
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      activationBoundary: 2 * MINUTE,
      horizon: 3 * MINUTE,
      version: 2,
    });
    const nonexistent = expectedOccurrence(binding, 3 * MINUTE);
    await expect(
      harness.scheduleControl.getOccurrence({
        occurrenceId: nonexistent.cause.occurrenceId,
      }),
    ).resolves.toBeNull();
    await expect(
      harness.ledger.rebuildRun(nonexistent.runId),
    ).resolves.toBeNull();
  });

  test('replays a stale same-owner observation and lets a replacement owner resume', async () => {
    const harness = createHarness();
    const firstOwnership = await claimResident(harness.ownershipStore);
    const { binding, execution } = createExecutionContext();
    const options = {
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership: firstOwnership,
    };
    const winningObserver = createResidentScheduleObserver(options);
    const replayingObserver = createResidentScheduleObserver(options);
    await winningObserver.observe({ observedAt: ACTIVATION_AT });
    await replayingObserver.observe({ observedAt: ACTIVATION_AT });

    await expect(
      winningObserver.observe({ observedAt: 3 * MINUTE + 999 }),
    ).resolves.toMatchObject({ admitted: 1, replayed: 0 });
    await expect(
      replayingObserver.observe({ observedAt: 3 * MINUTE + 999 }),
    ).resolves.toMatchObject({ admitted: 0, replayed: 1 });

    await releaseResident(harness.ownershipStore, firstOwnership);
    const replacementOwnership = await claimResident(harness.ownershipStore);
    const replacementObserver = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership: replacementOwnership,
    });
    await expect(
      replacementObserver.observe({ observedAt: 4 * MINUTE + 999 }),
    ).resolves.toMatchObject({
      admitted: 1,
      replayed: 0,
      advanced: 0,
    });

    for (const scheduledAt of [3 * MINUTE, 4 * MINUTE]) {
      const occurrence = expectedOccurrence(binding, scheduledAt);
      // eslint-disable-next-line no-await-in-loop
      await expect(
        harness.scheduleControl.getOccurrence({
          occurrenceId: occurrence.cause.occurrenceId,
        }),
      ).resolves.toMatchObject({
        runId: occurrence.runId,
        cause: occurrence.cause,
      });
      // eslint-disable-next-line no-await-in-loop
      await expect(
        harness.ledger.getEvents(occurrence.runId),
      ).resolves.toHaveLength(1);
    }
  });

  test('fails promptly when the held owner changes within one schedule minute', async () => {
    const harness = createHarness();
    const firstOwnership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership: firstOwnership,
    });
    await observer.observe({ observedAt: ACTIVATION_AT });

    await releaseResident(harness.ownershipStore, firstOwnership);
    await claimResident(harness.ownershipStore);

    await expect(
      observer.observe({ observedAt: ACTIVATION_AT + 100 }),
    ).rejects.toBeInstanceOf(ResidentScheduleOwnershipLostError);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      horizon: 2 * MINUTE,
      version: 1,
    });
  });

  test.each([0, 1])(
    'keeps the selected resident through ordinary update quiescence with %i schedules',
    async (scheduleCount) => {
      const harness = createHarness();
      const execution = scheduleCount
        ? createExecutionContext().execution
        : createUnscheduledExecution();
      const revisionId = execution.embeddedRevision.revision.revisionId;
      await activateManagedRevision(harness.activation, revisionId);
      const resident = await selectResident(harness, execution);
      const observer = createResidentScheduleObserver({
        ...resident,
        artifactId: ARTIFACT_A,
      });
      await observer.observe({ observedAt: ACTIVATION_AT });
      const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      const cursor = await harness.scheduleControl.getCursor(schedule);

      // Ordinary update commits intent without a managed admission pause.
      // Recovery still needs the source's store host for its pre-stop scan.
      const begun = await harness.activation.beginChange({
        appId: APP_ID,
        action: LocalApplicationActivationAction.UPDATE,
        source: { artifactId: ARTIFACT_A, revisionId },
        target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
        observedAt: ACTIVATION_AT + 1,
      });
      await expect(
        observer.observe({ observedAt: 3 * MINUTE }),
      ).resolves.toMatchObject({
        scheduleCount,
        admitted: 0,
        replayed: 0,
        advanced: 0,
      });
      // A deferred observer still holds authority. Selection cannot start
      // until the manager actually stops the source and proves its release.
      await expect(
        harness.activation.markQuiescent({
          appId: APP_ID,
          transitionId: begun.activation.transition.transitionId,
          observedAt: 3 * MINUTE,
        }),
      ).rejects.toThrow(/still holds coordinator authority/);
      expect(await harness.activation.get({ appId: APP_ID })).toEqual(
        begun.activation,
      );
      expect(await harness.scheduleControl.getCursor(schedule)).toEqual(cursor);
      expect((await harness.ledger.listRuns({ appId: APP_ID })).items).toEqual(
        [],
      );

      await harness.activation.abortChange({
        appId: APP_ID,
        transitionId: begun.activation.transition.transitionId,
        observedAt: 3 * MINUTE + 1,
      });
      await expect(
        observer.observe({ observedAt: 3 * MINUTE + 2 }),
      ).resolves.toMatchObject({ admitted: scheduleCount });
    },
  );

  test.each(['activation', 'advance', 'admission'])(
    'keeps the selected source when an update wins the %s transaction after polling',
    async (stage) => {
      const harness = createHarness();
      const { execution, binding } = createExecutionContext(
        stage === 'advance' ? '5 * * * *' : '* * * * *',
      );
      const { revisionId } = binding;
      await activateManagedRevision(harness.activation, revisionId);
      const resident = await selectResident(harness, execution);
      let interrupt = stage === 'activation';
      const db = {
        ...harness.db,
        async transactionWrite(
          /** @type {import('../../src/storage/base.js').TransactionWriteParams} */ params,
        ) {
          if (interrupt) {
            interrupt = false;
            expect(
              params.putRequests?.some(
                ({ record }) => record.record_kind === 'schedule-occurrence',
              ),
            ).toBe(stage === 'admission');
            await harness.activation.beginChange({
              appId: APP_ID,
              action: LocalApplicationActivationAction.UPDATE,
              source: { artifactId: ARTIFACT_A, revisionId },
              target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
              observedAt: 3 * MINUTE,
            });
          }
          return harness.db.transactionWrite(params);
        },
      };
      const observer = createResidentScheduleObserver({
        ...resident,
        artifactId: ARTIFACT_A,
        controlContext: { db, tableName: TABLE_NAME },
        ledger: createExecutionLedger({
          db,
          tableName: TABLE_NAME,
          payloadStore: harness.payloadStore,
          coordinatorAuthority: resident.ledger.getCoordinatorAuthority(),
        }),
      });
      if (!interrupt) await observer.observe({ observedAt: ACTIVATION_AT });
      const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      const cursor = await harness.scheduleControl.getCursor(schedule);
      interrupt = true;
      await expect(
        observer.observe({ observedAt: 3 * MINUTE }),
      ).resolves.toMatchObject({ admitted: 0, advanced: 0, replayed: 0 });
      const intent = await harness.activation.get({ appId: APP_ID });
      if (!intent?.transition) throw new Error('Missing update intent.');
      const { transitionId } = intent.transition;
      const { runId, cause } = expectedOccurrence(binding, 3 * MINUTE);
      expect(await harness.ledger.rebuildRun(runId)).toBeNull();
      expect(
        await harness.scheduleControl.getOccurrence({
          occurrenceId: cause.occurrenceId,
        }),
      ).toBeNull();
      expect(await harness.scheduleControl.getCursor(schedule)).toEqual(cursor);
      await expect(
        harness.activation.markQuiescent({
          appId: APP_ID,
          transitionId,
          observedAt: 3 * MINUTE + 1,
        }),
      ).rejects.toThrow(/still holds coordinator authority/);
      await harness.activation.abortChange({
        appId: APP_ID,
        transitionId,
        observedAt: 3 * MINUTE + 2,
      });
      await expect(
        observer.observe({ observedAt: 3 * MINUTE + 3 }),
      ).resolves.toMatchObject({
        admitted: Number(stage === 'admission'),
        advanced: Number(stage === 'advance'),
      });
      expect(await harness.scheduleControl.getCursor(schedule)).toMatchObject({
        horizon: 3 * MINUTE,
      });
    },
  );

  test.each([
    new Error('storage unavailable'),
    Object.assign(new Error('cursor changed'), {
      name: 'ConditionalCheckFailedException',
    }),
  ])('propagates a lost observation with open admission: %s', async (error) => {
    const harness = createHarness();
    const { execution, binding } = createExecutionContext();
    await activateManagedRevision(harness.activation, binding.revisionId);
    const resident = await selectResident(harness, execution);
    const observer = createResidentScheduleObserver({
      ...resident,
      artifactId: ARTIFACT_A,
      ledger: {
        ...resident.ledger,
        async createWorkflowRun() {
          throw error;
        },
      },
    });
    await observer.observe({ observedAt: ACTIVATION_AT });
    await expect(observer.observe({ observedAt: 3 * MINUTE })).rejects.toBe(
      error,
    );
  });

  test.each(['owner', 'coordinator', 'artifact'])(
    'a lost transaction must recheck the selected %s',
    async (displaced) => {
      const harness = createHarness();
      const { execution, binding } = createExecutionContext();
      const { revisionId } = binding;
      await activateManagedRevision(harness.activation, revisionId);
      const resident = await selectResident(harness, execution);
      const observer = createResidentScheduleObserver({
        ...resident,
        artifactId: displaced === 'artifact' ? ARTIFACT_B : ARTIFACT_A,
        ledger: {
          ...resident.ledger,
          async createWorkflowRun() {
            await harness.activation.beginChange({
              appId: APP_ID,
              action: LocalApplicationActivationAction.UPDATE,
              source: { artifactId: ARTIFACT_A, revisionId },
              target: { artifactId: ARTIFACT_B, revisionId },
              observedAt: 3 * MINUTE,
            });
            if (displaced === 'owner') {
              await resident.stop();
              await claimResident(harness.ownershipStore);
            } else if (displaced === 'coordinator') {
              const store = createCoordinatorAuthority(harness.controlContext);
              await store.takeover({
                appId: APP_ID,
                coordinatorId: createLedgerServiceSessionId(),
                requestId: 'replace-before-recheck',
                observedAuthority: await store.get({ appId: APP_ID }),
                confirmAuthorityReplacement: true,
              });
            }
            throw Object.assign(new Error('lost transaction'), {
              name: 'ConditionalCheckFailedException',
            });
          },
        },
      });
      await observer.observe({ observedAt: ACTIVATION_AT });
      const attempt = observer.observe({ observedAt: 3 * MINUTE });
      if (displaced === 'artifact') {
        await expect(attempt).rejects.toMatchObject({
          name: 'LocalApplicationAdmissionClosedError',
          operation: 'service-start',
        });
      } else {
        await expect(attempt).rejects.toBeInstanceOf(
          displaced === 'owner'
            ? ResidentScheduleOwnershipLostError
            : CoordinatorAuthorityStaleError,
        );
      }
    },
  );

  test('a postcommit wake-up failure cannot be mistaken for a lost write', async () => {
    const harness = createHarness();
    const { execution, binding } = createExecutionContext();
    const { revisionId } = binding;
    await activateManagedRevision(harness.activation, revisionId);
    const resident = await selectResident(harness, execution);
    const failure = Object.assign(new Error('wake-up failed'), {
      name: 'ConditionalCheckFailedException',
    });
    const observer = createResidentScheduleObserver({
      ...resident,
      artifactId: ARTIFACT_A,
      async onWorkflowReady() {
        await harness.activation.beginChange({
          appId: APP_ID,
          action: LocalApplicationActivationAction.UPDATE,
          source: { artifactId: ARTIFACT_A, revisionId },
          target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
          observedAt: 3 * MINUTE + 1,
        });
        throw failure;
      },
    });
    await observer.observe({ observedAt: ACTIVATION_AT });
    await expect(observer.observe({ observedAt: 3 * MINUTE })).rejects.toBe(
      failure,
    );
    const { runId } = expectedOccurrence(binding, 3 * MINUTE);
    expect(await harness.ledger.getRun(runId)).toMatchObject({ runId });
  });

  test.each(['foreground', 'different coordinator session', 'wrong artifact'])(
    'refuses ordinary quiescence deferral for an initialized observer: %s',
    async (scenario) => {
      const harness = createHarness();
      const { execution, binding } = createExecutionContext();
      const { revisionId } = binding;
      await activateManagedRevision(harness.activation, revisionId);
      const ownership = await claimResident(harness.ownershipStore);
      const { authority } = await createCoordinatorAuthority(
        harness.controlContext,
      ).acquire({
        appId: APP_ID,
        coordinatorId:
          scenario === 'different coordinator session'
            ? createLedgerServiceSessionId()
            : ownership.sessionId,
        requestId: 'acquire-before-update',
      });
      const observer = createResidentScheduleObserver({
        execution,
        ownership,
        ledger: harness.ledger.bindCoordinatorAuthority(authority),
        controlContext: harness.controlContext,
        ownershipOnly: scenario === 'foreground',
        artifactId: scenario === 'wrong artifact' ? ARTIFACT_B : ARTIFACT_A,
      });
      await observer.observe({ observedAt: ACTIVATION_AT });
      const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      const cursor = await harness.scheduleControl.getCursor(schedule);

      // A rebuild can share the source revision without being selected.
      await harness.activation.beginChange({
        appId: APP_ID,
        action: LocalApplicationActivationAction.UPDATE,
        source: { artifactId: ARTIFACT_A, revisionId },
        target: { artifactId: ARTIFACT_B, revisionId },
        observedAt: ACTIVATION_AT + 1,
      });
      await expect(
        observer.observe({ observedAt: 3 * MINUTE }),
      ).rejects.toMatchObject({
        name: 'LocalApplicationAdmissionClosedError',
        phase: LocalApplicationActivationPhase.QUIESCING,
        operation:
          scenario === 'wrong artifact' ? 'service-start' : 'run-creation',
      });
      expect(await harness.scheduleControl.getCursor(schedule)).toEqual(cursor);
      expect((await harness.ledger.listRuns({ appId: APP_ID })).items).toEqual(
        [],
      );
    },
  );

  test.each(['owner', 'coordinator'])(
    'stops on %s replacement even after deferring an ordinary update',
    async (displaced) => {
      const harness = createHarness();
      const execution = createUnscheduledExecution();
      const revisionId = execution.embeddedRevision.revision.revisionId;
      await activateManagedRevision(harness.activation, revisionId);
      const resident = await selectResident(harness, execution);
      const observer = createResidentScheduleObserver({
        ...resident,
        artifactId: ARTIFACT_A,
      });
      await observer.observe({ observedAt: ACTIVATION_AT });
      await harness.activation.beginChange({
        appId: APP_ID,
        action: LocalApplicationActivationAction.UPDATE,
        source: { artifactId: ARTIFACT_A, revisionId },
        target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
        observedAt: ACTIVATION_AT + 1,
      });
      await observer.observe({ observedAt: ACTIVATION_AT + 2 });

      if (displaced === 'owner') {
        await resident.stop();
        await claimResident(harness.ownershipStore);
      } else {
        const store = createCoordinatorAuthority(harness.controlContext);
        await store.takeover({
          appId: APP_ID,
          coordinatorId: createLedgerServiceSessionId(),
          requestId: 'replace-during-update',
          observedAuthority: await store.get({ appId: APP_ID }),
          confirmAuthorityReplacement: true,
        });
      }
      await expect(
        observer.observe({ observedAt: ACTIVATION_AT + 3 }),
      ).rejects.toBeInstanceOf(
        displaced === 'owner'
          ? ResidentScheduleOwnershipLostError
          : CoordinatorAuthorityStaleError,
      );
    },
  );

  test('an independent pause is not an ordinary draining-source deferral', async () => {
    const harness = createHarness();
    const { execution, binding } = createExecutionContext();
    const { revisionId } = binding;
    await activateManagedRevision(harness.activation, revisionId);
    const resident = await selectResident(harness, execution);
    const observer = createResidentScheduleObserver({
      ...resident,
      artifactId: ARTIFACT_A,
    });
    await observer.observe({ observedAt: ACTIVATION_AT });
    await resident.change('pause', 0, 3);
    const barrier = createCoordinatorQuiescenceBarrier(harness.controlContext);
    const paused = await barrier.get({ appId: APP_ID });
    expect(paused?.state).toBe('CLOSED');
    await harness.activation.beginChange({
      appId: APP_ID,
      action: LocalApplicationActivationAction.UPDATE,
      source: { artifactId: ARTIFACT_A, revisionId },
      target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
      observedAt: 3 * MINUTE + 1,
    });
    await expect(
      observer.observe({ observedAt: 4 * MINUTE }),
    ).rejects.toBeInstanceOf(LocalApplicationAdmissionClosedError);
    expect(await barrier.get({ appId: APP_ID })).toEqual(paused);
    expect((await harness.ledger.listRuns({ appId: APP_ID })).items).toEqual(
      [],
    );
  });

  test('fails promptly when managed activation closes within one schedule minute', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const revisionId = execution.embeddedRevision.revision.revisionId;
    await activateManagedRevision(harness.activation, revisionId);
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      artifactId: ARTIFACT_A,
      controlContext: harness.controlContext,
      ownership,
    });
    await observer.observe({ observedAt: ACTIVATION_AT });

    await harness.activation.beginChange({
      appId: APP_ID,
      action: LocalApplicationActivationAction.UPDATE,
      source: { artifactId: ARTIFACT_A, revisionId },
      target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
      observedAt: ACTIVATION_AT + 1,
    });

    await expect(
      observer.observe({ observedAt: ACTIVATION_AT + 100 }),
    ).rejects.toBeInstanceOf(LocalApplicationAdmissionClosedError);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      horizon: 2 * MINUTE,
      version: 1,
    });
  });

  test('preserves cursor authority across a backward wall-clock correction and restart', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const firstObserver = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
    });
    await firstObserver.observe({ observedAt: ACTIVATION_AT });

    const restartedObserver = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution,
      controlContext: harness.controlContext,
      ownership,
    });
    await expect(
      restartedObserver.observe({ observedAt: ACTIVATION_AT - 30_000 }),
    ).resolves.toMatchObject({
      throughInclusive: MINUTE,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    await expect(
      restartedObserver.observe({ observedAt: 3 * MINUTE + 999 }),
    ).resolves.toMatchObject({
      throughInclusive: 3 * MINUTE,
      admitted: 1,
    });
  });

  test('notifies runner readiness once after the initial successful observation', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const controller = new AbortController();
    let readyCount = 0;
    let waitCount = 0;
    let nowCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        pollIntervalMs: 7,
        now: () => ACTIVATION_AT + nowCount++,
        wait: (signal, pollIntervalMs) => {
          expect(signal).toBe(controller.signal);
          expect(pollIntervalMs).toBe(7);
          waitCount += 1;
          if (waitCount === 2) controller.abort();
        },
        onReady: () => {
          readyCount += 1;
        },
      }),
    ).resolves.toEqual({
      observations: 2,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    expect(readyCount).toBe(1);
  });

  test('becomes ready while managed activation safely defers schedule work', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const revisionId = execution.embeddedRevision.revision.revisionId;
    const transitionId = await prepareManagedRevisionActivation(
      harness.activation,
      revisionId,
    );
    const controller = new AbortController();
    let readyCount = 0;
    let waitCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution,
        artifactId: ARTIFACT_A,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        now: () => ACTIVATION_AT,
        wait: async () => {
          waitCount += 1;
          if (waitCount === 1) {
            await harness.activation.completeActivation({
              appId: APP_ID,
              transitionId,
              observedAt: ACTIVATION_AT + 1,
            });
          } else {
            controller.abort();
          }
        },
        onReady: async () => {
          readyCount += 1;
          await expect(
            harness.activation.get({ appId: APP_ID }),
          ).resolves.toMatchObject({
            phase: LocalApplicationActivationPhase.ACTIVATING,
          });
          await expect(
            harness.scheduleControl.getCursor({
              appId: APP_ID,
              scheduleId: SCHEDULE_ID,
            }),
          ).resolves.toBeNull();
        },
      }),
    ).resolves.toEqual({
      observations: 2,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    expect(readyCount).toBe(1);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      revisionId,
      horizon: 2 * MINUTE,
      version: 1,
    });
  });

  test('recovers a draining source while schedule work remains deferred', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const revisionId = execution.embeddedRevision.revision.revisionId;
    await activateManagedRevision(harness.activation, revisionId);
    const begun = await harness.activation.beginChange({
      appId: APP_ID,
      action: LocalApplicationActivationAction.UPDATE,
      source: { artifactId: ARTIFACT_A, revisionId },
      target: { artifactId: ARTIFACT_B, revisionId: REVISION_B },
      observedAt: ACTIVATION_AT,
    });
    const transitionId = begun.activation.transition.transitionId;
    const controller = new AbortController();
    let readyCount = 0;
    let waitCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution,
        artifactId: ARTIFACT_A,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        now: () => ACTIVATION_AT,
        wait: async () => {
          waitCount += 1;
          if (waitCount === 1) {
            await harness.activation.abortChange({
              appId: APP_ID,
              transitionId,
              observedAt: ACTIVATION_AT + 1,
            });
          } else {
            controller.abort();
          }
        },
        onReady: async () => {
          readyCount += 1;
          await expect(
            harness.activation.get({ appId: APP_ID }),
          ).resolves.toMatchObject({
            phase: LocalApplicationActivationPhase.QUIESCING,
          });
          await expect(
            harness.scheduleControl.getCursor({
              appId: APP_ID,
              scheduleId: SCHEDULE_ID,
            }),
          ).resolves.toBeNull();
        },
      }),
    ).resolves.toEqual({
      observations: 2,
      admitted: 0,
      replayed: 0,
      advanced: 0,
    });
    expect(readyCount).toBe(1);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      revisionId,
      horizon: 2 * MINUTE,
      version: 1,
    });
  });

  test('refuses readiness for the wrong artifact at the same managed revision', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const revisionId = execution.embeddedRevision.revision.revisionId;
    await prepareManagedRevisionActivation(harness.activation, revisionId);
    const controller = new AbortController();
    let readyCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution,
        artifactId: ARTIFACT_B,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        now: () => ACTIVATION_AT,
        wait: () => controller.abort(),
        onReady: () => {
          readyCount += 1;
        },
      }),
    ).rejects.toBeInstanceOf(LocalApplicationAdmissionClosedError);
    expect(readyCount).toBe(0);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toBeNull();
  });

  test('verifies prepared source before deferred managed readiness', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const revisionId = execution.embeddedRevision.revision.revisionId;
    await prepareManagedRevisionActivation(harness.activation, revisionId);
    const controller = new AbortController();
    const sourceChanged = new Error('prepared source changed before readiness');
    let readyCount = 0;
    let verificationCount = 0;

    await expect(
      runResidentScheduleObserver({
        ledger: harness.ledger,
        execution: createPreparedExecution(execution, async () => {
          verificationCount += 1;
          throw sourceChanged;
        }),
        artifactId: ARTIFACT_A,
        controlContext: harness.controlContext,
        ownership,
        signal: controller.signal,
        now: () => ACTIVATION_AT,
        wait: () => controller.abort(),
        onReady: () => {
          readyCount += 1;
        },
      }),
    ).rejects.toBe(sourceChanged);
    expect(verificationCount).toBe(1);
    expect(readyCount).toBe(0);
  });

  test('verifies a prepared source before activation and every changing minute', async () => {
    const harness = createHarness();
    const ownership = await claimResident(harness.ownershipStore);
    const { execution } = createExecutionContext();
    const sourceChanged = new Error('prepared source changed');
    let verificationCount = 0;
    const verifyRuntime = async () => {
      verificationCount += 1;
      if (verificationCount === 2) throw sourceChanged;
    };
    const observer = createResidentScheduleObserver({
      ledger: harness.ledger,
      execution: createPreparedExecution(execution, verifyRuntime),
      controlContext: harness.controlContext,
      ownership,
    });

    await observer.observe({ observedAt: ACTIVATION_AT });
    await observer.observe({ observedAt: ACTIVATION_AT + 100 });
    expect(verificationCount).toBe(1);

    await expect(
      observer.observe({ observedAt: 3 * MINUTE + 999 }),
    ).rejects.toBe(sourceChanged);
    expect(verificationCount).toBe(2);
    await expect(
      harness.scheduleControl.getCursor({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
      }),
    ).resolves.toMatchObject({
      horizon: 2 * MINUTE,
      version: 1,
    });
  });

  test.each([
    { executionKind: 'embedded', foreground: false },
    { executionKind: 'prepared-source', foreground: false },
    { executionKind: 'embedded', foreground: true },
    { executionKind: 'prepared-source', foreground: true },
  ])(
    'keeps schedule ownership and dispatch scoped on $executionKind (foreground: $foreground)',
    async ({ executionKind, foreground }) => {
      const harness = createHarness();
      const ownership = await claimResident(harness.ownershipStore);
      const { binding, execution: embeddedExecution } =
        createExecutionContext();
      let sourceVerifications = 0;
      const execution =
        executionKind === 'prepared-source'
          ? createPreparedExecution(embeddedExecution, async () => {
              sourceVerifications += 1;
            })
          : embeddedExecution;
      const currentMinute = Math.floor(Date.now() / MINUTE) * MINUTE;
      await harness.scheduleControl.activate({
        appId: APP_ID,
        scheduleId: SCHEDULE_ID,
        revisionId: binding.revisionId,
        definitionId: binding.definitionId,
        owner: ownership,
        observedAt: currentMinute - 2 * MINUTE,
      });
      const schedule = { appId: APP_ID, scheduleId: SCHEDULE_ID };
      const before = await harness.scheduleControl.getCursor(schedule);
      const queue = async (
        /** @type {string} */ key,
        /** @type {number} */ observedAt,
      ) => {
        const runId = createWorkflowRunId({
          appId: APP_ID,
          idempotencyKey: key,
        });
        await harness.ledger.createWorkflowRun({
          runId,
          appId: APP_ID,
          revisionId: binding.revisionId,
          workflowId: WORKFLOW_ID,
          definition: binding.workflowPlanPayload.definition,
          input: { requestedBy: key },
          callerMetadata: {},
          transitionId: 'start',
          actor: { kind: 'operator', id: 'test' },
          observedAt,
        });
        return runId;
      };
      let foregroundRunId;
      if (foreground) {
        await queue('earlier-unrelated-run', currentMinute - 2);
        foregroundRunId = await queue('named-run', currentMinute - 1);
      }
      const controller = new AbortController();
      let workflowDispatches = 0;
      let commandServerClosed = false;
      let dispatched;

      await expect(
        runResidentActivityWorker({
          ledger: harness.ledger,
          execution,
          foregroundRunId,
          controlContext: {
            ...harness.controlContext,
            adapterName: 'vanilla',
            controlPath: '/private/tmp/wharfie-v92-observer-integration',
          },
          owner: {
            serviceId: ownership.serviceId,
            commandSession: { serviceId: ownership.serviceId },
            ownership,
          },
          signal: controller.signal,
          runActivity: async () => {
            throw new Error(
              'Scheduled workflow must not dispatch manual work.',
            );
          },
          runWorkflowActivity: async (request) => {
            workflowDispatches += 1;
            dispatched = request.runId;
            expect(request).toMatchObject({
              workflowId: WORKFLOW_ID,
              planId: binding.planId,
            });
            controller.abort();
            return {
              appId: APP_ID,
              revisionId: binding.revisionId,
              workflowId: WORKFLOW_ID,
              planId: binding.planId,
              activityName: request.activityId,
              runId: request.runId,
              outcome: {},
            };
          },
          createCommandServer: async () => ({
            endpoint: '/private/tmp/wharfie-v92-observer-integration-command',
            session: {
              serviceId: ownership.serviceId,
              sessionId: ownership.sessionId,
              sessionRoot:
                '/private/tmp/wharfie-v92-observer-integration-session',
              endpoint: '/private/tmp/wharfie-v92-observer-integration-live',
              ownerCommandEndpoint:
                '/private/tmp/wharfie-v92-observer-integration-command',
            },
            close: async () => {
              commandServerClosed = true;
            },
          }),
        }),
      ).resolves.toEqual({ processed: 1 });

      expect(workflowDispatches).toBe(1);
      expect(commandServerClosed).toBe(true);
      if (foreground) {
        expect({
          dispatched,
          cursor: await harness.scheduleControl.getCursor(schedule),
        }).toEqual({ dispatched: foregroundRunId, cursor: before });
      }
      expect(sourceVerifications).toBe(
        executionKind === 'prepared-source' ? 1 : 0,
      );
    },
  );
});
