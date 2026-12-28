import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  createCanonicalJsonSha256Id,
  createSha256Id,
} from '../../src/core/runtime/content-id.js';
import { renderMacOSLoginAgent } from '../macos-login-agent.js';
import {
  compareCalendars,
  compareHelpers,
  compareReleases,
  describeRelease,
} from './changes.js';
import { FileReader } from './files.js';
import { check, Issues } from './issues.js';
import { classifyJob } from './jobs.js';
import { readAccess, reviewPermissions } from './permissions.js';
import { inspectHelper, inspectRelease } from './release.js';
import { systemTools } from './tools.js';
import { OBSERVATION_MAX_AGE_MS, reviewWorker } from './worker-state.js';

/**
 * @typedef {'review'|'replace'|'handoff'} Step
 * @typedef {import('./plan.js').UpgradePlan} UpgradePlan
 * @typedef {ReturnType<typeof renderMacOSLoginAgent>} RenderedProfile
 * @typedef {{step: Step, plan: UpgradePlan, doctorPath?: string, admissionPath?: string, previousPath?: string}} PreflightInput
 * @typedef {{tools?: import('./tools.js').SystemTools, now?: () => number}} PreflightDependencies
 */

/**
 * @param {string} artifactId - Verified `waf1_` identity.
 * @returns {string} - Digest form used by the launcher.
 */
function hexDigest(artifactId) {
  return Buffer.from(artifactId.slice('waf1_'.length), 'base64url').toString(
    'hex',
  );
}

/**
 * @param {unknown} value - Verified facts.
 * @returns {string} - Identity that changes with any of them.
 */
function bindingId(value) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:macos-upgrade-binding:v1',
    prefix: 'wmb1',
    value,
  });
}

/**
 * @param {Record<string, any>} report - Complete report fields covered by one clearance.
 * @returns {string} - Identity of this exact result.
 */
function preflightId(report) {
  const { preflightId: _ignored, ...body } = report;
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:macos-upgrade-preflight:v1',
    prefix: 'wmp1',
    value: body,
  });
}

/**
 * Compare the deployed profile with a fresh render of the reviewed options.
 * The render also proves that every bound directory is still the same one.
 * @param {UpgradePlan} plan - Reviewed options.
 * @param {{reader: FileReader, tools: import('./tools.js').SystemTools, issues: Issues}} context - Read-only dependencies.
 * @returns {Promise<{profile: RenderedProfile, osBuild: string, digests: Record<string, string>} | undefined>} - Verified private files.
 */
async function inspectProfile(plan, { reader, tools, issues }) {
  return await issues.attempt('profile', 'profile-unverified', async () => {
    const profile = renderMacOSLoginAgent(plan.profile);
    if (plan.profile.artifactIds.length === 2)
      check(profile.storeBindingId, 'stores-unverified');
    const { files, supervisor, supervisorBytes, script, jobs } = profile;
    /** @type {Record<string, string>} */
    const digests = {};
    const compare = async (
      /** @type {string} */ name,
      /** @type {string} */ path,
      /** @type {(bytes: Buffer) => boolean} */ matches,
    ) =>
      await issues.attempt(`profile.${name}`, 'profile-changed', () => {
        const bytes = reader.bytes(path, { secret: true });
        if (name === 'launcher')
          check(
            (reader.observe(path, { secret: true }).mode & 0o7777n) === 0o700n,
            'profile-changed',
          );
        digests[name] = createSha256Id({ prefix: 'file', payload: bytes });
        check(matches(bytes), 'profile-changed');
      });
    await compare('launcher', files.launcher, (bytes) =>
      bytes.equals(Buffer.from(script)),
    );
    await compare('supervisor', supervisor, (bytes) =>
      bytes.equals(supervisorBytes),
    );
    for (const [path, job] of jobs)
      await compare(
        path === files.plist
          ? 'worker'
          : path === files.monitorPlist
            ? 'monitor'
            : 'access',
        path,
        (bytes) => isDeepStrictEqual(tools.readPropertyList(bytes), job),
      );
    const listed = new Set(plan.otherJobs.map((job) => job.plist));
    for (const name of readdirSync(plan.profile.directory)) {
      const path = join(plan.profile.directory, name);
      if (/\.plist$/i.test(name) && !jobs.has(path) && !listed.has(path))
        issues.add('job-unlisted', 'profile');
    }
    return { profile, digests, osBuild: tools.osBuild() };
  });
}

