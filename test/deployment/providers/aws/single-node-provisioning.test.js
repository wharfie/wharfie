/* eslint-disable jsdoc/valid-types -- Explicit @this annotations verify that injected capabilities receive no authority-bearing receiver. */

import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import { createApplicationRevision } from '../../../../src/core/runtime/application-revision.js';
import { createArtifactRecord } from '../../../../src/core/runtime/artifact-record.js';
import { sha256Base64Url } from '../../../../src/core/runtime/content-id.js';
import { createAwsProviderScope } from '../../../../src/core/runtime/deployment-provider-scope.js';
import { createAwsSingleNodeOperationAuthorityFactory } from '../../../../src/core/runtime/providers/aws/operation-authority.js';
import { createAwsSingleNodeApplyCoordinator } from '../../../../src/core/runtime/providers/aws/single-node-apply.js';
import {
  createAwsProvisionedResourceRecord,
  createAwsProvisioningMutationAttempt,
} from '../../../../src/core/runtime/providers/aws/single-node-journal-evidence.js';
import { createAwsSingleNodeDestroyCoordinator } from '../../../../src/core/runtime/providers/aws/single-node-destroy.js';
import { createAwsSingleNodeDestructionConverger } from '../../../../src/core/runtime/providers/aws/single-node-destruction.js';
import {
  advanceSingleNodeDeploymentJournal,
  completeSingleNodeDeploymentMutation,
  createSingleNodeDeploymentJournal,
  getSingleNodeDeploymentMutationAttempt,
  getSingleNodeDeploymentProvisioningRecoveryState,
  prepareSingleNodeDeploymentMutations,
  recordSingleNodeDeploymentAwsComputeObservation,
  recordSingleNodeDeploymentAwsUntrackedIds,
  recordSingleNodeDeploymentAwsVerifiedInstance,
  rejectSingleNodeDeploymentMutation,
  validateSingleNodeDeploymentJournalSuccessor,
} from '../../../../src/core/runtime/single-node-deployment-journal.js';
import {
  AWS_SINGLE_NODE_PROVISIONING_DEADLINE_MS,
  AWS_SINGLE_NODE_PROVISIONING_MAX_ATTEMPTS,
  AWS_SINGLE_NODE_PROVISIONING_RESULT_KIND,
  AWS_SINGLE_NODE_PROVISIONING_RESULT_SCHEMA_VERSION,
  AWS_SINGLE_NODE_PREPARED_CREATE_RECONCILIATION_RESULT_KIND,
  AwsSingleNodeProvisioningConflictError,
  AwsSingleNodeProvisioningTimeoutError,
  createAwsSingleNodeProvisioningConverger,
} from '../../../../src/core/runtime/providers/aws/single-node-provisioning.js';
import {
  AWS_SINGLE_NODE_SECURITY_GROUP_DESCRIPTION,
  createAwsSingleNodeResourceIdentity,
  createAwsSingleNodeRunInstancesClientToken,
} from '../../../../src/core/runtime/providers/aws/resource-identity.js';
import {
  AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION,
  AWS_SINGLE_NODE_ROOT_VOLUME_IOPS,
  AWS_SINGLE_NODE_ROOT_VOLUME_THROUGHPUT,
} from '../../../../src/core/runtime/providers/aws/single-node-requests.js';
import {
  AWS_SINGLE_NODE_INSTANCE_TYPE,
  resolveAwsSingleNodePlan,
} from '../../../../src/core/runtime/providers/aws/single-node-plan.js';
import { createAwsSingleNodeProvisioningIntent } from '../../../../src/core/runtime/providers/aws/single-node-provisioning-intent.js';
import {
  createSingleNodeCloudInit,
  SINGLE_NODE_CLOUD_INIT_MAX_BYTES,
} from '../../../../src/core/runtime/single-node-cloud-init.js';
import { createSingleNodeDeploymentDesired } from '../../../../src/core/runtime/single-node-deployment-desired.js';
import { createSingleNodeDeploymentIncarnationId } from '../../../../src/core/runtime/single-node-deployment-identity.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../../../../src/core/runtime/single-node-deployment-intent.js';
import {
  activationEvidence,
  HOST_FINGERPRINT,
  PUBLIC_IPV4,
} from './activation-evidence.js';

const REGION = 'us-east-2';
const ACCOUNT_ID = '123456789012';
const VPC_ID = 'vpc-0123456789abcdef0';
const SUBNET_ID = 'subnet-0123456789abcdef0';
const ROUTE_TABLE_ID = 'rtb-0123456789abcdef0';
const INTERNET_GATEWAY_ID = 'igw-0123456789abcdef0';
const NETWORK_ACL_ID = 'acl-0123456789abcdef0';
const NETWORK_ACL_ASSOCIATION_ID = 'aclassoc-0123456789abcdef0';
const AMI_ID = 'ami-0123456789abcdef0';
const SNAPSHOT_ID = 'snap-0123456789abcdef0';
const SECURITY_GROUP_ID = 'sg-0123456789abcdef0';
const RESPONSE_SECURITY_GROUP_ID = 'sg-1123456789abcdef0';
const INSTANCE_ID = 'i-0123456789abcdef0';
const RESPONSE_INSTANCE_ID = 'i-1123456789abcdef0';
const VOLUME_ID = 'vol-0123456789abcdef0';
const NETWORK_INTERFACE_ID = 'eni-0123456789abcdef0';
const KEY = Buffer.concat([
  Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0\x20'),
  Buffer.alloc(32, 17),
]);
const SSH_IDENTITY = {
  privateKeyPath: '/fixture/key',
  publicKey: `ssh-ed25519 ${KEY.toString('base64')}`,
  publicKeyFingerprint: `SHA256:${createHash('sha256').update(KEY).digest('base64').replace(/=+$/u, '')}`,
  knownHostsPath: '/fixture/hosts',
};
const INCARNATION_ID = createSingleNodeDeploymentIncarnationId(
  Buffer.alloc(32, 51),
);
/** @type {Buffer} */
let CLOUD_INIT_BYTES;
const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});

/** @type {Readonly<Record<string, any>>} */
let plan;
/** @type {Readonly<Record<string, any>>} */
let provisioningIntent;
/** @type {Readonly<Record<string, any>>} */
let identities;

beforeAll(async () => {
  plan = await resolveAwsSingleNodePlan({
    desired: createSingleNodeDeploymentDesired(makeApplyInput()),
    providerScope: createAwsProviderScope({
      partition: 'aws',
      accountId: ACCOUNT_ID,
      region: REGION,
    }),
    api: makePlanApi(),
  });
  CLOUD_INIT_BYTES = createSingleNodeCloudInit({
    deploymentInstanceId: plan.deploymentInstanceId,
    incarnationId: INCARNATION_ID,
    publicKey: SSH_IDENTITY.publicKey,
    publicKeyFingerprint: SSH_IDENTITY.publicKeyFingerprint,
  }).bytes;
  provisioningIntent = makeProvisioningIntent(CLOUD_INIT_BYTES);
  identities = {
    securityGroup: createAwsSingleNodeResourceIdentity(
      provisioningIntent,
      'securityGroup',
    ),
    instance: createAwsSingleNodeResourceIdentity(
      provisioningIntent,
      'instance',
    ),
    rootVolume: createAwsSingleNodeResourceIdentity(
      provisioningIntent,
      'rootVolume',
    ),
  };
});

/** @param {string|Buffer|Uint8Array} value */
function digest(value) {
  return { algorithm: 'sha256', value: sha256Base64Url(value) };
}

/** @template T @param {T} value @returns {T} */
function clone(value) {
  return /** @type {T} */ (JSON.parse(JSON.stringify(value)));
}

/** @param {any} value @returns {boolean} */
function deeplyFrozen(value) {
  return (
    value === null ||
    typeof value !== 'object' ||
    (Object.isFrozen(value) && Object.values(value).every(deeplyFrozen))
  );
}

/** @param {Buffer|Uint8Array} bytes */
function makeProvisioningIntent(bytes) {
  return createAwsSingleNodeProvisioningIntent({
    plan,
    incarnationId: INCARNATION_ID,
    cloudInitDigest: digest(bytes),
  });
}

