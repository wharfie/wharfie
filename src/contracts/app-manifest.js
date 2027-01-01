/* eslint-disable jsdoc/valid-types, jsdoc/require-returns-description -- TypeScript assertion signatures are not understood by the current JSDoc lint parser. */

import path from 'node:path';

import semver from 'semver';

import { MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID } from './activity-constraints.js';
import {
  compareCanonicalStrings,
  sortCanonicalJsonValue,
} from './canonical-order.js';
import { cloneBoundedJsonObject, cloneJsonObject } from './json-value.js';
import { assertLogicalId } from './logical-id.js';
import { assertManifestIsSecretFree } from './manifest-security.js';
import { compileMcpInputSchema } from './mcp-input-schema.js';
import { validateScheduleDefinitions } from './schedule-definition.js';
import { validateWorkflowDefinitions } from './workflow-definition.js';
import { assertWorkloadDefinitions } from './workload-definition.js';

export const APP_MANIFEST_SCHEMA_VERSION = 4;
export const MCP_MAX_TOOLS = 64;
export const MCP_DEFINITIONS_MAX_BYTES = 1024 * 1024;

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'app',
  'cli',
  'targets',
  'activities',
  'workflows',
  'schedules',
  'webhooks',
  'mcp',
  'workloads',
]);
const APP_KEYS = new Set(['id']);
const CLI_KEYS = new Set(['entrypoint', 'durable']);
const ENTRYPOINT_KEYS = new Set(['kind', 'path', 'export']);
const DURABLE_CLI_KEYS = new Set(['workflow', 'export']);
const TARGET_KEYS = new Set([
  'nodeVersion',
  'platform',
  'architecture',
  'libc',
]);
const EXACT_RELEASE_SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ACTIVITY_KEYS = new Set([
  'entrypoint',
  'externalPackages',
  'uncertainty',
]);
const WRITER_GROUP_KEYS = new Set(['writerGroup']);
const WEBHOOK_KEYS = new Set(['workflow', 'deliveryIdField']);
const MCP_KEYS = new Set(['tools']);
const MCP_TOOL_KEYS = new Set([
  'description',
  'inputSchema',
  'activity',
  'workflow',
]);
const EXTERNAL_PACKAGE_KEYS = new Set(['name', 'version']);

/** @returns {string[]} - Optional manifest features understood by this builder. */
export function manifestFeatures() {
  return ['mcp', 'schedules', 'webhooks', 'workflows', 'workloads'].filter(
    (key) => TOP_LEVEL_KEYS.has(key),
  );
}

const NPM_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)$/;

/**
 * @param {unknown} value - Candidate value.
 * @returns {value is Record<string, any>} - Whether value is a plain object.
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * @param {unknown} value - Candidate object.
 * @param {string} valuePath - Human-readable schema path.
 * @returns {asserts value is Record<string, any>}
 */
function assertPlainObject(value, valuePath) {
  if (!isPlainObject(value)) {
    throw new TypeError(`${valuePath} must be a plain object.`);
  }
}

/**
 * @param {Record<string, any>} value - Object to inspect.
 * @param {Set<string>} allowed - Exact allowed property names.
 * @param {string} valuePath - Human-readable schema path.
 * @param {4} schemaVersion - Manifest schema version governing the shape.
 * @returns {void}
 */
function assertExactKeys(value, allowed, valuePath, schemaVersion) {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) {
      const propertyPath =
        typeof key === 'string' ? `${valuePath}.${key}` : valuePath;
      throw new TypeError(
        `${propertyPath} is not supported by schemaVersion ${schemaVersion}.`,
      );
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) {
      throw new TypeError(`${valuePath}.${key} must be a plain data property.`);
    }
  }
}

/**
 * @param {unknown} value - Candidate required string.
 * @param {string} valuePath - Human-readable schema path.
 * @returns {asserts value is string}
 */
function assertNonemptyCanonicalString(value, valuePath) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    throw new TypeError(`${valuePath} must be a nonempty canonical string.`);
  }
}

