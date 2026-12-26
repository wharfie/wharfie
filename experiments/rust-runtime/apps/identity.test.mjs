// The resident derives identities and speaks the activity protocol in Rust.
// Check both against the implementations that Wharfie itself uses. Only this
// test needs Node: `cargo build --package resident-apps` first.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import {
  createWorkflowContinuationId,
  createWorkflowInvocationId,
  createWorkflowPlanId,
  createWorkflowRunId,
  createWorkflowSignalWaitId,
  createWorkflowTimerId,
} from '../../../src/core/lib/ledger/workflow-execution-contract.js';
import { createManagedEffectDestinationId } from '../../../src/core/lib/ledger/execution-ledger-contract.js';
import { ActivityProtocolTranscriptValidator } from '../../../src/core/runtime/activity-protocol.js';
import { createCanonicalJsonSha256Id } from '../../../src/core/runtime/content-id.js';
import {
  createManualLedgerRunId,
  MANUAL_LEDGER_INVOCATION_ID,
} from '../../../src/core/runtime/manual-ledger-run.js';

const TARGET =
  process.env.CARGO_TARGET_DIR ?? path.join(import.meta.dirname, '../target');

/**
 * @param {import('node:test').TestContext} t - Owns the data root.
 * @param {string} app - Application of this package.
 * @returns {any} - Its program, manifest, data root and operator command.
 */
function sandbox(t, app) {
  const root = mkdtempSync(path.join(tmpdir(), 'wharfie-native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = path.resolve(TARGET, 'debug', app);
  const options = { cwd: root, env: { WHARFIE_DATA_ROOT: root } };
  return {
    root,
    program,
    options,
    manifest: JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, `src/bin/${app}/wharfie.app.json`),
        'utf8',
      ),
    ),
    /**
     * @param {string[]} args - Operator command.
     * @returns {any} - Its JSON.
     */
    call(...args) {
      const { status, stdout, stderr } = spawnSync(
        program,
        ['wharfie', ...args],
        { ...options, encoding: 'utf8' },
      );
      assert.equal(status, 0, stderr);
      return JSON.parse(stdout);
    },
  };
}

/**
 * @param {string} runId - Run of the invocation.
 * @param {string} invocationId - Its only invocation.
 * @returns {string} - First attempt.
 */
function attemptId(runId, invocationId) {
  return createCanonicalJsonSha256Id({
    prefix: 'wla',
    domain: 'wharfie:execution-ledger-attempt:v10',
    value: { runId, invocationId, generation: 1 },
  });
}

for (const app of ['typed-workflows', 'workflow-crash', 'writers']) {
  test(`every identity of ${app} is the one that Wharfie derives`, (t) => {
    const { root, program, manifest, call } = sandbox(t, app);
    const appId = manifest.app.id;
    const revisionId = createCanonicalJsonSha256Id({
      prefix: 'wrv1',
      domain: 'wharfie:native-executable-revision:v1',
      value: {
        schemaVersion: 1,
        kind: 'nativeExecutableRevision',
        manifest,
        executable: {
          algorithm: 'sha256',
          value: createHash('sha256')
            .update(readFileSync(program))
            .digest('base64url'),
        },
      },
    });
    const name = 'nightly é 😀';
    for (const workflowId of Object.keys(manifest.workflows)) {
      const run = `${name} ${workflowId}`;
      const from = ['--workflow', workflowId, '--input', '{"a":1.0}'];
      call('start', '--name', run, ...from);
    }
    const activityId = Object.keys(manifest.activities)[0];
    const direct = ['--activity', activityId, '--input', 'null'];
    call('submit', '--name', name, ...direct);

    const store = path.join(root, `rust-demo/app-${appId}.sqlite3`);
    const database = new DatabaseSync(store, { readOnly: true });
    const rows = database.prepare('SELECT name, request FROM runs').all();
    database.close();
    const requests = new Map(
      rows.map((row) => [row.name, JSON.parse(String(row.request))]),
    );
    assert.equal(requests.size, Object.keys(manifest.workflows).length + 1);

    for (const [workflowId, definition] of Object.entries(manifest.workflows)) {
      const idempotencyKey = `${name} ${workflowId}`;
      const runId = createWorkflowRunId({ appId, idempotencyKey });
      const planId = createWorkflowPlanId({
        schemaVersion: 1,
        kind: 'workflowPlan',
        appId,
        revisionId,
        workflowId,
        definition,
      });
      const steps = definition.steps.map((step, stepIndex) => {
        const activation = { runId, planId, stepId: step.id, stepIndex };
        if (step.kind === 'timer') {
          return { ...step, timerId: createWorkflowTimerId(activation) };
        }
        if (step.kind === 'signal') {
          return {
            ...step,
            signalWaitId: createWorkflowSignalWaitId(activation),
          };
        }
        const invocationId = createWorkflowInvocationId({
          runId,
          continuationId: createWorkflowContinuationId(activation),
          stepId: step.id,
          stepIndex,
          activityId: step.activity,
        });
        const writerGroup =
          manifest.activities[step.activity].uncertainty?.writerGroup;
        return {
          ...step,
          ...(writerGroup ? { writerGroup } : {}),
          invocationId,
          attemptId: attemptId(runId, invocationId),
        };
      });
      assert.deepEqual(requests.get(idempotencyKey), {
        version: 4,
        appId,
        revisionId,
        workflowId,
        planId,
        runId,
        input: { a: 1 },
        steps,
      });
    }
    const runId = createManualLedgerRunId({ appId, idempotencyKey: name });
    const { steps, planId, workflowId } = requests.get(name);
    assert.deepEqual([planId, workflowId], [null, null]);
    assert.equal(requests.get(name).runId, runId);
    assert.equal(steps[0].invocationId, MANUAL_LEDGER_INVOCATION_ID);
    assert.equal(
      steps[0].writerGroup,
      manifest.activities[activityId].uncertainty?.writerGroup,
    );
    assert.equal(
      steps[0].attemptId,
      attemptId(runId, MANUAL_LEDGER_INVOCATION_ID),
    );
  });
}

