// One process, one checkout, one held LMDB environment. Only the writer's
// transition requests cross into the reader; the parent keeps the answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { modules, store, requests } = JSON.parse(readFileSync(0, 'utf8'));
const readOnly = requests !== undefined;
const [
  { createControlDBClient, APPLICATION_STATE_TABLE_NAME },
  { createLocalExecutionPayloadStore },
  {
    createExecutionLedger,
    ExecutionLedgerRunConflictError,
    ExecutionLedgerTransitionConflictError,
  },
  { createWorkflowRunId },
  {
    createManualLedgerRunId,
    MANUAL_LEDGER_INVOCATION_ID,
    runManualLedgerActivity,
    submitManualLedgerActivity,
  },
  { ActivityProtocolTranscriptValidator },
  effect,
] = await Promise.all([
  import(modules.db),
  import(modules.payload),
  import(modules.ledger),
  import(modules.workflow),
  import(modules.manual),
  import(modules.protocol),
  import(modules.effect),
]);

const tableName = 'cutover-ledger';
const appId = 'cutover';
const revisionId = `wrv1_${'A'.repeat(43)}`;
const otherRevision = `wrv1_${'E'.repeat(43)}`;
const actor = { kind: 'local', id: 'cutover' };
const invocationId = MANUAL_LEDGER_INVOCATION_ID;
const effectId = 'write-once';
const result = { greeting: 'Hello, Ada!' };
const now = () => 1_700_000_000_000;
const manualId = (idempotencyKey) =>
  createManualLedgerRunId({ appId, idempotencyKey });
const ids = {
  completed: manualId('completed'),
  waiting: createWorkflowRunId({ appId, idempotencyKey: 'waiting' }),
  stopped: manualId('stopped'),
  uncertain: manualId('uncertain'),
  runnable: manualId('runnable'),
};

const manual = (runId) => ({
  runId,
  appId,
  revisionId,
  activityId: 'work',
  input: { name: 'Ada' },
  actor,
});

let dispatches = 0;
/**
 * @param {object} frame - Host start authorized by the real manual runner.
 * @returns {Promise<object>} Verified local completion evidence.
 */
async function executeAttempt(frame) {
  dispatches++;
  assert.ok(!readOnly, 'Unexpected physical dispatch');
  const protocol = new ActivityProtocolTranscriptValidator();
  const start = protocol.acceptHostFrame(frame);
  const terminal = protocol.acceptComponentFrame({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'completed',
    attemptId: start.attemptId,
    sequence: 1,
    result,
  });
  return {
    status: terminal.type,
    start,
    terminal,
    frames: [start, terminal],
    transcript: protocol.snapshot(),
  };
}

const run = (ledger, runId, revision = revisionId) =>
  runManualLedgerActivity({
    ledger,
    ...manual(runId),
    revisionId: revision,
    createFencingToken: () => 'cutover-fence',
    executeAttempt,
  });

/**
 * Stop at the dispatch boundary, without ever invoking a destination. Keep
 * one such attempt for recovery and settle another as durably uncertain.
 * @param {object} ledger - Recording ledger.
 * @param {string} runId - Which stop to retain.
 * @returns {Promise<void>} Resolves after the final transition.
 */
async function stopEffect(ledger, runId) {
  const scope = { runId, invocationId };
  await ledger.createManualRun({
    ...manual(runId),
    invocationId,
    transitionId: 'create',
  });
  const fencingToken = 'effect-fence';
  const claim = await ledger.claimInvocation({
    ...scope,
    fencingToken,
    expectedGeneration: 0,
    expectedVersion: 1,
    transitionId: 'claim',
  });
  const attempt = {
    ...scope,
    fencingToken,
    attemptId: claim.attempt.attemptId,
    generation: 1,
  };
  await ledger.markAttemptStarted({
    ...attempt,
    expectedVersion: 2,
    transitionId: 'start',
  });
  const { frame } = effect.normalizeApplicationStatePutIfAbsentRequest({
    protocol: 'wharfie.activity',
    protocolVersion: 1,
    type: 'effect-request',
    attemptId: attempt.attemptId,
    sequence: 1,
    effectId,
    capability: 'application-state',
    operation: 'put-if-absent',
    input: { key: 'marker', value: runId },
    requestedReplayProperties: ['idempotent', 'transactional'],
  });
  const requested = await ledger.recordManagedEffectRequest({
    ...attempt,
    expectedVersion: 3,
    transitionId: 'request-effect',
    request: frame,
    adapter: effect.APPLICATION_STATE_ADAPTER_DESCRIPTOR,
    verifier: effect.APPLICATION_STATE_VERIFIER_DESCRIPTOR,
    substantiatedReplayProperties:
      effect.APPLICATION_STATE_SUBSTANTIATED_REPLAY_PROPERTIES,
    destination: effect.normalizeApplicationStateDestination({
      kind: 'application-state',
      version: 2,
      bindingId: 'primary',
      configuration: {
        provider: 'lmdb',
        storeId: `was_${'A'.repeat(43)}`,
        tableName: APPLICATION_STATE_TABLE_NAME,
        namespace: appId,
      },
    }),
  });
  const started = await ledger.markManagedEffectStarted({
    ...attempt,
    effectId,
    expectedVersion: 4,
    expectedEffectVersion: requested.effect.version,
    transitionId: 'start-effect',
  });
  if (runId === ids.uncertain) {
    await ledger.settleStoppedAttemptManagedEffects({
      ...attempt,
      expectedVersion: 5,
      transitionId: 'settle',
      reason: { kind: 'runner-stopped' },
      decisions: [
        {
          effectId,
          expectedEffectVersion: started.effect.version,
          disposition: 'outcome-uncertain',
        },
      ],
    });
  }
}

