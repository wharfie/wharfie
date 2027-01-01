import {
  createLedgerServiceId,
  createLedgerServiceLifecycle,
  createLedgerServiceOwnership,
} from '../ledger/ledger-service-lifecycle.js';
import { admissionRequestId } from '../ledger/records/local-admission.js';
import {
  getLocalServiceSessionPrincipalId,
  getLocalServiceSessionScopeId,
} from '../storage/local-service-session.js';
import { LOCAL_ADMISSION_COMMAND } from './local-admission.js';
import {
  LOCAL_OWNER_COMMAND_MAX_TIMEOUT_MS,
  LocalOwnerCommandError,
  sendLocalOwnerCommand,
} from './local-owner-command.js';

/**
 * @param {{db: import('../storage/base.js').DBClient, tableName: string}} context - Exact control store.
 * @param {string} sessionRoot - Packaged or source session root.
 * @param {import('../ledger/records/local-admission.js').AdmissionChange} request - Reviewed intent.
 * @param {string} [artifactId] - Required installed artifact for service changes.
 * @returns {Promise<Record<string, any>>} - Authenticated generation receipt.
 */
export async function sendResidentAdmissionChange(
  context,
  sessionRoot,
  request,
  artifactId,
) {
  const { appId, revisionId, action } = request;
  const requestId = admissionRequestId(request);
  const serviceId = createLedgerServiceId({ appId });
  const owner = await createLedgerServiceOwnership(context).getOwnership({
    serviceId,
  });
  const service = await createLedgerServiceLifecycle(context).get({
    serviceId,
  });
  if (
    !owner ||
    owner.ownerKind !== 'resident' ||
    owner.scopeId !== getLocalServiceSessionScopeId({ sessionRoot }) ||
    owner.principalId !== getLocalServiceSessionPrincipalId() ||
    service?.sessionId !== owner.sessionId ||
    service?.status !== 'READY' ||
    (artifactId !== undefined && service.artifactId !== artifactId) ||
    service.revisionId !== revisionId
  ) {
    throw new Error(
      'Admission changes require the ready local worker for this revision.',
    );
  }
  const receipt = await sendLocalOwnerCommand({
    serviceId,
    sessionId: owner.sessionId,
    sessionRoot,
    requestId,
    command: LOCAL_ADMISSION_COMMAND,
    request,
    timeoutMs: LOCAL_OWNER_COMMAND_MAX_TIMEOUT_MS,
  });
  // A resident that predates this command, or is already stopping, answers
  // without dispatching it.
  if (
    receipt.outcome === 'request-unavailable' &&
    receipt.delivery === 'not-delivered'
  ) {
    throw new LocalOwnerCommandError(
      'rejected',
      'The local worker does not accept admission changes.',
      { requestId },
    );
  }
  if (
    receipt.appId !== appId ||
    receipt.revisionId !== revisionId ||
    receipt.state !== (action === 'pause' ? 'CLOSED' : 'OPEN') ||
    !Number.isSafeInteger(receipt.version) ||
    (receipt.version !== request.expectedVersion + 1 &&
      !(action !== 'pause' && receipt.version === request.expectedVersion + 2))
  ) {
    throw new Error('Unverified admission receipt. Inspect status.');
  }
  return { appId, revisionId, state: receipt.state, version: receipt.version };
}
