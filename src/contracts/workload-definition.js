import { assertLogicalId } from './logical-id.js';

export const WORKLOAD_MAX_DEFINITIONS = 32;
const SOURCES = Object.freeze({
  activity: 'activities',
  schedule: 'schedules',
  workflow: 'workflows',
});

/**
 * @param {unknown} value - Candidate manifest map or entry.
 * @param {string} label - Human-readable schema path.
 * @returns {Record<string, any>} - Plain JSON object.
 */
function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${label} must be a plain object.`);
  return value;
}

/**
 * Each workload names the one schedule, workflow or activity whose completed
 * runs report progress. For a schedule or workflow the report comes from the
 * last step, so a completed run always has exactly one place to look.
 * @param {Record<string, any>} manifest - Cloned manifest with valid activities, workflows and schedules.
 * @param {string} valuePath - Human-readable manifest path.
 * @returns {void}
 */
export function assertWorkloadDefinitions(manifest, valuePath) {
  const label = `${valuePath}.workloads`;
  const entries = Object.entries(plainObject(manifest.workloads, label));
  if (!entries.length || entries.length > WORKLOAD_MAX_DEFINITIONS)
    throw new TypeError(
      `${label} must declare between 1 and ${WORKLOAD_MAX_DEFINITIONS} workloads.`,
    );
  const seen = new Set();
  for (const [workloadId, value] of entries) {
    const path = `${label}.${workloadId}`;
    assertLogicalId(workloadId, path);
    const { maxAgeMs, ...source } = plainObject(value, path);
    const [kind, ...extra] = Object.keys(source);
    if (extra.length || !Object.hasOwn(SOURCES, kind ?? ''))
      throw new TypeError(
        `${path} must contain exactly maxAgeMs and one of activity, schedule or workflow.`,
      );
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1)
      throw new TypeError(
        `${path}.maxAgeMs must be a positive integer number of milliseconds.`,
      );
    const target = source[kind];
    assertLogicalId(target, `${path}.${kind}`);
    const declared =
      manifest[SOURCES[/** @type {keyof typeof SOURCES} */ (kind)]] ?? {};
    if (!Object.hasOwn(declared, target))
      throw new TypeError(`${path}.${kind} must reference a declared ${kind}.`);
    if (seen.has(`${kind}:${target}`))
      throw new TypeError(
        `${path}.${kind} is already reported by another workload.`,
      );
    seen.add(`${kind}:${target}`);
    if (kind === 'activity') continue;
    const workflowId = kind === 'schedule' ? declared[target].workflow : target;
    if (manifest.workflows[workflowId].steps.at(-1).kind !== 'activity')
      throw new TypeError(
        `${path}.${kind} requires a workflow whose last step is an activity.`,
      );
  }
}
