import { assertLogicalId } from '../../src/core/runtime/logical-id.js';
import { loginHelperBindings } from '../macos-login-agent.js';

/**
 * @typedef {{executable: string, record: string, permissions: string[]}} PlannedRelease
 * @typedef {{name: string, installed: string, candidate: string}} PlannedHelper
 * @typedef {{plist: string, loaded: boolean}} PlannedJob
 * @typedef {{schemaVersion: 1, kind: 'wharfie.macos-upgrade-plan', profile: import('../macos-login-agent.js').LoginProfile, installed: PlannedRelease, candidate: PlannedRelease, helpers: PlannedHelper[], otherJobs: PlannedJob[], acceptedResets: string[]}} UpgradePlan
 */

const MAX_ENTRIES = 128;

/**
 * @param {any} value - Candidate object.
 * @param {string} path - Safe field path for the error.
 * @param {string[]} required - Required keys.
 * @param {string[]} [optional] - Other supported keys.
 */
function assertFields(value, path, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${path} must be an object.`);
  for (const key of required)
    if (!Object.hasOwn(value, key))
      throw new TypeError(`${path}.${key} is required.`);
  if (
    Object.keys(value).some(
      (key) => !required.includes(key) && !optional.includes(key),
    )
  )
    throw new TypeError(`${path} has an unsupported field.`);
}

/**
 * @param {any} value - Candidate list.
 * @param {string} path - Safe field path for the error.
 * @returns {any[]} - Bounded list.
 */
function list(value, path) {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES)
    throw new TypeError(`${path} must list at most ${MAX_ENTRIES} entries.`);
  return value;
}

/**
 * @param {any} value - Candidate names.
 * @param {string} path - Safe field path for the error.
 */
function assertNames(value, path) {
  for (const name of list(value, path)) assertLogicalId(name, path);
  if (new Set(value).size !== value.length)
    throw new TypeError(`${path} must not repeat a name.`);
}

/**
 * Empty lists are statements by the operator, so none of them is optional.
 * @param {any} value - Private plan JSON.
 * @returns {UpgradePlan} - Checked shape. Every listed fact is still unverified.
 */
export function validatePlan(value) {
  assertFields(value, 'plan', [
    'schemaVersion',
    'kind',
    'profile',
    'installed',
    'candidate',
    'helpers',
    'otherJobs',
    'acceptedResets',
  ]);
  if (value.schemaVersion !== 1 || value.kind !== 'wharfie.macos-upgrade-plan')
    throw new TypeError('plan must be a wharfie.macos-upgrade-plan version 1.');
  assertFields(
    value.profile,
    'plan.profile',
    [
      'directory',
      'appId',
      'label',
      'home',
      'dataRoot',
      'appRoot',
      'appRootVariable',
      'artifactIds',
    ],
    ['identityHash', 'executableName', 'accessCheck', 'helpers'],
  );
  list(value.profile.artifactIds, 'plan.profile.artifactIds');
  if (value.profile.helpers !== undefined) {
    try {
      loginHelperBindings(value.profile.helpers);
    } catch {
      throw new TypeError(
        'plan.profile.helpers must map logical names to absolute helper paths.',
      );
    }
  }
  for (const side of ['installed', 'candidate']) {
    const path = `plan.${side}`;
    assertFields(value[side], path, ['executable', 'record', 'permissions']);
    assertNames(value[side].permissions, `${path}.permissions`);
  }
  for (const helper of list(value.helpers, 'plan.helpers'))
    assertFields(helper, 'plan.helpers[]', ['name', 'installed', 'candidate']);
  assertNames(
    value.helpers.map((/** @type {PlannedHelper} */ { name }) => name),
    'plan.helpers[].name',
  );
  // Both releases use the same launcher. Pin every executable it binds in
  // both inspections, even if other, unbound programs are also listed.
  for (const [name, path] of Object.entries(value.profile.helpers ?? {})) {
    const helper = value.helpers.find(
      (/** @type {PlannedHelper} */ item) => item.name === name,
    );
    if (!helper || helper.installed !== path || helper.candidate !== path) {
      throw new TypeError(
        'plan.helpers must cover each profile helper by name and use its bound path for both releases.',
      );
    }
  }
  for (const job of list(value.otherJobs, 'plan.otherJobs')) {
    assertFields(job, 'plan.otherJobs[]', ['plist', 'loaded']);
    if (typeof job.loaded !== 'boolean')
      throw new TypeError('plan.otherJobs[].loaded must be true or false.');
  }
  assertNames(value.acceptedResets, 'plan.acceptedResets');
  return value;
}
