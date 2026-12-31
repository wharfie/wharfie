export const SEA_WORKFLOW_ACTIVITY_ID = 'workflow-step';

/**
 * Parse the final nonempty JSON line emitted by a CLI command.
 * @param {unknown} value - Captured command output.
 * @returns {Record<string, any>} - Parsed final JSON object.
 */
export function parseFinalJsonLine(value) {
  const line = String(value).trim().split('\n').filter(Boolean).at(-1);
  if (!line) throw new Error('Expected one JSON command response.');
  return JSON.parse(line);
}

/**
 * Parse a JSON receipt emitted before a human-readable success line.
 * @param {unknown} value - Captured operator command output.
 * @returns {Record<string, any>} - Parsed first JSON object.
 */
export function parseFirstJsonLine(value) {
  const line = String(value).trim().split('\n').find(Boolean);
  if (!line) throw new Error('Expected one JSON command receipt.');
  return JSON.parse(line);
}

/**
 * Return one compact exact-ready-work projection for workflow assertions.
 * @param {Record<string, any>[]} items - Durable ready-work records.
 * @returns {Record<string, any>[]} - Stable assertion projection.
 */
export function workflowReadySummary(items) {
  return items.map((/** @type {Record<string, any>} */ item) => ({
    kind: item.kind,
    runId: item.runId,
    cursorVersion: item.cursorVersion,
    stepId: item.stepId,
    stepIndex: item.stepIndex,
    ...(item.invocationId === undefined
      ? {}
      : { invocationId: item.invocationId }),
    ...(item.timerId === undefined ? {} : { timerId: item.timerId }),
    ...(item.generation === undefined ? {} : { generation: item.generation }),
    ...(item.attemptId === undefined ? {} : { attemptId: item.attemptId }),
  }));
}
