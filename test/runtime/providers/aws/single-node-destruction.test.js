import { describe, expect, it, jest } from '@jest/globals';

const INTENT_IMPORT =
  '../../../../src/core/runtime/providers/aws/single-node-provisioning-intent.js';
const EVIDENCE_IMPORT =
  '../../../../src/core/runtime/providers/aws/single-node-evidence.js';
const DESTRUCTION_IMPORT =
  '../../../../src/core/runtime/providers/aws/single-node-destruction.js';
const JOURNAL_EVIDENCE_IMPORT =
  '../../../../src/core/runtime/providers/aws/single-node-journal-evidence.js';

/** @type {jest.Mock<(value: unknown) => Readonly<Record<string, any>>>} */
const validateAwsSingleNodeProvisioningIntent = jest.fn((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('test provisioning intent is invalid');
  }
  return /** @type {Readonly<Record<string, any>>} */ (value);
});

/** @type {jest.Mock<(value: unknown) => Promise<Readonly<Record<string, any>>>>} */
const inspectAwsSingleNodeInstance = jest.fn();
const inspectAwsSingleNodeEmptyCompute = jest.fn(async () => ({
  status: 'absent',
}));
/** @type {jest.Mock<(value: unknown) => Promise<Readonly<Record<string, any>>>>} */
const inspectAwsSingleNodeRootVolume = jest.fn();
/** @type {jest.Mock<(value: unknown) => Promise<Readonly<Record<string, any>>>>} */
const inspectAwsSingleNodeSecurityGroup = jest.fn();

jest.unstable_mockModule(INTENT_IMPORT, () => ({
  validateAwsSingleNodeProvisioningIntent,
}));
// Keep the real inspectors for tests that inject raw EC2 inventory rather
// than scripted observations. Both paths use the same evidence error types.
const evidence = await import(EVIDENCE_IMPORT);
const {
  AwsSingleNodeEvidenceConflictError,
  AwsSingleNodeEvidenceTransientError,
  AwsSingleNodeEvidenceUnknownError,
} = evidence;
const {
  createAwsSingleNodeResourceIdentity,
  createAwsSingleNodeRunInstancesClientToken,
} =
  await import('../../../../src/core/runtime/providers/aws/resource-identity.js');
const { AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION } =
  await import('../../../../src/core/runtime/providers/aws/single-node-requests.js');
jest.unstable_mockModule(EVIDENCE_IMPORT, () => ({
  ...evidence,
  inspectAwsSingleNodeEmptyCompute,
  inspectAwsSingleNodeRootVolumeSlot: inspectAwsSingleNodeRootVolume,
  inspectAwsSingleNodeInstance,
  inspectAwsSingleNodeRootVolume,
  inspectAwsSingleNodeSecurityGroup,
}));

const {
  AWS_SINGLE_NODE_DESTRUCTION_DEADLINE_MILLISECONDS,
  AwsSingleNodeDestructionConflictError,
  AwsSingleNodeDestructionTimeoutError,
  AwsSingleNodeDestructionTransientError,
  createAwsSingleNodeDestructionConverger,
} = await import(DESTRUCTION_IMPORT);
const { createAwsDeletionRecord, createAwsDestructionAttempt } = await import(
  JOURNAL_EVIDENCE_IMPORT
);

const IDS = Object.freeze({
  instance: 'i-0123456789abcdef0',
  rootVolume: 'vol-0123456789abcdef0',
  securityGroup: 'sg-0123456789abcdef0',
});
const ROLES = /** @type {const} */ ([
  'instance',
  'rootVolume',
  'securityGroup',
]);
const EMPTY_EVIDENCE = Object.freeze({
  instance: null,
  rootVolume: null,
  securityGroup: null,
});
const INTENT = Object.freeze({
  schemaVersion: 1,
  kind: 'awsSingleNodeProvisioningIntent',
  provisioningIntentId: 'wsapi1_test-provisioning-intent',
  incarnationId: 'wsni1_test-incarnation',
  plan: Object.freeze({
    schemaVersion: 1,
    kind: 'awsSingleNodeDeploymentPlan',
    planId: 'wsap1_test-plan',
    deploymentInstanceId: `wsnd1_${Buffer.alloc(32, 7).toString('base64url')}`,
    desired: Object.freeze({
      intent: Object.freeze({
        access: Object.freeze({
          allowedIpv4: Object.freeze(['203.0.113.7/32']),
        }),
      }),
    }),
    providerSpec: Object.freeze({
      providerSpecId: 'wsas1_test-provider-spec',
      providerScope: Object.freeze({
        providerScopeId: 'wps1_test-provider-scope',
        accountId: '123456789012',
      }),
      vpc: Object.freeze({ vpcId: 'vpc-0123456789abcdef0' }),
      subnet: Object.freeze({
        subnetId: 'subnet-0123456789abcdef0',
        availabilityZone: 'us-east-2a',
      }),
      image: Object.freeze({
        rootDeviceName: '/dev/sda1',
        rootBlockDevice: Object.freeze({
          snapshotId: 'snap-0123456789abcdef0',
          sizeGiB: 8,
        }),
      }),
    }),
    actions: Object.freeze([
      Object.freeze({
        kind: 'provision-managed-node',
        actionId: 'wsaa1_test-provision-action',
      }),
    ]),
  }),
});

/** @param {'absent'|'present'|'terminal'} status @param {Record<string, any>} [overrides] */
function instanceObservation(status, overrides = {}) {
  if (status === 'absent') {
    return Object.freeze({
      status,
      ownershipStatus: 'absent',
      specStatus: 'absent',
      instanceId: null,
      instanceState: null,
      rootVolumeId: null,
      publicIpv4: null,
      ...overrides,
    });
  }
  return Object.freeze({
    status,
    ownershipStatus: 'owned',
    specStatus: 'exact',
    instanceId: IDS.instance,
    instanceState: status === 'terminal' ? 'terminated' : 'running',
    rootVolumeId: IDS.rootVolume,
    publicIpv4: status === 'terminal' ? null : '198.51.100.7',
    ...overrides,
  });
}

