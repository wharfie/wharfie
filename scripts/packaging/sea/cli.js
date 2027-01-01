import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCommand } from '../../package-verification.js';
import {
  SEA_SCHEDULE_WORKFLOW_ID,
  SEA_SCHEDULE_ID,
  SEA_SCHEDULE_MARKER_DIRECTORY,
} from './schedule.js';
import { SEA_WORKFLOW_ACTIVITY_ID } from './workflow-evidence.js';

/**
 * @param {string} appDirectory - Source application.
 * @returns {{cliProbeArgs: string[], cliProbeInput: string, expectedCliProbe: {argvTail: string[], applicationArgs: string[], execArgv: string[], stdin: string}}} - Exact expectations to reuse on the relocated binary.
 */
export function verifySourceCli(appDirectory) {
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
  return { cliProbeArgs, cliProbeInput, expectedCliProbe };
}

/**
 * Check both command surfaces with Node absent from the copied binary's PATH.
 * @param {{
 *   cleanArtifactPath: string,
 *   cleanRunDirectory: string,
 *   cleanEnvironment: Record<string, string>,
 *   packagedArtifactId: string,
 *   packagedRevisionId: string,
 *   lmdbVersion: string,
 *   probe: ReturnType<typeof verifySourceCli>
 * }} options - Installed identity, isolated recipient and source CLI expectations.
 * @returns {{embeddedManifest: Record<string, any>, embeddedMetadata: Record<string, any>}} - Observations from the relocated executable.
 */
export function verifyRelocatedCli({
  cleanArtifactPath,
  cleanRunDirectory,
  cleanEnvironment,
  packagedArtifactId,
  packagedRevisionId,
  lmdbVersion,
  probe: { cliProbeArgs, cliProbeInput, expectedCliProbe },
}) {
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
    assert.equal(desiredConvergence.desired.artifactId, packagedArtifactId);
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
    { name: 'lmdb', version: lmdbVersion },
  ]);
  assert.deepEqual(embeddedManifest.activities['persist-once'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'persistOnce',
    },
    externalPackages: [{ name: 'lmdb', version: lmdbVersion }],
  });
  assert.deepEqual(embeddedManifest.activities['workflow-step'], {
    entrypoint: {
      kind: 'node',
      path: 'src/activity.ts',
      export: 'workflowStep',
    },
    externalPackages: [{ name: 'lmdb', version: lmdbVersion }],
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
  return { embeddedManifest, embeddedMetadata };
}