/**
 * @param {UpgradePlan} plan - Only the jobs named here are ever opened.
 * @param {RenderedProfile} profile - Reviewed profile.
 * @param {{reader: FileReader, tools: import('./tools.js').SystemTools, issues: Issues}} context - Read-only dependencies.
 * @returns {Promise<{rows: Record<string, any>[], digests: (string | null)[]}>} - Redacted verdicts and private bindings.
 */
async function inspectJobs(plan, profile, { reader, tools, issues }) {
  const { directory, dataRoot, appRoot } = plan.profile;
  const paths = [
    directory,
    dataRoot,
    appRoot,
    plan.installed.executable,
    plan.candidate.executable,
  ];
  const rows = [];
  const digests = [];
  const ownedPaths = new Set(profile.jobs.keys());
  /** @type {Set<string>} */
  const claimedLabels = new Set();
  for (const [index, { plist, loaded }] of plan.otherJobs.entries()) {
    const subject = `otherJobs[${index}]`;
    const found = await issues.attempt(subject, 'job-unverified', () => {
      const bytes = reader.bytes(plist, { system: true });
      return {
        digest: createSha256Id({ prefix: 'file', payload: bytes }),
        ...classifyJob(tools.readPropertyList(bytes), {
          plist,
          loaded,
          owned: profile.jobs.values(),
          ownedPaths,
          claimedLabels,
          paths,
        }),
      };
    });
    if (found?.issue) issues.add(found.issue, subject);
    rows.push({
      index,
      reportedLoaded: loaded,
      triggers: found?.triggers ?? null,
      sameApplication: found?.sameApplication ?? null,
      conflict: found ? found.issue !== null : null,
    });
    digests.push(found?.digest ?? null);
  }
  return { rows, digests };
}

/**
 * @param {UpgradePlan} plan - Named helper pairs.
 * @param {{reader: FileReader, tools: import('./tools.js').SystemTools, issues: Issues}} context - Read-only dependencies.
 * @returns {Promise<{name: string, installed: import('./changes.js').HelperFacts, candidate: import('./changes.js').HelperFacts}[]>} - Verified pairs.
 */
async function inspectHelpers(plan, { issues, ...inspection }) {
  const verified = [];
  for (const { name, installed, candidate } of plan.helpers) {
    const pair = await issues.attempt(
      `helpers.${name}`,
      'helper-unverified',
      async () => ({
        name,
        installed: await inspectHelper(installed, inspection),
        candidate: await inspectHelper(candidate, inspection),
      }),
    );
    if (pair) verified.push(pair);
  }
  return verified;
}

/**
 * @param {string | undefined} path - Saved replace report.
 * @param {FileReader} reader - Stable reads.
 * @param {number} now - Current review time.
 * @returns {Record<string, any>} - Intact, cleared replace result.
 */
function readPrevious(path, reader, now) {
  const report = reader.json(path ?? '', { secret: true });
  check(
    report.schemaVersion === 1 &&
      report.kind === 'wharfie.macos-upgrade-preflight' &&
      report.authority === 'none' &&
      report.step === 'replace' &&
      report.cleared === true &&
      Array.isArray(report.issues) &&
      report.issues.length === 0 &&
      Number.isSafeInteger(report.observedAt) &&
      report.observedAt <= now &&
      report.worker &&
      typeof report.worker === 'object' &&
      !Array.isArray(report.worker) &&
      Number.isSafeInteger(report.worker.admissionVersion) &&
      report.worker.admissionVersion >= 0 &&
      typeof report.worker.pausedRevisionId === 'string' &&
      Number.isSafeInteger(report.worker.observedAt) &&
      report.worker.observedAt <= report.observedAt &&
      Number.isSafeInteger(report.validUntil) &&
      report.validUntil >= now &&
      report.validUntil ===
        Math.min(
          report.worker.observedAt,
          report.startup?.observedAt ?? report.worker.observedAt,
        ) +
          OBSERVATION_MAX_AGE_MS &&
      report.preflightId === preflightId(report),
    'previous-review-invalid',
  );
  return report;
}

/**
 * @param {Step} step - Cleared step.
 * @param {string[]} resets - Accepted calendar boundaries.
 * @param {Omit<import('./worker-state.js').WorkerFacts, 'startup'> | null} worker - Bound barrier.
 * @returns {{message: string, argv: string[] | null}[]} - Existing operations, with `argv` for the profile launcher.
 */
