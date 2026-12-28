import { describe, expect, it, jest } from '@jest/globals';

import { createApplicationRevision } from '../../../../src/core/runtime/application-revision.js';
import { createArtifactRecord } from '../../../../src/core/runtime/artifact-record.js';
import { sha256Base64Url } from '../../../../src/core/runtime/content-id.js';
import {
  decodeHetznerPrimaryIp,
  decodeHetznerServer,
} from '../../../../src/core/runtime/providers/hetzner/api-documents.js';
import {
  HETZNER_DESTRUCTION_MAX_SETTLE_ATTEMPTS,
  HETZNER_DESTRUCTION_SETTLE_RETRY_DELAY_MILLISECONDS,
  convergeHetznerSingleNodeDestruction,
  createHetznerDeletionRecord,
  createHetznerDestructionAttempt,
  validateHetznerDeletionRecord,
  validateHetznerDestructionAttempt,
} from '../../../../src/core/runtime/providers/hetzner/single-node-destruction.js';
import { createHetznerSingleNodeProvisioningIntent } from '../../../../src/core/runtime/providers/hetzner/single-node-provisioning.js';
import {
  HETZNER_SMALL_SERVER_TYPE_CANDIDATES,
  resolveHetznerSingleNodePlan,
} from '../../../../src/core/runtime/providers/hetzner/single-node-plan.js';
import { createSingleNodeDeploymentDesired } from '../../../../src/core/runtime/single-node-deployment-desired.js';
import { createSingleNodeDeploymentIncarnationId } from '../../../../src/core/runtime/single-node-deployment-identity.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../../../../src/core/runtime/single-node-deployment-intent.js';

const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});
const LOCATION = Object.freeze({
  id: 1,
  name: 'fsn1',
  city: 'Falkenstein',
  country: 'DE',
  networkZone: 'eu-central',
});
const IMAGE = Object.freeze({
  id: 300_001,
  name: 'ubuntu-24.04',
  description: 'Ubuntu 24.04',
  type: 'system',
  status: 'available',
  architecture: 'x86',
  osFlavor: 'ubuntu',
  osVersion: '24.04',
  rapidDeploy: true,
  deprecation: null,
});
const IDS = Object.freeze({ firewall: 10, primaryIp: 11, server: 12 });
const ROLES = /** @type {const} */ (['server', 'primaryIp', 'firewall']);
const IPV4 = { id: IDS.primaryIp, ip: '203.0.113.7', blocked: false };
const API_LOCATION = { ...LOCATION, network_zone: LOCATION.networkZone };

/** @param {string|Buffer} value */
function digest(value) {
  return { algorithm: 'sha256', value: sha256Base64Url(value) };
}

/** @template T @param {T} value @returns {T} */
function clone(value) {
  return /** @type {T} */ (JSON.parse(JSON.stringify(value)));
}

/** @param {string} name */
function serverType(name) {
  return {
    id: { cx23: 114, cpx12: 108, cpx22: 109 }[name],
    name,
    architecture: 'x86',
    cores: 2,
    memory: 4,
    disk: 40,
    locations: [
      {
        ...LOCATION,
        available: true,
        recommended: name === 'cx23',
        deprecation: null,
      },
    ],
  };
}

function makeDesired() {
  const revision = createApplicationRevision({
    contract: {
      schemaVersion: 4,
      app: { id: 'destroy-test' },
      cli: {
        entrypoint: {
          kind: 'node',
          path: 'src/cli.js',
          export: 'main',
        },
      },
      activities: {
        greet: {
          entrypoint: {
            kind: 'node',
            path: 'src/greet.js',
            export: 'greet',
          },
        },
      },
    },
    inputs: {
      source: { format: 'wharfie-source-tree-v1', digest: digest('source') },
      dependencies: {
        format: 'wharfie-npm-package-lock-v3-closure-v1',
        digest: digest('dependencies'),
      },
      runtime: { format: 'wharfie-runtime-v1', digest: digest('runtime') },
    },
  });
  const bytes = Buffer.from('exact Linux SEA payload');
  const artifactRecord = createArtifactRecord({
    bytes,
    revision,
    target: TARGET,
    provenance: {
      schemaVersion: 1,
      builder: {
        name: '@wharfie/wharfie',
        version: '0.0.15',
        runtimeDigest: revision.inputs.runtime.digest,
        toolchainDigest: digest('toolchain'),
      },
      node: {
        version: TARGET.nodeVersion,
        archive: {
          fileName: `node-v${TARGET.nodeVersion}-linux-x64.tar.gz`,
          digest: digest('node-archive'),
        },
        binary: { digest: digest('node-binary') },
      },
      dependencies: {
        lock: revision.inputs.dependencies,
        digest: digest('dependency-closure'),
      },
      signing: { mode: 'unsigned' },
    },
  });
  const deploymentIntent = createSingleNodeDeploymentIntent({
    deployment: { id: 'production' },
    appId: 'destroy-test',
    target: TARGET,
    mode: SINGLE_NODE_DEPLOYMENT_MODE,
    machine: SINGLE_NODE_MACHINE,
    access: {
      kind: 'public-ssh',
      allowedIpv4: ['203.0.113.7/32'],
    },
    provider: { kind: 'hetzner', location: LOCATION.name },
  });
  return createSingleNodeDeploymentDesired({
    intent: deploymentIntent,
    revision,
    artifactRecord,
    observation: {
      artifactId: artifactRecord.artifactId,
      byteDigest: artifactRecord.byteDigest,
      size: artifactRecord.size,
    },
  });
}

