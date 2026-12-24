// eslint-disable-next-line import/no-unresolved -- isolated-fixture bridge
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'trusted-counter' },
  cli: { entrypoint: { kind: 'node', path: './count.js', export: 'main' } },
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
    increment: {
      entrypoint: { kind: 'node', path: './count.js', export: 'increment' },
    },
  },
  workflows: {
    count: {
      steps: [
        {
          id: 'first',
          kind: 'activity',
          activity: 'increment',
          input: { kind: 'workflow-input' },
        },
        {
          id: 'second',
          kind: 'activity',
          activity: 'increment',
          input: { kind: 'step-output', step: 'first' },
        },
      ],
    },
  },
  schedules: {
    minute: {
      cron: '* * * * *',
      workflow: 'count',
      input: { value: 100 },
      missed: 'latest',
      overlap: 'allow',
    },
  },
});
