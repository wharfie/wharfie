import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NPM_COMMAND, runCommand } from '../../package-verification.js';

/**
 * Write the portable application and install its exact native dependency.
 * @param {string} installDirectory - Isolated package installation.
 * @param {string} lmdbVersion - Installed LMDB version.
 * @returns {{appDirectory: string, outputDirectory: string}} - Source and build roots.
 */
export function createSourceFixture(installDirectory, lmdbVersion) {
  const appDirectory = path.join(installDirectory, 'portable-app');
  const sourceDirectory = path.join(appDirectory, 'src');
  const outputDirectory = path.join(appDirectory, 'dist');
  mkdirSync(sourceDirectory, { recursive: true });

  writeFileSync(
    path.join(appDirectory, 'package.json'),
    `${JSON.stringify(
      {
        name: 'wharfie-generated-sea-smoke',
        private: true,
        type: 'module',
        dependencies: {
          lmdb: lmdbVersion,
        },
      },
      null,
      2,
    )}\n`,
  );
  runCommand(
    NPM_COMMAND,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `lmdb@${lmdbVersion}`,
    ],
    {
      cwd: appDirectory,
      env: {
        ...process.env,
      },
    },
  );
  writeFileSync(
    path.join(sourceDirectory, 'activity.ts'),
    `import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { open } from 'lmdb';

type GreetInput = { name?: string };
type GreetRuntime = { caller?: { metadata?: { requestId?: string } } };
type WorkflowStepInput = {
  ordinal?: number;
  markerDirectory?: string;
  secret?: string;
};
type PersistInput = {
  key?: string;
  value?: unknown;
  crash?: {
    continuationMarkerPath: string;
    nonce: string;
    pauseAfterEffect: boolean;
  };
};
type PersistRuntime = {
  caller?: { metadata?: { requestId?: string } };
  effects: {
    request(request: {
      effectId: string;
      capability: 'application-state';
      operation: 'put-if-absent';
      input: { key: string; value: unknown };
      requestedReplayProperties: ['idempotent', 'transactional'];
    }): Promise<{ inserted: boolean }>;
  };
};

function writeDurableMarker(filePath: string, value: unknown) {
  const handle = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(handle, JSON.stringify(value) + '\\n');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  const directory = openSync(dirname(filePath), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function appendDurableRecord(filePath: string, value: unknown) {
  const handle = openSync(filePath, 'a', 0o600);
  try {
    writeFileSync(handle, JSON.stringify(value) + '\\n');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  const directory = openSync(dirname(filePath), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function waitForever() {
  const word = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(word, 0, 0);
}

export async function greet(
  input: GreetInput = {},
  runtime: GreetRuntime = {},
) {
  const dispatchMarkerPath =
    process.env.WHARFIE_SEA_VERIFIER_ACTIVITY_DISPATCH_MARKER;
  if (dispatchMarkerPath) {
    writeDurableMarker(dispatchMarkerPath, {
      kind: 'packaged-greet-activity-dispatch',
    });
  }
  const message = \`hello \${input.name || 'world'}\`;
  const database = open({
    path: './lmdb-smoke',
    eventTurnBatching: false,
    commitDelay: 0,
  });
  try {
    database.putSync('greeting', { message });
    return {
      message,
      requestId: runtime.caller?.metadata?.requestId || null,
      runtime: 'activity',
      nativeRecord: database.get('greeting'),
    };
  } finally {
    await database.close();
  }
}

const fault = process.env.WHARFIE_SEA_VERIFIER_ATTEMPT_FAULT;
if (fault === 'ready-timeout' || fault === 'slow-load') {
  console.error(process.env.WHARFIE_SEA_VERIFIER_PRIVATE);
  // A hang must outlast the 60-second limit. A slow load must merely exceed
  // the five seconds that once blocked a run on a busy host.
  const stallMs = fault === 'ready-timeout' ? 90000 : 6000;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
}

export async function workflowStep(input: WorkflowStepInput = {}) {
  const ordinal = Number.isSafeInteger(input.ordinal) ? input.ordinal! : 1;
  if (ordinal < 1 || !input.markerDirectory) {
    throw new Error('workflowStep requires a positive ordinal and markerDirectory');
  }
  if (fault && fault !== 'slow-load') {
    writeDurableMarker(join(input.markerDirectory, 'entered'), { ordinal });
    console.log(input.secret);
    console.error(input.markerDirectory);
    parentPort?.postMessage({ type: 'fatal', error: process.env.WHARFIE_SEA_VERIFIER_PRIVATE });
    if (fault === 'worker-error') {
      queueMicrotask(() => { throw new Error(input.secret); });
      await new Promise(() => {});
    }
    throw new Error(input.secret);
  }
  const dispatchLogPath =
    process.env.WHARFIE_SEA_VERIFIER_WORKFLOW_DISPATCH_LOG;
  if (dispatchLogPath) {
    appendDurableRecord(dispatchLogPath, {
      kind: 'packaged-workflow-step-dispatch',
      ordinal,
      executable: process.execPath,
    });
  }
  const result = {
    ordinal: ordinal + 1,
    markerDirectory: input.markerDirectory,
    secret: input.secret || null,
    value: 'portable-workflow-step-' + ordinal,
  };
  writeDurableMarker(join(input.markerDirectory, ordinal + '.json'), {
    kind: 'packaged-workflow-step',
    ordinal,
    executable: process.execPath,
    result,
  });
  return result;
}

export async function persistOnce(
  input: PersistInput,
  runtime: PersistRuntime,
) {
  const effect = await runtime.effects.request({
    effectId: 'persist-portable-state',
    capability: 'application-state',
    operation: 'put-if-absent',
    input: {
      key: input.key || 'packaged-durable-key',
      value: input.value ?? null,
    },
    requestedReplayProperties: ['idempotent', 'transactional'],
  });
  if (input.crash?.pauseAfterEffect) {
    writeDurableMarker(input.crash.continuationMarkerPath, {
      kind: 'packaged-activity-continuation',
      nonce: input.crash.nonce,
      executable: process.execPath,
      effect,
    });
    writeFileSync(input.crash.continuationMarkerPath + '.synced', '', { flag: 'wx' });
    waitForever();
  }
  return {
    continuedAfterEffectDelivery: true,
    effect,
    requestId: runtime.caller?.metadata?.requestId || null,
  };
}

export default greet;
`,
  );
  writeFileSync(
    path.join(sourceDirectory, 'cli.ts'),
    `import { invokeActivity } from '@wharfie/wharfie/app';

export async function main(argv: string[] = process.argv) {
  const [command, ...args] = argv.slice(2);
  if (command === 'probe-cli') {
    const [rawExitCode, ...applicationArgs] = args;
    const exitCode = Number(rawExitCode);
    if (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) {
      throw new Error('probe-cli requires an exit code between 0 and 255');
    }

    let stdin = '';
    for await (const chunk of process.stdin) {
      stdin += String(chunk);
    }

    process.stdout.write(JSON.stringify({
      argvTail: argv.slice(2),
      applicationArgs,
      execArgv: process.execArgv,
      stdin,
    }) + '\\n');
    process.stderr.write('portable-stderr\\n');
    process.exitCode = exitCode;
    return;
  }

  if (command !== 'greet') {
    throw new Error("Usage: portable-app greet <name>");
  }

  const result = await invokeActivity('greet', {
    input: { name: args[0] || 'world' },
    callerMetadata: { requestId: 'portable-smoke' },
  });
  process.stdout.write(JSON.stringify(result) + '\\n');
}

export default main;
`,
  );
  writeFileSync(
    path.join(appDirectory, 'source-runner.js'),
    `import { main } from './src/cli.ts';
await main(process.argv);
`,
  );
  writeFileSync(
    path.join(appDirectory, 'wharfie.app.js'),
    `import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  schemaVersion: 4,
  app: { id: 'portable-app' },
  cli: {
    entrypoint: {
      kind: 'node',
      path: './src/cli.ts',
      export: 'main',
    },
  },
  targets: [{
    nodeVersion: process.versions.node,
    platform: process.platform,
    architecture: process.arch,
    ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
  }],
  activities: {
    greet: {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'greet',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(lmdbVersion)},
      }],
    },
    'persist-once': {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'persistOnce',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(lmdbVersion)},
      }],
    },
    'workflow-step': {
      entrypoint: {
        kind: 'node',
        path: './src/activity.ts',
        export: 'workflowStep',
      },
      externalPackages: [{
        name: 'lmdb',
        version: ${JSON.stringify(lmdbVersion)},
      }],
    },
  },
  workflows: {
    'portable-linear': {
      steps: [{
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }, {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'first' },
      }],
    },
    'portable-timer-signal': {
      steps: [{
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }, {
        id: 'pause',
        kind: 'timer',
        delayMs: 5_000,
      }, {
        id: 'continue',
        kind: 'signal',
      }, {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'continue' },
      }],
    },
    'portable-scheduled': {
      steps: [{
        id: 'scheduled',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      }],
    },
  },
  schedules: {
    'portable-schedule': {
      cron: process.env.WHARFIE_SEA_VERIFIER_SCHEDULE_CRON || '0 0 29 2 *',
      workflow: 'portable-scheduled',
      input: {
        ordinal: 1,
        markerDirectory: 'scheduled-workflow-markers',
      },
      missed: 'latest',
      overlap: 'allow',
    },
  },
});
`,
  );
  return { appDirectory, outputDirectory };
}