function nextActions(step, resets, worker) {
  if (step === 'review')
    return [
      {
        message:
          'Unload the doctor job. Pause, drain and stop the installed worker, then unload it.',
        argv: ['ops', 'admission', 'status', '--json'],
      },
    ];
  if (step === 'replace')
    return [
      {
        message:
          'Rename a private copy of the candidate over the profile executable and load the worker. It stays paused.',
        argv: null,
      },
      {
        message:
          'Start the .access job if the release needs permissions, then check the handoff step.',
        argv: null,
      },
    ];
  return [
    {
      message:
        'Hand off now. The worker refuses this command if admission has changed.',
      argv: [
        'ops',
        'admission',
        'handoff',
        '--from-revision',
        String(worker?.pausedRevisionId),
        '--if-version',
        String(worker?.admissionVersion),
        ...(resets.length ? ['--reset-schedule', ...resets] : []),
        '--json',
      ],
    },
  ];
}

/**
 * Check one step of the existing pause, replace and handoff procedure.
 * Reads only named files. Never starts the application, changes the profile,
 * asks launchd for jobs or reads macOS privacy settings.
 * @param {PreflightInput} input - Validated plan and captured output.
 * @param {PreflightDependencies} [dependencies] - System reads.
 * @returns {Promise<Record<string, any>>} - Redacted report. Never authority.
 */
