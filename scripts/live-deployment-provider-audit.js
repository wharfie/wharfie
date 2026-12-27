/* eslint-disable jsdoc/valid-types, jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- The acceptance audit uses narrow injected provider read ports. */

import path from 'node:path';

import { validateProviderScope } from '../src/core/runtime/deployment-provider-scope.js';
import { createAwsSingleNodeReadAuthority } from '../src/core/runtime/providers/aws/authority.js';
import { getAwsSingleNodeDeploymentInventoryFilters } from '../src/core/runtime/providers/aws/ownership.js';
import { createAwsSingleNodeRunInstancesClientToken } from '../src/core/runtime/providers/aws/resource-identity.js';
import {
  AWS_UNTRACKED_ID_LIMIT,
  isAwsSingleNodePossibleRoot,
  isAwsSingleNodeUnrelatedDataDisk,
} from '../src/core/runtime/providers/aws/single-node-inventory.js';
import {
  HetznerApiError,
  createHetznerStatusApiClient,
} from '../src/core/runtime/providers/hetzner/api-client.js';
import {
  createHetznerCredentialBindingStore,
  validateHetznerCredentialBindingEvidence,
} from '../src/core/runtime/providers/hetzner/credential-binding.js';
import { getHetznerDeploymentLabelSelector } from '../src/core/runtime/providers/hetzner/ownership.js';
import { validateSingleNodeDeploymentJournal } from '../src/core/runtime/single-node-deployment-journal.js';

const MAX_PAGES = 16;
const MAX_RECORDS = 4096;
const READ_TIMEOUT_MS = 30_000;
const AWS_ROLES = Object.freeze([
  {
    role: 'instance',
    method: 'describeInstances',
    collection: 'Reservations',
    id: 'InstanceId',
    filter: 'instance-id',
    pattern: /^i-[0-9a-f]{8,32}$/u,
  },
  {
    role: 'rootVolume',
    method: 'describeVolumes',
    collection: 'Volumes',
    id: 'VolumeId',
    filter: 'volume-id',
    pattern: /^vol-[0-9a-f]{8,32}$/u,
  },
  {
    role: 'securityGroup',
    method: 'describeSecurityGroups',
    collection: 'SecurityGroups',
    id: 'GroupId',
    filter: 'group-id',
    pattern: /^sg-[0-9a-f]{8,32}$/u,
  },
]);
const HETZNER_ROLES = Object.freeze([
  { role: 'server', get: 'getServer', list: 'listServers' },
  { role: 'primaryIp', get: 'getPrimaryIp', list: 'listPrimaryIps' },
  { role: 'firewall', get: 'getFirewall', list: 'listFirewalls' },
]);
const INSTANCE_STATES = new Set([
  'pending',
  'running',
  'shutting-down',
  'terminated',
  'stopping',
  'stopped',
]);

/** A fixed, secret-free audit failure. */
class AuditError extends Error {
  /** @param {string} reason */
  constructor(reason = 'provider-read-failed') {
    super(reason);
    this.reason = reason;
  }
}

/**
 * @template T
 * @param {Promise<T>} pending
 * @param {number} timeoutMs
 * @returns {Promise<T>}
 */