test('a retained transcript is valid Activity Protocol v1', async (t) => {
  const { root, program, options, call } = sandbox(t, 'typed-workflows');
  const input = JSON.stringify({ directory: root, name: 'kept' });
  call('start', '--name', 'a', '--workflow', 'gated', '--input', input);
  const worker = spawn(program, ['wharfie', 'worker'], options);
  const exited = once(worker, 'exit');
  while (!existsSync(path.join(root, 'visits'))) await setTimeout(10);
  worker.kill('SIGKILL');
  await exited;
  writeFileSync(path.join(root, 'release'), '');

  const attempts = path.join(root, 'rust-demo/attempts');
  const [name] = readdirSync(attempts).filter((f) => f.endsWith('.frames'));
  let bytes;
  do {
    await setTimeout(10);
    bytes = readFileSync(path.join(attempts, name));
  } while (!bytes.includes('"type":"completed"'));

  const validator = new ActivityProtocolTranscriptValidator();
  const frames = [];
  for (let offset = 0; offset < bytes.length; ) {
    const end = offset + 4 + bytes.readUInt32BE(offset);
    const frame = JSON.parse(bytes.toString('utf8', offset + 4, end));
    // The host measures a frame by encoding it again.
    assert.equal(end - offset - 4, Buffer.byteLength(JSON.stringify(frame)));
    if (offset === 0) validator.acceptHostFrame(frame);
    else validator.acceptComponentFrame(frame);
    frames.push(frame);
    offset = end;
  }
  assert.equal(validator.snapshot().terminalType, 'completed');
  assert.equal(frames.at(-1).result, 'kept');
  assert.deepEqual(frames[0].input, JSON.parse(input));
});

test('a retained managed-effect transcript is valid Activity Protocol v1 with matching destinationEffectId', async (t) => {
  const { root, program, options, call } = sandbox(t, 'typed-workflows');
  const gate = mkdtempSync(path.join(tmpdir(), 'wharfie-effect-gate-'));
  t.after(() => rmSync(gate, { recursive: true, force: true }));
  const input = JSON.stringify({
    entries: [
      {
        key: 'order-1',
        value: { amount: 1, tiny: 1e-6, ratio: 0.1, exact: 981.1497492526701 },
      },
    ],
    gateDirectory: gate,
  });
  const submitted = call(
    'submit',
    '--name',
    'direct-effect',
    '--activity',
    'save',
    '--input',
    input,
  );
  const worker = spawn(program, ['wharfie', 'worker'], options);
  const exited = once(worker, 'exit');
  while (!existsSync(path.join(gate, 'after-effects'))) await setTimeout(10);
  worker.kill('SIGKILL');
  await exited;
  writeFileSync(path.join(gate, 'release'), '');

  const attempts = path.join(root, 'rust-demo/attempts');
  const [name] = readdirSync(attempts).filter((f) => f.endsWith('.frames'));
  let bytes;
  do {
    await setTimeout(10);
    bytes = readFileSync(path.join(attempts, name));
  } while (!bytes.includes('"type":"completed"'));

  const validator = new ActivityProtocolTranscriptValidator();
  const frames = [];
  for (let offset = 0; offset < bytes.length; ) {
    const end = offset + 4 + bytes.readUInt32BE(offset);
    const frame = JSON.parse(bytes.toString('utf8', offset + 4, end));
    assert.equal(end - offset - 4, Buffer.byteLength(JSON.stringify(frame)));
    if (offset === 0 || frame.type === 'effect-result') {
      validator.acceptHostFrame(frame);
    } else {
      validator.acceptComponentFrame(frame);
    }
    frames.push(frame);
    offset = end;
  }
  assert.equal(validator.snapshot().terminalType, 'completed');
  const reply = frames.find((frame) => frame.type === 'effect-result');
  assert.ok(reply, 'missing effect-result frame');
  assert.equal(
    reply.evidence.destinationEffectId,
    createManagedEffectDestinationId({
      appId: 'typed-workflows',
      runId: submitted.runId,
      invocationId: MANUAL_LEDGER_INVOCATION_ID,
      effectId: 'put-0',
    }),
  );
  assert.deepEqual(frames.at(-1).result, [true]);
});