/**
 * Capture the real runner's requests too, including its terminal evidence.
 * @param {object} ledger - Writable ledger.
 * @returns {Promise<object>} Ordered requests and their committed winners.
 */
async function seed(ledger) {
  const trace = [];
  const results = [];
  const recorder = { ...ledger };
  for (const method of [
    'createManualRun',
    'claimInvocation',
    'markAttemptStarted',
    'commitVerifiedAttemptTerminal',
    'createWorkflowRun',
    'deliverWorkflowSignal',
    'recordManagedEffectRequest',
    'markManagedEffectStarted',
    'settleStoppedAttemptManagedEffects',
  ]) {
    recorder[method] = async (request) => {
      trace.push({ method, request: structuredClone(request) });
      const winner = await ledger[method](request);
      assert.equal(winner.applied, true);
      assert.ok(winner.receipt.event_id);
      if (method === 'markAttemptStarted')
        assert.equal(winner.dispatchAuthorized, true);
      results.push(winner);
      return winner;
    };
  }
  // Positive control for the revision refusal: dispatch an already submitted,
  // runnable request at the matching revision. Record its admission only once.
  await submitManualLedgerActivity({
    ledger: recorder,
    ...manual(ids.completed),
  });
  const completed = await run(
    { ...recorder, createManualRun: ledger.createManualRun },
    ids.completed,
  );
  assert.equal(completed.disposition, 'completed');
  assert.equal(dispatches, 1);
  await recorder.createWorkflowRun({
    appId,
    revisionId,
    runId: ids.waiting,
    workflowId: 'review',
    definition: { steps: [{ id: 'approval', kind: 'signal' }] },
    input: { ticket: 42 },
    actor,
    transitionId: 'create',
  });
  const rejected = await recorder.deliverWorkflowSignal({
    appId,
    runId: ids.waiting,
    actor,
    signalId: 'undeclared',
    deliveryId: 'wrong-signal',
    payload: false,
  });
  assert.equal(rejected.rejectionReason, 'unexpected-signal');
  await stopEffect(recorder, ids.stopped);
  await stopEffect(recorder, ids.uncertain);
  await submitManualLedgerActivity({
    ledger: recorder,
    ...manual(ids.runnable),
  });
  assert.equal(trace.length, results.length);
  return { requests: trace, results, completed };
}

/**
 * @param {object} ledger - Open writer or fresh reader.
 * @returns {Promise<object>} Verified projections, histories and resolved payloads.
 */
async function inspect(ledger) {
  const runs = {};
  for (const runId of Object.values(ids)) {
    const view = await ledger.rebuildRun(runId);
    assert.equal(view.run.revisionId, revisionId);
    assert.equal(view.run.appId, appId);
    assert.equal(view.run.runId, runId);
    assert.equal(view.run.schemaVersion, 10);
    assert.deepEqual(await ledger.getRun(runId), view.run);
    assert.deepEqual(await ledger.getEvents(runId), view.events);
    runs[runId] = view;
  }
  const history = await ledger.listRuns({ appId });
  assert.deepEqual(
    history.items.map((row) => row.runId).sort(),
    Object.values(ids).sort(),
  );
  const output = await ledger.readRunOutput({ appId, runId: ids.completed });
  assert.deepEqual(output.terminal, { type: 'completed', result });
  assert.equal(runs[ids.completed].run.status, 'COMPLETED');
  assert.deepEqual(
    runs[ids.completed].attempts.map((a) => a.status),
    ['COMPLETED'],
  );
  const waiting = runs[ids.waiting];
  assert.equal(waiting.workflowCursor.disposition, 'SIGNAL_WAITING');
  assert.equal(waiting.workflowCursor.stepId, 'approval');
  assert.deepEqual(
    waiting.signalWaits.map((wait) => wait.status),
    ['WAITING'],
  );
  assert.deepEqual(
    waiting.signalDeliveries.map((d) => d.status),
    ['REJECTED'],
  );
  const deliveries = [];
  for (const runId of [ids.stopped, ids.uncertain]) {
    const stopped = runId === ids.stopped;
    const view = runs[runId];
    assert.equal(view.run.status, stopped ? 'RUNNING' : 'BLOCKED');
    assert.equal(view.invocations[0].status, stopped ? 'RUNNING' : 'UNCERTAIN');
    assert.equal(view.attempts[0].status, stopped ? 'STARTED' : 'ABANDONED');
    assert.equal(view.effects[0].status, stopped ? 'STARTED' : 'UNCERTAIN');
    const delivery = await ledger.readManagedEffectDelivery(
      runId,
      invocationId,
      effectId,
    );
    assert.deepEqual(delivery.effect, view.effects[0]);
    assert.equal(delivery.request.input.value, runId);
    assert.equal(delivery.outcome, undefined);
    deliveries.push(delivery);
  }
  const ready = await ledger.listReadyWork({ appId, revisionId });
  assert.deepEqual(
    ready.items.map(({ runId, kind }) => [runId, kind]).sort(),
    [
      [ids.stopped, 'RECOVERY'],
      [ids.runnable, 'ACTIVITY'],
    ].sort(),
  );
  assert.deepEqual(
    await ledger.listReadyWork({ appId, revisionId: otherRevision }),
    { items: [] },
  );
  assert.equal(runs[ids.runnable].invocations[0].status, 'RUNNABLE');
  assert.deepEqual(runs[ids.runnable].attempts, []);
  return { ids, runs, history, ready, output, deliveries };
}