/** @param {'absent'|'present'|'settling'|'available'|'deleting'} status @param {Record<string, any>} [overrides] */
function rootObservation(status, overrides = {}) {
  if (status === 'absent') {
    return Object.freeze({
      status,
      ownershipStatus: 'absent',
      specStatus: 'absent',
      volumeId: null,
      volumeState: null,
      attachmentStatus: null,
      ...overrides,
    });
  }
  const attachmentStatus =
    status === 'available' || status === 'deleting' ? 'none' : 'expected';
  const volumeState =
    status === 'available'
      ? 'available'
      : status === 'deleting'
        ? 'deleting'
        : status === 'settling'
          ? 'creating'
          : 'in-use';
  return Object.freeze({
    status,
    ownershipStatus: 'owned',
    specStatus: status === 'settling' ? 'incomplete' : 'exact',
    volumeId: IDS.rootVolume,
    volumeState,
    attachmentStatus,
    ...overrides,
  });
}

/** @param {'absent'|'present'} status @param {Record<string, any>} [overrides] */
function securityGroupObservation(status, overrides = {}) {
  if (status === 'absent') {
    return Object.freeze({
      status,
      ownershipStatus: 'absent',
      specStatus: 'absent',
      securityGroupId: null,
      missingIpv4: [],
      ...overrides,
    });
  }
  return Object.freeze({
    status,
    ownershipStatus: 'owned',
    specStatus: 'exact',
    securityGroupId: IDS.securityGroup,
    missingIpv4: [],
    ...overrides,
  });
}

/** @param {unknown} value @returns {boolean} */
function deeplyFrozen(value) {
  return (
    value === null ||
    typeof value !== 'object' ||
    (Object.isFrozen(value) && Object.values(value).every(deeplyFrozen))
  );
}

/**
 * @param {{
 *   instance?: Readonly<Record<string, any>>,
 *   rootVolume?: Readonly<Record<string, any>>,
 *   securityGroup?: Readonly<Record<string, any>>,
 *   keepRootAttached?: boolean,
 *   lostResponses?: string[],
 *   noEffect?: string[],
 *   releaseRootOnSleep?: boolean,
 *   sleepToDeadline?: boolean,
 *   attemptFailure?: boolean,
 * }} [options]
 */
function makeProvider(options = {}) {
  const events = /** @type {string[]} */ ([]);
  const attempts = /** @type {Readonly<Record<string, any>>[]} */ ([]);
  const deletions = /** @type {Readonly<Record<string, any>>[]} */ ([]);
  const state = {
    instance: options.instance ?? instanceObservation('present'),
    rootVolume: options.rootVolume ?? rootObservation('present'),
    securityGroup: options.securityGroup ?? securityGroupObservation('present'),
  };
  let current = 0;
  const lostResponses = new Set(options.lostResponses ?? []);
  const noEffect = new Set(options.noEffect ?? []);

  inspectAwsSingleNodeInstance.mockClear();
  inspectAwsSingleNodeEmptyCompute.mockClear();
  inspectAwsSingleNodeRootVolume.mockClear();
  inspectAwsSingleNodeSecurityGroup.mockClear();
  inspectAwsSingleNodeInstance.mockImplementation(
    /** @this {unknown} */ async function (value) {
      expect(this).toBeUndefined();
      events.push('inspect:instance');
      expect(Object.isFrozen(value)).toBe(true);
      return state.instance;
    },
  );
  inspectAwsSingleNodeRootVolume.mockImplementation(
    /** @this {unknown} */ async function (value) {
      expect(this).toBeUndefined();
      events.push('inspect:rootVolume');
      expect(Object.isFrozen(value)).toBe(true);
      return state.rootVolume;
    },
  );
  inspectAwsSingleNodeSecurityGroup.mockImplementation(
    /** @this {unknown} */ async function (value) {
      expect(this).toBeUndefined();
      events.push('inspect:securityGroup');
      expect(Object.isFrozen(value)).toBe(true);
      return state.securityGroup;
    },
  );

  const api = {
    describeSecurityGroups: jest.fn(
      /** @this {unknown} */ async function () {
        expect(this).toBeUndefined();
        throw new Error('mock inspector owns reads');
      },
    ),
    describeInstanceAttribute: jest.fn(
      /** @this {unknown} */ async function () {
        expect(this).toBeUndefined();
        throw new Error('mock inspector owns reads');
      },
    ),
    describeInstanceCreditSpecifications: jest.fn(
      /** @this {unknown} */ async function () {
        expect(this).toBeUndefined();
        throw new Error('mock inspector owns reads');
      },
    ),
    describeInstances: jest.fn(
      /** @this {unknown} */ async function () {
        expect(this).toBeUndefined();
        throw new Error('mock inspector owns reads');
      },
    ),
    describeVolumes: jest.fn(
      /** @this {unknown} */ async function () {
        expect(this).toBeUndefined();
        throw new Error('mock inspector owns reads');
      },
    ),
    terminateInstances: jest.fn(
      /**
       * @this {unknown}
       * @param {Record<string, any>} request
       */
      async function (request) {
        expect(this).toBeUndefined();
        events.push('mutate:instance');
        expect(request).toEqual({
          InstanceIds: [IDS.instance],
          Force: false,
          SkipOsShutdown: false,
        });
        if (!noEffect.has('instance')) {
          state.instance = instanceObservation('terminal');
          state.rootVolume = options.keepRootAttached
            ? rootObservation('present')
            : rootObservation('available');
        }
        if (lostResponses.has('instance')) {
          throw new Error('transport contained aws-secret-instance');
        }
        return { unsafeProviderDetail: 'ignored' };
      },
    ),
    deleteVolume: jest.fn(
      /**
       * @this {unknown}
       * @param {Record<string, any>} request
       */
      async function (request) {
        expect(this).toBeUndefined();
        events.push('mutate:rootVolume');
        expect(request).toEqual({ VolumeId: IDS.rootVolume });
        if (!noEffect.has('rootVolume')) {
          state.rootVolume = rootObservation('absent');
        }
        if (lostResponses.has('rootVolume')) {
          throw new Error('transport contained aws-secret-volume');
        }
        return { unsafeProviderDetail: 'ignored' };
      },
    ),
    deleteSecurityGroup: jest.fn(
      /**
       * @this {unknown}
       * @param {Record<string, any>} request
       */
      async function (request) {
        expect(this).toBeUndefined();
        events.push('mutate:securityGroup');
        expect(request).toEqual({ GroupId: IDS.securityGroup });
        if (!noEffect.has('securityGroup')) {
          state.securityGroup = securityGroupObservation('absent');
        }
        if (lostResponses.has('securityGroup')) {
          throw new Error('transport contained aws-secret-group');
        }
        return { unsafeProviderDetail: 'ignored' };
      },
    ),
  };
  const recordDestroyAttempt = jest.fn(
    /**
     * @this {unknown}
     * @param {Readonly<Record<string, any>>} attempt
     */
    async function (attempt) {
      expect(this).toBeUndefined();
      events.push(`attempt:${attempt.role}`);
      attempts.push(attempt);
      if (options.attemptFailure) {
        throw new Error('storage contained aws-secret-callback');
      }
    },
  );
  const recordDeletion = jest.fn(
    /**
     * @this {unknown}
     * @param {Readonly<Record<string, any>>} deletion
     */
    async function (deletion) {
      expect(this).toBeUndefined();
      events.push(`deletion:${deletion.role}`);
      deletions.push(deletion);
    },
  );
  const now = jest.fn(
    /** @this {unknown} */ function () {
      expect(this).toBeUndefined();
      return current;
    },
  );
  const sleep = jest.fn(
    /**
     * @this {unknown}
     * @param {number} milliseconds
     */
    async function (milliseconds) {
      expect(this).toBeUndefined();
      events.push(`sleep:${milliseconds}`);
      current += options.sleepToDeadline
        ? AWS_SINGLE_NODE_DESTRUCTION_DEADLINE_MILLISECONDS
        : milliseconds;
      if (
        options.releaseRootOnSleep &&
        deletions.some((record) => record.role === 'instance') &&
        state.rootVolume.status !== 'absent'
      ) {
        state.rootVolume = rootObservation('available');
      }
    },
  );
  const converge = createAwsSingleNodeDestructionConverger({ now, sleep });
  return {
    api,
    attempts,
    converge,
    deletions,
    events,
    now,
    recordDeletion,
    recordDestroyAttempt,
    sleep,
    state,
  };
}

