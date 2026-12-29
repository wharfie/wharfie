/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- This acceptance driver keeps its bounded orchestration helpers together. */

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { createCanonicalJsonSha256Id } from '../src/core/runtime/content-id.js';
import { createAwsProviderScope } from '../src/core/runtime/deployment-provider-scope.js';
import { assertSingleNodeDeploymentInstanceId } from '../src/core/runtime/single-node-deployment-identity.js';
import { acquireSingleNodeDeploymentOperationLock } from '../src/core/runtime/single-node-deployment-operation-lock.js';
import { createSingleNodeDeploymentJournalStore } from '../src/core/runtime/single-node-deployment-journal.js';
import { validateSingleNodeDeploymentPreview } from '../src/core/runtime/single-node-deployment-preview.js';
import { validateSingleNodeDeploymentStatus } from '../src/core/runtime/single-node-deployment-status.js';
import { auditLiveDeploymentCleanupInChild } from './live-deployment-audit-child.js';
import {
  compareLiveDeploymentAccountInventory,
  liveDeploymentAccountInventoryId,
  readLiveDeploymentAccountInventoryInChild,
} from './live-deployment-account-inventory.js';
import { checkedAwsSearchIds } from './live-deployment-provider-audit.js';
import {
  buildLiveDeploymentCandidates,
  LIVE_DEPLOYMENT_APP_ID,
  LIVE_DEPLOYMENT_INPUT_BYTES,
  LIVE_DEPLOYMENT_ACTIVATION_FAULT_CODES,
  runLiveDeploymentProcess,
} from './live-deployment-package.js';
import {
  assertLiveDeploymentFileOutput,
  verifyLiveDeploymentDurability,
} from './live-deployment-durability.js';
import {
  assertLiveDeploymentNextOutput,
  createLiveDeploymentUpdateAcceptance,
} from './live-deployment-updates.js';
import {
  LIVE_DEPLOYMENT_UPDATE_FAULT_CODES,
  LIVE_DEPLOYMENT_UPDATE_FAULT_STAGES,
} from './live-deployment-update-interruption.js';

import {
  LIVE_DEPLOYMENT_SOAK_FAULT_STAGES,
  LIVE_DEPLOYMENT_SOAK_FAULT_CODES,
  advanceLiveDeploymentSoak,
  createLiveDeploymentSoakCheckpoint,
  validateLiveDeploymentSoakCheckpoint,
} from './live-deployment-soak.js';

import {
  LIVE_DEPLOYMENT_HOST_FAULT_STAGES,
  LIVE_DEPLOYMENT_HOST_FAULT_CODES,
} from './live-deployment-host.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const FORMAT = 'wharfie.live-deployment.run.v1';
const RETIREMENT_FORMAT = 'wharfie.live-deployment.retirement.v1';
const APP_ID = LIVE_DEPLOYMENT_APP_ID;
const MAX_RECEIPT_BYTES = 256 * 1024;
const HELP = `Usage:
  npm run verify:deployment:live -- --provider hetzner --location fsn1 --allow-ssh-from <IPv4/32> [--output-dir <new-directory>]
  npm run verify:deployment:live -- --provider aws --region us-east-2 --allow-ssh-from <IPv4/32> [--output-dir <new-directory>]
  npm run verify:deployment:live -- --provider <aws|hetzner> ... --soak-hours <0.25|48|72> [--step]
  npm run verify:deployment:live -- --resume <run-directory> [--step]
  npm run verify:deployment:live -- --cleanup <run-directory>

Builds a fresh installed candidate and provisions one real host. The default run
verifies crashes, reboots and release updates. --soak-hours instead measures
periodic durable work and resource growth. Both modes destroy and independently
verify cleanup; --step retains a running soak for a later --resume.
--account-inventory also requires the account's hosts, disks or addresses and
firewalls to match a listing taken before apply. Not available for soaks.
Optional candidate input: --artifact-dir <private-assets> --expected-commit <SHA>.
Credentials: ambient AWS credential chain or HCLOUD_TOKEN. One provider per run.
Unconfirmed cleanup retains the executable and controller state for --cleanup.
`;

/**
 * Validate explicit placement and narrow SSH access before doing any work.
 * @param {string[]} args
 * @returns {Record<string, any>}
 */
export function parseLiveDeploymentArguments(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  const options = /** @type {Record<string, string>} */ ({});
  const allowed = new Set([
    '--provider',
    '--region',
    '--location',
    '--allow-ssh-from',
    '--output-dir',
    '--cleanup',
    '--resume',
    '--soak-hours',
    '--artifact-dir',
    '--expected-commit',
    '--step',
    '--account-inventory',
  ]);
  for (let i = 0; i < args.length; ) {
    const key = args[i];
    assert.ok(allowed.has(key), 'Unknown acceptance option.');
    assert.ok(!Object.hasOwn(options, key), 'Duplicate acceptance option.');
    if (['--step', '--account-inventory'].includes(key)) {
      options[key] = 'true';
      i++;
      continue;
    }
    assert.ok(
      typeof args[i + 1] === 'string' && !args[i + 1].startsWith('--'),
      'Option requires a value.',
    );
    assert.ok(!Object.hasOwn(options, key), 'Duplicate acceptance option.');
    options[key] = args[i + 1];
    i += 2;
  }
  if (Object.hasOwn(options, '--cleanup')) {
    assert.equal(
      Object.keys(options).length,
      1,
      'Cleanup does not accept deployment selectors.',
    );
    return { cleanup: path.resolve(options['--cleanup']) };
  }
  if (Object.hasOwn(options, '--resume')) {
    assert.ok(
      Object.keys(options).every((key) => ['--resume', '--step'].includes(key)),
      'Resume uses retained deployment selectors.',
    );
    return {
      resume: path.resolve(options['--resume']),
      ...(options['--step'] ? { step: true } : {}),
    };
  }
  assert.equal(
    options['--artifact-dir'] === undefined,
    options['--expected-commit'] === undefined,
    'Release assets require an exact source commit.',
  );
  if (options['--expected-commit'])
    assert.match(options['--expected-commit'], /^[0-9a-f]{40}$/);
  const soakHours =
    options['--soak-hours'] === undefined
      ? undefined
      : Number(options['--soak-hours']);
  if (soakHours !== undefined)
    assert.ok(
      ['0.25', '48', '72'].includes(options['--soak-hours']),
      'Soak duration must be 0.25, 48 or 72 hours.',
    );
  assert.ok(
    !options['--step'] || soakHours !== undefined,
    '--step requires a soak or resume.',
  );
  assert.ok(
    !options['--account-inventory'] || soakHours === undefined,
    '--account-inventory requires an acceptance run.',
  );
  const provider = options['--provider'];
  assert.ok(
    ['aws', 'hetzner'].includes(provider),
    'Select --provider aws or hetzner.',
  );
  const placement = options[provider === 'aws' ? '--region' : '--location'];
  assert.ok(
    typeof placement === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(placement),
    'Explicit provider placement is required.',
  );
  assert.ok(
    !Object.hasOwn(options, provider === 'aws' ? '--location' : '--region'),
    'Placement must match the provider.',
  );
  const allowedIpv4 = options['--allow-ssh-from'];
  assert.ok(
    typeof allowedIpv4 === 'string' && allowedIpv4.endsWith('/32'),
    'SSH access requires one IPv4 /32.',
  );
  const address = allowedIpv4.slice(0, -3);
  assert.ok(
    isIPv4(address) && address === address.split('.').map(Number).join('.'),
    'SSH access requires a canonical IPv4 /32.',
  );
  return {
    provider,
    placement,
    allowedIpv4,
    ...(soakHours !== undefined ? { soakHours } : {}),
    ...(options['--artifact-dir']
      ? {
          artifactDir: path.resolve(options['--artifact-dir']),
          expectedCommit: options['--expected-commit'],
        }
      : {}),
    ...(options['--step'] ? { step: true } : {}),
    ...(options['--account-inventory'] ? { accountInventory: true } : {}),
    ...(options['--output-dir']
      ? { outputDir: path.resolve(options['--output-dir']) }
      : {}),
  };
}

