import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createPackageTarball,
  NPM_COMMAND,
  readJson,
  REPO_ROOT,
  runCommand,
} from './package-verification.js';
import {
  parsePackageSeaReceipt,
  verifierChildStatuses,
  verifyPackageSeaArtifactHandoff,
} from './package-sea-verification.js';
import { SEA_CRASH_EFFECT_ID } from './packaging/sea/breakpoints.js';
import {
  getCommandFailure,
  retainFailureDiagnostic,
} from './validation-failure.js';
import {
  SEA_SCHEDULE_WORKFLOW_ID,
  SEA_SCHEDULE_ID,
  SEA_SCHEDULE_MARKER_DIRECTORY,
  packageAndVerifyRelocatedSeaScheduleRestart,
} from './packaging/sea/schedule.js';
import { SEA_WORKFLOW_ACTIVITY_ID } from './packaging/sea/workflow-evidence.js';
import {
  seaCoordinatorHandoff,
  spawnResidentService,
  signalResidentService,
  waitForPausedStdoutByte,
  stopResidentServiceForCleanup,
  waitForDurableLifecycle,
  waitForDurableRun,
  waitForResidentLifecycle,
  waitForResidentControlVolume,
} from './packaging/sea/children.js';
import {
  createVerifierPackagedStorageLayout,
  observerControlReads,
  assertApplicationStateResidual,
  createInstalledLedgerLifecycleObserver,
} from './packaging/sea/installed-store.js';
import { createInstalledExecutionLedgerFixture } from './packaging/sea/installed-ledger.js';
import {
  seededManagedEffectEventTypes,
  assertManagedEffectBatchInspectionView,
  assertManagedEffectBatchRecoveryView,
  assertSettledManagedEffectBatchRun,
  readManagedEffectBatchDestinations,
} from './packaging/sea/effect-evidence.js';
import { verifyRelocatedSeaCrashMatrix } from './packaging/sea/effects.js';
import { verifyRelocatedSeaMixedSettlementCrashMatrix } from './packaging/sea/settlement.js';
import { verifyRelocatedSeaEffectReconciliationCrashMatrix } from './packaging/sea/reconciliation.js';
import { verifyRelocatedSeaManagedEffectSuccessorCrashMatrix } from './packaging/sea/successors.js';
import { verifyRelocatedSeaTimerSignalWorkflow } from './packaging/sea/timer-signal.js';
import { verifyRelocatedSeaWorkflowCrashMatrix } from './packaging/sea/workflow.js';

const CRASH_RECOVERY_MIN_RESPONSE_BYTES = 512 * 1024;

const CRASH_RECOVERY_TERMINAL_PADDING_EFFECTS = 20;

const verificationStartedAt = performance.now();
let verificationPhase = 'preflight';
/**
 * @param {unknown} error - Original verifier failure.
 * @returns {void} - The report never replaces the original failure.
 */
function retainSeaFailure(error) {
  retainFailureDiagnostic({
    runner: 'package-sea',
    phase: verificationPhase,
    durationMs: performance.now() - verificationStartedAt,
    command: 'package-sea',
    ...getCommandFailure(error),
  });
}

/**
 * Report the stuck phase and the verifier's own resources. Never dump the
 * host's command lines or socket paths into the job log.
 */
const VERIFY_PACKAGE_SEA_TIMEOUT_MS = Number(
  process.env.WHARFIE_VERIFY_PACKAGE_SEA_TIMEOUT_MS || 25 * 60 * 1000,
);
const verificationWatchdog = setTimeout(() => {
  const message = `Package SEA verification exceeded ${VERIFY_PACKAGE_SEA_TIMEOUT_MS}ms in phase '${verificationPhase}'.`;
  const snapshot = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,stat='], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const children = verifierChildStatuses(snapshot.stdout || '', process.pid);
  process.stderr.write(
    `${message} Observer control-store reads: ${JSON.stringify(observerControlReads)}. Active resources: ${JSON.stringify(process.getActiveResourcesInfo())}.\nVerifier children (pid ppid elapsed state):\n${children.join('\n')}\n`,
  );
  retainSeaFailure(new Error(message));
  spawnSync('pkill', ['-KILL', '-P', String(process.pid)], { timeout: 10_000 });
  // The awaited step is stuck by definition, so throwing cannot unwind it.
  // eslint-disable-next-line n/no-process-exit -- bounded hang watchdog
  process.exit(124);
}, VERIFY_PACKAGE_SEA_TIMEOUT_MS);
verificationWatchdog.unref();

