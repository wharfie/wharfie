/* eslint-disable jsdoc/require-param, jsdoc/require-param-description, jsdoc/require-returns, jsdoc/require-returns-description -- Internal acceptance inventory uses compact typed helpers and narrow read ports. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCanonicalJsonSha256Id } from '../src/core/runtime/content-id.js';
import { validateProviderScope } from '../src/core/runtime/deployment-provider-scope.js';
import { readOperatorJsonObjectStdin } from '../src/core/runtime/operator/json-document-stdin.js';
import { createAwsSingleNodeReadAuthority } from '../src/core/runtime/providers/aws/authority.js';
import { createHetznerStatusApiClient } from '../src/core/runtime/providers/hetzner/api-client.js';
import { createHetznerCredentialBindingStore } from '../src/core/runtime/providers/hetzner/credential-binding.js';
import { assertSingleNodeDeploymentInstanceId } from '../src/core/runtime/single-node-deployment-identity.js';
import { runLiveDeploymentProcess } from './live-deployment-package.js';
import {
  AWS_ROLES,
  awsRecords,
  HETZNER_ROLES,
} from './live-deployment-provider-audit.js';

const CHILD = fileURLToPath(import.meta.url);
const REPO = fileURLToPath(new URL('../', import.meta.url));
const FLAG = '--internal-account-inventory';
const KIND = 'wharfie.live-deployment.account-inventory';
const FAILURE = 'Live deployment account inventory failed.';
// Bounded so the complete listing always fits one acceptance receipt.
const MAX_RESOURCES = 1000;
const MAX_BYTES = 256 * 1024;
const MAX_REPORTED = 32;
const TIMEOUT_MS = 120_000;

/** @typedef {{role: string, id: string, fingerprint: string}} Entry */
/** @typedef {{provider: string, placement: string, deploymentInstanceId: string, dataRoot: string|null}} Selection */

/** @param {unknown} value @param {string[]} keys @returns {Record<string, any>} */
function exact(value, keys) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
  return /** @type {Record<string, any>} */ (value);
}