async function bounded(pending, timeoutMs) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((resolve, reject) => {
        timer = setTimeout(
          () => reject(new AuditError('provider-read-timeout')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** @param {unknown} value @returns {Record<string, any>} */
function object(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new AuditError();
  return /** @type {Record<string, any>} */ (value);
}

/** @param {unknown} value @returns {any[]} */
function records(value) {
  if (!Array.isArray(value) || value.length > MAX_RECORDS)
    throw new AuditError();
  return value;
}

/**
 * Read exact ID filters separately from ownership filters. EC2 ID filters
 * return empty collections for missing resources, avoiding any dependence on
 * error-text classification or ownership tags still being present.
 * @param {Record<string, Function>} api
 * @param {(typeof AWS_ROLES)[number]} role
 * @param {ReadonlyArray<Readonly<{Name: string, Values: readonly string[]}>>} filters
 * @param {(item: Record<string, any>, filter: Readonly<{Name: string, Values: readonly string[]}>) => void} observe
 * @returns {Promise<Record<string, any>[]>}
 */
async function awsRecords(api, role, filters, observe) {
  /** @type {Record<string, any>[]} */
  const result = [];
  const tokens = new Set();
  const ids = new Set();
  let nextToken;
  let outerCount = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = object(
      await api[role.method]({
        Filters: filters,
        MaxResults: 500,
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }),
    );
    // Save usable constraints before validating the rest of the page. A
    // malformed sibling or continuation must not erase a one-off mapping.
    const raw = response[role.collection];
    if (Array.isArray(raw)) {
      let invalid = false;
      for (const entry of raw) {
        const items = role.role === 'instance' ? entry?.Instances : [entry];
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          try {
            observe(object(item), filters[0]);
          } catch {
            invalid = true;
          }
        }
      }
      if (invalid) throw new AuditError();
    }
    const outer = records(raw);
    outerCount += outer.length;
    if (outerCount > MAX_RECORDS) throw new AuditError();
    const items =
      role.role === 'instance'
        ? outer.flatMap((reservation) => records(object(reservation).Instances))
        : outer;
    for (const value of items) {
      const item = object(value);
      const id = item[role.id];
      if (typeof id !== 'string' || !role.pattern.test(id) || ids.has(id))
        throw new AuditError();
      if (
        role.role === 'instance' &&
        !INSTANCE_STATES.has(object(item.State).Name)
      )
        throw new AuditError();
      ids.add(id);
      result.push(item);
      if (result.length > MAX_RECORDS) throw new AuditError();
    }
    if (response.NextToken === undefined || response.NextToken === null)
      return result;
    if (
      typeof response.NextToken !== 'string' ||
      response.NextToken.length === 0 ||
      response.NextToken.length > 4096 ||
      tokens.has(response.NextToken)
    )
      throw new AuditError();
    tokens.add(response.NextToken);
    nextToken = response.NextToken;
  }
  throw new AuditError('provider-pagination-limit');
}

/**
 * Audit discoveries can only add exact reads, never authorize a mutation.
 * The final slot means the list may be incomplete, even on a later retry.
 * @param {unknown} value
 * @returns {string[]}
 */
export function checkedAwsSearchIds(value) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > AWS_UNTRACKED_ID_LIMIT ||
    value.some(
      (id, i) =>
        typeof id !== 'string' ||
        !/^(i|vol)-[0-9a-f]{8,32}$/u.test(id) ||
        (i > 0 && id <= value[i - 1]),
    )
  )
    throw new AuditError();
  return [...value];
}

/** @param {Record<string, any>} journal @param {string} role @returns {string|number|null} */
export function cleanupResourceId(journal, role) {
  const resource = journal.resources.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === role,
  );
  if (resource) return resource.providerResourceId;
  if (journal.providerIntent.provider !== 'aws') return null;
  // A partial launch observation is not deletion authority, but its ID
  // still needs an independent read even if the tags have disappeared.
  const observed = journal.mutationAttempts.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === 'rootVolume',
  )?.observedCompute;
  if (role === 'instance') return observed?.instanceId ?? null;
  if (role === 'rootVolume') return observed?.rootVolumeId ?? null;
  return null;
}

/** @param {Record<string, any>} report @returns {Record<string, any>} */
function finish(report) {
  const states = [...report.resources, ...report.inventory].map(
    (entry) => entry.status,
  );
  report.status =
    report.reason !== null || states.includes('unknown')
      ? 'unknown'
      : states.includes('present')
        ? 'present'
        : 'absent';
  return report;
}

/**
 * @param {Record<string, any>} journal
 * @param {Record<string, any>} report
 * @param {Record<string, any>} ports
 * @returns {Promise<void>}
 */
