/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Offline review of retained acceptance receipts. */

import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { createWorkflowRunId } from '../src/core/lib/ledger/workflow-execution-contract.js';
import { assertApplicationRevisionId } from '../src/core/runtime/application-revision.js';
import { assertSingleNodeDeploymentInstanceId } from '../src/core/runtime/single-node-deployment-identity.js';
import { LIVE_DEPLOYMENT_APP_ID } from './live-deployment-package.js';
import {
  LIVE_DEPLOYMENT_SOAK_LIMITS,
  LIVE_DEPLOYMENT_SOAK_TICK_BUDGET_MS,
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
  const names = ['@wharfie/wharfie'];
  if (run.provider === 'aws') names.push('@wharfie/aws');
  if (
    source?.kind !== 'verified-release-assets' ||
    typeof source.version !== 'string' ||
    !/^\d{1,16}\.\d{1,16}\.\d{1,16}$/.test(source.version) ||
    source.tag !== `v${source.version}` ||
    !Array.isArray(source.packages) ||
    source.packages.length !== names.length ||
    typeof source.sourceCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(source.sourceCommit)
  )
    return null;
  const packages = names.map((name) =>
    source.packages.find(
      (/** @type {Record<string, any>} */ entry) => entry?.name === name,
    ),
  );
  for (const entry of packages) {
    if (
      entry?.version !== source.version ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.sha256)
    )
      return null;
  }
  return {
    sourceCommit: source.sourceCommit,
    coreSha256: packages[0].sha256,
    version: source.version,
  };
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
    value?.schemaVersion !== 1 ||
    value.kind !== 'wharfie.live-deployment.guest-maintenance' ||
    !Number.isSafeInteger(run?.soak?.startedAt) ||
    !Number.isSafeInteger(run.soak.durationMs) ||
    value.runId !== run.runId ||
    value.startedAt !== run.soak.startedAt ||
    value.endAt !== run.soak.startedAt + run.soak.durationMs ||
    !Number.isSafeInteger(value.observedAt) ||
    value.observedAt < value.endAt
  )
    return { status: 'invalid' };
  if (value.status === 'unavailable') return { status: 'unavailable' };
  if (
    value.status !== 'collected' ||
    typeof value.utcOffset !== 'string' ||
    !/^[+-](?:[01]\d|2[0-3]):[0-5]\d$/.test(value.utcOffset) ||
    !value.files?.aptHistory ||
    !value.files.dpkgLog ||
    !value.files.rebootRequired ||
    !value.files.rebootRequiredPackages
  )
    return { status: 'invalid' };
  /** @param {Record<string, any>} file */
  const covers = (file) => file.status === 'read' && file.coversWindow === true;
  const reboot = value.files.rebootRequired.status;
  return {
    status: 'collected',
    aptHistoryCoversWindow: covers(value.files.aptHistory),
    dpkgLogCoversWindow: covers(value.files.dpkgLog),
    rebootRequired: ['absent', 'read'].includes(reboot) ? reboot : 'unknown',
  };
}

