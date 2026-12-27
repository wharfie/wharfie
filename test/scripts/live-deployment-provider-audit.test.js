import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import { createLiveDeploymentCleanupChildAuditor } from '../../scripts/live-deployment-audit-child.js';
import { createLiveDeploymentCleanupAuditor } from '../../scripts/live-deployment-provider-audit.js';
import { sha256Base64Url } from '../../src/core/runtime/content-id.js';
import { createAwsProviderScope } from '../../src/core/runtime/deployment-provider-scope.js';
import { getAwsSingleNodeDeploymentInventoryFilters } from '../../src/core/runtime/providers/aws/ownership.js';
import { createAwsSingleNodeRunInstancesClientToken } from '../../src/core/runtime/providers/aws/resource-identity.js';
import { AWS_UNTRACKED_ID_LIMIT } from '../../src/core/runtime/providers/aws/single-node-inventory.js';
import {
  createAwsDeletionRecord,
  createAwsProvisionedResourceRecord,
  createAwsProvisioningMutationAttempt,
} from '../../src/core/runtime/providers/aws/single-node-journal-evidence.js';
import { resolveAwsSingleNodePlan } from '../../src/core/runtime/providers/aws/single-node-plan.js';
import { createAwsSingleNodeProvisioningIntent } from '../../src/core/runtime/providers/aws/single-node-provisioning-intent.js';
import { HetznerApiError } from '../../src/core/runtime/providers/hetzner/api-client.js';
import { getHetznerDeploymentLabelSelector } from '../../src/core/runtime/providers/hetzner/ownership.js';
import { createHetznerProvisioningMutationAttempt } from '../../src/core/runtime/providers/hetzner/single-node-provisioning.js';
import { createSingleNodeDeploymentDesired } from '../../src/core/runtime/single-node-deployment-desired.js';
import { createSingleNodeDeploymentIntent } from '../../src/core/runtime/single-node-deployment-intent.js';
import {
  advanceSingleNodeDeploymentJournal,
  completeSingleNodeDeploymentMutation,
  createSingleNodeDeploymentJournal,
  prepareSingleNodeDeploymentMutation,
  prepareSingleNodeDeploymentMutations,
  recordSingleNodeDeploymentAbsentAwsRootVolume,
  recordSingleNodeDeploymentAwsComputeObservation,
  recordSingleNodeDeploymentAwsUntrackedIds,
  recordSingleNodeDeploymentDeletion,
} from '../../src/core/runtime/single-node-deployment-journal.js';
import {
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusInitialJournal,
} from '../runtime/fixtures/single-node-status-fixture.js';

const DATA_ROOT = '/private/live-acceptance/controller';
const AWS_SCOPE = createAwsProviderScope({
  partition: 'aws',
  accountId: '123456789012',
  region: 'us-east-2',
});
const AWS_IDS = {
  instance: 'i-0123456789abcdef0',
  rootVolume: 'vol-0123456789abcdef0',
  securityGroup: 'sg-0123456789abcdef0',
};
/** @type {Awaited<ReturnType<typeof createSingleNodeStatusAuthorityFixture>>} */
let fixture;
/** @type {Record<string, any>} */
let awsJournal;

beforeAll(async () => {
  fixture = await createSingleNodeStatusAuthorityFixture();
  awsJournal = await createAwsJournal();
});

/**
 * Build real canonical journal authority through the production validators.
 * @param {{partialLaunch?: boolean}} [options] - Stop after observing compute IDs.
 */