async function auditAws(journal, report, ports) {
  const expected = validateProviderScope(
    journal.providerIntent.intent.plan.providerSpec.providerScope,
  );
  let expired = false;
  const opening = Promise.resolve().then(() =>
    ports.createAwsReadAuthority({ region: expected.region }),
  );
  // If initialization finishes after its deadline, release those late clients.
  opening
    .then(async (authority) => {
      if (expired) await authority.close();
    })
    .catch(() => {});
  /** @type {Record<string, any>} */
  let authority;
  try {
    authority = await bounded(opening, ports.timeoutMs);
  } catch (error) {
    expired = true;
    throw error;
  }
  let readError;
  try {
    const pinned = validateProviderScope(authority.providerScope);
    const observed = validateProviderScope(
      await bounded(
        Promise.resolve().then(() => authority.resolveScope()),
        ports.timeoutMs,
      ),
    );
    if (
      pinned.providerScopeId !== expected.providerScopeId ||
      observed.providerScopeId !== expected.providerScopeId
    )
      throw new AuditError('provider-scope-mismatch');
    const filters = getAwsSingleNodeDeploymentInventoryFilters(
      journal.deploymentInstanceId,
    );
    const instanceId = cleanupResourceId(journal, 'instance');
    const token = createAwsSingleNodeRunInstancesClientToken(
      journal.providerIntent.intent,
    );
    // A saturated journal may have omitted other IDs. Untracked resources
    // belong in the inventory, never in the owned resource slots.
    const rootId = cleanupResourceId(journal, 'rootVolume');
    const known = new Set([instanceId, rootId]);
    const search = new Set(/** @type {string[]} */ (report.awsSearchIds ?? []));
    if (search.size >= AWS_UNTRACKED_ID_LIMIT) throw new AuditError();
    const spec = journal.providerIntent.intent.plan.providerSpec;
    const rootDevice = spec.image.rootDeviceName;
    // The token, ID and tag projections can each omit different fields.
    // Join root names by instance before excluding any EBS data slots.
    /** @type {Map<string, unknown>} */
    const reportedRoots = new Map();
    /** @type {{instanceId: string, device: string, id: unknown}[]} */
    const otherMappings = [];
    let invalidId = false;
    /** @param {unknown} id @param {RegExp} pattern */
    function remember(id, pattern) {
      // Finish collecting the page before rejecting it: a later mapping
      // on this same instance may be the last observation of a root ID.
      if (typeof id !== 'string' || !pattern.test(id)) {
        invalidId = true;
        return;
      }
      if (known.has(id) || search.has(id)) return;
      if (search.size < AWS_UNTRACKED_ID_LIMIT) {
        search.add(id);
        report.awsSearchIds = [...search].sort();
      }
      if (search.size >= AWS_UNTRACKED_ID_LIMIT) throw new AuditError();
    }
    /** @param {(typeof AWS_ROLES)[number]} role @param {number} index */
    function checks(role, index) {
      const id = cleanupResourceId(journal, role.role);
      const ids = [...search];
      const instances = ids.filter((value) => value.startsWith('i-'));
      const disks = ids.filter((value) => value.startsWith('vol-'));
      const attachments = new Set(instances);
      if (instanceId !== null) attachments.add(String(instanceId));
      /** @param {Record<string, any>} item @param {Readonly<{Name: string, Values: readonly string[]}>} filter */
      function observe(item, filter) {
        if (role.role === 'instance') {
          remember(item.InstanceId, role.pattern);
          if (item.RootDeviceName !== undefined) {
            const prior = reportedRoots.get(item.InstanceId);
            // Inconsistent projections make every slot ambiguous.
            reportedRoots.set(
              item.InstanceId,
              prior === undefined || prior === item.RootDeviceName
                ? item.RootDeviceName
                : null,
            );
          }
          if (item.BlockDeviceMappings === undefined) return;
          if (!Array.isArray(item.BlockDeviceMappings)) throw new AuditError();
          for (const mapping of item.BlockDeviceMappings) {
            if (
              isAwsSingleNodePossibleRoot(
                mapping?.DeviceName,
                rootDevice,
                reportedRoots.get(item.InstanceId),
              )
            )
              remember(mapping?.Ebs?.VolumeId, AWS_ROLES[1].pattern);
            else if (otherMappings.length < MAX_RECORDS)
              otherMappings.push({
                instanceId: item.InstanceId,
                device: mapping.DeviceName,
                id: mapping.Ebs?.VolumeId,
              });
            else remember(mapping.Ebs?.VolumeId, AWS_ROLES[1].pattern);
          }
          if (item.BlockDeviceMappings.length > MAX_RECORDS)
            throw new AuditError();
        } else if (role.role === 'rootVolume') {
          if (
            filter.Name === 'attachment.instance-id' &&
            isAwsSingleNodeUnrelatedDataDisk(item, {
              instanceIds: filter.Values,
              rootDeviceName: rootDevice,
              reportedRoots,
              availabilityZone: spec.subnet.availabilityZone,
              pinnedVolumeIds:
                rootId === null ? disks : [...disks, String(rootId)],
            })
          )
            return;
          remember(item.VolumeId, role.pattern);
          if (Array.isArray(item.Attachments))
            for (const attachment of item.Attachments)
              if (attachment?.VolumeId !== undefined)
                remember(attachment.VolumeId, role.pattern);
        }
      }
      return [
        async () => {
          const found = await awsRecords(authority.api, role, filters, observe);
          // Tags and root mappings can disappear before an instance's disk
          // detaches. Neither an empty tag query nor a tombstone covers it.
          const searches = [];
          if (role.role === 'instance') {
            searches.push({ Name: 'client-token', Values: [token] });
            if (instances.length)
              searches.push({ Name: 'instance-id', Values: instances });
          } else if (role.role === 'rootVolume') {
            if (attachments.size)
              searches.push({
                Name: 'attachment.instance-id',
                Values: [...attachments],
              });
            if (disks.length)
              searches.push({ Name: 'volume-id', Values: disks });
          }
          for (const search of searches)
            found.push(
              ...(await awsRecords(authority.api, role, [search], observe)),
            );
          const present = new Set();
          for (const entry of found) {
            // Only the pinned tombstone is covered by the attachment check.
            if (
              role.role === 'instance' &&
              entry.State.Name === 'terminated' &&
              entry.InstanceId === instanceId
            )
              continue;
            present.add(entry[role.id]);
          }
          if (present.size > MAX_RECORDS) throw new AuditError();
          report.inventory[index] = {
            role: role.role,
            status: present.size === 0 ? 'absent' : 'present',
            count: present.size,
          };
        },
        async () => {
          if (id === null) {
            report.resources[index] = {
              role: role.role,
              id: null,
              status: 'unrecorded',
            };
            return;
          }
          const found = await awsRecords(
            authority.api,
            role,
            [{ Name: role.filter, Values: [String(id)] }],
            observe,
          );
          if (found.some((entry) => entry[role.id] !== id) || found.length > 1)
            throw new AuditError();
          const absent =
            found.length === 0 ||
            (role.role === 'instance' && found[0].State.Name === 'terminated');
          report.resources[index] = {
            role: role.role,
            id,
            status: absent ? 'absent' : 'present',
          };
        },
      ];
    }
    // Finish both instance projections before choosing the disk filters:
    // a terminated instance can be the last place a detached root is named.
    const deadline = performance.now() + ports.timeoutMs;
    for (const wave of [[0, 2], [1]]) {
      const reads = wave.flatMap((index) => checks(AWS_ROLES[index], index));
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new AuditError('provider-read-timeout');
      let outcomes;
      try {
        outcomes = await bounded(
          Promise.allSettled(reads.map((read) => read())),
          remaining,
        );
      } finally {
        // Preserve cross-projection discoveries even if a sibling read failed.
        for (const mapping of otherMappings)
          if (
            isAwsSingleNodePossibleRoot(
              mapping.device,
              rootDevice,
              reportedRoots.get(mapping.instanceId),
            )
          )
            remember(mapping.id, AWS_ROLES[1].pattern);
        otherMappings.length = 0;
      }
      const failed = outcomes.find((entry) => entry.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      if (invalidId) throw new AuditError();
    }
  } catch (error) {
    readError = error;
  }
  try {
    await bounded(
      Promise.resolve().then(() => authority.close()),
      ports.timeoutMs,
    );
  } catch {
    throw new AuditError('authority-close-failed');
  }
  if (readError !== undefined) throw readError;
}

/**
 * @param {Record<string, any>} journal
 * @param {string} dataRoot
 * @param {Record<string, any>} report
 * @param {Record<string, any>} ports
 * @returns {Promise<void>}
 */
async function auditHetzner(journal, dataRoot, report, ports) {
  let api;
  const cancellation = new AbortController();
  try {
    if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot))
      throw new AuditError();
    const token = ports.readHetznerToken();
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.trim() !== token
    )
      throw new AuditError();
    const evidence = validateHetznerCredentialBindingEvidence(
      await bounded(
        Promise.resolve().then(() =>
          ports.requireHetznerBinding({
            dataRoot,
            deploymentInstanceId: journal.deploymentInstanceId,
            token,
          }),
        ),
        ports.timeoutMs,
      ),
    );
    if (evidence.deploymentInstanceId !== journal.deploymentInstanceId)
      throw new AuditError();
    api = ports.createHetznerReadClient({ token, signal: cancellation.signal });
  } catch {
    throw new AuditError('credential-binding-failed');
  }
  const labelSelector = getHetznerDeploymentLabelSelector(
    journal.deploymentInstanceId,
  );
  const checks = HETZNER_ROLES.flatMap((role, index) => {
    const id = cleanupResourceId(journal, role.role);
    return [
      async () => {
        const found = records(await api[role.list]({ labelSelector }));
        for (const entry of found) {
          const value = object(entry).id;
          if (!Number.isSafeInteger(value) || value < 1) throw new AuditError();
        }
        report.inventory[index] = {
          role: role.role,
          status: found.length === 0 ? 'absent' : 'present',
          count: found.length,
        };
      },
      async () => {
        if (id === null) {
          report.resources[index] = {
            role: role.role,
            id: null,
            status: 'unrecorded',
          };
          return;
        }
        try {
          const found = object(await api[role.get](id));
          if (found.id !== id) throw new AuditError();
          report.resources[index] = { role: role.role, id, status: 'present' };
        } catch (error) {
          if (!(error instanceof HetznerApiError) || error.status !== 404)
            throw error;
          report.resources[index] = { role: role.role, id, status: 'absent' };
        }
      },
    ];
  });
  try {
    const outcomes = await bounded(
      Promise.allSettled(checks.map((check) => check())),
      ports.timeoutMs,
    );
    const failed = outcomes.find((entry) => entry.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  } finally {
    cancellation.abort();
  }
}

