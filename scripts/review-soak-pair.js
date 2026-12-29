/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Offline review of retained acceptance receipts. */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import {
  LIVE_DEPLOYMENT_SOAK_LIMITS,
  summarizeLiveDeploymentSoak,
  validateLiveDeploymentSoakCheckpoint,
} from './live-deployment-soak.js';
import { readJson, readRetirement } from './verify-live-deployment.js';

const HOUR = 3_600_000;
const PROVIDERS = /** @type {const} */ (['aws', 'hetzner']);
const HELP = `Usage: node scripts/review-soak-pair.js --aws <run-directory> --hetzner <run-directory> [--hours <48|72>]

Checks two finished soak run directories offline and prints one JSON review.
The default is the 48-hour release soak; 72 hours is a separate experiment.
It never contacts a provider or starts a run. Exit status 0 means the recorded
checks passed. Resource growth still needs a person's review.
`;

/** @param {Record<string, any>} checkpoint */
function resourceGrowth(checkpoint) {
  const { metrics } = summarizeLiveDeploymentSoak(checkpoint);
  const samples = /** @type {Record<string, any>[]} */ (checkpoint.samples);
  const middle = samples[Math.floor((samples.length - 1) / 2)].resource;
  return Object.fromEntries(
    Object.entries(metrics).map(([key, value]) => [
      key,
      {
        ...value,
        // Growth that has levelled off shows up as a small second half.
        firstHalfChange: middle[key] - value.first,
        secondHalfChange: value.last - middle[key],
      },
    ]),
  );
}

/**
 * The exact core package tested. AWS runs also install a companion package.
 * @param {Record<string, any>} run
 */
