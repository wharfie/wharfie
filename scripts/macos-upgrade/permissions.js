import { isFresh } from './worker-state.js';

/**
 * @typedef {'granted'|'denied'|'unknown'|'missing'|'stale'|'unverified'|'not-required'} AccessStatus
 * @typedef {{status: AccessStatus, answer: string | null, observedAt: number | null}} Access
 * @typedef {{name: string, installed: Access, candidate: Access, changed: string[], recheck: boolean}} PermissionReview
 */

const ACCESS_REPORT_KEYS = new Set([
  'schemaVersion',
  'kind',
  'job',
  'artifactDigest',
  'storeBindingId',
  'accessCommandId',
  'osBuild',
  'observedAt',
  'exitCode',
  'permissions',
]);

/**
 * Read one answer recorded by the profile's `.access` job. It describes that
 * job, deployment, command, bytes, macOS build and start time.
 * @param {string} name - Permission named by the application.
 * @param {Record<string, any> | null | undefined} report - Null when no check has run, undefined when unreadable.
 * @param {{label: string, digest: string, storeBindingId: string | null, accessCommandId: string | null, osBuild: string, now: number, notBefore?: number}} scope - Expected check.
 * @returns {Access} - Observed or explicitly unknown access.
 */
export function readAccess(name, report, scope) {
  const unanswered = { answer: null, observedAt: null };
  if (report === null) return { status: 'missing', ...unanswered };
  if (
    !report ||
    typeof report !== 'object' ||
    Array.isArray(report) ||
    Object.keys(report).length !== ACCESS_REPORT_KEYS.size ||
    Object.keys(report).some((key) => !ACCESS_REPORT_KEYS.has(key)) ||
    report.schemaVersion !== 1 ||
    report.kind !== 'wharfie.macos-access-check' ||
    report.job !== `${scope.label}.access` ||
    report.artifactDigest !== scope.digest ||
    !scope.storeBindingId ||
    report.storeBindingId !== scope.storeBindingId ||
    !scope.accessCommandId ||
    report.accessCommandId !== scope.accessCommandId ||
    typeof report.osBuild !== 'string' ||
    !/^[0-9A-Za-z]+$/.test(report.osBuild) ||
    !Number.isSafeInteger(report.observedAt)
  )
    return { status: 'unverified', ...unanswered };
  const { observedAt, permissions } = report;
  const answer =
    permissions &&
    typeof permissions === 'object' &&
    !Array.isArray(permissions) &&
    Object.hasOwn(permissions, name)
      ? permissions[name]
      : null;
  if (
    report.exitCode !== 0 ||
    !['granted', 'denied', 'unknown'].includes(answer)
  )
    return { status: 'unverified', answer: null, observedAt };
  return {
    // An old answer stays visible, but it says nothing about access now.
    status:
      report.osBuild === scope.osBuild &&
      isFresh(observedAt, scope.now) &&
      (scope.notBefore === undefined || observedAt >= scope.notBefore)
        ? answer
        : 'stale',
    answer,
    observedAt,
  };
}

/**
 * @param {{installed: {required: string[], read: (name: string) => Access}, candidate: {required: string[], read: (name: string) => Access}, changed: string[], enforce: boolean}} input - Declared needs, recorded answers and changed identity facts.
 * @returns {{rows: PermissionReview[], issues: {code: string, name: string}[]}} - Known access, changes and required rechecks.
 */
export function reviewPermissions({ installed, candidate, changed, enforce }) {
  /** @type {{code: string, name: string}[]} */
  const issues = [];
  const names = new Set([...installed.required, ...candidate.required]);
  const rows = [...names].map((name) => {
    /** @type {Access} */
    const unused = { status: 'not-required', answer: null, observedAt: null };
    const before = installed.required.includes(name)
      ? installed.read(name)
      : unused;
    const required = candidate.required.includes(name);
    const after = required ? candidate.read(name) : unused;
    const recheck = required && after.status !== 'granted';
    if (enforce && recheck)
      issues.push({
        name,
        code:
          after.status !== 'denied'
            ? 'permission-unconfirmed'
            : before.answer === 'granted'
              ? 'permission-lost'
              : 'permission-denied',
      });
    return {
      name,
      installed: before,
      candidate: after,
      changed: [
        ...(before === unused ? ['newly-required'] : []),
        ...(required ? changed : ['no-longer-required']),
      ],
      recheck,
    };
  });
  return { rows, issues };
}