/**
 * Create an independent read-only cloud cleanup auditor. It checks both exact
 * durable IDs and deployment-wide ownership inventory, including creates that
 * never returned a resource ID. The caller owns polling and retains recovery
 * authority whenever this observation is present or unknown.
 * @param {{createAwsReadAuthority?: Function, readHetznerToken?: Function, requireHetznerBinding?: Function, createHetznerReadClient?: Function, timeoutMs?: number}} [dependencies]
 * @returns {(input: {journal: unknown, dataRoot?: string, awsSearchIds?: string[]}) => Promise<Record<string, any>>}
 */
export function createLiveDeploymentCleanupAuditor(dependencies = {}) {
  const ports = {
    createAwsReadAuthority: createAwsSingleNodeReadAuthority,
    readHetznerToken: () => process.env.HCLOUD_TOKEN,
    requireHetznerBinding: async (/** @type {Record<string, any>} */ input) =>
      await createHetznerCredentialBindingStore({
        root: path.join(input.dataRoot, 'single-node-deployment-credentials'),
      }).requireBinding({
        deploymentInstanceId: input.deploymentInstanceId,
        token: input.token,
      }),
    createHetznerReadClient: createHetznerStatusApiClient,
    timeoutMs: READ_TIMEOUT_MS,
    ...dependencies,
  };
  if (
    !Number.isSafeInteger(ports.timeoutMs) ||
    ports.timeoutMs < 1 ||
    ports.timeoutMs > READ_TIMEOUT_MS
  )
    throw new TypeError(
      'Cleanup audit timeout must be between 1 and 30000 milliseconds.',
    );

  return async ({ journal: input, dataRoot, awsSearchIds }) => {
    const journal = validateSingleNodeDeploymentJournal(input);
    const provider = journal.providerIntent.provider;
    if (provider !== 'aws' && awsSearchIds !== undefined)
      throw new AuditError();
    const search = new Set(/** @type {string[]} */ (journal.awsUntrackedIds));
    if (awsSearchIds !== undefined)
      for (const id of checkedAwsSearchIds(awsSearchIds)) search.add(id);
    if (search.size > AWS_UNTRACKED_ID_LIMIT) throw new AuditError();
    const roles = provider === 'aws' ? AWS_ROLES : HETZNER_ROLES;
    const report = {
      schemaVersion: 1,
      kind: 'wharfie.live-deployment.cleanup',
      provider,
      deploymentInstanceId: journal.deploymentInstanceId,
      ...(search.size ? { awsSearchIds: [...search].sort() } : {}),
      status: 'unknown',
      resources: roles.map(({ role }) => ({
        role,
        id: cleanupResourceId(journal, role),
        status: 'unknown',
      })),
      inventory: roles.map(({ role }) => ({
        role,
        status: 'unknown',
        count: null,
      })),
      reason: /** @type {string|null} */ (null),
    };
    try {
      if (provider === 'aws') await auditAws(journal, report, ports);
      else
        await auditHetzner(
          journal,
          /** @type {string} */ (dataRoot),
          report,
          ports,
        );
    } catch (error) {
      report.reason =
        error instanceof AuditError ? error.reason : 'provider-read-failed';
    }
    // In-flight reads cannot revise evidence already returned to the caller.
    return structuredClone(finish(report));
  };
}

export const auditLiveDeploymentCleanup = createLiveDeploymentCleanupAuditor();
