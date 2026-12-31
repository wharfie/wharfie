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
import {
  getCommandFailure,
  retainFailureDiagnostic,
} from './validation-failure.js';
import {
  observerControlReads,
  assertApplicationStateResidual,
} from './packaging/sea/installed-store.js';
import { createSourceFixture } from './packaging/sea/source-fixture.js';
import { verifySourceCli, verifyRelocatedCli } from './packaging/sea/cli.js';
import { verifyDurableExecution } from './packaging/sea/durable.js';
import { verifyRelocatedSeaCrashMatrix } from './packaging/sea/effects.js';
import { verifyRelocatedSeaMixedSettlementCrashMatrix } from './packaging/sea/settlement.js';
import { verifyRelocatedSeaEffectReconciliationCrashMatrix } from './packaging/sea/reconciliation.js';
import { verifyRelocatedSeaManagedEffectSuccessorCrashMatrix } from './packaging/sea/successors.js';
import { verifyRelocatedSeaWorkflowCrashMatrix } from './packaging/sea/workflow.js';
import { verifyRelocatedSeaTimerSignalWorkflow } from './packaging/sea/timer-signal.js';
import {
  createResidentFixture,
  verifyResidentRecovery,
} from './packaging/sea/resident.js';
import { packageAndVerifyRelocatedSeaScheduleRestart } from './packaging/sea/schedule.js';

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
  const { appDirectory, outputDirectory } = createSourceFixture(
    installDirectory,
    installedLmdbMetadata.version,
  );

  verificationPhase = 'source-cli';
  const probe = verifySourceCli(appDirectory);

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
  const { embeddedManifest, embeddedMetadata } = verifyRelocatedCli({
    cleanArtifactPath,
    cleanRunDirectory,
    cleanEnvironment,
    packagedArtifactId: packagedArtifact.artifactId,
    packagedRevisionId,
    lmdbVersion: installedLmdbMetadata.version,
    probe,
  });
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

  const appId = embeddedManifest.app.id;
  const resident = await createResidentFixture({
    cleanRunDirectory,
    cleanEnvironment,
    installedPackageRoot,
    appId,
    packagedRevisionId,
  });

  verificationPhase = 'durable-execution';
  await verifyDurableExecution({
    cleanArtifactPath,
    cleanRunDirectory,
    appId,
    packagedRevisionId,
    operatorEnvironment: resident.operatorEnvironment,
    ledgerFixture: resident.ledgerFixture,
  });

  verificationPhase = 'managed-effect-crash';
  await verifyRelocatedSeaCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-crash-matrix'),
  });
  verificationPhase = 'mixed-settlement-crash';
  await verifyRelocatedSeaMixedSettlementCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'mixed-settlement-crash-matrix'),
  });
  verificationPhase = 'effect-reconciliation-crash';
  await verifyRelocatedSeaEffectReconciliationCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'effect-reconciliation-crash-matrix'),
  });
  verificationPhase = 'effect-successor-crash';
  await verifyRelocatedSeaManagedEffectSuccessorCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'managed-effect-successor-crash-matrix'),
  });
  verificationPhase = 'workflow-crash';
  await verifyRelocatedSeaWorkflowCrashMatrix({
    artifactPath: cleanArtifactPath,
    appId,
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
    appId,
    cleanEnvironment,
    installedPackageRoot,
    revisionId: packagedRevisionId,
    root: path.join(cleanRunDirectory, 'timer-signal-workflow'),
  });

  // Destination setup needs a fresh authority of its own. Prepare historical
  // effect batches before the resident holds its long-lived token; their
  // distinct revision keeps its worker from consuming these operator targets.
  verificationPhase = 'resident-recovery';
  await verifyResidentRecovery({
    cleanArtifactPath,
    cleanRunDirectory,
    appId,
    packagedRevisionId,
    appDirectory,
    wharfieBin,
    ...resident,
  });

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