function candidate(run) {
  const source = run.packageSource;
  if (
    !Array.isArray(source?.packages) ||
    typeof source.sourceCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(source.sourceCommit)
  )
    return null;
  const matches = source.packages.filter(
    (/** @type {Record<string, any>} */ entry) =>
      entry?.name === '@wharfie/wharfie',
  );
  const digest = matches[0]?.sha256;
  if (
    matches.length !== 1 ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return null;
  return { sourceCommit: source.sourceCommit, coreSha256: digest };
}

/** @param {string} directory @param {Record<string, any>} run */
function maintenanceReview(directory, run) {
  let value;
  try {
    value = readJson(directory, 'guest-maintenance.json');
  } catch (error) {
    return {
      status:
        /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
          ? 'missing'
          : 'invalid',
    };
  }
  if (
    value?.kind !== 'wharfie.live-deployment.guest-maintenance' ||
    value.runId !== run?.runId ||
    value.startedAt !== run?.soak?.startedAt
  )
    return { status: 'invalid' };
  if (value.status !== 'collected') return { status: 'unavailable' };
  return {
    status: 'collected',
    aptHistoryCoversWindow: value.files?.aptHistory?.coversWindow === true,
    dpkgLogCoversWindow: value.files?.dpkgLog?.coversWindow === true,
    rebootRequired: ['absent', 'read'].includes(
      value.files?.rebootRequired?.status,
    )
      ? value.files.rebootRequired.status
      : 'unknown',
  };
}

/** @param {string} provider @param {string} directory @param {number} hours */
function reviewRun(provider, directory, hours) {
  const checks = /** @type {Record<string, 'passed'|'failed'>} */ ({});
  /** @param {string} name @param {() => void} verify */
  const check = (name, verify) => {
    try {
      verify();
      checks[name] = 'passed';
    } catch {
      // Receipts are untrusted input; report the check, never their contents.
      checks[name] = 'failed';
    }
  };
  const documents = /** @type {Record<string, any>} */ ({});
  check('receipts', () => {
    for (const name of ['run', 'report', 'soak'])
      documents[name] = readJson(directory, `${name}.json`);
  });
  const { run, report, soak } = documents;
  const durationMs = hours * HOUR;
  check('scope', () => {
    assert.equal(run.format, 'wharfie.live-deployment.run.v1');
    assert.equal(run.provider, provider);
    assert.equal(run.applyAttempted, true);
    assert.equal(run.soak.durationMs, durationMs);
    assert.equal(run.soak.intervalMs, 900_000);
  });
  check('checkpoint', () => {
    validateLiveDeploymentSoakCheckpoint(soak, run);
    assert.equal(soak.complete, true);
    assert.equal(soak.startedAt, run.soak.startedAt);
    assert.equal(soak.intervalMs, run.soak.intervalMs);
  });
  check('duration', () => {
    assert.equal(soak.endAt - soak.startedAt, durationMs);
    assert.ok(soak.samples.at(-1).observedAt >= soak.endAt);
  });
  // Four workflows an hour: 192 in 48 hours, 288 in 72, plus one final sample.
  check('workflowCount', () => {
    assert.equal(soak.completed.length, hours * 4);
    assert.equal(soak.samples.length, hours * 4 + 1);
  });
  check('residentAndBoot', () => {
    const identities = new Set(
      soak.samples.map((/** @type {Record<string, any>} */ { resource }) =>
        JSON.stringify([resource.bootId, resource.pid, resource.startTicks]),
      ),
    );
    assert.equal(identities.size, 1);
  });
  check('resourceGuards', () => {
    const limits = LIVE_DEPLOYMENT_SOAK_LIMITS;
    assert.ok(soak.samples.length > 0);
    for (const { resource } of soak.samples) {
      assert.ok(resource.residentRssBytes <= limits.maximumResidentRssBytes);
      assert.ok(
        resource.diskAvailableBytes >= limits.minimumDiskAvailableBytes,
      );
      assert.ok(resource.stateBytes <= limits.maximumStateBytes);
      assert.ok(
        resource.userJournalBytesApprox <= limits.maximumUserJournalBytes,
      );
    }
  });
  check('report', () => {
    assert.equal(report.format, 'wharfie.live-deployment.run.v1');
    assert.equal(report.mode, 'soak');
    assert.equal(report.provider, provider);
    assert.equal(report.status, 'passed');
    assert.equal(report.failure, null);
  });
  // The retirement receipt binds the zero-count provider inventory to every
  // byte of run authority, so another run's cleanup cannot stand in for it.
  check('cleanup', () => {
    const retirement = readRetirement(directory, run);
    assert.ok(retirement !== null && run.applyAttempted);
    assert.equal(retirement.cleanup.status, 'absent');
    assert.deepEqual(report.cleanup, retirement.cleanup);
    assert.equal(report.workspaceRemoved, true);
  });
  const passed = Object.values(checks).every((value) => value === 'passed');
  const summary = passed ? summarizeLiveDeploymentSoak(soak) : null;
  return {
    runId: passed ? run.runId : null,
    candidate: passed ? candidate(run) : null,
    checks,
    passed,
    completedRuns: summary?.completedRuns ?? null,
    latencyMs: summary?.latencyMs ?? null,
    maximumObserverIdleGapMs: summary?.maximumObserverIdleGapMs ?? null,
    resourceGrowth: passed ? resourceGrowth(soak) : null,
    guestMaintenance: maintenanceReview(directory, run),
  };
}

/**
 * Compare one finished AWS and one finished Hetzner soak without side effects.
 * @param {{aws: string, hetzner: string, hours?: number}} options
 */
export function reviewSoakPair({ aws, hetzner, hours = 48 }) {
  assert.ok([48, 72].includes(hours), 'Review hours must be 48 or 72.');
  const directories = { aws, hetzner };
  const runs = /** @type {Record<string, ReturnType<typeof reviewRun>>} */ (
    Object.fromEntries(
      PROVIDERS.map((provider) => [
        provider,
        reviewRun(provider, directories[provider], hours),
      ]),
    )
  );
  // Without exact release files there is no shared candidate to compare.
  const sameCandidate =
    runs.aws.candidate !== null &&
    isDeepStrictEqual(runs.aws.candidate, runs.hetzner.candidate);
  return {
    schemaVersion: 1,
    kind: 'wharfie.live-deployment.soak-pair-review',
    purpose: hours === 48 ? 'release-soak' : 'separate-experiment',
    hours,
    status:
      sameCandidate && runs.aws.passed && runs.hetzner.passed
        ? 'checks-passed'
        : 'checks-failed',
    sameCandidate,
    humanReviewRequired: ['resource-growth', 'guest-maintenance'],
    runs,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { values } = parseArgs({
      options: {
        aws: { type: 'string' },
        hetzner: { type: 'string' },
        hours: { type: 'string', default: '48' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) process.stdout.write(HELP);
    else {
      assert.ok(values.aws && values.hetzner);
      const review = reviewSoakPair({
        aws: path.resolve(values.aws),
        hetzner: path.resolve(values.hetzner),
        hours: Number(values.hours),
      });
      process.stdout.write(`${JSON.stringify(review, null, 2)}\n`);
      if (review.status !== 'checks-passed') process.exitCode = 1;
    }
  } catch {
    process.stderr.write(HELP);
    process.exitCode = 2;
  }
}