/**
 * Canonical manifest paths use forward slashes, stay relative to the app root,
 * and never contain dot segments. Source compilation is responsible for
 * checking that the referenced file exists.
 * @param {unknown} value - Candidate canonical path.
 * @param {string} valuePath - Human-readable schema path.
 * @returns {asserts value is string}
 */
function assertCanonicalEntrypointPath(value, valuePath) {
  assertNonemptyCanonicalString(value, valuePath);
  const candidate = /** @type {string} */ (value);
  const segments = candidate.split('/');
  if (
    path.posix.isAbsolute(candidate) ||
    candidate.includes('\\') ||
    candidate.startsWith('./') ||
    candidate.endsWith('/') ||
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    throw new TypeError(
      `${valuePath} must be a normalized app-relative path using forward slashes.`,
    );
  }
}

/**
 * @param {unknown} value - Entrypoint definition.
 * @param {string} valuePath - Human-readable schema path.
 * @param {4} schemaVersion - Manifest schema version governing the shape.
 * @returns {void}
 */
function assertEntrypoint(value, valuePath, schemaVersion) {
  assertPlainObject(value, valuePath);
  assertExactKeys(value, ENTRYPOINT_KEYS, valuePath, schemaVersion);
  if (value.kind !== 'node') {
    throw new TypeError(`${valuePath}.kind must be 'node'.`);
  }
  assertCanonicalEntrypointPath(value.path, `${valuePath}.path`);
  assertNonemptyCanonicalString(value.export, `${valuePath}.export`);
}

/**
 * @param {unknown} value - Durable CLI handoff definition.
 * @param {string} valuePath - Human-readable schema path.
 * @param {4} schemaVersion - Manifest schema version governing the shape.
 * @returns {void}
 */
function assertDurableCli(value, valuePath, schemaVersion) {
  assertPlainObject(value, valuePath);
  assertExactKeys(value, DURABLE_CLI_KEYS, valuePath, schemaVersion);
  assertLogicalId(value.workflow, `${valuePath}.workflow`);
  assertNonemptyCanonicalString(value.export, `${valuePath}.export`);
}

/**
 * @param {unknown} value - Target definitions.
 * @param {string} valuePath - Human-readable schema path.
 * @param {4} schemaVersion - Manifest schema version governing the shape.
 * @returns {void}
 */