/** @param {ReturnType<typeof makeProvider>} provider @param {Record<string, any>} [overrides] */
function convergenceInput(provider, overrides = {}) {
  return {
    intent: INTENT,
    storedResourceIds: IDS,
    observedRootVolumeId: null,
    recordComputeObservation: jest.fn(async () => {}),
    recordUntrackedIds: jest.fn(async () => {}),
    untrackedIds: [],
    storedDestroyAttempts: EMPTY_EVIDENCE,
    storedDeletionRecords: EMPTY_EVIDENCE,
    api: provider.api,
    recordDestroyAttempt: provider.recordDestroyAttempt,
    recordDeletion: provider.recordDeletion,
    ...overrides,
  };
}

/** @param {string} DeviceName @param {string} VolumeId @param {boolean} DeleteOnTermination */
function diskMapping(DeviceName, VolumeId, DeleteOnTermination) {
  return {
    DeviceName,
    Ebs: { VolumeId, DeleteOnTermination, Status: 'attached' },
  };
}

/**
 * Project the mutation fake's state through the real ownership checks.
 * The retained root becomes available at termination, requiring a separate
 * DeleteVolume. Only ownership and attachment fields matter here.
 * @param {ReturnType<typeof makeProvider>} provider
 */
function ec2Inventory(provider) {
  inspectAwsSingleNodeInstance.mockImplementation(
    evidence.inspectAwsSingleNodeInstance,
  );
  inspectAwsSingleNodeRootVolume.mockImplementation(
    evidence.inspectAwsSingleNodeRootVolume,
  );
  inspectAwsSingleNodeSecurityGroup.mockImplementation(
    evidence.inspectAwsSingleNodeSecurityGroup,
  );

  const { providerScope, vpc, subnet, image } = INTENT.plan.providerSpec;
  const group = createAwsSingleNodeResourceIdentity(INTENT, 'securityGroup');
  const instance = {
    InstanceId: IDS.instance,
    ClientToken: createAwsSingleNodeRunInstancesClientToken(INTENT),
    SubnetId: subnet.subnetId,
    VpcId: vpc.vpcId,
    PublicIpAddress: '198.51.100.7',
    NetworkInterfaces: [
      {
        NetworkInterfaceId: 'eni-0123456789abcdef0',
        Description: AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION,
        InterfaceType: 'interface',
        SubnetId: subnet.subnetId,
        VpcId: vpc.vpcId,
        Groups: [{ GroupId: IDS.securityGroup, GroupName: group.name }],
        Association: { PublicIp: '198.51.100.7' },
        Attachment: {
          DeviceIndex: 0,
          NetworkCardIndex: 0,
          DeleteOnTermination: true,
          Status: 'attached',
        },
      },
    ],
    RootDeviceName: image.rootDeviceName,
    BlockDeviceMappings: [
      diskMapping(image.rootDeviceName, IDS.rootVolume, false),
    ],
    State: { Name: 'running' },
    Tags: createAwsSingleNodeResourceIdentity(INTENT, 'instance').tags,
  };
  const rootVolume = {
    VolumeId: IDS.rootVolume,
    AvailabilityZone: subnet.availabilityZone,
    Tags: createAwsSingleNodeResourceIdentity(INTENT, 'rootVolume').tags,
  };
  const attachment = {
    InstanceId: IDS.instance,
    VolumeId: IDS.rootVolume,
    Device: image.rootDeviceName,
    DeleteOnTermination: false,
    State: 'attached',
  };
  const securityGroup = {
    GroupId: /** @type {string} */ (IDS.securityGroup),
    GroupName: group.name,
    OwnerId: providerScope.accountId,
    VpcId: vpc.vpcId,
    Tags: group.tags,
  };
  const { state } = provider;
  const api = {
    ...provider.api,
    describeInstances: jest.fn(async () => {
      if (state.instance.status === 'absent') return { Reservations: [] };
      const current =
        state.instance.status === 'terminal'
          ? {
              ...instance,
              State: { Name: 'terminated' },
              NetworkInterfaces: [],
              BlockDeviceMappings: [],
            }
          : instance;
      const reservation = {
        ReservationId: 'r-0123456789abcdef0',
        OwnerId: providerScope.accountId,
        Instances: [current],
      };
      return { Reservations: [reservation] };
    }),
    describeInstanceAttribute: async (
      /** @type {{Attribute: string}} */ { Attribute },
    ) => ({
      InstanceId: IDS.instance,
      [Attribute[0].toUpperCase() + Attribute.slice(1)]: {
        Value:
          Attribute === 'instanceInitiatedShutdownBehavior' ? 'stop' : false,
      },
    }),
    describeInstanceCreditSpecifications: async () => ({
      InstanceCreditSpecifications: [
        { InstanceId: IDS.instance, CpuCredits: 'standard' },
      ],
    }),
    describeVolumes: jest.fn(async () => {
      const { status, volumeState } = state.rootVolume;
      if (status === 'absent') return { Volumes: [] };
      const volume = {
        ...rootVolume,
        State: volumeState,
        Attachments: status === 'available' ? [] : [attachment],
      };
      return { Volumes: [volume] };
    }),
    describeSecurityGroups: jest.fn(async () => ({
      SecurityGroups:
        state.securityGroup.status === 'absent' ? [] : [securityGroup],
    })),
  };
  return {
    input: { ...convergenceInput(provider), api },
    instance,
    rootVolume,
    securityGroup,
  };
}

