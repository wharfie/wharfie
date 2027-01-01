import {
  ExecutionLedgerProjectionError,
  MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA,
  MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
  cloneReferencedPayload,
  cloneReferencedPayloadObject,
  deepFreezeJson,
  hasSameCanonicalJson,
  normalizeManagedEffectOutcome,
  normalizeManagedEffectRequest,
  normalizePayloadReference,
  verifyPayloadBytes,
} from '../records/execution-ledger-contract.js';
import {
  WORKFLOW_ACTIVITY_REQUEST_PAYLOAD_SCHEMA as ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
  WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
  WORKFLOW_PLAN_PAYLOAD_SCHEMA,
  WORKFLOW_START_PAYLOAD_SCHEMA,
  normalizeWorkflowOutputPayload,
  normalizeWorkflowPlanPayload,
  normalizeWorkflowStartPayload,
} from '../records/workflow-execution-contract.js';
import {
  ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
  normalizeActivityRequestEnvelope,
} from './snapshots.js';

/**
 * Store JSON bytes before a ledger append and require an independent
 * read/rehash verification before returning the descriptor that may enter an
 * event.  The local store performs this internally too; the second explicit
 * call keeps the ledger boundary equally strict for later providers.
 * @param {{putJson: (input: {value: unknown, payloadSchema: string}) => Promise<unknown>, readBytes: (reference: unknown) => Promise<unknown>}} payloadStore - Immutable payload store.
 * @param {{value: unknown, payloadSchema: string, label: string}} input - Payload persistence request.
 * @returns {Promise<Readonly<import('../../contracts/execution-payload.js').ExecutionPayloadReference>>} - Durably verified immutable reference.
 */
export async function putVerifiedPayload(payloadStore, input) {
  const expectedValue = deepFreezeJson(
    cloneReferencedPayload(input.value, `${input.label} expected value`),
  );
  const providerValue = deepFreezeJson(
    cloneReferencedPayload(expectedValue, `${input.label} provider value`),
  );
  const reference = normalizePayloadReference(
    await payloadStore.putJson({
      value: providerValue,
      payloadSchema: input.payloadSchema,
    }),
    input.payloadSchema,
    input.label,
  );
  const verified = verifyPayloadBytes(
    await payloadStore.readBytes(reference),
    reference,
    input.payloadSchema,
    `${input.label} verification`,
  );
  if (!hasSameCanonicalJson(verified.value, expectedValue)) {
    throw new TypeError(`${input.label} verification changed its payload.`);
  }
  return reference;
}

/**
 * Build a per-fold verified payload reader.  It caches only within one
 * complete ledger read: every later read rehashes content from storage before
 * authorizing another mutation.
 * @param {{readBytes: (reference: unknown) => Promise<unknown>}} payloadStore - Immutable payload store.
 * @param {string} runId - Durable run identity for safe diagnostics.
 * @returns {{readActivityRequest: (reference: unknown) => Promise<Record<string, any>>, readWorkflowPlan: (reference: unknown) => Promise<ReturnType<typeof normalizeWorkflowPlanPayload>>, readWorkflowStart: (reference: unknown) => Promise<ReturnType<typeof normalizeWorkflowStartPayload>>, readWorkflowOutput: (reference: unknown, stepKind?: 'activity'|'timer'|'signal') => Promise<ReturnType<typeof normalizeWorkflowOutputPayload>>, readEvidence: (reference: unknown) => Promise<Record<string, any>>, readManagedEffectRequest: (reference: unknown) => Promise<ReturnType<typeof normalizeManagedEffectRequest>>, readManagedEffectOutcome: (reference: unknown) => Promise<ReturnType<typeof normalizeManagedEffectOutcome>>, readManagedEffectReconciliationEvidence: (reference: unknown) => Promise<Record<string, any>>}} - Verified payload reader.
 */