/**
 * Keep report destinations and retained authority private and unambiguous.
 * @param {string} directory
 */
function assertPrivateDirectory(directory) {
  const stat = lstatSync(directory);
  assert.ok(
    stat.isDirectory() && !stat.isSymbolicLink(),
    'Expected a real private directory.',
  );
  assert.equal(
    stat.mode & 0o077,
    0,
    'Acceptance directories must be owner-only.',
  );
}

/**
 * Write only finite JSON evidence; temporary publication is replaced atomically.
 * @param {string} directory
 * @param {string} name
 * @param {unknown} value
 * @param {Record<string, any>} [io]
 */
export function publishLiveDeploymentReceipt(directory, name, value, io = {}) {
  const files = {
    openSync,
    writeFileSync,
    fsyncSync,
    closeSync,
    renameSync,
    ...io,
  };
  const bytes = `${JSON.stringify(value, null, io.compact ? undefined : 2)}\n`;
  assert.ok(
    Buffer.byteLength(bytes) <= MAX_RECEIPT_BYTES,
    'Acceptance receipt exceeds its bound.',
  );
  const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`);
  const file = files.openSync(temporary, 'wx', 0o600);
  try {
    files.writeFileSync(file, bytes);
    files.fsyncSync(file);
  } finally {
    files.closeSync(file);
  }
  files.renameSync(temporary, path.join(directory, name));
  const parent = files.openSync(directory, 'r');
  try {
    files.fsyncSync(parent);
  } finally {
    files.closeSync(parent);
  }
}

const writeJson = publishLiveDeploymentReceipt;

/**
 * Persist one file or directory before authorizing later cloud effects.
 * @param {string} selected
 */
function flushPath(selected) {
  const descriptor = openSync(selected, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Persist each newly created parent through its nearest existing ancestor.
 * @param {string} directory
 */
function ensureParentDirectories(directory) {
  const firstCreated = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (firstCreated === undefined) return;
  const through = path.dirname(firstCreated);
  for (let selected = directory; ; selected = path.dirname(selected)) {
    flushPath(selected);
    if (selected === through) break;
  }
}

/**
 * Read finite local evidence without following a file symlink.
 * @param {string} directory
 * @param {string} name
 * @returns {any}
 */
export function readJson(directory, name) {
  const selected = path.join(directory, name);
  const stat = lstatSync(selected);
  assert.ok(
    stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_RECEIPT_BYTES,
    'Invalid acceptance receipt.',
  );
  return JSON.parse(readFileSync(selected, 'utf8'));
}

/**
 * Bind terminal cleanup evidence to the complete persisted run authority.
 * @param {Record<string, any>} state
 */
function retirementBinding(state) {
  return {
    runId: state.runId,
    deploymentId: state.deploymentId,
    deploymentInstanceId: state.deploymentInstanceId,
    provider: state.provider,
    runStateId: createCanonicalJsonSha256Id({
      domain: 'wharfie:live-deployment-run:v1',
      prefix: 'wlrs1',
      value: state,
    }),
  };
}

/**
 * Only confirmed absence or a run with no attempted apply authorizes removal.
 * @param {Record<string, any>} cleanup
 * @param {Record<string, any>} state
 */
function assertTerminalCleanup(cleanup, state) {
  if (!state.applyAttempted) {
    assert.deepEqual(cleanup, { status: 'not-created' });
    return;
  }
  assert.equal(cleanup.schemaVersion, 1);
  assert.equal(cleanup.kind, 'wharfie.live-deployment.cleanup');
  assert.equal(cleanup.provider, state.provider);
  assert.equal(cleanup.deploymentInstanceId, state.deploymentInstanceId);
  assert.equal(cleanup.status, 'absent');
  assert.equal(cleanup.reason, null);
  assert.equal(cleanup.failure, undefined);
  const roles =
    state.provider === 'aws'
      ? ['instance', 'rootVolume', 'securityGroup']
      : ['firewall', 'primaryIp', 'server'];
  assert.ok(
    Array.isArray(cleanup.resources) &&
      cleanup.resources.length === 3 &&
      cleanup.resources.every((/** @type {Record<string, any>} */ resource) =>
        ['absent', 'unrecorded'].includes(resource.status),
      ),
  );
  assert.ok(
    Array.isArray(cleanup.inventory) &&
      cleanup.inventory.length === 3 &&
      cleanup.inventory.every(
        (/** @type {Record<string, any>} */ resource) =>
          resource.status === 'absent' && resource.count === 0,
      ),
  );
  if (state.account) {
    assert.equal(cleanup.account?.status, 'unchanged');
    assert.equal(cleanup.account.differenceCount, 0);
    assert.equal(cleanup.account.baselineId, state.account.baselineId);
    assert.ok(Number.isSafeInteger(cleanup.account.beforeCount));
    assert.ok(cleanup.account.beforeCount >= 0);
    assert.equal(cleanup.account.afterCount, cleanup.account.beforeCount);
    for (const field of ['added', 'removed', 'changed'])
      assert.deepEqual(cleanup.account[field], []);
  }
  for (const collection of [cleanup.resources, cleanup.inventory]) {
    assert.deepEqual(
      collection
        .map((/** @type {Record<string, any>} */ resource) => resource.role)
        .sort(),
      roles,
    );
  }
}

/**
 * Recover removal authority without depending on partially deleted workspace files.
 * @param {string} runDir
 * @param {Record<string, any>} state
 * @returns {Record<string, any>|null}
 */
export function readRetirement(runDir, state) {
  if (
    lstatSync(path.join(runDir, 'retirement.json'), {
      throwIfNoEntry: false,
    }) === undefined
  )
    return null;
  const retirement = readJson(runDir, 'retirement.json');
  assert.equal(retirement.format, RETIREMENT_FORMAT);
  assert.deepEqual(retirement.binding, retirementBinding(state));
  assertTerminalCleanup(retirement.cleanup, state);
  return retirement;
}

/**
 * Never persist raw child output, exceptions, arguments, or environment.
 * @param {string} phase
 * @param {number} durationMs
 * @param {any} error
 */
export function liveDeploymentFailureDiagnostic(phase, durationMs, error) {
  const diagnostic = error?.diagnostic ?? {};
  return {
    phase,
    durationMs: Math.max(0, Math.round(durationMs)),
    command: ['node', 'npm', 'npm.cmd', 'ssh'].includes(diagnostic.command)
      ? diagnostic.command
      : diagnostic.command
        ? 'packaged-app'
        : null,
    status: Number.isInteger(diagnostic.status) ? diagnostic.status : null,
    signal:
      typeof diagnostic.signal === 'string' &&
      /^SIG[A-Z0-9]{1,12}$/.test(diagnostic.signal)
        ? diagnostic.signal
        : null,
    timedOut: diagnostic.timedOut === true,
    aborted: diagnostic.aborted === true || error?.name === 'AbortError',
    outputLimitExceeded: diagnostic.outputLimitExceeded === true,
    ...(LIVE_DEPLOYMENT_ACTIVATION_FAULT_CODES.includes(
      diagnostic.activationFaultCode,
    )
      ? { activationFaultCode: diagnostic.activationFaultCode }
      : {}),
    ...(LIVE_DEPLOYMENT_SOAK_FAULT_STAGES.includes(diagnostic.soakFaultStage)
      ? { soakFaultStage: diagnostic.soakFaultStage }
      : {}),
    ...(LIVE_DEPLOYMENT_SOAK_FAULT_CODES.includes(diagnostic.soakFaultCode)
      ? { soakFaultCode: diagnostic.soakFaultCode }
      : {}),
    ...Object.fromEntries(
      ['soakObservedMs', 'soakLimitMs', 'soakObservedBytes', 'soakLimitBytes']
        .filter(
          (field) =>
            Number.isSafeInteger(diagnostic[field]) && diagnostic[field] >= 0,
        )
        .map((field) => [field, diagnostic[field]]),
    ),
    ...(LIVE_DEPLOYMENT_HOST_FAULT_STAGES.includes(diagnostic.hostFaultStage)
      ? { hostFaultStage: diagnostic.hostFaultStage }
      : {}),
    ...(LIVE_DEPLOYMENT_HOST_FAULT_CODES.includes(diagnostic.hostFaultCode)
      ? { hostFaultCode: diagnostic.hostFaultCode }
      : {}),
    ...(LIVE_DEPLOYMENT_UPDATE_FAULT_STAGES.includes(diagnostic.faultStage)
      ? { faultStage: diagnostic.faultStage }
      : {}),
    ...(LIVE_DEPLOYMENT_UPDATE_FAULT_CODES.includes(diagnostic.faultCode)
      ? { faultCode: diagnostic.faultCode }
      : {}),
  };
}

/**
 * Package outside the checkout, retaining only the verified executable.
 * @param {Parameters<typeof buildLiveDeploymentCandidates>[0]} options
 */
async function buildCandidate({
  workspace,
  provider,
  signal,
  onPhase,
  timerDelayMs,
  artifactDir,
  expectedCommit,
}) {
  const temporary = mkdtempSync(
    path.join(realpathSync(os.tmpdir()), 'wharfie-live-build-'),
  );
  chmodSync(temporary, 0o700);
  try {
    const candidates = await buildLiveDeploymentCandidates({
      workspace: temporary,
      timerDelayMs,
      artifactDir,
      expectedCommit,
      provider,
      signal,
      onPhase,
    });
    const copied = /** @type {Record<string, any>} */ ({});
    for (const [name, filename] of [
      ['primary', 'app'],
      ['next', 'app-next'],
    ]) {
      const candidate = candidates[/** @type {'primary'|'next'} */ (name)];
      const executable = path.join(workspace, filename);
      copyFileSync(candidate.executable, executable);
      chmodSync(executable, 0o700);
      flushPath(executable);
      copied[name] = { ...candidate, executable };
    }
    flushPath(workspace);
    return { ...copied.primary, next: copied.next };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * Authenticate the retained executable before running it again for cleanup.
 * @param {string} executable
 * @param {Record<string, any>} record
 */
async function verifyExecutable(executable, record) {
  const stat = lstatSync(executable);
  assert.ok(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      record &&
      stat.size === record.size,
    'Retained executable does not match its receipt.',
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  assert.equal(
    hash.digest('base64url'),
    record.byteDigest.value,
    'Retained executable digest mismatch.',
  );
}

/**
 * Read only the exact production journal selected before apply.
 * @param {Record<string, any>} state
 * @param {string} dataRoot
 */
async function readJournal(state, dataRoot) {
  assertSingleNodeDeploymentInstanceId(state.deploymentInstanceId);
  const store = createSingleNodeDeploymentJournalStore({
    appId: state.appId,
    deploymentInstanceId: state.deploymentInstanceId,
    dataRoot,
  });
  const journal = await store.read();
  if (journal !== null) assertLiveDeploymentJournalScope(journal, state);
  return journal;
}

/**
 * Keep original provider authority fixed while admitting only the two packaged
 * releases across pending updates, restoration, and cleanup.
 * @param {Record<string, any>} journal
 * @param {Record<string, any>} state
 */
export function assertLiveDeploymentJournalScope(journal, state) {
  const desired = journal.providerIntent.intent.plan.desired;
  assert.equal(journal.deploymentInstanceId, state.deploymentInstanceId);
  assert.equal(desired.deploymentInstanceId, state.deploymentInstanceId);
  assert.equal(desired.intent.appId, state.appId);
  assert.equal(desired.intent.deployment.id, state.deploymentId);
  assert.equal(desired.intent.provider.kind, state.provider);
  assert.equal(
    desired.intent.provider[state.provider === 'aws' ? 'region' : 'location'],
    state.placement,
  );
  assert.deepEqual([...desired.intent.access.allowedIpv4], [state.allowedIpv4]);
  assert.equal(desired.desiredRevisionId, state.desiredRevisionId);
  const allowed = [state, ...(state.nextRelease ? [state.nextRelease] : [])];
  for (const release of [
    journal.release.current,
    journal.release.rollback,
    journal.release.transition?.target,
  ]) {
    if (!release) continue;
    assert.ok(
      allowed.some(
        (candidate) =>
          release.desired.desiredRevisionId === candidate.desiredRevisionId &&
          release.desired.artifact.artifactId === candidate.guestArtifactId &&
          release.desired.artifact.revisionId === candidate.guestRevisionId,
      ),
      'Journal contains a release outside the accepted package pair.',
    );
  }
}

/**
 * Restrict lifecycle credentials to the chosen provider and the controller.
 * @param {string} provider
 * @param {NodeJS.ProcessEnv} [environment]
 * @returns {NodeJS.ProcessEnv}
 */
export function liveDeploymentControllerEnvironment(
  provider,
  environment = process.env,
) {
  const result = /** @type {NodeJS.ProcessEnv} */ ({});
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value !== 'string') continue;
    if (
      [
        'PATH',
        'HOME',
        'USER',
        'LOGNAME',
        'TMPDIR',
        'LANG',
        'LC_ALL',
        'SSH_AUTH_SOCK',
      ].includes(name) ||
      (provider === 'aws' && name.startsWith('AWS_')) ||
      (provider === 'hetzner' && name === 'HCLOUD_TOKEN')
    )
      result[name] = value;
  }
  return result;
}

/**
 * One fresh invocation verifies healthy identity against the packaged preview.
 * @param {unknown} value
 * @param {Record<string, any>} state
 */
function assertHealthyStatus(value, state) {
  const status = validateSingleNodeDeploymentStatus(value);
  assert.equal(status.status, 'healthy');
  assert.equal(status.provider, state.provider);
  assert.equal(
    status.deployment.deploymentInstanceId,
    state.deploymentInstanceId,
  );
  assert.equal(status.deployment.desiredRevisionId, state.desiredRevisionId);
  assert.equal(status.deployment.artifact.artifactId, state.guestArtifactId);
  assert.equal(status.guest.service.health, 'healthy');
  assert.equal(status.guest.service.desiredMatches, true);
  return status;
}

/**
 * Keep only the public apply identity and require every replay comparison.
 * @param {Record<string, any>} value
 * @param {Record<string, any>} state
 */
function applyReceipt(value, state) {
  assert.equal(value.schemaVersion, 1);
  assert.equal(value.kind, 'wharfie.deployment.apply');
  assert.equal(value.provider, state.provider);
  assert.equal(value.status, 'active');
  const result = /** @type {Record<string, any>} */ ({
    schemaVersion: 1,
    kind: value.kind,
    provider: state.provider,
    status: 'active',
  });
  for (const key of [
    'deploymentInstanceId',
    'deploymentId',
    'appId',
    'revisionId',
    'publicIpv4',
    'artifactId',
  ]) {
    assert.ok(
      typeof value[key] === 'string' &&
        /^[A-Za-z0-9_.:-]{1,128}$/.test(value[key]),
      'Apply receipt is missing a bounded identity.',
    );
    result[key] = value[key];
  }
  assert.equal(result.deploymentInstanceId, state.deploymentInstanceId);
  assert.equal(result.deploymentId, state.deploymentId);
  assert.equal(result.appId, APP_ID);
  assert.equal(result.revisionId, state.guestRevisionId);
  assert.equal(result.artifactId, state.guestArtifactId);
  return result;
}

/**
 * Wait for the next observation under wall-clock and monotonic bounds.
 * @param {number} nextAt
 * @param {Record<string, any>} [dependencies]
 */
export async function waitForLiveDeploymentSoakObservation(
  nextAt,
  dependencies = {},
) {
  const ports = /** @type {Record<string, any>} */ ({
    wallNow: Date.now,
    now: () => performance.now(),
    wait: delay,
    signal: undefined,
    ...dependencies,
  });
  assert.ok(Number.isSafeInteger(nextAt));
  let previous = ports.wallNow();
  const remaining = Math.max(0, nextAt - previous);
  assert.ok(remaining <= 900000, 'Soak wait exceeds one sampling interval.');
  const deadline = ports.now() + remaining + 30000;
  for (;;) {
    ports.signal?.throwIfAborted();
    const current = ports.wallNow();
    assert.ok(
      current >= previous,
      'Soak observer clock moved backwards during its wait.',
    );
    previous = current;
    if (current >= nextAt) return;
    const monotonicRemaining = deadline - ports.now();
    assert.ok(
      monotonicRemaining > 0,
      'Soak observation wait exceeded its monotonic deadline.',
    );
    await ports.wait(
      Math.min(30000, nextAt - current, monotonicRemaining),
      undefined,
      { signal: ports.signal },
    );
  }
}

/**
 * Build, exercise, and clean up exactly one new provider deployment.
 * @param {Record<string, any>} options
 * @param {Record<string, any>} [dependencies]
 */
export async function runLiveDeploymentAcceptance(options, dependencies = {}) {
  assert.ok(!(options.cleanup && options.resume), 'Choose resume or cleanup.');
  if (!options.cleanup && !options.resume) {
    parseLiveDeploymentArguments([
      '--provider',
      options.provider,
      options.provider === 'aws' ? '--region' : '--location',
      options.placement,
      '--allow-ssh-from',
      options.allowedIpv4,
      ...(options.soakHours === undefined
        ? []
        : ['--soak-hours', String(options.soakHours)]),
      ...(options.step ? ['--step'] : []),
      ...(options.accountInventory ? ['--account-inventory'] : []),
      ...(options.artifactDir ? ['--artifact-dir', options.artifactDir] : []),
      ...(options.expectedCommit
        ? ['--expected-commit', options.expectedCommit]
        : []),
    ]);
  }
  const requested = path.resolve(
    options.cleanup ??
      options.resume ??
      options.outputDir ??
      path.join(REPO, '.wharfie/live-deployment', randomUUID()),
  );
  if (!options.cleanup && !options.resume)
    ensureParentDirectories(path.dirname(requested));
  const selected =
    options.cleanup || options.resume
      ? realpathSync(requested)
      : path.join(
          realpathSync(path.dirname(requested)),
          path.basename(requested),
        );
  // A distinct kernel lock prevents --cleanup racing a still-running acceptance
  // controller. It supplies exclusion only, never provider or journal authority.
  const lockId = `wsnd1_${createHash('sha256').update(`wharfie:live-deployment-run-lock:v1:${selected}`).digest('base64url')}`;
  const acquire =
    dependencies.acquireRunLock ?? acquireSingleNodeDeploymentOperationLock;
  const release = await acquire(lockId);
  try {
    return await runAcceptance(
      {
        ...options,
        ...(options.cleanup
          ? { cleanup: selected }
          : options.resume
            ? { resume: selected }
            : { outputDir: selected }),
      },
      dependencies,
    );
  } finally {
    await release();
  }
}

/**
 * Run one exclusively held acceptance workspace.
 * @param {Record<string, any>} options
 * @param {Record<string, any>} dependencies
 */
async function runAcceptance(options, dependencies) {
  const ports = /** @type {Record<string, any>} */ ({
    build: buildCandidate,
    run: runLiveDeploymentProcess,
    readJournal,
    audit: auditLiveDeploymentCleanupInChild,
    accountInventory: readLiveDeploymentAccountInventoryInChild,
    verifyExecutable,
    validatePreview: validateSingleNodeDeploymentPreview,
    validateStatus: assertHealthyStatus,
    durability: verifyLiveDeploymentDurability,
    updates: createLiveDeploymentUpdateAcceptance,
    soak: advanceLiveDeploymentSoak,
    createSoak: createLiveDeploymentSoakCheckpoint,
    validateSoak: validateLiveDeploymentSoakCheckpoint,
    wallNow: Date.now,
    now: () => performance.now(),
    wait: delay,
    log: (/** @type {Record<string, any>} */ event) =>
      process.stdout.write(`${JSON.stringify(event)}\n`),
    ...dependencies,
  });
  const started = performance.now();
  let state = /** @type {Record<string, any>} */ ({});
  let retirement = /** @type {Record<string, any>|null} */ (null);
  let runDir = '';
  if (options.cleanup || options.resume) {
    runDir = realpathSync(options.cleanup ?? options.resume);
    assertPrivateDirectory(runDir);
    state = readJson(runDir, 'run.json');
    assert.equal(state.format, FORMAT);
    // Older hello-world runs may still retain real cleanup authority.
    assert.ok([APP_ID, 'hello-world'].includes(state.appId));
    const checked = parseLiveDeploymentArguments([
      '--provider',
      state.provider,
      state.provider === 'aws' ? '--region' : '--location',
      state.placement,
      '--allow-ssh-from',
      state.allowedIpv4,
    ]);
    assert.equal(checked.provider, state.provider);
    assert.match(
      state.runId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(state.deploymentId, `acceptance-${state.runId}`);
    assert.equal(typeof state.applyAttempted, 'boolean');
    if (state.applyAttempted || state.deploymentInstanceId !== null)
      assertSingleNodeDeploymentInstanceId(state.deploymentInstanceId);
    retirement = readRetirement(runDir, state);
    if (!state.applyAttempted && retirement === null) {
      // Preview selects a deployment before the attempt marker is synced.
      // A killed preview is safe to retire only if no retained evidence
      // contradicts the marker and no controller state could be lost.
      assert.ok(!options.resume);
      for (const name of [
        'workspace/controller',
        'apply.json',
        'status.json',
        'fresh-controller.json',
        'cleanup.json',
        'destroy.json',
        'account-after.json',
        'gate-request.json',
        'soak.json',
      ]) {
        assert.equal(
          lstatSync(path.join(runDir, name), { throwIfNoEntry: false }),
          undefined,
        );
      }
      for (const name of ['report.json', 'cleanup-report.json']) {
        if (lstatSync(path.join(runDir, name), { throwIfNoEntry: false })) {
          // A failed retirement write can leave a diagnostic before the
          // receipt exists. Recheck the persisted authority on this retry.
          const { failure, ...prior } = readJson(runDir, name).cleanup;
          assert.deepEqual(prior, { status: 'not-created' });
          if (failure !== undefined)
            assert.equal(failure.phase, 'prepare-removal');
        }
      }
    }
    if (options.resume) {
      assert.ok(
        state.soak && state.soak.startedAt !== null,
        'Only an initialized soak can resume; use --cleanup for interrupted setup.',
      );
      assert.equal(retirement, null, 'This run is already retired.');
      assert.ok(
        lstatSync(path.join(runDir, 'failure.json'), {
          throwIfNoEntry: false,
        }) === undefined,
        'A failed soak can only resume cleanup.',
      );
      assert.ok([900000, 172800000, 259200000].includes(state.soak.durationMs));
      assert.equal(
        state.soak.intervalMs,
        state.soak.durationMs === 900000 ? 240000 : 900000,
      );
      assert.ok(
        Number.isSafeInteger(state.soak.startedAt) && state.soak.startedAt > 0,
      );
    }
  } else {
    // Validate programmatic callers through the same CLI boundary.
    parseLiveDeploymentArguments([
      '--provider',
      options.provider,
      options.provider === 'aws' ? '--region' : '--location',
      options.placement,
      '--allow-ssh-from',
      options.allowedIpv4,
      ...(options.soakHours === undefined
        ? []
        : ['--soak-hours', String(options.soakHours)]),
      ...(options.step ? ['--step'] : []),
      ...(options.accountInventory ? ['--account-inventory'] : []),
      ...(options.artifactDir ? ['--artifact-dir', options.artifactDir] : []),
      ...(options.expectedCommit
        ? ['--expected-commit', options.expectedCommit]
        : []),
    ]);
    const runId = randomUUID();
    const requested =
      options.outputDir ?? path.join(REPO, '.wharfie/live-deployment', runId);
    mkdirSync(path.dirname(requested), { recursive: true, mode: 0o700 });
    mkdirSync(requested, { mode: 0o700 });
    runDir = realpathSync(requested);
    flushPath(path.dirname(runDir));
    assertPrivateDirectory(runDir);
    mkdirSync(path.join(runDir, 'workspace'), { mode: 0o700 });
    state = {
      format: FORMAT,
      appId: APP_ID,
      runId,
      provider: options.provider,
      placement: options.placement,
      allowedIpv4: options.allowedIpv4,
      deploymentId: `acceptance-${runId}`,
      deploymentInstanceId: null,
      desiredRevisionId: null,
      guestArtifactId: null,
      guestRevisionId: null,
      artifactRecord: null,
      applyAttempted: false,
      ...(options.accountInventory ? { account: { baselineId: null } } : {}),
      ...(options.soakHours === undefined
        ? {}
        : {
            soak: {
              durationMs: options.soakHours * 3600000,
              intervalMs: options.soakHours === 0.25 ? 240000 : 900000,
              startedAt: null,
            },
          }),
    };
    writeJson(runDir, 'run.json', state);
  }
  const workspace = path.join(runDir, 'workspace');
  if (
    retirement === null ||
    lstatSync(workspace, { throwIfNoEntry: false }) !== undefined
  )
    assertPrivateDirectory(workspace);
  const executable = path.join(workspace, 'app');
  const dataRoot = path.join(workspace, 'controller');
  const environment = liveDeploymentControllerEnvironment(state.provider);
  const phases = /** @type {Record<string, any>[]} */ ([]);
  let failure =
    /** @type {ReturnType<typeof liveDeploymentFailureDiagnostic>|null} */ (
      null
    );
  let cleanup = /** @type {Record<string, any>} */ (
    retirement?.cleanup ?? {
      status: state.applyAttempted ? 'unknown' : 'not-created',
    }
  );
  let workspaceRemoved = false;
  let pendingSoak = false;
  let currentPhase = 'preflight';
  let phaseStarted = started;
  /**
   * Run a finite phase and retain only its bounded diagnostic.
   * @param {string} name
   * @param {() => Promise<any>} action
   */
  async function phase(name, action) {
    currentPhase = name;
    const startedAt = performance.now();
    phaseStarted = startedAt;
    ports.log({ phase: name, state: 'started', runDir });
    try {
      const result = await action();
      if (phases.length >= 128) phases.shift();
      phases.push({
        phase: name,
        durationMs: Math.round(performance.now() - startedAt),
        status: 'passed',
      });
      return result;
    } catch (error) {
      if (phases.length >= 128) phases.shift();
      phases.push({
        ...liveDeploymentFailureDiagnostic(
          name,
          performance.now() - startedAt,
          error,
        ),
        result: 'failed',
      });
      throw error;
    }
  }
  /**
   * Each packaged call is a new controller process; cleanup ignores cancellation.
   * @param {string} name
   * @param {string[]} args
   * @param {number} timeoutMs
   * @param {boolean} [cleaning]
   */
  async function command(
    name,
    args,
    timeoutMs,
    cleaning = false,
    release = 'A',
  ) {
    assert.ok(['A', 'B'].includes(release));
    return ports.run({
      file: release === 'A' ? executable : path.join(workspace, 'app-next'),
      args,
      cwd: workspace,
      env: name.startsWith('local-cli')
        ? liveDeploymentControllerEnvironment('none')
        : environment,
      timeoutMs,
      phase: name,
      signal: cleaning ? undefined : options.signal,
    });
  }
  const placementArgs = [
    '--deployment',
    state.deploymentId,
    '--provider',
    state.provider,
    state.provider === 'aws' ? '--region' : '--location',
    state.placement,
    '--allow-ssh-from',
    state.allowedIpv4,
    '--data-root',
    dataRoot,
    '--json',
  ];
  const selectedArgs = () => [
    '--deployment-instance',
    state.deploymentInstanceId,
    '--data-root',
    dataRoot,
  ];
  try {
    if (!options.cleanup && !options.resume) {
      const candidate = await phase('package', () =>
        ports.build({
          workspace,
          ...(state.soak ? { timerDelayMs: 1000 } : {}),
          artifactDir: options.artifactDir,
          expectedCommit: options.expectedCommit,
          provider: state.provider,
          signal: options.signal,
          onPhase: (/** @type {Record<string, any>} */ event) =>
            ports.log({ phase: 'package', step: event.phase }),
        }),
      );
      assert.equal(candidate.appId, APP_ID);
      state.artifactRecord = candidate.artifactRecord;
      if (candidate.packageSource)
        state.packageSource = candidate.packageSource;
      assert.equal(candidate.next.appId, APP_ID);
      assert.notEqual(candidate.next.revisionId, candidate.revisionId);
      state.nextRelease = { artifactRecord: candidate.next.artifactRecord };
      writeJson(runDir, 'run.json', state);
      writeJson(runDir, 'package.json', {
        packageVersion: candidate.packageVersion,
        ...(candidate.packageSource
          ? { packageSource: candidate.packageSource }
          : {}),
        artifactRecord: candidate.artifactRecord,
        nextArtifactRecord: candidate.next.artifactRecord,
      });
      await phase('verify-executable', async () => {
        await ports.verifyExecutable(executable, state.artifactRecord);
        await ports.verifyExecutable(
          path.join(workspace, 'app-next'),
          state.nextRelease.artifactRecord,
        );
      });
      await phase('local-cli', async () => {
        const inputPath = path.join(workspace, 'local-input.txt');
        writeFileSync(inputPath, LIVE_DEPLOYMENT_INPUT_BYTES, {
          mode: 0o600,
          flag: 'wx',
        });
        const result = await command('local-cli', [inputPath], 60_000);
        assertLiveDeploymentFileOutput(JSON.parse(result.stdout), inputPath);
        const next = await command(
          'local-cli-next',
          [inputPath],
          60_000,
          false,
          'B',
        );
        assertLiveDeploymentNextOutput(JSON.parse(next.stdout), inputPath);
      });
      const preview = await phase('preview', async () => {
        const result = await command(
          'preview',
          ['wharfie', 'deployment', 'preview', ...placementArgs],
          180_000,
        );
        const value = ports.validatePreview(JSON.parse(result.stdout));
        assert.equal(value.provider, state.provider);
        assert.equal(value.status, 'actionable');
        assert.equal(value.deployment.appId, APP_ID);
        assert.equal(value.deployment.deploymentId, state.deploymentId);
        assert.equal(value.journal.state, 'absent');
        assert.equal(
          existsSync(dataRoot),
          false,
          'Read-only preview created controller state.',
        );
        writeJson(runDir, 'preview.json', value);
        return value;
      });
      state.deploymentInstanceId = preview.deployment.deploymentInstanceId;
      state.desiredRevisionId = preview.deployment.desiredRevisionId;
      state.guestArtifactId = preview.deployment.artifact.artifactId;
      state.guestRevisionId = preview.deployment.revisionId;
      writeJson(runDir, 'run.json', state);
      await phase('preview-next', async () => {
        const result = await command(
          'preview-next',
          ['wharfie', 'deployment', 'preview', ...placementArgs],
          180_000,
          false,
          'B',
        );
        const next = ports.validatePreview(JSON.parse(result.stdout));
        assert.equal(next.status, 'actionable');
        assert.equal(next.provider, state.provider);
        assert.equal(next.journal.state, 'absent');
        assert.equal(next.deployment.appId, APP_ID);
        assert.equal(next.deployment.deploymentId, state.deploymentId);
        assert.equal(
          next.deployment.deploymentInstanceId,
          state.deploymentInstanceId,
        );
        if (state.account && state.provider === 'aws') {
          const { scope } = preview.providerSpec;
          assert.deepEqual(next.providerSpec.scope, scope);
        }
        assert.notEqual(next.deployment.revisionId, state.guestRevisionId);
        assert.notEqual(
          next.deployment.artifact.artifactId,
          state.guestArtifactId,
        );
        Object.assign(state.nextRelease, {
          desiredRevisionId: next.deployment.desiredRevisionId,
          guestArtifactId: next.deployment.artifact.artifactId,
          guestRevisionId: next.deployment.revisionId,
        });
        writeJson(runDir, 'run.json', state);
        writeJson(runDir, 'preview-next.json', next);
      });
      if (state.account)
        await phase('account-before', async () => {
          const before = await ports.accountInventory({
            provider: state.provider,
            placement: state.placement,
            deploymentInstanceId: state.deploymentInstanceId,
            dataRoot: null,
            env: environment,
            signal: options.signal,
          });
          // Never record an apply attempt that cancellation already ruled out:
          // without a journal, cleanup could not retire the run.
          options.signal?.throwIfAborted();
          if (state.provider === 'aws') {
            const scope = createAwsProviderScope(preview.providerSpec.scope);
            assert.equal(before.providerScopeId, scope.providerScopeId);
          }
          writeJson(runDir, 'account-before.json', before);
          state.account.baselineId = liveDeploymentAccountInventoryId(before);
          writeJson(runDir, 'run.json', state);
        });
      await phase('prepare-apply', async () => {
        options.signal?.throwIfAborted();
        // Persist the selected identity and possible cloud mutation BEFORE spawning apply.
        if (state.soak) state.soak.provisionAttemptAt = ports.wallNow();
        state.applyAttempted = true;
        cleanup = { status: 'unknown' };
        writeJson(runDir, 'run.json', state);
      });
      const first = await phase('apply', async () => {
        const value = applyReceipt(
          JSON.parse(
            (
              await command(
                'apply',
                ['wharfie', 'deployment', 'apply', ...placementArgs],
                1_200_000,
              )
            ).stdout,
          ),
          state,
        );
        const journal = await ports.readJournal(state, dataRoot);
        assert.ok(journal !== null && journal.phase === 'active');
        state.incarnationId = journal.incarnationId;
        writeJson(runDir, 'run.json', state);
        if (state.account && state.provider === 'aws') {
          const { providerSpec } = journal.providerIntent.intent.plan;
          const scope = createAwsProviderScope(preview.providerSpec.scope);
          const { providerScopeId } = providerSpec.providerScope;
          assert.equal(providerScopeId, scope.providerScopeId);
        }
        writeJson(runDir, 'apply.json', value);
        return { receipt: value, journalId: journal.journalId, journal };
      });
      await phase('status', async () => {
        const status = ports.validateStatus(
          JSON.parse(
            (
              await command(
                'status',
                [
                  'wharfie',
                  'deployment',
                  'status',
                  ...selectedArgs(),
                  '--json',
                ],
                180_000,
              )
            ).stdout,
          ),
          state,
        );
        writeJson(runDir, 'status.json', status);
      });
      await phase('fresh-controller', async () => {
        const next = applyReceipt(
          JSON.parse(
            (
              await command(
                'fresh-controller',
                ['wharfie', 'deployment', 'apply', ...placementArgs],
                1_200_000,
              )
            ).stdout,
          ),
          state,
        );
        assert.deepEqual(next, first.receipt);
        const journal = await ports.readJournal(state, dataRoot);
        assert.ok(journal !== null && journal.phase === 'active');
        assert.equal(
          journal.journalId,
          first.journalId,
          'Fresh controller changed the committed deployment journal.',
        );
        writeJson(runDir, 'fresh-controller.json', next);
      });
      if (state.soak) {
        state.soak.startedAt = ports.wallNow();
        writeJson(runDir, 'run.json', state);
        writeJson(
          runDir,
          'soak.json',
          ports.createSoak({ state, ...state.soak, timerDelayMs: 1000 }),
          { compact: true },
        );
      } else {
        const updates = await ports.updates({
          state,
          journal: first.journal,
          dataRoot,
          runDir,
          workspace,
          env: environment,
          signal: options.signal,
          phase,
          command: (
            /** @type {string} */ release,
            /** @type {string} */ name,
            /** @type {string[]} */ args,
            /** @type {number} */ timeoutMs,
          ) => command(name, args, timeoutMs, false, release),
          readJournal: () => ports.readJournal(state, dataRoot),
          validateStatus: ports.validateStatus,
          verifyExecutable: ports.verifyExecutable,
          receipt: (/** @type {string} */ name, /** @type {unknown} */ value) =>
            writeJson(runDir, name, value),
        });
        const proof = await phase('durability', () =>
          ports.durability({
            state,
            journal: first.journal,
            dataRoot,
            runDir,
            env: environment,
            signal: options.signal,
            command,
            phase,
            onWaiting: updates.whileWaiting,
            /** @param {string} name @param {unknown} value */
            receipt: (
              /** @type {string} */ name,
              /** @type {unknown} */ value,
            ) => writeJson(runDir, name, value),
          }),
        );
        await phase('release-updates', () => updates.afterDurability(proof));
      }
    }
    if (state.soak && !options.cleanup) {
      await phase('soak-authority', async () => {
        await ports.verifyExecutable(executable, state.artifactRecord);
        const checkpoint = readJson(runDir, 'soak.json');
        ports.validateSoak(checkpoint, state);
        assert.equal(checkpoint.startedAt, state.soak.startedAt);
        assert.equal(checkpoint.intervalMs, state.soak.intervalMs);
        assert.equal(checkpoint.timerDelayMs, 1000);
        assert.equal(
          checkpoint.endAt,
          state.soak.startedAt + state.soak.durationMs,
        );
      });
      do {
        options.signal?.throwIfAborted();
        const result = await phase('soak-observation', async () =>
          ports.soak({
            state,
            journal: await ports.readJournal(state, dataRoot),
            dataRoot,
            env: environment,
            signal: options.signal,
            command,
            phase,
            checkpoint: readJson(runDir, 'soak.json'),
            saveCheckpoint: (/** @type {Record<string, any>} */ checkpoint) =>
              writeJson(runDir, 'soak.json', checkpoint, { compact: true }),
            receipt: (
              /** @type {string} */ name,
              /** @type {unknown} */ value,
            ) => writeJson(runDir, name, value),
          }),
        );
        options.signal?.throwIfAborted();
        writeJson(runDir, 'soak.json', result.checkpoint, { compact: true });
        if (result.complete) break;
        if (options.step) {
          pendingSoak = true;
          break;
        }
        await phase('soak-wait', () =>
          waitForLiveDeploymentSoakObservation(result.nextAt, {
            wallNow: ports.wallNow,
            now: ports.now,
            wait: ports.wait,
            signal: options.signal,
          }),
        );
      } while (true);
    }
  } catch (error) {
    failure = liveDeploymentFailureDiagnostic(
      currentPhase,
      performance.now() - phaseStarted,
      error,
    );
  }
  if (pendingSoak && failure === null) {
    try {
      options.signal?.throwIfAborted();
      const report = {
        format: FORMAT,
        mode: 'soak',
        provider: state.provider,
        status: 'running',
        durationMs: Math.round(performance.now() - started),
        failure: null,
        cleanup,
        workspaceRemoved: false,
        phases,
      };
      writeJson(runDir, 'report.json', report);
      ports.log({
        status: 'running',
        runDir,
        endAt: state.soak.startedAt + state.soak.durationMs,
      });
      return { runDir, ...report };
    } catch (error) {
      failure = liveDeploymentFailureDiagnostic(
        'soak-checkpoint-report',
        performance.now() - started,
        error,
      );
    }
  }
  if (failure !== null && state.soak) {
    try {
      writeJson(runDir, 'failure.json', failure);
    } catch {
      /* Cleanup still runs when diagnostic storage is unavailable. */
    }
  }
  // Always run journal-directed destruction, including a lost/failed apply response.
  try {
    if (state.applyAttempted && retirement === null) {
      await phase('cleanup', async () => {
        await ports.verifyExecutable(executable, state.artifactRecord);
        // A detached root may have appeared only in an earlier audit, after
        // the deployment journal became terminal. Carry those lookup IDs
        // through both in-process polling and a fresh --cleanup invocation.
        let awsSearchIds;
        if (
          state.provider === 'aws' &&
          lstatSync(path.join(runDir, 'cleanup.json'), {
            throwIfNoEntry: false,
          })
        ) {
          const prior = readJson(runDir, 'cleanup.json');
          assert.equal(prior.provider, state.provider);
          assert.equal(prior.deploymentInstanceId, state.deploymentInstanceId);
          if (prior.awsSearchIds !== undefined)
            awsSearchIds = checkedAwsSearchIds(prior.awsSearchIds);
        }
        let journal = await ports.readJournal(state, dataRoot);
        if (journal === null) {
          // Even an early refusal or an empty inventory cannot rule out a
          // delayed mutation. Only a later --cleanup may recover the journal.
          cleanup = {
            status: 'manual-inventory-required',
            reason: 'apply-journal-missing',
            provider: state.provider,
            deploymentInstanceId: state.deploymentInstanceId,
            ...(awsSearchIds ? { awsSearchIds } : {}),
          };
          writeJson(runDir, 'cleanup.json', cleanup);
          throw new Error('Apply journal missing; manual inventory required.');
        }
        // A lost apply reply can make cleanup the first scoped journal read.
        // Pin this disposable lifetime before authorizing its root-disk purge.
        if (state.incarnationId === undefined) {
          state.incarnationId = journal.incarnationId;
          writeJson(runDir, 'run.json', state);
        }
        assert.equal(journal.incarnationId, state.incarnationId);
        if (journal.phase !== 'destroyed') {
          const result = JSON.parse(
            (
              await command(
                'destroy',
                [
                  'wharfie',
                  'deployment',
                  'destroy',
                  ...selectedArgs(),
                  '--confirm-data-loss',
                  state.incarnationId,
                  '--json',
                ],
                600_000,
                true,
              )
            ).stdout,
          );
          assert.equal(result.status, 'destroyed');
          assert.equal(result.deploymentInstanceId, state.deploymentInstanceId);
          writeJson(runDir, 'destroy.json', {
            provider: state.provider,
            status: 'destroyed',
            deploymentInstanceId: state.deploymentInstanceId,
          });
          journal = await ports.readJournal(state, dataRoot);
          assert.ok(journal !== null && journal.phase === 'destroyed');
          assert.equal(journal.incarnationId, state.incarnationId);
          assert.equal(journal.rootDiskPolicy, 'purge');
        }
        const deadline = performance.now() + 120_000;
        do {
          cleanup = await ports.audit({
            journal,
            dataRoot,
            env: environment,
            ...(awsSearchIds ? { awsSearchIds } : {}),
          });
          if (awsSearchIds || cleanup.awsSearchIds !== undefined) {
            assert.equal(state.provider, 'aws');
            const next = checkedAwsSearchIds(cleanup.awsSearchIds);
            for (const id of awsSearchIds ?? []) assert.ok(next.includes(id));
            awsSearchIds = next;
          }
          writeJson(runDir, 'cleanup.json', cleanup);
          if (cleanup.status === 'absent') return;
          assert.equal(
            cleanup.status,
            'present',
            'Provider cleanup could not be independently observed.',
          );
          if (performance.now() >= deadline) break;
          await ports.wait(2_000);
        } while (performance.now() < deadline);
        throw new Error('Provider resources remain after destruction.');
      });
    }
    if (state.applyAttempted && state.account && retirement === null) {
      await phase('account-after', async () => {
        const journal = await ports.readJournal(state, dataRoot);
        assert.equal(journal?.phase, 'destroyed');
        assert.equal(journal.incarnationId, state.incarnationId);
        assert.equal(journal.rootDiskPolicy, 'purge');
        const before = readJson(runDir, 'account-before.json');
        assert.equal(
          liveDeploymentAccountInventoryId(before),
          state.account.baselineId,
          'Account baseline changed after apply was authorized.',
        );
        // A fresh credential chain can resolve differently for each child.
        // Matching endpoints alone do not identify the account that ran apply.
        if (state.provider === 'aws') {
          const { providerSpec } = journal.providerIntent.intent.plan;
          const { providerScopeId } = providerSpec.providerScope;
          assert.equal(before.providerScopeId, providerScopeId);
        }
        const deadline = ports.now() + 120_000;
        for (;;) {
          const account = compareLiveDeploymentAccountInventory(
            before,
            await ports.accountInventory({
              provider: state.provider,
              placement: state.placement,
              deploymentInstanceId: state.deploymentInstanceId,
              dataRoot,
              env: environment,
            }),
          );
          cleanup = { ...cleanup, account };
          writeJson(runDir, 'account-after.json', account);
          if (account.status === 'unchanged') return;
          assert.ok(
            ports.now() < deadline,
            'Account inventory differs from its pre-apply baseline.',
          );
          await ports.wait(2_000);
        }
      });
    }
    if (retirement === null) {
      await phase('prepare-removal', async () => {
        // A lost opt-in marker must not downgrade an inventoried run to an
        // ownership-only pass. Still allow journal-directed cleanup above.
        if (!state.account) {
          assert.equal(state.account, undefined);
          const files = ['account-before.json', 'account-after.json'];
          for (const name of files) {
            const file = path.join(runDir, name);
            const entry = lstatSync(file, { throwIfNoEntry: false });
            assert.equal(entry, undefined);
          }
        }
        assertTerminalCleanup(cleanup, state);
        const binding = retirementBinding(readJson(runDir, 'run.json'));
        assert.deepEqual(
          binding,
          retirementBinding(state),
          'Persisted run authority changed before workspace retirement.',
        );
        retirement = {
          format: RETIREMENT_FORMAT,
          binding,
          cleanup,
        };
        writeJson(runDir, 'retirement.json', retirement);
      });
    }
    await phase('remove-workspace', async () => {
      if (lstatSync(workspace, { throwIfNoEntry: false }) !== undefined) {
        assertPrivateDirectory(workspace);
        rmSync(workspace, { recursive: true, force: true });
      }
      workspaceRemoved = true;
    });
  } catch (error) {
    cleanup = {
      ...cleanup,
      failure: liveDeploymentFailureDiagnostic(
        currentPhase,
        performance.now() - phaseStarted,
        error,
      ),
    };
  }
  const report = {
    format: FORMAT,
    mode: options.cleanup ? 'cleanup' : state.soak ? 'soak' : 'acceptance',
    provider: state.provider,
    status: failure === null && workspaceRemoved ? 'passed' : 'failed',
    durationMs: Math.round(performance.now() - started),
    failure,
    cleanup,
    workspaceRemoved,
    phases,
  };
  writeJson(
    runDir,
    options.cleanup ? 'cleanup-report.json' : 'report.json',
    report,
  );
  ports.log({
    status: report.status,
    runDir,
    workspaceRemoved,
    cleanup: cleanup.status,
  });
  return { runDir, ...report };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const options = parseLiveDeploymentArguments(process.argv.slice(2));
    if (options.help) process.stdout.write(HELP);
    else {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      try {
        const result = await runLiveDeploymentAcceptance({
          ...options,
          signal: controller.signal,
        });
        if (!['passed', 'running'].includes(result.status))
          process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    }
  } catch {
    process.stderr.write(
      `Live deployment acceptance could not start or retain its report.\n${HELP}`,
    );
    process.exitCode = 1;
  }
}