/** @param {ReturnType<typeof makeProvider>} provider */
function recoveryEvidence(provider) {
  return {
    storedDestroyAttempts: {
      ...EMPTY_EVIDENCE,
      ...Object.fromEntries(
        provider.attempts.map((record) => [record.role, record]),
      ),
    },
    storedDeletionRecords: {
      ...EMPTY_EVIDENCE,
      ...Object.fromEntries(
        provider.deletions.map((record) => [record.role, record]),
      ),
    },
  };
}

/** @param {ReturnType<typeof makeProvider>} provider @param {readonly string[]} roles */
function expectMutations(provider, roles) {
  expect(provider.api.terminateInstances.mock.calls).toEqual(
    roles.includes('instance')
      ? [[{ InstanceIds: [IDS.instance], Force: false, SkipOsShutdown: false }]]
      : [],
  );
  expect(provider.api.deleteVolume.mock.calls).toEqual(
    roles.includes('rootVolume') ? [[{ VolumeId: IDS.rootVolume }]] : [],
  );
  expect(provider.api.deleteSecurityGroup.mock.calls).toEqual(
    roles.includes('securityGroup') ? [[{ GroupId: IDS.securityGroup }]] : [],
  );
}

describe('AWS single-node destruction convergence', () => {
  it.each(ROLES)(
    'never deletes a %s look-alike with missing, foreign or copied ownership tags',
    async (role) => {
      for (const key of [
        'missing',
        'wharfie:incarnation-id',
        'wharfie:resource-role',
        'copied',
      ]) {
        // Keep the root attached: its ownership must block even implicit
        // deletion by termination. Reach the group with compute already gone.
        const provider = makeProvider(
          role === 'securityGroup'
            ? {
                instance: instanceObservation('absent'),
                rootVolume: rootObservation('absent'),
              }
            : {},
        );
        const inventory = ec2Inventory(provider);
        const resource = inventory[role];
        if (key === 'copied') {
          Object.assign(
            resource,
            {
              instance: { InstanceId: 'i-1123456789abcdef0' },
              rootVolume: { VolumeId: 'vol-1123456789abcdef0' },
              securityGroup: { GroupId: 'sg-1123456789abcdef0' },
            }[role],
          );
        } else {
          resource.Tags =
            key === 'missing'
              ? []
              : resource.Tags.map(
                  (/** @type {{Key: string, Value: string}} */ tag) =>
                    tag.Key === key ? { ...tag, Value: 'foreign' } : tag,
                );
        }
        await expect(provider.converge(inventory.input)).rejects.toMatchObject({
          code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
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
      const provider = makeProvider();
      const inventory = ec2Inventory(provider);
      const { recordDestroyAttempt } = provider;
      const first = provider.converge({
        ...inventory.input,
        recordDestroyAttempt: async (/** @type {{role: string}} */ attempt) => {
          await recordDestroyAttempt(attempt);
          if (attempt.role === role) {
            const resource = inventory[role];
            resource.Tags = resource.Tags.map(
              (/** @type {{Key: string, Value: string}} */ tag) =>
                tag.Key === 'wharfie:ownership-nonce'
                  ? { ...tag, Value: 'other-owner' }
                  : tag,
            );
          }
        },
      });

      const conflict = {
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
        role,
        reason: 'ownership-ambiguity',
      };
      await expect(first).rejects.toMatchObject(conflict);
      await expect(
        provider.converge({
          ...inventory.input,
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

  it.each(['name collision', 'look-alike name on ID lookup'])(
    'refuses conflicting security group inventory: %s',
    async (kind) => {
      const provider = makeProvider({
        instance: instanceObservation('absent'),
        rootVolume: rootObservation('absent'),
      });
      const { input, securityGroup } = ec2Inventory(provider);
      if (kind === 'name collision') {
        input.api.describeSecurityGroups.mockResolvedValueOnce({
          SecurityGroups: [
            { ...securityGroup, GroupId: 'sg-1123456789abcdef0' },
          ],
        });
      } else {
        input.api.describeSecurityGroups
          .mockResolvedValueOnce({ SecurityGroups: [securityGroup] })
          .mockResolvedValueOnce({
            SecurityGroups: [
              {
                ...securityGroup,
                GroupName: `${securityGroup.GroupName}-copy`,
              },
            ],
          });
      }
      await expect(provider.converge(input)).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
        role: 'securityGroup',
        reason: 'ownership-ambiguity',
      });
      expect(input.api.describeSecurityGroups.mock.calls).toMatchObject([
        [
          {
            Filters: [
              { Name: 'group-name', Values: [securityGroup.GroupName] },
              { Name: 'vpc-id', Values: [securityGroup.VpcId] },
            ],
          },
        ],
        [{ Filters: [{ Name: 'group-id', Values: [IDS.securityGroup] }] }],
      ]);
      expectMutations(provider, []);
      expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
      expect(provider.deletions.map((record) => record.role)).toEqual([
        'instance',
        'rootVolume',
      ]);
    },
  );

  it('blocks an auto-deleting data disk attached during the termination fence', async () => {
    const provider = makeProvider();
    const { input, instance } = ec2Inventory(provider);
    const { recordDestroyAttempt } = provider;
    await expect(
      provider.converge({
        ...input,
        recordDestroyAttempt: async (
          /** @type {Record<string, any>} */ attempt,
        ) => {
          await recordDestroyAttempt(attempt);
          instance.BlockDeviceMappings.push(
            diskMapping('/dev/sdf', 'vol-1123456789abcdef0', true),
          );
        },
      }),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'instance',
      reason: 'ownership-ambiguity',
    });
    expect(provider.recordDestroyAttempt).toHaveBeenCalledTimes(1);
    expectMutations(provider, []);
    expect(provider.recordDeletion).not.toHaveBeenCalled();
  });

  it('blocks termination when a foreign secondary interface would be auto-deleted', async () => {
    const provider = makeProvider();
    const { input, instance } = ec2Inventory(provider);
    // RunInstances creates only device 0. Termination would also delete
    // device 1, even though it is outside the deployment's authority.
    const [primary] = instance.NetworkInterfaces;
    instance.NetworkInterfaces.push({
      ...primary,
      NetworkInterfaceId: 'eni-1123456789abcdef0',
      Description: 'operator-private-interface',
      Attachment: { ...primary.Attachment, DeviceIndex: 1 },
    });

    const outcome = await provider
      .converge(input)
      .catch((/** @type {unknown} */ error) => error);
    expectMutations(provider, []);
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.recordDeletion).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'instance',
      reason: 'ownership-ambiguity',
    });
    expect(`${outcome} ${JSON.stringify(outcome)}`).not.toMatch(
      /operator-private|eni-1123/u,
    );
  });

  it('refuses unknown secondary retention on one projection after the termination fence', async () => {
    const provider = makeProvider();
    const { input, instance } = ec2Inventory(provider);
    const [primary] = instance.NetworkInterfaces;
    const secondary = {
      ...primary,
      NetworkInterfaceId: 'eni-1123456789abcdef0',
      Attachment: { ...primary.Attachment, DeviceIndex: 1 },
    };
    Reflect.deleteProperty(secondary.Attachment, 'DeleteOnTermination');
    const { recordDestroyAttempt } = provider;
    await expect(
      provider.converge({
        ...input,
        recordDestroyAttempt: async (
          /** @type {Record<string, any>} */ attempt,
        ) => {
          await recordDestroyAttempt(attempt);
          input.api.describeInstances.mockResolvedValueOnce({
            Reservations: [
              {
                ReservationId: 'r-0123456789abcdef0',
                OwnerId: INTENT.plan.providerSpec.providerScope.accountId,
                Instances: [
                  { ...instance, NetworkInterfaces: [primary, secondary] },
                ],
              },
            ],
          });
        },
      }),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'instance',
      reason: 'ownership-ambiguity',
    });
    expect(provider.attempts.map((record) => record.role)).toEqual([
      'instance',
    ]);
    expectMutations(provider, []);
    expect(provider.recordDeletion).not.toHaveBeenCalled();
  });

  it('can terminate with an explicitly retained secondary listed before device zero', async () => {
    const provider = makeProvider();
    const { input, instance } = ec2Inventory(provider);
    const [primary] = instance.NetworkInterfaces;
    instance.NetworkInterfaces.unshift({
      ...primary,
      NetworkInterfaceId: 'eni-1123456789abcdef0',
      Association: { PublicIp: '198.51.100.8' },
      Attachment: {
        ...primary.Attachment,
        DeviceIndex: 1,
        DeleteOnTermination: false,
      },
    });
    await expect(provider.converge(input)).resolves.toMatchObject({
      status: 'destroyed',
    });
    expectMutations(provider, ROLES);
  });

  it.each(ROLES)(
    'resumes after losing the %s mutation reply and interrupting absence confirmation',
    async (role) => {
      const provider = makeProvider({ lostResponses: [role] });
      const { input } = ec2Inventory(provider);
      const { now, sleep } = provider;
      const interrupted = createAwsSingleNodeDestructionConverger({
        now,
        sleep: async (/** @type {number} */ delay) => {
          if (provider.events.includes(`mutate:${role}`))
            throw new Error('interrupted');
          await sleep(delay);
        },
      });
      await expect(interrupted(input)).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_TRANSIENT',
        role,
        operation: 'sleep',
      });
      const prior = ROLES.slice(0, ROLES.indexOf(role));
      expectMutations(provider, [...prior, role]);
      expect(provider.attempts.map((record) => record.role)).toEqual([
        ...prior,
        role,
      ]);
      expect(provider.deletions.map((record) => record.role)).toEqual(prior);

      const read = {
        instance: input.api.describeInstances,
        rootVolume: input.api.describeVolumes,
        securityGroup: input.api.describeSecurityGroups,
      }[role];
      read.mockClear();
      const result = await provider.converge({
        ...input,
        ...recoveryEvidence(provider),
      });
      expect(result.status).toBe('destroyed');
      // Two complete terminal/empty polls; volumes also query attachments.
      expect(read).toHaveBeenCalledTimes(role === 'rootVolume' ? 6 : 4);
      expectMutations(provider, ROLES);
      expect(provider.attempts.map((record) => record.role)).toEqual(ROLES);
      expect(provider.deletions.map((record) => record.role)).toEqual(ROLES);
      expect(provider.deletions[prior.length].destroyAttemptId).toBe(
        provider.attempts[prior.length].attemptId,
      );
      expect(provider.state).toMatchObject({
        instance: { status: 'terminal' },
        rootVolume: { status: 'absent' },
        securityGroup: { status: 'absent' },
      });
    },
  );

  it('cannot settle a lost DeleteVolume reply while the owned disk survives', async () => {
    const provider = makeProvider({
      lostResponses: ['rootVolume'],
      noEffect: ['rootVolume'],
    });
    const { input } = ec2Inventory(provider);
    let now = 0;
    const converge = createAwsSingleNodeDestructionConverger({
      now: () => now,
      sleep: async (/** @type {number} */ delay) => {
        now += provider.api.deleteVolume.mock.calls.length
          ? AWS_SINGLE_NODE_DESTRUCTION_DEADLINE_MILLISECONDS
          : delay;
      },
    });
    await expect(converge(input)).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_TIMEOUT',
      role: 'rootVolume',
    });
    expectMutations(provider, ['instance', 'rootVolume']);
    expect(provider.deletions.map((record) => record.role)).toEqual([
      'instance',
    ]);
    expect(provider.state.rootVolume.status).toBe('available');
  });

  it('fences, deletes, proves absence, and records in strict dependency order', async () => {
    const provider = makeProvider();
    const result = await provider.converge(convergenceInput(provider));

    expect(provider.events).toEqual([
      'inspect:instance',
      'attempt:instance',
      'inspect:instance',
      'inspect:rootVolume',
      'mutate:instance',
      'inspect:instance',
      'sleep:5000',
      'inspect:instance',
      'deletion:instance',
      'inspect:rootVolume',
      'attempt:rootVolume',
      'inspect:rootVolume',
      'mutate:rootVolume',
      'inspect:rootVolume',
      'sleep:5000',
      'inspect:rootVolume',
      'deletion:rootVolume',
      'inspect:securityGroup',
      'attempt:securityGroup',
      'inspect:securityGroup',
      'mutate:securityGroup',
      'inspect:securityGroup',
      'sleep:5000',
      'inspect:securityGroup',
      'deletion:securityGroup',
    ]);
    expect(result).toMatchObject({
      kind: 'awsSingleNodeDestructionResult',
      status: 'destroyed',
      resources: {
        instance: {
          providerResourceId: IDS.instance,
          state: 'absent',
        },
        rootVolume: {
          providerResourceId: IDS.rootVolume,
          state: 'absent',
        },
        securityGroup: {
          providerResourceId: IDS.securityGroup,
          state: 'absent',
        },
      },
    });
    expect(deeplyFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/secret|credential/iu);
  });

  it('confirms empty compute for never-created IDs without recording deletions', async () => {
    const provider = makeProvider();
    const result = await provider.converge(
      convergenceInput(provider, {
        storedResourceIds: {
          instance: null,
          rootVolume: null,
          securityGroup: null,
        },
      }),
    );

    expect(inspectAwsSingleNodeInstance).not.toHaveBeenCalled();
    expect(inspectAwsSingleNodeRootVolume).not.toHaveBeenCalled();
    expect(inspectAwsSingleNodeSecurityGroup).not.toHaveBeenCalled();
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.recordDeletion).not.toHaveBeenCalled();
    expect(provider.api.terminateInstances).not.toHaveBeenCalled();
    expect(provider.api.deleteVolume).not.toHaveBeenCalled();
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(inspectAwsSingleNodeEmptyCompute).toHaveBeenCalledTimes(2);
    expect(result.resources).toEqual({
      instance: {
        providerResourceId: null,
        state: 'absent',
        deletionId: null,
      },
      rootVolume: {
        providerResourceId: null,
        state: 'absent',
        deletionId: null,
      },
      securityGroup: {
        providerResourceId: null,
        state: 'absent',
        deletionId: null,
      },
    });
  });

  it.each(ROLES)(
    'does not settle %s from one empty inventory pair after the journal write',
    async (role) => {
      const provider = makeProvider();
      const persist = provider.recordDestroyAttempt.getMockImplementation();
      provider.recordDestroyAttempt.mockImplementation(async (attempt) => {
        await persist?.(attempt);
        if (attempt.role !== role) return;
        if (role === 'instance')
          inspectAwsSingleNodeInstance.mockResolvedValueOnce(
            instanceObservation('absent'),
          );
        if (role === 'rootVolume')
          inspectAwsSingleNodeRootVolume.mockResolvedValueOnce(
            rootObservation('absent'),
          );
        if (role === 'securityGroup')
          inspectAwsSingleNodeSecurityGroup.mockResolvedValueOnce(
            securityGroupObservation('absent'),
          );
      });
      await expect(
        provider.converge(convergenceInput(provider)),
      ).resolves.toMatchObject({ status: 'destroyed' });
      expect(provider.api.terminateInstances).toHaveBeenCalledTimes(1);
      expect(provider.api.deleteVolume).toHaveBeenCalledTimes(1);
      expect(provider.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
      expect(provider.events.indexOf(`deletion:${role}`)).toBeGreaterThan(
        provider.events.indexOf(`mutate:${role}`),
      );
      expect(provider.state.rootVolume.status).toBe('absent');
      expect(provider.state.securityGroup.status).toBe('absent');
    },
  );

  it('requires consecutive empty observations across a failed confirmation and a lost delete reply', async () => {
    const provider = makeProvider({
      instance: instanceObservation('terminal'),
      rootVolume: rootObservation('available'),
    });
    provider.api.deleteVolume.mockImplementationOnce(async () => {
      inspectAwsSingleNodeRootVolume
        .mockResolvedValueOnce(rootObservation('absent'))
        .mockRejectedValueOnce(new AwsSingleNodeEvidenceTransientError())
        .mockResolvedValueOnce(rootObservation('absent'));
      throw new Error('lost response without effect');
    });
    await expect(
      provider.converge(convergenceInput(provider)),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expect(provider.api.deleteVolume).toHaveBeenCalledTimes(2);
    expect(provider.state.rootVolume.status).toBe('absent');
  });

  it('does not trust one empty lookup on restart when a stored deletion conflicts with live evidence', async () => {
    const provider = makeProvider();
    inspectAwsSingleNodeInstance.mockResolvedValueOnce(
      instanceObservation('absent'),
    );
    await expect(
      provider.converge(
        convergenceInput(provider, {
          storedDeletionRecords: {
            ...EMPTY_EVIDENCE,
            instance: createAwsDeletionRecord(
              INTENT,
              'instance',
              IDS.instance,
              null,
            ),
          },
        }),
      ),
    ).rejects.toMatchObject({
      role: 'instance',
      reason: 'resource-reappeared',
    });
    expect(provider.api.deleteVolume).not.toHaveBeenCalled();
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('records terminal and already auto-deleted resources without new fences', async () => {
    const provider = makeProvider({
      instance: instanceObservation('terminal', {
        instanceState: 'shutting-down',
      }),
      rootVolume: rootObservation('absent'),
      securityGroup: securityGroupObservation('absent'),
    });

    await provider.converge(convergenceInput(provider));

    expect(provider.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(provider.api.terminateInstances).not.toHaveBeenCalled();
    expect(provider.api.deleteVolume).not.toHaveBeenCalled();
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(provider.deletions).toHaveLength(3);
    expect(
      provider.deletions.every(
        (deletion) => deletion.destroyAttemptId === null,
      ),
    ).toBe(true);
  });

  it('terminates stopped instances instead of treating them as absent', async () => {
    const provider = makeProvider({
      instance: instanceObservation('present', {
        instanceState: 'stopped',
        specStatus: 'conflict',
      }),
    });

    await provider.converge(convergenceInput(provider));

    expect(provider.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(provider.events.indexOf('attempt:instance')).toBeLessThan(
      provider.events.indexOf('mutate:instance'),
    );
  });

  it('waits through a stale running poll after shutdown without repeating termination', async () => {
    const provider = makeProvider();
    const terminate = provider.api.terminateInstances.getMockImplementation();
    if (!terminate) throw new Error('missing termination fake');
    provider.api.terminateInstances.mockImplementationOnce(async (request) => {
      const result = await terminate(request);
      inspectAwsSingleNodeInstance
        .mockResolvedValueOnce(
          instanceObservation('terminal', { instanceState: 'shutting-down' }),
        )
        .mockResolvedValueOnce(instanceObservation('present'));
      return result;
    });
    await expect(
      provider.converge(convergenceInput(provider)),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expect(provider.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(provider.events.indexOf('deletion:instance')).toBeGreaterThan(
      provider.events.indexOf(
        'inspect:instance',
        provider.events.indexOf('mutate:instance'),
      ),
    );
  });

  it('recovers every lost mutation response only through exact readback', async () => {
    const provider = makeProvider({
      lostResponses: ['instance', 'rootVolume', 'securityGroup'],
    });

    const result = await provider.converge(convergenceInput(provider));

    expect(result.status).toBe('destroyed');
    expect(provider.deletions).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain('aws-secret');
  });

  it('waits for an expected root attachment to release before deletion', async () => {
    const provider = makeProvider({
      keepRootAttached: true,
      releaseRootOnSleep: true,
    });

    await provider.converge(convergenceInput(provider));

    const firstRootRead = provider.events.indexOf(
      'inspect:rootVolume',
      provider.events.indexOf('deletion:instance'),
    );
    expect(firstRootRead).toBeGreaterThan(0);
    const sleepIndex = provider.events.findIndex(
      (event, index) => index > firstRootRead && event.startsWith('sleep:'),
    );
    expect(sleepIndex).toBeGreaterThan(firstRootRead);
    expect(provider.events.indexOf('attempt:rootVolume')).toBeGreaterThan(
      sleepIndex,
    );
    expect(provider.events.indexOf('mutate:rootVolume')).toBeGreaterThan(
      provider.events.indexOf('attempt:rootVolume'),
    );
  });

  it('fails closed on an unexpected root attachment without dependent effects', async () => {
    const provider = makeProvider({
      keepRootAttached: true,
      rootVolume: rootObservation('present', {
        specStatus: 'conflict',
        attachmentStatus: 'unexpected',
      }),
    });
    await expect(
      provider.converge(convergenceInput(provider)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'rootVolume',
      reason: 'unexpected-attachment',
    });
    expect(provider.api.deleteVolume).not.toHaveBeenCalled();
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(provider.api.terminateInstances).not.toHaveBeenCalled();
  });

  it.each(['unowned', 'detached', 'missing'])(
    'will not terminate over an %s live root',
    async (kind) => {
      const provider = makeProvider({ sleepToDeadline: true });
      provider.recordDestroyAttempt.mockImplementationOnce(async () => {
        provider.state.rootVolume =
          kind === 'unowned'
            ? rootObservation('present', { ownershipStatus: 'absent' })
            : rootObservation(kind === 'missing' ? 'absent' : 'available');
      });
      await expect(
        provider.converge(convergenceInput(provider)),
      ).rejects.toMatchObject({ role: 'rootVolume' });
      expect(provider.api.terminateInstances).not.toHaveBeenCalled();
      expect(provider.recordDeletion).not.toHaveBeenCalled();
      expect(provider.api.deleteVolume).not.toHaveBeenCalled();
      expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    },
  );

  it.each([null, 'vol-0aaaaaaaaaaaaaaa0'])(
    'blocks a changed live root mapping (%s) after persisting the termination fence',
    async (rootVolumeId) => {
      const provider = makeProvider();
      provider.recordDestroyAttempt.mockImplementationOnce(async () => {
        provider.state.instance = instanceObservation('present', {
          rootVolumeId,
        });
      });
      await expect(
        provider.converge(convergenceInput(provider)),
      ).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
        role: 'rootVolume',
        reason: 'mapping-mismatch',
      });
      expect(provider.api.terminateInstances).not.toHaveBeenCalled();
      expect(provider.api.deleteVolume).not.toHaveBeenCalled();
      expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    },
  );

  it('checks for a new attachment after persisting the root delete fence', async () => {
    const provider = makeProvider({
      instance: instanceObservation('terminal'),
      rootVolume: rootObservation('available'),
    });
    provider.recordDestroyAttempt.mockImplementationOnce(async () => {
      provider.state.rootVolume = rootObservation('present', {
        attachmentStatus: 'unexpected',
      });
    });
    await expect(
      provider.converge(convergenceInput(provider)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'rootVolume',
      reason: 'unexpected-attachment',
    });
    expect(provider.api.deleteVolume).not.toHaveBeenCalled();
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('allows exactly owned fixed-spec drift to be purged', async () => {
    const provider = makeProvider({
      instance: instanceObservation('present', { specStatus: 'conflict' }),
      rootVolume: rootObservation('present', { specStatus: 'conflict' }),
      securityGroup: securityGroupObservation('present', {
        specStatus: 'conflict',
      }),
    });
    provider.api.terminateInstances.mockImplementationOnce(async () => {
      provider.events.push('mutate:instance');
      provider.state.instance = instanceObservation('terminal', {
        specStatus: 'conflict',
      });
      provider.state.rootVolume = rootObservation('available', {
        specStatus: 'conflict',
      });
      return { unsafeProviderDetail: 'ignored' };
    });

    await expect(
      provider.converge(convergenceInput(provider)),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expect(provider.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(provider.api.deleteVolume).toHaveBeenCalledTimes(1);
    expect(provider.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it('never mutates unowned or ambiguous instance evidence', async () => {
    const unowned = makeProvider({
      instance: instanceObservation('present', {
        ownershipStatus: 'absent',
      }),
    });
    await expect(
      unowned.converge(convergenceInput(unowned)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'instance',
      reason: 'ownership-mismatch',
    });
    expect(unowned.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(unowned.api.terminateInstances).not.toHaveBeenCalled();

    const ambiguous = makeProvider();
    inspectAwsSingleNodeInstance.mockRejectedValueOnce(
      Object.assign(new AwsSingleNodeEvidenceConflictError(), {
        detail: 'unsafe provider detail',
      }),
    );
    await expect(
      ambiguous.converge(convergenceInput(ambiguous)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'instance',
      reason: 'ownership-ambiguity',
    });
    expect(ambiguous.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(ambiguous.api.terminateInstances).not.toHaveBeenCalled();
  });

  it('reuses stored attempts without refencing and validates stored deletions', async () => {
    const provider = makeProvider();
    const instanceAttempt = createAwsDestructionAttempt(
      INTENT,
      'instance',
      IDS.instance,
    );
    await provider.converge(
      convergenceInput(provider, {
        storedDestroyAttempts: {
          ...EMPTY_EVIDENCE,
          instance: instanceAttempt,
        },
      }),
    );
    expect(provider.recordDestroyAttempt).toHaveBeenCalledTimes(2);
    expect(provider.recordDestroyAttempt).not.toHaveBeenCalledWith(
      instanceAttempt,
    );
    expect(provider.events.indexOf('mutate:instance')).toBeLessThan(
      provider.events.indexOf('attempt:rootVolume'),
    );

    const absent = makeProvider({
      instance: instanceObservation('absent'),
      rootVolume: rootObservation('absent'),
      securityGroup: securityGroupObservation('absent'),
    });
    const storedDeletionRecords = Object.fromEntries(
      Object.entries(IDS).map(([role, id]) => [
        role,
        createAwsDeletionRecord(INTENT, role, id, null),
      ]),
    );
    const result = await absent.converge(
      convergenceInput(absent, { storedDeletionRecords }),
    );
    expect(absent.recordDeletion).not.toHaveBeenCalled();
    expect(absent.recordDestroyAttempt).not.toHaveBeenCalled();
    expect(absent.api.terminateInstances).not.toHaveBeenCalled();
    expect(result.resources.instance.deletionId).toBe(
      storedDeletionRecords.instance.deletionId,
    );
  });

  it('retries transient evidence reads but stops on unknown evidence', async () => {
    const transient = makeProvider({
      instance: instanceObservation('absent'),
      rootVolume: rootObservation('absent'),
      securityGroup: securityGroupObservation('absent'),
    });
    inspectAwsSingleNodeInstance.mockRejectedValueOnce(
      Object.assign(new AwsSingleNodeEvidenceTransientError(), {
        detail: 'unsafe transient detail',
      }),
    );
    await expect(
      transient.converge(convergenceInput(transient)),
    ).resolves.toMatchObject({ status: 'destroyed' });
    expect(transient.sleep).toHaveBeenCalledTimes(4);

    const unknown = makeProvider();
    inspectAwsSingleNodeInstance.mockRejectedValueOnce(
      Object.assign(new AwsSingleNodeEvidenceUnknownError(), {
        detail: 'unsafe unknown detail',
      }),
    );
    const failure = await unknown
      .converge(convergenceInput(unknown))
      .catch((/** @type {unknown} */ error) => error);
    expect(failure).toBeInstanceOf(AwsSingleNodeDestructionConflictError);
    expect(failure).toMatchObject({
      reason: 'unknown-evidence',
      role: 'instance',
    });
    expect(JSON.stringify(failure)).not.toContain('unsafe unknown detail');
  });

  it('times out before deleting the group if compute absence cannot be confirmed', async () => {
    const provider = makeProvider({
      instance: instanceObservation('absent'),
      rootVolume: rootObservation('absent'),
      noEffect: ['securityGroup'],
      sleepToDeadline: true,
    });
    const input = convergenceInput(provider, {
      storedResourceIds: {
        instance: null,
        rootVolume: null,
        securityGroup: IDS.securityGroup,
      },
    });

    await expect(provider.converge(input)).rejects.toBeInstanceOf(
      AwsSingleNodeDestructionTimeoutError,
    );
    expect(inspectAwsSingleNodeEmptyCompute).toHaveBeenCalledTimes(1);
    expect(provider.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(provider.recordDeletion).not.toHaveBeenCalled();
  });

  it('bounds dependency retries when the group remains after deletion', async () => {
    const provider = makeProvider({ noEffect: ['securityGroup'] });
    await expect(
      provider.converge(
        convergenceInput(provider, {
          storedResourceIds: {
            ...EMPTY_EVIDENCE,
            securityGroup: IDS.securityGroup,
          },
        }),
      ),
    ).rejects.toBeInstanceOf(AwsSingleNodeDestructionTimeoutError);
    expect(provider.api.deleteSecurityGroup).toHaveBeenCalled();
    expect(provider.recordDeletion).not.toHaveBeenCalled();
  });

  it('sanitizes durable callback failures and never mutates before a fence', async () => {
    const provider = makeProvider({ attemptFailure: true });
    const failure = await provider
      .converge(convergenceInput(provider))
      .catch((/** @type {unknown} */ error) => error);

    expect(failure).toBeInstanceOf(AwsSingleNodeDestructionTransientError);
    expect(failure).toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_TRANSIENT',
      role: 'instance',
      operation: 'record-destroy-attempt',
    });
    expect(provider.api.terminateInstances).not.toHaveBeenCalled();
    expect(JSON.stringify(failure)).not.toContain('aws-secret-callback');
  });

  it('rejects accessors without invoking them and calls capabilities receiver-free', async () => {
    const provider = makeProvider({
      keepRootAttached: true,
      releaseRootOnSleep: true,
    });
    await expect(
      provider.converge(convergenceInput(provider)),
    ).resolves.toMatchObject({ status: 'destroyed' });

    let inputGetterCalls = 0;
    const accessorInput = convergenceInput(provider);
    Object.defineProperty(accessorInput, 'intent', {
      enumerable: true,
      get() {
        inputGetterCalls += 1;
        throw new Error('accessor secret');
      },
    });
    await expect(provider.converge(accessorInput)).rejects.toThrow(
      /own data field/iu,
    );
    expect(inputGetterCalls).toBe(0);

    let apiGetterCalls = 0;
    const accessorApi = { ...provider.api };
    Object.defineProperty(accessorApi, 'deleteSecurityGroup', {
      enumerable: true,
      get() {
        apiGetterCalls += 1;
        throw new Error('api accessor secret');
      },
    });
    await expect(
      provider.converge(
        convergenceInput(provider, {
          api: accessorApi,
          storedResourceIds: {
            instance: null,
            rootVolume: null,
            securityGroup: null,
          },
        }),
      ),
    ).rejects.toThrow(/deleteSecurityGroup is required/iu);
    expect(apiGetterCalls).toBe(0);
  });
});
