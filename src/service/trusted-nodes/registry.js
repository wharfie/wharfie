import { CONDITION_TYPE } from '../../storage/base.js';
import {
  assertCoordinatorAuthorityToken,
  createCoordinatorAuthorityFence,
} from '../../ledger/coordinator-authority.js';
import {
  createCoordinatorQuiescenceAdmissionFence,
  createCoordinatorQuiescenceBarrier,
  createCoordinatorQuiescenceBarrierFence,
} from '../../ledger/coordinator-quiescence-barrier.js';
import {
  EXECUTION_LEDGER_SCHEMA_VERSION,
  assertExactKeys,
  assertPositiveSafeInteger,
  deepFreezeJson,
  hasSameCanonicalJson,
} from '../../ledger/records/execution-ledger-contract.js';
import {
  assertLocalAdmissionRevision,
  localPause,
} from '../../ledger/records/local-admission.js';
import { getAttemptProjectionSortKey } from '../../ledger/records/record-key.js';
import {
  assertWorkflowInvocationId,
  assertWorkflowRunId,
} from '../../ledger/records/workflow-execution-contract.js';
import { validateActivityProtocolHostFrame } from '../../contracts/activity-protocol.js';
import { assertApplicationRevisionId } from '../../contracts/application-revision.js';
import {
  assertDomainSeparatedSha256Id,
  assertSha256Base64Url,
  createCanonicalJsonSha256Id,
} from '../../contracts/content-id.js';
import { cloneBoundedJsonObject } from '../../contracts/json-value.js';
import { assertLogicalId } from '../../contracts/logical-id.js';

/** @typedef {{db: import('../../storage/base.js').DBClient, tableName: string}} Control */
/** @typedef {import('../../ledger/coordinator-authority.js').CoordinatorAuthorityToken} Authority */
/** @typedef {import('../../ledger/coordinator-quiescence-barrier.js').CoordinatorQuiescenceBarrierSnapshot | null} Barrier */
/** @typedef {{runtime: string, platform: string, architecture: string}} Capabilities */
/** @typedef {{appId: string, deploymentId: string, revisionId: string, activityId: string, nodeId: string, workerPin: string, coordinatorPin: string, required: Capabilities}} Grant */
/** @typedef {{authority: Authority, generation: number, challenge: string, start: Readonly<Record<string, any>>}} Assignment */
/** @typedef {{authority: Authority, generation: number, grantId: string, runId: string, invocationId: string, challenge: string}} Placement */
/** @typedef {Placement & {attemptId: string, fencingToken: string, assignmentId: string}} Lease */

/**
 * The only placement vocabulary in v1. Capabilities describe the actual host,
 * not the list of available build targets in its manifest.
 * @returns {Capabilities} - Concrete worker advertisement.
 */
export function trustedNodeCapabilities() {
  return Object.freeze({
    runtime: `node-${process.versions.node.split('.')[0]}`,
    platform: process.platform,
    architecture: process.arch,
  });
}

/**
 * @param {unknown} value - Out-of-band operator policy, never peer input.
 * @returns {Grant} - Independently owned, closed grant.
 */
export function validateGrant(value) {
  const grant = cloneBoundedJsonObject(value, 4096, 'node grant');
  assertExactKeys(
    grant,
    [
      'appId',
      'deploymentId',
      'revisionId',
      'activityId',
      'nodeId',
      'workerPin',
      'coordinatorPin',
      'required',
    ],
    'node grant',
  );
  for (const field of ['appId', 'deploymentId', 'nodeId', 'activityId']) {
    assertLogicalId(grant[field], field);
  }
  assertApplicationRevisionId(grant.revisionId);
  assertSha256Base64Url(grant.workerPin, 'worker certificate pin');
  assertSha256Base64Url(grant.coordinatorPin, 'coordinator certificate pin');
  const required = grant.required;
  if (!required || typeof required !== 'object' || Array.isArray(required)) {
    throw new TypeError('placement must be a JSON object.');
  }
  assertExactKeys(
    required,
    ['platform', 'architecture', 'runtime'],
    'placement',
  );
  if (
    grant.workerPin === grant.coordinatorPin ||
    required.runtime !== 'node-24' ||
    !['linux', 'darwin'].includes(required.platform) ||
    !['arm64', 'x64'].includes(required.architecture)
  ) {
    throw new TypeError('Unsupported trusted node identity or placement.');
  }
  return deepFreezeJson(grant);
}

