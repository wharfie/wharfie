// eslint-disable-next-line import/no-unresolved -- resolved through the isolated-fixture bridge.
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'checkpoint-worker' },
  cli: {
    entrypoint: { kind: 'node', path: './pass.js', export: 'main' },
    durable: { workflow: 'audit', export: 'toDurableInput' },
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
    advance: {
      entrypoint: { kind: 'node', path: './pass.js', export: 'advance' },
      uncertainty: { writerGroup: 'pages' },
    },
    audit: {
      entrypoint: { kind: 'node', path: './pass.js', export: 'audit' },
      uncertainty: 'read-only',
    },
  },
  workflows: {
    audit: {
      steps: [
        {
          id: 'check',
          kind: 'activity',
          activity: 'audit',
          input: { kind: 'workflow-input' },
        },
      ],
    },
    bounded: {
      steps: [
        {
          id: 'timed',
          kind: 'activity',
          activity: 'advance',
          input: { kind: 'workflow-input' },
          timeoutMs: 4_000,
        },
        {
          id: 'after',
          kind: 'activity',
          activity: 'advance',
          input: { kind: 'literal', value: { mode: 'unexpected' } },
        },
      ],
    },
    page: {
      steps: [
        {
          id: 'next',
          kind: 'activity',
          activity: 'advance',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    minute: {
      cron: '* * * * *',
      workflow: 'page',
      input: { mode: 'tick' },
      missed: 'latest',
      overlap: 'coalesce',
    },
  },
});