/** @param {string} provider @param {string} directory @param {number} hours */
function reviewRun(provider, directory, hours) {
  /** @param {string} name */
  const present = (name) =>
    Boolean(lstatSync(path.join(directory, name), { throwIfNoEntry: false }));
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
    assert.ok([LIVE_DEPLOYMENT_APP_ID, 'hello-world'].includes(run.appId));
    assert.match(
      run.runId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(run.deploymentId, `acceptance-${run.runId}`);
    assertSingleNodeDeploymentInstanceId(run.deploymentInstanceId);
    assertApplicationRevisionId(run.guestRevisionId);
    assert.equal(run.applyAttempted, true);
    assert.equal(run.soak.durationMs, durationMs);
    assert.equal(run.soak.intervalMs, 900_000);
    if (present('package.json')) {
      const packaged = readJson(directory, 'package.json');
      assert.deepEqual(packaged.packageSource, run.packageSource);
      assert.equal(packaged.packageVersion, run.packageSource.version);
    }
  });
  check('checkpoint', () => {
    validateLiveDeploymentSoakCheckpoint(soak, run);
    assert.equal(soak.complete, true);
    assert.equal(soak.startedAt, run.soak.startedAt);
    assert.equal(soak.intervalMs, run.soak.intervalMs);
    assert.equal(soak.timerDelayMs, 1000);
    // runReceipt includes the unique workflow ID, unlike the physical marker.
    const ledgers = new Set();
    for (const entry of soak.completed) {
      assert.ok(!ledgers.has(entry.ledgerDigest));
      ledgers.add(entry.ledgerDigest);
      assert.equal(
        entry.runId,
        createWorkflowRunId({
          appId: run.appId,
          idempotencyKey: `soak:${run.runId}:${entry.sequence}`,
        }),
      );
    }
  });
  check('duration', () => {
    assert.equal(soak.endAt - soak.startedAt, durationMs);
    const final = soak.samples.at(-1);
    assert.ok(final.observedAt >= soak.endAt);
    assert.ok((final.observationStartedAt ?? final.observedAt) >= soak.endAt);
    for (const [index, entry] of soak.completed.entries()) {
      const sample = soak.samples[index];
      assert.ok(sample.observedAt < soak.endAt);
      if (sample.observationStartedAt !== undefined)
        assert.ok(
          sample.observationStartedAt <=
            soak.endAt - LIVE_DEPLOYMENT_SOAK_TICK_BUDGET_MS,
        );
      // A resumed pending submission can predate its own observation.
      if (index > 0)
        assert.ok(entry.submittedAt >= soak.samples[index - 1].observedAt);
    }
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
    assert.ok(!present('failure.json'));
    assert.equal(report.format, 'wharfie.live-deployment.run.v1');
    assert.equal(report.mode, 'soak');
    assert.equal(report.provider, provider);
    assert.equal(report.status, 'passed');
    assert.equal(report.failure, null);
  });
  check('progress', () => {
    const progress = readJson(directory, 'soak-progress.json');
    assert.equal(progress.schemaVersion, 1);
    assert.equal(progress.kind, 'wharfie.live-deployment.soak-progress');
    assert.equal(progress.startedAt, soak.startedAt);
    assert.equal(progress.endAt, soak.endAt);
    assert.equal(progress.complete, true);
    assert.equal(progress.completedRuns, soak.completed.length);
    assert.equal(progress.expectedRuns, hours * 4);
    assert.equal(progress.observationCount, soak.samples.length);
    assert.equal(progress.firstRunId, soak.completed[0].runId);
    assert.equal(progress.lastRunId, soak.completed.at(-1).runId);
    assert.equal(progress.controllerExitedBetweenCommands, true);
    assert.equal(progress.committedHistoryVerified, true);
    assert.equal(progress.physicalExecutionVerified, true);
    assert.equal(progress.finalAllPhysicalMarkersVerified, true);
  });
  // The retirement receipt binds the zero-count provider inventory to every
  // byte of run authority, so another run's cleanup cannot stand in for it.
  check('cleanup', () => {
    const retirement = readRetirement(directory, run);
    assert.ok(retirement !== null && run.applyAttempted);
    assert.equal(retirement.cleanup.status, 'absent');
    assert.deepEqual(report.cleanup, retirement.cleanup);
    assert.equal(report.workspaceRemoved, true);
    assert.ok(!present('workspace'));
    if (present('cleanup.json'))
      assert.deepEqual(readJson(directory, 'cleanup.json'), retirement.cleanup);
    if (present('cleanup-report.json')) {
      const latest = readJson(directory, 'cleanup-report.json');
      assert.equal(latest.format, report.format);
      assert.equal(latest.mode, 'cleanup');
      assert.equal(latest.provider, provider);
      assert.equal(latest.status, 'passed');
      assert.equal(latest.failure, null);
      assert.equal(latest.workspaceRemoved, true);
      assert.deepEqual(latest.cleanup, retirement.cleanup);
    }
  });
  const passed = Object.values(checks).every((value) => value === 'passed');
  const summary = passed ? summarizeLiveDeploymentSoak(soak) : null;
  return {
    runId: passed ? run.runId : null,
    appId: passed ? run.appId : null,
    candidate: passed ? candidate(run) : null,
    checks,
    passed,
    endAt: passed ? soak.endAt : null,
    completedRuns: summary?.completedRuns ?? null,
    latencyMs: summary?.latencyMs ?? null,
    maximumObserverIdleGapMs: summary?.maximumObserverIdleGapMs ?? null,
    resourceGrowth: passed ? resourceGrowth(soak) : null,
    guestMaintenance: maintenanceReview(directory, run),
  };
}

/**
 * Raw runner directories have no export manifest. In a controller collection,
 * the supervisor can have failed even if both runners finished successfully.
 * @param {Record<string, string>} directories
 * @param {Record<string, ReturnType<typeof reviewRun>>} runs
 */
function checkCampaign(directories, runs) {
  try {
    const campaigns = PROVIDERS.map((provider) => {
      const directory = directories[provider];
      const manifest = path.join(directory, 'export.json');
      if (!lstatSync(manifest, { throwIfNoEntry: false })) return null;
      const exported = readJson(directory, 'export.json');
      const label = `soak-${provider}`;
      assert.equal(exported.label, label);
      assert.match(exported.campaignId, /^.+$/);
      const summary = readJson(path.dirname(directory), 'supervisor.json');
      assert.equal(summary.format, 'wharfie.soak.supervisor.v1');
      assert.equal(summary.campaignId, exported.campaignId);
      assert.match(summary.specSha256, /^[a-f0-9]{64}$/);
      assert.equal(summary.status, 'passed');
      assert.ok(!summary.restarted && !summary.stopReason);
      assert.equal(summary.runs[label].endAt, runs[provider].endAt);
      for (const stage of ['rehearsal', 'soak']) {
        const outcome = summary.runs[`${stage}-${provider}`];
        assert.equal(outcome.status, 'passed');
        assert.equal(outcome.observerExitCode, 0);
        assert.equal(outcome.complete, true);
        assert.equal(
          outcome.completedRuns,
          stage === 'soak' ? runs[provider].completedRuns : 3,
        );
        assert.equal(outcome.cleanupVerifiedAbsent, true);
        assert.equal(outcome.proofExported, true);
        assert.ok(!outcome.manualInventoryRequired && !outcome.neverLaunched);
      }
      return [summary.campaignId, summary.specSha256];
    });
    return isDeepStrictEqual(campaigns[0], campaigns[1]);
  } catch {
    return false;
  }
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
  const campaignConsistent =
    runs.aws.runId !== runs.hetzner.runId &&
    runs.aws.appId === runs.hetzner.appId &&
    checkCampaign(directories, runs);
  const passed =
    runs.aws.passed &&
    runs.hetzner.passed &&
    sameCandidate &&
    campaignConsistent;
  return {
    schemaVersion: 1,
    kind: 'wharfie.live-deployment.soak-pair-review',
    purpose: hours === 48 ? 'release-soak' : 'separate-experiment',
    hours,
    status: passed ? 'checks-passed' : 'checks-failed',
    sameCandidate,
    campaignConsistent,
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