export async function runPreflight(input, dependencies = {}) {
  const { step, plan } = input;
  const { tools = systemTools, now = Date.now } = dependencies;
  const reader = new FileReader();
  const issues = new Issues();
  const context = { reader, tools, issues };

  const deployed = await inspectProfile(plan, context);
  const [installed, candidate] = [
    await issues.attempt('installed', 'file-unverified', () =>
      inspectRelease(plan.installed, plan.profile, context),
    ),
    await issues.attempt('candidate', 'file-unverified', () =>
      inspectRelease(plan.candidate, plan.profile, context),
    ),
  ];
  const listedHelpers = await inspectHelpers(plan, context);
  const jobs = deployed
    ? await inspectJobs(plan, deployed.profile, context)
    : { rows: [], digests: [] };

  // The executable at the stable path must match the step being checked.
  if (deployed) {
    const { binary } = deployed.profile.files;
    const expected = step === 'handoff' ? candidate : installed;
    if ([plan.installed, plan.candidate].some((r) => r.executable === binary))
      issues.add('release-copy-required', 'plan');
    await issues.attempt(
      'profile.executable',
      'executable-unexpected',
      async () => {
        const { mode, nlink } = reader.observe(binary, { secret: true });
        const { artifactId } = reader.hash(binary, { secret: true });
        if (expected)
          check(
            artifactId === expected.artifactId &&
              (mode & 0o7777n) === 0o700n &&
              nlink === 1n,
            'executable-unexpected',
          );
      },
    );
  }

  const releases = installed && candidate ? { installed, candidate } : null;
  let calendars = null;
  if (releases) {
    if (
      releases.installed.artifactId === releases.candidate.artifactId ||
      releases.installed.revisionId === releases.candidate.revisionId
    )
      issues.add('same-release', 'plan');
    calendars = compareCalendars(releases.installed, releases.candidate);
    if (calendars.overLimit) issues.add('calendar-limit', 'calendars');
    if (
      !isDeepStrictEqual(
        [...plan.acceptedResets].sort(),
        [...calendars.resets].sort(),
      )
    )
      issues.add('calendar-reset-unreviewed', 'calendars');
  }
  const changes = releases
    ? compareReleases(releases.installed, releases.candidate)
    : null;
  const helpers = releases
    ? compareHelpers(releases.installed, releases.candidate, listedHelpers)
    : null;

  const storeBindingId = deployed?.profile.storeBindingId ?? null;
  const binding = bindingId({
    plan,
    storeBindingId,
    profile: deployed?.digests ?? null,
    osBuild: deployed?.osBuild ?? null,
    jobs: jobs.digests,
    helpers: listedHelpers,
    releases: [installed, candidate].map((release) =>
      release
        ? {
            artifactId: release.artifactId,
            revisionId: release.revisionId,
            recordDigest: release.recordDigest,
            signature: release.signature,
          }
        : null,
    ),
  });

  // Take the time after the slow reads, so they cannot hide stale evidence.
  const observedAt = now();
  /** @type {Record<string, any> | undefined} */
  let previous;
  if (step === 'handoff') {
    previous = await issues.attempt('previous', 'previous-review-invalid', () =>
      readPrevious(input.previousPath, reader, observedAt),
    );
    if (previous && previous.bindingId !== binding)
      issues.add('changed-since-review', 'previous');
  }
  /** @type {Omit<import('./worker-state.js').WorkerFacts, 'startup'> | null} */
  let worker = null;
  let startup = null;
  if (step !== 'review') {
    const subject = step === 'replace' ? 'installed' : 'candidate';
    const { doctorPath, admissionPath } = input;
    if (!doctorPath || !admissionPath)
      issues.add('observation-missing', subject);
    else if (releases) {
      const result = await issues.attempt(subject, 'observation-invalid', () =>
        reviewWorker({
          step,
          ...releases,
          storeBindingId,
          doctor: reader.json(doctorPath, { secret: true }),
          admission: reader.json(admissionPath, { secret: true }),
          resets: calendars?.resets ?? [],
          previous,
          now: observedAt,
        }),
      );
      for (const code of result?.issues ?? []) issues.add(code, subject);
      if (result?.facts) ({ startup, ...worker } = result.facts);
    }
  }

  /** @type {import('./permissions.js').PermissionReview[]} */
  let permissions = [];
  if (releases && deployed) {
    const { label, directory } = plan.profile;
    const access = (
      /** @type {import('./plan.js').PlannedRelease} */ planned,
      /** @type {import('./release.js').Release} */ release,
      /** @type {number | undefined} */ notBefore,
    ) => {
      const digest = hexDigest(release.artifactId);
      /** @type {Record<string, any> | null | undefined} */
      let report;
      if (planned.permissions.length)
        try {
          report = reader.json(join(directory, `access.${digest}.json`), {
            secret: true,
            maxBytes: 64 * 1024,
          });
        } catch (error) {
          report =
            /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
              ? null
              : undefined;
        }
      const scope = {
        label,
        digest,
        storeBindingId,
        accessCommandId: deployed.profile.accessCommandId,
        osBuild: deployed.osBuild,
        notBefore,
      };
      return {
        required: planned.permissions,
        read: (/** @type {string} */ name) =>
          readAccess(name, report, { ...scope, now: observedAt }),
      };
    };
    // The job reports whole seconds. Never round down the clearance time:
    // an answer in the same second cannot establish that it came later.
    const candidateNotBefore =
      step === 'handoff' && previous
        ? (Math.floor(previous.observedAt / 1000) + 1) * 1000
        : undefined;
    const reviewed = reviewPermissions({
      installed: access(plan.installed, releases.installed, undefined),
      candidate: access(plan.candidate, releases.candidate, candidateNotBefore),
      changed: [
        'executable-bytes',
        ...(changes?.designatedRequirement === 'changed'
          ? ['designated-requirement']
          : []),
        ...(changes?.entitlements.length ? ['entitlements'] : []),
        ...(helpers?.some(
          (row) => row.change !== 'same' || row.signature === 'changed',
        )
          ? ['helpers']
          : []),
      ],
      enforce: step === 'handoff',
    });
    permissions = reviewed.rows;
    for (const { code, name } of reviewed.issues)
      issues.add(code, `permissions.${name}`);
    if (plan.candidate.permissions.length && !plan.profile.accessCheck)
      issues.add('access-check-missing', 'profile');
  }

  if (storeBindingId)
    await issues.attempt('profile', 'changed-during-check', () =>
      check(
        renderMacOSLoginAgent(plan.profile).storeBindingId === storeBindingId,
        'changed-during-check',
      ),
    );
  if (!reader.unchanged()) issues.add('changed-during-check', 'inputs');

  const cleared = issues.items.length === 0;
  const evidence = [
    worker?.observedAt,
    startup?.observedAt,
    ...(step === 'handoff'
      ? permissions.map((row) => row.candidate.observedAt)
      : []),
  ].filter((time) => typeof time === 'number');
  const report = {
    schemaVersion: 1,
    kind: 'wharfie.macos-upgrade-preflight',
    authority: 'none',
    step,
    cleared,
    observedAt,
    validUntil:
      cleared && evidence.length
        ? Math.min(
            Math.min(...evidence) + OBSERVATION_MAX_AGE_MS,
            previous?.validUntil ?? Infinity,
          )
        : null,
    bindingId: binding,
    worker,
    startup,
    installed: installed ? describeRelease(installed) : null,
    candidate: candidate ? describeRelease(candidate) : null,
    changes,
    helpers,
    calendars: calendars && {
      changes: calendars.changes,
      resets: calendars.resets,
    },
    // Only jobs named in the plan were read. This is not a search.
    otherJobs: jobs.rows,
    permissions,
    issues: issues.items,
    nextActions: cleared
      ? nextActions(step, calendars?.resets ?? [], worker)
      : [],
  };
  return { preflightId: preflightId(report), ...report };
}