/**
 * @param {string} prefix - Identity type.
 * @param {unknown} value - Exact input.
 * @returns {string} - Public digest.
 */
function id(prefix, value) {
  return createCanonicalJsonSha256Id({
    prefix,
    domain: `wharfie:trusted-node:${prefix}:v1`,
    value,
  });
}

/**
 * @param {Grant} grant - Pinned enrollment.
 * @returns {string} - Credential-free identity.
 */
export function grantId(grant) {
  return id('wtng1', validateGrant(grant));
}

/**
 * Bind the attempt token in the ledger to one enrolled worker and TLS
 * conversation. Recompute it independently on issuance and redemption.
 * @param {Placement} placement - Assignment coordinates.
 * @returns {string} - Attempt fence.
 */
export function nodeAttemptToken({
  authority,
  generation,
  grantId: targetGrantId,
  runId,
  invocationId,
  challenge,
}) {
  const token = assertCoordinatorAuthorityToken(authority, 'node authority');
  if (!hasSameCanonicalJson(authority, token)) {
    throw new TypeError('Invalid trusted node authority token.');
  }
  assertPositiveSafeInteger(generation, 'generation');
  assertDomainSeparatedSha256Id(targetGrantId, 'wtng1', 'node grantId');
  assertWorkflowRunId(runId);
  assertWorkflowInvocationId(invocationId);
  assertSha256Base64Url(challenge, 'node challenge');
  return id('wtnf1', {
    authority: token,
    generation,
    grantId: targetGrantId,
    runId,
    invocationId,
    challenge,
  });
}

/**
 * @param {Grant} policy - Local policy.
 * @param {Assignment} value - Authenticated dispatch.
 * @returns {Lease} - No user input or credentials.
 */
export function assignmentLease(policy, value) {
  const grant = validateGrant(policy);
  const assignment = cloneBoundedJsonObject(
    value,
    2 * 1024 * 1024,
    'node assignment',
  );
  assertExactKeys(
    assignment,
    ['authority', 'generation', 'challenge', 'start'],
    'node assignment',
  );
  const start = validateActivityProtocolHostFrame(
    assignment.start,
    'node assignment.start',
  );
  if (start.type !== 'start') {
    throw new TypeError('Expected activity start.');
  }
  if (
    start.activityId !== grant.activityId ||
    start.revisionId !== grant.revisionId
  ) {
    throw new Error('Node assignment does not match enrollment.');
  }
  const authority = assertCoordinatorAuthorityToken(
    assignment.authority,
    'node assignment.authority',
  );
  if (!hasSameCanonicalJson(assignment.authority, authority)) {
    throw new TypeError('Invalid trusted node authority token.');
  }
  if (authority.appId !== grant.appId) {
    throw new Error('Node authority scope mismatch.');
  }
  const generation = assertPositiveSafeInteger(
    assignment.generation,
    'generation',
  );
  assertWorkflowRunId(start.runId);
  assertWorkflowInvocationId(start.invocationId);
  assertDomainSeparatedSha256Id(start.attemptId, 'wla', 'attemptId');
  assertDomainSeparatedSha256Id(start.fencingToken, 'wtnf1', 'fencingToken');
  assertSha256Base64Url(assignment.challenge, 'node challenge');
  const expectedGrantId = grantId(grant);
  if (
    nodeAttemptToken({
      authority,
      generation,
      grantId: expectedGrantId,
      runId: start.runId,
      invocationId: start.invocationId,
      challenge: assignment.challenge,
    }) !== start.fencingToken
  ) {
    throw new TypeError('Invalid trusted node assignment fencing token.');
  }
  return deepFreezeJson({
    authority,
    generation,
    challenge: assignment.challenge,
    grantId: expectedGrantId,
    runId: start.runId,
    invocationId: start.invocationId,
    attemptId: start.attemptId,
    fencingToken: start.fencingToken,
    assignmentId: id('wtna1', {
      authority,
      generation,
      challenge: assignment.challenge,
      start,
    }),
  });
}

