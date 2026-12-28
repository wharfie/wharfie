import { LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER } from '../../src/core/lib/db/tables/local-schedule-handoff.js';
import { hasSameCanonicalJson } from '../../src/core/lib/ledger/execution-ledger-contract.js';
import { compareCanonicalStrings } from '../../src/core/runtime/canonical-order.js';

/**
 * @typedef {import('./release.js').Release} Release
 * @typedef {{scheduleId: string, change: 'added'|'removed'|'changed'|'workflow-changed', fields: string[], reset: boolean}} CalendarChange
 * @typedef {{name: string, source: 'packaged'|'listed', change: 'added'|'removed'|'changed'|'same', signature?: 'same'|'changed'}} HelperChange
 * @typedef {{digest: string, requirement: string | null}} HelperFacts
 */

/**
 * @param {Record<string, any>} left - Installed values.
 * @param {Record<string, any>} right - Candidate values.
 * @returns {string[]} - Names in either side, in canonical order.
 */
function union(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(
    compareCanonicalStrings,
  );
}

/**
 * @param {Record<string, any>} left - Installed values.
 * @param {Record<string, any>} right - Candidate values.
 * @returns {string[]} - Names whose value differs. Values can be private.
 */
function changedKeys(left, right) {
  return union(left, right).filter(
    (key) =>
      Object.hasOwn(left, key) !== Object.hasOwn(right, key) ||
      !hasSameCanonicalJson(left[key], right[key]),
  );
}

/**
 * Compare the sealed policy that a local handoff compares. An unchanged
 * calendar carries its horizon even when its workflow has a new revision.
 * @param {Release} installed - Paused release.
 * @param {Release} candidate - Proposed release.
 * @returns {{changes: CalendarChange[], resets: string[], overLimit: boolean}} - Named changes and the exact reset list.
 */
export function compareCalendars(installed, candidate) {
  const before = installed.revision.contract;
  const after = candidate.revision.contract;
  const left = before.schedules ?? {};
  const right = after.schedules ?? {};
  /** @type {CalendarChange[]} */
  const changes = [];
  const names = union(left, right);
  for (const scheduleId of names) {
    const previous = left[scheduleId];
    const next = right[scheduleId];
    if (!previous || !next) {
      const change = previous ? 'removed' : 'added';
      changes.push({ scheduleId, change, fields: [], reset: true });
      continue;
    }
    const fields = changedKeys(previous, next);
    if (fields.length)
      changes.push({ scheduleId, change: 'changed', fields, reset: true });
    else if (
      !hasSameCanonicalJson(
        before.workflows?.[previous.workflow],
        after.workflows?.[next.workflow],
      )
    )
      changes.push({
        scheduleId,
        change: 'workflow-changed',
        fields: [],
        reset: false,
      });
  }
  return {
    changes,
    resets: changes.filter((row) => row.reset).map((row) => row.scheduleId),
    overLimit: names.length > LOCAL_SCHEDULE_HANDOFF_MAX_TRANSFER,
  };
}

/**
 * @param {Release} installed - Installed release.
 * @param {Release} candidate - Proposed release.
 * @param {{name: string, installed: HelperFacts, candidate: HelperFacts}[]} listed - Verified external helpers.
 * @returns {HelperChange[]} - Changed packaged assets and every listed helper.
 */
export function compareHelpers(installed, candidate, listed) {
  const assets = (/** @type {Release} */ release) =>
    Object.fromEntries(
      (release.revision.inputs.assets ?? []).map(({ name, digest }) => [
        name,
        digest,
      ]),
    );
  const before = assets(installed);
  const after = assets(candidate);
  return [
    ...changedKeys(before, after).map((name) => ({
      name,
      source: /** @type {const} */ ('packaged'),
      change: !before[name]
        ? /** @type {const} */ ('added')
        : !after[name]
          ? /** @type {const} */ ('removed')
          : /** @type {const} */ ('changed'),
    })),
    ...listed.map((helper) => ({
      name: helper.name,
      source: /** @type {const} */ ('listed'),
      change:
        helper.installed.digest === helper.candidate.digest
          ? /** @type {const} */ ('same')
          : /** @type {const} */ ('changed'),
      signature:
        helper.installed.requirement === helper.candidate.requirement
          ? /** @type {const} */ ('same')
          : /** @type {const} */ ('changed'),
    })),
  ];
}

/**
 * @param {Release} release - Verified release.
 * @returns {Record<string, string>} - Public identity and toolchain.
 */
export function describeRelease({ artifactId, revisionId, record }) {
  return {
    revisionId,
    artifactId,
    wharfieVersion: record.provenance.builder.version,
    nodeVersion: record.target.nodeVersion,
    signing: record.provenance.signing.mode,
  };
}

/**
 * @param {Release} installed - Installed release.
 * @param {Release} candidate - Proposed release.
 * @returns {{inputs: string[], toolchain: string[], designatedRequirement: 'same'|'changed', entitlements: string[]}} - Changed names, never certificate or input values.
 */
export function compareReleases(installed, candidate) {
  const facts = (/** @type {Release} */ { record, revision }) => ({
    inputs: { contract: revision.contract, ...revision.inputs },
    toolchain: {
      wharfie: record.provenance.builder.version,
      node: record.target.nodeVersion,
    },
  });
  const before = facts(installed);
  const after = facts(candidate);
  return {
    inputs: changedKeys(before.inputs, after.inputs),
    toolchain: changedKeys(before.toolchain, after.toolchain),
    designatedRequirement:
      installed.signature.requirement === candidate.signature.requirement
        ? 'same'
        : 'changed',
    entitlements: changedKeys(
      installed.signature.entitlements,
      candidate.signature.entitlements,
    ),
  };
}
