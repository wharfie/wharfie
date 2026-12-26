// eslint-disable-next-line import/no-unresolved -- resolved through the isolated-fixture bridge.
import { defineApp } from '@wharfie/wharfie/app';

const refresh = /** @type {const} */ ({
  id: 'refresh',
  kind: 'activity',
  activity: 'refresh',
  input: { kind: 'workflow-input' },
});

// These calendars are practically never due, so only a request starts work.
const schedule = /** @type {const} */ ({
  cron: '0 0 29 2 *',
  input: { label: 'scheduled' },
  missed: 'latest',
  overlap: 'coalesce',
});

export default defineApp({
  schemaVersion: 4,
  app: { id: 'run-now-source' },
  cli: {
    entrypoint: { kind: 'node', path: './activity.js', export: 'main' },
  },
  targets: [
    { nodeVersion: '24.13.1', platform: 'darwin', architecture: 'arm64' },
    {
      nodeVersion: '24.13.1',
      platform: 'linux',
      architecture: 'x64',
      libc: 'glibc',
    },
  ],
  activities: {
    refresh: {
      entrypoint: { kind: 'node', path: './activity.js', export: 'refresh' },
    },
  },
  workflows: {
    quick: { steps: [refresh] },
    waiting: {
      steps: [{ id: 'wait', kind: 'timer', delayMs: 86_400_000 }, refresh],
    },
  },
  schedules: {
    quick: { ...schedule, workflow: 'quick' },
    independent: { ...schedule, workflow: 'quick', overlap: 'allow' },
    waiting: { ...schedule, workflow: 'waiting' },
  },
});