const keys = { keyName: 'run_id', sortKeyName: 'sort_key' };
const absent = [
  { conditionType: CONDITION_TYPE.NOT_EXISTS, propertyName: 'sort_key' },
];

/**
 * @param {Grant} grant - Application registry.
 * @param {string} sortKey - Item.
 * @returns {{run_id: string, sort_key: string}} - Isolated keys.
 */
function key(grant, sortKey) {
  return { run_id: id('wtnp1', { appId: grant.appId }), sort_key: sortKey };
}

/**
 * @param {Record<string, string | number>} record - Flat record.
 * @param {string} tableName - Control table.
 * @returns {import('../../storage/base.js').GetParams} - Strong read.
 */
function readKey(record, tableName) {
  return {
    ...keys,
    tableName,
    keyValue: String(record.run_id),
    sortKeyValue: String(record.sort_key),
    consistentRead: true,
  };
}

/**
 * @param {Record<string, string | number>} record - Flat, exact portable conditions.
 * @returns {import('../../storage/base.js').TransactionConditionCheck} - Same-table check.
 */
function check(record) {
  const { run_id, sort_key, ...fields } = record;
  return {
    ...keys,
    keyValue: String(run_id),
    sortKeyValue: String(sort_key),
    conditions: Object.entries(fields).map(([propertyName, propertyValue]) => ({
      conditionType: CONDITION_TYPE.EQUALS,
      propertyName,
      propertyValue,
    })),
  };
}

/**
 * @param {Grant} grant - Exact approval.
 * @returns {Record<string, string>} - Immutable identity and mutable status.
 */
function active(grant) {
  return {
    ...key(grant, `node:${grant.nodeId}`),
    grant_id: grantId(grant),
    status: 'ACTIVE',
    deployment_id: grant.deploymentId,
    revision_id: grant.revisionId,
    activity_id: grant.activityId,
    worker_pin: grant.workerPin,
    coordinator_pin: grant.coordinatorPin,
    ...grant.required,
  };
}

/**
 * @param {Control} control - Control store handle.
 * @returns {Control} - Validated store handle.
 */
function validateControl(control) {
  if (
    !control ||
    typeof control !== 'object' ||
    Array.isArray(control) ||
    !control.db ||
    typeof control.db.get !== 'function' ||
    typeof control.db.transactionWrite !== 'function'
  ) {
    throw new TypeError(
      'Trusted node registry requires a transactional DB client.',
    );
  }
  if (typeof control.tableName !== 'string' || !control.tableName.trim()) {
    throw new TypeError('Trusted node registry requires a tableName.');
  }
  return { db: control.db, tableName: control.tableName.trim() };
}

/**
 * @param {Grant} grant - Pinned node.
 * @param {Authority} authority - Current operator.
 * @returns {import('../../storage/base.js').TransactionConditionCheck} - Epoch fence.
 */
function authorityCheck(grant, authority) {
  const token = assertCoordinatorAuthorityToken(authority);
  if (grant.appId !== token.appId)
    throw new Error('Node authority scope mismatch.');
  return createCoordinatorAuthorityFence(token);
}

/**
 * An operator enrolls a specific leaf certificate once, out of band. Neither
 * a tombstone nor the independent certificate reservation is ever recycled.
 * @param {Control} control - Same table as the ledger.
 * @returns {{enroll: (grant: Grant, authority: Authority) => Promise<void>, revoke: (grant: Grant, authority: Authority) => Promise<void>, inspect: (grant: Grant) => Promise<string>}} - Explicit node administration.
 */
