import { describe, expect, test } from '@jest/globals';

import { defineApp } from '../../src/app.js';
import { validateAppManifest } from '../../src/core/runtime/app-manifest.js';

const step = {
  id: 'refresh',
  kind: 'activity',
  activity: 'refresh',
  input: { kind: 'workflow-input' },
};
const manifest = {
  schemaVersion: 4,
  app: { id: 'catalog' },
  cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
  activities: {
    refresh: {
      entrypoint: { kind: 'node', path: 'refresh.js', export: 'refresh' },
    },
  },
  workflows: {
    sync: { steps: [step] },
    pause: { steps: [step, { id: 'later', kind: 'timer', delayMs: 1 }] },
  },
  schedules: Object.fromEntries(
    ['sync', 'pause'].map((workflow) => [
      `${workflow}-hourly`,
      {
        cron: '0 * * * *',
        workflow,
        input: {},
        missed: 'latest',
        overlap: 'allow',
      },
    ]),
  ),
};

describe('workload declarations', () => {
  test('accepts each kind of source and survives compact authoring', () => {
    const workloads = {
      calendar: { schedule: 'sync-hourly', maxAgeMs: 7_200_000 },
      direct: { activity: 'refresh', maxAgeMs: 1 },
      started: { workflow: 'sync', maxAgeMs: 60_000 },
    };
    expect(validateAppManifest({ ...manifest, workloads }).workloads).toEqual(
      workloads,
    );
    expect(
      defineApp({
        id: 'catalog',
        main: './cli.js',
        activities: { refresh: { path: './refresh.js' } },
        workloads: { direct: { activity: 'refresh', maxAgeMs: 1 } },
      }).workloads,
    ).toEqual({ direct: workloads.direct });
  });

  test.each([
    [{}, /between 1 and 32/],
    [[], /plain object/],
    [
      Object.fromEntries(
        Array.from({ length: 33 }, (_, index) => [
          `workload-${index}`,
          { activity: 'refresh', maxAgeMs: 1 },
        ]),
      ),
      /between 1 and 32/,
    ],
    [{ 'Bad ID': { activity: 'refresh', maxAgeMs: 1 } }, /logical ID/],
    [{ a: null }, /plain object/],
    [{ a: { maxAgeMs: 1 } }, /one of activity, schedule or workflow/],
    [
      { a: { activity: 'refresh', workflow: 'sync', maxAgeMs: 1 } },
      /one of activity, schedule or workflow/,
    ],
    [{ a: { activity: 'refresh', note: 1, maxAgeMs: 1 } }, /exactly/],
    [{ a: { constructor: 'refresh', maxAgeMs: 1 } }, /exactly/],
    [{ a: { activity: 'refresh' } }, /positive integer/],
    [{ a: { activity: 'refresh', maxAgeMs: 0 } }, /positive integer/],
    [{ a: { activity: 'refresh', maxAgeMs: 1.5 } }, /positive integer/],
    [{ a: { activity: 'refresh', maxAgeMs: '1' } }, /positive integer/],
    [{ a: { activity: 'missing', maxAgeMs: 1 } }, /declared activity/],
    [{ a: { workflow: 'missing', maxAgeMs: 1 } }, /declared workflow/],
    [{ a: { schedule: 'sync', maxAgeMs: 1 } }, /declared schedule/],
    [
      {
        a: { workflow: 'sync', maxAgeMs: 1 },
        b: { workflow: 'sync', maxAgeMs: 2 },
      },
      /already reported by another workload/,
    ],
    [{ a: { workflow: 'pause', maxAgeMs: 1 } }, /last step is an activity/],
    [
      { a: { schedule: 'pause-hourly', maxAgeMs: 1 } },
      /last step is an activity/,
    ],
  ])('rejects %j', (workloads, message) => {
    expect(() => validateAppManifest({ ...manifest, workloads })).toThrow(
      /** @type {RegExp} */ (message),
    );
  });
});
