import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { reviewSoakPair } from '../../scripts/review-soak-pair.js';
import { createWorkflowRunId } from '../../src/core/lib/ledger/workflow-execution-contract.js';
import { createCanonicalJsonSha256Id } from '../../src/core/runtime/content-id.js';

const SCRIPT = fileURLToPath(
  new URL('../../scripts/review-soak-pair.js', import.meta.url),
);
const BOOT = '00000000-0000-4000-8000-000000000002';
const MIB = 1024 * 1024;
/** @type {string} */
let root;

/**
 * Build the receipts one finished run leaves behind.
 * @param {'aws'|'hetzner'} provider - Provider.
 * @param {number} hours - Soak length.
 * @returns {Record<string, any>} - Receipt documents by name.
 */
function receipts(provider, hours) {
  const startedAt = 1_800_000_000_000;
  const intervalMs = 900_000;
  const durationMs = hours * 3_600_000;
  const run = /** @type {Record<string, any>} */ ({
    format: 'wharfie.live-deployment.run.v1',
    appId: 'steady-file-demo',
    runId: `00000000-0000-4000-8000-00000000000${provider === 'aws' ? 1 : 3}`,
    provider,
    deploymentId: 'acceptance',
    deploymentInstanceId: `instance-${provider}`,
    guestRevisionId: 'guest-revision',
    applyAttempted: true,
    packageSource: {
      sourceCommit: 'c'.repeat(40),
      packages: [
        { name: '@wharfie/wharfie', sha256: 'a'.repeat(64) },
        ...(provider === 'aws'
          ? [{ name: '@wharfie/aws', sha256: 'b'.repeat(64) }]
          : []),
      ],
    },
    soak: { durationMs, intervalMs, startedAt },
  });
  const total = hours * 4;
  /** @param {number} index @returns {Record<string, any>} - Sample. */
  const resource = (index) => ({
    schemaVersion: 2,
    kind: 'wharfie.live-deployment.resources',
    bootId: BOOT,
    pid: 100,
    startTicks: '1000',
    residentRssBytes: 200 * MIB + index,
    residentRssAnonBytes: 150 * MIB,
    residentRssFileBytes: 50 * MIB + index,
    residentRssShmemBytes: 0,
    residentCpuTicks: 200 + index,
    clockTicksPerSecond: 100,
    homeBytes: 100_000_000,
    appBytes: 90_000_000,
    // Growth that stops after the first half.
    stateBytes: 8_000_000 + Math.min(index, total / 2) * 100,
    payloadBytes: 200_000,
    diskTotalBytes: 20_000_000_000,
    diskAvailableBytes: 10_000_000_000,
    userJournalBytesApprox: 8 * MIB,
  });
  const soak = {
    schemaVersion: 1,
    kind: 'wharfie.live-deployment.soak-checkpoint',
    binding: Object.fromEntries(
      ['runId', 'appId', 'deploymentInstanceId', 'guestRevisionId'].map(
        (key) => [key, run[key]],
      ),
    ),
    startedAt,
    endAt: startedAt + durationMs,
    intervalMs,
    timerDelayMs: 1000,
    completed: Array.from({ length: total }, (_, index) => ({
      sequence: index + 1,
      runId: createWorkflowRunId({
        appId: run.appId,
        idempotencyKey: `soak:${run.runId}:${index + 1}`,
      }),
      submittedAt: startedAt + index * intervalMs + 1000,
      completedAt: startedAt + index * intervalMs + 24_000,
      ledgerDigest: '1'.repeat(64),
      markerDigest: '2'.repeat(64),
    })),
    samples: Array.from({ length: total + 1 }, (_, index) => ({
      sequence: Math.min(index + 1, total),
      observationStartedAt: startedAt + index * intervalMs,
      observedAt: startedAt + index * intervalMs + 30_000,
      resource: resource(index),
    })),
    pending: null,
    complete: true,
  };
  const roles =
    provider === 'aws'
      ? ['instance', 'rootVolume', 'securityGroup']
      : ['firewall', 'primaryIp', 'server'];
  const cleanup = {
    schemaVersion: 1,
    kind: 'wharfie.live-deployment.cleanup',
    provider,
    deploymentInstanceId: run.deploymentInstanceId,
    status: 'absent',
    reason: null,
    resources: roles.map((role) => ({ role, status: 'absent' })),
    inventory: roles.map((role) => ({ role, status: 'absent', count: 0 })),
  };
  return {
    run,
    soak,
    report: {
      format: 'wharfie.live-deployment.run.v1',
      mode: 'soak',
      provider,
      status: 'passed',
      failure: null,
      cleanup,
      workspaceRemoved: true,
    },
    retirement: {
      format: 'wharfie.live-deployment.retirement.v1',
      binding: {
        runId: run.runId,
        deploymentId: run.deploymentId,
        deploymentInstanceId: run.deploymentInstanceId,
        provider,
        runStateId: createCanonicalJsonSha256Id({
          domain: 'wharfie:live-deployment-run:v1',
          prefix: 'wlrs1',
          value: run,
        }),
      },
      cleanup,
    },
    'guest-maintenance': {
      schemaVersion: 1,
      kind: 'wharfie.live-deployment.guest-maintenance',
      runId: run.runId,
      startedAt,
      status: 'collected',
      files: {
        aptHistory: { status: 'read', coversWindow: true },
        dpkgLog: { status: 'read', coversWindow: false },
        rebootRequired: { status: 'absent' },
      },
    },
  };
}