/** Provider list order carries no meaning, so sort arrays as well as keys. @param {any} value @returns {string} */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).sort().join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
    .join(',')}}`;
}

/** Retain a digest, never foreign names, tags or addresses. @param {unknown} document */
function fingerprint(document) {
  return createHash('sha256')
    .update(stable(JSON.parse(JSON.stringify(document))))
    .digest('base64url');
}

/** @param {{role: string, id: string}} entry */
const key = ({ role, id }) => `${role}/${id}`;

/** @param {unknown} input @returns {Selection} */
function checkedSelection(input) {
  const value = exact(input, [
    'provider',
    'placement',
    'deploymentInstanceId',
    'dataRoot',
  ]);
  assert.ok(['aws', 'hetzner'].includes(value.provider));
  assert.ok(
    typeof value.placement === 'string' &&
      /^[a-z][a-z0-9-]{1,31}$/.test(value.placement),
  );
  assertSingleNodeDeploymentInstanceId(value.deploymentInstanceId);
  assert.ok(
    value.dataRoot === null ||
      (typeof value.dataRoot === 'string' && path.isAbsolute(value.dataRoot)),
  );
  return /** @type {Selection} */ (value);
}

/** @param {unknown} input @param {{provider: string, placement: string}} selection @returns {Record<string, any>} */
function checkedInventory(input, selection) {
  const value = exact(input, [
    'schemaVersion',
    'kind',
    'provider',
    'placement',
    'providerScopeId',
    'resources',
  ]);
  assert.equal(value.schemaVersion, 1);
  assert.equal(value.kind, KIND);
  assert.equal(value.provider, selection.provider);
  assert.equal(value.placement, selection.placement);
  if (value.provider === 'aws')
    assert.ok(
      typeof value.providerScopeId === 'string' && value.providerScopeId,
    );
  else assert.equal(value.providerScopeId, null);
  assert.ok(
    Array.isArray(value.resources) && value.resources.length <= MAX_RESOURCES,
  );
  const roles = (value.provider === 'aws' ? AWS_ROLES : HETZNER_ROLES).map(
    ({ role }) => role,
  );
  let previous = '';
  for (const resource of value.resources) {
    const entry = exact(resource, ['role', 'id', 'fingerprint']);
    assert.ok(/** @type {string[]} */ (roles).includes(entry.role));
    assert.match(entry.id, /^[a-z0-9-]{1,64}$/);
    assert.match(entry.fingerprint, /^[A-Za-z0-9_-]{43}$/);
    const selected = key(/** @type {Entry} */ (entry));
    assert.ok(selected > previous, 'Inventory must be sorted and unique.');
    previous = selected;
  }
  return value;
}

/** Bind a run to its exact baseline. @param {Record<string, any>} inventory */
export function liveDeploymentAccountInventoryId(inventory) {
  return createCanonicalJsonSha256Id({
    domain: 'wharfie:live-deployment-account-inventory:v1',
    prefix: 'wlai1',
    value: inventory,
  });
}

/**
 * List every instance/server, disk/address and firewall the selected authority
 * can see, without ownership filters. An incomplete read throws.
 * @param {unknown} input
 * @param {Record<string, any>} [dependencies]
 */
export async function readLiveDeploymentAccountInventory(
  input,
  dependencies = {},
) {
  const selection = checkedSelection(input);
  const ports = {
    createAwsReadAuthority: createAwsSingleNodeReadAuthority,
    readHetznerToken: () => process.env.HCLOUD_TOKEN,
    requireHetznerBinding: async (/** @type {Record<string, any>} */ value) =>
      await createHetznerCredentialBindingStore({
        root: path.join(value.dataRoot, 'single-node-deployment-credentials'),
      }).requireBinding({
        deploymentInstanceId: value.deploymentInstanceId,
        token: value.token,
      }),
    createHetznerReadClient: createHetznerStatusApiClient,
    ...dependencies,
  };
  const resources = /** @type {Entry[]} */ ([]);
  let providerScopeId = null;
  if (selection.provider === 'aws') {
    const authority = await ports.createAwsReadAuthority({
      region: selection.placement,
    });
    try {
      const scope = validateProviderScope(authority.providerScope);
      assert.equal(scope.region, selection.placement);
      providerScopeId = scope.providerScopeId;
      for (const role of AWS_ROLES) {
        for (const item of await awsRecords(authority.api, role, [], () => {}))
          // Tombstones expire on their own; their disks are listed separately.
          if (role.role !== 'instance' || item.State.Name !== 'terminated')
            resources.push({
              role: role.role,
              id: item[role.id],
              fingerprint: fingerprint(item),
            });
      }
      assert.equal(
        validateProviderScope(await authority.resolveScope()).providerScopeId,
        providerScopeId,
      );
    } finally {
      await authority.close();
    }
  } else {
    const token = ports.readHetznerToken();
    assert.ok(typeof token === 'string' && token && token.trim() === token);
    // Apply creates this binding, so only the later inventory can require it.
    if (selection.dataRoot !== null)
      await ports.requireHetznerBinding({ ...selection, token });
    const api = ports.createHetznerReadClient({ token });
    for (const { role, list } of HETZNER_ROLES)
      for (const item of await api[list]({}))
        resources.push({
          role,
          id: String(item.id),
          fingerprint: fingerprint(item),
        });
  }
  resources.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return checkedInventory(
    {
      schemaVersion: 1,
      kind: KIND,
      provider: selection.provider,
      placement: selection.placement,
      providerScopeId,
      resources,
    },
    selection,
  );
}

/**
 * Require the same resources with the same provider descriptions. A deployed
 * resource that lost its ownership tags is still an addition here.
 * @param {Record<string, any>} before
 * @param {Record<string, any>} after
 */
export function compareLiveDeploymentAccountInventory(before, after) {
  checkedInventory(before, /** @type {any} */ (before));
  checkedInventory(after, /** @type {any} */ (before));
  assert.equal(after.providerScopeId, before.providerScopeId);
  /** @param {Record<string, any>} inventory @returns {Map<string, string>} */
  const index = (inventory) =>
    new Map(
      inventory.resources.map((/** @type {Entry} */ entry) => [
        key(entry),
        entry.fingerprint,
      ]),
    );
  const [prior, current] = [index(before), index(after)];
  const added = [...current.keys()].filter((id) => !prior.has(id));
  const removed = [...prior.keys()].filter((id) => !current.has(id));
  const changed = [...current.keys()].filter(
    (id) => prior.has(id) && prior.get(id) !== current.get(id),
  );
  return {
    baselineId: liveDeploymentAccountInventoryId(before),
    status:
      added.length + removed.length + changed.length === 0
        ? 'unchanged'
        : 'changed',
    beforeCount: prior.size,
    afterCount: current.size,
    differenceCount: added.length + removed.length + changed.length,
    added: added.slice(0, MAX_REPORTED),
    removed: removed.slice(0, MAX_REPORTED),
    changed: changed.slice(0, MAX_REPORTED),
  };
}

/**
 * Read in an owned process group so a stalled credential helper cannot outlive
 * its deadline. Credentials stay in the explicit environment.
 * @param {Selection & {env: NodeJS.ProcessEnv, signal?: AbortSignal}} options
 * @param {{run?: typeof runLiveDeploymentProcess}} [dependencies]
 */
export async function readLiveDeploymentAccountInventoryInChild(
  { env, signal, ...input },
  dependencies = {},
) {
  const selection = checkedSelection(input);
  const result = await (dependencies.run ?? runLiveDeploymentProcess)({
    file: process.execPath,
    args: [CHILD, FLAG],
    cwd: REPO,
    env,
    stdin: JSON.stringify(selection),
    timeoutMs: TIMEOUT_MS,
    phase: 'account-inventory',
    signal,
  });
  try {
    assert.ok(Buffer.byteLength(result.stdout) <= MAX_BYTES);
    return checkedInventory(JSON.parse(result.stdout), selection);
  } catch {
    // Child output can name foreign resources; never copy it into an error.
    throw new Error(FAILURE);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === CHILD) {
  try {
    assert.deepEqual(process.argv.slice(2), [FLAG]);
    const inventory = await readLiveDeploymentAccountInventory(
      await readOperatorJsonObjectStdin(MAX_BYTES, 'Account inventory'),
    );
    process.stdout.write(`${JSON.stringify(inventory)}\n`);
  } catch {
    process.stderr.write(`${FAILURE}\n`);
    process.exitCode = 1;
  }
}
