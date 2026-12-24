import { assertApplicationRevisionId } from '../../runtime/application-revision.js';
import { compareCanonicalStrings } from '../../runtime/canonical-order.js';
import {
  assertDomainSeparatedSha256Id,
  createCanonicalJsonSha256Id,
} from '../../runtime/content-id.js';
import { assertLogicalId } from '../../runtime/logical-id.js';
import { SCHEDULE_MAX_DEFINITIONS } from '../../runtime/schedule-definition.js';

/**
 * @typedef {import('../db/tables/coordinator-quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot} Barrier
 * @typedef {{appId: string, revisionId: string, expectedVersion: number} & ({action: 'pause'|'resume'} | {action: 'handoff', fromRevisionId: string, resetSchedules: string[]})} AdmissionChange
 */

/**
 * The envelope binds the confirmed generation and both revisions. A lost
 * response can be retried without applying an old intent to a new generation.
 * @param {AdmissionChange} change - Authenticated local intent.
 * @returns {string} - Stable per-application request identity.
 */
export function admissionRequestId(change) {
  if (
    !change ||
    Array.isArray(change) ||
    Object.keys(change).length !== (change.action === 'handoff' ? 6 : 4) ||
    !['pause', 'resume', 'handoff'].includes(change.action) ||
    !Number.isSafeInteger(change.expectedVersion) ||
    change.expectedVersion < 0
  ) {
    throw new TypeError('Invalid local admission change.');
  }
  assertLogicalId(change.appId, 'admission.appId');
  assertApplicationRevisionId(change.revisionId);
  const id = `local-admission:${change.action}:${change.revisionId}:${change.expectedVersion}`;
  if (change.action !== 'handoff') return id;
  const { fromRevisionId, resetSchedules } = change;
  assertApplicationRevisionId(fromRevisionId);
  if (
    fromRevisionId === change.revisionId ||
    !Array.isArray(resetSchedules) ||
    resetSchedules.length > 2 * SCHEDULE_MAX_DEFINITIONS
  ) {
    throw new TypeError('Invalid admission handoff.');
  }
  for (const [index, name] of resetSchedules.entries()) {
    assertLogicalId(name, 'reset schedule');
    if (
      index > 0 &&
      compareCanonicalStrings(resetSchedules[index - 1], name) >= 0
    ) {
      throw new TypeError('Expected unique, sorted reset schedules.');
    }
  }
  return `${id}:${createCanonicalJsonSha256Id({
    domain: 'wharfie:local-admission-handoff:v1',
    prefix: 'wah1',
    value: { fromRevisionId, resetSchedules },
  })}`;
}

/**
 * @param {Barrier | null} barrier - Validated barrier row.
 * @returns {boolean} - Whether this generation belongs to the local schedule protocol.
 */
export function isLocalAdmission(barrier) {
  return barrier?.lastRequestId.startsWith('local-admission:') === true;
}

/**
 * A snapshot or recovery barrier is never a local pause. Adoption preserves
 * the original paused revision and the exact immutable watermark identity.
 * @param {Barrier | null} barrier - Validated barrier row.
 * @returns {{revisionId: string, watermarkId: string} | undefined} - Local pause.
 */
export function localPause(barrier) {
  if (barrier?.state !== 'CLOSED') return;
  const action = barrier.lastAction === 'close' ? 'pause' : 'adopt';
  const [, , revisionId, , watermarkId] = barrier.lastRequestId.split(':');
  if (
    !watermarkId ||
    barrier.lastRequestId !==
      `local-admission:${action}:${revisionId}:${barrier.version - 1}:${watermarkId}`
  ) {
    throw new Error('Admission is closed for coordinator recovery.');
  }
  assertApplicationRevisionId(revisionId);
  assertDomainSeparatedSha256Id(watermarkId, 'waw1');
  return { revisionId, watermarkId };
}

/**
 * Read the selected revision independently of the inspecting executable.
 * @param {Barrier | null} barrier - Validated app-scoped barrier.
 * @returns {string | null} - Pinned revision, if currently open and selected.
 */
export function selectedLocalRevision(barrier) {
  if (barrier?.state !== 'OPEN' || !isLocalAdmission(barrier)) return null;
  const [, action, selected, version, digest] =
    barrier.lastRequestId.split(':');
  const prefix = `local-admission:${action}:${selected}:${Number(version)}`;
  if (
    (action !== 'resume' && action !== 'handoff') ||
    Number(version) < 1 ||
    (Number(version) !== barrier.version - 1 &&
      Number(version) !== barrier.version - 2) ||
    barrier.lastRequestId !==
      (action === 'resume' ? prefix : `${prefix}:${digest}`)
  ) {
    throw new Error('Invalid local admission revision selection.');
  }
  assertApplicationRevisionId(selected);
  if (action === 'handoff') assertDomainSeparatedSha256Id(digest, 'wah1');
  return selected;
}

/**
 * Once the operator selects a revision, old binaries using this protocol
 * cannot enqueue work or reset a cursor after the worker releases its lock.
 * The corresponding write must also compare the exact barrier in its CAS.
 * @param {Barrier | null} barrier - Validated app-scoped barrier.
 * @param {string} revisionId - Proposed execution.
 */
export function assertLocalAdmissionRevision(barrier, revisionId) {
  const selected = selectedLocalRevision(barrier);
  if (selected !== null && selected !== revisionId) {
    throw new Error(
      'Admission requires the selected local application revision.',
    );
  }
}
