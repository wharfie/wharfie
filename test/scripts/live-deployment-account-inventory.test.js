/* eslint-disable jsdoc/require-param-description -- Offline provider read fixtures. */
import { describe, expect, it, jest } from '@jest/globals';

import {
  compareLiveDeploymentAccountInventory,
  readLiveDeploymentAccountInventory,
  readLiveDeploymentAccountInventoryInChild,
} from '../../scripts/live-deployment-account-inventory.js';
import { createAwsProviderScope } from '../../src/core/runtime/deployment-provider-scope.js';

const INSTANCE_ID = `wsnd1_${'A'.repeat(43)}`;
const SCOPE = createAwsProviderScope({
  partition: 'aws',
  accountId: '123456789012',
  region: 'us-east-2',
});
const AWS = {
  provider: 'aws',
  placement: 'us-east-2',
  deploymentInstanceId: INSTANCE_ID,
  dataRoot: null,
};
const HETZNER = { ...AWS, provider: 'hetzner', placement: 'fsn1' };

/** @param {Record<string, any>} [overrides] */
function awsPorts(overrides = {}) {
  const authority = {
    providerScope: SCOPE,
    resolveScope: jest.fn(async () => SCOPE),
    close: jest.fn(async () => {}),
    api: {
      describeInstances: jest.fn(async () => ({
        Reservations: [
          {
            Instances: [
              { InstanceId: 'i-0000000000000000a', State: { Name: 'running' } },
              {
                InstanceId: 'i-0000000000000000b',
                State: { Name: 'terminated' },
              },
            ],
          },
        ],
      })),
      describeVolumes: jest.fn(async (/** @type {any} */ { NextToken }) =>
        NextToken
          ? { Volumes: [{ VolumeId: 'vol-0000000000000000b' }] }
          : {
              Volumes: [{ VolumeId: 'vol-0000000000000000a' }],
              NextToken: 'next',
            },
      ),
      describeSecurityGroups: jest.fn(async () => ({
        SecurityGroups: [
          {
            GroupId: 'sg-0000000000000000a',
            Tags: [
              { Key: 'a', Value: 'private-tag' },
              { Key: 'b', Value: '2' },
            ],
          },
        ],
      })),
      ...overrides,
    },
  };
  return {
    authority,
    ports: { createAwsReadAuthority: async () => authority },
  };
}

/** @param {Record<string, any>} [overrides] */
function hetznerPorts(overrides = {}) {
  const api = {
    listServers: jest.fn(async (/** @type {object} */ filters) => {
      expect(filters).toEqual({});
      return [{ id: 7, name: 'private-name' }];
    }),
    listPrimaryIps: jest.fn(async () => [{ id: 8 }]),
    listFirewalls: jest.fn(async () => []),
  };
  return {
    api,
    readHetznerToken: () => 'private-token',
    requireHetznerBinding: jest.fn(async () => {}),
    createHetznerReadClient: () => api,
    ...overrides,
  };
}