function assertTargets(value, valuePath, schemaVersion) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${valuePath} must be a nonempty array when provided.`);
  }

  const targetKeys = new Set();
  value.forEach((target, index) => {
    const targetPath = `${valuePath}[${index}]`;
    assertPlainObject(target, targetPath);
    assertExactKeys(target, TARGET_KEYS, targetPath, schemaVersion);
    assertNonemptyCanonicalString(
      target.nodeVersion,
      `${targetPath}.nodeVersion`,
    );
    if (
      semver.valid(target.nodeVersion) !== target.nodeVersion ||
      !EXACT_RELEASE_SEMVER_PATTERN.test(target.nodeVersion)
    ) {
      throw new TypeError(
        `${targetPath}.nodeVersion must be an exact canonical semantic version in x.y.z form.`,
      );
    }
    if (!['darwin', 'linux'].includes(target.platform)) {
      throw new TypeError(
        `${targetPath}.platform must be 'darwin' or 'linux'. Windows SEA targets are deferred until private core-runtime extraction is hardened and tested.`,
      );
    }
    if (!['arm64', 'x64'].includes(target.architecture)) {
      throw new TypeError(
        `${targetPath}.architecture must be 'arm64' or 'x64'.`,
      );
    }
    if (target.platform === 'linux') {
      if (target.libc !== 'glibc') {
        throw new TypeError(`${targetPath}.libc must be 'glibc' for Linux.`);
      }
    } else if (Object.prototype.hasOwnProperty.call(target, 'libc')) {
      throw new TypeError(
        `${targetPath}.libc is supported only for Linux targets.`,
      );
    }

    const targetKey = [
      target.nodeVersion,
      target.platform,
      target.architecture,
      target.libc || '',
    ].join('#');
    if (targetKeys.has(targetKey)) {
      throw new TypeError(`${targetPath} duplicates an earlier target.`);
    }
    targetKeys.add(targetKey);
  });
}

/**
 * @param {unknown} value - Canonical external package list.
 * @param {string} valuePath - Human-readable schema path.
 * @param {4} schemaVersion - Manifest schema version governing the shape.
 * @returns {void}
 */
function assertExternalPackages(value, valuePath, schemaVersion) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${valuePath} must be a nonempty array when provided.`);
  }

  let previousName = '';
  value.forEach((externalPackage, index) => {
    const packagePath = `${valuePath}[${index}]`;
    assertPlainObject(externalPackage, packagePath);
    assertExactKeys(
      externalPackage,
      EXTERNAL_PACKAGE_KEYS,
      packagePath,
      schemaVersion,
    );
    assertNonemptyCanonicalString(externalPackage.name, `${packagePath}.name`);
    if (!NPM_PACKAGE_NAME_PATTERN.test(externalPackage.name)) {
      throw new TypeError(
        `${packagePath}.name must be a lowercase npm registry package name.`,
      );
    }
    assertNonemptyCanonicalString(
      externalPackage.version,
      `${packagePath}.version`,
    );
    if (semver.valid(externalPackage.version) !== externalPackage.version) {
      throw new TypeError(
        `${packagePath}.version must be an exact canonical semantic version.`,
      );
    }
    if (
      previousName &&
      compareCanonicalStrings(externalPackage.name, previousName) <= 0
    ) {
      throw new TypeError(
        `${valuePath} must contain unique packages sorted by name.`,
      );
    }
    previousName = externalPackage.name;
  });
}

/**
 * Validate the one serialized Wharfie v4 runtime manifest shape. Workflow and
 * schedule maps are optional and nonempty when declared. The returned value is
 * an independent JSON clone, so callers never retain mutable input.
 * @param {unknown} value - Candidate canonical manifest.
 * @param {string} [valuePath] - Human-readable boundary label.
 * @param {'manifest'|'retained'} [mode] - Use retained only to verify old revision identities.
 * @returns {Record<string, any>} - Validated independent manifest clone.
 */
