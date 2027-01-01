import { createLedgerServiceSessionId } from '../../ledger/ledger-service-lifecycle.js';
import { assertLedgerOpaqueId } from '../../ledger/records/record-key.js';
import {
  withExecutionLedgerCoordinatorAuthority,
  withLocalLedgerServiceMutationOwnership,
} from '../../service/execution-ledger-store.js';

const DEFAULT_RECOVERY_OPERATOR_ACTOR = Object.freeze({
  kind: 'local',
  id: 'cli',
});

/**
 * Snapshot one exact recovery authority before any asynchronous read. The
 * same immutable actor must identify both destination-receipt recovery and
 * the following stopped-attempt transition.
 * @param {unknown} value - Optional recovery actor.
 * @returns {Readonly<{kind: string, id: string}>} - Exact immutable actor.
 */
export function resolveRecoveryOperatorActor(value) {
  const candidate =
    value === undefined ? DEFAULT_RECOVERY_OPERATOR_ACTOR : value;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    Object.keys(candidate).length !== 2 ||
    !Object.prototype.hasOwnProperty.call(candidate, 'kind') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'id')
  ) {
    throw new TypeError(
      'Recovery operator actor requires exactly kind and id.',
    );
  }
  const actor = /** @type {{kind: unknown, id: unknown}} */ (candidate);
  return Object.freeze({
    kind: assertLedgerOpaqueId(
      actor.kind,
      'recoverExecutionLedgerRun.actor.kind',
    ),
    id: assertLedgerOpaqueId(actor.id, 'recoverExecutionLedgerRun.actor.id'),
  });
}

/**
 * Bind one direct operator mutation to a fresh coordinator authority after
 * acquiring local ownership when the adapter supports it. Owner-routed
 * commands never enter this scope: their active owner already holds authority.
 * The authority is released before local ownership and the control DB close.
 * @template T
 * @param {{appId: string, ledger: import('../../ledger/execution-ledger.js').ExecutionLedgerStore, context: {db: import('../../storage/base.js').DBClient, adapterName: import('../../storage/db.js').DBAdapterName, controlPath: string, tableName: string, sessionPath: string, readOnly: boolean}, handler: (ledger: import('../../ledger/execution-ledger.js').ExecutionLedgerStore, localOwner?: Record<string, any>) => Promise<T>}} options - Direct mutation scope.
 * @returns {Promise<T>} - Handler result after authority and local-owner cleanup.
 */
export async function withDirectOperatorMutationAuthority(options) {
  return await withLocalLedgerServiceMutationOwnership({
    appId: options.appId,
    context: options.context,
    handler: async (localOwner) =>
      await withExecutionLedgerCoordinatorAuthority({
        appId: options.appId,
        coordinatorId: localOwner?.sessionId || createLedgerServiceSessionId(),
        ledger: options.ledger,
        context: options.context,
        handler: async (ledger) => await options.handler(ledger, localOwner),
      }),
  });
}
