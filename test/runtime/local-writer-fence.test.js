/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { expect, it } from '@jest/globals';
import { defineApp } from '../../src/app.js';
import { validateAppManifest } from '../../src/core/runtime/app-manifest.js';
import { createLocalWriterFence } from '../../src/core/runtime/local-writer-fence.js';

const appId = 'writer-test';
const revisionId = 'current';
const manifest = defineApp({
  id: appId,
  main: 'index.js',
  activityModule: 'index.js',
  activities: {
    ingest: { uncertainty: { writerGroup: 'pages' } },
    compact: { uncertainty: { writerGroup: 'pages' } },
    notify: { uncertainty: { writerGroup: 'messages' } },
    inspect: { uncertainty: 'read-only' },
  },
});

it('requires a closed policy for every activity once enabled', () => {
  expect(validateAppManifest(manifest)).toMatchObject({
    activities: {
      compact: { uncertainty: { writerGroup: 'pages' } },
      inspect: { uncertainty: 'read-only' },
    },
  });
  for (const policy of [
    undefined,
    'retry',
    {},
    { writerGroup: '' },
    { writerGroup: 'pages', allowRetry: true },
  ]) {
    const invalid = JSON.parse(JSON.stringify(manifest));
    if (policy === undefined) delete invalid.activities.compact.uncertainty;
    else invalid.activities.compact.uncertainty = policy;
    expect(() => validateAppManifest(invalid)).toThrow();
  }
});

it('fences an earlier queued writer before recovering a later STARTED row, including across pages', async () => {
  const prior = {
    run: {
      appId,
      revisionId,
      runId: 'prior',
      trigger: { kind: 'workflow' },
      status: 'RUNNING',
    },
    invocations: [
      { invocationId: 'step', activityId: 'ingest', status: 'RUNNING' },
    ],
    attempts: [{ invocationId: 'step', status: 'STARTED' }],
  };
  const ledger = /** @type {any} */ ({
    getCoordinatorAuthority: () => ({ appId }),
    /** @param {{cursor?: string}} request */
    listRuns: async ({ cursor }) =>
      cursor === 'second'
        ? { items: [prior.run] }
        : {
            items: [{ runId: 'other', status: 'COMPLETED' }],
            nextCursor: 'second',
          },
    rebuildRun: async () => prior,
  });
  const fence = await createLocalWriterFence(ledger, {
    appId,
    revisionId,
    manifest,
  });
  if (!fence) throw new Error('Expected a guarded session.');
  expect(fence.allows('compact')).toBe(false);
  expect(fence.allows('notify')).toBe(true);
  expect(fence.allows('inspect')).toBe(true);
  expect(fence.allows('missing')).toBe(false);
  prior.run.status = 'BLOCKED';
  prior.invocations[0].status = 'UNCERTAIN';
  prior.attempts[0].status = 'ABANDONED';
  await fence.refresh('prior');
  expect(fence.allows('ingest')).toBe(false);
  prior.run.revisionId = 'different';
  await fence.refresh('prior');
  expect(fence.allows('notify')).toBe(false);
  prior.run.status = 'RETIRED_UNKNOWN';
  await fence.refresh('prior');
  expect(fence.allows('compact')).toBe(true);
  await expect(fence.refresh('other')).rejects.toThrow(/exclusion/);
});

it('fences all writer groups for an unresolved effect-successor even before its attempt starts', async () => {
  const successor = {
    run: {
      appId,
      revisionId,
      runId: 'successor-1',
      trigger: { kind: 'effect-successor' },
      status: 'RUNNING',
    },
    invocations: [
      {
        invocationId: 'manual',
        activityId: '__wharfie_managed_effect_successor__',
        status: 'RUNNABLE',
      },
    ],
    attempts: /** @type {Array<{invocationId: string, status: string}>} */ ([]),
  };
  const ledger = /** @type {any} */ ({
    getCoordinatorAuthority: () => ({ appId }),
    listRuns: async () => ({ items: [successor.run] }),
    rebuildRun: async () => successor,
  });
  const fence = await createLocalWriterFence(ledger, {
    appId,
    revisionId,
    manifest,
  });
  if (!fence) throw new Error('Expected a guarded session.');
  expect(fence.allows('ingest')).toBe(false);
  expect(fence.allows('compact')).toBe(false);
  expect(fence.allows('notify')).toBe(false);
  expect(fence.allows('inspect')).toBe(true);

  successor.attempts = [{ invocationId: 'manual', status: 'STARTED' }];
  await fence.refresh('successor-1');
  expect(fence.allows('ingest')).toBe(false);
  expect(fence.allows('notify')).toBe(false);
  expect(fence.allows('inspect')).toBe(true);

  successor.run.status = 'BLOCKED';
  successor.attempts = [{ invocationId: 'manual', status: 'ABANDONED' }];
  await fence.refresh('successor-1');
  expect(fence.allows('ingest')).toBe(false);
  expect(fence.allows('notify')).toBe(false);

  for (const terminal of ['COMPLETED', 'FAILED', 'CANCELLED']) {
    successor.run.status = terminal;
    successor.attempts = [];
    await fence.refresh('successor-1');
    expect(fence.allows('ingest')).toBe(true);
    expect(fence.allows('notify')).toBe(true);
    expect(fence.allows('inspect')).toBe(true);
  }
});