export function createLedgerPayloadReader(payloadStore, runId) {
  /** @type {Map<string, Promise<any>>} */
  const reads = new Map();

  /**
   * @param {unknown} reference - Candidate immutable reference.
   * @param {string} payloadSchema - Required semantic schema.
   * @param {string} label - Human-readable payload label.
   * @returns {Promise<any>} - Rehashed and decoded payload.
   */
  async function read(reference, payloadSchema, label) {
    const normalized = normalizePayloadReference(
      reference,
      payloadSchema,
      label,
    );
    const key = JSON.stringify(normalized);
    let pending = reads.get(key);
    if (!pending) {
      pending = Promise.resolve()
        .then(
          async () =>
            verifyPayloadBytes(
              await payloadStore.readBytes(normalized),
              normalized,
              payloadSchema,
              label,
            ).value,
        )
        .catch(() => {
          throw new ExecutionLedgerProjectionError(
            runId,
            `${label} is unavailable or invalid`,
          );
        });
      reads.set(key, pending);
    }
    return await pending;
  }

  return {
    async readActivityRequest(reference) {
      return normalizeActivityRequestEnvelope(
        await read(
          reference,
          ACTIVITY_REQUEST_PAYLOAD_SCHEMA,
          'persisted activity request',
        ),
        'persisted activity request',
      );
    },
    async readWorkflowPlan(reference) {
      return normalizeWorkflowPlanPayload(
        await read(
          reference,
          WORKFLOW_PLAN_PAYLOAD_SCHEMA,
          'persisted workflow plan',
        ),
        'persisted workflow plan',
      );
    },
    async readWorkflowStart(reference) {
      return normalizeWorkflowStartPayload(
        await read(
          reference,
          WORKFLOW_START_PAYLOAD_SCHEMA,
          'persisted workflow start',
        ),
        'persisted workflow start',
      );
    },
    async readWorkflowOutput(reference, stepKind) {
      return normalizeWorkflowOutputPayload(
        await read(
          reference,
          WORKFLOW_OUTPUT_PAYLOAD_SCHEMA,
          'persisted workflow output',
        ),
        'persisted workflow output',
        stepKind,
      );
    },
    async readEvidence(reference) {
      return cloneReferencedPayloadObject(
        await read(
          reference,
          ACTIVITY_EVIDENCE_PAYLOAD_SCHEMA,
          'persisted attempt evidence',
        ),
        'persisted attempt evidence',
      );
    },
    async readManagedEffectRequest(reference) {
      return normalizeManagedEffectRequest(
        await read(
          reference,
          MANAGED_EFFECT_REQUEST_PAYLOAD_SCHEMA,
          'persisted managed-effect request',
        ),
        'persisted managed-effect request',
      );
    },
    async readManagedEffectOutcome(reference) {
      return normalizeManagedEffectOutcome(
        await read(
          reference,
          MANAGED_EFFECT_OUTCOME_PAYLOAD_SCHEMA,
          'persisted managed-effect outcome',
        ),
        'persisted managed-effect outcome',
      );
    },
    async readManagedEffectReconciliationEvidence(reference) {
      return cloneReferencedPayloadObject(
        await read(
          reference,
          MANAGED_EFFECT_RECONCILIATION_EVIDENCE_PAYLOAD_SCHEMA,
          'persisted managed-effect reconciliation evidence',
        ),
        'persisted managed-effect reconciliation evidence',
      );
    },
  };
}

/**
 * Rehash every output reachable from a cursor. A selector may read only one
 * value, but every retained reference is part of the authoritative cursor and
 * must remain available on every fold.
 * @param {Record<string, any>} cursor - Verified workflow cursor.
 * @param {{readWorkflowOutput: (reference: unknown) => Promise<Record<string, any>>}} payloadReader - Per-fold immutable reader.
 * @returns {Promise<Array<{binding: Record<string, any>, payload: Record<string, any>}>>} - Ordered resolved outputs.
 */
export async function readWorkflowCursorOutputs(cursor, payloadReader) {
  return await Promise.all(
    cursor.outputs.map(async (/** @type {Record<string, any>} */ binding) => ({
      binding,
      payload: await payloadReader.readWorkflowOutput(binding.outputRef),
    })),
  );
}