async function createAwsJournal(options = {}) {
  const desired = createSingleNodeDeploymentDesired({
    intent: createSingleNodeDeploymentIntent({
      deployment: fixture.desired.intent.deployment,
      appId: fixture.desired.intent.appId,
      target: fixture.desired.intent.target,
      mode: fixture.desired.intent.mode,
      machine: fixture.desired.intent.machine,
      access: fixture.desired.intent.access,
      provider: { kind: 'aws', region: AWS_SCOPE.region },
    }),
    revision: fixture.revision,
    artifactRecord: fixture.artifactRecord,
    observation: {
      artifactId: fixture.artifactRecord.artifactId,
      byteDigest: fixture.artifactRecord.byteDigest,
      size: fixture.artifactRecord.size,
    },
  });
  const vpc = 'vpc-0123456789abcdef0';
  const subnet = 'subnet-0123456789abcdef0';
  const gateway = 'igw-0123456789abcdef0';
  const acl = 'acl-0123456789abcdef0';
  const plan = await resolveAwsSingleNodePlan({
    desired,
    providerScope: AWS_SCOPE,
    api: {
      describeImages: async () => ({
        Images: [
          {
            ImageId: 'ami-0123456789abcdef0',
            OwnerId: '099720109477',
            Name: 'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20260701',
            CreationDate: '2026-07-01T00:00:00.000Z',
            Public: true,
            State: 'available',
            Architecture: 'x86_64',
            ImageType: 'machine',
            RootDeviceType: 'ebs',
            RootDeviceName: '/dev/sda1',
            VirtualizationType: 'hvm',
            EnaSupport: true,
            PlatformDetails: 'Linux/UNIX',
            BlockDeviceMappings: [
              {
                DeviceName: '/dev/sda1',
                Ebs: {
                  SnapshotId: 'snap-0123456789abcdef0',
                  VolumeType: 'gp3',
                  VolumeSize: 8,
                  Encrypted: false,
                  DeleteOnTermination: true,
                },
              },
              { DeviceName: '/dev/sdb', VirtualName: 'ephemeral0' },
              { DeviceName: '/dev/sdc', VirtualName: 'ephemeral1' },
            ],
          },
        ],
      }),
      describeInstanceTypeOfferings: async () => ({
        InstanceTypeOfferings: [
          { InstanceType: 't3.small', Location: 'use2-az1' },
        ],
      }),
      describeInstances: async () => ({ Reservations: [] }),
      describeInternetGateways: async () => ({
        InternetGateways: [
          {
            InternetGatewayId: gateway,
            OwnerId: AWS_SCOPE.accountId,
            Attachments: [{ VpcId: vpc, State: 'available' }],
          },
        ],
      }),
      describeNetworkAcls: async () => ({
        NetworkAcls: [
          {
            NetworkAclId: acl,
            VpcId: vpc,
            OwnerId: AWS_SCOPE.accountId,
            IsDefault: true,
            Associations: [
              {
                NetworkAclAssociationId: 'aclassoc-0123456789abcdef0',
                NetworkAclId: acl,
                SubnetId: subnet,
              },
            ],
            Entries: [false, true].flatMap((Egress) => [
              {
                RuleNumber: 100,
                Protocol: '-1',
                RuleAction: 'allow',
                Egress,
                CidrBlock: '0.0.0.0/0',
              },
              {
                RuleNumber: 32767,
                Protocol: '-1',
                RuleAction: 'deny',
                Egress,
                CidrBlock: '0.0.0.0/0',
              },
            ]),
          },
        ],
      }),
      describeRouteTables: async () => ({
        RouteTables: [
          {
            RouteTableId: 'rtb-0123456789abcdef0',
            VpcId: vpc,
            OwnerId: AWS_SCOPE.accountId,
            Associations: [{ Main: true }],
            Routes: [
              {
                DestinationCidrBlock: '0.0.0.0/0',
                GatewayId: gateway,
                Origin: 'CreateRoute',
                State: 'active',
              },
            ],
          },
        ],
      }),
      describeSecurityGroups: async () => ({ SecurityGroups: [] }),
      describeSubnets: async () => ({
        Subnets: [
          {
            SubnetId: subnet,
            VpcId: vpc,
            OwnerId: AWS_SCOPE.accountId,
            State: 'available',
            DefaultForAz: true,
            MapPublicIpOnLaunch: true,
            AssignIpv6AddressOnCreation: false,
            Ipv6Native: false,
            AvailableIpAddressCount: 4091,
            AvailabilityZone: 'us-east-2a',
            AvailabilityZoneId: 'use2-az1',
          },
        ],
      }),
      describeVolumes: async () => ({ Volumes: [] }),
      describeVpcs: async () => ({
        Vpcs: [
          {
            VpcId: vpc,
            OwnerId: AWS_SCOPE.accountId,
            IsDefault: true,
            State: 'available',
          },
        ],
      }),
    },
  });
  const intent = createAwsSingleNodeProvisioningIntent({
    plan,
    incarnationId: fixture.incarnationId,
    cloudInitDigest: {
      algorithm: 'sha256',
      value: sha256Base64Url('cloud-init'),
    },
  });
  let journal = advanceSingleNodeDeploymentJournal(
    createSingleNodeDeploymentJournal({
      desired,
      providerIntent: { provider: 'aws', intent },
    }),
    'provisioning',
  );
  journal = prepareSingleNodeDeploymentMutations(
    journal,
    ['securityGroup', 'instance', 'rootVolume'].map((role) =>
      createAwsProvisioningMutationAttempt(intent, role),
    ),
  );
  for (const role of ['securityGroup', 'instance', 'rootVolume']) {
    if (options.partialLaunch && role === 'instance') {
      return recordSingleNodeDeploymentAwsComputeObservation(journal, {
        instanceId: AWS_IDS.instance,
        rootVolumeId: AWS_IDS.rootVolume,
      });
    }
    journal = completeSingleNodeDeploymentMutation(
      journal,
      createAwsProvisionedResourceRecord(
        intent,
        role,
        AWS_IDS[/** @type {keyof typeof AWS_IDS} */ (role)],
      ),
    );
  }
  return journal;
}

