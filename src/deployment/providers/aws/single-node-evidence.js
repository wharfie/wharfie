/* eslint-disable jsdoc/valid-types, jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- This strict provider-evidence boundary keeps its exact normalized protocol beside the implementation. */

import { isIPv4 } from 'node:net';

import {
  compareCanonicalStrings,
  sortCanonicalJsonValue,
} from '../../../contracts/canonical-order.js';
import { getAwsSingleNodeDeploymentInventoryFilters } from './ownership.js';
import { isAwsInstanceNotFound } from './instance-not-found.js';
import {
  AWS_UNTRACKED_ID_LIMIT,
  createAwsSingleNodeRootInventory,
  isAwsSingleNodePossibleRoot,
  isAwsSingleNodeUnrelatedDataDisk,
} from './single-node-inventory.js';
import {
  AWS_SINGLE_NODE_SECURITY_GROUP_DESCRIPTION,
  createAwsSingleNodeResourceIdentity,
  createAwsSingleNodeRunInstancesClientToken,
} from './resource-identity.js';
import {
  AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION,
  AWS_SINGLE_NODE_ROOT_VOLUME_IOPS,
  AWS_SINGLE_NODE_ROOT_VOLUME_THROUGHPUT,
} from './single-node-requests.js';
import { validateAwsSingleNodeProvisioningIntent } from './single-node-provisioning-intent.js';

const MAX_PAGES = 16;
const MAX_RECORDS = 4096;
const READ_METHODS = Object.freeze([
  'describeSecurityGroups',
  'describeInstanceAttribute',
  'describeInstances',
  'describeVolumes',
  'describeInstanceCreditSpecifications',
]);
const SECURITY_GROUP_INPUT_KEYS = new Set([
  'intent',
  'storedResourceId',
  'api',
]);
const INSTANCE_INPUT_KEYS = new Set([
  'intent',
  'securityGroupId',
  'storedResourceId',
  'api',
]);
const ROOT_VOLUME_INPUT_KEYS = new Set([
  'intent',
  'instanceId',
  'rootVolumeId',
  'api',
]);
const ROOT_SLOT_INPUT_KEYS = new Set(['intent', 'api']);
const UNTRACKED_INPUT_KEYS = new Set(['intent', 'api', 'ids']);
const EXPIRED_INSTANCE_KEYS = new Set(['intent', 'instanceId', 'api']);
const IP_PERMISSION_KEYS = new Set([
  'IpProtocol',
  'FromPort',
  'ToPort',
  'UserIdGroupPairs',
  'IpRanges',
  'Ipv6Ranges',
  'PrefixListIds',
]);
const SECURITY_GROUP_ID_PATTERN = /^sg-[0-9a-f]{8,32}$/u;
const INSTANCE_ID_PATTERN = /^i-[0-9a-f]{8,32}$/u;
const VOLUME_ID_PATTERN = /^vol-[0-9a-f]{8,32}$/u;
const NETWORK_INTERFACE_ID_PATTERN = /^eni-[0-9a-f]{8,32}$/u;
const RESERVATION_ID_PATTERN = /^r-[0-9a-f]{8,32}$/u;
const ACCOUNT_ID_PATTERN = /^[0-9]{12}$/u;
const ACTIVE_INSTANCE_STATES = new Set([
  'pending',
  'running',
  'stopping',
  'stopped',
]);
const TERMINAL_INSTANCE_STATES = new Set(['shutting-down', 'terminated']);
const INSTANCE_ATTRIBUTE_VALUE_KEYS = new Set(['Value']);
const INSTANCE_ATTRIBUTE_SPECS = Object.freeze([
  Object.freeze({
    requestName: 'disableApiStop',
    responseKey: 'DisableApiStop',
    expectedValue: false,
  }),
  Object.freeze({
    requestName: 'disableApiTermination',
    responseKey: 'DisableApiTermination',
    expectedValue: false,
  }),
  Object.freeze({
    requestName: 'instanceInitiatedShutdownBehavior',
    responseKey: 'InstanceInitiatedShutdownBehavior',
    expectedValue: 'stop',
  }),
]);

/** A natural slot or stored identity belongs to an unexpected resource. */
export class AwsSingleNodeEvidenceConflictError extends Error {
  constructor() {
    super('AWS single-node resource ownership evidence conflicts.');
    this.name = 'AwsSingleNodeEvidenceConflictError';
    this.code = 'AWS_SINGLE_NODE_EVIDENCE_CONFLICT';
  }
}

/** A provider read failed before trustworthy evidence could be collected. */
export class AwsSingleNodeEvidenceTransientError extends Error {
  constructor() {
    super('AWS single-node resource evidence read failed.');
    this.name = 'AwsSingleNodeEvidenceTransientError';
    this.code = 'AWS_SINGLE_NODE_EVIDENCE_TRANSIENT';
  }
}