export function createTrustedNodeRegistry(control) {
  const { db, tableName } = validateControl(control);
  return Object.freeze({
    /**
     * @param {Grant} value - Approved grant.
     * @param {Authority} authority - Current operator authority.
     */
    async enroll(value, authority) {
      const grant = validateGrant(value);
      const conditionChecks = [authorityCheck(grant, authority)];
      const deployment = {
        ...key(grant, 'deployment'),
        deployment_id: grant.deploymentId,
      };
      const enrollment = active(grant);
      const putRequests = [
        enrollment,
        {
          ...key(grant, `certificate:${grant.workerPin}`),
          grant_id: grantId(grant),
        },
      ].map((record) => ({ ...keys, record, conditions: absent }));
      // One ledger application lineage cannot be routed into a second deployment.
      if (await db.get(readKey(deployment, tableName))) {
        conditionChecks.push(check(deployment));
      } else {
        putRequests.push({ ...keys, record: deployment, conditions: absent });
      }
      await db.transactionWrite({ tableName, conditionChecks, putRequests });
    },
    /**
     * @param {Grant} value - Exact approval to retire.
     * @param {Authority} authority - Current operator authority.
     */
    async revoke(value, authority) {
      const grant = validateGrant(value);
      const record = active(grant);
      await db.transactionWrite({
        tableName,
        conditionChecks: [authorityCheck(grant, authority)],
        putRequests: [
          {
            ...keys,
            record: { ...record, status: 'REVOKED' },
            conditions: check(record).conditions,
          },
        ],
      });
    },
    /**
     * @param {Grant} value - Expected exact approval.
     * @returns {Promise<string>} - Strong enrollment state.
     */
    async inspect(value) {
      const grant = validateGrant(value);
      const record = active(grant);
      const observed = await db.get(readKey(record, tableName));
      if (!observed) return 'ABSENT';
      if (hasSameCanonicalJson(observed, record)) return 'ACTIVE';
      if (hasSameCanonicalJson(observed, { ...record, status: 'REVOKED' }))
        return 'REVOKED';
      throw new Error('Trusted node grant mismatch.');
    },
  });
}

/**
 * The admission generation fences new runs, not work already accepted. A
 * local pause must drain that work (ADR 0047), so its generation cannot be a
 * condition of an attempt which outlives it. Coordinator authority and the
 * attempt fences still bind every write. Do not place under a recovery close.
 * @param {Grant} grant - Exact approval.
 * @param {Barrier} barrier - Strongly observed admission state.
 */
export function assertPlacementAdmission(grant, barrier) {
  const pause = localPause(barrier);
  if (pause && pause.revisionId !== grant.revisionId)
    throw new Error('Trusted placement requires the paused local revision.');
  assertLocalAdmissionRevision(barrier, grant.revisionId);
}

/**
 * @param {Grant} grant - Exact approval.
 * @returns {import('../../storage/base.js').TransactionConditionCheck} - Extra dispatch fence.
 */
export function activeGrantCheck(grant) {
  return check(active(grant));
}

/**
 * @param {Grant} grant - Enrolled identity.
 * @param {Lease} lease - Exact assignment.
 * @param {string} status - CAS phase.
 * @returns {Record<string,string|number>} - Audit row.
 */
function leaseRecord(grant, lease, status) {
  return {
    ...key(grant, `dispatch:${lease.attemptId}`),
    grant_id: lease.grantId,
    assignment_id: lease.assignmentId,
    epoch: lease.authority.epoch,
    generation: lease.generation,
    status,
    lease_id: id('wtnl1', lease),
  };
}

/**
 * @param {Grant} grant - Validated approval.
 * @param {unknown} value - Candidate lease.
 * @returns {{lease: Lease, authority: Authority}} - Validated lease and authority token.
 */