/** @param {Record<string, Function>} [overrides] */
function hetznerHarness(overrides = {}) {
  const absent = async () => {
    throw new HetznerApiError('HETZNER_API_ERROR', 'resource absent', {
      status: 404,
    });
  };
  /** @type {Record<string, any>} */
  const api = {
    listServers: jest.fn(async () => []),
    listPrimaryIps: jest.fn(async () => []),
    listFirewalls: jest.fn(async () => []),
    getServer: jest.fn(absent),
    getPrimaryIp: jest.fn(absent),
    getFirewall: jest.fn(absent),
    ...overrides,
  };
  /** @type {jest.Mock<(input: any) => Promise<any>>} */
  const requireBinding = jest.fn(async () => ({
    schemaVersion: 1,
    kind: 'hetznerCredentialBindingEvidence',
    deploymentInstanceId: fixture.desired.deploymentInstanceId,
    bindingId: `whcb1_${sha256Base64Url('binding')}`,
  }));
  /** @type {jest.Mock<(input: any) => any>} */
  const createClient = jest.fn(() => api);
  const audit = createLiveDeploymentCleanupAuditor({
    readHetznerToken: () => 'private-token',
    requireHetznerBinding: requireBinding,
    createHetznerReadClient: createClient,
  });
  return { api, audit, requireBinding, createClient };
}

/** @param {Record<string, Function>} [overrides] */
function awsHarness(overrides = {}) {
  /** @type {Record<string, any>} */
  const api = {
    describeInstances: jest.fn(async () => ({ Reservations: [] })),
    describeVolumes: jest.fn(async () => ({ Volumes: [] })),
    describeSecurityGroups: jest.fn(async () => ({ SecurityGroups: [] })),
    ...overrides,
  };
  const authority = {
    providerScope: AWS_SCOPE,
    resolveScope: jest.fn(async () => AWS_SCOPE),
    api,
    close: jest.fn(async () => {}),
  };
  const open = jest.fn(async () => authority);
  const audit = createLiveDeploymentCleanupAuditor({
    createAwsReadAuthority: open,
  });
  return { api, authority, open, audit };
}

