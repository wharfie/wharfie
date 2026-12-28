import {
  defineApp,
  workloadProgress,
  type WorkloadReasonCode,
} from '@wharfie/wharfie/app';

const compact = defineApp({
  id: 'catalog',
  main: './src/cli.ts',
  activityModule: './src/activities.ts',
  activities: { refresh: {} },
  workflows: {
    sync: {
      steps: [
        {
          id: 'refresh',
          kind: 'activity',
          activity: 'refresh',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  schedules: {
    hourly: {
      cron: '0 * * * *',
      workflow: 'sync',
      input: {},
      missed: 'latest',
      overlap: 'coalesce',
    },
  },
  mcp: {
    tools: {
      update: {
        description: 'Start a catalog sync.',
        inputSchema: { type: 'object' },
        workflow: 'sync',
      },
    },
  },
  workloads: {
    calendar: { schedule: 'hourly', maxAgeMs: 7_200_000 },
    direct: { activity: 'refresh', maxAgeMs: 60_000 },
    started: { workflow: 'sync', maxAgeMs: 60_000 },
  },
});
const scheduleId: 'hourly' = compact.workloads.calendar.schedule;
void scheduleId;
const workflowId: 'sync' = compact.mcp.tools.update.workflow;
void workflowId;
defineApp(compact);

const missingToolTarget = {
  ...compact,
  mcp: {
    tools: { update: { ...compact.mcp.tools.update, workflow: 'started' } },
  },
} as const;
// @ts-expect-error A workload name is not a workflow ID for an MCP tool.
defineApp(missingToolTarget);

const missingWorkloadTarget = {
  ...compact,
  workloads: { started: { workflow: 'update', maxAgeMs: 60_000 } },
} as const;
// @ts-expect-error An MCP tool name is not a workflow ID for a workload.
defineApp(missingWorkloadTarget);

const expandedBase = {
  schemaVersion: 4,
  app: { id: 'catalog' },
  cli: { entrypoint: { kind: 'node', path: './cli.ts', export: 'main' } },
  activities: {
    refresh: {
      entrypoint: { kind: 'node', path: './refresh.ts', export: 'refresh' },
    },
  },
} as const;
defineApp({
  ...expandedBase,
  workloads: { direct: { activity: 'refresh', maxAgeMs: 60_000 } },
});

const undeclaredTarget = {
  ...expandedBase,
  workloads: { direct: { activity: 'missing', maxAgeMs: 60_000 } },
} as const;
// @ts-expect-error A workload must name a declared source.
defineApp(undeclaredTarget);

const wrongKind = {
  ...expandedBase,
  workloads: { direct: { schedule: 'refresh', maxAgeMs: 60_000 } },
} as const;
// @ts-expect-error An activity ID is not a schedule.
defineApp(wrongKind);

const withoutAge = {
  ...expandedBase,
  workloads: { direct: { activity: 'refresh' } },
} as const;
// @ts-expect-error Freshness needs an explicit limit.
defineApp(withoutAge);

const twoSources = {
  ...expandedBase,
  workflows: {
    sync: {
      steps: [
        {
          id: 'refresh',
          kind: 'activity',
          activity: 'refresh',
          input: { kind: 'workflow-input' },
        },
      ],
    },
  },
  workloads: {
    direct: { activity: 'refresh', workflow: 'sync', maxAgeMs: 60_000 },
  },
} as const;
// @ts-expect-error Each workload names exactly one source.
defineApp(twoSources);

const extraField = {
  ...expandedBase,
  workloads: {
    direct: { activity: 'refresh', maxAgeMs: 60_000, note: 'private' },
  },
} as const;
// @ts-expect-error A declaration has no free-form fields.
defineApp(extraField);

const withoutWorkloads = { ...expandedBase, workloads: {} } as const;
// @ts-expect-error A declared workload map must not be empty.
defineApp(withoutWorkloads);

const batch = { completed: 4, failed: 0, deferred: 1, remaining: 12 };
const reasonCodes: WorkloadReasonCode[] = ['batch-limit'];
const remaining: number = workloadProgress({
  checkedThrough: null,
  counts: batch,
  reasonCodes,
}).wharfieWorkloadProgress.counts.remaining;
void remaining;
workloadProgress({ checkedThrough: Date.now(), counts: { completed: 4 } });

workloadProgress({
  checkedThrough: 1,
  counts: { completed: 1 },
  // @ts-expect-error Reasons come from a fixed list, never free text.
  reasonCodes: ['upstream said no'],
});
// @ts-expect-error A report always states what completed.
workloadProgress({ checkedThrough: 1, counts: { failed: 1 } });
// @ts-expect-error Coverage is explicit even when it is null.
workloadProgress({ counts: { completed: 1 } });
