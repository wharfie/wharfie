import { readExecutionLedgerReconciliationEvidenceFile } from './reconciliation-evidence.js';
import { retryExecutionLedgerEffect } from './operations/successor-retry.js';
import {
  normalizeExpectedIdentity,
  resolveOutput,
} from './ledger-commands/ports.js';
import { createInspectCommand } from './ledger-commands/inspect.js';
import { createRecoverCommand } from './ledger-commands/recover.js';
import { createRetireUnknownCommand } from './ledger-commands/retire-unknown.js';
import { createReconcileCommand } from './ledger-commands/reconcile.js';
import { createReconcileEffectCommand } from './ledger-commands/reconcile-effect.js';
import { createRetryEffectCommand } from './ledger-commands/retry-effect.js';
import { createCancelCommand } from './ledger-commands/cancel.js';

/**
 * @typedef {import('commander').Command} Command
 * @typedef CreateExecutionLedgerOperatorCommandsOptions
 * @property {() => Promise<{appId: string, revisionId?: string}>} [resolveExpectedIdentity] - Lazy packaged artifact authority.
 * @property {boolean} [requireLocalOwnership] - Require the current LMDB ownership protocol for recovery.
 * @property {(evidenceFile: string) => Promise<Record<string, any>>} [readReconciliationEvidenceFile] - Bounded evidence-reader seam for tests or hosts.
 * @property {typeof retryExecutionLedgerEffect} [retryEffect] - Successor boundary seam for tests or hosts.
 * @property {Partial<import('./ledger-commands/ports.js').ExecutionLedgerOperatorOutput>} [output] - Test or host output hooks.
 */

/**
 * Create fresh exact-run leaf commands. Source and packaged parents must never
 * share Commander instances because addCommand reparents its child.
 * @param {CreateExecutionLedgerOperatorCommandsOptions} [options] - Host behavior.
 * @returns {{inspectCommand: Command, recoverCommand: Command, retireUnknownCommand: Command, reconcileCommand: Command, reconcileEffectCommand: Command, retryEffectCommand: Command, cancelCommand: Command}} - Fresh commands.
 */
export function createExecutionLedgerOperatorCommands(options = {}) {
  const output = resolveOutput(options.output);
  const readReconciliationEvidenceFile =
    options.readReconciliationEvidenceFile ||
    readExecutionLedgerReconciliationEvidenceFile;
  const retryEffect = options.retryEffect || retryExecutionLedgerEffect;

  const resolveIdentity = async () =>
    normalizeExpectedIdentity(
      options.resolveExpectedIdentity
        ? await options.resolveExpectedIdentity()
        : undefined,
    );

  const ports = { output, resolveIdentity };
  const mutation = {
    ...ports,
    requireLocalOwnership: options.requireLocalOwnership === true,
  };
  return {
    inspectCommand: createInspectCommand(ports),
    recoverCommand: createRecoverCommand(mutation),
    retireUnknownCommand: createRetireUnknownCommand(ports),
    reconcileCommand: createReconcileCommand({
      ...mutation,
      readReconciliationEvidenceFile,
    }),
    reconcileEffectCommand: createReconcileEffectCommand(mutation),
    retryEffectCommand: createRetryEffectCommand({ ...ports, retryEffect }),
    cancelCommand: createCancelCommand(ports),
  };
}

export default createExecutionLedgerOperatorCommands;

// Also consumed directly by the recovery and resident process harnesses.
export { EXECUTION_LEDGER_CANCEL_OWNER_COMMAND } from '../service/local-owner-command.js';
export { cancelExecutionLedgerRun } from './operations/cancellation.js';
export { recoverExecutionLedgerRun } from './operations/recovery.js';
export { reconcileExecutionLedgerEffect } from './operations/effect-reconciliation.js';