export function validateAppManifest(
  value,
  valuePath = 'manifest',
  mode = 'manifest',
) {
  const manifest = cloneJsonObject(value, valuePath);
  if (manifest.schemaVersion !== APP_MANIFEST_SCHEMA_VERSION) {
    throw new TypeError(
      `${valuePath}.schemaVersion must be the integer ${APP_MANIFEST_SCHEMA_VERSION}.`,
    );
  }
  const schemaVersion = /** @type {4} */ (manifest.schemaVersion);
  assertExactKeys(manifest, TOP_LEVEL_KEYS, valuePath, schemaVersion);

  assertPlainObject(manifest.app, `${valuePath}.app`);
  assertExactKeys(manifest.app, APP_KEYS, `${valuePath}.app`, schemaVersion);
  assertLogicalId(manifest.app.id, `${valuePath}.app.id`);

  assertPlainObject(manifest.cli, `${valuePath}.cli`);
  assertExactKeys(manifest.cli, CLI_KEYS, `${valuePath}.cli`, schemaVersion);
  assertEntrypoint(
    manifest.cli.entrypoint,
    `${valuePath}.cli.entrypoint`,
    schemaVersion,
  );
  if (Object.prototype.hasOwnProperty.call(manifest.cli, 'durable')) {
    assertDurableCli(
      manifest.cli.durable,
      `${valuePath}.cli.durable`,
      schemaVersion,
    );
  }

  if (Object.prototype.hasOwnProperty.call(manifest, 'targets')) {
    assertTargets(manifest.targets, `${valuePath}.targets`, schemaVersion);
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'activities')) {
    assertPlainObject(manifest.activities, `${valuePath}.activities`);
    const activityIds = Object.keys(manifest.activities);
    if (activityIds.length === 0) {
      throw new TypeError(
        `${valuePath}.activities must not be empty when provided.`,
      );
    }
    let declaredPolicies = 0;
    for (const activityId of activityIds) {
      const activityPath = `${valuePath}.activities.${activityId}`;
      assertLogicalId(activityId, activityPath);
      if (
        mode !== 'retained' &&
        activityId === MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID
      ) {
        throw new TypeError(`${activityPath} is reserved by Wharfie.`);
      }
      const activity = manifest.activities[activityId];
      assertPlainObject(activity, activityPath);
      assertExactKeys(activity, ACTIVITY_KEYS, activityPath, schemaVersion);
      if (Object.hasOwn(activity, 'uncertainty')) {
        declaredPolicies += 1;
        const policy = activity.uncertainty;
        if (policy !== 'read-only') {
          const label = `${activityPath}.uncertainty`;
          assertPlainObject(policy, label);
          assertExactKeys(policy, WRITER_GROUP_KEYS, label, schemaVersion);
          assertLogicalId(policy.writerGroup, `${label}.writerGroup`);
        }
      }
      assertEntrypoint(
        activity.entrypoint,
        `${activityPath}.entrypoint`,
        schemaVersion,
      );
      if (Object.prototype.hasOwnProperty.call(activity, 'externalPackages')) {
        assertExternalPackages(
          activity.externalPackages,
          `${activityPath}.externalPackages`,
          schemaVersion,
        );
      }
    }
    if (declaredPolicies && declaredPolicies !== activityIds.length) {
      throw new TypeError(
        'Declare uncertainty for every activity or omit it for all activities.',
      );
    }
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'workflows')) {
    manifest.workflows = validateWorkflowDefinitions(
      manifest.workflows,
      `${valuePath}.workflows`,
      mode,
    );
    const activityIds = new Set(Object.keys(manifest.activities || {}));
    for (const [workflowId, workflow] of Object.entries(manifest.workflows)) {
      for (const [index, step] of workflow.steps.entries()) {
        if (step.kind === 'activity' && !activityIds.has(step.activity)) {
          throw new TypeError(
            `${valuePath}.workflows.${workflowId}.steps[${index}].activity must reference an activity declared by this manifest.`,
          );
        }
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(manifest.cli, 'durable')) {
    const workflowIds = new Set(Object.keys(manifest.workflows || {}));
    if (!workflowIds.has(manifest.cli.durable.workflow)) {
      throw new TypeError(
        `${valuePath}.cli.durable.workflow must reference a workflow declared by this manifest.`,
      );
    }
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'schedules')) {
    manifest.schedules = validateScheduleDefinitions(
      manifest.schedules,
      `${valuePath}.schedules`,
    );
    const workflowIds = new Set(Object.keys(manifest.workflows || {}));
    for (const [scheduleId, schedule] of Object.entries(manifest.schedules)) {
      if (mode !== 'retained' && schedule.waitForFullWake) {
        throw new TypeError(
          `${valuePath}.schedules.${scheduleId}.waitForFullWake requires the Rust resident.`,
        );
      }
      if (!workflowIds.has(schedule.workflow)) {
        throw new TypeError(
          `${valuePath}.schedules.${scheduleId}.workflow must reference a workflow declared by this manifest.`,
        );
      }
    }
  }

  if (Object.hasOwn(manifest, 'webhooks')) {
    const hookPath = `${valuePath}.webhooks`;
    assertPlainObject(manifest.webhooks, hookPath);
    const hooks = Object.entries(manifest.webhooks);
    if (!hooks.length || hooks.length > 64) {
      throw new TypeError(`${hookPath} must declare between 1 and 64 routes.`);
    }
    for (const [id, hook] of hooks) {
      const label = `${hookPath}.${id}`;
      assertLogicalId(id, label);
      assertPlainObject(hook, label);
      assertExactKeys(hook, WEBHOOK_KEYS, label, schemaVersion);
      assertLogicalId(hook.workflow, `${label}.workflow`);
      if (!Object.hasOwn(manifest.workflows || {}, hook.workflow)) {
        throw new TypeError(
          `${label}.workflow must reference a declared workflow.`,
        );
      }
      if (
        Object.hasOwn(hook, 'deliveryIdField') &&
        (typeof hook.deliveryIdField !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(hook.deliveryIdField))
      ) {
        throw new TypeError(
          `${label}.deliveryIdField must name a top-level JSON field.`,
        );
      }
    }
  }
  if (Object.hasOwn(manifest, 'mcp')) {
    const label = `${valuePath}.mcp`;
    assertPlainObject(manifest.mcp, label);
    manifest.mcp = cloneBoundedJsonObject(
      manifest.mcp,
      MCP_DEFINITIONS_MAX_BYTES,
      label,
    );
    assertExactKeys(manifest.mcp, MCP_KEYS, label, schemaVersion);
    assertPlainObject(manifest.mcp.tools, `${label}.tools`);
    const toolNames = Object.keys(manifest.mcp.tools).sort(
      compareCanonicalStrings,
    );
    if (!toolNames.length || toolNames.length > MCP_MAX_TOOLS) {
      throw new TypeError(
        `${label}.tools must declare between 1 and ${MCP_MAX_TOOLS} tools.`,
      );
    }
    /** @type {Record<string, any>} */
    const normalizedTools = {};
    for (const name of toolNames) {
      const tool = manifest.mcp.tools[name];
      const toolPath = `${label}.tools.${name}`;
      assertLogicalId(name, toolPath);
      assertPlainObject(tool, toolPath);
      assertExactKeys(tool, MCP_TOOL_KEYS, toolPath, schemaVersion);
      assertNonemptyCanonicalString(
        tool.description,
        `${toolPath}.description`,
      );
      const activity = Object.hasOwn(tool, 'activity');
      if (activity === Object.hasOwn(tool, 'workflow')) {
        throw new TypeError(
          `${toolPath} must target exactly one activity or workflow.`,
        );
      }
      const key = activity ? 'activity' : 'workflow';
      const targets = activity ? manifest.activities : manifest.workflows;
      assertLogicalId(tool[key], `${toolPath}.${key}`);
      if (!Object.hasOwn(targets || {}, tool[key])) {
        throw new TypeError(
          `${toolPath}.${key} must reference a declared ${key}.`,
        );
      }
      assertPlainObject(tool.inputSchema, `${toolPath}.inputSchema`);
      normalizedTools[name] = tool;
    }
    manifest.mcp.tools = normalizedTools;
  }
  if (Object.hasOwn(manifest, 'workloads')) {
    assertWorkloadDefinitions(manifest, valuePath);
  }
  // Keep rejected inline secrets out of compiled schemas and the cache.
  assertManifestIsSecretFree(manifest, valuePath);
  for (const [name, tool] of Object.entries(manifest.mcp?.tools ?? {})) {
    compileMcpInputSchema(
      tool.inputSchema,
      `${valuePath}.mcp.tools.${name}.inputSchema`,
    );
  }
  return manifest;
}

/**
 * Serialize one validated manifest with deterministic object-key ordering.
 * @param {unknown} value - Candidate canonical manifest.
 * @param {{ pretty?: boolean, valuePath?: string }} [options] - Serialization options.
 * @returns {string} - Canonical JSON.
 */
export function stringifyAppManifest(value, options = {}) {
  const manifest = validateAppManifest(value, options.valuePath || 'manifest');
  const ordered = sortCanonicalJsonValue(manifest);
  return options.pretty === false
    ? JSON.stringify(ordered)
    : JSON.stringify(ordered, null, 2);
}

export default {
  APP_MANIFEST_SCHEMA_VERSION,
  MCP_DEFINITIONS_MAX_BYTES,
  MCP_MAX_TOOLS,
  stringifyAppManifest,
  validateAppManifest,
};