/** A provider response or local evidence envelope could not be normalized. */
export class AwsSingleNodeEvidenceUnknownError extends Error {
  constructor() {
    super('AWS single-node resource evidence is unknown.');
    this.name = 'AwsSingleNodeEvidenceUnknownError';
    this.code = 'AWS_SINGLE_NODE_EVIDENCE_UNKNOWN';
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** @param {any} value @returns {any} */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/**
 * @param {unknown} value
 * @param {Set<string>} expected
 * @returns {Record<string, any>}
 */
function exactDataObject(value, expected) {
  if (!isPlainObject(value)) throw new AwsSingleNodeEvidenceUnknownError();
  const object = /** @type {Record<string, any>} */ (value);
  const keys = Reflect.ownKeys(object);
  if (
    keys.length !== expected.size ||
    keys.some((key) => typeof key !== 'string' || !expected.has(key))
  ) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
  }
  return object;
}

/**
 * Project only owned read capabilities. Unknown mutation methods are never
 * inspected, retained, or made reachable as a receiver.
 * @param {unknown} value
 * @returns {Readonly<Record<string, Function>>}
 */
function snapshotReadApi(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  const object = /** @type {Record<string, any>} */ (value);
  /** @type {Record<string, Function>} */
  const result = {};
  for (const method of READ_METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(object, method);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value') ||
      typeof descriptor.value !== 'function'
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    result[method] = descriptor.value;
  }
  return Object.freeze(result);
}

/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @returns {string}
 */
function evidenceId(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @returns {string|null}
 */
function optionalStoredId(value, pattern) {
  if (value === null) return null;
  return evidenceId(value, pattern);
}

/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @returns {boolean}
 */
function isProviderId(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

/**
 * @param {Readonly<Record<string, Function>>} api
 * @param {string} method
 * @param {Readonly<Record<string, any>>} request
 * @returns {Promise<unknown>}
 */
async function read(api, method, request) {
  try {
    return await Reflect.apply(api[method], undefined, [request]);
  } catch {
    throw new AwsSingleNodeEvidenceTransientError();
  }
}

/**
 * @param {unknown} value
 * @param {string} recordsKey
 * @returns {{records: Record<string, any>[], nextToken: string|null}}
 */
function decodePage(value, recordsKey) {
  if (!isPlainObject(value) || !Array.isArray(value[recordsKey])) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  let nextToken = null;
  if (value.NextToken !== undefined && value.NextToken !== null) {
    if (
      typeof value.NextToken !== 'string' ||
      value.NextToken.length === 0 ||
      value.NextToken.length > 4096
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    nextToken = value.NextToken;
  }
  return { records: value[recordsKey], nextToken };
}

/** @typedef {(ids: readonly string[], source: string) => Promise<void>} ObserveCompute */
/** @typedef {{pages: number, records: number, roots: ReturnType<typeof createAwsSingleNodeRootInventory>, rootDevice?: string, availabilityZone?: string, pinnedVolumeIds?: readonly string[], observe?: ObserveCompute}} ReadBudget */

/**
 * @param {Readonly<Record<string, any>>} [intent]
 * @param {ObserveCompute} [observe]
 * @param {readonly string[]} [pinnedVolumeIds]
 * @returns {ReadBudget}
 */
function createReadBudget(intent, observe, pinnedVolumeIds) {
  const rootDevice = intent?.plan.providerSpec.image.rootDeviceName;
  return {
    pages: 0,
    records: 0,
    rootDevice,
    roots: createAwsSingleNodeRootInventory(rootDevice, MAX_RECORDS),
    availabilityZone: intent?.plan.providerSpec.subnet.availabilityZone,
    pinnedVolumeIds,
    observe,
  };
}

/**
 * Capture search constraints before decoding pagination, reservation, ownership
 * or attachment evidence. Even a rejected page may be the last place EC2
 * exposes a root ID. Only the normal, independent validators can prove ownership.
 * @param {unknown} response
 * @param {string} key
 * @param {ReadBudget} budget
 * @param {readonly string[]} [attachmentQuery]
 */
async function inventoryPage(response, key, budget, attachmentQuery) {
  if (
    budget.observe &&
    isPlainObject(response) &&
    Array.isArray(response[key])
  ) {
    // At most one ID of each kind can fill the launch pair. Keep enough
    // of each to trip the durable overflow stop even on an oversized page.
    const instances = new Set();
    const volumes = new Set();
    /** @param {unknown} id @param {RegExp} pattern */
    function add(id, pattern) {
      const ids = pattern === INSTANCE_ID_PATTERN ? instances : volumes;
      if (
        ids.size <= AWS_UNTRACKED_ID_LIMIT &&
        typeof id === 'string' &&
        pattern.test(id)
      )
        ids.add(id);
    }
    for (const entry of response[key]) {
      if (!isPlainObject(entry)) continue;
      if (key === 'Reservations' && Array.isArray(entry.Instances)) {
        for (const instance of entry.Instances) {
          if (!isPlainObject(instance)) continue;
          add(instance.InstanceId, INSTANCE_ID_PATTERN);
          budget.roots.observe(instance, (id) => add(id, VOLUME_ID_PATTERN));
        }
      } else if (key === 'Volumes') {
        // Exclude only from persistence. The original record still reaches
        // validation and blocks cleanup until the attachment disappears.
        if (
          attachmentQuery &&
          budget.rootDevice &&
          budget.availabilityZone &&
          isAwsSingleNodeUnrelatedDataDisk(entry, {
            instanceIds: attachmentQuery,
            rootDeviceName: budget.rootDevice,
            reportedRoots: budget.roots.reportedRoots,
            availabilityZone: budget.availabilityZone,
            pinnedVolumeIds: budget.pinnedVolumeIds ?? [],
          })
        )
          continue;
        add(entry.VolumeId, VOLUME_ID_PATTERN);
        if (Array.isArray(entry.Attachments)) {
          for (const attachment of entry.Attachments) {
            // A tagged root can be moved to a rescue host as a data disk.
            // Pin the disk, but only a possible root attachment can identify
            // a launch candidate. Validation still sees the original record.
            if (
              isAwsSingleNodePossibleRoot(attachment?.Device, budget.rootDevice)
            )
              add(attachment?.InstanceId, INSTANCE_ID_PATTERN);
            add(attachment?.VolumeId, VOLUME_ID_PATTERN);
          }
        }
      }
    }
    if (instances.size || volumes.size)
      await budget.observe(Object.freeze([...instances, ...volumes]), key);
  }
  return decodePage(response, key);
}

/**
 * @param {ReadBudget} budget
 * @param {number} recordCount
 */
function consumeBudget(budget, recordCount) {
  budget.pages += 1;
  budget.records += recordCount;
  if (budget.pages > MAX_PAGES || budget.records > MAX_RECORDS) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
}

/**
 * @param {Readonly<Record<string, Function>>} api
 * @param {string} method
 * @param {Readonly<Record<string, any>>} request
 * @param {string} recordsKey
 * @param {string} idKey
 * @param {RegExp} idPattern
 * @param {ReadBudget} budget
 * @param {(record: Record<string, any>) => Promise<void>} [onRecord]
 * @returns {Promise<Readonly<Record<string, any>[]>>}
 */
async function readAllFlat(
  api,
  method,
  request,
  recordsKey,
  idKey,
  idPattern,
  budget,
  onRecord,
) {
  /** @type {Record<string, any>[]} */
  const records = [];
  const seenIds = new Set();
  const seenTokens = new Set();
  let nextToken = null;
  while (budget.pages < MAX_PAGES) {
    const page = await inventoryPage(
      await read(
        api,
        method,
        deepFreeze({
          ...request,
          ...(nextToken === null ? {} : { NextToken: nextToken }),
        }),
      ),
      recordsKey,
      budget,
      request.Filters?.[0]?.Name === 'attachment.instance-id'
        ? request.Filters[0].Values
        : undefined,
    );
    consumeBudget(budget, page.records.length);
    for (const record of page.records) {
      if (!isPlainObject(record)) {
        throw new AwsSingleNodeEvidenceUnknownError();
      }
      const id = evidenceId(record[idKey], idPattern);
      if (seenIds.has(id)) throw new AwsSingleNodeEvidenceUnknownError();
      seenIds.add(id);
      if (onRecord) await onRecord(record);
      records.push(record);
    }
    if (page.nextToken === null) return Object.freeze(records);
    if (
      seenTokens.has(page.nextToken) ||
      page.nextToken === nextToken ||
      budget.pages === MAX_PAGES
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    seenTokens.add(page.nextToken);
    nextToken = page.nextToken;
  }
  throw new AwsSingleNodeEvidenceUnknownError();
}

/**
 * @param {Readonly<Record<string, Function>>} api
 * @param {Readonly<Record<string, any>>} request
 * @param {ReadBudget} budget
 * @param {(record: {reservation: Record<string, any>, instance: Record<string, any>}) => Promise<void>} [onRecord]
 * @returns {Promise<Readonly<Array<Readonly<{reservation: Record<string, any>, instance: Record<string, any>}>>>>}
 */
async function readAllInstances(api, request, budget, onRecord) {
  /** @type {Array<Readonly<{reservation: Record<string, any>, instance: Record<string, any>}>>} */
  const records = [];
  const seenIds = new Set();
  const seenReservationIds = new Set();
  const seenTokens = new Set();
  let nextToken = null;
  while (budget.pages < MAX_PAGES) {
    const page = await inventoryPage(
      await read(
        api,
        'describeInstances',
        deepFreeze({
          ...request,
          ...(nextToken === null ? {} : { NextToken: nextToken }),
        }),
      ),
      'Reservations',
      budget,
    );
    let instanceCount = 0;
    for (const reservation of page.records) {
      if (
        !isPlainObject(reservation) ||
        !Array.isArray(reservation.Instances) ||
        reservation.Instances.length === 0
      ) {
        throw new AwsSingleNodeEvidenceUnknownError();
      }
      const reservationId = evidenceId(
        reservation.ReservationId,
        RESERVATION_ID_PATTERN,
      );
      if (seenReservationIds.has(reservationId)) {
        throw new AwsSingleNodeEvidenceUnknownError();
      }
      seenReservationIds.add(reservationId);
      if (
        typeof reservation.OwnerId !== 'string' ||
        !ACCOUNT_ID_PATTERN.test(reservation.OwnerId)
      ) {
        throw new AwsSingleNodeEvidenceUnknownError();
      }
      instanceCount += reservation.Instances.length;
      for (const instance of reservation.Instances) {
        if (!isPlainObject(instance)) {
          throw new AwsSingleNodeEvidenceUnknownError();
        }
        const id = evidenceId(instance.InstanceId, INSTANCE_ID_PATTERN);
        if (seenIds.has(id)) throw new AwsSingleNodeEvidenceUnknownError();
        seenIds.add(id);
        const record = Object.freeze({ reservation, instance });
        if (onRecord) await onRecord(record);
        records.push(record);
      }
    }
    consumeBudget(budget, instanceCount);
    if (page.nextToken === null) return Object.freeze(records);
    if (
      seenTokens.has(page.nextToken) ||
      page.nextToken === nextToken ||
      budget.pages === MAX_PAGES
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    seenTokens.add(page.nextToken);
    nextToken = page.nextToken;
  }
  throw new AwsSingleNodeEvidenceUnknownError();
}

/**
 * Merge repeated cross-check reads by provider ID. Duplicates within one
 * paginator were already rejected.
 * @param {readonly (readonly Record<string, any>[])[]} batches
 * @param {string} idKey
 * @returns {Record<string, any>[]}
 */
function unionFlat(batches, idKey) {
  const records = new Map();
  for (const batch of batches) {
    for (const record of batch) {
      if (!records.has(record[idKey])) records.set(record[idKey], record);
    }
  }
  return [...records.values()];
}

/**
 * @param {unknown} actual
 * @param {readonly Readonly<{Key: string, Value: string}>[]} expected
 */
function assertExactOwnershipTags(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    throw new AwsSingleNodeEvidenceConflictError();
  }
  const tags = new Map();
  for (const tag of actual) {
    if (
      !isPlainObject(tag) ||
      typeof tag.Key !== 'string' ||
      typeof tag.Value !== 'string' ||
      tags.has(tag.Key)
    ) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
    tags.set(tag.Key, tag.Value);
  }
  for (const tag of expected) {
    if (tags.get(tag.Key) !== tag.Value) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
  }
}

/**
 * @param {unknown} value
 * @returns {Record<string, any>[]}
 */
function optionalArray(value) {
  return value === undefined ? [] : Array.isArray(value) ? value : [];
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isEmptyArrayOrMissing(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

/**
 * @param {Record<string, any>} value
 * @param {Readonly<Set<string>>} allowed
 * @returns {boolean}
 */
function hasOnlyOwnStringKeys(value, allowed) {
  return Reflect.ownKeys(value).every(
    (key) => typeof key === 'string' && allowed.has(key),
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function exactDefaultEgress(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  /** @type {string[]} */
  const ipv4 = [];
  /** @type {string[]} */
  const ipv6 = [];
  for (const permission of value) {
    if (
      !isPlainObject(permission) ||
      !hasOnlyOwnStringKeys(permission, IP_PERMISSION_KEYS) ||
      permission.IpProtocol !== '-1' ||
      permission.FromPort !== undefined ||
      permission.ToPort !== undefined ||
      !isEmptyArrayOrMissing(permission.UserIdGroupPairs) ||
      !isEmptyArrayOrMissing(permission.PrefixListIds)
    ) {
      return false;
    }
    const ipv4Ranges = optionalArray(permission.IpRanges);
    const ipv6Ranges = optionalArray(permission.Ipv6Ranges);
    if (ipv4Ranges.length + ipv6Ranges.length === 0) return false;
    for (const range of ipv4Ranges) {
      if (
        !isPlainObject(range) ||
        Reflect.ownKeys(range).length !== 1 ||
        range.CidrIp !== '0.0.0.0/0'
      ) {
        return false;
      }
      ipv4.push(range.CidrIp);
    }
    for (const range of ipv6Ranges) {
      if (
        !isPlainObject(range) ||
        Reflect.ownKeys(range).length !== 1 ||
        range.CidrIpv6 !== '::/0'
      ) {
        return false;
      }
      ipv6.push(range.CidrIpv6);
    }
  }
  return (
    ipv4.length === 1 &&
    ipv4[0] === '0.0.0.0/0' &&
    (ipv6.length === 0 || (ipv6.length === 1 && ipv6[0] === '::/0'))
  );
}

/**
 * @param {unknown} value
 * @param {readonly string[]} expected
 * @returns {{conflict: boolean, missingIpv4: string[]}}
 */
function inspectIngress(value, expected) {
  if (value === undefined) {
    return { conflict: false, missingIpv4: [...expected] };
  }
  if (!Array.isArray(value)) {
    return { conflict: true, missingIpv4: [...expected] };
  }
  const observed = new Set();
  let conflict = false;
  for (const permission of value) {
    if (
      !isPlainObject(permission) ||
      !hasOnlyOwnStringKeys(permission, IP_PERMISSION_KEYS) ||
      permission.IpProtocol !== 'tcp' ||
      permission.FromPort !== 22 ||
      permission.ToPort !== 22 ||
      !isEmptyArrayOrMissing(permission.UserIdGroupPairs) ||
      !isEmptyArrayOrMissing(permission.PrefixListIds) ||
      !isEmptyArrayOrMissing(permission.Ipv6Ranges)
    ) {
      conflict = true;
      continue;
    }
    const ranges = optionalArray(permission.IpRanges);
    if (ranges.length === 0) conflict = true;
    for (const range of ranges) {
      if (
        !isPlainObject(range) ||
        Reflect.ownKeys(range).length !== 1 ||
        typeof range.CidrIp !== 'string' ||
        !expected.includes(range.CidrIp) ||
        observed.has(range.CidrIp)
      ) {
        conflict = true;
        continue;
      }
      observed.add(range.CidrIp);
    }
  }
  return {
    conflict,
    missingIpv4: expected
      .filter((cidr) => !observed.has(cidr))
      .sort(compareCanonicalStrings),
  };
}

/**
 * @param {Record<string, any>} group
 * @param {Readonly<Record<string, any>>} intent
 * @param {Readonly<Record<string, any>>} identity
 * @param {string|null} storedId
 */
function assertSecurityGroupIdentity(group, intent, identity, storedId) {
  const spec = intent.plan.providerSpec;
  const id = evidenceId(group.GroupId, SECURITY_GROUP_ID_PATTERN);
  if (
    (storedId !== null && id !== storedId) ||
    group.OwnerId !== spec.providerScope.accountId ||
    group.VpcId !== spec.vpc.vpcId ||
    group.GroupName !== identity.name
  ) {
    throw new AwsSingleNodeEvidenceConflictError();
  }
  assertExactOwnershipTags(group.Tags, identity.tags);
}

/**
 * @param {Readonly<Record<string, any>>} intent
 * @param {string|null} storedId
 * @param {Readonly<Record<string, Function>>} api
 */
async function inspectSecurityGroupInternal(intent, storedId, api) {
  const identity = createAwsSingleNodeResourceIdentity(intent, 'securityGroup');
  const budget = createReadBudget();
  const natural = await readAllFlat(
    api,
    'describeSecurityGroups',
    {
      Filters: [
        { Name: 'group-name', Values: [identity.name] },
        { Name: 'vpc-id', Values: [intent.plan.providerSpec.vpc.vpcId] },
      ],
      MaxResults: 1000,
    },
    'SecurityGroups',
    'GroupId',
    SECURITY_GROUP_ID_PATTERN,
    budget,
  );
  const stored =
    storedId === null
      ? []
      : await readAllFlat(
          api,
          'describeSecurityGroups',
          {
            Filters: [{ Name: 'group-id', Values: [storedId] }],
            MaxResults: 1000,
          },
          'SecurityGroups',
          'GroupId',
          SECURITY_GROUP_ID_PATTERN,
          budget,
        );
  for (const group of [...natural, ...stored]) {
    assertSecurityGroupIdentity(group, intent, identity, storedId);
  }
  const groups = unionFlat([natural, stored], 'GroupId');
  if (groups.length > 1) throw new AwsSingleNodeEvidenceConflictError();
  const expectedIpv4 = [...intent.plan.desired.intent.access.allowedIpv4].sort(
    compareCanonicalStrings,
  );
  if (groups.length === 0) {
    return deepFreeze(
      sortCanonicalJsonValue({
        status: 'absent',
        ownershipStatus: 'absent',
        specStatus: 'absent',
        securityGroupId: null,
        missingIpv4: expectedIpv4,
      }),
    );
  }
  const group = groups[0];
  const ingress = inspectIngress(group.IpPermissions, expectedIpv4);
  const specConflict =
    group.Description !== AWS_SINGLE_NODE_SECURITY_GROUP_DESCRIPTION ||
    !exactDefaultEgress(group.IpPermissionsEgress) ||
    ingress.conflict;
  return deepFreeze(
    sortCanonicalJsonValue({
      status: 'present',
      ownershipStatus: 'owned',
      specStatus: specConflict
        ? 'conflict'
        : ingress.missingIpv4.length > 0
          ? 'incomplete'
          : 'exact',
      securityGroupId: group.GroupId,
      missingIpv4: ingress.missingIpv4,
    }),
  );
}

/**
 * Inspect one deterministic security-group slot without retaining provider
 * blobs or mutation capabilities.
 * @param {unknown} value
 * @returns {Promise<Readonly<Record<string, any>>>}
 */
export async function inspectAwsSingleNodeSecurityGroup(value) {
  try {
    const input = exactDataObject(value, SECURITY_GROUP_INPUT_KEYS);
    const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
    return await inspectSecurityGroupInternal(
      intent,
      optionalStoredId(input.storedResourceId, SECURITY_GROUP_ID_PATTERN),
      snapshotReadApi(input.api),
    );
  } catch (error) {
    if (
      error instanceof AwsSingleNodeEvidenceConflictError ||
      error instanceof AwsSingleNodeEvidenceTransientError ||
      error instanceof AwsSingleNodeEvidenceUnknownError
    ) {
      throw error;
    }
    throw new AwsSingleNodeEvidenceUnknownError();
  }
}

/**
 * @param {Record<string, any>} instance
 * @param {string} expectedGroupId
 * @param {string} expectedGroupName
 * @returns {boolean}
 */
function exactSecurityGroups(instance, expectedGroupId, expectedGroupName) {
  if (!Array.isArray(instance.SecurityGroups)) return false;
  return (
    instance.SecurityGroups.length === 1 &&
    isPlainObject(instance.SecurityGroups[0]) &&
    instance.SecurityGroups[0].GroupId === expectedGroupId &&
    instance.SecurityGroups[0].GroupName === expectedGroupName
  );
}

/**
 * EC2 may strip network and device fields only after termination. With
 * neither network ID left, require the full immutable device identity.
 * @param {Record<string, any>} instance
 * @param {Readonly<Record<string, any>>} spec
 */
function matchesLaunchIdentity(instance, spec) {
  if (!isPlainObject(instance.State)) return false;
  const { Name: state, Code: code } = instance.State;
  const terminated = state === 'terminated';
  const canOmitDevice =
    terminated &&
    (instance.SubnetId !== undefined || instance.VpcId !== undefined);
  return (
    (ACTIVE_INSTANCE_STATES.has(state) ||
      TERMINAL_INSTANCE_STATES.has(state)) &&
    (!terminated ||
      code === undefined ||
      (Number.isSafeInteger(code) &&
        code >= 0 &&
        code <= 65535 &&
        code % 256 === 48)) &&
    instance.ImageId === spec.image.imageId &&
    instance.Placement?.AvailabilityZone === spec.subnet.availabilityZone &&
    (instance.VpcId === spec.vpc.vpcId ||
      (terminated && instance.VpcId === undefined)) &&
    (instance.Architecture === 'x86_64' ||
      (canOmitDevice && instance.Architecture === undefined)) &&
    (instance.RootDeviceType === 'ebs' ||
      (canOmitDevice && instance.RootDeviceType === undefined)) &&
    (instance.RootDeviceName === spec.image.rootDeviceName ||
      (canOmitDevice && instance.RootDeviceName === undefined))
  );
}

/**
 * @param {Record<string, any>} record
 * @param {Readonly<Record<string, any>>} intent
 * @param {Readonly<Record<string, any>>} identity
 * @param {string} expectedClientToken
 * @param {string|null} storedId
 */
function assertInstanceIdentity(
  record,
  intent,
  identity,
  expectedClientToken,
  storedId,
) {
  const instance = record.instance;
  const spec = intent.plan.providerSpec;
  const id = evidenceId(instance.InstanceId, INSTANCE_ID_PATTERN);
  const state = isPlainObject(instance.State) ? instance.State.Name : null;
  const terminal =
    typeof state === 'string' && TERMINAL_INSTANCE_STATES.has(state);
  if (
    (storedId !== null && id !== storedId) ||
    record.reservation.OwnerId !== spec.providerScope.accountId ||
    instance.ClientToken !== expectedClientToken ||
    (instance.RootDeviceName !== undefined &&
      instance.RootDeviceName !== spec.image.rootDeviceName) ||
    (instance.SubnetId !== spec.subnet.subnetId &&
      !(terminal && instance.SubnetId === undefined))
  ) {
    throw new AwsSingleNodeEvidenceConflictError();
  }
  const tags = instance.Tags === undefined ? [] : instance.Tags;
  if (
    state === 'terminated' &&
    Array.isArray(tags) &&
    tags.length < identity.tags.length
  ) {
    // EC2 sheds tags on terminated instances. Accept only an exact subset
    // with independent launch identity; never extend this exception to a
    // live instance, a shutting-down instance or the volume it once mapped.
    if (!matchesLaunchIdentity(instance, spec)) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
    const keys = new Set(tags.map((tag) => tag?.Key));
    assertExactOwnershipTags(
      tags,
      identity.tags.filter((/** @type {{Key: string}} */ tag) =>
        keys.has(tag.Key),
      ),
    );
  } else {
    assertExactOwnershipTags(tags, identity.tags);
  }
}

/**
 * @param {Record<string, any>} instance
 * @returns {{conflict: boolean, incomplete: boolean}}
 */
function inspectMetadata(instance) {
  if (!isPlainObject(instance.MetadataOptions)) {
    return { conflict: false, incomplete: true };
  }
  const metadata = instance.MetadataOptions;
  const conflict =
    metadata.HttpEndpoint !== 'enabled' ||
    metadata.HttpTokens !== 'required' ||
    metadata.HttpPutResponseHopLimit !== 1 ||
    metadata.HttpProtocolIpv6 !== 'disabled' ||
    metadata.InstanceMetadataTags !== 'disabled' ||
    !['pending', 'applied'].includes(metadata.State);
  return {
    conflict,
    incomplete: !conflict && metadata.State === 'pending',
  };
}

/**
 * RunInstances creates only the primary interface. Other interfaces are
 * spec drift only if termination is known to leave them intact. EC2 does
 * not guarantee that the primary interface comes first in the list.
 * @param {Record<string, any>} instance
 * @returns {Record<string, any>}
 */
function livePrimaryInterface(instance) {
  const interfaces = instance.NetworkInterfaces;
  if (!Array.isArray(interfaces) || interfaces.length === 0) {
    if (instance.State?.Name === 'pending')
      throw new AwsSingleNodeEvidenceTransientError();
    throw new AwsSingleNodeEvidenceConflictError();
  }
  let primary;
  const ids = new Set();
  for (const network of interfaces) {
    const id = network?.NetworkInterfaceId;
    const attachment = network?.Attachment;
    const index = attachment?.DeviceIndex;
    if (
      !isPlainObject(network) ||
      !isPlainObject(attachment) ||
      !isProviderId(id, NETWORK_INTERFACE_ID_PATTERN) ||
      ids.has(id) ||
      !Number.isSafeInteger(index) ||
      index < 0
    ) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
    ids.add(id);
    if (index === 0) {
      if (
        primary ||
        (attachment.NetworkCardIndex !== undefined &&
          attachment.NetworkCardIndex !== 0)
      ) {
        throw new AwsSingleNodeEvidenceConflictError();
      }
      primary = network;
    } else if (attachment.DeleteOnTermination !== false) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
  }
  if (!primary) throw new AwsSingleNodeEvidenceConflictError();
  return primary;
}

/**
 * EC2 can strip the primary during shutdown while a secondary is still
 * visible. Only an explicit primary slot supplies identity or IP evidence.
 * @param {Record<string, any>} instance
 * @returns {Record<string, any>|undefined}
 */
function terminalPrimaryInterface(instance) {
  const interfaces = instance.NetworkInterfaces;
  if (interfaces === undefined || interfaces === null) return undefined;
  if (!Array.isArray(interfaces))
    throw new AwsSingleNodeEvidenceConflictError();
  let primary;
  for (const network of interfaces) {
    const attachment = network?.Attachment;
    if (
      attachment?.DeviceIndex !== 0 ||
      (attachment.NetworkCardIndex !== undefined &&
        attachment.NetworkCardIndex !== 0)
    ) {
      continue;
    }
    if (primary) throw new AwsSingleNodeEvidenceConflictError();
    primary = network;
  }
  return primary;
}

/**
 * @param {Record<string, any>} instance
 * @param {Readonly<Record<string, any>>} spec
 * @param {string} securityGroupId
 * @param {string} securityGroupName
 * @param {boolean} terminal
 * @returns {{conflict: boolean, incomplete: boolean, publicIpv4: string|null}}
 */
function inspectPrimaryNetworkInterface(
  instance,
  spec,
  securityGroupId,
  securityGroupName,
  terminal,
) {
  if (
    !Array.isArray(instance.NetworkInterfaces) ||
    instance.NetworkInterfaces.length === 0
  ) {
    return { conflict: false, incomplete: true, publicIpv4: null };
  }
  if (instance.NetworkInterfaces.length !== 1) {
    return { conflict: true, incomplete: false, publicIpv4: null };
  }
  const networkInterface = terminal
    ? terminalPrimaryInterface(instance)
    : instance.NetworkInterfaces[0];
  if (
    !isPlainObject(networkInterface) ||
    !isProviderId(
      networkInterface.NetworkInterfaceId,
      NETWORK_INTERFACE_ID_PATTERN,
    ) ||
    !isPlainObject(networkInterface.Attachment)
  ) {
    return { conflict: true, incomplete: false, publicIpv4: null };
  }
  const attachment = networkInterface.Attachment;
  let conflict =
    networkInterface.Description !==
      AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION ||
    networkInterface.InterfaceType !== 'interface' ||
    networkInterface.SubnetId !== spec.subnet.subnetId ||
    networkInterface.VpcId !== spec.vpc.vpcId ||
    attachment.DeviceIndex !== 0 ||
    attachment.NetworkCardIndex !== 0 ||
    attachment.DeleteOnTermination !== true ||
    !['attaching', 'attached'].includes(attachment.Status) ||
    !exactSecurityGroups(
      { SecurityGroups: networkInterface.Groups },
      securityGroupId,
      securityGroupName,
    ) ||
    !isEmptyArrayOrMissing(networkInterface.Ipv6Addresses) ||
    networkInterface.Ipv6Native === true;
  let incomplete = attachment.Status === 'attaching';
  let eniPublic = null;
  if (networkInterface.Association === undefined) {
    incomplete = true;
  } else if (
    !isPlainObject(networkInterface.Association) ||
    !isIPv4(networkInterface.Association.PublicIp)
  ) {
    conflict = true;
  } else {
    eniPublic = networkInterface.Association.PublicIp;
  }
  let topPublic = null;
  if (instance.PublicIpAddress === undefined) {
    incomplete = true;
  } else if (!isIPv4(instance.PublicIpAddress)) {
    conflict = true;
  } else {
    topPublic = instance.PublicIpAddress;
  }
  if (eniPublic !== null && topPublic !== null && eniPublic !== topPublic) {
    conflict = true;
  }
  if (terminal && eniPublic === null && topPublic === null) {
    incomplete = true;
  }
  return {
    conflict,
    incomplete,
    publicIpv4: eniPublic ?? topPublic,
  };
}

/**
 * @param {Record<string, any>} instance
 * @param {Readonly<Record<string, any>>} spec
 * @returns {{conflict: boolean, incomplete: boolean, rootVolumeId: string|null}}
 */
function inspectRootMapping(instance, spec) {
  const mappings = instance.BlockDeviceMappings;
  if (isEmptyArrayOrMissing(mappings)) {
    return { conflict: false, incomplete: true, rootVolumeId: null };
  }
  // Additional EBS devices are spec drift, never candidates for the root.
  // Distinguish a stripped list from ambiguous or contradictory evidence.
  if (!Array.isArray(mappings)) throw new AwsSingleNodeEvidenceConflictError();
  const devices = new Set();
  const volumes = new Set();
  let mapping;
  for (const entry of mappings) {
    if (
      !isPlainObject(entry) ||
      typeof entry.DeviceName !== 'string' ||
      !entry.DeviceName ||
      devices.has(entry.DeviceName) ||
      !isPlainObject(entry.Ebs) ||
      !isProviderId(entry.Ebs.VolumeId, VOLUME_ID_PATTERN) ||
      volumes.has(entry.Ebs.VolumeId)
    ) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
    devices.add(entry.DeviceName);
    volumes.add(entry.Ebs.VolumeId);
    if (entry.DeviceName === spec.image.rootDeviceName) {
      mapping = entry;
    } else if (
      !TERMINAL_INSTANCE_STATES.has(instance.State?.Name) &&
      entry.Ebs.DeleteOnTermination !== false
    ) {
      // Terminating this instance could delete a disk we do not own.
      throw new AwsSingleNodeEvidenceConflictError();
    }
  }
  if (!mapping) throw new AwsSingleNodeEvidenceConflictError();
  return {
    conflict:
      mappings.length !== 1 ||
      mapping.Ebs.DeleteOnTermination !== true ||
      !['attaching', 'attached'].includes(mapping.Ebs.Status),
    incomplete: mapping.Ebs.Status === 'attaching',
    rootVolumeId: mapping.Ebs.VolumeId,
  };
}

/**
 * @param {Record<string, any>} instance
 * @param {Readonly<Record<string, any>>} spec
 * @returns {boolean}
 */
function exactInstanceFixedSpec(instance, spec) {
  return (
    instance.ImageId === spec.image.imageId &&
    instance.InstanceType === spec.instanceType &&
    instance.VpcId === spec.vpc.vpcId &&
    instance.Architecture === 'x86_64' &&
    instance.RootDeviceType === 'ebs' &&
    instance.RootDeviceName === spec.image.rootDeviceName &&
    instance.VirtualizationType === 'hvm' &&
    instance.EnaSupport === true &&
    instance.EbsOptimized === true &&
    isPlainObject(instance.Monitoring) &&
    instance.Monitoring.State === 'disabled' &&
    isPlainObject(instance.HibernationOptions) &&
    instance.HibernationOptions.Configured === false &&
    isPlainObject(instance.EnclaveOptions) &&
    instance.EnclaveOptions.Enabled === false &&
    instance.IamInstanceProfile === undefined &&
    instance.KeyName === undefined &&
    instance.SpotInstanceRequestId === undefined &&
    instance.InstanceLifecycle === undefined &&
    isPlainObject(instance.Placement) &&
    instance.Placement.AvailabilityZone === spec.subnet.availabilityZone &&
    instance.Placement.Tenancy === 'default'
  );
}

/**
 * Decode three non-listable launch attributes through their only supported
 * EC2 read boundary. Successful SDK outputs contain the selected attribute,
 * the instance ID, and optional Smithy metadata.
 * @param {Readonly<Record<string, Function>>} api
 * @param {string} instanceId
 * @param {ReadBudget} budget
 * @returns {Promise<{conflict: boolean, incomplete: boolean}>}
 */
async function inspectInstanceAttributes(api, instanceId, budget) {
  let conflict = false;
  for (const spec of INSTANCE_ATTRIBUTE_SPECS) {
    if (budget.pages >= MAX_PAGES) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    const response = await read(
      api,
      'describeInstanceAttribute',
      deepFreeze({
        InstanceId: instanceId,
        Attribute: spec.requestName,
      }),
    );
    consumeBudget(budget, 1);
    if (!isPlainObject(response)) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    const keys = Reflect.ownKeys(response);
    if (
      keys.length < 2 ||
      keys.length > 3 ||
      !Object.hasOwn(response, 'InstanceId') ||
      !Object.hasOwn(response, spec.responseKey) ||
      keys.some(
        (key) =>
          typeof key !== 'string' ||
          !['$metadata', 'InstanceId', spec.responseKey].includes(key),
      )
    ) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(response, key);
      if (
        !descriptor ||
        !descriptor.enumerable ||
        !Object.hasOwn(descriptor, 'value')
      ) {
        throw new AwsSingleNodeEvidenceUnknownError();
      }
    }
    const attribute = exactDataObject(
      response[spec.responseKey],
      INSTANCE_ATTRIBUTE_VALUE_KEYS,
    );
    conflict ||=
      response.InstanceId !== instanceId ||
      attribute.Value !== spec.expectedValue;
  }
  return { conflict, incomplete: false };
}

/**
 * @param {Readonly<Record<string, Function>>} api
 * @param {string} instanceId
 * @param {ReadBudget} budget
 * @returns {Promise<'exact'|'incomplete'|'conflict'>}
 */
async function inspectCpuCredits(api, instanceId, budget) {
  if (budget.pages >= MAX_PAGES) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  const page = decodePage(
    await read(
      api,
      'describeInstanceCreditSpecifications',
      deepFreeze({ InstanceIds: [instanceId] }),
    ),
    'InstanceCreditSpecifications',
  );
  consumeBudget(budget, page.records.length);
  if (page.nextToken !== null) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  const seenIds = new Set();
  for (const record of page.records) {
    if (!isPlainObject(record)) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    const id = evidenceId(record.InstanceId, INSTANCE_ID_PATTERN);
    if (seenIds.has(id)) {
      throw new AwsSingleNodeEvidenceUnknownError();
    }
    seenIds.add(id);
  }
  const records = page.records;
  if (records.length === 0) return 'incomplete';
  if (records.length !== 1 || records[0].InstanceId !== instanceId) {
    return 'conflict';
  }
  return records[0].CpuCredits === 'standard' ? 'exact' : 'conflict';
}

/**
 * @param {Readonly<Record<string, any>>} intent
 * @param {string} securityGroupId
 * @param {string|null} storedId
 * @param {Readonly<Record<string, Function>>} api
 * @param {ObserveCompute} [observe]
 * @param {(id:string) => Promise<void>} [verified]
 */
async function inspectInstanceInternal(
  intent,
  securityGroupId,
  storedId,
  api,
  observe,
  verified,
) {
  const identity = createAwsSingleNodeResourceIdentity(intent, 'instance');
  const securityGroupIdentity = createAwsSingleNodeResourceIdentity(
    intent,
    'securityGroup',
  );
  const clientToken = createAwsSingleNodeRunInstancesClientToken(intent);
  const spec = intent.plan.providerSpec;
  const budget = createReadBudget(intent, observe);
  const publicAddresses = new Set();
  const interfaceIds = new Set();
  // EC2 can strip the subnet from a terminated instance. Discover by token
  // across the region and check subnet, account, state and tags locally.
  /** @param {string|null} id */
  async function readPair(id) {
    /** @param {{instance: Record<string, any>, reservation: Record<string, any>}} record */
    async function validate(record) {
      assertInstanceIdentity(record, intent, identity, clientToken, id);
      const { instance } = record;
      inspectRootMapping(instance, spec);
      // Validate each projection before a later page or filter can fail.
      // Never select one of two different SSH endpoints.
      const primary = TERMINAL_INSTANCE_STATES.has(instance.State?.Name)
        ? terminalPrimaryInterface(instance)
        : livePrimaryInterface(instance);
      for (const address of [
        instance.PublicIpAddress,
        primary?.Association?.PublicIp,
      ]) {
        if (typeof address === 'string' && isIPv4(address))
          publicAddresses.add(address);
      }
      const primaryId = primary?.NetworkInterfaceId;
      if (isProviderId(primaryId, NETWORK_INTERFACE_ID_PATTERN))
        interfaceIds.add(primaryId);
      if (publicAddresses.size > 1 || interfaceIds.size > 1)
        throw new AwsSingleNodeEvidenceConflictError();
      // A later page, filter or attribute may fail. Only a checked launch
      // identity, never the raw inventory callback, is eligible for expiry.
      if (matchesLaunchIdentity(instance, spec))
        await verified?.(instance.InstanceId);
    }
    const natural = await readAllInstances(
      api,
      {
        Filters: [{ Name: 'client-token', Values: [clientToken] }],
        MaxResults: 1000,
      },
      budget,
      validate,
    );
    const stored = await readAllInstances(
      api,
      {
        Filters:
          id === null
            ? ownershipFilters(identity)
            : [{ Name: 'instance-id', Values: [id] }],
        MaxResults: 1000,
      },
      budget,
      validate,
    );
    const pair = [...natural, ...stored];
    return pair.map((record) => {
      const { instance } = record;
      if (instance.InstanceId !== pair[0].instance.InstanceId)
        throw new AwsSingleNodeEvidenceConflictError();
      const network = inspectPrimaryNetworkInterface(
        instance,
        spec,
        securityGroupId,
        securityGroupIdentity.name,
        TERMINAL_INSTANCE_STATES.has(instance.State?.Name),
      );
      const metadata = inspectMetadata(instance);
      const root = inspectRootMapping(instance, spec);
      return {
        instance,
        network,
        root,
        conflict:
          network.conflict ||
          metadata.conflict ||
          root.conflict ||
          !exactInstanceFixedSpec(instance, spec) ||
          !exactSecurityGroups(
            instance,
            securityGroupId,
            securityGroupIdentity.name,
          ),
        incomplete:
          network.incomplete || metadata.incomplete || root.incomplete,
      };
    });
  }
  let observations = await readPair(storedId);
  if (observations.length === 0) {
    return deepFreeze(
      sortCanonicalJsonValue({
        status: 'absent',
        ownershipStatus: 'absent',
        specStatus: 'absent',
        instanceId: null,
        instanceState: null,
        rootVolumeId: null,
        publicIpv4: null,
      }),
    );
  }
  /** @type {string|null} */
  let priorRoot = null;
  if (observations.length === 2) {
    const [before, after] = observations;
    const firstState = before.instance.State?.Name;
    const secondState = after.instance.State?.Name;
    const states = [firstState, secondState];
    if (
      states.some((state) => ACTIVE_INSTANCE_STATES.has(state)) &&
      states.some((state) => TERMINAL_INSTANCE_STATES.has(state)) &&
      before.root.rootVolumeId !== null &&
      before.root.rootVolumeId === after.root.rootVolumeId
    ) {
      // EC2 can project the accepted termination at different times. This
      // pair is neither permission to terminate again nor proof of absence.
      throw new AwsSingleNodeEvidenceTransientError();
    }
    const shutdown = states.every((state) =>
      TERMINAL_INSTANCE_STATES.has(state),
    );
    const launch = states.every((state) =>
      ['pending', 'running'].includes(state),
    );
    if (shutdown || launch) {
      const firstId = before.root.rootVolumeId;
      const secondId = after.root.rootVolumeId;
      if (firstId && secondId && firstId !== secondId)
        throw new AwsSingleNodeEvidenceConflictError();
      if (firstState !== secondState || firstId !== secondId) {
        // The mapping can appear during launch or disappear during shutdown.
        // Confirm once within the same page budget. Never retry away live
        // evidence in a mixed live/terminal pair or forget a known ID.
        priorRoot = firstId ?? secondId;
        observations = await readPair(before.instance.InstanceId);
        if (
          !observations.length ||
          observations.some(({ instance, root }) => {
            const state = instance.State?.Name;
            if (shutdown)
              return (
                !TERMINAL_INSTANCE_STATES.has(state) ||
                (states.includes('terminated') && state !== 'terminated')
              );
            return (
              !['pending', 'running'].includes(state) ||
              (priorRoot !== null && root.rootVolumeId !== priorRoot)
            );
          })
        ) {
          throw new AwsSingleNodeEvidenceConflictError();
        }
      }
    }
  }
  const { instance, network, root } = observations[0];
  const state =
    isPlainObject(instance.State) && typeof instance.State.Name === 'string'
      ? instance.State.Name
      : null;
  if (state === null) throw new AwsSingleNodeEvidenceUnknownError();
  const knownState =
    ACTIVE_INSTANCE_STATES.has(state) || TERMINAL_INSTANCE_STATES.has(state);
  const terminal = TERMINAL_INSTANCE_STATES.has(state);
  for (const { instance: candidate, root: other } of observations.slice(1)) {
    const candidateState = candidate.State?.Name;
    if (candidateState !== state || root.rootVolumeId !== other.rootVolumeId) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
  }
  if (priorRoot && root.rootVolumeId && priorRoot !== root.rootVolumeId) {
    throw new AwsSingleNodeEvidenceConflictError();
  }
  const attributes = terminal
    ? { conflict: false, incomplete: true }
    : await inspectInstanceAttributes(api, instance.InstanceId, budget);
  const credit = terminal
    ? 'incomplete'
    : await inspectCpuCredits(api, instance.InstanceId, budget);
  const conflict =
    !knownState ||
    ['stopping', 'stopped'].includes(state) ||
    observations.some((entry) => entry.conflict) ||
    attributes.conflict ||
    credit === 'conflict';
  const incomplete =
    state === 'pending' ||
    observations.some((entry) => entry.incomplete) ||
    attributes.incomplete ||
    credit === 'incomplete';
  const specStatus = conflict
    ? 'conflict'
    : incomplete
      ? 'incomplete'
      : 'exact';
  const status = terminal
    ? 'terminal'
    : state === 'pending' || specStatus === 'incomplete'
      ? 'settling'
      : 'present';
  return deepFreeze(
    sortCanonicalJsonValue({
      status,
      ownershipStatus: 'owned',
      specStatus,
      instanceId: instance.InstanceId,
      instanceState: knownState ? state : 'unknown',
      rootVolumeId: root.rootVolumeId ?? priorRoot,
      publicIpv4: network.publicIpv4,
    }),
  );
}

/**
 * Inspect one deterministic RunInstances slot and its independently read CPU
 * credit setting.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 * @param {(id:string) => Promise<void>} [verified]
 * @returns {Promise<Readonly<Record<string, any>>>}
 */
export async function inspectAwsSingleNodeInstance(value, observe, verified) {
  try {
    const input = exactDataObject(value, INSTANCE_INPUT_KEYS);
    const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
    return await inspectInstanceInternal(
      intent,
      evidenceId(input.securityGroupId, SECURITY_GROUP_ID_PATTERN),
      optionalStoredId(input.storedResourceId, INSTANCE_ID_PATTERN),
      snapshotReadApi(input.api),
      observe,
      verified,
    );
  } catch (error) {
    if (
      error instanceof AwsSingleNodeEvidenceConflictError ||
      error instanceof AwsSingleNodeEvidenceTransientError ||
      error instanceof AwsSingleNodeEvidenceUnknownError
    ) {
      throw error;
    }
    throw new AwsSingleNodeEvidenceUnknownError();
  }
}

/**
 * @param {Record<string, any>} attachment
 * @param {string} instanceId
 * @param {string} volumeId
 * @param {string} deviceName
 * @returns {{conflict: boolean, incomplete: boolean, expected: boolean}}
 */
function inspectVolumeAttachment(attachment, instanceId, volumeId, deviceName) {
  if (!isPlainObject(attachment)) {
    return { conflict: true, incomplete: false, expected: false };
  }
  const state = attachment.State;
  const expected =
    attachment.InstanceId === instanceId &&
    attachment.VolumeId === volumeId &&
    attachment.Device === deviceName &&
    ['attaching', 'attached', 'detaching'].includes(state);
  return {
    conflict: !expected || attachment.DeleteOnTermination !== true,
    incomplete: state === 'attaching' || state === 'detaching',
    expected,
  };
}

/**
 * @param {Readonly<Record<string, any>>} identity
 */
function ownershipFilters(identity) {
  return identity.tags.map(
    (/** @type {{Key: string, Value: string}} */ tag) => ({
      Name: `tag:${tag.Key}`,
      Values: [tag.Value],
    }),
  );
}

/**
 * @param {readonly Record<string, any>[]} filters
 * @param {Readonly<Record<string, Function>>} api
 * @param {ReadBudget} budget
 * @param {(record: Record<string, any>) => Promise<void>} [onRecord]
 */
async function readRootVolumeSlot(filters, api, budget, onRecord) {
  return await readAllFlat(
    api,
    'describeVolumes',
    { Filters: filters, MaxResults: 500 },
    'Volumes',
    'VolumeId',
    VOLUME_ID_PATTERN,
    budget,
    onRecord,
  );
}

/** Stop on the first positive record even if a later page would fail. */
async function rejectInventoryRecord() {
  throw new AwsSingleNodeEvidenceConflictError();
}

/**
 * IDs outside the launch pair are search-only. Check for attachments too:
 * by the next invocation the instance or its tags may have disappeared.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 */
export async function inspectAwsSingleNodeUntrackedCompute(value, observe) {
  const input = exactDataObject(value, UNTRACKED_INPUT_KEYS);
  const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
  const api = snapshotReadApi(input.api);
  if (
    !Array.isArray(input.ids) ||
    !input.ids.length ||
    input.ids.length >= AWS_UNTRACKED_ID_LIMIT
  )
    throw new AwsSingleNodeEvidenceConflictError();
  const instances = [];
  const disks = [];
  for (const id of input.ids) {
    if (isProviderId(id, INSTANCE_ID_PATTERN)) instances.push(id);
    else disks.push(evidenceId(id, VOLUME_ID_PATTERN));
  }
  const budget = createReadBudget(intent, observe, disks);
  if (instances.length) {
    await readAllInstances(
      api,
      {
        Filters: [{ Name: 'instance-id', Values: instances }],
        MaxResults: 1000,
      },
      budget,
      rejectInventoryRecord,
    );
    await readRootVolumeSlot(
      [{ Name: 'attachment.instance-id', Values: instances }],
      api,
      budget,
      rejectInventoryRecord,
    );
  }
  if (disks.length)
    await readRootVolumeSlot(
      [{ Name: 'volume-id', Values: disks }],
      api,
      budget,
      rejectInventoryRecord,
    );
  return Object.freeze({ status: 'absent' });
}

/**
 * A rejected launch or group-only journal gives us no right to adopt or
 * delete compute. Any positive record, even on an early page, blocks cleanup.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 */
export async function inspectAwsSingleNodeEmptyCompute(value, observe) {
  const input = exactDataObject(value, ROOT_SLOT_INPUT_KEYS);
  const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
  const api = snapshotReadApi(input.api);
  const budget = createReadBudget(intent, observe);
  const filters = getAwsSingleNodeDeploymentInventoryFilters(
    intent.plan.deploymentInstanceId,
  );
  const token = createAwsSingleNodeRunInstancesClientToken(intent);
  for (const Filters of [
    [{ Name: 'client-token', Values: [token] }],
    filters,
  ]) {
    await readAllInstances(
      api,
      { Filters, MaxResults: 1000 },
      budget,
      rejectInventoryRecord,
    );
  }
  await readRootVolumeSlot(filters, api, budget, rejectInventoryRecord);
  return Object.freeze({ status: 'absent' });
}

/**
 * Additional checks for an aged-out tombstone, only after the caller has
 * checked token, filtered ID and deployment volume inventory. Exact
 * InvalidInstanceID.NotFound is still subject to eventual consistency; it
 * must be corroborated over successive polls. Never infer it from an empty
 * response or from an arbitrary client error.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 */
export async function inspectAwsSingleNodeExpiredInstance(value, observe) {
  const input = exactDataObject(value, EXPIRED_INSTANCE_KEYS);
  const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
  const instanceId = evidenceId(input.instanceId, INSTANCE_ID_PATTERN);
  const api = snapshotReadApi(input.api);
  const budget = createReadBudget(intent, observe);
  await readAllInstances(
    api,
    {
      Filters: getAwsSingleNodeDeploymentInventoryFilters(
        intent.plan.deploymentInstanceId,
      ),
      MaxResults: 1000,
    },
    budget,
    rejectInventoryRecord,
  );
  await readRootVolumeSlot(
    [{ Name: 'attachment.instance-id', Values: [instanceId] }],
    api,
    budget,
    rejectInventoryRecord,
  );
  let response;
  try {
    response = await Reflect.apply(api.describeInstances, undefined, [
      deepFreeze({ InstanceIds: [instanceId] }),
    ]);
  } catch (error) {
    if (isAwsInstanceNotFound(error))
      return Object.freeze({ status: 'absent' });
    throw new AwsSingleNodeEvidenceTransientError();
  }
  const page = await inventoryPage(response, 'Reservations', budget);
  if (page.records.length || page.nextToken !== null)
    throw new AwsSingleNodeEvidenceConflictError();
  throw new AwsSingleNodeEvidenceTransientError();
}

/**
 * Without a mapping no volume can be adopted or deleted. A single matching
 * disk can precede the instance in inventory, or outlive its tombstone.
 * Its ID and attachment can only constrain subsequent observations.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 */
export async function inspectAwsSingleNodeRootVolumeSlot(value, observe) {
  const input = exactDataObject(value, ROOT_VOLUME_INPUT_KEYS);
  const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
  let instanceId = optionalStoredId(input.instanceId, INSTANCE_ID_PATTERN);
  let diskId = optionalStoredId(input.rootVolumeId, VOLUME_ID_PATTERN);
  const api = snapshotReadApi(input.api);
  // Even a rejected tag page can supply the only ID for an independent
  // lookup. These hints never replace a pin or establish a valid slot.
  const budget = createReadBudget(intent, async (ids, source) => {
    await observe?.(ids, source);
    diskId ??= ids.find((id) => id.startsWith('vol-')) ?? null;
    instanceId ??= ids.find((id) => id.startsWith('i-')) ?? null;
  });
  /** @type {ReturnType<typeof describeVolumeSlot>|undefined} */
  let observed;
  /** @type {boolean|undefined} */
  let deleteOnTermination;
  let failure;
  /** @param {readonly Record<string, any>[]} filters */
  async function search(filters) {
    try {
      const volumes = await readRootVolumeSlot(filters, api, budget);
      if (volumes.length === 0) return;
      if (volumes.length !== 1) throw new AwsSingleNodeEvidenceConflictError();
      const slot = describeVolumeSlot(intent, volumes[0]);
      const retention = volumes[0].Attachments[0]?.DeleteOnTermination;
      if (
        (diskId !== null && diskId !== slot.volumeId) ||
        (instanceId !== null &&
          slot.attachedInstanceId !== null &&
          slot.attachedInstanceId !== instanceId) ||
        (filters[0].Name === 'attachment.instance-id' &&
          slot.attachedInstanceId !== instanceId) ||
        (observed &&
          (observed.attachedInstanceId !== slot.attachedInstanceId ||
            deleteOnTermination !== retention ||
            observed.status !== slot.status))
      )
        throw new AwsSingleNodeEvidenceConflictError();
      observed = slot;
      deleteOnTermination = retention;
    } catch (error) {
      // A journal failure must stop immediately. A provider read failure
      // must not displace stronger conflict evidence from another index.
      if (error instanceof AwsSingleNodeEvidenceTransientError)
        failure ??= error;
      else if (
        error instanceof AwsSingleNodeEvidenceConflictError ||
        error instanceof AwsSingleNodeEvidenceUnknownError
      )
        failure = error;
      else throw error;
    }
  }
  await search(
    getAwsSingleNodeDeploymentInventoryFilters(
      intent.plan.deploymentInstanceId,
    ),
  );
  const searchedDisk = diskId;
  if (diskId !== null) await search([{ Name: 'volume-id', Values: [diskId] }]);
  if (instanceId !== null) {
    if (diskId !== null) budget.pinnedVolumeIds = [diskId];
    await search([{ Name: 'attachment.instance-id', Values: [instanceId] }]);
  }
  if (searchedDisk === null && diskId !== null)
    await search([{ Name: 'volume-id', Values: [diskId] }]);
  if (failure) throw failure;
  return observed ?? Object.freeze({ status: 'absent' });
}

/** @param {Readonly<Record<string, any>>} intent @param {Record<string, any>} volume */
function describeVolumeSlot(intent, volume) {
  const identity = createAwsSingleNodeResourceIdentity(intent, 'rootVolume');
  assertExactOwnershipTags(volume.Tags, identity.tags);
  const spec = intent.plan.providerSpec;
  const attachments = volume.Attachments;
  if (
    volume.AvailabilityZone !== spec.subnet.availabilityZone ||
    !['creating', 'available', 'in-use', 'deleting'].includes(volume.State) ||
    !Array.isArray(attachments) ||
    attachments.length > 1 ||
    (attachments.length === 1 &&
      (!isPlainObject(attachments[0]) ||
        !isProviderId(attachments[0].InstanceId, INSTANCE_ID_PATTERN) ||
        !['attaching', 'attached', 'detaching'].includes(
          attachments[0].State,
        ) ||
        typeof attachments[0].DeleteOnTermination !== 'boolean' ||
        attachments[0].VolumeId !== volume.VolumeId ||
        attachments[0].Device !== spec.image.rootDeviceName))
  ) {
    throw new AwsSingleNodeEvidenceConflictError();
  }
  return Object.freeze({
    status: volume.State === 'deleting' ? 'deleting' : 'present',
    volumeId: volume.VolumeId,
    attachedInstanceId: attachments[0]?.InstanceId ?? null,
  });
}

/**
 * @param {Readonly<Record<string, any>>} intent
 * @param {string} instanceId
 * @param {string} volumeId
 * @param {Readonly<Record<string, Function>>} api
 * @param {ObserveCompute} [observe]
 */
async function inspectRootVolumeInternal(
  intent,
  instanceId,
  volumeId,
  api,
  observe,
) {
  const identity = createAwsSingleNodeResourceIdentity(intent, 'rootVolume');
  const spec = intent.plan.providerSpec;
  const budget = createReadBudget(intent, observe, [volumeId]);
  /** @param {Record<string, any>} volume */
  async function checkVolume(volume) {
    assertExactOwnershipTags(volume.Tags, identity.tags);
    if (volume.VolumeId !== volumeId)
      throw new AwsSingleNodeEvidenceConflictError();
  }
  const natural = await readRootVolumeSlot(
    getAwsSingleNodeDeploymentInventoryFilters(
      intent.plan.deploymentInstanceId,
    ),
    api,
    budget,
    checkVolume,
  );
  const mapped = await readAllFlat(
    api,
    'describeVolumes',
    {
      Filters: [{ Name: 'volume-id', Values: [volumeId] }],
      MaxResults: 500,
    },
    'Volumes',
    'VolumeId',
    VOLUME_ID_PATTERN,
    budget,
    checkVolume,
  );
  const volumes = [...natural, ...mapped];
  if (volumes.length === 0) {
    await readRootVolumeSlot(
      [{ Name: 'attachment.instance-id', Values: [instanceId] }],
      api,
      budget,
      rejectInventoryRecord,
    );
    return deepFreeze(
      sortCanonicalJsonValue({
        status: 'absent',
        ownershipStatus: 'absent',
        specStatus: 'absent',
        volumeId: null,
        volumeState: null,
        attachmentStatus: null,
      }),
    );
  }
  const observations = volumes.map((volume) =>
    describeRootVolume(volume, instanceId, volumeId, spec),
  );
  const [first] = observations;
  if (observations.length === 1 && first.attachmentStatus !== 'unexpected') {
    // A partial read must not turn a single stale 'available' projection
    // into permission to delete. Wait for the ID and inventory to agree.
    throw new AwsSingleNodeEvidenceTransientError();
  }
  for (const other of observations.slice(1)) {
    if (
      other.attachmentStatus !== first.attachmentStatus &&
      [first.attachmentStatus, other.attachmentStatus].includes('unexpected')
    ) {
      throw new AwsSingleNodeEvidenceConflictError();
    }
    if (
      other.status !== first.status ||
      other.volumeState !== first.volumeState ||
      other.attachmentStatus !== first.attachmentStatus ||
      other.specStatus !== first.specStatus
    ) {
      // Benign detach/delete transitions must settle before any mutation.
      throw new AwsSingleNodeEvidenceTransientError();
    }
  }
  return first;
}

/**
 * @param {Record<string, any>} volume
 * @param {string} instanceId
 * @param {string} volumeId
 * @param {Readonly<Record<string, any>>} spec
 */
function describeRootVolume(volume, instanceId, volumeId, spec) {
  const root = spec.image.rootBlockDevice;
  let conflict =
    volume.AvailabilityZone !== spec.subnet.availabilityZone ||
    volume.SnapshotId !== root.snapshotId ||
    volume.VolumeType !== 'gp3' ||
    volume.Size !== root.sizeGiB ||
    volume.Iops !== AWS_SINGLE_NODE_ROOT_VOLUME_IOPS ||
    volume.Throughput !== AWS_SINGLE_NODE_ROOT_VOLUME_THROUGHPUT ||
    volume.Encrypted !== true ||
    volume.MultiAttachEnabled !== false;
  let incomplete = false;
  if (!Array.isArray(volume.Attachments)) {
    throw new AwsSingleNodeEvidenceUnknownError();
  }
  if (volume.Attachments.length > 1) {
    conflict = true;
  }
  const attachment =
    volume.Attachments.length === 1
      ? inspectVolumeAttachment(
          volume.Attachments[0],
          instanceId,
          volumeId,
          spec.image.rootDeviceName,
        )
      : null;
  const attachmentStatus =
    volume.Attachments.length === 0
      ? 'none'
      : attachment?.expected === true
        ? 'expected'
        : 'unexpected';
  if (attachment !== null) {
    conflict ||= attachment.conflict;
    incomplete ||= attachment.incomplete;
  }
  const providerState =
    typeof volume.State === 'string' ? volume.State : 'unknown';
  let status;
  if (providerState === 'creating') {
    status = 'settling';
    incomplete = true;
    if (volume.Attachments.length > 0 && attachment?.incomplete !== true) {
      conflict = true;
    }
  } else if (providerState === 'in-use') {
    status = attachment?.incomplete === true ? 'settling' : 'present';
    if (volume.Attachments.length !== 1) conflict = true;
  } else if (providerState === 'available') {
    status = 'available';
    if (volume.Attachments.length !== 0) conflict = true;
  } else if (providerState === 'deleting') {
    status = 'deleting';
  } else {
    status = 'present';
    conflict = true;
  }
  return deepFreeze(
    sortCanonicalJsonValue({
      status,
      ownershipStatus: 'owned',
      specStatus: conflict ? 'conflict' : incomplete ? 'incomplete' : 'exact',
      volumeId,
      volumeState: ['creating', 'in-use', 'available', 'deleting'].includes(
        providerState,
      )
        ? providerState
        : 'unknown',
      attachmentStatus,
    }),
  );
}

/**
 * Inspect one exact root-volume identifier and its ownership/spec state.
 * @param {unknown} value
 * @param {ObserveCompute} [observe]
 * @returns {Promise<Readonly<Record<string, any>>>}
 */
export async function inspectAwsSingleNodeRootVolume(value, observe) {
  try {
    const input = exactDataObject(value, ROOT_VOLUME_INPUT_KEYS);
    const intent = validateAwsSingleNodeProvisioningIntent(input.intent);
    return await inspectRootVolumeInternal(
      intent,
      evidenceId(input.instanceId, INSTANCE_ID_PATTERN),
      evidenceId(input.rootVolumeId, VOLUME_ID_PATTERN),
      snapshotReadApi(input.api),
      observe,
    );
  } catch (error) {
    if (
      error instanceof AwsSingleNodeEvidenceConflictError ||
      error instanceof AwsSingleNodeEvidenceTransientError ||
      error instanceof AwsSingleNodeEvidenceUnknownError
    ) {
      throw error;
    }
    throw new AwsSingleNodeEvidenceUnknownError();
  }
}

export default {
  AwsSingleNodeEvidenceConflictError,
  AwsSingleNodeEvidenceTransientError,
  AwsSingleNodeEvidenceUnknownError,
  inspectAwsSingleNodeExpiredInstance,
  inspectAwsSingleNodeRootVolumeSlot,
  inspectAwsSingleNodeEmptyCompute,
  inspectAwsSingleNodeUntrackedCompute,
  inspectAwsSingleNodeInstance,
  inspectAwsSingleNodeRootVolume,
  inspectAwsSingleNodeSecurityGroup,
};