async function makeIntent() {
  const plan = await resolveHetznerSingleNodePlan({
    desired: makeDesired(),
    api: {
      listLocations: async () => [LOCATION],
      listServerTypes: async () =>
        HETZNER_SMALL_SERVER_TYPE_CANDIDATES.map(serverType),
      listImages: async () => [IMAGE],
      listFirewalls: async () => [],
      listPrimaryIps: async () => [],
      listServers: async () => [],
    },
  });
  const cloudInitBytes = Buffer.from('#cloud-config\n');
  return createHetznerSingleNodeProvisioningIntent({
    plan,
    incarnationId: createSingleNodeDeploymentIncarnationId(
      Buffer.alloc(32, 27),
    ),
    ownershipNonces: {
      firewall: sha256Base64Url('destroy-firewall-nonce'),
      primaryIp: sha256Base64Url('destroy-primary-ip-nonce'),
      server: sha256Base64Url('destroy-server-nonce'),
    },
    cloudInitDigest: digest(cloudInitBytes),
  });
}

/** @param {Awaited<ReturnType<typeof makeIntent>>} intent @param {Record<string, unknown>} [network] */
function serverSnapshot(intent, network = {}) {
  return decodeHetznerServer({
    id: IDS.server,
    name: intent.resources.server.ownership.name,
    labels: intent.resources.server.ownership.labels,
    status: 'running',
    public_net: { ipv4: IPV4, ipv6: null, ...network },
    location: API_LOCATION,
    server_type: { id: 114, name: 'cx23' },
    image: { id: IMAGE.id, name: IMAGE.name },
    locked: false,
    protection: { delete: false },
  });
}

/**
 * @param {Awaited<ReturnType<typeof makeIntent>>} intent
 * @param {{initiallyAbsent?: boolean, lostResponseRole?: string, attemptFailure?: boolean, deletionRecordFailure?: boolean, waitFailure?: boolean, leaveServerPresent?: boolean}} [options]
 */