describe('live deployment account inventory', () => {
  it('lists every page without ownership filters and ignores only tombstones', async () => {
    const { authority, ports } = awsPorts();
    const result = await readLiveDeploymentAccountInventory(AWS, ports);
    const ids = result.resources.map((/** @type {any} */ { id }) => id);
    expect(ids).toEqual([
      'i-0000000000000000a',
      'vol-0000000000000000a',
      'vol-0000000000000000b',
      'sg-0000000000000000a',
    ]);
    expect(result.providerScopeId).toBe(SCOPE.providerScopeId);
    for (const method of Object.values(authority.api))
      expect(method).toHaveBeenCalledWith({ Filters: [], MaxResults: 500 });
    expect(authority.close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('private-tag');
  });

  it('ignores response order but detects a changed description', async () => {
    const read = async (/** @type {any[]} */ Tags) =>
      await readLiveDeploymentAccountInventory(
        AWS,
        awsPorts({
          describeSecurityGroups: async () => ({
            SecurityGroups: [{ Tags, GroupId: 'sg-0000000000000000a' }],
          }),
        }).ports,
      );
    const [a, b] = [
      { Key: 'a', Value: '1' },
      { Key: 'b', Value: '2' },
    ];
    const before = await read([a, b]);
    expect(
      compareLiveDeploymentAccountInventory(before, await read([b, a])).status,
    ).toBe('unchanged');
    expect(
      compareLiveDeploymentAccountInventory(before, await read([a])),
    ).toMatchObject({
      status: 'changed',
      changed: ['securityGroup/sg-0000000000000000a'],
    });
  });

  it('refuses incomplete, excessive or wrong-account AWS evidence and closes its clients', async () => {
    const otherScope = createAwsProviderScope({
      partition: 'aws',
      accountId: '210987654321',
      region: 'us-east-2',
    });
    const denied = awsPorts({
      describeVolumes: async () => {
        throw new Error('denied');
      },
    });
    const excessive = awsPorts({
      describeSecurityGroups: async () => ({
        SecurityGroups: Array.from({ length: 1001 }, (_, index) => ({
          GroupId: `sg-${String(index).padStart(17, '0')}`,
        })),
      }),
    });
    const switched = awsPorts();
    switched.authority.resolveScope.mockResolvedValue(otherScope);
    for (const { authority, ports } of [denied, excessive, switched]) {
      await expect(
        readLiveDeploymentAccountInventory(AWS, ports),
      ).rejects.toThrow();
      expect(authority.close).toHaveBeenCalledTimes(1);
    }
    const before = await readLiveDeploymentAccountInventory(
      AWS,
      awsPorts().ports,
    );
    expect(() =>
      compareLiveDeploymentAccountInventory(before, {
        ...before,
        providerScopeId: otherScope.providerScopeId,
      }),
    ).toThrow();
  });

  it('lists the whole Hetzner project and requires the apply credential afterwards', async () => {
    const ports = hetznerPorts();
    const before = await readLiveDeploymentAccountInventory(HETZNER, ports);
    expect(ports.requireHetznerBinding).not.toHaveBeenCalled();
    expect(ports.api.listServers).toHaveBeenCalledTimes(1);
    const ids = before.resources.map((/** @type {any} */ { id }) => id);
    expect(ids).toEqual(['8', '7']);
    expect(JSON.stringify(before)).not.toContain('private');
    const after = { ...HETZNER, dataRoot: '/private/run/controller' };
    await readLiveDeploymentAccountInventory(after, ports);
    expect(ports.requireHetznerBinding).toHaveBeenCalledTimes(1);
    await expect(
      readLiveDeploymentAccountInventory(
        after,
        hetznerPorts({
          requireHetznerBinding: async () => {
            throw new Error('another project');
          },
        }),
      ),
    ).rejects.toThrow('another project');
  });

  it('keeps credentials off argv and stdin and rejects malformed child output', async () => {
    const inventory = await readLiveDeploymentAccountInventory(
      HETZNER,
      hetznerPorts(),
    );
    const env = { HCLOUD_TOKEN: 'private-token' };
    /** @param {unknown} document */
    const runner = (document) =>
      jest.fn(async (/** @type {any} */ _request) => ({
        stdout: JSON.stringify(document),
        stderr: '',
        status: 0,
        signal: /** @type {null} */ (null),
        durationMs: 1,
      }));
    const run = runner(inventory);
    const { signal } = new AbortController();
    const options = { ...HETZNER, env, signal };
    await expect(
      readLiveDeploymentAccountInventoryInChild(options, { run }),
    ).resolves.toEqual(inventory);
    const { env: childEnv, ...request } = run.mock.calls[0][0];
    expect(childEnv).toBe(env);
    expect(request.signal).toBe(signal);
    expect(JSON.stringify(request)).not.toContain('private-token');
    for (const change of [
      { provider: 'aws' },
      { placement: 'nbg1' },
      { resources: [...inventory.resources].reverse() },
      { secret: 'private-name' },
    ])
      await expect(
        readLiveDeploymentAccountInventoryInChild(
          { ...HETZNER, env },
          { run: runner({ ...inventory, ...change }) },
        ),
      ).rejects.toThrow('Live deployment account inventory failed.');
  });

  it('fails in the real child without credentials or a provider request', async () => {
    await expect(
      readLiveDeploymentAccountInventoryInChild({ ...HETZNER, env: {} }),
    ).rejects.toMatchObject({
      diagnostic: { phase: 'account-inventory', status: 1 },
    });
  });
});