/**
 * @param {Promise<unknown>} promise - Conflicting operation.
 * @param {Function} Type - Expected error class from this checkout.
 * @param {string} runId - Retained identity.
 * @returns {Promise<object>} Comparable error without a checkout-specific stack.
 */
async function conflict(promise, Type, runId) {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof Type,
      `Expected ${Type.name}, received ${error}`,
    );
    assert.equal(error.runId, runId);
    return { ...error, name: error.name, message: error.message };
  }
  assert.fail(`Expected ${Type.name} for ${runId}`);
}

/**
 * @param {object} ledger - Read-only ledger in the receiving checkout.
 * @returns {Promise<object>} Retry results and refusal details.
 */
async function replay(ledger) {
  const replays = [];
  for (const { method, request } of requests) {
    const retry = await ledger[method](request);
    assert.equal(retry.applied, false);
    if (method === 'markAttemptStarted')
      assert.equal(retry.dispatchAuthorized, false);
    replays.push(retry);
  }
  const completed = await run(ledger, ids.completed);
  assert.equal(completed.reused, true);
  assert.equal(completed.disposition, 'completed');
  const signal = requests.find(
    ({ method }) => method === 'deliverWorkflowSignal',
  ).request;
  const settle = requests.find(
    ({ method }) => method === 'settleStoppedAttemptManagedEffects',
  ).request;
  const errors = {
    changedInput: await conflict(
      submitManualLedgerActivity({
        ledger,
        ...manual(ids.completed),
        input: { name: 'Grace' },
      }),
      ExecutionLedgerRunConflictError,
      ids.completed,
    ),
    changedSignal: await conflict(
      ledger.deliverWorkflowSignal({ ...signal, payload: true }),
      ExecutionLedgerTransitionConflictError,
      ids.waiting,
    ),
    changedSettlement: await conflict(
      ledger.settleStoppedAttemptManagedEffects({
        ...settle,
        reason: { kind: 'changed' },
      }),
      ExecutionLedgerTransitionConflictError,
      ids.uncertain,
    ),
    differentRevision: await conflict(
      run(ledger, ids.runnable, otherRevision),
      ExecutionLedgerRunConflictError,
      ids.runnable,
    ),
  };
  assert.equal(dispatches, 0, 'Reader dispatched an attempt');
  return { replays, completed, errors };
}

const writes = [];
/**
 * A swallowed write failure is still a failure of the probe.
 * @param {object} store - Open control or payload store.
 * @param {string[]} methods - Mutation methods.
 * @returns {object} Read-only facade with write tripwires.
 */
function guarded(store, methods) {
  const facade = { ...store };
  for (const method of methods) {
    facade[method] = () => {
      writes.push(method);
      assert.fail(`Reader attempted ${method}`);
    };
  }
  return facade;
}

const db = await createControlDBClient('lmdb', {
  path: join(store, 'control'),
  ledgerTable: tableName,
  readOnly,
});
let report;
try {
  const payloadStore = createLocalExecutionPayloadStore({
    path: join(store, 'payloads'),
    storeId: 'cutover-payloads',
  });
  const transactions = [];
  const ledger = createExecutionLedger({
    tableName,
    now,
    effectEvidenceVerifiers: effect.APPLICATION_STATE_EFFECT_EVIDENCE_VERIFIERS,
    db: readOnly
      ? guarded(db, [
          'put',
          'update',
          'remove',
          'batchWrite',
          'transactionWrite',
        ])
      : {
          ...db,
          transactionWrite(input) {
            transactions.push(structuredClone(input));
            return db.transactionWrite(input);
          },
        },
    payloadStore: readOnly
      ? guarded(payloadStore, ['putJson', 'importBytes'])
      : payloadStore,
  });
  if (readOnly) {
    report = {
      state: await inspect(ledger),
      ...(await replay(ledger)),
      writes: writes.length,
      dispatches,
    };
    assert.deepEqual(writes, []);
  } else {
    report = {
      ...(await seed(ledger)),
      state: await inspect(ledger),
      transactions,
    };
    assert.equal(transactions.length, report.requests.length);
  }
} finally {
  await db.close();
}
process.stdout.write(JSON.stringify(report));