/**
 * Write a pair, optionally changing the Hetzner receipts, and review it.
 * @param {number} hours - Soak length.
 * @param {(documents: Record<string, any>) => void} [change] - Receipt change.
 * @returns {ReturnType<typeof reviewSoakPair>} - Review.
 */
function review(hours, change = () => {}) {
  for (const provider of /** @type {const} */ (['aws', 'hetzner'])) {
    const documents = receipts(provider, hours);
    if (provider === 'hetzner') change(documents);
    const directory = path.join(root, provider);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory);
    for (const [name, value] of Object.entries(documents))
      writeFileSync(
        path.join(directory, `${name}.json`),
        JSON.stringify(value),
      );
  }
  return reviewSoakPair({
    aws: path.join(root, 'aws'),
    hetzner: path.join(root, 'hetzner'),
    hours,
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'soak-pair-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('two-provider soak review', () => {
  test.each([
    [48, 192, 'release-soak'],
    [72, 288, 'separate-experiment'],
  ])(
    'accepts a complete %i-hour pair and compares growth',
    (hours, count, purpose) => {
      const result = review(hours);
      expect(result).toMatchObject({
        status: 'checks-passed',
        purpose,
        sameCandidate: true,
        humanReviewRequired: ['resource-growth', 'guest-maintenance'],
      });
      for (const run of Object.values(result.runs)) {
        expect(run.completedRuns).toBe(count);
        expect(new Set(Object.values(run.checks))).toEqual(new Set(['passed']));
        expect(run.resourceGrowth?.stateBytes).toMatchObject({
          change: (count / 2) * 100,
          firstHalfChange: (count / 2) * 100,
          secondHalfChange: 0,
        });
        expect(run.guestMaintenance).toEqual({
          status: 'collected',
          aptHistoryCoversWindow: true,
          dpkgLogCoversWindow: false,
          rebootRequired: 'absent',
        });
      }
    },
  );

  test('does not accept a 48-hour pair as the 72-hour experiment', () => {
    review(48);
    const result = reviewSoakPair({
      aws: path.join(root, 'aws'),
      hetzner: path.join(root, 'hetzner'),
      hours: 72,
    });
    expect(result.status).toBe('checks-failed');
    expect(result.runs.aws.checks).toMatchObject({
      scope: 'failed',
      duration: 'failed',
      workflowCount: 'failed',
    });
  });

  test.each([
    [
      'residentAndBoot',
      (/** @type {any} */ d) => (d.soak.samples.at(-1).resource.pid = 7),
    ],
    [
      'resourceGuards',
      (/** @type {any} */ d) =>
        (d.soak.samples[5].resource.residentRssBytes = 512 * MIB + 1),
    ],
    ['workflowCount', (/** @type {any} */ d) => d.soak.completed.pop()],
    [
      'duration',
      (/** @type {any} */ d) =>
        (d.soak.samples.at(-1).observedAt = d.soak.endAt - 1),
    ],
    ['checkpoint', (/** @type {any} */ d) => (d.soak.complete = false)],
    ['report', (/** @type {any} */ d) => (d.report.status = 'failed')],
    ['cleanup', (/** @type {any} */ d) => delete d.retirement],
    ['cleanup', (/** @type {any} */ d) => (d.run.placement = 'elsewhere')],
    [
      'cleanup',
      (/** @type {any} */ d) =>
        (d.retirement.cleanup.inventory[0] = {
          role: 'firewall',
          status: 'present',
          count: 1,
        }),
    ],
    ['scope', (/** @type {any} */ d) => (d.run.provider = 'aws')],
    ['receipts', (/** @type {any} */ d) => delete d.soak],
  ])('fails %s on contradicting evidence (%#)', (name, change) => {
    const result = review(48, change);
    expect(result.status).toBe('checks-failed');
    expect(result.runs.hetzner.checks[name]).toBe('failed');
    expect(result.runs.hetzner.resourceGrowth).toBeNull();
    expect(result.runs.aws.passed).toBe(true);
  });

  test.each([
    (/** @type {any} */ d) =>
      (d.run.packageSource.packages[0].sha256 = 'd'.repeat(64)),
    (/** @type {any} */ d) => delete d.run.packageSource,
    (/** @type {any} */ d) =>
      d.run.packageSource.packages.push(d.run.packageSource.packages[0]),
    (/** @type {any} */ d) => delete d.run.packageSource.sourceCommit,
  ])('refuses runs without one shared candidate (%#)', (change) => {
    const result = review(48, (documents) => {
      change(documents);
      documents.retirement.binding.runStateId = createCanonicalJsonSha256Id({
        domain: 'wharfie:live-deployment-run:v1',
        prefix: 'wlrs1',
        value: documents.run,
      });
    });
    expect(result.runs.hetzner.passed).toBe(true);
    expect(result).toMatchObject({
      sameCandidate: false,
      status: 'checks-failed',
    });
  });

  test('reports missing or foreign maintenance evidence without failing the proof', () => {
    const missing = review(48, (d) => delete d['guest-maintenance']);
    expect(missing.status).toBe('checks-passed');
    expect(missing.runs.hetzner.guestMaintenance).toEqual({
      status: 'missing',
    });
    const foreign = review(48, (d) => (d['guest-maintenance'].runId = 'x'));
    expect(foreign.runs.hetzner.guestMaintenance).toEqual({
      status: 'invalid',
    });
  });

  test('the command defaults to 48 hours and exits non-zero on failure', () => {
    review(48);
    const selected = [
      '--aws',
      path.join(root, 'aws'),
      '--hetzner',
      path.join(root, 'hetzner'),
    ];
    /** @param {string[]} args @returns {ReturnType<typeof spawnSync>} - Exit. */
    const command = (args) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    const passed = command(selected);
    expect(passed.status).toBe(0);
    expect(JSON.parse(String(passed.stdout)).hours).toBe(48);
    expect(command([...selected, '--hours', '72']).status).toBe(1);
    expect(command([...selected, '--hours', '24']).status).toBe(2);
    expect(command(['--aws', root]).status).toBe(2);
  });
});