function makeProvider(intent, options = {}) {
  const resources = {
    firewall: {
      id: IDS.firewall,
      name: intent.resources.firewall.ownership.name,
      labels: intent.resources.firewall.ownership.labels,
      appliedTo: [],
    },
    primaryIp: {
      ...decodeHetznerPrimaryIp({
        ...IPV4,
        name: intent.resources.primaryIp.ownership.name,
        labels: intent.resources.primaryIp.ownership.labels,
        type: 'ipv4',
        assignee_id: IDS.server,
        assignee_type: 'server',
        auto_delete: false,
        location: API_LOCATION,
        protection: { delete: false },
      }),
    },
    server: { ...serverSnapshot(intent) },
  };
  /** @type {Record<string, any[]>} */
  const state = {
    firewall: options.initiallyAbsent ? [] : [resources.firewall],
    primaryIp: options.initiallyAbsent ? [] : [resources.primaryIp],
    server: options.initiallyAbsent ? [] : [resources.server],
  };
  const events = /** @type {string[]} */ ([]);
  const attempts = /** @type {any[]} */ ([]);
  const deletions = /** @type {any[]} */ ([]);

  /** @param {string} role @param {any} query */
  function list(role, query) {
    return state[role].filter(
      (item) =>
        (query.name === undefined || item.name === query.name) &&
        (query.labelSelector === undefined ||
          query.labelSelector.split(',').every((/** @type {string} */ part) => {
            const separator = part.indexOf('=');
            return (
              item.labels[part.slice(0, separator)] ===
              part.slice(separator + 1)
            );
          })),
    );
  }

  /** @param {string} role @param {number} id */
  function get(role, id) {
    const item = state[role].find((candidate) => candidate.id === id);
    if (item === undefined) {
      const error = /** @type {Error & {status?: number}} */ (
        new Error('provider error may contain hcloud-secret-token')
      );
      error.status = 404;
      throw error;
    }
    return item;
  }

  function finishServerDeletion() {
    state.server = state.server.filter((item) => item.id !== IDS.server);
    resources.primaryIp.assigneeId = null;
    resources.primaryIp.assigneeType = 'unassigned';
  }

  /** @param {string} role @param {number} id */
  function remove(role, id) {
    events.push(`delete:${role}`);
    if (role === 'server' && id === IDS.server) {
      if (!options.leaveServerPresent) finishServerDeletion();
    } else {
      state[role] = state[role].filter((item) => item.id !== id);
    }
    if (options.lostResponseRole === role) {
      throw new Error('transport error carried hcloud-secret-token');
    }
    return role === 'server'
      ? { id: 500, status: 'running', error: null }
      : undefined;
  }

  const api = {
    listServers: jest.fn(async (/** @type {any} */ query) =>
      list('server', query),
    ),
    getServer: jest.fn(async (/** @type {number} */ id) => get('server', id)),
    deleteServer: jest.fn(async (/** @type {number} */ id) =>
      remove('server', id),
    ),
    listPrimaryIps: jest.fn(async (/** @type {any} */ query) =>
      list('primaryIp', query),
    ),
    getPrimaryIp: jest.fn(async (/** @type {number} */ id) =>
      get('primaryIp', id),
    ),
    deletePrimaryIp: jest.fn(async (/** @type {number} */ id) =>
      remove('primaryIp', id),
    ),
    listFirewalls: jest.fn(async (/** @type {any} */ query) =>
      list('firewall', query),
    ),
    getFirewall: jest.fn(async (/** @type {number} */ id) =>
      get('firewall', id),
    ),
    deleteFirewall: jest.fn(async (/** @type {number} */ id) =>
      remove('firewall', id),
    ),
  };
  const waitForAction = jest.fn(async (/** @type {number} */ id) => {
    events.push(`wait:${id}`);
    if (options.waitFailure) {
      throw new Error('action error carried hcloud-secret-token');
    }
  });
  const recordDestroyAttempt = jest.fn(async (/** @type {any} */ record) => {
    events.push(`attempt:${record.role}`);
    attempts.push(record);
    if (options.attemptFailure) {
      throw new Error('storage error carried hcloud-secret-token');
    }
  });
  const recordDeletion = jest.fn(async (/** @type {any} */ record) => {
    events.push(`absent:${record.role}`);
    deletions.push(record);
    if (options.deletionRecordFailure) {
      throw new Error('storage error carried hcloud-secret-token');
    }
  });
  return {
    api,
    finishServerDeletion,
    state,
    events,
    attempts,
    deletions,
    waitForAction,
    recordDestroyAttempt,
    recordDeletion,
  };
}

/** @param {ReturnType<typeof makeProvider>} provider */
function convergenceEffects(provider) {
  return {
    api: provider.api,
    waitForAction: provider.waitForAction,
    recordDestroyAttempt: provider.recordDestroyAttempt,
    recordDeletion: provider.recordDeletion,
    wait: async () => undefined,
  };
}

/** @param {ReturnType<typeof makeProvider>} provider */
function recoveryEvidence(provider) {
  const empty = { server: null, primaryIp: null, firewall: null };
  return {
    storedDestroyAttempts: {
      ...empty,
      ...Object.fromEntries(
        provider.attempts.map((record) => [record.role, record]),
      ),
    },
    storedDeletionRecords: {
      ...empty,
      ...Object.fromEntries(
        provider.deletions.map((record) => [record.role, record]),
      ),
    },
  };
}

/** @param {ReturnType<typeof makeProvider>} provider @param {readonly string[]} roles */
function expectMutations(provider, roles) {
  expect(provider.api.deleteServer.mock.calls).toEqual(
    roles.includes('server') ? [[IDS.server]] : [],
  );
  expect(provider.api.deletePrimaryIp.mock.calls).toEqual(
    roles.includes('primaryIp') ? [[IDS.primaryIp]] : [],
  );
  expect(provider.api.deleteFirewall.mock.calls).toEqual(
    roles.includes('firewall') ? [[IDS.firewall]] : [],
  );
}

/**
 * @param {Awaited<ReturnType<typeof makeIntent>>} intent
 * @param {ReturnType<typeof makeProvider>} provider
 */
async function rejectionBeforeFence(intent, provider) {
  const outcome = await convergeHetznerSingleNodeDestruction({
    intent,
    storedResourceIds: IDS,
    ...convergenceEffects(provider),
  }).catch((/** @type {unknown} */ error) => error);
  expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
  expect(provider.recordDeletion).not.toHaveBeenCalled();
  expectMutations(provider, []);
  return outcome;
}