function normalizeLease(grant, value) {
  const lease = /** @type {Lease} */ (
    cloneBoundedJsonObject(value, 16384, 'trusted lease')
  );
  assertExactKeys(
    lease,
    [
      'authority',
      'generation',
      'challenge',
      'grantId',
      'runId',
      'invocationId',
      'attemptId',
      'fencingToken',
      'assignmentId',
    ],
    'trusted lease',
  );
  assertWorkflowRunId(lease.runId);
  assertWorkflowInvocationId(lease.invocationId);
  assertDomainSeparatedSha256Id(lease.attemptId, 'wla');
  assertDomainSeparatedSha256Id(lease.assignmentId, 'wtna1');
  assertDomainSeparatedSha256Id(lease.fencingToken, 'wtnf1');
  assertPositiveSafeInteger(lease.generation, 'generation');
  const authority = assertCoordinatorAuthorityToken(lease.authority);
  if (
    lease.grantId !== grantId(grant) ||
    authority.appId !== grant.appId ||
    nodeAttemptToken(lease) !== lease.fencingToken ||
    !hasSameCanonicalJson(lease.authority, authority)
  ) {
    throw new TypeError('Invalid trusted node lease.');
  }
  return { lease, authority };
}

/**
 * @param {Grant} policy - Expected approval.
 * @param {Lease} value - Exact issued lease.
 * @returns {import('../../storage/base.js').TransactionConditionCheck} - Additional log and terminal fence.
 */
export function consumedLeaseCheck(policy, value) {
  const grant = validateGrant(policy);
  const { lease } = normalizeLease(grant, value);
  return check(leaseRecord(grant, lease, 'CONSUMED'));
}

/**
 * Only one consume can win, even after reconnect or a lost acknowledgement.
 * Both phases compare the live STARTED projection in the ledger transaction
 * domain. An epoch or generation number in a TLS message alone grants nothing.
 * @param {Control} control - Exact control domain.
 * @param {Grant} policy - Independently provisioned enrollment.
 * @param {Lease} value - Bounded dispatch coordinates.
 * @param {'issue'|'consume'} phase - Coordinator publication or node redemption.
 * @returns {Promise<string>} - Exact assignment acknowledgement after confirmed write.
 */
export async function advanceNodeLease(control, policy, value, phase) {
  const { db, tableName } = validateControl(control);
  const grant = validateGrant(policy);
  if (phase !== 'issue' && phase !== 'consume') {
    throw new TypeError('Invalid trusted node lease.');
  }
  const { lease, authority } = normalizeLease(grant, value);
  const issued = leaseRecord(grant, lease, 'ISSUED');
  const checks = [
    authorityCheck(grant, authority),
    activeGrantCheck(grant),
    check({
      run_id: lease.runId,
      sort_key: getAttemptProjectionSortKey(lease.attemptId),
      record_type: 'execution_ledger_attempt_projection',
      schema_version: EXECUTION_LEDGER_SCHEMA_VERSION,
      invocation_id: lease.invocationId,
      attempt_id: lease.attemptId,
      status: 'STARTED',
      generation: lease.generation,
      fencing_token: lease.fencingToken,
      coordinator_epoch: authority.epoch,
      revision_id: grant.revisionId,
    }),
  ];
  const put = {
    ...keys,
    record: phase === 'issue' ? issued : leaseRecord(grant, lease, 'CONSUMED'),
    conditions: phase === 'issue' ? absent : check(issued).conditions,
  };
  // Bind permission to enter the handler to the current generation, not
  // the one at dispatch. A same-revision local pause may race this write;
  // a recovery close must win. Never retry an ambiguous write or drop any
  // of the grant, attempt or one-use conditions when rechecking the barrier.
  const barriers = createCoordinatorQuiescenceBarrier({ db, tableName });
  const { appId } = grant;
  let barrier = await barriers.get({ appId });
  for (let retry = 0; ; retry++) {
    assertPlacementAdmission(grant, barrier);
    const fence = barrier
      ? createCoordinatorQuiescenceBarrierFence(barrier)
      : createCoordinatorQuiescenceAdmissionFence({ appId, barrier });
    try {
      await db.transactionWrite({
        tableName,
        conditionChecks: [...checks, fence],
        putRequests: [put],
      });
      return lease.assignmentId;
    } catch (error) {
      if (
        retry >= 2 ||
        !(error instanceof Error) ||
        error.name !== 'ConditionalCheckFailedException'
      )
        throw error;
      const current = await barriers.get({ appId });
      if (current?.version === barrier?.version) throw error;
      barrier = current;
    }
  }
}
