import { Command } from 'commander';
import { RunStatus } from '../../ledger/execution-ledger.js';
import { requireRunId } from '../operations/inspection.js';
import {
  OwnerCancellationOutcome,
  cancelExecutionLedgerRun,
} from '../operations/cancellation.js';

/**
 * @param {import('../operations/cancellation.js').CancellationResponse} response - Safe cancellation response.
 * @returns {boolean} - Whether a cancellation request was accepted and routed to the live attempt.
 */
function isDeliveredCancellation(response) {
  return (
    response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    response.delivery === 'started'
  );
}

/**
 * @param {import('../operations/cancellation.js').CancellationResponse} response - Safe cancellation response.
 * @returns {boolean} - Whether the command could not establish durable owner delivery.
 */
function isUndeliveredCancellation(response) {
  return (
    response.outcome === OwnerCancellationOutcome.OWNER_NOT_READY ||
    response.outcome === OwnerCancellationOutcome.OWNER_MOVED ||
    response.outcome === OwnerCancellationOutcome.OWNER_UNREACHABLE ||
    response.outcome === OwnerCancellationOutcome.AUTH_FAILED ||
    response.outcome === OwnerCancellationOutcome.REQUEST_UNAVAILABLE
  );
}

/**
 * @param {import('../operations/cancellation.js').CancellationResponse} response - Safe cancellation response.
 * @returns {string} - Human-readable safe outcome message.
 */
function cancellationMessage(response) {
  if (response.delivery === 'unconfirmed') {
    return response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED
      ? 'Cancellation is durably recorded; delivery to the active attempt is unconfirmed. Inspect the run.'
      : 'Cancellation delivery is unconfirmed. Inspect the run and reuse the same request ID if retrying.';
  }
  if (isDeliveredCancellation(response)) {
    return `Cancellation request ${response.requestId} was durably accepted and delivery to the active attempt began.`;
  }
  if (
    response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED &&
    response.delivery === 'not-required'
  ) {
    if (response.runStatus === RunStatus.RETIRED_UNKNOWN) {
      return 'The cancellation request was recorded before retirement. The run outcome remains unknown.';
    }
    return 'The cancellation request is durably recorded; no physical attempt delivery is required.';
  }
  if (response.outcome === OwnerCancellationOutcome.CANCELLATION_REQUESTED) {
    return 'Cancellation is durably recorded; this command did not start signal delivery.';
  }
  if (response.outcome === OwnerCancellationOutcome.TERMINAL_AUTHORITATIVE) {
    return 'The durable run already has an authoritative terminal outcome; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.OUTCOME_UNCERTAIN) {
    if (response.runStatus === RunStatus.RETIRED_UNKNOWN) {
      return 'The run was retired with an unknown outcome. Cancellation cannot supply the missing result.';
    }
    return 'The durable run is already uncertain and remains blocked; cancellation cannot select an outcome.';
  }
  if (response.outcome === OwnerCancellationOutcome.OWNER_NOT_READY) {
    return 'The current local owner is not ready to accept this run; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.OWNER_MOVED) {
    return 'The observed local owner changed before this command could reach it; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.AUTH_FAILED) {
    return 'The current local owner rejected this command authentication; no cancellation was delivered.';
  }
  if (response.outcome === OwnerCancellationOutcome.REQUEST_UNAVAILABLE) {
    return 'The current local owner could not process this command; no cancellation was delivered.';
  }
  return 'No eligible current local owner could be reached; no cancellation was delivered.';
}

/**
 * @param {import('./ports.js').LedgerCommandPorts} ports - Host bindings for cancel.
 * @returns {Command} - Fresh cancel command.
 */
export function createCancelCommand({ output, resolveIdentity }) {
  return new Command('cancel')
    .description('Durably request cancellation of one exact ledger run')
    .option('--run-id <runId>', 'Persisted execution-ledger run ID')
    .requiredOption(
      '--request-id <requestId>',
      'Required stable cancellation request ID; reuse it when retrying a lost response',
    )
    .option('--json', 'Write a redacted machine-readable cancellation result')
    .action(async (commandOptions) => {
      try {
        const runId = requireRunId(commandOptions.runId, 'cancel');
        const identity = await resolveIdentity();
        const response = await cancelExecutionLedgerRun({
          runId,
          requestId: commandOptions.requestId,
          expectedAppId: identity?.appId,
        });
        if (!response) {
          throw new Error(
            `No durable execution-ledger run exists; cancellation refuses to create work: ${runId}`,
          );
        }
        if (commandOptions.json === true) output.json(response);
        else output.table([response]);

        const message = cancellationMessage(response);
        if (isUndeliveredCancellation(response)) {
          output.failure(new Error(message));
          process.exitCode = 1;
          return;
        }
        if (commandOptions.json !== true) output.success(message);
      } catch (error) {
        output.failure(error);
        process.exitCode = 1;
      }
    });
}