function makeApplyInput() {
  const revision = createApplicationRevision({
    contract: {
      schemaVersion: 4,
      app: { id: 'hello-app' },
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
  const artifactRecord = createArtifactRecord({
    bytes: Buffer.from('exact Linux SEA payload'),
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
  const intent = createSingleNodeDeploymentIntent({
    deployment: { id: 'hello-production' },
    appId: 'hello-app',
    target: TARGET,
    mode: SINGLE_NODE_DEPLOYMENT_MODE,
    machine: SINGLE_NODE_MACHINE,
    access: {
      kind: 'public-ssh',
      allowedIpv4: ['203.0.113.9/32', '203.0.113.7/32'],
    },
    provider: { kind: 'aws', region: REGION },
  });
  return {
    intent,
    revision,
    artifactRecord,
    observation: {
      artifactId: artifactRecord.artifactId,
      byteDigest: artifactRecord.byteDigest,
      size: artifactRecord.size,
    },
  };
}

function networkAclResponse() {
  const Entries = [];
  for (const Egress of [false, true]) {
    Entries.push(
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
    );
  }
  return {
    NetworkAcls: [
      {
        NetworkAclId: NETWORK_ACL_ID,
        VpcId: VPC_ID,
        OwnerId: ACCOUNT_ID,
        IsDefault: true,
        Associations: [
          {
            NetworkAclAssociationId: NETWORK_ACL_ASSOCIATION_ID,
            NetworkAclId: NETWORK_ACL_ID,
            SubnetId: SUBNET_ID,
          },
        ],
        Entries,
      },
    ],
  };
}

function makePlanApi() {
  return {
    describeImages: async () => ({
      Images: [
        {
          ImageId: AMI_ID,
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
                SnapshotId: SNAPSHOT_ID,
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
        { InstanceType: AWS_SINGLE_NODE_INSTANCE_TYPE, Location: 'use2-az1' },
      ],
    }),
    describeInstances: async () => ({ Reservations: [] }),
    describeInternetGateways: async () => ({
      InternetGateways: [
        {
          InternetGatewayId: INTERNET_GATEWAY_ID,
          OwnerId: ACCOUNT_ID,
          Attachments: [{ VpcId: VPC_ID, State: 'available' }],
        },
      ],
    }),
    describeNetworkAcls: async () => networkAclResponse(),
    describeRouteTables: async () => ({
      RouteTables: [
        {
          RouteTableId: ROUTE_TABLE_ID,
          VpcId: VPC_ID,
          OwnerId: ACCOUNT_ID,
          Associations: [{ Main: true }],
          Routes: [
            {
              DestinationCidrBlock: '0.0.0.0/0',
              GatewayId: INTERNET_GATEWAY_ID,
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
          SubnetId: SUBNET_ID,
          VpcId: VPC_ID,
          OwnerId: ACCOUNT_ID,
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
          VpcId: VPC_ID,
          OwnerId: ACCOUNT_ID,
          IsDefault: true,
          State: 'available',
        },
      ],
    }),
  };
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
function securityGroup(overrides = {}) {
  return {
    GroupId: SECURITY_GROUP_ID,
    OwnerId: ACCOUNT_ID,
    VpcId: VPC_ID,
    GroupName: identities.securityGroup.name,
    Description: AWS_SINGLE_NODE_SECURITY_GROUP_DESCRIPTION,
    Tags: clone(identities.securityGroup.tags),
    IpPermissions: [
      {
        IpProtocol: 'tcp',
        FromPort: 22,
        ToPort: 22,
        IpRanges: provisioningIntent.plan.desired.intent.access.allowedIpv4.map(
          (/** @type {string} */ CidrIp) => ({ CidrIp }),
        ),
      },
    ],
    IpPermissionsEgress: [
      {
        IpProtocol: '-1',
        IpRanges: [{ CidrIp: '0.0.0.0/0' }],
        Ipv6Ranges: [{ CidrIpv6: '::/0' }],
      },
    ],
    ...overrides,
  };
}

function partialSecurityGroup() {
  return securityGroup({
    IpPermissions: [
      {
        IpProtocol: 'tcp',
        FromPort: 22,
        ToPort: 22,
        IpRanges: [{ CidrIp: '203.0.113.7/32' }],
      },
    ],
  });
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
function instance(overrides = {}) {
  const groupName = identities.securityGroup.name;
  return {
    InstanceId: INSTANCE_ID,
    ClientToken: createAwsSingleNodeRunInstancesClientToken(provisioningIntent),
    ImageId: AMI_ID,
    InstanceType: 't3.small',
    VpcId: VPC_ID,
    SubnetId: SUBNET_ID,
    Architecture: 'x86_64',
    RootDeviceType: 'ebs',
    RootDeviceName: '/dev/sda1',
    VirtualizationType: 'hvm',
    EnaSupport: true,
    EbsOptimized: true,
    Monitoring: { State: 'disabled' },
    HibernationOptions: { Configured: false },
    EnclaveOptions: { Enabled: false },
    Placement: { AvailabilityZone: 'us-east-2a', Tenancy: 'default' },
    State: { Name: 'running' },
    SecurityGroups: [{ GroupId: SECURITY_GROUP_ID, GroupName: groupName }],
    Tags: clone(identities.instance.tags),
    MetadataOptions: {
      State: 'applied',
      HttpEndpoint: 'enabled',
      HttpTokens: 'required',
      HttpPutResponseHopLimit: 1,
      HttpProtocolIpv6: 'disabled',
      InstanceMetadataTags: 'disabled',
    },
    NetworkInterfaces: [
      {
        NetworkInterfaceId: NETWORK_INTERFACE_ID,
        Description: AWS_SINGLE_NODE_PRIMARY_NETWORK_INTERFACE_DESCRIPTION,
        InterfaceType: 'interface',
        SubnetId: SUBNET_ID,
        VpcId: VPC_ID,
        Groups: [{ GroupId: SECURITY_GROUP_ID, GroupName: groupName }],
        Ipv6Addresses: [],
        Attachment: {
          DeviceIndex: 0,
          NetworkCardIndex: 0,
          DeleteOnTermination: true,
          Status: 'attached',
        },
        Association: { PublicIp: PUBLIC_IPV4 },
      },
    ],
    PublicIpAddress: PUBLIC_IPV4,
    BlockDeviceMappings: [
      {
        DeviceName: '/dev/sda1',
        Ebs: {
          VolumeId: VOLUME_ID,
          DeleteOnTermination: true,
          Status: 'attached',
        },
      },
    ],
    ...overrides,
  };
}

function settlingInstance() {
  return instance({
    State: { Name: 'pending' },
    MetadataOptions: { ...instance().MetadataOptions, State: 'pending' },
  });
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
function volume(overrides = {}) {
  return {
    VolumeId: VOLUME_ID,
    AvailabilityZone: 'us-east-2a',
    SnapshotId: SNAPSHOT_ID,
    VolumeType: 'gp3',
    Size: 8,
    Iops: AWS_SINGLE_NODE_ROOT_VOLUME_IOPS,
    Throughput: AWS_SINGLE_NODE_ROOT_VOLUME_THROUGHPUT,
    Encrypted: true,
    MultiAttachEnabled: false,
    State: 'in-use',
    Tags: clone(identities.rootVolume.tags),
    Attachments: [
      {
        InstanceId: INSTANCE_ID,
        VolumeId: VOLUME_ID,
        Device: '/dev/sda1',
        DeleteOnTermination: true,
        State: 'attached',
      },
    ],
    ...overrides,
  };
}

function exactCreditResponse() {
  return {
    InstanceCreditSpecifications: [
      { InstanceId: INSTANCE_ID, CpuCredits: 'standard' },
    ],
  };
}

/**
 * @param {Record<string, any>} request
 * @param {Record<string, any>} [values]
 */
function exactAttributeResponse(request, values = {}) {
  let responseKey;
  let expectedValue;
  switch (request.Attribute) {
    case 'disableApiStop':
      responseKey = 'DisableApiStop';
      expectedValue = false;
      break;
    case 'disableApiTermination':
      responseKey = 'DisableApiTermination';
      expectedValue = false;
      break;
    case 'instanceInitiatedShutdownBehavior':
      responseKey = 'InstanceInitiatedShutdownBehavior';
      expectedValue = 'stop';
      break;
    default:
      throw new Error('unsupported test attribute');
  }
  const value = Object.hasOwn(values, request.Attribute)
    ? values[request.Attribute]
    : expectedValue;
  return {
    $metadata: { httpStatusCode: 200 },
    InstanceId: request.InstanceId,
    [responseKey]: { Value: value },
  };
}

function emptyRecoveryIds() {
  return { securityGroup: null, instance: null, rootVolume: null };
}

function emptyRecoveryAttempts() {
  return { securityGroup: null, instance: null, rootVolume: null };
}

function allAttempts() {
  return {
    securityGroup: createAwsProvisioningMutationAttempt(
      provisioningIntent,
      'securityGroup',
    ),
    instance: createAwsProvisioningMutationAttempt(
      provisioningIntent,
      'instance',
    ),
    rootVolume: createAwsProvisioningMutationAttempt(
      provisioningIntent,
      'rootVolume',
    ),
  };
}

function allIds() {
  return {
    securityGroup: SECURITY_GROUP_ID,
    instance: INSTANCE_ID,
    rootVolume: VOLUME_ID,
  };
}

/**
 * @typedef {{
 *   securityGroup?: string,
 *   instance?: string,
 *   volume?: string,
 *   createSecurityGroupTargets?: string[],
 *   runInstancesTargets?: string[],
 *   throwCreateSecurityGroup?: boolean,
 *   throwRunInstances?: boolean,
 *   onRecordMutationAttempts?: (records: any[]) => void,
 * }} HarnessOptions
 */

/**
 * @param {HarnessOptions} [options]
 */
function makeHarness(options = {}) {
  let securityGroupState = options.securityGroup ?? 'absent';
  let instanceState = options.instance ?? 'absent';
  let volumeState = options.volume ?? 'absent';
  let createSecurityGroupCall = 0;
  let runInstancesCall = 0;
  /** @type {Array<Record<string, any>>} */
  const events = [];
  /** @type {unknown[]} */
  const apiReceivers = [];
  /** @type {unknown[]} */
  const callbackReceivers = [];

  function observedSecurityGroup() {
    if (securityGroupState === 'absent') return null;
    if (securityGroupState === 'partial') return partialSecurityGroup();
    if (securityGroupState === 'spec-conflict') {
      return securityGroup({ Description: 'unexpected description' });
    }
    if (securityGroupState === 'scope-conflict') {
      return securityGroup({ OwnerId: '999999999999' });
    }
    if (securityGroupState === 'ownership-conflict') {
      const Tags = clone(identities.securityGroup.tags);
      Tags[0].Value = 'wrong-owned-value';
      return securityGroup({ Tags });
    }
    return securityGroup();
  }

  function observedInstance() {
    if (instanceState === 'absent') return null;
    if (instanceState === 'settling') return settlingInstance();
    if (instanceState === 'terminal') {
      return instance({ State: { Name: 'terminated' } });
    }
    if (instanceState === 'stripped') {
      return instance({
        State: { Name: 'terminated' },
        SubnetId: undefined,
        BlockDeviceMappings: [],
      });
    }
    if (instanceState === 'shutting-down') {
      return instance({ State: { Name: 'shutting-down' } });
    }
    return instance();
  }

  function observedVolume() {
    if (volumeState === 'absent') return null;
    if (volumeState === 'settling') {
      return volume({ State: 'creating', Attachments: [] });
    }
    if (volumeState === 'spec-conflict') return volume({ Iops: 6000 });
    if (volumeState === 'unexpected-attachment') {
      return volume({
        Attachments: [
          {
            ...volume().Attachments[0],
            InstanceId: RESPONSE_INSTANCE_ID,
          },
        ],
      });
    }
    return volume();
  }

  const api = {
    describeSecurityGroups: jest.fn(
      /** @this {unknown} */
      async function () {
        apiReceivers.push(this);
        const observed = observedSecurityGroup();
        return { SecurityGroups: observed === null ? [] : [observed] };
      },
    ),
    describeInstances: jest.fn(
      /** @this {unknown} */
      async function (/** @type {Record<string, any>} */ _request) {
        apiReceivers.push(this);
        const observed = observedInstance();
        return {
          Reservations:
            observed === null
              ? []
              : [
                  {
                    ReservationId: 'r-0123456789abcdef0',
                    OwnerId: ACCOUNT_ID,
                    Instances: [observed],
                  },
                ],
        };
      },
    ),
    describeVolumes: jest.fn(
      /** @this {unknown} */
      async function (/** @type {Record<string, any>} */ _request) {
        apiReceivers.push(this);
        const observed = observedVolume();
        return { Volumes: observed === null ? [] : [observed] };
      },
    ),
    describeInstanceAttribute: jest.fn(
      /** @this {unknown} @param {Record<string, any>} request */
      async function (request) {
        apiReceivers.push(this);
        return exactAttributeResponse(
          request,
          instanceState === 'spec-conflict'
            ? { disableApiTermination: true }
            : {},
        );
      },
    ),
    describeInstanceCreditSpecifications: jest.fn(
      /** @this {unknown} */
      async function () {
        apiReceivers.push(this);
        return instanceState === 'absent'
          ? { InstanceCreditSpecifications: [] }
          : exactCreditResponse();
      },
    ),
    createSecurityGroup: jest.fn(
      /** @this {unknown} @param {Record<string, any>} request */
      async function (request) {
        apiReceivers.push(this);
        events.push({ type: 'createSecurityGroup', request });
        const targets = options.createSecurityGroupTargets ?? ['partial'];
        securityGroupState =
          targets[Math.min(createSecurityGroupCall, targets.length - 1)];
        createSecurityGroupCall += 1;
        if (options.throwCreateSecurityGroup) {
          throw new Error('provider credential sentinel');
        }
        return { GroupId: RESPONSE_SECURITY_GROUP_ID };
      },
    ),
    authorizeSecurityGroupIngress: jest.fn(
      /** @this {unknown} @param {Record<string, any>} request */
      async function (request) {
        apiReceivers.push(this);
        events.push({ type: 'authorizeSecurityGroupIngress', request });
        securityGroupState = 'exact';
        return { Return: true };
      },
    ),
    runInstances: jest.fn(
      /** @this {unknown} @param {Record<string, any>} request */
      async function (request) {
        apiReceivers.push(this);
        events.push({ type: 'runInstances', request });
        const targets = options.runInstancesTargets ?? ['exact'];
        const target = targets[Math.min(runInstancesCall, targets.length - 1)];
        runInstancesCall += 1;
        if (target === 'volume-first') {
          volumeState = 'exact';
        } else if (target !== 'absent') {
          instanceState = target === 'settling' ? 'settling' : target;
          volumeState = target === 'settling' ? 'settling' : 'exact';
        }
        if (options.throwRunInstances) {
          throw new Error('provider credential sentinel');
        }
        return { Instances: [{ InstanceId: RESPONSE_INSTANCE_ID }] };
      },
    ),
  };

  const callbacks = {
    recordLaunchRejection: jest.fn(async (/** @type {unknown} */ attempt) => {
      events.push({ type: 'rejection', attempt });
    }),
    recordAbsentRootVolume: jest.fn(async () => {}),
    recordComputeObservation: jest.fn(
      async (/** @type {unknown} */ _observation) => {},
    ),
    recordMutationAttempts: jest.fn(
      /** @this {unknown} @param {any[]} records */
      async function (records) {
        callbackReceivers.push(this);
        events.push({
          type: 'recordMutationAttempts',
          roles: records.map((record) => record.role),
          records,
        });
        options.onRecordMutationAttempts?.(records);
      },
    ),
    recordResource: jest.fn(
      /** @this {unknown} @param {Record<string, any>} record */
      async function (record) {
        callbackReceivers.push(this);
        events.push({
          type: 'recordResource',
          role: record.role,
          id: record.providerResourceId,
          record,
        });
      },
    ),
  };

  return {
    api,
    callbacks,
    events,
    apiReceivers,
    callbackReceivers,
    setExactCompute() {
      instanceState = 'exact';
      volumeState = 'exact';
    },
    setAbsentCompute() {
      instanceState = 'absent';
      volumeState = 'absent';
    },
    removeSecurityGroup() {
      securityGroupState = 'absent';
    },
  };
}

/**
 * @param {(() => void|Promise<void>)} [onSleep]
 */
function makeTestConverger(onSleep = () => {}) {
  let milliseconds = 0;
  const sleep = jest.fn(async (/** @type {number} */ delay) => {
    milliseconds += delay;
    await onSleep();
  });
  return {
    converger: createAwsSingleNodeProvisioningConverger({
      now: () => milliseconds,
      sleep,
    }),
    sleep,
    setTime(/** @type {number} */ value) {
      milliseconds = value;
    },
  };
}

/**
 * @param {ReturnType<typeof makeHarness>} harness
 * @param {Record<string, any>} [overrides]
 */
function mutationInput(harness, overrides = {}) {
  return {
    intent: provisioningIntent,
    cloudInitBytes: CLOUD_INIT_BYTES,
    storedResourceIds: emptyRecoveryIds(),
    storedMutationAttempts: emptyRecoveryAttempts(),
    storedComputeObservation: null,
    verifiedInstanceId: null,
    recordVerifiedInstance: jest.fn(async () => {}),
    api: harness.api,
    recordComputeObservation: harness.callbacks.recordComputeObservation,
    recordUntrackedIds: jest.fn(async () => {}),
    recordMutationAttempts: harness.callbacks.recordMutationAttempts,
    recordResource: harness.callbacks.recordResource,
    ...overrides,
  };
}

/** @param {ReturnType<typeof makeHarness>} harness @param {Record<string, any>} [overrides] */
function convergenceInput(harness, overrides = {}) {
  return mutationInput(harness, {
    recordLaunchRejection: harness.callbacks.recordLaunchRejection,
    ...overrides,
  });
}

/** @param {ReturnType<typeof makeHarness>} harness @param {Record<string, any>} [overrides] */
function destroyInput(harness, overrides = {}) {
  return mutationInput(harness, {
    untrackedIds: [],
    recordAbsentRootVolume: harness.callbacks.recordAbsentRootVolume,
    ...overrides,
  });
}

/**
 * @param {ReturnType<typeof makeHarness>} harness
 * @param {Record<string, any>} [overrides]
 */
function verificationInput(harness, overrides = {}) {
  return {
    intent: provisioningIntent,
    storedResourceIds: allIds(),
    storedMutationAttempts: allAttempts(),
    api: harness.api,
    ...overrides,
  };
}

describe('AWS operator credentials during apply', () => {
  it('rotates in flight, then resumes an expired launch readback only in the original scope', async () => {
    const harness = makeHarness();
    const providerScope = plan.providerSpec.providerScope;
    let session = 'initial';
    const expired = jest.fn();
    /** @type {string[]} */
    const calls = [];
    const open = createAwsSingleNodeOperationAuthorityFactory({
      createCredentialProvider: () => async () => {
        if (session === 'expired') {
          expired();
          throw Object.assign(new Error('synthetic-operator-expired'), {
            name: 'ExpiredToken',
          });
        }
        return {
          accessKeyId: `synthetic-operator-${session}`,
          secretAccessKey: 'synthetic-operator-secret',
          sessionToken: `synthetic-operator-token-${session}`,
        };
      },
      createStsClient: (
        /** @type {Record<string, any>} */ { credentials },
      ) => ({
        async getCallerIdentity() {
          const { accessKeyId } = await credentials();
          calls.push(`sts:${accessKeyId}`);
          const Account =
            accessKeyId === 'synthetic-operator-foreign'
              ? '210987654321'
              : ACCOUNT_ID;
          return {
            Account,
            Arn: `arn:aws:sts::${Account}:assumed-role/operator/test`,
          };
        },
        close: async () => {},
      }),
      createEc2Client: (
        /** @type {Record<string, any>} */ { credentials },
      ) => ({
        ...Object.fromEntries(
          Object.entries(harness.api).map(([method, invoke]) => [
            method,
            async (/** @type {unknown} */ input) => {
              const { accessKeyId } = await credentials();
              calls.push(`${method}:${accessKeyId}`);
              const result = await Reflect.apply(invoke, undefined, [input]);
              if (method === 'createSecurityGroup') session = 'rotated';
              if (method === 'runInstances') {
                // EC2 committed the instance and disk but the reply was lost.
                session = 'expired';
                throw new Error('synthetic-operator-lost-response');
              }
              return result;
            },
          ]),
        ),
        deleteSecurityGroup: jest.fn(),
        terminateInstances: jest.fn(),
        deleteVolume: jest.fn(),
        close: async () => {},
      }),
    });
    const clock = makeTestConverger(() => {
      clock.setTime(AWS_SINGLE_NODE_PROVISIONING_DEADLINE_MS);
    });
    /** @type {Readonly<Record<string, any>>|null} */
    let journal = null;
    const coordinator = createAwsSingleNodeApplyCoordinator({
      acquireOperationLock: async () => async () => {},
      createReadAuthority: async () => ({
        schemaVersion: 1,
        kind: 'awsSingleNodeReadAuthority',
        providerScope,
        api: {
          ...makePlanApi(),
          describeInstanceAttribute: harness.api.describeInstanceAttribute,
          describeInstanceCreditSpecifications:
            harness.api.describeInstanceCreditSpecifications,
        },
        resolveScope: async () => providerScope,
        close: async () => {},
      }),
      createOperationAuthority: open,
      resolvePlan: resolveAwsSingleNodePlan,
      createJournalStore: () => ({
        prepareStorage: async () => {},
        read: async () => journal,
        initialize: async (/** @type {unknown} */ value) => {
          expect(journal).toBeNull();
          journal = createSingleNodeDeploymentJournal(value);
          return journal;
        },
        commit: async (/** @type {Record<string, any>} */ request) => {
          expect(request.expectedJournalId).toBe(journal?.journalId);
          journal = validateSingleNodeDeploymentJournalSuccessor(
            journal,
            request.next,
          );
          return journal;
        },
      }),
      ensureSshIdentity: async () => SSH_IDENTITY,
      convergeProvisioning: clock.converger.converge,
      verifyProvisioning: clock.converger.verify,
      enrollSshHost: async () => ({
        address: PUBLIC_IPV4,
        algorithm: 'ssh-ed25519',
        fingerprint: HOST_FINGERPRINT,
      }),
      activate: async () =>
        activationEvidence(plan.desired, INCARNATION_ID, SSH_IDENTITY),
      randomBytes: () => Buffer.alloc(32, 51),
      wait: async () => {},
    });
    const apply = () =>
      coordinator.apply({
        ...makeApplyInput(),
        dataRoot: '/fixture',
        artifactPath: '/fixture/app',
      });

    await expect(apply()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TIMEOUT',
      stage: 'instance',
    });
    expect(expired).toHaveBeenCalled();
    expect(calls).toEqual(
      expect.arrayContaining([
        'createSecurityGroup:synthetic-operator-initial',
        'sts:synthetic-operator-rotated',
        'runInstances:synthetic-operator-rotated',
      ]),
    );
    const interrupted = journal;
    expect(interrupted).toMatchObject({ phase: 'provisioning' });
    for (const role of ['instance', 'rootVolume']) {
      expect(
        getSingleNodeDeploymentMutationAttempt(interrupted, role),
      ).toMatchObject({ state: 'prepared' });
    }
    session = 'foreign';
    await expect(apply()).rejects.toThrow(
      'do not match durable provider scope',
    );
    expect(journal).toBe(interrupted);
    expect(calls.filter((call) => call.endsWith('-foreign'))).toEqual([
      'sts:synthetic-operator-foreign',
      'sts:synthetic-operator-foreign',
    ]);

    session = 'renewed';
    const result = await apply();
    expect(result).toMatchObject({
      status: 'active',
      incarnationId: INCARNATION_ID,
    });
    expect(calls).toContain('describeInstances:synthetic-operator-renewed');
    expect(
      getSingleNodeDeploymentProvisioningRecoveryState(journal)
        .storedResourceIds,
    ).toEqual(allIds());
    expect(harness.api.createSecurityGroup).toHaveBeenCalledTimes(1);
    expect(harness.api.authorizeSecurityGroupIngress).toHaveBeenCalledTimes(1);
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    expect(harness.api.runInstances.mock.calls[0][0].ClientToken).toBe(
      createAwsSingleNodeRunInstancesClientToken(provisioningIntent),
    );
    expect(
      JSON.stringify({ interrupted, journal, result, events: harness.events }),
    ).not.toContain('synthetic-operator');
  });
});

describe('AWS single-node provisioning convergence', () => {
  it('releases a first refusal only after both slots read back empty', async () => {
    const harness = makeHarness();
    harness.api.runInstances.mockRejectedValue({
      name: 'VcpuLimitExceeded',
      $metadata: { httpStatusCode: 400 },
      message: 'provider-secret',
    });
    const { converger } = makeTestConverger();
    await expect(
      converger.converge(convergenceInput(harness)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_LAUNCH_REJECTED',
      message: 'AWS refused the EC2 launch (VcpuLimitExceeded).',
    });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    const rejected = harness.callbacks.recordLaunchRejection;
    expect(rejected).toHaveBeenCalledWith(allAttempts().instance);
    for (const read of [
      harness.api.describeInstances,
      harness.api.describeVolumes,
    ]) {
      const last = read.mock.invocationCallOrder.at(-1);
      expect(last).toBeGreaterThan(
        harness.api.runInstances.mock.invocationCallOrder[0],
      );
      expect(last).toBeLessThan(rejected.mock.invocationCallOrder[0]);
    }
  });

  it('keeps the pair fenced when discovery contradicts the first refusal', async () => {
    const harness = makeHarness();
    harness.api.runInstances.mockImplementation(async () => {
      harness.setExactCompute();
      throw Object.assign(new Error('secret'), {
        name: 'VcpuLimitExceeded',
        $metadata: { httpStatusCode: 400 },
      });
    });
    await expect(
      makeTestConverger().converger.converge(convergenceInput(harness)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'instance',
    });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
    expect(harness.callbacks.recordResource).toHaveBeenCalledTimes(1);
  });

  it.each(['attribute', 'credit', 'second filter', 'volume page'])(
    'a transient %s failure after positive inventory cannot release a refused launch',
    async (kind) => {
      const harness = makeHarness();
      harness.api.runInstances.mockImplementation(async () => {
        const lost = new Error('private');
        const visible = {
          Reservations: [
            {
              ReservationId: 'r-0123456789abcdef0',
              OwnerId: ACCOUNT_ID,
              Instances: [instance()],
            },
          ],
        };
        if (kind === 'volume page') {
          const firstPage = { Volumes: [volume()], NextToken: 'next' };
          harness.api.describeVolumes
            .mockResolvedValueOnce(firstPage)
            .mockRejectedValueOnce(lost);
        } else {
          harness.api.describeInstances.mockResolvedValueOnce(visible);
          if (kind === 'second filter')
            harness.api.describeInstances.mockRejectedValueOnce(lost);
          else {
            harness.api.describeInstances.mockResolvedValueOnce(visible);
            if (kind === 'attribute')
              harness.api.describeInstanceAttribute.mockRejectedValueOnce(lost);
            else
              harness.api.describeInstanceCreditSpecifications.mockRejectedValueOnce(
                lost,
              );
          }
        }
        throw Object.assign(new Error('refused'), {
          name: 'VcpuLimitExceeded',
          $metadata: { httpStatusCode: 400 },
        });
      });
      await expect(
        makeTestConverger().converger.converge(convergenceInput(harness)),
      ).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
        stage: kind === 'volume page' ? 'rootVolume' : 'instance',
      });
      expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
      expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
      expect(harness.callbacks.recordResource).toHaveBeenCalledTimes(1);
    },
  );

  it('does not replay over a previously visible instance after losing both the launch and its attribute read', async () => {
    const harness = makeHarness({ throwRunInstances: true });
    harness.api.describeInstanceAttribute.mockRejectedValueOnce(
      new Error('lost'),
    );
    const { converger, sleep } = makeTestConverger(() => {
      if (sleep.mock.calls.length === 1) harness.setAbsentCompute();
      if (sleep.mock.calls.length === 3) harness.setExactCompute();
    });
    await expect(
      converger.converge(convergenceInput(harness)),
    ).resolves.toMatchObject({ status: 'provisioned' });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
  });

  it.each(['instance', 'root mapping', 'second filter', 'volume page'])(
    'does not adopt a different %s after a failed read following an ambiguous launch',
    async (kind) => {
      const harness = makeHarness({ throwRunInstances: true });
      const first = instance();
      const otherDisk = 'vol-0aaaaaaaaaaaaaaa0';
      if (kind === 'root mapping')
        first.BlockDeviceMappings[0].Ebs.VolumeId = otherDisk;
      else first.InstanceId = RESPONSE_INSTANCE_ID;
      const visible = {
        Reservations: [
          {
            ReservationId: 'r-0123456789abcdef0',
            OwnerId: ACCOUNT_ID,
            Instances: [first],
          },
        ],
      };
      const run = harness.api.runInstances.getMockImplementation();
      if (!run) throw new Error('missing launch fake');
      harness.api.runInstances.mockImplementationOnce(async (request) => {
        if (kind === 'volume page') {
          harness.api.describeInstances
            .mockResolvedValueOnce({ Reservations: [] })
            .mockResolvedValueOnce({ Reservations: [] });
          const firstPage = {
            Volumes: [
              volume({
                VolumeId: otherDisk,
                Attachments: [],
                State: 'available',
              }),
            ],
            NextToken: 'next',
          };
          harness.api.describeVolumes
            .mockResolvedValueOnce(firstPage)
            .mockRejectedValueOnce(new Error('lost page'));
        } else {
          harness.api.describeInstances.mockResolvedValueOnce(visible);
          if (kind === 'second filter')
            harness.api.describeInstances.mockRejectedValueOnce(
              new Error('lost second filter'),
            );
          else {
            harness.api.describeInstances.mockResolvedValueOnce(visible);
            harness.api.describeInstanceAttribute.mockRejectedValueOnce(
              new Error('lost attribute'),
            );
          }
        }
        return await run(request);
      });
      await expect(
        makeTestConverger().converger.converge(convergenceInput(harness)),
      ).rejects.toBeInstanceOf(AwsSingleNodeProvisioningConflictError);
      expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
      expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
      expect(harness.callbacks.recordResource).toHaveBeenCalledTimes(1);
    },
  );

  it('never provisions an SSH endpoint selected from inconsistent token and ID reads', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    const changed = instance({ PublicIpAddress: '203.0.113.202' });
    changed.NetworkInterfaces[0].Association.PublicIp = changed.PublicIpAddress;
    harness.api.describeInstances.mockImplementation(async ({ Filters }) => ({
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [Filters[0].Name === 'instance-id' ? changed : instance()],
        },
      ],
    }));
    await expect(
      makeTestConverger().converger.converge(
        convergenceInput(harness, {
          storedResourceIds: allIds(),
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toMatchObject({
      stage: 'instance',
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(harness.callbacks.recordResource).not.toHaveBeenCalled();
    expect(harness.api.runInstances).not.toHaveBeenCalled();
  });

  it('stops safely when the refusal cannot be committed', async () => {
    const harness = makeHarness();
    harness.api.runInstances.mockRejectedValue({
      name: 'UnauthorizedOperation',
      $metadata: { httpStatusCode: 403 },
    });
    harness.callbacks.recordLaunchRejection.mockRejectedValue(
      new Error('private journal details'),
    );
    await expect(
      makeTestConverger().converger.converge(convergenceInput(harness)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      stage: 'instance',
    });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
  });

  it('waits for an acknowledged launch without replaying or trusting response IDs', async () => {
    const harness = makeHarness({ runInstancesTargets: ['absent'] });
    const { converger, sleep } = makeTestConverger(() => {
      if (sleep.mock.calls.length === 2) harness.setExactCompute();
    });
    await expect(
      converger.converge(convergenceInput(harness)),
    ).resolves.toMatchObject({
      resources: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
    });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
  });

  it('recovers a late commit after a lost response and a refused replay', async () => {
    const harness = makeHarness();
    harness.api.runInstances
      .mockRejectedValueOnce(new Error('lost response'))
      .mockRejectedValue({
        name: 'VcpuLimitExceeded',
        $metadata: { httpStatusCode: 400 },
      });
    const { converger } = makeTestConverger(() => {
      if (harness.api.runInstances.mock.calls.length === 2) {
        harness.setExactCompute();
      }
    });
    await expect(
      converger.converge(convergenceInput(harness)),
    ).resolves.toMatchObject({
      status: 'provisioned',
      resources: { instanceId: INSTANCE_ID },
    });
    expect(harness.api.runInstances).toHaveBeenCalledTimes(2);
    expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
  });

  it('never launches over a tagged volume, even with an empty instance slot', async () => {
    const harness = makeHarness({ volume: 'exact' });
    await expect(
      makeTestConverger().converger.converge(convergenceInput(harness)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'rootVolume',
    });
    expect(harness.api.runInstances).not.toHaveBeenCalled();
    expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
  });

  it.each(['acknowledged', 'lost reply', 'destroy replay'])(
    'waits when the volume precedes the instance after a %s',
    async (kind) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        runInstancesTargets: ['volume-first'],
        throwRunInstances: kind === 'lost reply',
      });
      const { converger, sleep } = makeTestConverger(() => {
        // Even a later empty listing cannot make it safe to replay.
        if (sleep.mock.calls.length === 1) harness.setAbsentCompute();
        if (sleep.mock.calls.length === 3) harness.setExactCompute();
      });
      const recovery = {
        storedResourceIds: {
          ...emptyRecoveryIds(),
          securityGroup: SECURITY_GROUP_ID,
        },
        storedMutationAttempts: allAttempts(),
      };
      const result =
        kind === 'destroy replay'
          ? await converger.reconcilePreparedCreatesForDestroy(
              destroyInput(harness, recovery),
            )
          : await converger.converge(
              convergenceInput(harness, {
                storedResourceIds: recovery.storedResourceIds,
                storedMutationAttempts: {
                  ...emptyRecoveryAttempts(),
                  securityGroup: recovery.storedMutationAttempts.securityGroup,
                },
              }),
            );
      expect(result.resources).toMatchObject({
        instanceId: INSTANCE_ID,
        rootVolumeId: VOLUME_ID,
      });
      expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
      expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
      expect(harness.callbacks.recordAbsentRootVolume).not.toHaveBeenCalled();
    },
  );

  it.each(['refused', 'wrong ownership', 'foreign attachment'])(
    'does not settle or replay a launch when a %s conflicts with volume-first inventory',
    async (kind) => {
      const harness = makeHarness();
      harness.api.runInstances.mockImplementation(async () => {
        const candidate = volume();
        if (kind === 'wrong ownership') candidate.Tags[0].Value = 'wrong-owner';
        if (kind === 'foreign attachment')
          candidate.Attachments[0].InstanceId = RESPONSE_INSTANCE_ID;
        harness.api.describeVolumes.mockResolvedValue({ Volumes: [candidate] });
        if (kind === 'refused')
          throw Object.assign(new Error('private'), {
            name: 'VcpuLimitExceeded',
            $metadata: { httpStatusCode: 400 },
          });
        throw new Error('lost response');
      });
      const { converger } = makeTestConverger(() => harness.setExactCompute());
      await expect(
        converger.converge(convergenceInput(harness)),
      ).rejects.toBeInstanceOf(AwsSingleNodeProvisioningConflictError);
      expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
      expect(harness.callbacks.recordLaunchRejection).not.toHaveBeenCalled();
      expect(harness.callbacks.recordAbsentRootVolume).not.toHaveBeenCalled();
    },
  );

  it('fences before mutation, records the compute pair atomically, and trusts only readback IDs', async () => {
    const harness = makeHarness();
    const { converger } = makeTestConverger();

    const result = await converger.converge(convergenceInput(harness));

    expect(
      harness.events.map((event) =>
        event.type === 'recordMutationAttempts'
          ? `${event.type}:${event.roles.join('+')}`
          : event.type === 'recordResource'
            ? `${event.type}:${event.role}`
            : event.type,
      ),
    ).toEqual([
      'recordMutationAttempts:securityGroup',
      'createSecurityGroup',
      'authorizeSecurityGroupIngress',
      'recordResource:securityGroup',
      'recordMutationAttempts:instance+rootVolume',
      'runInstances',
      'recordResource:instance',
      'recordResource:rootVolume',
    ]);
    expect(
      harness.callbacks.recordMutationAttempts.mock.calls[1][0].map(
        (/** @type {Record<string, any>} */ record) => record.role,
      ),
    ).toEqual(['instance', 'rootVolume']);
    expect(
      harness.events.find(
        (event) => event.type === 'authorizeSecurityGroupIngress',
      )?.request.IpPermissions[0].IpRanges,
    ).toEqual([{ CidrIp: '203.0.113.9/32' }]);
    expect(
      harness.events.find((event) => event.type === 'runInstances')?.request
        .UserData,
    ).toBe(CLOUD_INIT_BYTES.toString('base64'));
    expect(result).toEqual({
      schemaVersion: AWS_SINGLE_NODE_PROVISIONING_RESULT_SCHEMA_VERSION,
      kind: AWS_SINGLE_NODE_PROVISIONING_RESULT_KIND,
      provisioningIntentId: provisioningIntent.provisioningIntentId,
      planId: provisioningIntent.plan.planId,
      providerSpecId: provisioningIntent.plan.providerSpec.providerSpecId,
      desiredRevisionId: provisioningIntent.plan.desired.desiredRevisionId,
      deploymentInstanceId: provisioningIntent.plan.deploymentInstanceId,
      incarnationId: provisioningIntent.incarnationId,
      resources: {
        securityGroupId: SECURITY_GROUP_ID,
        instanceId: INSTANCE_ID,
        rootVolumeId: VOLUME_ID,
      },
      publicIpv4: PUBLIC_IPV4,
      status: 'provisioned',
    });
    expect(JSON.stringify(result)).not.toMatch(
      /credential|secret|access.key/iu,
    );
    expect(deeplyFrozen(result)).toBe(true);
    expect(
      harness.apiReceivers.every((receiver) => receiver === undefined),
    ).toBe(true);
    expect(
      harness.callbackReceivers.every((receiver) => receiver === undefined),
    ).toBe(true);
  });

  it('recovers lost create responses, partial ingress, and settling compute through readback', async () => {
    const harness = makeHarness({
      throwCreateSecurityGroup: true,
      throwRunInstances: true,
      runInstancesTargets: ['settling'],
    });
    const { converger, sleep } = makeTestConverger(() => {
      harness.setExactCompute();
    });

    await expect(
      converger.converge(convergenceInput(harness)),
    ).resolves.toMatchObject({
      status: 'provisioned',
      resources: {
        securityGroupId: SECURITY_GROUP_ID,
        instanceId: INSTANCE_ID,
        rootVolumeId: VOLUME_ID,
      },
    });
    expect(harness.api.createSecurityGroup).toHaveBeenCalledTimes(1);
    expect(harness.api.authorizeSecurityGroupIngress).toHaveBeenCalledTimes(1);
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalled();
  });

  it('replays identical deterministic requests after readback still proves absence', async () => {
    const harness = makeHarness({
      createSecurityGroupTargets: ['absent', 'partial'],
      runInstancesTargets: ['absent', 'exact'],
      throwCreateSecurityGroup: true,
      throwRunInstances: true,
    });
    const { converger } = makeTestConverger();

    await converger.converge(
      convergenceInput(harness, {
        storedMutationAttempts: allAttempts(),
      }),
    );

    expect(harness.api.createSecurityGroup).toHaveBeenCalledTimes(2);
    expect(harness.api.runInstances).toHaveBeenCalledTimes(2);
    const createRequests = harness.events
      .filter((event) => event.type === 'createSecurityGroup')
      .map((event) => event.request);
    const runRequests = harness.events
      .filter((event) => event.type === 'runInstances')
      .map((event) => event.request);
    expect(createRequests[1]).toEqual(createRequests[0]);
    expect(runRequests[1]).toEqual(runRequests[0]);
    expect(runRequests[1].ClientToken).toBe(runRequests[0].ClientToken);
    expect(harness.callbacks.recordMutationAttempts).not.toHaveBeenCalled();
  });

  it('recovers exact stored resources without any mutation or duplicate record', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    const { converger } = makeTestConverger();

    const result = await converger.converge(
      convergenceInput(harness, {
        storedResourceIds: allIds(),
        storedMutationAttempts: allAttempts(),
      }),
    );

    expect(result.resources).toEqual({
      securityGroupId: SECURITY_GROUP_ID,
      instanceId: INSTANCE_ID,
      rootVolumeId: VOLUME_ID,
    });
    expect(harness.api.createSecurityGroup).not.toHaveBeenCalled();
    expect(harness.api.authorizeSecurityGroupIngress).not.toHaveBeenCalled();
    expect(harness.api.runInstances).not.toHaveBeenCalled();
    expect(harness.callbacks.recordMutationAttempts).not.toHaveBeenCalled();
    expect(harness.callbacks.recordResource).not.toHaveBeenCalled();
  });

  it('refuses adoption without durable create authority and rejects a partial compute fence', async () => {
    const exactGroup = makeHarness({ securityGroup: 'exact' });
    const { converger } = makeTestConverger();
    await expect(
      converger.converge(convergenceInput(exactGroup)),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'securityGroup',
    });
    expect(exactGroup.api.createSecurityGroup).not.toHaveBeenCalled();

    const exactCompute = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    await expect(
      converger.converge(
        convergenceInput(exactCompute, {
          storedResourceIds: {
            securityGroup: SECURITY_GROUP_ID,
            instance: null,
            rootVolume: null,
          },
          storedMutationAttempts: {
            securityGroup: allAttempts().securityGroup,
            instance: null,
            rootVolume: null,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'instance',
    });
    expect(exactCompute.api.runInstances).not.toHaveBeenCalled();

    const partialPair = makeHarness();
    await expect(
      converger.converge(
        convergenceInput(partialPair, {
          storedMutationAttempts: {
            securityGroup: null,
            instance: allAttempts().instance,
            rootVolume: null,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'recovery',
    });
    expect(partialPair.api.describeSecurityGroups).not.toHaveBeenCalled();

    const computeWithoutGroup = makeHarness();
    await expect(
      converger.converge(
        convergenceInput(computeWithoutGroup, {
          storedMutationAttempts: {
            securityGroup: null,
            instance: allAttempts().instance,
            rootVolume: allAttempts().rootVolume,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'recovery',
    });
    expect(
      computeWithoutGroup.api.describeSecurityGroups,
    ).not.toHaveBeenCalled();
  });

  it.each(['scope-conflict', 'ownership-conflict', 'spec-conflict'])(
    'stops safely on security-group %s evidence',
    async (securityGroupState) => {
      const harness = makeHarness({ securityGroup: securityGroupState });
      const { converger } = makeTestConverger();
      await expect(
        converger.converge(
          convergenceInput(harness, {
            storedMutationAttempts: {
              ...emptyRecoveryAttempts(),
              securityGroup: allAttempts().securityGroup,
            },
          }),
        ),
      ).rejects.toBeInstanceOf(AwsSingleNodeProvisioningConflictError);
      expect(harness.api.createSecurityGroup).not.toHaveBeenCalled();
      expect(harness.api.authorizeSecurityGroupIngress).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['terminal instance', 'terminal', 'exact'],
    ['instance spec drift', 'spec-conflict', 'exact'],
    ['root-volume spec drift', 'exact', 'spec-conflict'],
    ['unexpected root attachment', 'exact', 'unexpected-attachment'],
  ])('stops safely on %s', async (_label, instanceState, volumeState) => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: instanceState,
      volume: volumeState,
    });
    const { converger } = makeTestConverger();
    await expect(
      converger.converge(
        convergenceInput(harness, {
          storedResourceIds: {
            securityGroup: SECURITY_GROUP_ID,
            instance: null,
            rootVolume: null,
          },
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toBeInstanceOf(AwsSingleNodeProvisioningConflictError);
    expect(harness.callbacks.recordResource).not.toHaveBeenCalledWith(
      expect.objectContaining({ role: 'instance' }),
    );
  });

  it('times out with fixed sanitized evidence while deterministic replay remains bounded', async () => {
    const harness = makeHarness({
      createSecurityGroupTargets: ['absent'],
      throwCreateSecurityGroup: true,
    });
    const { converger } = makeTestConverger();

    let thrown;
    try {
      await converger.converge(
        convergenceInput(harness, {
          storedMutationAttempts: {
            ...emptyRecoveryAttempts(),
            securityGroup: allAttempts().securityGroup,
          },
        }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AwsSingleNodeProvisioningTimeoutError);
    expect(thrown).toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TIMEOUT',
      stage: 'securityGroup',
    });
    expect(String(thrown)).not.toContain('provider credential sentinel');
    expect(harness.api.createSecurityGroup.mock.calls.length).toBeGreaterThan(
      1,
    );
    expect(harness.api.createSecurityGroup.mock.calls.length).toBeLessThan(
      AWS_SINGLE_NODE_PROVISIONING_MAX_ATTEMPTS,
    );
    expect(AWS_SINGLE_NODE_PROVISIONING_DEADLINE_MS).toBeGreaterThan(0);
  });

  it('snapshots cloud-init before the first await and enforces digest and size', async () => {
    const callerBytes = Buffer.from(CLOUD_INIT_BYTES);
    const harness = makeHarness({
      onRecordMutationAttempts() {
        callerBytes.fill(0);
      },
    });
    const { converger } = makeTestConverger();
    await converger.converge(
      convergenceInput(harness, { cloudInitBytes: callerBytes }),
    );
    expect(
      harness.events.find((event) => event.type === 'runInstances')?.request
        .UserData,
    ).toBe(CLOUD_INIT_BYTES.toString('base64'));

    const invalidHarness = makeHarness();
    await expect(
      converger.converge(
        convergenceInput(invalidHarness, {
          cloudInitBytes: Buffer.from('wrong bytes'),
        }),
      ),
    ).rejects.toThrow(/persisted digest/iu);
    await expect(
      converger.converge(
        convergenceInput(invalidHarness, {
          cloudInitBytes: Buffer.alloc(0),
        }),
      ),
    ).rejects.toThrow(RangeError);
    const oversized = Buffer.alloc(SINGLE_NODE_CLOUD_INIT_MAX_BYTES + 1);
    await expect(
      converger.converge(
        convergenceInput(invalidHarness, {
          intent: makeProvisioningIntent(oversized),
          cloudInitBytes: oversized,
        }),
      ),
    ).rejects.toThrow(RangeError);
    expect(invalidHarness.api.describeSecurityGroups).not.toHaveBeenCalled();
  });

  it('verifies exact resources without inspecting or invoking mutation powers', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    let mutationAccessorRead = false;
    const api = { ...harness.api };
    Object.defineProperty(api, 'createSecurityGroup', {
      enumerable: true,
      get() {
        mutationAccessorRead = true;
        throw new Error('must not inspect mutation');
      },
    });
    const { converger } = makeTestConverger();

    const result = await converger.verify(verificationInput(harness, { api }));

    expect(result.status).toBe('provisioned');
    expect(mutationAccessorRead).toBe(false);
    expect(harness.api.createSecurityGroup).not.toHaveBeenCalled();
    expect(harness.api.authorizeSecurityGroupIngress).not.toHaveBeenCalled();
    expect(harness.api.runInstances).not.toHaveBeenCalled();

    const absent = makeHarness();
    await expect(
      converger.verify(
        verificationInput(absent, {
          storedResourceIds: emptyRecoveryIds(),
        }),
      ),
    ).rejects.toBeInstanceOf(AwsSingleNodeProvisioningConflictError);
    expect(absent.api.createSecurityGroup).not.toHaveBeenCalled();
    expect(absent.api.authorizeSecurityGroupIngress).not.toHaveBeenCalled();
    expect(absent.api.runInstances).not.toHaveBeenCalled();
  });

  it('rejects accessor-bearing options without invoking them', async () => {
    const harness = makeHarness();
    const input = convergenceInput(harness);
    let read = false;
    Object.defineProperty(input, 'intent', {
      enumerable: true,
      get() {
        read = true;
        return provisioningIntent;
      },
    });
    const { converger } = makeTestConverger();
    await expect(converger.converge(input)).rejects.toThrow(/own data field/iu);
    expect(read).toBe(false);
    expect(harness.api.describeSecurityGroups).not.toHaveBeenCalled();
  });
});

/**
 * Use real provider convergers, the destroy coordinator and journal successor
 * validation. Only the EC2/SSH/clock and durable transport ports are fakes.
 * @param {ReturnType<typeof makeHarness>} harness
 * @param {'securityGroup'|'instance'|'absentRoot'|'observation'|'verified'} [crashAfter]
 */
function makeRecovery(harness, crashAfter) {
  const attempts = allAttempts();
  let journal = advanceSingleNodeDeploymentJournal(
    createSingleNodeDeploymentJournal({
      desired: plan.desired,
      providerIntent: { provider: 'aws', intent: provisioningIntent },
    }),
    'provisioning',
  );
  journal = prepareSingleNodeDeploymentMutations(journal, [
    attempts.securityGroup,
  ]);
  journal = completeSingleNodeDeploymentMutation(
    journal,
    createAwsProvisionedResourceRecord(
      provisioningIntent,
      'securityGroup',
      SECURITY_GROUP_ID,
    ),
  );
  if (crashAfter !== 'securityGroup')
    journal = prepareSingleNodeDeploymentMutations(journal, [
      attempts.instance,
      attempts.rootVolume,
    ]);
  const providerScope = plan.providerSpec.providerScope;
  const deleteSecurityGroup = jest.fn(async () =>
    harness.removeSecurityGroup(),
  );
  const deleteVolume = jest.fn(
    async (/** @type {{VolumeId: string}} */ request) => {
      if (request.VolumeId === VOLUME_ID) harness.setAbsentCompute();
    },
  );
  const terminateInstances = jest.fn(async () => harness.setAbsentCompute());
  const api = {
    ...harness.api,
    deleteSecurityGroup,
    deleteVolume,
    terminateInstances,
  };
  const ensureSshIdentity = jest.fn(async () => SSH_IDENTITY);
  const clock = makeTestConverger(() => {
    if (clock.sleep.mock.calls.length >= 6)
      clock.setTime(AWS_SINGLE_NODE_PROVISIONING_DEADLINE_MS);
  });
  /** @param {Readonly<Record<string,any>>} next */
  function save(next) {
    if (next.journalId === journal.journalId) return journal;
    journal = validateSingleNodeDeploymentJournalSuccessor(journal, next);
    const instanceAttempt = getSingleNodeDeploymentMutationAttempt(
      journal,
      'instance',
    );
    const rootAttempt = getSingleNodeDeploymentMutationAttempt(
      journal,
      'rootVolume',
    );
    if (
      (crashAfter === 'instance' && instanceAttempt?.state === 'succeeded') ||
      (crashAfter === 'observation' && rootAttempt?.observedCompute) ||
      (crashAfter === 'verified' && instanceAttempt?.verifiedInstanceId) ||
      (crashAfter === 'absentRoot' && rootAttempt?.state === 'absent')
    ) {
      crashAfter = undefined;
      throw new Error('lost journal reply');
    }
    return journal;
  }
  const coordinator = createAwsSingleNodeDestroyCoordinator({
    acquireOperationLock: async () => async () => {},
    createOperationAuthority: async () => ({
      schemaVersion: 1,
      kind: 'awsSingleNodeOperationAuthority',
      providerScope,
      api,
      resolveScope: async () => providerScope,
      close: async () => {},
    }),
    createJournalStore: () => ({
      prepareStorage: async () => {},
      read: async () => journal,
      commit: async (/** @type {Record<string, any>} */ request) => {
        expect(request.expectedGeneration).toBe(journal.generation);
        expect(request.expectedJournalId).toBe(journal.journalId);
        return save(request.next);
      },
    }),
    ensureSshIdentity,
    reconcilePreparedCreates:
      clock.converger.reconcilePreparedCreatesForDestroy,
    convergeDestruction: createAwsSingleNodeDestructionConverger({
      now: () => 0,
      sleep: async () => {},
    }),
  });
  return {
    api,
    ensureSshIdentity,
    sleep: clock.sleep,
    journal: () => journal,
    apply: () => {
      const applyClock = makeTestConverger(() =>
        applyClock.setTime(AWS_SINGLE_NODE_PROVISIONING_DEADLINE_MS),
      );
      return applyClock.converger.converge(
        convergenceInput(harness, {
          ...getSingleNodeDeploymentProvisioningRecoveryState(journal),
          storedComputeObservation:
            getSingleNodeDeploymentMutationAttempt(journal, 'rootVolume')
              ?.observedCompute ?? null,
          verifiedInstanceId:
            getSingleNodeDeploymentMutationAttempt(journal, 'instance')
              ?.verifiedInstanceId ?? null,
          recordComputeObservation: async (
            /** @type {unknown} */ observation,
            /** @type {unknown} */ extra,
          ) => {
            save(
              recordSingleNodeDeploymentAwsComputeObservation(
                journal,
                observation,
                extra,
              ),
            );
          },
          recordVerifiedInstance: async (/** @type {unknown} */ id) => {
            save(recordSingleNodeDeploymentAwsVerifiedInstance(journal, id));
          },
          recordUntrackedIds: async (/** @type {unknown} */ ids) => {
            save(recordSingleNodeDeploymentAwsUntrackedIds(journal, ids));
          },
          recordResource: async (/** @type {unknown} */ record) => {
            save(completeSingleNodeDeploymentMutation(journal, record));
          },
        }),
      );
    },
    rejectLaunch() {
      journal = validateSingleNodeDeploymentJournalSuccessor(
        journal,
        rejectSingleNodeDeploymentMutation(journal, attempts.instance),
      );
    },
    destroy: () => {
      clock.setTime(0);
      clock.sleep.mockClear();
      return coordinator.destroy(
        {
          appId: plan.desired.intent.appId,
          deploymentInstanceId: plan.deploymentInstanceId,
          dataRoot: '/fixture',
        },
        provisioningIntent.incarnationId,
      );
    },
  };
}

/** @param {ReturnType<typeof makeHarness>} harness */
function expireInstance(harness) {
  harness.setAbsentCompute();
  const exact = jest.fn(async () => {
    throw Object.assign(new Error('not found'), {
      name: 'InvalidInstanceID.NotFound',
      $metadata: { httpStatusCode: 400, attempts: 1 },
    });
  });
  harness.api.describeInstances.mockImplementation(async ({ InstanceIds }) => {
    if (InstanceIds) {
      expect(InstanceIds).toEqual([INSTANCE_ID]);
      return await exact();
    }
    return { Reservations: [] };
  });
  return exact;
}

describe('AWS prepared-create reconciliation for destroy', () => {
  it.each(['volume', 'attribute', 'second filter', 'terminated'])(
    'corroborates expiry after apply verified the instance but stopped at %s before first destroy',
    async (failure) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: failure === 'terminated' ? 'terminal' : 'exact',
      });
      const recovery = makeRecovery(harness);
      const lost = new Error('lost read');
      if (failure === 'volume')
        harness.api.describeVolumes.mockRejectedValueOnce(lost);
      if (failure === 'attribute')
        harness.api.describeInstanceAttribute.mockRejectedValueOnce(lost);
      if (failure === 'second filter')
        harness.api.describeInstances
          .mockResolvedValueOnce(inventory(instance()))
          .mockRejectedValueOnce(lost);
      await expect(recovery.apply()).rejects.toMatchObject({
        code:
          failure === 'terminated'
            ? 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT'
            : 'AWS_SINGLE_NODE_PROVISIONING_TIMEOUT',
      });
      expect(recovery.journal().resources).toHaveLength(1);
      expect(
        getSingleNodeDeploymentMutationAttempt(recovery.journal(), 'instance'),
      ).toMatchObject({
        state: 'prepared',
        providerResourceId: null,
        verifiedInstanceId: INSTANCE_ID,
      });
      const exact = expireInstance(harness);
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(exact.mock.calls.length).toBeGreaterThanOrEqual(6);
      expect(
        recovery.sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0),
      ).toBeGreaterThanOrEqual(180000);
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['observation', 'verified'])(
    'resumes only a committed launch verification after losing the %s reply during apply',
    async (point) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'exact',
      });
      const recovery = makeRecovery(
        harness,
        point === 'verified' ? 'verified' : 'observation',
      );
      await expect(recovery.apply()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      expect(recovery.journal().resources).toHaveLength(1);
      const exact = expireInstance(harness);
      if (point === 'verified') {
        await expect(recovery.destroy()).resolves.toMatchObject({
          status: 'destroyed',
        });
        expect(exact).toHaveBeenCalledTimes(6);
      } else {
        // This is also the complete pre-verification journal schema.
        await expect(recovery.destroy()).rejects.toBeInstanceOf(
          AwsSingleNodeProvisioningTimeoutError,
        );
        expect(exact).not.toHaveBeenCalled();
        expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
      }
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    },
  );

  it.each(['attachment', 'tags', 'account', 'token', 'immutable identity'])(
    'never infers expiry authority from a partial apply read (%s)',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact', volume: 'exact' });
      const recovery = makeRecovery(harness);
      if (kind !== 'attachment') {
        const candidate = instance();
        if (kind === 'tags') candidate.Tags = [];
        if (kind === 'token') candidate.ClientToken = 'unrelated-token';
        if (kind === 'immutable identity')
          candidate.ImageId = 'ami-11111111111111111';
        const response = inventory(candidate);
        if (kind === 'account')
          response.Reservations[0].OwnerId = '999999999999';
        harness.api.describeInstances.mockResolvedValue(response);
      }
      await expect(recovery.apply()).rejects.toMatchObject({
        code:
          kind === 'attachment'
            ? 'AWS_SINGLE_NODE_PROVISIONING_TIMEOUT'
            : 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      });
      expect(
        getSingleNodeDeploymentMutationAttempt(recovery.journal(), 'instance'),
      ).not.toHaveProperty('verifiedInstanceId');
      expect(
        getSingleNodeDeploymentMutationAttempt(recovery.journal(), 'rootVolume')
          ?.observedCompute,
      ).toEqual({
        instanceId: INSTANCE_ID,
        rootVolumeId: VOLUME_ID,
      });
      const exact = expireInstance(harness);
      await expect(recovery.destroy()).rejects.toBeInstanceOf(
        AwsSingleNodeProvisioningTimeoutError,
      );
      expect(exact).not.toHaveBeenCalled();
      expect(recovery.journal().resources).toHaveLength(1);
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    },
  );

  it('restarts expiry from zero after a late disk and a lost instance commit reply', async () => {
    const harness = makeHarness({ securityGroup: 'exact', instance: 'exact' });
    const recovery = makeRecovery(harness, 'instance');
    await expect(recovery.apply()).rejects.toBeInstanceOf(
      AwsSingleNodeProvisioningTimeoutError,
    );
    const exact = expireInstance(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        exact.mock.calls.length === 2 && Filters[0].Name === 'volume-id'
          ? [volume({ Tags: [] })]
          : [],
    }));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(exact).toHaveBeenCalledTimes(2);
    expect(recovery.journal().resources).toHaveLength(1);
    harness.api.describeVolumes.mockResolvedValue({ Volumes: [] });
    exact.mockClear();
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    expect(exact).toHaveBeenCalledTimes(4);
    expect(recovery.journal().resources).toHaveLength(2);
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    exact.mockClear();
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(exact).toHaveBeenCalledTimes(6);
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  /** @param {Record<string, any>} candidate */
  function inventory(candidate) {
    return {
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [candidate],
        },
      ],
    };
  }

  /**
   * A detached, untagged survivor is now visible only through its ID.
   * @param {ReturnType<typeof makeRecovery>} recovery
   * @param {string} [id]
   */
  async function expectSurvivorBlocked(recovery, id = VOLUME_ID) {
    const { api } = recovery;
    api.describeVolumes.mockClear().mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'volume-id' && Filters[0].Values.includes(id)
          ? [
              volume({
                VolumeId: id,
                Tags: [],
                State: 'available',
                Attachments: [],
              }),
            ]
          : [],
    }));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: expect.stringMatching(
        /^AWS_SINGLE_NODE_(PROVISIONING|DESTRUCTION)_CONFLICT$/u,
      ),
    });
    expect(api.describeVolumes).toHaveBeenCalledWith(
      expect.objectContaining({
        Filters: [{ Name: 'volume-id', Values: [id] }],
      }),
    );
    expect(recovery.journal().phase).not.toBe('destroyed');
    expect(api.runInstances).not.toHaveBeenCalled();
    expect(api.terminateInstances).not.toHaveBeenCalled();
    expect(api.deleteVolume).not.toHaveBeenCalled();
    expect(api.deleteSecurityGroup).not.toHaveBeenCalled();
  }

  it.each([
    'untagged live instance',
    'invalid reservation',
    'invalid page',
    'unowned volume',
    'malformed mapping',
    'missing device name',
    'contradictory root device',
    '/dev/xvda',
    '/dev/sda',
    '/dev/xvda1',
  ])(
    'retains IDs before rejecting %s and checks the disk after the mapping disappears',
    async (kind) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'stripped',
      });
      const recovery = makeRecovery(harness);
      const candidate = instance({ Tags: [] });
      const response = inventory(candidate);
      if (kind.startsWith('/dev/')) {
        candidate.State.Name = 'terminated';
        delete candidate.RootDeviceName;
        candidate.BlockDeviceMappings[0].DeviceName = kind;
      }
      if (kind === 'invalid reservation') response.Reservations[0].OwnerId = '';
      if (kind === 'malformed mapping') {
        candidate.Tags = identities.instance.tags;
        candidate.BlockDeviceMappings.unshift(null);
      }
      if (kind === 'missing device name') {
        candidate.Tags = identities.instance.tags;
        delete candidate.BlockDeviceMappings[0].DeviceName;
      }
      if (kind === 'contradictory root device') {
        candidate.RootDeviceName = '/dev/sdf';
        candidate.BlockDeviceMappings[0].DeviceName = '/dev/sdf';
        candidate.BlockDeviceMappings[0].Ebs.DeleteOnTermination = false;
      }
      if (kind === 'unowned volume') {
        harness.api.describeInstances
          .mockResolvedValueOnce({ Reservations: [] })
          .mockResolvedValueOnce({ Reservations: [] });
        harness.api.describeVolumes.mockResolvedValueOnce({
          Volumes: [volume({ Tags: [] })],
        });
      } else {
        const page =
          kind === 'invalid page' ? { ...response, NextToken: '' } : response;
        harness.api.describeInstances.mockResolvedValueOnce(page);
      }
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      });
      expect(recovery.journal().resources).toHaveLength(1);
      await expectSurvivorBlocked(recovery);
      expect(recovery.journal().mutationAttempts).toContainEqual(
        expect.objectContaining({
          role: 'rootVolume',
          state: 'prepared',
          providerResourceId: null,
          observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
        }),
      );
    },
  );

  it.each(
    ['deployment', 'exact ID', 'attachment', 'volume tags'].flatMap((source) =>
      ['instance', 'absentRoot'].map((crash) => [source, crash]),
    ),
  )(
    'retains a disk found by %s during expiry after the %s commit',
    async (source, crash) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'stripped',
      });
      const recovery = makeRecovery(
        harness,
        crash === 'instance' ? 'instance' : 'absentRoot',
      );
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      const exact = expireInstance(harness);
      harness.api.describeInstances.mockImplementation(
        async ({ Filters, InstanceIds }) => {
          if (InstanceIds)
            return source === 'exact ID'
              ? inventory(instance({ Tags: [] }))
              : await exact();
          return source === 'deployment' && Filters[0].Name.startsWith('tag:')
            ? inventory(instance({ Tags: [] }))
            : { Reservations: [] };
        },
      );
      harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
        Volumes:
          (source === 'attachment' &&
            Filters[0].Name === 'attachment.instance-id') ||
          (source === 'volume tags' && Filters[0].Name.startsWith('tag:'))
            ? [volume({ Tags: [] })]
            : [],
      }));
      await expect(recovery.destroy()).rejects.toMatchObject({
        code:
          crash === 'instance'
            ? 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT'
            : 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expireInstance(harness);
      await expectSurvivorBlocked(recovery);
      expect(recovery.journal().mutationAttempts).toContainEqual(
        expect.objectContaining({
          role: 'rootVolume',
          state: crash === 'instance' ? 'prepared' : 'absent',
          providerResourceId: null,
          observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
        }),
      );
      expect(recovery.journal().deletionRecords).toHaveLength(0);
    },
  );

  it.each(['instance', 'absentRoot'])(
    'keeps a root identified across token and ID projections after the %s commit',
    async (crash) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'stripped',
      });
      const recovery = makeRecovery(
        harness,
        crash === 'instance' ? 'instance' : 'absentRoot',
      );
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      const disk = 'vol-11111111111111111';
      const token = instance({ State: { Name: 'terminated' } });
      token.BlockDeviceMappings.push({
        DeviceName: 'xvdh',
        Ebs: {
          VolumeId: disk,
          DeleteOnTermination: false,
          Status: 'detaching',
        },
      });
      const byId = instance({
        State: { Name: 'terminated' },
        RootDeviceName: '/dev/sdh1',
        BlockDeviceMappings: [],
      });
      harness.api.describeInstances
        .mockResolvedValueOnce(inventory(token))
        .mockResolvedValueOnce(inventory(byId));
      await expect(recovery.destroy()).rejects.toMatchObject({
        code:
          crash === 'instance'
            ? 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT'
            : 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expect(recovery.journal().awsUntrackedIds).toContain(disk);
      await expectSurvivorBlocked(recovery, disk);
    },
  );

  it('refuses to settle a stripped mapping with a contradictory reported root', async () => {
    const harness = makeHarness({ securityGroup: 'exact' });
    const recovery = makeRecovery(harness);
    harness.api.describeInstances.mockResolvedValue(
      inventory(
        instance({
          State: { Name: 'terminated' },
          RootDeviceName: '/dev/sdf',
          BlockDeviceMappings: [],
        }),
      ),
    );
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(recovery.journal().resources).toHaveLength(1);
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it.each(['provisioning', 'destruction', 'group fence'])(
    'finds an untagged detaching disk by attachment during %s and by ID after detachment',
    async (when) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const recovery = makeRecovery(harness);
      harness.api.describeInstances.mockResolvedValue(
        inventory(
          instance({
            Tags: [],
            State: { Name: 'terminated' },
            BlockDeviceMappings: [],
          }),
        ),
      );
      const disk = volume({
        Tags: [],
        Attachments: [{ ...volume().Attachments[0], State: 'detaching' }],
      });
      harness.api.describeVolumes.mockImplementation(async ({ Filters }) => {
        const journal = recovery.journal();
        const visible =
          when === 'provisioning' ||
          (when === 'destruction'
            ? getSingleNodeDeploymentMutationAttempt(journal, 'rootVolume')
                ?.state === 'absent'
            : journal.destroyAttempts.length > 0);
        return {
          Volumes:
            visible &&
            Filters[0].Name === 'attachment.instance-id' &&
            Filters[0].Values[0] === INSTANCE_ID
              ? [disk]
              : [],
        };
      });
      await expect(recovery.destroy()).rejects.toMatchObject({
        code:
          when === 'provisioning'
            ? 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT'
            : 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      await expectSurvivorBlocked(recovery);
      expect(recovery.journal().mutationAttempts).toContainEqual(
        expect.objectContaining({
          role: 'rootVolume',
          state: when === 'provisioning' ? 'prepared' : 'absent',
          providerResourceId: null,
          observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
        }),
      );
    },
  );

  const dataDiskId = 'vol-0aaaaaaaaaaaaaaa0';
  function dataDisk() {
    return volume({
      VolumeId: dataDiskId,
      Tags: [],
      Attachments: [
        {
          ...volume().Attachments[0],
          VolumeId: dataDiskId,
          Device: '/dev/sdf',
          State: 'detaching',
          DeleteOnTermination: false,
        },
      ],
    });
  }

  it.each([
    'auto-deleted root',
    'stripped mapping',
    'expired instance',
    'group-only retry',
    'untagged volume',
    '/dev/sdb',
    '/dev/sdz',
    '/dev/xvdbz',
    'xvdh',
  ])('holds an unrelated data disk only while attached (%s)', async (kind) => {
    const live = kind === 'auto-deleted root';
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: live ? 'exact' : 'stripped',
      volume: live ? 'exact' : 'absent',
    });
    const recovery = makeRecovery(
      harness,
      kind === 'expired instance' ? 'instance' : undefined,
    );
    if (kind === 'expired instance') {
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      expireInstance(harness);
    }
    if (kind === 'group-only retry') {
      recovery.rejectLaunch();
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      harness.setAbsentCompute();
    }
    const retained = dataDisk();
    if (kind === 'untagged volume') delete retained.Tags;
    if (kind.startsWith('/dev/') || kind === 'xvdh')
      retained.Attachments[0].Device = kind;
    let attached = true;
    const read = harness.api.describeVolumes.getMockImplementation();
    if (!read) throw new Error('missing volume fake');
    harness.api.describeVolumes.mockImplementation(async (request) => {
      if (live && !recovery.api.terminateInstances.mock.calls.length)
        return read(request);
      const [filter] = request.Filters;
      if (
        filter.Name === 'attachment.instance-id' &&
        filter.Values.includes(INSTANCE_ID) &&
        attached
      )
        return { Volumes: [retained] };
      if (filter.Name === 'volume-id' && filter.Values.includes(dataDiskId))
        return {
          Volumes: [{ ...retained, State: 'available', Attachments: [] }],
        };
      return { Volumes: [] };
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: expect.stringMatching(
        /^AWS_SINGLE_NODE_(PROVISIONING|DESTRUCTION)_CONFLICT$/u,
      ),
    });
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    attached = false;
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(JSON.stringify(recovery.journal())).not.toContain(dataDiskId);
    expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(live ? 1 : 0);
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it('retains only the ambiguous root from a mixed attachment page', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    const recovery = makeRecovery(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'attachment.instance-id'
          ? [dataDisk(), volume({ Tags: [] })]
          : [],
    }));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(JSON.stringify(recovery.journal())).not.toContain(dataDiskId);
    await expectSurvivorBlocked(recovery);
  });

  it.each(['before launch', 'prepared launch'])(
    'does not inventory a rescue host through a tagged disk (%s)',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const prepared = kind === 'prepared launch';
      const recovery = makeRecovery(
        harness,
        prepared ? undefined : 'securityGroup',
      );
      const rescued = volume({
        Attachments: [
          {
            ...volume().Attachments[0],
            InstanceId: RESPONSE_INSTANCE_ID,
            Device: '/dev/sdf',
            DeleteOnTermination: false,
          },
        ],
      });
      const foreignRoot = volume({
        VolumeId: dataDiskId,
        Tags: [],
        Attachments: [
          {
            ...volume().Attachments[0],
            InstanceId: RESPONSE_INSTANCE_ID,
            VolumeId: dataDiskId,
          },
        ],
      });
      let present = true;
      harness.api.describeVolumes.mockImplementation(
        async ({ Filters: [filter] }) => {
          if (
            filter.Name === 'attachment.instance-id' &&
            filter.Values.includes(RESPONSE_INSTANCE_ID)
          )
            return {
              Volumes: present ? [rescued, foreignRoot] : [foreignRoot],
            };
          if (filter.Name === 'volume-id' && filter.Values.includes(dataDiskId))
            return { Volumes: [foreignRoot] };
          return { Volumes: present ? [rescued] : [] };
        },
      );
      await expect(recovery.apply()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      });
      if (prepared) {
        expect(
          getSingleNodeDeploymentMutationAttempt(
            recovery.journal(),
            'rootVolume',
          )?.observedCompute,
        ).toEqual({
          instanceId: null,
          rootVolumeId: VOLUME_ID,
        });
        expect(recovery.journal().awsUntrackedIds).toBeUndefined();
      } else expect(recovery.journal().awsUntrackedIds).toEqual([VOLUME_ID]);
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: prepared
          ? 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT'
          : 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
      present = false;
      if (prepared)
        harness.api.describeInstances.mockResolvedValue(
          inventory(instance({ State: { Name: 'terminated' } })),
        );
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(
        JSON.stringify(harness.api.describeVolumes.mock.calls),
      ).not.toContain(RESPONSE_INSTANCE_ID);
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['tag lookup', 'untracked ID lookup'])(
    'does not require a rescue host to disappear after an untracked disk is removed (%s)',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const recovery = makeRecovery(harness);
      recovery.rejectLaunch();
      if (kind === 'untracked ID lookup') {
        harness.api.describeVolumes.mockResolvedValueOnce({
          Volumes: [volume({ State: 'available', Attachments: [] })],
        });
        await expect(recovery.destroy()).rejects.toMatchObject({
          code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
        });
      }
      const rescued = volume({
        Tags: kind === 'tag lookup' ? volume().Tags : [],
        Attachments: [
          { ...volume().Attachments[0], InstanceId: RESPONSE_INSTANCE_ID },
        ],
      });
      harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
        Volumes: (
          kind === 'tag lookup'
            ? Filters[0].Name.startsWith('tag:')
            : Filters[0].Name === 'volume-id'
        )
          ? [rescued]
          : [],
      }));
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
      harness.api.describeVolumes.mockResolvedValue({ Volumes: [] });
      harness.api.describeInstances.mockImplementation(async ({ Filters }) =>
        Filters[0].Name === 'instance-id' &&
        Filters[0].Values.includes(RESPONSE_INSTANCE_ID)
          ? inventory(instance({ InstanceId: RESPONSE_INSTANCE_ID, Tags: [] }))
          : { Reservations: [] },
      );
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(recovery.journal().awsUntrackedIds).toEqual([VOLUME_ID]);
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'prepared',
    'absent root',
    'malformed tag hit',
    'ID after invalid tags',
    'interrupted ID page',
  ])(
    'remembers a second root from independent disk indexes after a tag hit (%s)',
    async (kind) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'stripped',
      });
      const settled = kind === 'absent root' || kind === 'interrupted ID page';
      const recovery = makeRecovery(
        harness,
        settled ? 'absentRoot' : undefined,
      );
      if (settled)
        await expect(recovery.destroy()).rejects.toMatchObject({
          code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
        });
      const tagged = volume({ State: 'deleting', Attachments: [] });
      if (kind === 'malformed tag hit' || kind === 'ID after invalid tags')
        tagged.Tags = [];
      const second = volume({
        VolumeId: dataDiskId,
        Tags: [],
        Attachments: [
          {
            ...volume().Attachments[0],
            VolumeId: dataDiskId,
            State: 'detaching',
          },
        ],
      });
      let first = true;
      harness.api.describeVolumes.mockImplementation(
        async ({ Filters, NextToken }) => {
          if (NextToken) throw new Error('lost page');
          if (
            kind === 'interrupted ID page' ||
            kind === 'ID after invalid tags'
          ) {
            if (first && Filters[0].Name.startsWith('tag:'))
              return { Volumes: [tagged] };
            if (first && Filters[0].Name === 'volume-id') {
              first = false;
              return kind === 'interrupted ID page'
                ? { Volumes: [second], NextToken: 'another-page' }
                : { Volumes: [second] };
            }
            return {
              Volumes: Filters[0].Values.includes(dataDiskId) ? [second] : [],
            };
          }
          return {
            Volumes:
              Filters[0].Name === 'attachment.instance-id'
                ? [second]
                : [tagged],
          };
        },
      );
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: expect.stringMatching(
          /^AWS_SINGLE_NODE_(PROVISIONING|DESTRUCTION)_CONFLICT$/u,
        ),
      });
      expect(recovery.journal().awsUntrackedIds).toEqual([dataDiskId]);
      expect(
        getSingleNodeDeploymentMutationAttempt(recovery.journal(), 'rootVolume')
          ?.observedCompute?.rootVolumeId,
      ).toEqual(VOLUME_ID);
      await expectSurvivorBlocked(recovery, dataDiskId);
    },
  );

  it.each(['tagged volume', 'token mapping'])(
    'rechecks a %s by ID on a group-only retry',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const recovery = makeRecovery(harness);
      recovery.rejectLaunch();
      if (kind === 'token mapping')
        harness.api.describeInstances.mockResolvedValueOnce(
          inventory(instance({ Tags: [] })),
        );
      else
        harness.api.describeVolumes.mockResolvedValueOnce({
          Volumes: [volume({ Attachments: [] })],
        });
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      await expectSurvivorBlocked(recovery);
      expect(recovery.journal().mutationAttempts).toHaveLength(1);
    },
  );

  it('checks a competing disk before settling a prepared launch after a lost page commit', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    const recovery = makeRecovery(harness, 'observation');
    const other = 'vol-11111111111111111';
    const record = instance();
    record.BlockDeviceMappings.push({
      DeviceName: '/dev/sda1',
      Ebs: { VolumeId: other },
    });
    harness.api.describeInstances.mockResolvedValueOnce(inventory(record));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    expect(recovery.journal().awsUntrackedIds).toEqual([other]);
    expect(
      getSingleNodeDeploymentMutationAttempt(recovery.journal(), 'rootVolume')
        ?.observedCompute,
    ).toEqual({
      instanceId: INSTANCE_ID,
      rootVolumeId: VOLUME_ID,
    });
    await expectSurvivorBlocked(recovery, other);
    expect(recovery.journal().resources).toHaveLength(1);
    expect(recovery.journal().deletionRecords).toHaveLength(0);
    harness.api.describeVolumes.mockResolvedValue({ Volumes: [] });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  it('never treats a saturated conflict inventory as exhaustive on retry', async () => {
    const harness = makeHarness({ securityGroup: 'exact' });
    const recovery = makeRecovery(harness);
    recovery.rejectLaunch();
    harness.api.describeVolumes.mockResolvedValueOnce({
      Volumes: Array.from({ length: 130 }, (_, i) =>
        volume({
          VolumeId: `vol-${i.toString(16).padStart(17, '0')}`,
          Attachments: [],
        }),
      ),
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.journal().awsUntrackedIds).toHaveLength(128);
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  it('keeps both IDs on a contradictory page without overwriting an earlier mapping', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    const recovery = makeRecovery(harness, 'absentRoot');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    const other = 'vol-11111111111111111';
    harness.api.describeVolumes.mockResolvedValueOnce({
      Volumes: [
        volume({ Tags: [] }),
        volume({ VolumeId: other, Attachments: [] }),
      ],
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.journal().awsUntrackedIds).toEqual([other]);
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({
        role: 'rootVolume',
        state: 'absent',
        providerResourceId: null,
        observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
      }),
    );
    await expectSurvivorBlocked(recovery, other);
    await expectSurvivorBlocked(recovery);
    harness.api.describeVolumes.mockResolvedValue({ Volumes: [] });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  it('retains an instance and then a disk on successive group-only retries', async () => {
    const harness = makeHarness({ securityGroup: 'exact' });
    const recovery = makeRecovery(harness);
    recovery.rejectLaunch();
    harness.api.describeInstances.mockResolvedValueOnce(
      inventory(instance({ BlockDeviceMappings: [] })),
    );
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.journal().awsUntrackedIds).toEqual([INSTANCE_ID]);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'attachment.instance-id'
          ? [volume({ Tags: [] })]
          : [],
    }));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.journal().awsUntrackedIds).toEqual([
      INSTANCE_ID,
      VOLUME_ID,
    ]);
    await expectSurvivorBlocked(recovery);
  });

  it.each(['instance', 'volume'])(
    'keeps a partial %s read fenced after a lost observation commit reply',
    async (kind) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: kind === 'instance' ? 'exact' : 'absent',
        volume: 'exact',
      });
      const recovery = makeRecovery(harness, 'observation');
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      expect(recovery.journal().resources).toHaveLength(1);
      expect(recovery.journal().mutationAttempts).toContainEqual(
        expect.objectContaining({
          role: 'rootVolume',
          state: 'prepared',
          providerResourceId: null,
          observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
        }),
      );
      const exact = expireInstance(harness);
      await expect(recovery.destroy()).rejects.toBeInstanceOf(
        AwsSingleNodeProvisioningTimeoutError,
      );
      expect(exact).not.toHaveBeenCalled();
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    },
  );

  it('keeps a late root mapping across destroy retries after recording absence', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    const recovery = makeRecovery(harness, 'absentRoot');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    const late = {
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [instance({ State: { Name: 'terminated' } })],
        },
      ],
    };
    harness.api.describeInstances
      .mockResolvedValueOnce(late)
      .mockResolvedValueOnce(late);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'volume-id' && Filters[0].Values[0] === VOLUME_ID
          ? [volume({ Tags: [], State: 'available', Attachments: [] })]
          : [],
    }));
    for (let n = 0; n < 2; n++) {
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expect(recovery.journal().deletionRecords).toHaveLength(0);
    }
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({
        role: 'rootVolume',
        state: 'absent',
        providerResourceId: null,
        observedCompute: { instanceId: INSTANCE_ID, rootVolumeId: VOLUME_ID },
      }),
    );
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('checks the original disk by ID after a lost absence reply and expired tombstone', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const recovery = makeRecovery(harness, 'absentRoot');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    expireInstance(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'volume-id' && Filters[0].Values[0] === VOLUME_ID
          ? [volume({ Tags: [], State: 'available', Attachments: [] })]
          : [],
    }));
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.journal().deletionRecords).toHaveLength(0);
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('retains a failed read’s root mapping across a stripped tombstone and a destroy retry', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    const recovery = makeRecovery(harness);
    const visible = {
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [instance()],
        },
      ],
    };
    harness.api.describeInstances
      .mockResolvedValueOnce(visible)
      .mockResolvedValueOnce(visible);
    harness.api.describeInstanceAttribute.mockRejectedValueOnce(
      new Error('lost attribute'),
    );
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'volume-id' && Filters[0].Values[0] === VOLUME_ID
          ? [volume({ Tags: [], State: 'available', Attachments: [] })]
          : [],
    }));
    for (let retry = 0; retry < 2; retry++) {
      harness.api.describeVolumes.mockClear();
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      });
      expect(harness.api.describeVolumes).toHaveBeenCalledWith(
        expect.objectContaining({
          Filters: [{ Name: 'volume-id', Values: [VOLUME_ID] }],
        }),
      );
      expect(recovery.journal().mutationAttempts).toContainEqual(
        expect.objectContaining({ role: 'rootVolume', state: 'prepared' }),
      );
      expect(recovery.journal().deletionRecords).toHaveLength(0);
    }
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it.each(['tagged disk', 'token', 'deployment tags', 'late disk'])(
    'blocks group-only destruction after a rejected launch when inventory shows a %s',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const recovery = makeRecovery(harness);
      recovery.rejectLaunch();
      harness.api.describeVolumes.mockImplementation(async () => ({
        Volumes:
          kind === 'tagged disk' ||
          (kind === 'late disk' &&
            recovery.journal().destroyAttempts.length > 0)
            ? [volume()]
            : [],
      }));
      harness.api.describeInstances.mockImplementation(async ({ Filters }) => ({
        Reservations:
          (kind === 'token' && Filters[0].Name === 'client-token') ||
          (kind === 'deployment tags' && Filters[0].Name.startsWith('tag:'))
            ? [
                {
                  ReservationId: 'r-0123456789abcdef0',
                  OwnerId: ACCOUNT_ID,
                  Instances: [instance()],
                },
              ]
            : [],
      }));
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      });
      expect(recovery.journal().phase).not.toBe('destroyed');
      expect(recovery.journal().deletionRecords).toHaveLength(0);
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    },
  );

  it('cleans up the group after a confirmed refusal without launch or SSH', async () => {
    const recovery = makeRecovery(makeHarness({ securityGroup: 'exact' }));
    recovery.rejectLaunch();
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.ensureSshIdentity).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it.each(['terminal', 'stripped'])(
    'settles an owned %s tombstone and absent root without inventing a volume ID',
    async (state) => {
      const recovery = makeRecovery(
        makeHarness({ securityGroup: 'exact', instance: state }),
      );
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(recovery.journal()).toMatchObject({
        phase: 'destroyed',
        mutationAttempts: expect.arrayContaining([
          expect.objectContaining({
            role: 'rootVolume',
            state: 'absent',
            providerResourceId: null,
          }),
        ]),
        deletionRecords: [
          expect.objectContaining({ role: 'instance' }),
          expect.objectContaining({ role: 'securityGroup' }),
        ],
      });
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify(recovery.api.describeInstances.mock.calls),
      ).not.toContain('subnet-id');
    },
  );

  it.each(['missing', 'empty', 'partial'])(
    'recovers a token-only terminated tombstone with %s tags before it ages out',
    async (kind) => {
      const harness = makeHarness({ securityGroup: 'exact' });
      const recovery = makeRecovery(harness);
      const tombstone = instance({
        State: { Name: 'terminated' },
        BlockDeviceMappings: [],
        Tags:
          kind === 'missing'
            ? undefined
            : identities.instance.tags.slice(0, kind === 'empty' ? 0 : 2),
      });
      harness.api.describeInstances.mockImplementation(async ({ Filters }) => ({
        Reservations:
          Filters[0].Name === 'client-token'
            ? [
                {
                  ReservationId: 'r-0123456789abcdef0',
                  OwnerId: ACCOUNT_ID,
                  Instances: [tombstone],
                },
              ]
            : [],
      }));
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(recovery.journal().deletionRecords).toContainEqual(
        expect.objectContaining({
          role: 'instance',
          providerResourceId: INSTANCE_ID,
        }),
      );
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
      expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    },
  );

  it('resumes a lost absent-root commit after the instance tombstone ages out', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const recovery = makeRecovery(harness, 'absentRoot');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expireInstance(harness);
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it('recovers an old instance-only commit after sustained explicit not-found and independent inventories', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const recovery = makeRecovery(harness, 'instance');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    const exact = expireInstance(harness);
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(exact).toHaveBeenCalledTimes(6);
    expect(
      recovery.sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0),
    ).toBeGreaterThanOrEqual(180000);
    for (const name of [
      'client-token',
      'instance-id',
      'tag:wharfie:deployment-instance-id',
    ]) {
      expect(
        harness.api.describeInstances.mock.calls.filter(([request]) =>
          request.Filters?.some(
            (/** @type {{Name:string}} */ filter) => filter.Name === name,
          ),
        ).length,
      ).toBeGreaterThanOrEqual(6);
    }
    for (const name of [
      'attachment.instance-id',
      'tag:wharfie:deployment-instance-id',
    ]) {
      expect(
        harness.api.describeVolumes.mock.calls.filter(([request]) =>
          request.Filters.some(
            (/** @type {{Name:string}} */ filter) => filter.Name === name,
          ),
        ).length,
      ).toBeGreaterThanOrEqual(6);
    }
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({
        role: 'rootVolume',
        state: 'absent',
        providerResourceId: null,
      }),
    );
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it.each(['during confirmation', 'in destruction'])(
    'blocks expired-instance cleanup if an untagged disk is attached %s',
    async (when) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'terminal',
      });
      const recovery = makeRecovery(harness, 'instance');
      await expect(recovery.destroy()).rejects.toMatchObject({
        code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
      });
      const exact = expireInstance(harness);
      harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
        Volumes:
          Filters[0].Name === 'attachment.instance-id' &&
          exact.mock.calls.length >= (when === 'in destruction' ? 4 : 2)
            ? [volume({ Tags: [] })]
            : [],
      }));
      await expect(recovery.destroy()).rejects.toMatchObject({
        code:
          when === 'in destruction'
            ? 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT'
            : 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      });
      expect(recovery.journal().deletionRecords).toHaveLength(0);
      expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
      expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
      expect(recovery.api.runInstances).not.toHaveBeenCalled();
    },
  );

  it('does not settle a previously pending launch from a single exact not-found', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'settling',
    });
    const recovery = makeRecovery(harness, 'instance');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    const original = harness.api.describeInstances.getMockImplementation();
    const exact = expireInstance(harness);
    exact.mockImplementationOnce(async () => {
      if (original) harness.api.describeInstances.mockImplementation(original);
      harness.setExactCompute();
      throw Object.assign(new Error('not found'), {
        name: 'InvalidInstanceID.NotFound',
        $metadata: { httpStatusCode: 400 },
      });
    });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({
        role: 'rootVolume',
        state: 'succeeded',
        providerResourceId: VOLUME_ID,
      }),
    );
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
  });

  it('requires sustained not-found evidence even when the clock has not advanced', async () => {
    const harness = makeHarness({ securityGroup: 'exact' });
    const exact = expireInstance(harness);
    const { converger, sleep } = makeTestConverger();
    sleep.mockImplementation(async () => {
      if (exact.mock.calls.length >= 5)
        throw new Error('stop the frozen clock');
    });
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(harness, {
          storedResourceIds: { ...allIds(), rootVolume: null },
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT' });
    expect(exact).toHaveBeenCalledTimes(5);
    expect(harness.callbacks.recordAbsentRootVolume).not.toHaveBeenCalled();
    expect(harness.api.runInstances).not.toHaveBeenCalled();
  });

  it('keeps the root recoverable if a pending instance disappears for one poll after an interrupted ID commit', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'settling',
    });
    const recovery = makeRecovery(harness, 'instance');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    harness.setExactCompute();
    harness.api.describeInstances
      .mockResolvedValueOnce({ Reservations: [] })
      .mockResolvedValueOnce({ Reservations: [] });
    harness.api.describeVolumes.mockResolvedValueOnce({ Volumes: [] });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({
        role: 'rootVolume',
        state: 'succeeded',
        providerResourceId: VOLUME_ID,
      }),
    );
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it('keeps a missing instance fenced without durable termination evidence', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'settling',
    });
    const recovery = makeRecovery(harness, 'instance');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    harness.setAbsentCompute();
    await expect(recovery.destroy()).rejects.toBeInstanceOf(
      AwsSingleNodeProvisioningTimeoutError,
    );
    expect(recovery.journal().mutationAttempts).toContainEqual(
      expect.objectContaining({ role: 'rootVolume', state: 'prepared' }),
    );
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('waits for a deleting disk to disappear by tag and ID after EC2 strips the mapping', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'stripped',
    });
    harness.api.describeVolumes.mockResolvedValueOnce({
      Volumes: [volume({ State: 'deleting', Attachments: [] })],
    });
    const recovery = makeRecovery(harness);
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(harness.api.describeVolumes).toHaveBeenCalledWith(
      expect.objectContaining({
        Filters: [{ Name: 'volume-id', Values: [VOLUME_ID] }],
      }),
    );
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
  });

  it('does not declare a replacement root absent over a renamed original disk', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const original = volume({
      VolumeId: 'vol-0aaaaaaaaaaaaaaa0',
      State: 'available',
      Attachments: [],
    });
    original.Tags.find(
      (/** @type {{Key:string}} */ tag) => tag.Key === 'Name',
    ).Value = 'renamed';
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes: Filters.every(
        (/** @type {{Name:string,Values:string[]}} */ filter) =>
          original.Tags.some(
            (/** @type {{Key:string,Value:string}} */ tag) =>
              `tag:${tag.Key}` === filter.Name &&
              filter.Values.includes(tag.Value),
          ),
      )
        ? [original]
        : [],
    }));
    const recovery = makeRecovery(harness);
    await expect(recovery.destroy()).rejects.toMatchObject({
      stage: 'rootVolume',
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('recovers a retained root that appears after an initially empty tombstone read', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const recovery = makeRecovery(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
      Volumes:
        Filters[0].Name === 'attachment.instance-id' ||
        harness.api.describeVolumes.mock.calls.length <= 2 ||
        recovery.api.deleteVolume.mock.calls.length
          ? []
          : [volume({ State: 'available', Attachments: [] })],
    }));
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.deleteVolume.mock.calls).toEqual([
      [{ VolumeId: VOLUME_ID }],
    ]);
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
  });

  it('checks both disk inventories immediately before termination even when the root was just recorded', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    const recovery = makeRecovery(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => {
      if (!recovery.journal().destroyAttempts.length)
        return { Volumes: [volume()] };
      return {
        Volumes: Filters[0].Name === 'volume-id' ? [volume({ Tags: [] })] : [],
      };
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'rootVolume',
    });
    expect(recovery.journal().deletionRecords).toHaveLength(0);
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it.each([
    ['client-token', 'running', 'shutting-down'],
    ['instance-id', 'running', 'shutting-down'],
    ['instance-id', 'pending', 'shutting-down'],
    ['client-token', 'stopped', 'shutting-down'],
    ['instance-id', 'stopped', 'terminated'],
  ])(
    'waits for coherent shutdown when only the %s read has transitioned from %s to %s',
    async (first, active, terminal) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: 'exact',
        volume: 'exact',
      });
      const recovery = makeRecovery(harness);
      let reads = 0;
      harness.api.describeInstances.mockImplementation(async ({ Filters }) => {
        const shutdown =
          recovery.api.terminateInstances.mock.calls.length &&
          (++reads > 2 || Filters[0].Name === first);
        return {
          Reservations: [
            {
              ReservationId: 'r-0123456789abcdef0',
              OwnerId: ACCOUNT_ID,
              Instances: [
                instance({
                  State: { Name: shutdown ? terminal : active },
                }),
              ],
            },
          ],
        };
      });
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(reads).toBeGreaterThanOrEqual(4);
      expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(1);
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['instance', 'rootVolume'])(
    'recovers a one-pair %s inventory gap after a durable delete fence',
    async (role) => {
      const harness = makeHarness({
        securityGroup: 'exact',
        instance: role === 'instance' ? 'exact' : 'terminal',
        volume: 'exact',
      });
      const recovery = makeRecovery(harness);
      let gap = 0;
      const inGap = () =>
        recovery
          .journal()
          .destroyAttempts.some(
            (/** @type {{role:string}} */ attempt) => attempt.role === role,
          ) && gap++ < 2;
      if (role === 'instance') {
        const read = harness.api.describeInstances.getMockImplementation();
        if (!read) throw new Error('missing instance fake');
        harness.api.describeInstances.mockImplementation(async (request) =>
          inGap() ? { Reservations: [] } : read(request),
        );
      } else {
        harness.api.describeVolumes.mockImplementation(async ({ Filters }) => ({
          Volumes:
            Filters[0].Name === 'attachment.instance-id' ||
            inGap() ||
            recovery.api.deleteVolume.mock.calls.length
              ? []
              : [volume({ State: 'available', Attachments: [] })],
        }));
      }
      await expect(recovery.destroy()).resolves.toMatchObject({
        status: 'destroyed',
      });
      expect(gap).toBeGreaterThan(2);
      expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(
        role === 'instance' ? 1 : 0,
      );
      expect(recovery.api.deleteVolume).toHaveBeenCalledTimes(
        role === 'rootVolume' ? 1 : 0,
      );
      expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
    },
  );

  it('blocks termination if it would auto-delete an unrelated disk', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    const recovery = makeRecovery(harness);
    harness.api.describeInstances.mockResolvedValue({
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [
            instance({
              BlockDeviceMappings: [
                ...instance().BlockDeviceMappings,
                {
                  DeviceName: '/dev/sdf',
                  Ebs: {
                    VolumeId: 'vol-0aaaaaaaaaaaaaaa0',
                    DeleteOnTermination: true,
                    Status: 'attached',
                  },
                },
              ],
            }),
          ],
        },
      ],
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      stage: 'instance',
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  it('never deletes a seemingly available root when the ID read shows a foreign attachment', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
      volume: 'exact',
    });
    const recovery = makeRecovery(harness);
    harness.api.describeVolumes.mockImplementation(async ({ Filters }) => {
      if (harness.api.describeVolumes.mock.calls.length <= 2)
        return { Volumes: [volume()] };
      const foreign = volume();
      foreign.Attachments[0].InstanceId = RESPONSE_INSTANCE_ID;
      return {
        Volumes: [
          Filters[0].Name === 'volume-id'
            ? foreign
            : volume({ State: 'available', Attachments: [] }),
        ],
      };
    });
    await expect(recovery.destroy()).rejects.toMatchObject({
      role: 'rootVolume',
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
    });
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('destroys only the mapped root when a bare xvdh data disk precedes it', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'exact',
    });
    const recovery = makeRecovery(harness);
    const extraId = 'vol-0aaaaaaaaaaaaaaa0';
    harness.api.describeInstances.mockImplementation(async () => ({
      Reservations: [
        {
          ReservationId: 'r-0123456789abcdef0',
          OwnerId: ACCOUNT_ID,
          Instances: [
            instance({
              State: {
                Name: recovery.api.terminateInstances.mock.calls.length
                  ? 'shutting-down'
                  : 'running',
              },
              BlockDeviceMappings: [
                {
                  DeviceName: 'xvdh',
                  Ebs: {
                    VolumeId: extraId,
                    DeleteOnTermination: false,
                    Status: 'attached',
                  },
                },
                ...instance().BlockDeviceMappings,
              ],
            }),
          ],
        },
      ],
    }));
    recovery.api.terminateInstances.mockImplementation(async () => {
      harness.api.describeVolumes.mockImplementation(async () => ({
        Volumes: recovery.api.deleteVolume.mock.calls.length
          ? []
          : [volume({ State: 'available', Attachments: [] })],
      }));
    });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.terminateInstances).toHaveBeenCalledTimes(1);
    expect(recovery.api.deleteVolume.mock.calls).toEqual([
      [{ VolumeId: VOLUME_ID }],
    ]);
    expect(
      JSON.stringify(harness.api.describeVolumes.mock.calls),
    ).not.toContain(extraId);
  });

  it('blocks cleanup if a disk reappears after durable absence', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    const recovery = makeRecovery(harness, 'absentRoot');
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_TRANSIENT',
    });
    harness.api.describeVolumes.mockResolvedValue({ Volumes: [volume()] });
    await expect(recovery.destroy()).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_DESTRUCTION_CONFLICT',
      role: 'rootVolume',
    });
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
  });

  it('waits for its retained root to detach and deletes it in the same destroy', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'shutting-down',
    });
    const retained = volume({
      Attachments: [{ ...volume().Attachments[0], DeleteOnTermination: false }],
    });
    const detached = volume({ State: 'available', Attachments: [] });
    const recovery = makeRecovery(harness);
    let reads = 0;
    harness.api.describeVolumes.mockImplementation(async () => {
      reads += 1;
      if (recovery.api.deleteVolume.mock.calls.length) return { Volumes: [] };
      return { Volumes: [reads <= 4 ? retained : detached] };
    });
    await expect(recovery.destroy()).resolves.toMatchObject({
      status: 'destroyed',
    });
    expect(recovery.api.terminateInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).toHaveBeenCalledTimes(1);
    expect(recovery.api.deleteVolume).toHaveBeenCalledWith({
      VolumeId: VOLUME_ID,
    });
    expect(recovery.api.deleteSecurityGroup).toHaveBeenCalledTimes(1);
  });

  it('never treats an unconfirmed volume read as absence or recreates a disappeared instance', async () => {
    const harness = makeHarness({
      securityGroup: 'exact',
      instance: 'terminal',
    });
    harness.api.describeVolumes.mockRejectedValue(new Error('lost read'));
    const { converger } = makeTestConverger(() => harness.setAbsentCompute());
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(harness, {
          storedResourceIds: {
            ...emptyRecoveryIds(),
            securityGroup: SECURITY_GROUP_ID,
          },
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toMatchObject({
      stage: 'instance',
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
    });
    expect(harness.callbacks.recordAbsentRootVolume).not.toHaveBeenCalled();
    expect(harness.api.runInstances).not.toHaveBeenCalled();
  });

  it('never adopts an unmapped volume or deletes the security group on ambiguous inventory', async () => {
    const recovery = makeRecovery(
      makeHarness({
        securityGroup: 'exact',
        instance: 'stripped',
        volume: 'exact',
      }),
    );
    await expect(recovery.destroy()).rejects.toMatchObject({
      stage: 'rootVolume',
    });
    expect(recovery.journal()).toMatchObject({
      phase: 'destroying',
      rootDiskPolicy: 'purge',
    });
    expect(recovery.api.runInstances).not.toHaveBeenCalled();
    expect(recovery.api.deleteVolume).not.toHaveBeenCalled();
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('keeps a prior uncertain launch fenced when a replay is refused', async () => {
    const harness = makeHarness({ securityGroup: 'exact' });
    harness.api.runInstances.mockRejectedValue({
      name: 'VcpuLimitExceeded',
      $metadata: { httpStatusCode: 400 },
    });
    const recovery = makeRecovery(harness);
    await expect(recovery.destroy()).rejects.toBeInstanceOf(
      AwsSingleNodeProvisioningTimeoutError,
    );
    expect(recovery.api.runInstances).toHaveBeenCalledTimes(1);
    expect(recovery.journal().mutationAttempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'instance', state: 'prepared' }),
        expect.objectContaining({ role: 'rootVolume', state: 'prepared' }),
      ]),
    );
    expect(recovery.api.deleteSecurityGroup).not.toHaveBeenCalled();
  });

  it('replays only fenced creates and records owned IDs without requiring active exact spec', async () => {
    const harness = makeHarness({
      createSecurityGroupTargets: ['spec-conflict'],
      runInstancesTargets: ['spec-conflict'],
      throwCreateSecurityGroup: true,
      throwRunInstances: true,
    });
    const { converger } = makeTestConverger();

    const result = await converger.reconcilePreparedCreatesForDestroy(
      destroyInput(harness, {
        storedMutationAttempts: allAttempts(),
      }),
    );

    expect(result).toEqual({
      schemaVersion: 1,
      kind: AWS_SINGLE_NODE_PREPARED_CREATE_RECONCILIATION_RESULT_KIND,
      provisioningIntentId: provisioningIntent.provisioningIntentId,
      planId: provisioningIntent.plan.planId,
      deploymentInstanceId: provisioningIntent.plan.deploymentInstanceId,
      incarnationId: provisioningIntent.incarnationId,
      resources: {
        securityGroupId: SECURITY_GROUP_ID,
        instanceId: INSTANCE_ID,
        rootVolumeId: VOLUME_ID,
      },
      status: 'reconciled',
    });
    expect(harness.api.createSecurityGroup).toHaveBeenCalledTimes(1);
    expect(harness.api.authorizeSecurityGroupIngress).not.toHaveBeenCalled();
    expect(harness.api.runInstances).toHaveBeenCalledTimes(1);
    expect(harness.callbacks.recordMutationAttempts).not.toHaveBeenCalled();
    expect(
      harness.callbacks.recordResource.mock.calls.map((call) => call[0].role),
    ).toEqual(['securityGroup', 'instance', 'rootVolume']);
    expect(
      harness.events.find((event) => event.type === 'runInstances')?.request
        .UserData,
    ).toBe(CLOUD_INIT_BYTES.toString('base64'));
    expect(deeplyFrozen(result)).toBe(true);
  });

  it('does not create unattempted absent roles and rejects unsafe attachment recovery', async () => {
    const absent = makeHarness();
    const { converger } = makeTestConverger();
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(absent, { cloudInitBytes: null }),
      ),
    ).resolves.toMatchObject({
      resources: {
        securityGroupId: null,
        instanceId: null,
        rootVolumeId: null,
      },
      status: 'reconciled',
    });
    expect(absent.api.createSecurityGroup).not.toHaveBeenCalled();
    expect(absent.api.runInstances).not.toHaveBeenCalled();

    const securityGroupOnly = makeHarness({
      createSecurityGroupTargets: ['spec-conflict'],
    });
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(securityGroupOnly, {
          cloudInitBytes: null,
          storedMutationAttempts: {
            ...emptyRecoveryAttempts(),
            securityGroup: allAttempts().securityGroup,
          },
        }),
      ),
    ).resolves.toMatchObject({
      resources: {
        securityGroupId: SECURITY_GROUP_ID,
        instanceId: null,
        rootVolumeId: null,
      },
    });
    expect(securityGroupOnly.api.createSecurityGroup).toHaveBeenCalledTimes(1);
    expect(securityGroupOnly.api.runInstances).not.toHaveBeenCalled();

    const computeWithoutBytes = makeHarness();
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(computeWithoutBytes, {
          cloudInitBytes: null,
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toThrow(/must be bytes/iu);
    expect(
      computeWithoutBytes.api.describeSecurityGroups,
    ).not.toHaveBeenCalled();

    const unsafe = makeHarness({
      securityGroup: 'exact',
      instance: 'exact',
      volume: 'unexpected-attachment',
    });
    await expect(
      converger.reconcilePreparedCreatesForDestroy(
        destroyInput(unsafe, {
          storedResourceIds: {
            securityGroup: SECURITY_GROUP_ID,
            instance: null,
            rootVolume: null,
          },
          storedMutationAttempts: allAttempts(),
        }),
      ),
    ).rejects.toMatchObject({
      code: 'AWS_SINGLE_NODE_PROVISIONING_CONFLICT',
      stage: 'rootVolume',
    });
    expect(unsafe.callbacks.recordResource).not.toHaveBeenCalledWith(
      expect.objectContaining({ role: 'rootVolume' }),
    );
  });
});