const { sourceMetadata, verificationRoot } = (() => {
  try {
    if (!['darwin', 'linux'].includes(process.platform)) {
      throw new Error(
        'The real package SEA smoke test requires macOS or Linux',
      );
    }
    if (!['arm64', 'x64'].includes(process.arch)) {
      throw new Error(
        `Unsupported SEA smoke-test architecture: ${process.arch}`,
      );
    }

    // Keep npm/bin commands on the exact Node binary used by the SEA generator.
    process.env.PATH = [path.dirname(process.execPath), process.env.PATH]
      .filter(Boolean)
      .join(path.delimiter);
    const sourceMetadata = readJson(path.join(REPO_ROOT, 'package.json'));
    assert.equal(
      process.versions.node,
      sourceMetadata.devEngines.runtime.version,
      'the SEA smoke test must run under the exact repository Node version',
    );
    verificationPhase = 'workspace-create';
    const verificationRoot = mkdtempSync(
      path.join(os.tmpdir(), 'wharfie-package-sea-'),
    );
    return { sourceMetadata, verificationRoot };
  } catch (error) {
    retainSeaFailure(error);
    throw error;
  }
})();
const verificationHome = path.join(verificationRoot, 'home');
const verificationTemporaryDirectory = path.join(verificationRoot, 'tmp');
const installDirectory = path.join(verificationRoot, 'install');
const cleanRunDirectory = path.join(verificationRoot, 'relocated-run');
/** @type {ReturnType<typeof createPackageTarball> | undefined} */
let packaged;
/** @type {unknown} */
let verificationError;
/** @type {unknown[]} */
const verificationCleanupErrors = [];
try {
  verificationPhase = 'workspace-setup';
  for (const directory of [
    verificationHome,
    verificationTemporaryDirectory,
    installDirectory,
    cleanRunDirectory,
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  Object.assign(process.env, {
    HOME: verificationHome,
    TMPDIR: verificationTemporaryDirectory,
    XDG_CACHE_HOME: path.join(verificationRoot, 'xdg-cache'),
    XDG_CONFIG_HOME: path.join(verificationRoot, 'xdg-config'),
    XDG_DATA_HOME: path.join(verificationRoot, 'xdg-data'),
    npm_config_cache: path.join(verificationRoot, 'npm-cache'),
  });
  delete process.env.WHARFIE_SEA_VERIFIER_SCHEDULE_CRON;
  verificationPhase = 'package-tarball';
  packaged = createPackageTarball();
  assert.ok(
    path
      .resolve(packaged.directory)
      .startsWith(`${path.resolve(verificationTemporaryDirectory)}${path.sep}`),
    'package verification escaped its owned temporary root',
  );
  writeFileSync(
    path.join(installDirectory, 'package.json'),
    `${JSON.stringify(
      {
        name: 'wharfie-package-smoke',
        private: true,
        version: '0.0.0',
      },
      null,
      2,
    )}\n`,
  );

  verificationPhase = 'install-package';
  runCommand(
    NPM_COMMAND,
    ['install', '--no-audit', '--no-fund', packaged.tarballPath],
    {
      cwd: installDirectory,
      env: {
        ...process.env,
      },
    },
  );

  const installedPackageRoot = path.join(
    installDirectory,
    'node_modules',
    '@wharfie',
    'wharfie',
  );
  const installedMetadata = readJson(
    path.join(installedPackageRoot, 'package.json'),
  );
  assert.equal(installedMetadata.version, sourceMetadata.version);
  const installedLmdbMetadata = readJson(
    path.join(installDirectory, 'node_modules', 'lmdb', 'package.json'),
  );

  const wharfieBin = path.join(
    installDirectory,
    'node_modules',
    '.bin',
    'wharfie',
  );
  assert.ok(
    existsSync(wharfieBin),
    `Missing installed bin link: ${wharfieBin}`,
  );

  const installedVersion = runCommand(wharfieBin, ['--version'], {
    cwd: installDirectory,
    capture: true,
  }).stdout.trim();
  assert.equal(installedVersion, installedMetadata.version);

  verificationPhase = 'source-fixture';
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
          lmdb: installedLmdbMetadata.version,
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
      `lmdb@${installedLmdbMetadata.version}`,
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
        version: ${JSON.stringify(installedLmdbMetadata.version)},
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
        version: ${JSON.stringify(installedLmdbMetadata.version)},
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
        version: ${JSON.stringify(installedLmdbMetadata.version)},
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

  verificationPhase = 'source-cli';
  const sourceResult = JSON.parse(
    runCommand(
      process.execPath,
      [path.join(appDirectory, 'source-runner.js'), 'greet', 'source-user'],
      { cwd: appDirectory, capture: true },
    ).stdout,
  );
  assert.deepEqual(sourceResult, {
    message: 'hello source-user',
    requestId: 'portable-smoke',
    runtime: 'activity',
    nativeRecord: { message: 'hello source-user' },
  });

  const cliProbeArgs = [
    'probe-cli',
    '23',
    'alpha',
    'two words',
    'snowman-☃',
    '',
  ];
  const cliProbeInput = 'first line\nsecond line without newline';
  const expectedCliProbe = {
    argvTail: cliProbeArgs,
    applicationArgs: cliProbeArgs.slice(2),
    execArgv: [],
    stdin: cliProbeInput,
  };
  const sourceCliProbe = spawnSync(
    process.execPath,
    [path.join(appDirectory, 'source-runner.js'), ...cliProbeArgs],
    {
      cwd: appDirectory,
      encoding: 'utf8',
      env: process.env,
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (sourceCliProbe.error) throw sourceCliProbe.error;
  assert.equal(sourceCliProbe.signal, null);
  assert.equal(sourceCliProbe.status, 23);
  assert.deepEqual(JSON.parse(sourceCliProbe.stdout), expectedCliProbe);
  assert.equal(sourceCliProbe.stderr, 'portable-stderr\n');

  rmSync(path.join(appDirectory, 'lmdb-smoke'), {
    recursive: true,
    force: true,
  });

  verificationPhase = 'package-sea';
  const packageOutput = runCommand(
    wharfieBin,
    [
      'app',
      'package',
      appDirectory,
      '--output-dir',
      outputDirectory,
      '--json',
      '--no-pretty',
    ],
    { cwd: appDirectory, capture: true },
  ).stdout;
  const packageReceipt = parsePackageSeaReceipt(packageOutput);
  assert.match(packageReceipt.revisionId, /^wrv1_[A-Za-z0-9_-]{43}$/);
  assert.equal(packageReceipt.artifacts.length, 1);
  const packagedArtifact = packageReceipt.artifacts[0];
  const packagedRevisionId = packageReceipt.revisionId;
  const artifactName = packagedArtifact.fileName;
  const artifactPath = path.join(outputDirectory, artifactName);
  assert.ok(
    existsSync(artifactPath),
    `Missing generated SEA artifact: ${artifactPath}`,
  );
  assert.equal(packagedArtifact.path, artifactPath);
  assert.ok(
    existsSync(packagedArtifact.recordPath),
    `Missing generated artifact record: ${packagedArtifact.recordPath}`,
  );
  const packagedArtifactRecord = readJson(packagedArtifact.recordPath);

  verificationPhase = 'relocated-cli';
  const cleanArtifactPath = path.join(cleanRunDirectory, artifactName);
  copyFileSync(artifactPath, cleanArtifactPath);
  chmodSync(cleanArtifactPath, 0o755);

  const emptyBinDirectory = path.join(cleanRunDirectory, 'empty-bin');
  const cleanTemporaryDirectory = path.join(cleanRunDirectory, 'tmp');
  mkdirSync(emptyBinDirectory);
  mkdirSync(cleanTemporaryDirectory, { mode: 0o700 });
  const cleanEnvironment = {
    HOME: cleanRunDirectory,
    LANG: 'C.UTF-8',
    PATH: emptyBinDirectory,
    TMPDIR: cleanTemporaryDirectory,
    TZ: 'UTC',
  };
  const unavailableNode = spawnSync('node', ['--version'], {
    encoding: 'utf8',
    env: cleanEnvironment,
  });
  assert.equal(
    /** @type {NodeJS.ErrnoException | undefined} */ (unavailableNode.error)
      ?.code,
    'ENOENT',
    'Clean SEA smoke environment unexpectedly exposes a Node executable',
  );
  const operatorHelp = runCommand(cleanArtifactPath, ['wharfie', '--help'], {
    cwd: cleanRunDirectory,
    capture: true,
    env: cleanEnvironment,
  }).stdout;
  assert.match(operatorHelp, /\bretry-effect\b/);
  assert.match(operatorHelp, /\bstart\b/);
  assert.match(operatorHelp, /\bsignal\b/);
  assert.match(operatorHelp, /\bservice\b/);
  assert.match(operatorHelp, /\bdeployment\b/);
  assert.doesNotMatch(operatorHelp, /^\s+mcp\b/m);
  const deploymentHelp = runCommand(
    cleanArtifactPath,
    ['wharfie', 'deployment', '--help'],
    {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    },
  ).stdout;
  assert.match(deploymentHelp, /\bpreview\b/);
  assert.match(deploymentHelp, /\bapply\b/);
  assert.match(deploymentHelp, /\bstatus\b/);
  assert.match(deploymentHelp, /\bupdate\b/);
  assert.match(deploymentHelp, /\brecover\b/);
  assert.match(deploymentHelp, /\bexec\b/);
  assert.match(deploymentHelp, /\bdestroy\b/);
  const deploymentPreviewHelp = runCommand(
    cleanArtifactPath,
    ['wharfie', 'deployment', 'preview', '--help'],
    {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    },
  ).stdout;
  assert.doesNotMatch(deploymentPreviewHelp, /--dir\b/);
  assert.doesNotMatch(deploymentPreviewHelp, /--output-dir\b/);
  const serviceStatus = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'service', 'status', '--json'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: {
        ...cleanEnvironment,
        XDG_DATA_HOME: path.join(cleanRunDirectory, 'service-data'),
        XDG_CONFIG_HOME: path.join(cleanRunDirectory, 'service-config'),
      },
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (serviceStatus.error) throw serviceStatus.error;
  assert.equal(serviceStatus.signal, null);
  assert.equal(serviceStatus.stderr, '');
  const serviceStatusReceipt = JSON.parse(serviceStatus.stdout);
  if (serviceStatusReceipt.kind === 'wharfie.service.status') {
    assert.equal(serviceStatus.status, 0);
    assert.equal(serviceStatusReceipt.schemaVersion, 3);
    assert.equal(serviceStatusReceipt.appId, 'portable-app');
    assert.equal(serviceStatusReceipt.unit, 'wharfie-portable-app.service');
    assert.equal(serviceStatusReceipt.installation?.state, 'absent');
    const desiredConvergence = serviceStatusReceipt.desiredConvergence;
    assert.deepEqual(Object.keys(desiredConvergence).sort(), [
      'appId',
      'basis',
      'desired',
      'disposition',
      'kind',
      'schemaVersion',
      'unit',
    ]);
    assert.equal(desiredConvergence.schemaVersion, 1);
    assert.equal(
      desiredConvergence.kind,
      'wharfie.service.desired-convergence',
    );
    assert.equal(desiredConvergence.appId, 'portable-app');
    assert.equal(desiredConvergence.unit, 'wharfie-portable-app.service');
    assert.deepEqual(Object.keys(desiredConvergence.desired).sort(), [
      'artifactId',
      'revisionId',
    ]);
    assert.equal(
      desiredConvergence.desired.artifactId,
      packagedArtifact.artifactId,
    );
    assert.equal(desiredConvergence.desired.revisionId, packagedRevisionId);
    assert.equal(desiredConvergence.disposition, 'authorized');
    assert.equal(desiredConvergence.basis, 'physical-absence');
  } else {
    assert.equal(serviceStatus.status, 1);
    assert.equal(serviceStatusReceipt.kind, 'wharfie.service.error');
    assert.equal(serviceStatusReceipt.action, 'status');
  }
  const workflowStartHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'start', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (workflowStartHelp.error) {
    throw workflowStartHelp.error;
  }
  assert.equal(workflowStartHelp.signal, null);
  assert.equal(workflowStartHelp.status, 0);
  for (const option of [
    '--workflow',
    '--idempotency-key',
    '--input',
    '--caller-metadata',
    '--json',
  ]) {
    assert.match(
      workflowStartHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  assert.doesNotMatch(workflowStartHelp.stdout, /\bdir\b/);
  const workflowSignalHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'signal', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (workflowSignalHelp.error) {
    throw workflowSignalHelp.error;
  }
  assert.equal(workflowSignalHelp.signal, null);
  assert.equal(workflowSignalHelp.status, 0);
  for (const option of [
    '--run-id',
    '--signal',
    '--delivery-id',
    '--payload',
    '--json',
  ]) {
    assert.match(
      workflowSignalHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  assert.doesNotMatch(workflowSignalHelp.stdout, /\bdir\b/);
  const retryEffectHelp = spawnSync(
    cleanArtifactPath,
    ['wharfie', 'retry-effect', '--help'],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (retryEffectHelp.error) {
    throw retryEffectHelp.error;
  }
  assert.equal(retryEffectHelp.signal, null);
  assert.equal(retryEffectHelp.status, 0);
  for (const option of [
    '--run-id',
    '--effect-id',
    '--successor-id',
    '--confirm-runner-stopped',
  ]) {
    assert.match(
      retryEffectHelp.stdout,
      new RegExp(`\\b${option.slice(2)}\\b`),
    );
  }
  const generatedResult = JSON.parse(
    runCommand(cleanArtifactPath, ['greet', 'packaged-user'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  assert.deepEqual(generatedResult, {
    message: 'hello packaged-user',
    requestId: 'portable-smoke',
    runtime: 'activity',
    nativeRecord: { message: 'hello packaged-user' },
  });

  const generatedCliProbe = spawnSync(cleanArtifactPath, cliProbeArgs, {
    cwd: cleanRunDirectory,
    encoding: 'utf8',
    env: cleanEnvironment,
    input: cliProbeInput,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (generatedCliProbe.error) throw generatedCliProbe.error;
  assert.equal(generatedCliProbe.signal, null);
  assert.equal(generatedCliProbe.status, 23);
  assert.deepEqual(JSON.parse(generatedCliProbe.stdout), expectedCliProbe);
  assert.equal(generatedCliProbe.stderr, 'portable-stderr\n');

  const explicitRuntimeOptionsProbe = spawnSync(
    cleanArtifactPath,
    ['--node-options=--no-warnings', ...cliProbeArgs],
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: cleanEnvironment,
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (explicitRuntimeOptionsProbe.error) {
    throw explicitRuntimeOptionsProbe.error;
  }
  assert.equal(explicitRuntimeOptionsProbe.signal, null);
  assert.equal(explicitRuntimeOptionsProbe.status, 23);
  assert.deepEqual(JSON.parse(explicitRuntimeOptionsProbe.stdout), {
    ...expectedCliProbe,
    execArgv: ['--no-warnings'],
  });
  assert.equal(explicitRuntimeOptionsProbe.stderr, 'portable-stderr\n');

  const inheritedRuntimeOptionsProbe = spawnSync(
    cleanArtifactPath,
    cliProbeArgs,
    {
      cwd: cleanRunDirectory,
      encoding: 'utf8',
      env: {
        ...cleanEnvironment,
        NODE_OPTIONS: '--require=wharfie-deliberately-missing-preload',
      },
      input: cliProbeInput,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (inheritedRuntimeOptionsProbe.error) {
    throw inheritedRuntimeOptionsProbe.error;
  }
  assert.equal(inheritedRuntimeOptionsProbe.signal, null);
  assert.equal(inheritedRuntimeOptionsProbe.status, 23);
  assert.deepEqual(
    JSON.parse(inheritedRuntimeOptionsProbe.stdout),
    expectedCliProbe,
  );
  assert.equal(inheritedRuntimeOptionsProbe.stderr, 'portable-stderr\n');

  const embeddedManifest = JSON.parse(
    runCommand(cleanArtifactPath, ['wharfie', 'manifest', '--no-pretty'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  assert.equal(embeddedManifest.schemaVersion, 4);
  assert.deepEqual(embeddedManifest.app, { id: 'portable-app' });
  assert.deepEqual(embeddedManifest.targets, [
    {
      nodeVersion: process.versions.node,
      platform: process.platform,
      architecture: process.arch,
      ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
    },
  ]);
  assert.deepEqual(embeddedManifest.cli.entrypoint, {
    kind: 'node',
    path: 'src/cli.ts',
    export: 'main',
  });
  assert.equal(
    embeddedManifest.activities.greet.entrypoint.path,
    'src/activity.ts',
  );
  assert.deepEqual(embeddedManifest.activities.greet.externalPackages, [
    { name: 'lmdb', version: installedLmdbMetadata.version },
  ]);
  assert.deepEqual(embeddedManifest.activities['persist-once'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'persistOnce',
    },
    externalPackages: [
      { name: 'lmdb', version: installedLmdbMetadata.version },
    ],
  });
  assert.deepEqual(embeddedManifest.activities['workflow-step'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'workflowStep',
    },
    externalPackages: [
      { name: 'lmdb', version: installedLmdbMetadata.version },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows['portable-linear'], {
    steps: [
      {
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      },
      {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'first' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows['portable-timer-signal'], {
    steps: [
      {
        id: 'first',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'workflow-input' },
      },
      { id: 'pause', kind: 'timer', delayMs: 5_000 },
      { id: 'continue', kind: 'signal' },
      {
        id: 'second',
        kind: 'activity',
        activity: 'workflow-step',
        input: { kind: 'step-output', step: 'continue' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.workflows[SEA_SCHEDULE_WORKFLOW_ID], {
    steps: [
      {
        id: 'scheduled',
        kind: 'activity',
        activity: SEA_WORKFLOW_ACTIVITY_ID,
        input: { kind: 'workflow-input' },
      },
    ],
  });
  assert.deepEqual(embeddedManifest.schedules, {
    [SEA_SCHEDULE_ID]: {
      cron: '0 0 29 2 *',
      workflow: SEA_SCHEDULE_WORKFLOW_ID,
      input: {
        ordinal: 1,
        markerDirectory: SEA_SCHEDULE_MARKER_DIRECTORY,
      },
      missed: 'latest',
      overlap: 'allow',
    },
  });
  const embeddedMetadata = JSON.parse(
    runCommand(cleanArtifactPath, ['wharfie', 'metadata', '--no-pretty'], {
      cwd: cleanRunDirectory,
      capture: true,
      env: cleanEnvironment,
    }).stdout,
  );
  const packagedAuthority = verifyPackageSeaArtifactHandoff({
    receipt: packageReceipt,
    artifactBytes: readFileSync(cleanArtifactPath),
    artifactRecord: packagedArtifactRecord,
    embeddedManifest,
    embeddedMetadata,
  });
  assert.equal(packagedAuthority.revision.revisionId, packagedRevisionId);
  assert.deepEqual(
    embeddedManifest.schedules,
    JSON.parse(JSON.stringify(packagedAuthority.revision.contract.schedules)),
  );

  const {
    dataRoot,
    controlPath,
    payloadPath,
    sessionPath,
    applicationStatePath,
    tableName: ledgerTableName,
  } = createVerifierPackagedStorageLayout({
    appId: embeddedManifest.app.id,
    root: cleanRunDirectory,
  });
  const residentActivityDispatchMarkerPath = path.join(
    cleanRunDirectory,
    'resident-activity-dispatch-must-remain-absent.json',
  );
  const lifecycleObserver = await createInstalledLedgerLifecycleObserver({
    installedPackageRoot,
    controlPath,
    applicationStatePath,
    tableName: ledgerTableName,
    appId: embeddedManifest.app.id,
  });
  const operatorEnvironment = {
    ...cleanEnvironment,
    WHARFIE_DATA_ROOT: dataRoot,
  };
  const sourceOperatorEnvironment = {
    ...cleanEnvironment,
    WHARFIE_CONTROL_ADAPTER: 'lmdb',
    WHARFIE_CONTROL_PATH: controlPath,
    WHARFIE_EXECUTION_LEDGER_TABLE: ledgerTableName,
    WHARFIE_EXECUTION_PAYLOAD_PATH: payloadPath,
    WHARFIE_LEDGER_SERVICE_SESSION_PATH: sessionPath,
    WHARFIE_APPLICATION_STATE_ADAPTER: 'lmdb',
    WHARFIE_APPLICATION_STATE_PATH: applicationStatePath,
  };
  const residentEnvironment = {
    ...operatorEnvironment,
    WHARFIE_RUNTIME_COMMAND: 'ledger-service',
    WHARFIE_SEA_VERIFIER_ACTIVITY_DISPATCH_MARKER:
      residentActivityDispatchMarkerPath,
  };
  const ledgerFixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot,
    controlPath,
    tableName: ledgerTableName,
    payloadPath,
    applicationStatePath,
    revisionId: packagedRevisionId,
  });
  const historicalOperatorRevisionId = `wrv1_${createHash('sha256')
    .update(
      `wharfie:sea-verifier:historical-operator-revision:v1\0${packagedRevisionId}`,
      'utf8',
    )
    .digest('base64url')}`;
  assert.notEqual(historicalOperatorRevisionId, packagedRevisionId);
  const operatorLedgerFixture = await createInstalledExecutionLedgerFixture({
    installedPackageRoot,
    controlPath,
    tableName: ledgerTableName,
    payloadPath,
    applicationStatePath,
    revisionId: historicalOperatorRevisionId,
  });
  verificationPhase = 'durable-execution';
  const durableIdempotencyKey = 'packaged-durable-managed-effect';
  const durableRunId = ledgerFixture.createRunId(
    embeddedManifest.app.id,
    durableIdempotencyKey,
  );
  const durableInput = {
    key: 'packaged-durable-key',
    value: { message: 'packaged-durable-value', ordinal: 1 },
  };
  const durableCallerMetadata = {
    requestId: 'packaged-durable-request',
    channel: 'relocated-sea',
  };
  const durableRunArgs = [
    'wharfie',
    'activity',
    'run',
    '--activity',
    'persist-once',
    '--idempotency-key',
    durableIdempotencyKey,
    '--input',
    JSON.stringify(durableInput),
    '--caller-metadata',
    JSON.stringify(durableCallerMetadata),
    '--json',
  ];
  const firstDurableRunText = runCommand(cleanArtifactPath, durableRunArgs, {
    cwd: cleanRunDirectory,
    capture: true,
    env: operatorEnvironment,
  }).stdout.trim();
  const firstDurableRunReceipt = JSON.parse(firstDurableRunText);
  assert.deepEqual(firstDurableRunReceipt, {
    schemaVersion: 1,
    kind: 'wharfie.execution-ledger.activity-run',
    appId: embeddedManifest.app.id,
    runId: durableRunId,
    revisionId: packagedRevisionId,
    activityId: 'persist-once',
    idempotencyKey: durableIdempotencyKey,
    disposition: 'completed',
    reused: false,
    runStatus: ledgerFixture.RunStatus.COMPLETED,
    invocationStatus: ledgerFixture.InvocationStatus.COMPLETED,
    attempt: {
      generation: 1,
      status: ledgerFixture.AttemptStatus.COMPLETED,
    },
  });
  for (const secret of [
    durableInput.key,
    durableInput.value.message,
    durableCallerMetadata.requestId,
    durableCallerMetadata.channel,
    'continuedAfterEffectDelivery',
  ]) {
    assert.equal(
      firstDurableRunText.includes(secret),
      false,
      `packaged durable-run row disclosed ${secret}`,
    );
  }

  const durableRunBeforeRetry = await ledgerFixture.readRun(durableRunId);
  assert.ok(durableRunBeforeRetry, 'packaged durable run was not retained');
  assert.deepEqual(
    {
      runId: durableRunBeforeRetry.run.runId,
      appId: durableRunBeforeRetry.run.appId,
      revisionId: durableRunBeforeRetry.run.revisionId,
      status: durableRunBeforeRetry.run.status,
      version: durableRunBeforeRetry.run.version,
    },
    {
      runId: durableRunId,
      appId: embeddedManifest.app.id,
      revisionId: packagedRevisionId,
      status: ledgerFixture.RunStatus.COMPLETED,
      version: 7,
    },
  );
  assert.deepEqual(
    durableRunBeforeRetry.invocations.map((invocation) => ({
      activityId: invocation.activityId,
      status: invocation.status,
      generation: invocation.generation,
    })),
    [
      {
        activityId: 'persist-once',
        status: ledgerFixture.InvocationStatus.COMPLETED,
        generation: 1,
      },
    ],
  );
  assert.equal(durableRunBeforeRetry.attempts.length, 1);
  assert.equal(
    durableRunBeforeRetry.attempts[0].status,
    ledgerFixture.AttemptStatus.COMPLETED,
  );
  assert.equal(durableRunBeforeRetry.attempts[0].generation, 1);
  assert.equal(durableRunBeforeRetry.effects.length, 1);
  const durableEffect = durableRunBeforeRetry.effects[0];
  assert.equal(durableEffect.effectId, 'persist-portable-state');
  assert.equal(durableEffect.status, ledgerFixture.EffectStatus.COMPLETED);
  assert.deepEqual(
    durableEffect.adapter,
    ledgerFixture.ApplicationStateAdapterDescriptor,
  );
  assert.deepEqual(durableEffect.requestedReplayProperties, [
    'idempotent',
    'transactional',
  ]);
  assert.deepEqual(durableEffect.substantiatedReplayProperties, [
    'idempotent',
    'transactional',
  ]);
  assert.deepEqual(
    {
      kind: durableEffect.destination.kind,
      namespace: durableEffect.destination.configuration.namespace,
    },
    {
      kind: 'application-state',
      namespace: embeddedManifest.app.id,
    },
  );
  const durableEventTypes = durableRunBeforeRetry.events.map(
    (event) => event.type,
  );
  assert.deepEqual(durableEventTypes, [
    'manual-run-created',
    'attempt-claimed',
    'attempt-started',
    'effect-requested',
    'effect-started',
    'effect-completed',
    'attempt-terminal',
  ]);
  const packagedActor = {
    kind: 'packaged-operator',
    id: packagedRevisionId,
  };
  const managedEffectActor = { kind: 'runtime', id: 'managed-effect' };
  assert.deepEqual(
    durableRunBeforeRetry.events.map((event) => event.actor),
    [
      packagedActor,
      packagedActor,
      packagedActor,
      managedEffectActor,
      managedEffectActor,
      managedEffectActor,
      packagedActor,
    ],
  );
  const durableEvidenceRef = durableRunBeforeRetry.attempts[0].evidenceRef;
  assert.ok(durableEvidenceRef, 'packaged durable run omitted evidence');
  const durableEvidence =
    await ledgerFixture.readExecutionPayload(durableEvidenceRef);
  assert.deepEqual(
    durableEvidence.frames.map(
      (/** @type {Record<string, any>} */ frame) => frame.type,
    ),
    ['start', 'effect-request', 'effect-result', 'completed'],
  );
  assert.equal(
    durableEvidence.frames[1].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(
    durableEvidence.frames[2].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(
    durableEvidence.frames[3].attemptId,
    durableEvidence.frames[0].attemptId,
  );
  assert.equal(durableEvidence.frames[1].effectId, SEA_CRASH_EFFECT_ID);
  assert.equal(durableEvidence.frames[2].effectId, SEA_CRASH_EFFECT_ID);
  assert.deepEqual(
    JSON.parse(JSON.stringify(durableEvidence.terminal.result)),
    {
      continuedAfterEffectDelivery: true,
      effect: { inserted: true },
      requestId: durableCallerMetadata.requestId,
    },
  );
  const durableReceiptBeforeRetry =
    await ledgerFixture.readApplicationStateReceipt(
      embeddedManifest.app.id,
      durableEffect.destinationEffectId,
    );
  assert.ok(
    durableReceiptBeforeRetry,
    'packaged durable effect has no receipt',
  );
  assert.deepEqual(
    {
      destinationEffectId: durableReceiptBeforeRetry.destination_effect_id,
      outcomeCode: durableReceiptBeforeRetry.outcome_code,
      inserted: durableReceiptBeforeRetry.inserted,
    },
    {
      destinationEffectId: durableEffect.destinationEffectId,
      outcomeCode: 'inserted',
      inserted: true,
    },
  );

  const secondDurableRunText = runCommand(cleanArtifactPath, durableRunArgs, {
    cwd: cleanRunDirectory,
    capture: true,
    env: operatorEnvironment,
  }).stdout.trim();
  assert.deepEqual(JSON.parse(secondDurableRunText), {
    ...firstDurableRunReceipt,
    reused: true,
  });
  assert.deepEqual(
    await ledgerFixture.readRun(durableRunId),
    durableRunBeforeRetry,
    'repeated packaged durable run changed ledger/effect history',
  );
  assert.deepEqual(
    await ledgerFixture.readApplicationStateReceipt(
      embeddedManifest.app.id,
      durableEffect.destinationEffectId,
    ),
    durableReceiptBeforeRetry,
    'repeated packaged durable run changed its destination receipt',
  );

  verificationPhase = 'managed-effect-crash';
  await verifyRelocatedSeaCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-crash-matrix'),
  });
  verificationPhase = 'mixed-settlement-crash';
  await verifyRelocatedSeaMixedSettlementCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'mixed-settlement-crash-matrix'),
  });
  verificationPhase = 'effect-reconciliation-crash';
  await verifyRelocatedSeaEffectReconciliationCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'effect-reconciliation-crash-matrix'),
  });
  verificationPhase = 'effect-successor-crash';
  await verifyRelocatedSeaManagedEffectSuccessorCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-successor-crash-matrix'),
  });
  verificationPhase = 'workflow-crash';
  await verifyRelocatedSeaWorkflowCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'workflow-crash-matrix'),
    wharfieBin,
    appDirectory,
  });
  verificationPhase = 'timer-signal-workflow';
  await verifyRelocatedSeaTimerSignalWorkflow({
    artifactPath: cleanArtifactPath,
    appId: embeddedManifest.app.id,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'timer-signal-workflow'),
  });

  // Destination setup needs a fresh authority of its own. Prepare historical
  // effect batches before the resident holds its long-lived token; their
  // distinct revision keeps its worker from consuming these operator targets.
  verificationPhase = 'resident-recovery';
  const recoveryEffectSpecs = (/** @type {string} */ prefix) => [
    {
      effectId: `${prefix}-01-pending`,
      state: /** @type {const} */ ('PENDING'),
    },
    {
      effectId: `${prefix}-02-receipt`,
      state: /** @type {const} */ ('STARTED_RECEIPT'),
    },
    {
      effectId: `${prefix}-03-absent`,
      state: /** @type {const} */ ('STARTED_ABSENT'),
    },
    {
      effectId: `${prefix}-04-terminal`,
      state: /** @type {const} */ ('TERMINAL'),
    },
  ];
  const sourceEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'source-mixed-effect-recovery',
      recoveryEffectSpecs('source'),
    );
  const seaEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'sea-mixed-effect-recovery',
      recoveryEffectSpecs('sea'),
    );
  const crashEffectIdSuffix = 'e'.repeat(470);
  const crashEffectSpecs = [
    ...Array.from(
      { length: CRASH_RECOVERY_TERMINAL_PADDING_EFFECTS },
      (_value, index) => ({
        effectId: `crash-terminal-${String(index).padStart(2, '0')}-${crashEffectIdSuffix}`,
        state: /** @type {const} */ ('TERMINAL'),
      }),
    ),
    {
      effectId: `crash-pending-${crashEffectIdSuffix}`,
      state: /** @type {const} */ ('PENDING'),
    },
    ...Array.from({ length: 15 }, (_value, index) => ({
      effectId: `crash-started-${String(index).padStart(2, '0')}-${crashEffectIdSuffix}`,
      state: /** @type {const} */ ('STARTED_ABSENT'),
    })),
  ];
  const seaCrashEffectBatch =
    await operatorLedgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'sea-output-backpressure-crash-recovery',
      crashEffectSpecs,
      {
        // These remain valid 500-byte opaque IDs. JSON's required control-
        // character escaping expands each public history row enough to
        // exceed ordinary Darwin/Linux child-pipe capacity with a modest
        // durable fixture.
        actor: {
          kind: '\u0001'.repeat(500),
          id: '\u0002'.repeat(500),
        },
      },
    );

  const residentEffectBatch =
    await ledgerFixture.createApplicationStateRecoveryBatchRun(
      embeddedManifest.app.id,
      'resident-current-revision-effect-recovery',
      [
        { effectId: 'resident-pending', state: 'PENDING' },
        { effectId: 'resident-started', state: 'STARTED_ABSENT' },
      ],
    );
  const residentRunBeforeRecovery = await ledgerFixture.readRun(
    residentEffectBatch.runId,
  );
  assert.ok(residentRunBeforeRecovery);
  assert.deepEqual(
    residentRunBeforeRecovery.effects.map((effect) => effect.status),
    ['PENDING', 'STARTED'],
  );
  const residentDestinationsBeforeRecovery =
    await readManagedEffectBatchDestinations(
      ledgerFixture,
      embeddedManifest.app.id,
      residentEffectBatch,
    );
  assert.equal(existsSync(residentActivityDispatchMarkerPath), false);

  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let firstResidentService;
  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let secondResidentService;
  /** @type {ReturnType<typeof spawnResidentService> | undefined} */
  let outputBlockedRecovery;
  /** @type {string | undefined} */
  let abruptlyTerminatedSessionEndpoint;
  try {
    firstResidentService = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: residentEnvironment,
    });
    await waitForResidentControlVolume(controlPath, firstResidentService);
    const firstReady = await waitForResidentLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 1,
      firstResidentService,
      'READY generation 1',
    );
    assert.equal(firstReady.serviceId, lifecycleObserver.serviceId);
    assert.equal(firstReady.appId, embeddedManifest.app.id);
    assert.equal(firstReady.revisionId, packagedRevisionId);
    const firstSessionId = firstReady.sessionId;
    abruptlyTerminatedSessionEndpoint = lifecycleObserver.getSessionEndpoint(
      firstSessionId,
      sessionPath,
    );
    const firstOwnership = await lifecycleObserver.readOwnership();
    assert.equal(firstOwnership?.sessionId, firstSessionId);
    assert.equal(firstOwnership?.ownerKind, 'resident');
    assert.equal(firstOwnership?.generation, 1);

    const residentRunAfterRecovery = await waitForDurableRun(
      {
        read: async () =>
          await ledgerFixture.readRun(residentEffectBatch.runId),
      },
      (snapshot) =>
        snapshot?.events.length ===
          residentRunBeforeRecovery.events.length + 1 &&
        snapshot.events.at(-1)?.type === 'attempt-became-uncertain',
      firstResidentService,
      'atomic resident recovery of current-revision STARTED work',
    );
    assertSettledManagedEffectBatchRun(
      residentRunBeforeRecovery,
      residentRunAfterRecovery,
      residentEffectBatch,
      { kind: 'resident-recovery', id: embeddedManifest.app.id },
      undefined,
    );
    assert.deepEqual(
      await readManagedEffectBatchDestinations(
        ledgerFixture,
        embeddedManifest.app.id,
        residentEffectBatch,
      ),
      residentDestinationsBeforeRecovery,
    );
    assert.equal(existsSync(residentActivityDispatchMarkerPath), false);
    assert.equal(firstResidentService.getExit(), null);
    await lifecycleObserver.assertReady(await lifecycleObserver.read());

    const postRecoveryIdempotencyKey = 'resident-post-managed-effect-recovery';
    const postRecoveryRunId = ledgerFixture.createRunId(
      embeddedManifest.app.id,
      postRecoveryIdempotencyKey,
    );
    const postRecoverySubmit = JSON.parse(
      runCommand(
        cleanArtifactPath,
        [
          'wharfie',
          'submit',
          '--activity',
          'persist-once',
          '--idempotency-key',
          postRecoveryIdempotencyKey,
          '--input',
          JSON.stringify({
            key: 'resident-post-recovery-key',
            value: { message: 'resident worker remained usable' },
          }),
          '--caller-metadata',
          JSON.stringify({ requestId: 'resident-post-recovery-request' }),
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(postRecoverySubmit, {
      schemaVersion: 1,
      kind: 'wharfie.execution-ledger.activity-submit',
      appId: embeddedManifest.app.id,
      runId: postRecoveryRunId,
      revisionId: packagedRevisionId,
      activityId: 'persist-once',
      idempotencyKey: postRecoveryIdempotencyKey,
      reused: false,
      runStatus: ledgerFixture.RunStatus.RUNNING,
      invocationStatus: ledgerFixture.InvocationStatus.RUNNABLE,
    });
    const postRecoveryRun = await waitForDurableRun(
      { read: async () => await ledgerFixture.readRun(postRecoveryRunId) },
      (snapshot) =>
        snapshot?.run.status === ledgerFixture.RunStatus.COMPLETED &&
        snapshot.invocations[0]?.status ===
          ledgerFixture.InvocationStatus.COMPLETED &&
        snapshot.attempts[0]?.status === ledgerFixture.AttemptStatus.COMPLETED,
      firstResidentService,
      'post-recovery resident activity completion',
    );
    assert.equal(postRecoveryRun.attempts.length, 1);
    assert.equal(postRecoveryRun.attempts[0].generation, 1);
    assert.equal(postRecoveryRun.effects.length, 1);
    assert.equal(
      postRecoveryRun.effects[0].status,
      ledgerFixture.EffectStatus.COMPLETED,
    );
    assert.ok(
      await ledgerFixture.readApplicationStateReceipt(
        embeddedManifest.app.id,
        postRecoveryRun.effects[0].destinationEffectId,
      ),
    );
    assert.equal(existsSync(residentActivityDispatchMarkerPath), false);
    assert.equal(firstResidentService.getExit(), null);
    await lifecycleObserver.assertReady(await lifecycleObserver.read());

    // These runs exercise app-scoped, source-independent operator recovery for
    // historical revisions. Keeping them distinct from the resident's exact
    // embedded revision prevents the live worker from legitimately recovering
    // or dispatching verifier-injected work before the ownership assertions.
    const claimedRunId = await operatorLedgerFixture.createClaimedRun(
      embeddedManifest.app.id,
      'packaged-operator-claimed-run',
    );
    const crossAppRunId = await operatorLedgerFixture.createClaimedRun(
      'other-portable-app',
      'packaged-operator-cross-app-run',
    );
    const missingRunId = operatorLedgerFixture.createRunId(
      embeddedManifest.app.id,
      'packaged-operator-missing-run',
    );
    const effectRecoveryTargets = [
      {
        label: 'source mixed-effect batch',
        fixture: sourceEffectBatch,
        command: process.execPath,
        operatorPrefix: [wharfieBin, 'ops'],
        environment: sourceOperatorEnvironment,
        actor: { kind: 'local', id: 'cli' },
      },
      {
        label: 'SEA mixed-effect batch',
        fixture: seaEffectBatch,
        command: cleanArtifactPath,
        operatorPrefix: ['wharfie'],
        environment: operatorEnvironment,
        actor: {
          kind: 'packaged-operator',
          id: packagedRevisionId,
        },
      },
    ];
    const effectReceiptsBeforeRecovery = new Map();
    for (const target of effectRecoveryTargets) {
      for (const effect of target.fixture.effects) {
        const receipt = await ledgerFixture.readApplicationStateReceipt(
          embeddedManifest.app.id,
          effect.destinationEffectId,
        );
        effectReceiptsBeforeRecovery.set(effect.destinationEffectId, receipt);
        assert.equal(
          receipt !== null,
          effect.receiptPresent,
          `${target.label} ${effect.effectId} began with the wrong receipt state`,
        );
      }
    }
    const crashRunBeforeRecovery = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.ok(crashRunBeforeRecovery);
    assert.equal(
      crashRunBeforeRecovery.effects.length,
      crashEffectSpecs.length,
    );
    const crashReceiptIds = seaCrashEffectBatch.effects.map(
      (effect) => effect.destinationEffectId,
    );
    const crashReceiptsBeforeRecovery =
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      );
    for (const effect of seaCrashEffectBatch.effects) {
      assert.equal(
        crashReceiptsBeforeRecovery.get(effect.destinationEffectId) !== null,
        effect.receiptPresent,
        `crash fixture ${effect.effectId} began with the wrong receipt state`,
      );
    }

    const sourceInspectionText = runCommand(
      process.execPath,
      [wharfieBin, 'ops', 'inspect', '--run-id', claimedRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: sourceOperatorEnvironment,
      },
    ).stdout.trim();
    const packagedInspectionText = runCommand(
      cleanArtifactPath,
      ['wharfie', 'inspect', '--run-id', claimedRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: operatorEnvironment,
      },
    ).stdout.trim();
    assert.deepEqual(
      JSON.parse(packagedInspectionText),
      JSON.parse(sourceInspectionText),
      'source and packaged exact-run inspection views diverged',
    );
    for (const secret of [
      'sea-input-secret',
      'sea-caller-secret',
      'sea-fencing-secret',
      'payload',
      'evidence',
      'transcript',
    ]) {
      assert.equal(
        packagedInspectionText.includes(secret),
        false,
        `packaged inspection disclosed ${secret}`,
      );
    }
    for (const target of effectRecoveryTargets) {
      const sourceEffectInspectionText = runCommand(
        process.execPath,
        [
          wharfieBin,
          'ops',
          'inspect',
          '--run-id',
          target.fixture.runId,
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: sourceOperatorEnvironment,
        },
      ).stdout.trim();
      const seaEffectInspectionText = runCommand(
        cleanArtifactPath,
        ['wharfie', 'inspect', '--run-id', target.fixture.runId, '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout.trim();
      const sourceEffectInspection = assertManagedEffectBatchInspectionView(
        sourceEffectInspectionText,
        target.fixture,
        ledgerFixture.ApplicationStateAdapterDescriptor,
      );
      const seaEffectInspection = assertManagedEffectBatchInspectionView(
        seaEffectInspectionText,
        target.fixture,
        ledgerFixture.ApplicationStateAdapterDescriptor,
      );
      assert.deepEqual(
        seaEffectInspection,
        sourceEffectInspection,
        `${target.label} source and SEA effect inspections diverged`,
      );
    }
    const crashInspectionBytes = Buffer.byteLength(
      runCommand(
        cleanArtifactPath,
        ['wharfie', 'inspect', '--run-id', seaCrashEffectBatch.runId, '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
      'utf8',
    );
    assert.ok(
      crashInspectionBytes >= CRASH_RECOVERY_MIN_RESPONSE_BYTES,
      `crash fixture operator response is only ${crashInspectionBytes} bytes; ${CRASH_RECOVERY_MIN_RESPONSE_BYTES} bytes are required for deterministic stdout backpressure`,
    );

    const sourceRunPage = JSON.parse(
      runCommand(
        process.execPath,
        [
          wharfieBin,
          'ops',
          'list',
          '--dir',
          appDirectory,
          '--limit',
          '100',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: sourceOperatorEnvironment,
        },
      ).stdout,
    );
    const packagedRunPage = JSON.parse(
      runCommand(
        cleanArtifactPath,
        ['wharfie', 'list', '--limit', '100', '--json'],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(
      packagedRunPage,
      sourceRunPage,
      'source and packaged durable run-history views diverged',
    );
    assert.ok(
      packagedRunPage.items.some(
        (item) =>
          item.runId === claimedRunId &&
          item.revisionId === historicalOperatorRevisionId,
      ),
      'packaged durable run history omitted the seeded historical run',
    );

    const missingCancellation = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'cancel',
        '--run-id',
        missingRunId,
        '--request-id',
        'sea-missing-cancel-request',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingCancellation.error) throw missingCancellation.error;
    assert.equal(missingCancellation.status, 1);
    assert.match(
      missingCancellation.stderr,
      /cancellation refuses to create work/,
    );

    const missingInspection = spawnSync(
      cleanArtifactPath,
      ['wharfie', 'inspect', '--run-id', missingRunId, '--json'],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingInspection.error) throw missingInspection.error;
    assert.equal(missingInspection.status, 1);
    assert.match(missingInspection.stderr, /No durable execution-ledger run/);
    const missingRecovery = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        missingRunId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingRecovery.error) throw missingRecovery.error;
    assert.equal(missingRecovery.status, 1);
    assert.match(missingRecovery.stderr, /refuses to create work/);
    const missingReconciliation = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'reconcile',
        '--run-id',
        missingRunId,
        '--reconciliation-id',
        'sea-missing-reconciliation-request',
        '--evidence-file',
        'evidence-is-not-read-for-a-missing-run.json',
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (missingReconciliation.error) throw missingReconciliation.error;
    assert.equal(missingReconciliation.status, 1);
    assert.match(
      missingReconciliation.stderr,
      /reconciliation refuses to create work/,
    );
    assert.equal(await ledgerFixture.readRun(missingRunId), null);

    for (const command of ['inspect', 'recover', 'reconcile', 'cancel']) {
      const args = ['wharfie', command, '--run-id', crossAppRunId, '--json'];
      if (command === 'recover') args.push('--confirm-runner-stopped');
      if (command === 'reconcile') {
        args.push(
          '--reconciliation-id',
          'sea-cross-app-reconciliation-request',
          '--evidence-file',
          'evidence-is-not-read-for-a-cross-app-run.json',
          '--confirm-runner-stopped',
        );
      }
      if (command === 'cancel') {
        args.push('--request-id', 'sea-cross-app-cancel-request');
      }
      const result = spawnSync(cleanArtifactPath, args, {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /does not belong to packaged application/);
    }
    assert.equal(
      (await ledgerFixture.readRun(crossAppRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.CLAIMED,
    );

    const activeRecovery = spawnSync(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        claimedRunId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        encoding: 'utf8',
        env: operatorEnvironment,
      },
    );
    if (activeRecovery.error) throw activeRecovery.error;
    assert.equal(activeRecovery.status, 1);
    assert.match(
      activeRecovery.stderr,
      /Local service session is already active/,
    );
    assert.equal(
      (await ledgerFixture.readRun(claimedRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.CLAIMED,
    );

    const effectsBeforeActiveRefusal = new Map();
    for (const target of effectRecoveryTargets) {
      effectsBeforeActiveRefusal.set(
        target.fixture.runId,
        await ledgerFixture.readRun(target.fixture.runId),
      );
    }
    for (const target of effectRecoveryTargets) {
      const refused = spawnSync(
        target.command,
        [
          ...target.operatorPrefix,
          'recover',
          '--run-id',
          target.fixture.runId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          encoding: 'utf8',
          env: target.environment,
        },
      );
      if (refused.error) throw refused.error;
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, '');
      assert.match(
        refused.stderr,
        /Local service session is already active/,
        `${target.label} recovery did not refuse the active owner`,
      );
    }
    for (const target of effectRecoveryTargets) {
      assert.deepEqual(
        await ledgerFixture.readRun(target.fixture.runId),
        effectsBeforeActiveRefusal.get(target.fixture.runId),
        `${target.label} active-owner refusal mutated its STARTED effect`,
      );
    }

    const firstExit = await signalResidentService(
      firstResidentService,
      'SIGKILL',
    );
    assert.equal(firstExit.code, null);
    assert.equal(firstExit.signal, 'SIGKILL');
    const afterKill = await waitForDurableLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 1,
      'READY generation 1 after abrupt termination',
    );
    assert.equal(afterKill.sessionId, firstSessionId);
    const staleFirstOwnership = await lifecycleObserver.readOwnership();
    assert.equal(staleFirstOwnership?.sessionId, firstSessionId);
    assert.equal(staleFirstOwnership?.ownerKind, 'resident');
    assert.equal(staleFirstOwnership?.generation, 1);
    if (process.platform !== 'win32') {
      assert.equal(
        existsSync(abruptlyTerminatedSessionEndpoint),
        true,
        'abrupt resident termination did not retain its exact Unix liveness socket',
      );
    }

    seaCoordinatorHandoff.afterSigkill({
      artifactPath: cleanArtifactPath,
      appId: embeddedManifest.app.id,
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      label: 'resident crash recovery killed-owner handoff',
      exit: firstExit,
      ownership: staleFirstOwnership,
    });

    outputBlockedRecovery = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      args: [
        'wharfie',
        'recover',
        '--run-id',
        seaCrashEffectBatch.runId,
        '--confirm-runner-stopped',
        '--json',
      ],
      consumeStdout: false,
    });
    const crashRecoverySequence = crashRunBeforeRecovery.events.length + 1;
    await waitForDurableRun(
      {
        read: async () =>
          await ledgerFixture.readRun(seaCrashEffectBatch.runId),
      },
      (snapshot) =>
        snapshot?.events.length === crashRecoverySequence &&
        snapshot.events.at(-1)?.type === 'attempt-became-uncertain' &&
        snapshot.run.status === ledgerFixture.RunStatus.BLOCKED &&
        snapshot.invocations[0]?.status ===
          ledgerFixture.InvocationStatus.UNCERTAIN &&
        snapshot.attempts[0]?.status === ledgerFixture.AttemptStatus.ABANDONED,
      outputBlockedRecovery,
      'one compound managed-effect settlement',
    );
    const firstRecoveryResponseByte = await waitForPausedStdoutByte(
      outputBlockedRecovery,
    );
    assert.equal(firstRecoveryResponseByte.length, 1);
    assert.equal(firstRecoveryResponseByte.toString('utf8'), '{');
    // Mutation ownership is intentionally released before the command writes
    // its response. The crash boundary is therefore durable settlement after
    // a clean owner release, with only response delivery still in flight.
    assert.equal(await lifecycleObserver.readOwnership(), null);
    const responseAuthorityInput = {
      artifactPath: cleanArtifactPath,
      appId: embeddedManifest.app.id,
      cwd: cleanRunDirectory,
      env: operatorEnvironment,
      label: 'compound recovery released response',
    };
    const releasedResponseAuthority = seaCoordinatorHandoff.assertReleased(
      responseAuthorityInput,
    );
    assert.equal(
      outputBlockedRecovery.getExit(),
      null,
      `Relocated SEA drained a ${crashInspectionBytes}-byte response after the verifier consumed only its first byte.`,
    );
    const outputBlockedExit = await signalResidentService(
      outputBlockedRecovery,
      'SIGKILL',
    );
    assert.equal(outputBlockedExit.code, null);
    assert.equal(outputBlockedExit.signal, 'SIGKILL');
    outputBlockedRecovery.child.stdout?.destroy();
    assert.equal(
      await lifecycleObserver.readOwnership(),
      null,
      'response-loss SIGKILL resurrected released mutation ownership',
    );
    assert.deepEqual(
      seaCoordinatorHandoff.assertReleased(responseAuthorityInput),
      releasedResponseAuthority,
      'response-loss SIGKILL changed released coordinator authority',
    );

    const crashRunAfterKill = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.ok(crashRunAfterKill);
    assert.equal(
      crashRunAfterKill.events.length,
      crashRecoverySequence,
      'response-loss crash appended more than one compound recovery event',
    );
    assert.equal(
      crashRunAfterKill.events.at(-1)?.type,
      'attempt-became-uncertain',
    );
    assert.deepEqual(crashRunAfterKill.events.at(-1)?.actor, {
      kind: 'packaged-operator',
      id: packagedRevisionId,
    });
    const crashEffectsBeforeById = new Map(
      crashRunBeforeRecovery.effects.map((effect) => [effect.effectId, effect]),
    );
    const crashEffectsAfterKillById = new Map(
      crashRunAfterKill.effects.map((effect) => [effect.effectId, effect]),
    );
    const compoundRecoverySequence = crashRunAfterKill.events.at(-1).sequence;
    for (const effect of seaCrashEffectBatch.effects) {
      const before = crashEffectsBeforeById.get(effect.effectId);
      const after = crashEffectsAfterKillById.get(effect.effectId);
      assert.ok(before, `crash fixture lost pre-recovery ${effect.effectId}`);
      assert.ok(after, `crash recovery lost ${effect.effectId}`);
      assert.equal(
        after.status,
        effect.recoveredStatus || effect.initialStatus,
        `crash recovery settled ${effect.effectId} incorrectly`,
      );
      if (effect.recoveryAction) {
        assert.equal(
          after.lastSequence,
          compoundRecoverySequence,
          `crash recovery did not atomically settle ${effect.effectId}`,
        );
      } else {
        assert.deepEqual(
          after,
          before,
          `crash recovery rewrote terminal padding effect ${effect.effectId}`,
        );
      }
    }
    const crashReceiptsAfterKill =
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      );
    assert.deepEqual(
      crashReceiptsAfterKill,
      crashReceiptsBeforeRecovery,
      'response-loss recovery dispatched an unresolved effect or rewrote a permanent receipt',
    );

    const repeatedCrashRecoveryText = runCommand(
      cleanArtifactPath,
      [
        'wharfie',
        'recover',
        '--run-id',
        seaCrashEffectBatch.runId,
        '--confirm-runner-stopped',
        '--json',
      ],
      {
        cwd: cleanRunDirectory,
        capture: true,
        env: operatorEnvironment,
      },
    ).stdout.trim();
    assert.ok(
      Buffer.byteLength(repeatedCrashRecoveryText, 'utf8') >=
        CRASH_RECOVERY_MIN_RESPONSE_BYTES,
      'restarted generic recovery response no longer exceeds the asserted backpressure floor',
    );
    const repeatedCrashRecovery = JSON.parse(repeatedCrashRecoveryText);
    assert.deepEqual(repeatedCrashRecovery.recovery, {
      action: 'none',
      changed: false,
    });
    assert.equal(repeatedCrashRecovery.run.status, 'BLOCKED');
    assert.equal(repeatedCrashRecovery.invocations[0].status, 'UNCERTAIN');
    assert.equal(repeatedCrashRecovery.attempts[0].status, 'ABANDONED');
    assert.equal(
      await lifecycleObserver.readOwnership(),
      null,
      'restarted recovery retained manual mutation ownership after output',
    );
    const crashRunAfterRestart = await ledgerFixture.readRun(
      seaCrashEffectBatch.runId,
    );
    assert.deepEqual(
      crashRunAfterRestart,
      crashRunAfterKill,
      'restarted packaged recovery changed durable run/effect/event truth',
    );
    assert.deepEqual(
      await ledgerFixture.readApplicationStateReceipts(
        embeddedManifest.app.id,
        crashReceiptIds,
      ),
      crashReceiptsBeforeRecovery,
      'restarted packaged recovery dispatched an unresolved effect or changed a receipt',
    );

    for (const target of effectRecoveryTargets) {
      const recoveryText = runCommand(
        target.command,
        [
          ...target.operatorPrefix,
          'recover',
          '--run-id',
          target.fixture.runId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: target.environment,
        },
      ).stdout.trim();
      assertManagedEffectBatchRecoveryView(recoveryText, target.fixture, {
        adapter: ledgerFixture.ApplicationStateAdapterDescriptor,
        actor: target.actor,
      });

      const durable = await ledgerFixture.readRun(target.fixture.runId);
      assert.equal(durable?.run.status, ledgerFixture.RunStatus.BLOCKED);
      assert.equal(
        durable?.invocations[0].status,
        ledgerFixture.InvocationStatus.UNCERTAIN,
      );
      assert.equal(
        durable?.attempts[0].status,
        ledgerFixture.AttemptStatus.ABANDONED,
      );
      const effectsById = new Map(
        durable?.effects.map((effect) => [effect.effectId, effect]),
      );
      const recoverySequence = durable?.events.at(-1)?.sequence;
      for (const effect of target.fixture.effects) {
        const retained = effectsById.get(effect.effectId);
        assert.ok(retained, `${target.label} lost ${effect.effectId}`);
        assert.equal(
          retained.status,
          effect.recoveredStatus || effect.initialStatus,
          `${target.label} settled ${effect.effectId} incorrectly`,
        );
        if (effect.recoveryAction) {
          assert.equal(
            retained.lastSequence,
            recoverySequence,
            `${target.label} did not settle ${effect.effectId} atomically`,
          );
        } else {
          assert.ok(
            retained.lastSequence < recoverySequence,
            `${target.label} rewrote terminal sibling ${effect.effectId}`,
          );
        }
      }
      const eventTypes = [
        ...seededManagedEffectEventTypes(target.fixture),
        'attempt-became-uncertain',
      ];
      const eventActors = [
        ...Array.from({ length: eventTypes.length - 1 }, () => ({
          kind: 'local',
          id: 'sea-verifier',
        })),
        target.actor,
      ];
      assert.deepEqual(
        durable?.events.map((/** @type {Record<string, any>} */ event) => ({
          type: event.type,
          actor: event.actor,
        })),
        eventTypes.map((type, index) => ({
          type,
          actor: eventActors[index],
        })),
        `${target.label} durable event truth diverged from its operator view`,
      );
      assert.equal(
        durable?.events.length,
        effectsBeforeActiveRefusal.get(target.fixture.runId).events.length + 1,
        `${target.label} recovery was not one compound ledger event`,
      );
      for (const effect of target.fixture.effects) {
        const durableReceipt = await ledgerFixture.readApplicationStateReceipt(
          embeddedManifest.app.id,
          effect.destinationEffectId,
        );
        assert.deepEqual(
          durableReceipt,
          effectReceiptsBeforeRecovery.get(effect.destinationEffectId),
          effect.receiptPresent
            ? `${target.label} recovery rewrote ${effect.effectId}'s permanent receipt`
            : `${target.label} recovery created a receipt for ${effect.effectId}`,
        );
      }
    }

    const packagedRecovery = JSON.parse(
      runCommand(
        cleanArtifactPath,
        [
          'wharfie',
          'recover',
          '--run-id',
          claimedRunId,
          '--confirm-runner-stopped',
          '--json',
        ],
        {
          cwd: cleanRunDirectory,
          capture: true,
          env: operatorEnvironment,
        },
      ).stdout,
    );
    assert.deepEqual(packagedRecovery.recovery, {
      action: 'released-unstarted-claim',
      changed: true,
    });
    assert.equal(packagedRecovery.run.revisionId, historicalOperatorRevisionId);
    assert.equal(
      packagedRecovery.invocations[0].status,
      ledgerFixture.InvocationStatus.RUNNABLE,
    );
    assert.equal(
      packagedRecovery.attempts[0].status,
      ledgerFixture.AttemptStatus.ABANDONED,
    );
    assert.equal(
      (await ledgerFixture.readRun(claimedRunId))?.attempts[0].status,
      ledgerFixture.AttemptStatus.ABANDONED,
    );

    secondResidentService = spawnResidentService(cleanArtifactPath, {
      cwd: cleanRunDirectory,
      env: residentEnvironment,
    });
    await waitForResidentControlVolume(controlPath, secondResidentService);
    const secondReady = await waitForResidentLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'READY' && snapshot.generation === 2,
      secondResidentService,
      'READY generation 2 after recovery',
    );
    assert.notEqual(secondReady.sessionId, firstSessionId);
    assert.equal(secondReady.revisionId, packagedRevisionId);

    const secondExit = await signalResidentService(
      secondResidentService,
      'SIGTERM',
    );
    assert.equal(secondExit.code, 0);
    assert.equal(secondExit.signal, null);
    const stopped = await waitForDurableLifecycle(
      lifecycleObserver,
      (snapshot) => snapshot?.status === 'STOPPED' && snapshot.generation === 2,
      'STOPPED generation 2 after SIGTERM',
    );
    assert.equal(stopped.sessionId, secondReady.sessionId);
  } finally {
    await Promise.all([
      stopResidentServiceForCleanup(firstResidentService),
      stopResidentServiceForCleanup(secondResidentService),
      stopResidentServiceForCleanup(outputBlockedRecovery),
    ]);
    if (process.platform !== 'win32' && abruptlyTerminatedSessionEndpoint) {
      rmSync(abruptlyTerminatedSessionEndpoint, { force: true });
    }
  }

  if (process.platform !== 'win32' && abruptlyTerminatedSessionEndpoint) {
    assert.equal(
      existsSync(abruptlyTerminatedSessionEndpoint),
      false,
      'SEA verifier left the abruptly terminated resident socket behind',
    );
  }

  // The relocated main artifact is the only remaining consumer of its build
  // output. Remove those duplicate SEA bytes before the Linux-only second
  // revision is constructed.
  rmSync(outputDirectory, { recursive: true, force: true });
  assert.equal(existsSync(outputDirectory), false);
  verificationPhase = 'schedule-restart';
  const scheduleProof =
    process.platform === 'linux'
      ? await packageAndVerifyRelocatedSeaScheduleRestart({
          wharfieBin,
          appDirectory,
          cleanEnvironment,
          cleanRunDirectory,
          installedPackageRoot,
          baseRevisionId: packagedRevisionId,
        })
      : null;

  verificationPhase = 'artifact-integrity';
  const artifactSize = statSync(cleanArtifactPath).size;
  const artifactSha256 = createHash('sha256')
    .update(readFileSync(cleanArtifactPath))
    .digest('hex');
  assert.equal(
    artifactSha256,
    Buffer.from(packagedArtifact.byteDigest.value, 'base64url').toString('hex'),
  );
  process.stdout.write(
    `Observer control-store reads: ${JSON.stringify(observerControlReads)}\n`,
  );
  assertApplicationStateResidual();
  process.stdout.write(
    `Verified installed Wharfie ${installedVersion}, source and generated CLI argv/stdio/exit semantics, source CLI activity, clean generated ${process.platform} SEA activity, and relocated-SEA durable managed-effect execution/idempotent replay plus app-scoped exact-run inspection/recovery/reconciliation/cancellation command boundaries, explicit public coordinator takeover-and-release with exact receipt replay before every confirmed killed-owner restart and unchanged RELEASED authority across owner-free response-loss crashes, eight-boundary relocated-SEA managed-effect SIGKILL recovery/replay without destination redispatch, three-boundary relocated-SEA mixed-settlement SIGKILL recovery/replay with exact payload reuse and no destination redispatch, four-disposition relocated-SEA effect reconciliation from a late receipt and permanent not-applied resolution with destination, payload-publication, and ledger-response SIGKILL replay and no authored app, activity, or normal adapter dispatch, six-boundary public-command relocated-SEA managed-effect successor authorization/start/destination/terminal SIGKILL recovery with response-loss replay, orphan payload reuse, inserted and already-present receipt outcomes, immutable causal source/target history, and no authored app, activity, or normal-adapter redispatch, cross-surface public workflow start/replay, offline run-level workflow cancellation, persisted timer-deadline SIGKILL/takeover plus current-wait signal acceptance and exact replay, and five-boundary relocated-SEA workflow claim/start/terminal/recovery-response/reconciliation-response SIGKILL recovery with exact linear successor authority and no authored redispatch, atomic mixed PENDING/STARTED managed-effect settlement from permanent receipt/absence evidence, live current-revision resident recovery without authored activity redispatch or process exit, relocated-SEA compound-recovery response-loss SIGKILL/restart, durable ledger-service crash recovery with locked LMDB and Node unavailable on PATH${scheduleProof ? `, and due schedule ${scheduleProof.expected.occurrenceId} with one physical dispatch across real SIGKILL/replacement and an unchanged post-restart poll` : ', with the due-schedule/restart proof correctly gated to Linux'} (${artifactSize} bytes; sha256 ${artifactSha256})\n`,
  );
} catch (error) {
  verificationError = error;
  retainSeaFailure(error);
} finally {
  for (const cleanup of [
    () => packaged?.cleanup(),
    () => rmSync(verificationRoot, { recursive: true, force: true }),
  ]) {
    try {
      cleanup();
    } catch (error) {
      verificationCleanupErrors.push(error);
    }
  }
  if (existsSync(verificationRoot)) {
    verificationCleanupErrors.push(
      new Error(`SEA verifier work remains after cleanup: ${verificationRoot}`),
    );
  }
}
if (verificationError || verificationCleanupErrors.length > 0) {
  if (!verificationError) {
    verificationPhase = 'cleanup';
    retainSeaFailure(verificationCleanupErrors[0]);
  }
  if (verificationError && verificationCleanupErrors.length === 0) {
    throw verificationError;
  }
  throw new AggregateError(
    [
      ...(verificationError ? [verificationError] : []),
      ...verificationCleanupErrors,
    ],
    'Package SEA verification failed and cleanup was incomplete.',
  );
}