describe('Hetzner single-node destruction convergence', () => {
  it.each(ROLES)(
    'never deletes a %s look-alike with missing, foreign or copied ownership labels',
    async (role) => {
      const intent = await makeIntent();
      for (const key of [
        'missing',
        'wharfie.dev/incarnation',
        'wharfie.dev/role',
        'copied',
      ]) {
        const provider = makeProvider(intent);
        // Exercise the IP while still attached to a live owned server.
        if (role === 'firewall') {
          provider.finishServerDeletion();
          provider.state.primaryIp = [];
        }
        const [resource] = provider.state[role];
        if (key === 'copied') resource.id = 98765;
        else
          resource.labels =
            key === 'missing' ? {} : { ...resource.labels, [key]: 'foreign' };
        await expect(
          convergeHetznerSingleNodeDestruction({
            intent,
            storedResourceIds: IDS,
            ...convergenceEffects(provider),
          }),
        ).rejects.toMatchObject({
          code: 'HETZNER_DESTRUCTION_CONFLICT',
          role,
        });
        expectMutations(provider, []);
        expect(provider.deletions.map((record) => record.role)).not.toContain(
          role,
        );
      }
    },
  );

  it.each(ROLES)(
    'refuses a matching %s name and ID with a changed ownership nonce after the fence',
    async (role) => {
      const intent = await makeIntent();
      const provider = makeProvider(intent);
      const input = {
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      };
      const conflict = {
        code: 'HETZNER_DESTRUCTION_CONFLICT',
        role,
        reason: 'labels-mismatch',
      };
      await expect(
        convergeHetznerSingleNodeDestruction({
          ...input,
          recordDestroyAttempt: async (
            /** @type {{role: string}} */ attempt,
          ) => {
            await provider.recordDestroyAttempt(attempt);
            if (attempt.role !== role) return;
            const [resource] = provider.state[role];
            resource.labels = {
              ...resource.labels,
              'wharfie.dev/nonce': 'other-owner',
            };
          },
        }),
      ).rejects.toMatchObject(conflict);
      await expect(
        convergeHetznerSingleNodeDestruction({
          ...input,
          ...recoveryEvidence(provider),
        }),
      ).rejects.toMatchObject(conflict);
      const prior = ROLES.slice(0, ROLES.indexOf(role));
      expectMutations(provider, prior);
      expect(provider.attempts.map((record) => record.role)).toEqual([
        ...prior,
        role,
      ]);
      expect(provider.deletions.map((record) => record.role)).toEqual(prior);
    },
  );

  it.each([
    ['look-alike name', 'name-mismatch'],
    ['copied labels', 'multiple-matches'],
    ['replacement ID', 'stored-id-mismatch'],
  ])('refuses conflicting server inventory: %s', async (kind, reason) => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const [server] = provider.state.server;
    const copy = { ...server, id: 123, name: `${server.name}-copy` };
    if (kind === 'look-alike name') server.name = copy.name;
    if (kind === 'copied labels') provider.state.server.push(copy);
    if (kind === 'replacement ID') server.id = copy.id;
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'server',
      reason,
    });
    expectMutations(provider, []);
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.recordDeletion).not.toHaveBeenCalled();
  });

  it('refuses an address assigned during the journal write even when the ID read still shows it detached', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const [ip] = provider.state.primaryIp;
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
        recordDestroyAttempt: async (/** @type {{role: string}} */ attempt) => {
          await provider.recordDestroyAttempt(attempt);
          if (attempt.role === 'primaryIp') {
            provider.api.listPrimaryIps.mockResolvedValueOnce([
              { ...ip, assigneeType: 'server', assigneeId: 123 },
            ]);
          }
        },
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'primaryIp',
      reason: 'unexpected-attachment',
    });
    expectMutations(provider, ['server']);
    expect(provider.deletions.map((record) => record.role)).toEqual(['server']);
  });

  it('blocks server deletion when a foreign primary IP would be auto-deleted', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    // The journaled address is detached. The current assignment belongs to
    // another owner and can be lost as a side effect of deleting the server.
    const publicIpv4 = { id: 123, ip: '203.0.113.10', blocked: false };
    provider.state.server[0] = serverSnapshot(intent, { ipv4: publicIpv4 });
    provider.state.primaryIp[0].assigneeId = null;
    provider.state.primaryIp.push({
      ...publicIpv4,
      name: 'operator-address',
      type: 'ipv4',
      labels: {},
      autoDelete: true,
      assigneeType: 'server',
      assigneeId: IDS.server,
    });

    const outcome = await rejectionBeforeFence(intent, provider);
    expect(outcome).toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'server',
      reason: 'unexpected-attachment',
    });
    expect(`${outcome} ${JSON.stringify(outcome)}`).not.toMatch(
      /operator-address|203\.0\.113/u,
    );
  });

  it.each([
    ['missing IPv4 ID', { ipv4: { ip: IPV4.ip, blocked: false } }],
    ['null IPv4 ID', { ipv4: { ...IPV4, id: null } }],
    [
      'IPv6 assignment',
      { ipv6: { id: 123, ip: '2001:db8::/64', blocked: false } },
    ],
    ['contradictory empty IPv4 slot', { ipv4: null }],
  ])('rejects server ownership with %s before fencing', async (_, network) => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const snapshot = serverSnapshot(intent, network);
    if ('ipv4' in network && network.ipv4 === null) {
      // A later matching label/ID read cannot override the empty name read.
      provider.api.listServers.mockResolvedValueOnce([snapshot]);
    } else {
      provider.state.server = [snapshot];
    }
    expect(await rejectionBeforeFence(intent, provider)).toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'server',
      reason: 'unexpected-attachment',
    });
  });

  it('rejects an empty server slot when the Primary IP still reports an assignment', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.state.server = [serverSnapshot(intent, { ipv4: null })];
    expect(await rejectionBeforeFence(intent, provider)).toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'primaryIp',
      reason: 'unexpected-attachment',
    });
  });

  it('requires an exact Primary IP ID read even when both lists match', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.api.getPrimaryIp.mockRejectedValueOnce({ status: 404 });
    expect(await rejectionBeforeFence(intent, provider)).toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'primaryIp',
      reason: 'unexpected-attachment',
    });
  });

  it('sanitizes Primary IP inventory failures even if the provider echoes the internal code', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.api.listPrimaryIps.mockRejectedValueOnce({
      code: 'HETZNER_DESTRUCTION_READ_FAILED',
      message: 'provider detail hcloud-secret-token',
    });
    expect(await rejectionBeforeFence(intent, provider)).toMatchObject({
      code: 'HETZNER_DESTRUCTION_READ_FAILED',
      role: 'primaryIp',
      message: 'Hetzner primaryIp ownership inventory failed.',
    });
  });

  it('removes an explicitly addressless server but leaves a coexisting look-alike untouched', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const owned = serverSnapshot(intent, { ipv4: null });
    const other = { id: 123, name: `${owned.name}-copy`, labels: {} };
    provider.state.server = [other, owned];
    provider.state.primaryIp[0].assigneeId = null;
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expectMutations(provider, ROLES);
    expect(provider.state.server).toEqual([other]);
  });

  it.each([
    ['wrong assignee', { assigneeId: 123 }, 'unexpected-attachment'],
    ['wrong IP', { ip: '203.0.113.10' }, 'unexpected-attachment'],
    ['wrong labels', { labels: {} }, 'spec-mismatch'],
  ])(
    'blocks server deletion for %s in the Primary IP ID read',
    async (_, change, reason) => {
      const intent = await makeIntent();
      const provider = makeProvider(intent);
      provider.api.getPrimaryIp.mockResolvedValueOnce({
        ...provider.state.primaryIp[0],
        ...change,
      });
      expect(await rejectionBeforeFence(intent, provider)).toMatchObject({
        code: 'HETZNER_DESTRUCTION_CONFLICT',
        role: 'primaryIp',
        reason,
      });
      expect(provider.api.getPrimaryIp.mock.calls).toEqual([[IDS.primaryIp]]);
    },
  );

  it('checks Primary IP retention in the label snapshot after the server fence and on restart', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const [ip] = provider.state.primaryIp;
    const input = {
      intent,
      storedResourceIds: IDS,
      ...convergenceEffects(provider),
    };
    const conflict = {
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'primaryIp',
      reason: 'unexpected-attachment',
    };
    await expect(
      convergeHetznerSingleNodeDestruction({
        ...input,
        recordDestroyAttempt: async (/** @type {any} */ attempt) => {
          await provider.recordDestroyAttempt(attempt);
          provider.api.listPrimaryIps
            .mockResolvedValueOnce([ip])
            .mockResolvedValueOnce([{ ...ip, autoDelete: true }]);
        },
      }),
    ).rejects.toMatchObject(conflict);
    ip.autoDelete = true;
    await expect(
      convergeHetznerSingleNodeDestruction({
        ...input,
        ...recoveryEvidence(provider),
      }),
    ).rejects.toMatchObject(conflict);
    expect(provider.attempts.map((record) => record.role)).toEqual(['server']);
    expect(provider.recordDeletion).not.toHaveBeenCalled();
    expectMutations(provider, []);
  });

  it.each(ROLES)(
    'resumes after losing the %s DELETE reply and the first readback',
    async (role) => {
      const intent = await makeIntent();
      const provider = makeProvider(intent, { lostResponseRole: role });
      const { api } = provider;
      const input = {
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      };
      const get = {
        server: api.getServer,
        primaryIp: api.getPrimaryIp,
        firewall: api.getFirewall,
      }[role];
      const remove = {
        server: api.deleteServer,
        primaryIp: api.deletePrimaryIp,
        firewall: api.deleteFirewall,
      }[role];
      const commit = remove.getMockImplementation();
      if (!commit) throw new Error('missing DELETE fake');
      remove.mockImplementationOnce(async (id) => {
        get.mockRejectedValueOnce(new Error('readback interrupted'));
        return commit(id);
      });

      await expect(
        convergeHetznerSingleNodeDestruction(input),
      ).rejects.toMatchObject({
        code: 'HETZNER_DESTRUCTION_READ_FAILED',
        role,
      });
      const prior = ROLES.slice(0, ROLES.indexOf(role));
      expectMutations(provider, [...prior, role]);
      expect(provider.attempts.map((record) => record.role)).toEqual([
        ...prior,
        role,
      ]);
      expect(provider.deletions.map((record) => record.role)).toEqual(prior);
      expect(provider.state[role]).toEqual([]);
      get.mockClear();

      await expect(
        convergeHetznerSingleNodeDestruction({
          ...input,
          ...recoveryEvidence(provider),
        }),
      ).resolves.toMatchObject({ status: 'destroyed' });
      expect(get.mock.calls).toEqual([[IDS[role]]]);
      expectMutations(provider, ROLES);
      expect(provider.attempts.map((record) => record.role)).toEqual(ROLES);
      expect(provider.deletions.map((record) => record.role)).toEqual(ROLES);
      expect(provider.deletions[prior.length].destroyAttemptId).toBe(
        provider.attempts[prior.length].attemptId,
      );
      expect(provider.state).toEqual({
        server: [],
        primaryIp: [],
        firewall: [],
      });
    },
  );

  it('cannot settle a lost DELETE reply while the owned address survives', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.api.deletePrimaryIp.mockRejectedValueOnce(new Error('lost reply'));
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_MUTATION_UNRESOLVED',
      role: 'primaryIp',
    });
    expectMutations(provider, ['server', 'primaryIp']);
    expect(provider.deletions.map((record) => record.role)).toEqual(['server']);
    expect(provider.state.primaryIp).toMatchObject([{ id: IDS.primaryIp }]);
  });

  it('deletes exact persisted IDs in dependency order and durably records every boundary', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);

    const result = await convergeHetznerSingleNodeDestruction({
      intent,
      storedResourceIds: IDS,
      ...convergenceEffects(provider),
    });

    expect(provider.events).toEqual([
      'attempt:server',
      'delete:server',
      'wait:500',
      'absent:server',
      'attempt:primaryIp',
      'delete:primaryIp',
      'absent:primaryIp',
      'attempt:firewall',
      'delete:firewall',
      'absent:firewall',
    ]);
    expect(provider.api.deleteServer).toHaveBeenCalledWith(IDS.server);
    expect(provider.api.deletePrimaryIp).toHaveBeenCalledWith(IDS.primaryIp);
    expect(provider.api.deleteFirewall).toHaveBeenCalledWith(IDS.firewall);
    expect(provider.attempts).toHaveLength(3);
    expect(provider.deletions).toHaveLength(3);
    for (const attempt of provider.attempts) {
      expect(
        validateHetznerDestructionAttempt(
          attempt,
          intent,
          attempt.role,
          /** @type {Readonly<Record<string, number>>} */ (IDS)[attempt.role],
        ),
      ).toEqual(attempt);
    }
    for (const deletion of provider.deletions) {
      const attempt = provider.attempts.find(
        (candidate) => candidate.role === deletion.role,
      );
      expect(
        validateHetznerDeletionRecord(
          deletion,
          intent,
          deletion.role,
          /** @type {Readonly<Record<string, number>>} */ (IDS)[deletion.role],
          attempt,
        ),
      ).toEqual(deletion);
    }
    expect(result).toMatchObject({
      status: 'destroyed',
      provisioningIntentId: intent.provisioningIntentId,
      resources: {
        server: { providerResourceId: IDS.server, state: 'absent' },
        primaryIp: { providerResourceId: IDS.primaryIp, state: 'absent' },
        firewall: { providerResourceId: IDS.firewall, state: 'absent' },
      },
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('hcloud-secret-token');
  });

  it('does not issue DELETE until its exact attempt is durably recorded', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { attemptFailure: true });

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_ATTEMPT_RECORD_FAILED',
      role: 'server',
    });
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(provider.events).toEqual(['attempt:server']);
  });

  it('recovers an ambiguous DELETE only by proving the same owned ID absent', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { lostResponseRole: 'server' });

    const result = await convergeHetznerSingleNodeDestruction({
      intent,
      storedResourceIds: IDS,
      ...convergenceEffects(provider),
    });

    expect(result.status).toBe('destroyed');
    expect(provider.events.slice(0, 3)).toEqual([
      'attempt:server',
      'delete:server',
      'absent:server',
    ]);
    expect(JSON.stringify(result)).not.toContain('hcloud-secret-token');
  });

  it('reuses a stored attempt to retry the same exact provider ID', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const serverAttempt = createHetznerDestructionAttempt(
      intent,
      'server',
      IDS.server,
    );

    await convergeHetznerSingleNodeDestruction({
      intent,
      storedResourceIds: IDS,
      storedDestroyAttempts: {
        server: serverAttempt,
        primaryIp: null,
        firewall: null,
      },
      ...convergenceEffects(provider),
    });

    expect(provider.recordDestroyAttempt).toHaveBeenCalledTimes(2);
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalledWith(
      serverAttempt,
    );
    expect(provider.events[0]).toBe('delete:server');
  });

  it('records already-absent exact IDs without inventing delete attempts', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { initiallyAbsent: true });

    await convergeHetznerSingleNodeDestruction({
      intent,
      storedResourceIds: IDS,
      ...convergenceEffects(provider),
    });

    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(provider.api.deleteFirewall).not.toHaveBeenCalled();
    expect(provider.deletions).toHaveLength(3);
    expect(
      provider.deletions.every(
        (deletion) => deletion.destroyAttemptId === null,
      ),
    ).toBe(true);
  });

  it('accepts stored deletion evidence only while the exact ID remains absent', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { initiallyAbsent: true });
    const attempt = createHetznerDestructionAttempt(
      intent,
      'server',
      IDS.server,
    );
    const deletion = createHetznerDeletionRecord(
      intent,
      'server',
      IDS.server,
      attempt,
    );

    await convergeHetznerSingleNodeDestruction({
      intent,
      storedResourceIds: IDS,
      storedDestroyAttempts: {
        server: attempt,
        primaryIp: null,
        firewall: null,
      },
      storedDeletionRecords: {
        server: deletion,
        primaryIp: null,
        firewall: null,
      },
      ...convergenceEffects(provider),
    });
    expect(provider.recordDeletion).toHaveBeenCalledTimes(2);
    expect(provider.recordDeletion).not.toHaveBeenCalledWith(deletion);

    provider.state.server.push({
      id: IDS.server,
      name: intent.resources.server.ownership.name,
      labels: intent.resources.server.ownership.labels,
    });
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        storedDestroyAttempts: {
          server: attempt,
          primaryIp: null,
          firewall: null,
        },
        storedDeletionRecords: {
          server: deletion,
          primaryIp: null,
          firewall: null,
        },
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_RESOURCE_REAPPEARED',
      role: 'server',
    });
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
  });

  it('fails closed on ownership drift and never deletes a classified conflict', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.state.server[0].labels = {
      ...provider.state.server[0].labels,
      'wharfie.dev/spec': 'sha256-wrong',
    };

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'server',
    });
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
  });

  it.each([
    'servers',
    'label selector',
    'contradictory list',
    'attached during journal write',
    'missing targets',
  ])(
    'refuses to delete a firewall with %s after the owned server disappears',
    async (kind) => {
      const intent = await makeIntent();
      const provider = makeProvider(intent);
      provider.finishServerDeletion();
      provider.state.primaryIp = [];
      const [firewall] = provider.state.firewall;
      const targets = Array.from({ length: 6 }, (_, i) => ({
        type: 'server',
        serverId: 100 + i,
        labelSelector: null,
        appliedToResources: [],
      }));
      if (kind === 'contradictory list') {
        provider.api.listFirewalls.mockResolvedValueOnce([
          { ...firewall, appliedTo: targets },
        ]);
      } else if (kind === 'attached during journal write') {
        provider.recordDestroyAttempt.mockImplementationOnce(async () => {
          firewall.appliedTo = targets;
        });
      } else if (kind === 'missing targets') {
        delete firewall.appliedTo;
      } else {
        firewall.appliedTo =
          kind === 'servers'
            ? targets
            : [
                {
                  type: 'label_selector',
                  serverId: null,
                  labelSelector: 'team=other',
                  appliedToResources: [],
                },
              ];
      }
      await expect(
        convergeHetznerSingleNodeDestruction({
          intent,
          storedResourceIds: IDS,
          ...convergenceEffects(provider),
        }),
      ).rejects.toMatchObject({
        code: 'HETZNER_DESTRUCTION_CONFLICT',
        role: 'firewall',
        reason: 'unexpected-attachment',
      });
      expect(provider.api.deleteFirewall).not.toHaveBeenCalled();
      expect(provider.deletions.map((record) => record.role)).not.toContain(
        'firewall',
      );
    },
  );

  it('refuses to delete an address assigned to another server', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.finishServerDeletion();
    Object.assign(provider.state.primaryIp[0], {
      assigneeId: 123,
      assigneeType: 'server',
    });
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'primaryIp',
      reason: 'unexpected-attachment',
    });
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(provider.api.deleteFirewall).not.toHaveBeenCalled();
  });

  it('rejects conflicting ownership even when a later exact ID read matches', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    provider.api.listServers.mockResolvedValueOnce([
      { ...provider.state.server[0], labels: {} },
    ]);
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_CONFLICT',
      role: 'server',
    });
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
  });

  it('will not use ownership discovery as deletion authority without a stored ID', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: { ...IDS, server: null },
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_RESOURCE_ID_REQUIRED',
      role: 'server',
    });
    expect(provider.api.deleteServer).not.toHaveBeenCalled();
  });

  it('does not advance to dependent deletion while an action leaves the server present', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, {
      waitFailure: true,
      leaveServerPresent: true,
    });

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_ACTION_UNRESOLVED',
      role: 'server',
    });
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(provider.api.deleteFirewall).not.toHaveBeenCalled();
    expect(provider.events.join(' ')).not.toContain('hcloud-secret-token');
  });

  it('polls a still-visible server to absence without issuing a second DELETE', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { leaveServerPresent: true });
    const wait = jest.fn(async (milliseconds) => {
      expect(milliseconds).toBe(
        HETZNER_DESTRUCTION_SETTLE_RETRY_DELAY_MILLISECONDS,
      );
      provider.finishServerDeletion();
    });

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
        wait,
      }),
    ).resolves.toMatchObject({ status: 'destroyed' });

    expect(wait).toHaveBeenCalledTimes(1);
    expect(provider.api.deleteServer).toHaveBeenCalledTimes(1);
    expect(provider.api.deletePrimaryIp).toHaveBeenCalledTimes(1);
    expect(provider.api.deleteFirewall).toHaveBeenCalledTimes(1);
    expect(provider.events.indexOf('absent:server')).toBeLessThan(
      provider.events.indexOf('delete:primaryIp'),
    );
  });

  it('leaves a bounded settle timeout durably retryable without false absence', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { leaveServerPresent: true });
    const wait = jest.fn(async () => undefined);

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
        wait,
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_NOT_SETTLED',
      role: 'server',
    });

    expect(wait).toHaveBeenCalledTimes(
      HETZNER_DESTRUCTION_MAX_SETTLE_ATTEMPTS - 1,
    );
    expect(provider.api.deleteServer).toHaveBeenCalledTimes(1);
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(provider.api.deleteFirewall).not.toHaveBeenCalled();
    expect(provider.attempts).toHaveLength(1);
    expect(provider.deletions).toHaveLength(0);

    provider.finishServerDeletion();
    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        storedDestroyAttempts: {
          server: provider.attempts[0],
          primaryIp: null,
          firewall: null,
        },
        ...convergenceEffects(provider),
        wait,
      }),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expect(provider.api.deleteServer).toHaveBeenCalledTimes(1);
  });

  it('rejects tampered or mismatched persisted evidence before provider effects', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent);
    const attempt = createHetznerDestructionAttempt(
      intent,
      'server',
      IDS.server,
    );
    const tampered = /** @type {any} */ (clone(attempt));
    tampered.providerResourceId = IDS.primaryIp;

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        storedDestroyAttempts: {
          server: tampered,
          primaryIp: null,
          firewall: null,
        },
        ...convergenceEffects(provider),
      }),
    ).rejects.toThrow(
      'hetznerDestruction.storedDestroyAttempts.server does not match its exact destroy authority.',
    );
    expect(provider.api.listServers).not.toHaveBeenCalled();
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
  });

  it('fails safely if durable absence recording fails after provider absence', async () => {
    const intent = await makeIntent();
    const provider = makeProvider(intent, { deletionRecordFailure: true });

    await expect(
      convergeHetznerSingleNodeDestruction({
        intent,
        storedResourceIds: IDS,
        ...convergenceEffects(provider),
      }),
    ).rejects.toMatchObject({
      code: 'HETZNER_DESTRUCTION_DELETION_RECORD_FAILED',
      role: 'server',
    });
    expect(provider.api.deleteServer).toHaveBeenCalledTimes(1);
    expect(provider.api.deletePrimaryIp).not.toHaveBeenCalled();
    expect(JSON.stringify(provider.events)).not.toContain(
      'hcloud-secret-token',
    );
  });
});