describe('independent live deployment cleanup audit', () => {
  it('rejects missing or corrupted journal identity before acquiring cloud authority', async () => {
    const { audit, createClient } = hetznerHarness();
    await expect(
      audit({ journal: null, dataRoot: DATA_ROOT }),
    ).rejects.toThrow();
    await expect(
      audit({
        journal: {
          ...createSingleNodeStatusActiveJournal(fixture),
          deploymentInstanceId: 'untrusted-selector',
        },
        dataRoot: DATA_ROOT,
      }),
    ).rejects.toThrow();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('requires all exact Hetzner IDs absent and independently inventories each owned resource kind', async () => {
    const { audit, api, requireBinding, createClient } = hetznerHarness();
    const journal = createSingleNodeStatusActiveJournal(fixture);
    const result = await audit({ journal, dataRoot: DATA_ROOT });
    expect(result.status).toBe('absent');
    expect(result.resources).toEqual([
      { role: 'server', id: 103, status: 'absent' },
      { role: 'primaryIp', id: 102, status: 'absent' },
      { role: 'firewall', id: 101, status: 'absent' },
    ]);
    expect(api.getServer).toHaveBeenCalledWith(103);
    expect(api.getPrimaryIp).toHaveBeenCalledWith(102);
    expect(api.getFirewall).toHaveBeenCalledWith(101);
    for (const method of ['listServers', 'listPrimaryIps', 'listFirewalls'])
      expect(api[method]).toHaveBeenCalledWith({
        labelSelector: getHetznerDeploymentLabelSelector(
          journal.deploymentInstanceId,
        ),
      });
    expect(requireBinding).toHaveBeenCalledWith({
      dataRoot: DATA_ROOT,
      deploymentInstanceId: journal.deploymentInstanceId,
      token: 'private-token',
    });
    expect(JSON.stringify(result)).not.toContain('private-token');
    expect(createClient.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('cancels every started Hetzner GET at the audit deadline without retrying', async () => {
    const { requireBinding } = hetznerHarness();
    /** @type {Array<AbortSignal|null|undefined>} */
    const requests = [];
    const fetchImplementation = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_url, options) => {
        const signal = options?.signal;
        requests.push(signal);
        return await new Promise((_resolve, reject) =>
          signal?.addEventListener('abort', () =>
            reject(new Error('private cancellation reason')),
          ),
        );
      });
    try {
      const audit = createLiveDeploymentCleanupAuditor({
        readHetznerToken: () => 'private-token',
        requireHetznerBinding: requireBinding,
        timeoutMs: 10,
      });
      const result = await audit({
        journal: createSingleNodeStatusActiveJournal(fixture),
        dataRoot: DATA_ROOT,
      });
      expect(result.status).toBe('unknown');
      expect(result.reason).toBe('provider-read-timeout');
      expect(requests).toHaveLength(6);
      expect(requests.every((signal) => signal?.aborted)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchImplementation).toHaveBeenCalledTimes(6);
      expect(JSON.stringify(result)).not.toContain('private cancellation');
    } finally {
      fetchImplementation.mockRestore();
    }
  });

  it('finds an ID whose ownership labels disappeared even when inventory is empty', async () => {
    const { audit } = hetznerHarness({
      getPrimaryIp: async () => ({ id: 102, token: 'provider-body-secret' }),
    });
    const result = await audit({
      journal: createSingleNodeStatusActiveJournal(fixture),
      dataRoot: DATA_ROOT,
    });
    expect(result.status).toBe('present');
    expect(result.resources).toContainEqual({
      role: 'primaryIp',
      id: 102,
      status: 'present',
    });
    expect(JSON.stringify(result)).not.toContain('provider-body-secret');
  });

  it('finds an ambiguous Hetzner create without a recorded provider ID', async () => {
    let journal = advanceSingleNodeDeploymentJournal(
      createSingleNodeStatusInitialJournal(fixture),
      'provisioning',
    );
    journal = prepareSingleNodeDeploymentMutation(
      journal,
      createHetznerProvisioningMutationAttempt(
        fixture.providerIntent.intent,
        'firewall',
      ),
    );
    const { audit, api } = hetznerHarness({
      listFirewalls: async () => [{ id: 777 }],
    });
    const result = await audit({ journal, dataRoot: DATA_ROOT });
    expect(result.status).toBe('present');
    expect(result.inventory).toContainEqual({
      role: 'firewall',
      status: 'present',
      count: 1,
    });
    expect(api.getFirewall).not.toHaveBeenCalled();
  });

  it.each([
    async () => {
      throw new Error('private-token request failed');
    },
    async () => {
      throw new HetznerApiError('HETZNER_API_ERROR', 'forbidden', {
        status: 403,
      });
    },
    async () => null,
    async () => ({ id: 999 }),
  ])(
    'does not treat denied, failed, malformed, or mismatched ID reads as absence',
    async (getServer) => {
      const { audit } = hetznerHarness({ getServer });
      const result = await audit({
        journal: createSingleNodeStatusActiveJournal(fixture),
        dataRoot: DATA_ROOT,
      });
      expect(result.status).toBe('unknown');
      expect(result.reason).toBe('provider-read-failed');
      expect(JSON.stringify(result)).not.toContain('private-token');
    },
  );

  it('rejects a changed Hetzner credential binding before reading the provider', async () => {
    const { audit, createClient, requireBinding } = hetznerHarness();
    requireBinding.mockRejectedValue(new Error('token changed'));
    const result = await audit({
      journal: createSingleNodeStatusActiveJournal(fixture),
      dataRoot: DATA_ROOT,
    });
    expect(result.status).toBe('unknown');
    expect(result.reason).toBe('credential-binding-failed');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('accepts terminated EC2 tombstones only after root volume and security group absence', async () => {
    const { audit, api, authority } = awsHarness({
      describeInstances: jest.fn(async () => ({
        Reservations: [
          {
            Instances: [
              { InstanceId: AWS_IDS.instance, State: { Name: 'terminated' } },
            ],
          },
        ],
      })),
    });
    const result = await audit({ journal: awsJournal });
    expect(result.status).toBe('absent');
    expect(
      result.resources.map((/** @type {any} */ entry) => entry.status),
    ).toEqual(['absent', 'absent', 'absent']);
    expect(api.describeInstances).toHaveBeenCalledWith({
      Filters: [{ Name: 'instance-id', Values: [AWS_IDS.instance] }],
      MaxResults: 500,
    });
    expect(api.describeVolumes).toHaveBeenCalledWith({
      Filters: [{ Name: 'volume-id', Values: [AWS_IDS.rootVolume] }],
      MaxResults: 500,
    });
    expect(api.describeSecurityGroups).toHaveBeenCalledWith({
      Filters: getAwsSingleNodeDeploymentInventoryFilters(
        awsJournal.deploymentInstanceId,
      ),
      MaxResults: 500,
    });
    expect(authority.close).toHaveBeenCalledTimes(1);
  });

  it('checks observed IDs even after destroy settled an unrecorded root and tags disappeared', async () => {
    let journal = await createAwsJournal({ partialLaunch: true });
    const intent = journal.providerIntent.intent;
    const { audit, api } = awsHarness({
      describeVolumes: jest.fn(async (/** @type {any} */ request) => ({
        Volumes:
          request.Filters[0].Name === 'volume-id'
            ? [{ VolumeId: AWS_IDS.rootVolume }]
            : [],
      })),
    });
    expect((await audit({ journal })).status).toBe('present');
    expect(api.describeInstances).toHaveBeenCalledWith({
      Filters: [{ Name: 'instance-id', Values: [AWS_IDS.instance] }],
      MaxResults: 500,
    });
    journal = completeSingleNodeDeploymentMutation(
      journal,
      createAwsProvisionedResourceRecord(intent, 'instance', AWS_IDS.instance),
    );
    journal = advanceSingleNodeDeploymentJournal(journal, 'destroying');
    journal = recordSingleNodeDeploymentAbsentAwsRootVolume(
      journal,
      createAwsProvisioningMutationAttempt(intent, 'rootVolume'),
    );
    for (const role of /** @type {const} */ (['instance', 'securityGroup'])) {
      journal = recordSingleNodeDeploymentDeletion(
        journal,
        createAwsDeletionRecord(intent, role, AWS_IDS[role], null),
      );
    }
    journal = advanceSingleNodeDeploymentJournal(journal, 'destroyed');
    const result = await audit({ journal });
    expect(result.status).toBe('present');
    expect(result.resources).toContainEqual({
      role: 'rootVolume',
      id: AWS_IDS.rootVolume,
      status: 'present',
    });
    expect(result.inventory).toContainEqual({
      role: 'rootVolume',
      count: 0,
      status: 'absent',
    });
    api.describeVolumes.mockImplementation(
      async (/** @type {any} */ request) => {
        if (request.Filters[0].Name === 'volume-id') throw new Error('offline');
        return { Volumes: [] };
      },
    );
    expect((await audit({ journal })).status).toBe('unknown');
    api.describeVolumes.mockResolvedValue({ Volumes: [] });
    const absent = await audit({ journal });
    expect(absent.status).toBe('absent');
    // The isolated audit protocol must bind the same ID on the way back
    // to the runner, including when no root resource was ever adopted.
    const child = createLiveDeploymentCleanupChildAuditor({
      run: async () => ({
        stdout: JSON.stringify(absent),
        stderr: '',
        status: 0,
        signal: null,
        durationMs: 1,
      }),
    });
    const input = { journal, dataRoot: DATA_ROOT, env: {} };
    await expect(child(input)).resolves.toEqual(absent);
    absent.resources[1].id = null;
    absent.resources[1].status = 'unrecorded';
    await expect(child(input)).rejects.toThrow(/cleanup audit failed/);
  });

  it('keeps untracked instance, attachment and disk evidence separate from adopted resources', async () => {
    const instance = 'i-11111111111111111';
    const disk = 'vol-33333333333333333';
    const journal = recordSingleNodeDeploymentAwsUntrackedIds(awsJournal, [
      instance,
      disk,
    ]);
    let residue = 'instance-id';
    const { audit } = awsHarness({
      describeInstances: async (/** @type {any} */ { Filters: [filter] }) => {
        const stopped = { InstanceId: instance, State: { Name: 'terminated' } };
        return {
          Reservations:
            filter.Name === residue && filter.Values.includes(instance)
              ? [{ Instances: [stopped] }]
              : [],
        };
      },
      describeVolumes: async (/** @type {any} */ { Filters: [filter] }) => ({
        Volumes:
          filter.Name === residue &&
          filter.Values.includes(residue === 'volume-id' ? disk : instance)
            ? [{ VolumeId: disk }]
            : [],
      }),
    });
    for (residue of ['instance-id', 'attachment.instance-id', 'volume-id']) {
      const result = await audit({ journal });
      expect(result.status).toBe('present');
      expect(result.resources).toEqual(
        Object.entries(AWS_IDS).map(([role, id]) => ({
          role,
          id,
          status: 'absent',
        })),
      );
    }
    residue = 'none';
    expect((await audit({ journal })).status).toBe('absent');
    const saturated = recordSingleNodeDeploymentAwsUntrackedIds(
      awsJournal,
      Array.from(
        { length: AWS_UNTRACKED_ID_LIMIT },
        (_, index) => `vol-${String(index).padStart(17, '0')}`,
      ),
    );
    expect((await audit({ journal: saturated })).status).toBe('unknown');
  });

  it.each([
    '/dev/sda1',
    '/dev/xvda',
    '/dev/sda',
    'reported root',
    'split projections',
    'malformed sibling',
  ])(
    'retains the late root lookup when EC2 drops a tombstone (%s)',
    async (kind) => {
      const disk = 'vol-11111111111111111';
      const malformed = kind === 'malformed sibling';
      const split = kind === 'split projections';
      const reported = kind === 'reported root' || split;
      const device = reported ? 'xvdh' : malformed ? '/dev/sda1' : kind;
      let mapped = true;
      let remains = true;
      const { audit } = awsHarness({
        describeInstances: async (
          /** @type {any} */ { Filters: [filter] },
        ) => ({
          Reservations:
            mapped &&
            (filter.Name === 'instance-id' ||
              (split && filter.Name === 'client-token'))
              ? [
                  {
                    Instances: [
                      {
                        InstanceId: AWS_IDS.instance,
                        State: { Name: 'terminated' },
                        ...(reported && filter.Name === 'instance-id'
                          ? { RootDeviceName: '/dev/sdh1' }
                          : {}),
                        BlockDeviceMappings:
                          split && filter.Name === 'instance-id'
                            ? []
                            : [
                                ...(malformed ? [null] : []),
                                { DeviceName: device, Ebs: { VolumeId: disk } },
                              ],
                      },
                    ],
                  },
                ]
              : [],
        }),
        describeVolumes: async (/** @type {any} */ { Filters: [filter] }) => {
          if (filter.Name !== 'volume-id' || !filter.Values.includes(disk))
            return { Volumes: [] };
          if (mapped) throw new Error('offline');
          return { Volumes: remains ? [{ VolumeId: disk }] : [] };
        },
      });
      let omit = false;
      const child = createLiveDeploymentCleanupChildAuditor({
        run: async ({ stdin }) => {
          const result = await audit(JSON.parse(stdin ?? ''));
          if (omit) delete result.awsSearchIds;
          return {
            stdout: JSON.stringify(result),
            stderr: '',
            status: 0,
            signal: null,
            durationMs: 1,
          };
        },
      });
      const input = { journal: awsJournal, dataRoot: DATA_ROOT, env: {} };
      const initial = await child(input);
      expect(initial).toMatchObject({
        status: 'unknown',
        awsSearchIds: [disk],
      });
      mapped = false;
      const retry = { ...input, awsSearchIds: initial.awsSearchIds };
      expect((await child(retry)).status).toBe('present');
      remains = false;
      expect((await child(retry)).status).toBe('absent');
      omit = true;
      await expect(child(retry)).rejects.toThrow(/cleanup audit failed/);
      await expect(
        child({
          ...input,
          journal: recordSingleNodeDeploymentAwsUntrackedIds(awsJournal, [
            disk,
          ]),
        }),
      ).rejects.toThrow(/cleanup audit failed/);
    },
  );

  it('keeps a detaching root identified only by the reported device on a stripped tombstone', async () => {
    const disk = 'vol-22222222222222222';
    let attached = true;
    let survives = true;
    const { audit } = awsHarness({
      describeInstances: async (/** @type {any} */ { Filters: [filter] }) => ({
        Reservations: attached
          ? [
              {
                Instances: [
                  {
                    InstanceId: AWS_IDS.instance,
                    State: { Name: 'terminated' },
                    RootDeviceName:
                      filter.Name === 'instance-id' ? '/dev/sdf1' : undefined,
                  },
                ],
              },
            ]
          : [],
      }),
      describeVolumes: async (/** @type {any} */ { Filters: [filter] }) => {
        if (filter.Name === 'attachment.instance-id' && attached)
          return {
            Volumes: [
              {
                VolumeId: disk,
                AvailabilityZone: 'us-east-2a',
                State: 'in-use',
                Attachments: [
                  {
                    Device: 'xvdf',
                    InstanceId: AWS_IDS.instance,
                    VolumeId: disk,
                    DeleteOnTermination: false,
                    State: 'detaching',
                  },
                ],
              },
            ],
          };
        return {
          Volumes:
            survives && filter.Values.includes(disk)
              ? [{ VolumeId: disk, State: 'available', Attachments: [] }]
              : [],
        };
      },
    });
    const child = createLiveDeploymentCleanupChildAuditor({
      run: async ({ stdin }) => ({
        stdout: JSON.stringify(await audit(JSON.parse(stdin ?? ''))),
        stderr: '',
        status: 0,
        signal: null,
        durationMs: 1,
      }),
    });
    const input = { journal: awsJournal, dataRoot: DATA_ROOT, env: {} };
    const first = await child(input);
    expect(first).toMatchObject({ status: 'present', awsSearchIds: [disk] });
    attached = false;
    const retry = { ...input, awsSearchIds: first.awsSearchIds };
    expect((await child(retry)).status).toBe('present');
    survives = false;
    expect((await child(retry)).status).toBe('absent');
  });

  it('waits for an unrelated retained data disk to detach without requiring its deletion', async () => {
    const disk = 'vol-22222222222222222';
    let attached = true;
    const { audit } = awsHarness({
      describeVolumes: async (/** @type {any} */ { Filters: [filter] }) => ({
        Volumes:
          (filter.Name === 'attachment.instance-id' && attached) ||
          filter.Values.includes(disk)
            ? [
                {
                  VolumeId: disk,
                  AvailabilityZone: 'us-east-2a',
                  State: 'in-use',
                  Attachments: [
                    {
                      Device: '/dev/sdz',
                      InstanceId: AWS_IDS.instance,
                      VolumeId: disk,
                      DeleteOnTermination: false,
                      State: 'detaching',
                    },
                  ],
                },
              ]
            : [],
      }),
    });
    const result = await audit({ journal: awsJournal });
    expect(result.status).toBe('present');
    expect(result.awsSearchIds).toBeUndefined();
    attached = false;
    expect((await audit({ journal: awsJournal })).status).toBe('absent');
    const journal = recordSingleNodeDeploymentAwsUntrackedIds(awsJournal, [
      disk,
    ]);
    expect((await audit({ journal })).status).toBe('present');
  });

  it('checks attachments independently of tags and volume IDs after termination', async () => {
    const { audit, api } = awsHarness({
      describeInstances: async () => ({
        Reservations: [
          {
            Instances: [
              { InstanceId: AWS_IDS.instance, State: { Name: 'terminated' } },
            ],
          },
        ],
      }),
      describeVolumes: jest.fn(async (/** @type {any} */ request) => {
        const [filter] = request.Filters;
        if (filter.Name !== 'attachment.instance-id') return { Volumes: [] };
        if (request.NextToken === undefined)
          return { Volumes: [], NextToken: 'second' };
        return { Volumes: [{ VolumeId: AWS_IDS.rootVolume }] };
      }),
    });
    const result = await audit({ journal: awsJournal });
    expect(api.describeVolumes).toHaveBeenCalledWith({
      Filters: [{ Name: 'attachment.instance-id', Values: [AWS_IDS.instance] }],
      MaxResults: 500,
      NextToken: 'second',
    });
    expect(result.status).toBe('present');
    expect(result.inventory).toContainEqual({
      role: 'rootVolume',
      count: 1,
      status: 'present',
    });
    api.describeVolumes.mockImplementation(
      async (/** @type {any} */ request) => {
        if (request.Filters[0].Name === 'attachment.instance-id')
          throw new Error('offline');
        return { Volumes: [] };
      },
    );
    expect((await audit({ journal: awsJournal })).status).toBe('unknown');
  });

  it.each(['running', 'terminated'])(
    'retains an unexpected %s instance found only by launch token',
    async (state) => {
      const instance = {
        InstanceId: 'i-11111111111111111',
        State: { Name: state },
      };
      const { audit, api } = awsHarness({
        describeInstances: jest.fn(async (/** @type {any} */ request) => ({
          Reservations:
            request.Filters[0].Name === 'client-token'
              ? [{ Instances: [instance] }]
              : [],
        })),
      });
      expect((await audit({ journal: awsJournal })).status).toBe('present');
      const token = createAwsSingleNodeRunInstancesClientToken(
        awsJournal.providerIntent.intent,
      );
      expect(api.describeInstances).toHaveBeenCalledWith({
        Filters: [{ Name: 'client-token', Values: [token] }],
        MaxResults: 500,
      });
    },
  );

  it.each(['running', 'shutting-down'])(
    'keeps an EC2 %s instance classified present',
    async (state) => {
      const { audit } = awsHarness({
        describeInstances: async () => ({
          Reservations: [
            {
              Instances: [
                { InstanceId: AWS_IDS.instance, State: { Name: state } },
              ],
            },
          ],
        }),
      });
      expect((await audit({ journal: awsJournal })).status).toBe('present');
    },
  );

  it('finds owned AWS residue on later pages even when all durable IDs are absent', async () => {
    const describeVolumes = jest.fn(async (/** @type {any} */ request) =>
      request.Filters[0].Name === 'volume-id'
        ? { Volumes: [] }
        : request.NextToken === 'second'
          ? { Volumes: [{ VolumeId: 'vol-11111111111111111' }] }
          : { Volumes: [], NextToken: 'second' },
    );
    const { audit } = awsHarness({ describeVolumes });
    const result = await audit({ journal: awsJournal });
    expect(result.status).toBe('present');
    expect(result.inventory).toContainEqual({
      role: 'rootVolume',
      count: 1,
      status: 'present',
    });
    expect(result.resources).toContainEqual({
      role: 'rootVolume',
      id: AWS_IDS.rootVolume,
      status: 'absent',
    });
  });

  it.each([
    async () => ({ Volumes: [], NextToken: 'repeated' }),
    async () => ({ Volumes: [{ VolumeId: 'invalid' }] }),
    async () => ({}),
    async () => {
      throw new Error('AWS_SECRET_ACCESS_KEY=secret');
    },
  ])(
    'fails closed on incomplete AWS inventory and releases SDK clients',
    async (describeVolumes) => {
      const { audit, authority } = awsHarness({ describeVolumes });
      const result = await audit({ journal: awsJournal });
      expect(result.status).toBe('unknown');
      expect(JSON.stringify(result)).not.toContain('AWS_SECRET_ACCESS_KEY');
      expect(authority.close).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects wrong-account AWS credentials before any EC2 read', async () => {
    const { audit, authority, api } = awsHarness();
    authority.resolveScope.mockResolvedValue(
      createAwsProviderScope({
        partition: 'aws',
        accountId: '999999999999',
        region: AWS_SCOPE.region,
      }),
    );
    const result = await audit({ journal: awsJournal });
    expect(result.reason).toBe('provider-scope-mismatch');
    expect(result.status).toBe('unknown');
    expect(api.describeInstances).not.toHaveBeenCalled();
    expect(authority.close).toHaveBeenCalledTimes(1);
  });

  it('bounds stalled reads and returns an immutable observation snapshot', async () => {
    /** @type {(value: any) => void} */
    let settle = (value) => {
      throw new Error(`Unexpected settlement: ${value}`);
    };
    const pending = new Promise((resolve) => {
      settle = resolve;
    });
    const { authority } = awsHarness({ describeVolumes: async () => pending });
    const audit = createLiveDeploymentCleanupAuditor({
      createAwsReadAuthority: async () => authority,
      timeoutMs: 10,
    });
    const result = await audit({ journal: awsJournal });
    expect(result.status).toBe('unknown');
    expect(result.reason).toBe('provider-read-timeout');
    expect(authority.close).toHaveBeenCalledTimes(1);
    const before = JSON.stringify(result);
    settle({ Volumes: [] });
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(result)).toBe(before);
  });
});
