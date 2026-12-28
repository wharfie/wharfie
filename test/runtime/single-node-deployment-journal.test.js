import fs, {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';

import { createApplicationRevision } from '../../src/core/runtime/application-revision.js';
import { createArtifactRecord } from '../../src/core/runtime/artifact-record.js';
import { sortCanonicalJsonValue } from '../../src/core/runtime/canonical-order.js';
import {
  createCanonicalJsonSha256Id,
  sha256Base64Url,
} from '../../src/core/runtime/content-id.js';
import { createAwsProviderScope } from '../../src/core/runtime/deployment-provider-scope.js';
import {
  createAwsDeletionRecord,
  createAwsDestructionAttempt,
  createAwsProvisionedResourceRecord,
  createAwsProvisioningMutationAttempt,
} from '../../src/core/runtime/providers/aws/single-node-journal-evidence.js';
import { createAwsSingleNodeProvisioningIntent } from '../../src/core/runtime/providers/aws/single-node-provisioning-intent.js';
import {
  AWS_SINGLE_NODE_INSTANCE_TYPE,
  resolveAwsSingleNodePlan,
} from '../../src/core/runtime/providers/aws/single-node-plan.js';
import {
  SINGLE_NODE_DEPLOYMENT_JOURNAL_ID_DOMAIN,
  SINGLE_NODE_DEPLOYMENT_JOURNAL_ID_PREFIX,
  SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES,
  SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_RECORDS,
  SINGLE_NODE_DEPLOYMENT_JOURNAL_RECOVERY_RECORD_RESERVE,
  SingleNodeDeploymentJournalConflictError,
  SingleNodeDeploymentJournalInvalidError,
  SingleNodeDeploymentJournalRecoveryReserveError,
  abandonSingleNodeDeploymentReleaseUpdate,
  advanceSingleNodeDeploymentJournal,
  authorizeSingleNodeDeploymentDestroy,
  completeSingleNodeDeploymentMutation,
  createSingleNodeDeploymentJournal,
  createSingleNodeDeploymentJournalPaths,
  createSingleNodeDeploymentJournalStore,
  getSingleNodeDeploymentCurrentRelease,
  getSingleNodeDeploymentDestructionRecoveryState,
  getSingleNodeDeploymentEffectiveDesired,
  getSingleNodeDeploymentEffectiveTargetRelease,
  getSingleNodeDeploymentMutationAttempt,
  getSingleNodeDeploymentProvisioningRecoveryState,
  prepareSingleNodeDeploymentDestruction,
  prepareSingleNodeDeploymentMutation,
  prepareSingleNodeDeploymentMutations,
  prepareSingleNodeDeploymentReleaseRollback,
  prepareSingleNodeDeploymentReleaseUpdate,
  rejectSingleNodeDeploymentMutation,
  recordSingleNodeDeploymentAbsentAwsRootVolume,
  recordSingleNodeDeploymentAwsComputeObservation,
  recordSingleNodeDeploymentAwsUntrackedIds,
  recordSingleNodeDeploymentAwsVerifiedInstance,
  recordSingleNodeDeploymentActivation,
  recordSingleNodeDeploymentArtifact,
  recordSingleNodeDeploymentDeletion,
  recordSingleNodeDeploymentResource,
  recordSingleNodeDeploymentSshHost,
  settleSingleNodeDeploymentReleaseTransition,
  validateSingleNodeDeploymentJournal,
  validateSingleNodeDeploymentJournalSuccessor,
} from '../../src/core/runtime/single-node-deployment-journal.js';
import {
  createHetznerDeletionRecord,
  createHetznerDestructionAttempt,
} from '../../src/core/runtime/providers/hetzner/single-node-destruction.js';
import {
  createHetznerProvisionedResourceRecord,
  createHetznerProvisioningMutationAttempt,
  createHetznerSingleNodeProvisioningIntent,
} from '../../src/core/runtime/providers/hetzner/single-node-provisioning.js';
import {
  HETZNER_SMALL_SERVER_TYPE_CANDIDATES,
  resolveHetznerSingleNodePlan,
} from '../../src/core/runtime/providers/hetzner/single-node-plan.js';
import { createSingleNodeDeploymentDesired } from '../../src/core/runtime/single-node-deployment-desired.js';
import { createSingleNodeDeploymentIncarnationId } from '../../src/core/runtime/single-node-deployment-identity.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../../src/core/runtime/single-node-deployment-intent.js';
import {
  SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
  SINGLE_NODE_DATA_ROOT,
  SINGLE_NODE_DEPLOYMENT_ROOT,
} from '../../src/core/runtime/single-node-cloud-init.js';
import {
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
  SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
  getSingleNodeRemoteArtifactPaths,
} from '../../src/core/runtime/single-node-remote-activation.js';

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
const PUBLIC_IPV4 = '192.0.2.44';
const AWS_REGION = 'us-east-2';
const AWS_ACCOUNT_ID = '123456789012';
const AWS_VPC_ID = 'vpc-0123456789abcdef0';
const AWS_SUBNET_ID = 'subnet-0123456789abcdef0';
const AWS_ROUTE_TABLE_ID = 'rtb-0123456789abcdef0';
const AWS_INTERNET_GATEWAY_ID = 'igw-0123456789abcdef0';
const AWS_NETWORK_ACL_ID = 'acl-0123456789abcdef0';
const AWS_NETWORK_ACL_ASSOCIATION_ID = 'aclassoc-0123456789abcdef0';
const AWS_AMI_ID = 'ami-0123456789abcdef0';
const AWS_SNAPSHOT_ID = 'snap-0123456789abcdef0';
const AWS_SECURITY_GROUP_ID = 'sg-0123456789abcdef0';
const AWS_INSTANCE_ID = 'i-0123456789abcdef0';
const AWS_ROOT_VOLUME_ID = 'vol-0123456789abcdef0';
const SSH_FINGERPRINT = `SHA256:${Buffer.alloc(32, 17)
  .toString('base64')
  .replace(/=+$/u, '')}`;
const SSH_PUBLIC_FINGERPRINT = `SHA256:${Buffer.alloc(32, 19)
  .toString('base64')
  .replace(/=+$/u, '')}`;
/** @type {string[]} */
const temporaryRoots = [];
const TEMP_PREFIX =
  '.journal-0000000000000000-00000000-0000-4000-8000-000000000000';

/** @type {Awaited<ReturnType<typeof makeAuthority>>} */
let authority;
/** @type {Awaited<ReturnType<typeof makeAwsAuthority>>} */
let awsAuthority;

beforeAll(async () => {
  [authority, awsAuthority] = await Promise.all([
    makeAuthority(),
    makeAwsAuthority(),
  ]);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** @param {string|Buffer} value */
function digest(value) {
  return { algorithm: 'sha256', value: sha256Base64Url(value) };
}

/** @template T @param {T} value @returns {T} */
function clone(value) {
  return /** @type {T} */ (JSON.parse(JSON.stringify(value)));
}

/** @param {Readonly<Record<string, any>>} value */
function resealJournal(value) {
  const payload = /** @type {any} */ (clone(value));
  delete payload.journalId;
  return sortCanonicalJsonValue({
    ...payload,
    journalId: createCanonicalJsonSha256Id({
      domain: SINGLE_NODE_DEPLOYMENT_JOURNAL_ID_DOMAIN,
      prefix: SINGLE_NODE_DEPLOYMENT_JOURNAL_ID_PREFIX,
      value: payload,
      valuePath: 'testSingleNodeDeploymentJournal',
    }),
  });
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
        id: LOCATION.id,
        name: LOCATION.name,
        available: true,
        recommended: name === 'cx23',
        deprecation: null,
      },
    ],
  };
}

/** @param {Readonly<Record<string, any>>} [provider] @param {{variant?: string, nodeVersion?: string}} [options] */
function makeDesired(
  provider = Object.freeze({ kind: 'hetzner', location: LOCATION.name }),
  options = {},
) {
  const variant = options.variant ?? 'v1';
  const target = Object.freeze({
    ...TARGET,
    nodeVersion: options.nodeVersion ?? TARGET.nodeVersion,
  });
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
      source: {
        format: 'wharfie-source-tree-v1',
        digest: digest(`source-${variant}`),
      },
      dependencies: {
        format: 'wharfie-npm-package-lock-v3-closure-v1',
        digest: digest('dependencies'),
      },
      runtime: { format: 'wharfie-runtime-v1', digest: digest('runtime') },
    },
  });
  const bytes = Buffer.from(`exact Linux SEA payload ${variant}`);
  const artifactRecord = createArtifactRecord({
    bytes,
    revision,
    target,
    provenance: {
      schemaVersion: 1,
      builder: {
        name: '@wharfie/wharfie',
        version: '0.0.15',
        runtimeDigest: revision.inputs.runtime.digest,
        toolchainDigest: digest('toolchain'),
      },
      node: {
        version: target.nodeVersion,
        archive: {
          fileName: `node-v${target.nodeVersion}-linux-x64.tar.gz`,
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
    deployment: { id: 'hello-production' },
    appId: 'hello-app',
    target,
    mode: SINGLE_NODE_DEPLOYMENT_MODE,
    machine: SINGLE_NODE_MACHINE,
    access: {
      kind: 'public-ssh',
      allowedIpv4: ['203.0.113.7/32'],
    },
    provider,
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

async function makeAuthority(entropy = 23) {
  const desired = makeDesired();
  const plan = await resolveHetznerSingleNodePlan({
    desired,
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
  const provisioningIntent = createHetznerSingleNodeProvisioningIntent({
    plan,
    incarnationId: createSingleNodeDeploymentIncarnationId(
      Buffer.alloc(32, entropy),
    ),
    ownershipNonces: {
      firewall: sha256Base64Url('firewall-nonce'),
      primaryIp: sha256Base64Url('primary-ip-nonce'),
      server: sha256Base64Url('server-nonce'),
    },
    cloudInitDigest: digest(cloudInitBytes),
  });
  return Object.freeze({
    desired,
    providerIntent: Object.freeze({
      provider: 'hetzner',
      intent: provisioningIntent,
    }),
  });
}

function makeAwsReadApi() {
  return {
    describeImages: async () => ({
      Images: [
        {
          ImageId: AWS_AMI_ID,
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
                SnapshotId: AWS_SNAPSHOT_ID,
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
        {
          InstanceType: AWS_SINGLE_NODE_INSTANCE_TYPE,
          Location: 'use2-az1',
        },
      ],
    }),
    describeInstances: async () => ({ Reservations: [] }),
    describeInternetGateways: async () => ({
      InternetGateways: [
        {
          InternetGatewayId: AWS_INTERNET_GATEWAY_ID,
          OwnerId: AWS_ACCOUNT_ID,
          Attachments: [{ VpcId: AWS_VPC_ID, State: 'available' }],
        },
      ],
    }),
    describeNetworkAcls: async () => ({
      NetworkAcls: [
        {
          NetworkAclId: AWS_NETWORK_ACL_ID,
          VpcId: AWS_VPC_ID,
          OwnerId: AWS_ACCOUNT_ID,
          IsDefault: true,
          Associations: [
            {
              NetworkAclAssociationId: AWS_NETWORK_ACL_ASSOCIATION_ID,
              NetworkAclId: AWS_NETWORK_ACL_ID,
              SubnetId: AWS_SUBNET_ID,
            },
          ],
          Entries: [
            {
              RuleNumber: 100,
              Protocol: '-1',
              RuleAction: 'allow',
              Egress: false,
              CidrBlock: '0.0.0.0/0',
            },
            {
              RuleNumber: 101,
              Protocol: '-1',
              RuleAction: 'allow',
              Egress: false,
              Ipv6CidrBlock: '::/0',
            },
            {
              RuleNumber: 32767,
              Protocol: '-1',
              RuleAction: 'deny',
              Egress: false,
              CidrBlock: '0.0.0.0/0',
            },
            {
              RuleNumber: 32767,
              Protocol: '-1',
              RuleAction: 'deny',
              Egress: false,
              Ipv6CidrBlock: '::/0',
            },
            {
              RuleNumber: 100,
              Protocol: '-1',
              RuleAction: 'allow',
              Egress: true,
              CidrBlock: '0.0.0.0/0',
            },
            {
              RuleNumber: 101,
              Protocol: '-1',
              RuleAction: 'allow',
              Egress: true,
              Ipv6CidrBlock: '::/0',
            },
            {
              RuleNumber: 32767,
              Protocol: '-1',
              RuleAction: 'deny',
              Egress: true,
              CidrBlock: '0.0.0.0/0',
            },
            {
              RuleNumber: 32767,
              Protocol: '-1',
              RuleAction: 'deny',
              Egress: true,
              Ipv6CidrBlock: '::/0',
            },
          ],
        },
      ],
    }),
    describeRouteTables: async () => ({
      RouteTables: [
        {
          RouteTableId: AWS_ROUTE_TABLE_ID,
          VpcId: AWS_VPC_ID,
          OwnerId: AWS_ACCOUNT_ID,
          Associations: [{ Main: true }],
          Routes: [
            {
              DestinationCidrBlock: '0.0.0.0/0',
              GatewayId: AWS_INTERNET_GATEWAY_ID,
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
          SubnetId: AWS_SUBNET_ID,
          VpcId: AWS_VPC_ID,
          OwnerId: AWS_ACCOUNT_ID,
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
          VpcId: AWS_VPC_ID,
          OwnerId: AWS_ACCOUNT_ID,
          IsDefault: true,
          State: 'available',
        },
      ],
    }),
  };
}

async function makeAwsAuthority() {
  const desired = makeDesired({ kind: 'aws', region: AWS_REGION });
  const providerScope = createAwsProviderScope({
    partition: 'aws',
    accountId: AWS_ACCOUNT_ID,
    region: AWS_REGION,
  });
  const plan = await resolveAwsSingleNodePlan({
    desired,
    providerScope,
    api: makeAwsReadApi(),
  });
  const provisioningIntent = createAwsSingleNodeProvisioningIntent({
    plan,
    incarnationId: createSingleNodeDeploymentIncarnationId(
      Buffer.alloc(32, 29),
    ),
    cloudInitDigest: digest('#cloud-config\n'),
  });
  return Object.freeze({
    desired,
    providerIntent: Object.freeze({
      provider: 'aws',
      intent: provisioningIntent,
    }),
  });
}

/** @param {Readonly<Record<string, any>>} [selectedAuthority] */
async function makeStore(selectedAuthority = authority) {
  const parent = await mkdtemp(join(tmpdir(), 'wharfie-single-node-journal-'));
  temporaryRoots.push(parent);
  await chmod(parent, 0o700);
  const dataRoot = join(parent, 'data');
  const store = createSingleNodeDeploymentJournalStore({
    appId: selectedAuthority.desired.intent.appId,
    deploymentInstanceId: selectedAuthority.desired.deploymentInstanceId,
    dataRoot,
  });
  return { parent, dataRoot, store };
}

/** @param {Readonly<Record<string, any>>} record @param {string} role @param {number} id @param {string|null} publicIpv4 */
function completeRole(record, role, id, publicIpv4 = null) {
  const prepared = prepareSingleNodeDeploymentMutation(
    record,
    createHetznerProvisioningMutationAttempt(
      authority.providerIntent.intent,
      role,
    ),
  );
  const attempt = getSingleNodeDeploymentMutationAttempt(prepared, role);
  if (attempt === null) throw new Error('test attempt was not prepared');
  const completed = completeSingleNodeDeploymentMutation(
    prepared,
    createHetznerProvisionedResourceRecord(
      authority.providerIntent.intent,
      role,
      id,
    ),
  );
  if (publicIpv4 === null) return completed;
  const resource = completed.resources.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === role,
  );
  if (resource === undefined) throw new Error('test resource was not recorded');
  return recordSingleNodeDeploymentResource(completed, {
    ...resource,
    publicIpv4,
  });
}

/** @param {Readonly<Record<string, any>>} current @param {Readonly<Record<string, any>>} next */
function commitRequest(current, next) {
  return {
    expectedGeneration: current.generation,
    expectedJournalId: current.journalId,
    next,
  };
}

function createInitial() {
  return createSingleNodeDeploymentJournal(authority);
}

/** @param {string} role */
function providerAttempt(role) {
  return createHetznerProvisioningMutationAttempt(
    authority.providerIntent.intent,
    role,
  );
}

/** @param {string} role @param {number} id */
function providerResource(role, id) {
  return createHetznerProvisionedResourceRecord(
    authority.providerIntent.intent,
    role,
    id,
  );
}

/** @param {Readonly<Record<string, any>>} record @param {string} role */
function destroyAttempt(record, role) {
  const resource = record.resources.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === role,
  );
  if (resource === undefined) {
    throw new Error(`test ${role} resource was not recorded`);
  }
  return createHetznerDestructionAttempt(
    authority.providerIntent.intent,
    role,
    resource.providerResourceId,
  );
}

/** @param {Readonly<Record<string, any>>} record @param {string} role */
function deletionRecord(record, role) {
  const resource = record.resources.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === role,
  );
  if (resource === undefined) {
    throw new Error(`test ${role} resource was not recorded`);
  }
  const attempt =
    record.destroyAttempts.find(
      (/** @type {Record<string, any>} */ entry) => entry.role === role,
    ) ?? null;
  return createHetznerDeletionRecord(
    authority.providerIntent.intent,
    role,
    resource.providerResourceId,
    attempt,
  );
}

function remoteActivationEvidence(desired = authority.desired) {
  const remotePath = `${SINGLE_NODE_DEPLOYMENT_ROOT}/${desired.deploymentInstanceId}/artifacts/${desired.artifact.artifactId}/app-sea`;
  const payload = sortCanonicalJsonValue({
    schemaVersion: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_SCHEMA_VERSION,
    kind: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_KIND,
    deploymentInstanceId: desired.deploymentInstanceId,
    incarnationId: authority.providerIntent.intent.incarnationId,
    desiredRevisionId: desired.desiredRevisionId,
    address: PUBLIC_IPV4,
    sshHostKey: {
      algorithm: 'ssh-ed25519',
      fingerprint: SSH_FINGERPRINT,
    },
    bootstrap: {
      contractVersion: SINGLE_NODE_CLOUD_INIT_CONTRACT_VERSION,
      sshPublicKeyFingerprint: SSH_PUBLIC_FINGERPRINT,
    },
    artifact: {
      artifactId: desired.artifact.artifactId,
      revisionId: desired.artifact.revisionId,
      byteDigest: desired.artifact.byteDigest,
      size: desired.artifact.size,
      remotePath,
    },
    service: {
      appId: desired.intent.appId,
      unit: `wharfie-${desired.intent.appId}.service`,
      health: 'healthy',
      activeArtifactId: desired.artifact.artifactId,
      activeRevisionId: desired.artifact.revisionId,
    },
  });
  return sortCanonicalJsonValue({
    ...payload,
    activationEvidenceId: createCanonicalJsonSha256Id({
      domain: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_DOMAIN,
      prefix: SINGLE_NODE_REMOTE_ACTIVATION_EVIDENCE_ID_PREFIX,
      value: payload,
      valuePath: 'testRemoteActivationEvidence',
    }),
  });
}

function createProvisioned() {
  let record = advanceSingleNodeDeploymentJournal(
    createInitial(),
    'provisioning',
  );
  record = completeRole(record, 'firewall', 11);
  record = completeRole(record, 'primaryIp', 12, PUBLIC_IPV4);
  record = completeRole(record, 'server', 13, PUBLIC_IPV4);
  return advanceSingleNodeDeploymentJournal(record, 'provisioned');
}

function createActive() {
  let record = recordSingleNodeDeploymentSshHost(createProvisioned(), {
    address: PUBLIC_IPV4,
    algorithm: 'ssh-ed25519',
    fingerprint: SSH_FINGERPRINT,
  });
  record = advanceSingleNodeDeploymentJournal(record, 'activating');
  record = recordSingleNodeDeploymentActivation(
    record,
    remoteActivationEvidence(),
  );
  record = settleSingleNodeDeploymentReleaseTransition(record);
  return advanceSingleNodeDeploymentJournal(record, 'active');
}

/** @param {Readonly<Record<string, any>>} record @param {string} role @param {string} id @param {string|null} publicIpv4 */
function completeAwsRole(record, role, id, publicIpv4 = null) {
  const prepared =
    getSingleNodeDeploymentMutationAttempt(record, role) === null
      ? prepareSingleNodeDeploymentMutation(
          record,
          createAwsProvisioningMutationAttempt(
            awsAuthority.providerIntent.intent,
            role,
          ),
        )
      : record;
  const completed = completeSingleNodeDeploymentMutation(
    prepared,
    createAwsProvisionedResourceRecord(
      awsAuthority.providerIntent.intent,
      role,
      id,
    ),
  );
  if (publicIpv4 === null) return completed;
  const resource = completed.resources.find(
    (/** @type {Record<string, any>} */ entry) => entry.role === role,
  );
  if (resource === undefined) {
    throw new Error('test AWS resource was not recorded');
  }
  return recordSingleNodeDeploymentResource(completed, {
    ...resource,
    publicIpv4,
  });
}

/** @param {Readonly<Record<string, any>>} record */
function prepareAwsCompute(record) {
  return prepareSingleNodeDeploymentMutations(record, [
    createAwsProvisioningMutationAttempt(
      awsAuthority.providerIntent.intent,
      'instance',
    ),
    createAwsProvisioningMutationAttempt(
      awsAuthority.providerIntent.intent,
      'rootVolume',
    ),
  ]);
}

function createAwsProvisioned() {
  let record = advanceSingleNodeDeploymentJournal(
    createSingleNodeDeploymentJournal(awsAuthority),
    'provisioning',
  );
  record = completeAwsRole(record, 'securityGroup', AWS_SECURITY_GROUP_ID);
  record = prepareAwsCompute(record);
  record = completeAwsRole(record, 'instance', AWS_INSTANCE_ID, PUBLIC_IPV4);
  record = completeAwsRole(record, 'rootVolume', AWS_ROOT_VOLUME_ID);
  return advanceSingleNodeDeploymentJournal(record, 'provisioned');
}

describe('single-node deployment journal contract', () => {
  it('seals credential-free immutable authority before the first mutation', () => {
    const journal = createInitial();

    expect(journal).toMatchObject({
      schemaVersion: 3,
      kind: 'singleNodeDeploymentJournal',
      journalId: expect.stringMatching(/^wsnj3_[A-Za-z0-9_-]{43}$/u),
      generation: 0,
      previousJournalId: null,
      deploymentInstanceId: authority.desired.deploymentInstanceId,
      incarnationId: authority.providerIntent.intent.incarnationId,
      phase: 'planned',
      mutationAttempts: [],
      resources: [],
      destroyAttempts: [],
      deletionRecords: [],
      sshHost: null,
      release: {
        current: null,
        rollback: null,
        transition: {
          kind: 'install',
          target: {
            desired: authority.desired,
            artifact: null,
            activation: null,
          },
        },
      },
    });
    expect(Object.isFrozen(journal)).toBe(true);
    expect(Object.isFrozen(journal.providerIntent.intent)).toBe(true);
    expect(validateSingleNodeDeploymentJournal(clone(journal))).toEqual(
      journal,
    );
    expect(JSON.stringify(journal)).not.toMatch(
      /credential|authorization|private.key|access.token/iu,
    );
  });

  it('keeps every part of a validated document immutable across reuse', () => {
    const journal = validateSingleNodeDeploymentJournal(clone(createInitial()));
    const encoded = JSON.stringify(journal);
    const objects = [journal];
    for (const value of objects) {
      expect(Object.isFrozen(value)).toBe(true);
      objects.push(
        ...Object.values(value).filter(
          (child) => child !== null && typeof child === 'object',
        ),
      );
    }
    expect(
      Reflect.set(
        journal.providerIntent.intent.plan.desired.intent.deployment,
        'id',
        'changed',
      ),
    ).toBe(false);
    expect(() => journal.resources.push({ role: 'server' })).toThrow(TypeError);
    expect(JSON.stringify(validateSingleNodeDeploymentJournal(journal))).toBe(
      encoded,
    );
  });

  it('does not trust or retain mutable caller input after validation', () => {
    const input = /** @type {Record<string, any>} */ (clone(createInitial()));
    const journal = validateSingleNodeDeploymentJournal(input);
    const encoded = JSON.stringify(journal);
    input.phase = 'destroying';

    expect(JSON.stringify(validateSingleNodeDeploymentJournal(journal))).toBe(
      encoded,
    );
    expect(() => validateSingleNodeDeploymentJournal(input)).toThrow(
      /journalId does not match/iu,
    );
    const next = advanceSingleNodeDeploymentJournal(journal, 'provisioning');
    expect(validateSingleNodeDeploymentJournalSuccessor(journal, next)).toEqual(
      next,
    );
  });

  it('fully validates a forged frozen copy of an already validated document', () => {
    const journal = validateSingleNodeDeploymentJournal(createInitial());
    const forged = /** @type {Readonly<Record<string, any>>} */ (
      Object.freeze({ ...journal, phase: 'destroying' })
    );

    expect(Object.isFrozen(forged.providerIntent)).toBe(true);
    expect(() => validateSingleNodeDeploymentJournal(forged)).toThrow(
      /journalId does not match/iu,
    );
  });

  it('bounds the complete document including journalId before revalidating an edited copy', () => {
    const journal = validateSingleNodeDeploymentJournal(createInitial());
    const payload = /** @type {Record<string, any>} */ (clone(journal));
    delete payload.journalId;
    const paddingBytes =
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES -
      Buffer.byteLength(JSON.stringify(payload));
    payload.providerIntent.intent.plan.desired.intent.deployment.id +=
      'x'.repeat(paddingBytes);
    const document = Object.freeze({
      ...payload,
      journalId: journal.journalId,
    });

    expect(Buffer.byteLength(JSON.stringify(payload))).toBe(
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES,
    );
    expect(Buffer.byteLength(JSON.stringify(document))).toBeGreaterThan(
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES,
    );
    expect(() => validateSingleNodeDeploymentJournal(document)).toThrow(
      new RangeError(
        `singleNodeDeploymentJournal encoded JSON must not exceed ${SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES} bytes.`,
      ),
    );
  });

  it('persists a deterministic mutation fence before accepting its outcome', () => {
    const provisioning = advanceSingleNodeDeploymentJournal(
      createInitial(),
      'provisioning',
    );
    const providerFence = providerAttempt('firewall');
    const prepared = prepareSingleNodeDeploymentMutation(
      provisioning,
      providerFence,
    );
    const attempt = getSingleNodeDeploymentMutationAttempt(
      prepared,
      'firewall',
    );
    if (attempt === null) throw new Error('test attempt was not prepared');

    expect(attempt).toEqual({
      provider: 'hetzner',
      role: 'firewall',
      operation: 'create',
      state: 'prepared',
      providerResourceId: null,
      evidence: {
        ...providerFence,
        attemptId: expect.stringMatching(/^wshma1_[A-Za-z0-9_-]{43}$/u),
      },
    });
    expect(
      prepareSingleNodeDeploymentMutation(prepared, providerFence),
    ).toEqual(prepared);
    expect(() =>
      completeSingleNodeDeploymentMutation(
        provisioning,
        providerResource('firewall', 11),
      ),
    ).toThrow(/not durably prepared/iu);
    expect(() =>
      advanceSingleNodeDeploymentJournal(
        advanceSingleNodeDeploymentJournal(prepared, 'destroying'),
        'destroyed',
      ),
    ).toThrow(/mutation to be resolved/iu);

    const completed = completeSingleNodeDeploymentMutation(
      prepared,
      providerResource('firewall', 11),
    );
    expect(
      getSingleNodeDeploymentMutationAttempt(completed, 'firewall'),
    ).toEqual({
      ...attempt,
      state: 'succeeded',
      providerResourceId: 11,
    });
    expect(completed.resources).toEqual([
      {
        provider: 'hetzner',
        role: 'firewall',
        providerResourceId: 11,
        publicIpv4: null,
        state: 'present',
      },
    ]);
    expect(getSingleNodeDeploymentProvisioningRecoveryState(completed)).toEqual(
      {
        storedResourceIds: {
          firewall: 11,
          primaryIp: null,
          server: null,
        },
        storedMutationAttempts: {
          firewall: providerFence,
          primaryIp: null,
          server: null,
        },
      },
    );
    expect(
      completeSingleNodeDeploymentMutation(
        completed,
        providerResource('firewall', 11),
      ),
    ).toEqual(completed);
    expect(() =>
      completeSingleNodeDeploymentMutation(
        completed,
        providerResource('firewall', 99),
      ),
    ).toThrow(/immutable/iu);
  });

  it('durably releases only a matching prepared fence after a known rejection', () => {
    const provisioning = advanceSingleNodeDeploymentJournal(
      createInitial(),
      'provisioning',
    );
    const providerFence = providerAttempt('server');
    const prepared = prepareSingleNodeDeploymentMutation(
      provisioning,
      providerFence,
    );

    const rejected = rejectSingleNodeDeploymentMutation(
      prepared,
      providerFence,
    );

    expect(rejected.generation).toBe(prepared.generation + 1);
    expect(rejected.previousJournalId).toBe(prepared.journalId);
    expect(
      getSingleNodeDeploymentMutationAttempt(rejected, 'server'),
    ).toBeNull();
    expect(
      validateSingleNodeDeploymentJournalSuccessor(prepared, rejected),
    ).toEqual(rejected);
    expect(
      prepareSingleNodeDeploymentMutation(rejected, providerFence),
    ).toMatchObject({
      generation: rejected.generation + 1,
      mutationAttempts: [
        expect.objectContaining({ role: 'server', state: 'prepared' }),
      ],
    });
    expect(() =>
      rejectSingleNodeDeploymentMutation(
        prepared,
        providerAttempt('primaryIp'),
      ),
    ).toThrow(/does not match/iu);

    const completed = completeSingleNodeDeploymentMutation(
      prepared,
      providerResource('server', 42),
    );
    expect(() =>
      rejectSingleNodeDeploymentMutation(completed, providerFence),
    ).toThrow(/does not match/iu);
  });

  it('rejects resource identity, address, and lifecycle regression', () => {
    const provisioned = createProvisioned();
    const primaryIp = provisioned.resources.find(
      (/** @type {Record<string, any>} */ resource) =>
        resource.role === 'primaryIp',
    );
    if (primaryIp === undefined) throw new Error('test primary IP is missing');

    expect(() =>
      recordSingleNodeDeploymentResource(
        advanceSingleNodeDeploymentJournal(provisioned, 'destroying'),
        { ...primaryIp, providerResourceId: 999 },
      ),
    ).toThrow(/not monotonic/iu);
    expect(() =>
      recordSingleNodeDeploymentResource(
        advanceSingleNodeDeploymentJournal(provisioned, 'destroying'),
        { ...primaryIp, publicIpv4: '192.0.2.99' },
      ),
    ).toThrow(/not monotonic/iu);
    expect(() =>
      recordSingleNodeDeploymentResource(
        advanceSingleNodeDeploymentJournal(provisioned, 'destroying'),
        { ...primaryIp, state: 'absent' },
      ),
    ).toThrow(/deletion record/iu);
    expect(() =>
      advanceSingleNodeDeploymentJournal(provisioned, 'provisioning'),
    ).toThrow(/cannot advance/iu);
  });

  it('requires unique, canonically ordered role evidence across both providers', () => {
    for (const journal of [createProvisioned(), createAwsProvisioned()]) {
      const wire = JSON.stringify(journal);
      expect(
        JSON.stringify(validateSingleNodeDeploymentJournal(JSON.parse(wire))),
      ).toBe(wire);
      for (const key of ['resources', 'mutationAttempts']) {
        const reversed = clone(journal);
        reversed[key].reverse();
        expect(() => validateSingleNodeDeploymentJournal(reversed)).toThrow(
          /canonical role order/,
        );
        const duplicate = clone(journal);
        duplicate[key][1] = duplicate[key][0];
        expect(() => validateSingleNodeDeploymentJournal(duplicate)).toThrow(
          /unique resource roles|one attempt per role/,
        );
      }
    }
  });

  it('binds even pre-activation evidence to the managed path, never user or control state', () => {
    const record = advanceSingleNodeDeploymentJournal(
      recordSingleNodeDeploymentSshHost(createProvisioned(), {
        address: PUBLIC_IPV4,
        algorithm: 'ssh-ed25519',
        fingerprint: SSH_FINGERPRINT,
      }),
      'activating',
    );
    const { desired } = authority;
    const paths = createSingleNodeDeploymentJournalPaths({
      dataRoot: SINGLE_NODE_DATA_ROOT,
      appId: desired.intent.appId,
      deploymentInstanceId: desired.deploymentInstanceId,
    });
    const { remoteArtifactPath, temporaryPath } =
      getSingleNodeRemoteArtifactPaths(desired, record.incarnationId);
    const { artifactId, byteDigest, size } = desired.artifact;
    const artifact = {
      artifactId,
      byteDigest,
      size,
      remotePath: remoteArtifactPath,
    };
    const staged = recordSingleNodeDeploymentArtifact(record, artifact);
    expect(validateSingleNodeDeploymentJournal(clone(staged))).toEqual(staged);
    for (const remotePath of [
      `${paths.applicationStatePath}/app-sea`,
      `${paths.controlPath}/app-sea`,
      temporaryPath,
      remoteArtifactPath.replace(
        artifactId,
        `waf1_${sha256Base64Url('other')}`,
      ),
    ]) {
      expect(() =>
        recordSingleNodeDeploymentArtifact(record, { ...artifact, remotePath }),
      ).toThrow(/exact managed artifact path/);
      const forged = clone(staged);
      forged.release.transition.target.artifact.remotePath = remotePath;
      expect(() =>
        validateSingleNodeDeploymentJournal(resealJournal(forged)),
      ).toThrow(/exact managed artifact path/);
    }
  });

  it('records pinned host, exact artifact, and durable activation monotonically', () => {
    let record = createProvisioned();
    record = recordSingleNodeDeploymentSshHost(record, {
      address: PUBLIC_IPV4,
      algorithm: 'ssh-ed25519',
      fingerprint: SSH_FINGERPRINT,
    });
    record = advanceSingleNodeDeploymentJournal(record, 'activating');
    const evidence = remoteActivationEvidence();
    record = recordSingleNodeDeploymentActivation(record, evidence);
    record = settleSingleNodeDeploymentReleaseTransition(record);
    record = advanceSingleNodeDeploymentJournal(record, 'active');

    expect(record.phase).toBe('active');
    expect(record.sshHost.address).toBe(PUBLIC_IPV4);
    expect(record.release.current.artifact.artifactId).toBe(
      authority.desired.artifact.artifactId,
    );
    expect(record.release.current.activation).toEqual(evidence);
    expect(record.release.current.activation.activationEvidenceId).toMatch(
      /^wsne1_[A-Za-z0-9_-]{43}$/u,
    );
    expect(record.release.current.artifact.remotePath).toBe(
      evidence.artifact.remotePath,
    );
    expect(getSingleNodeDeploymentCurrentRelease(record)).toEqual(
      record.release.current,
    );
    expect(getSingleNodeDeploymentEffectiveTargetRelease(record)).toEqual(
      record.release.current,
    );
    expect(getSingleNodeDeploymentEffectiveDesired(record)).toEqual(
      authority.desired,
    );
    expect(() =>
      recordSingleNodeDeploymentActivation(
        advanceSingleNodeDeploymentJournal(
          recordSingleNodeDeploymentSshHost(createProvisioned(), {
            address: PUBLIC_IPV4,
            algorithm: 'ssh-ed25519',
            fingerprint: SSH_FINGERPRINT,
          }),
          'activating',
        ),
        {
          desiredRevisionId: authority.desired.desiredRevisionId,
          artifactId: authority.desired.artifact.artifactId,
          serviceStatus: 'active',
        },
      ),
    ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentSshHost(
        advanceSingleNodeDeploymentJournal(createProvisioned(), 'activating'),
        {
          address: '192.0.2.99',
          algorithm: 'ssh-ed25519',
          fingerprint: SSH_FINGERPRINT,
        },
      ),
    ).toThrow(/provider-observed address/iu);
  });

  it('keeps current authoritative until an update settles and retains one rollback release', () => {
    let record = createProvisioned();
    record = recordSingleNodeDeploymentSshHost(record, {
      address: PUBLIC_IPV4,
      algorithm: 'ssh-ed25519',
      fingerprint: SSH_FINGERPRINT,
    });
    record = advanceSingleNodeDeploymentJournal(record, 'activating');
    record = recordSingleNodeDeploymentActivation(
      record,
      remoteActivationEvidence(),
    );
    record = settleSingleNodeDeploymentReleaseTransition(record);
    record = advanceSingleNodeDeploymentJournal(record, 'active');
    const installed = getSingleNodeDeploymentCurrentRelease(record);
    const updatedDesired = makeDesired(undefined, {
      variant: 'v2',
      nodeVersion: '24.14.0',
    });

    const prepared = prepareSingleNodeDeploymentReleaseUpdate(
      record,
      updatedDesired,
    );
    expect(getSingleNodeDeploymentCurrentRelease(prepared)).toEqual(installed);
    expect(getSingleNodeDeploymentEffectiveDesired(prepared)).toEqual(
      updatedDesired,
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(record, prepared),
    ).toEqual(prepared);
    expect(
      prepareSingleNodeDeploymentReleaseUpdate(prepared, updatedDesired),
    ).toEqual(prepared);

    const activated = recordSingleNodeDeploymentActivation(
      prepared,
      remoteActivationEvidence(updatedDesired),
    );
    expect(getSingleNodeDeploymentCurrentRelease(activated)).toEqual(installed);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(prepared, activated),
    ).toEqual(activated);

    const settled = settleSingleNodeDeploymentReleaseTransition(activated);
    expect(settled.release.transition).toBeNull();
    expect(settled.release.current.desired).toEqual(updatedDesired);
    expect(settled.release.rollback).toEqual(installed);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(activated, settled),
    ).toEqual(settled);
    expect(
      prepareSingleNodeDeploymentReleaseUpdate(settled, updatedDesired),
    ).toEqual(settled);
  });

  it('binds drain intent to the update through activation and excludes it from rollback', () => {
    const active = createActive();
    const desired = makeDesired(undefined, { variant: 'drained' });
    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      active,
      desired,
      true,
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(active, pending).release
        .transition.drain,
    ).toBe(true);
    expect(() =>
      prepareSingleNodeDeploymentReleaseUpdate(pending, desired),
    ).toThrow(/different release transition/);
    const activated = recordSingleNodeDeploymentActivation(
      pending,
      remoteActivationEvidence(desired),
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(pending, activated).release
        .transition.drain,
    ).toBe(true);
    const changed = structuredClone(activated);
    delete changed.release.transition.drain;
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(
        pending,
        resealJournal(changed),
      ),
    ).toThrow(/legal transition/);
    const upgraded = settleSingleNodeDeploymentReleaseTransition(activated);
    const reverse = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      `wlat_${sha256Base64Url('reverse')}`,
    );
    expect(() =>
      prepareSingleNodeDeploymentReleaseUpdate(
        reverse,
        active.release.current.desired,
        true,
      ),
    ).toThrow(/rollback is pending/);
    const tampered = structuredClone(reverse);
    tampered.release.transition.drain = true;
    expect(() =>
      validateSingleNodeDeploymentJournal(resealJournal(tampered)),
    ).toThrow(/opted-in update/);
  });

  it('abandons a failed update while preserving committed current and rollback releases', () => {
    let record = createActive();
    const secondDesired = makeDesired(undefined, {
      variant: 'v2',
      nodeVersion: '24.14.0',
    });
    record = prepareSingleNodeDeploymentReleaseUpdate(record, secondDesired);
    record = recordSingleNodeDeploymentActivation(
      record,
      remoteActivationEvidence(secondDesired),
    );
    record = settleSingleNodeDeploymentReleaseTransition(record);

    const current = record.release.current;
    const rollback = record.release.rollback;
    const thirdDesired = makeDesired(undefined, {
      variant: 'v3',
      nodeVersion: '24.15.0',
    });
    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      record,
      thirdDesired,
    );
    const abandoned = abandonSingleNodeDeploymentReleaseUpdate(pending);

    expect(abandoned.generation).toBe(pending.generation + 1);
    expect(abandoned.previousJournalId).toBe(pending.journalId);
    expect(abandoned.release).toEqual({
      current,
      rollback,
      transition: null,
    });
    expect(
      validateSingleNodeDeploymentJournalSuccessor(pending, abandoned),
    ).toEqual(abandoned);
  });

  it('rejects update abandonment for stable, install, and non-active journals', () => {
    const active = createActive();
    expect(() => abandonSingleNodeDeploymentReleaseUpdate(active)).toThrow(
      /active release update/iu,
    );

    let installing = recordSingleNodeDeploymentSshHost(createProvisioned(), {
      address: PUBLIC_IPV4,
      algorithm: 'ssh-ed25519',
      fingerprint: SSH_FINGERPRINT,
    });
    installing = advanceSingleNodeDeploymentJournal(installing, 'activating');
    expect(() => abandonSingleNodeDeploymentReleaseUpdate(installing)).toThrow(
      /active release update/iu,
    );

    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      active,
      makeDesired(undefined, { variant: 'v2' }),
    );
    const destroying = advanceSingleNodeDeploymentJournal(
      pending,
      'destroying',
    );
    expect(() => abandonSingleNodeDeploymentReleaseUpdate(destroying)).toThrow(
      /active release update/iu,
    );
  });

  it('rejects a resealed abandonment successor that tampers with rollback authority', () => {
    const active = createActive();
    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      active,
      makeDesired(undefined, { variant: 'v2' }),
    );
    const abandoned = abandonSingleNodeDeploymentReleaseUpdate(pending);
    const tampered = /** @type {any} */ (clone(abandoned));
    tampered.release.rollback = active.release.current;
    const resealed = resealJournal(tampered);

    expect(validateSingleNodeDeploymentJournal(resealed)).toEqual(resealed);
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(pending, resealed),
    ).toThrow(/incomplete release transition|legal transition/iu);
  });

  it('binds rollback to the retained target and exact request, preserving the recovery reserve', () => {
    const next = makeDesired(undefined, { variant: 'v2' });
    const upgraded = settleSingleNodeDeploymentReleaseTransition(
      recordSingleNodeDeploymentActivation(
        prepareSingleNodeDeploymentReleaseUpdate(createActive(), next),
        remoteActivationEvidence(next),
      ),
    );
    const requestId = `wlat_${sha256Base64Url('rollback')}`;
    const pending = prepareSingleNodeDeploymentReleaseRollback(
      upgraded,
      requestId,
    );
    const changed = /** @type {any} */ (clone(pending));
    changed.release.transition.target.desired = makeDesired(undefined, {
      variant: 'v3',
    });
    expect(() =>
      validateSingleNodeDeploymentJournal(resealJournal(changed)),
    ).toThrow(/exact retained/);
    const activated = recordSingleNodeDeploymentActivation(
      pending,
      upgraded.release.rollback.activation,
    );
    const tampered = /** @type {any} */ (clone(activated));
    tampered.release.rollbackRequestId = `wlat_${sha256Base64Url('another request')}`;
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(
        pending,
        resealJournal(tampered),
      ),
    ).toThrow();
    const full = /** @type {any} */ (clone(upgraded));
    full.generation =
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_RECORDS -
      SINGLE_NODE_DEPLOYMENT_JOURNAL_RECOVERY_RECORD_RESERVE -
      3;
    expect(() =>
      prepareSingleNodeDeploymentReleaseRollback(
        resealJournal(full),
        requestId,
      ),
    ).toThrow(SingleNodeDeploymentJournalRecoveryReserveError);
  });

  it('reserves final journal records without blocking repair or an in-flight update', () => {
    const active = createActive();
    const target = makeDesired(undefined, { variant: 'v2' });
    const firstRefusedGeneration =
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_RECORDS -
      SINGLE_NODE_DEPLOYMENT_JOURNAL_RECOVERY_RECORD_RESERVE -
      3;
    const lastAllowed = /** @type {any} */ (clone(active));
    lastAllowed.generation = firstRefusedGeneration - 1;
    lastAllowed.previousJournalId = active.journalId;
    expect(
      prepareSingleNodeDeploymentReleaseUpdate(
        resealJournal(lastAllowed),
        target,
      ),
    ).toMatchObject({ generation: firstRefusedGeneration });

    const nearCapacity = /** @type {any} */ (clone(active));
    nearCapacity.generation = firstRefusedGeneration;
    nearCapacity.previousJournalId = active.journalId;
    const stable = resealJournal(nearCapacity);

    expect(
      prepareSingleNodeDeploymentReleaseUpdate(
        stable,
        stable.release.current.desired,
      ),
    ).toEqual(stable);
    expect(() =>
      prepareSingleNodeDeploymentReleaseUpdate(stable, target),
    ).toThrow(SingleNodeDeploymentJournalRecoveryReserveError);

    const pending = prepareSingleNodeDeploymentReleaseUpdate(active, target);
    const latePending = /** @type {any} */ (clone(pending));
    latePending.generation =
      SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_RECORDS -
      SINGLE_NODE_DEPLOYMENT_JOURNAL_RECOVERY_RECORD_RESERVE;
    latePending.previousJournalId = pending.journalId;
    const resumable = resealJournal(latePending);
    expect(prepareSingleNodeDeploymentReleaseUpdate(resumable, target)).toEqual(
      resumable,
    );
    const activated = recordSingleNodeDeploymentActivation(
      resumable,
      remoteActivationEvidence(target),
    );
    expect(
      settleSingleNodeDeploymentReleaseTransition(activated),
    ).toMatchObject({
      generation: resumable.generation + 2,
      release: { transition: null },
    });
  });

  it('binds purge to the exact lifetime and preserves a legacy in-flight attempt without treating it as consent', () => {
    const active = createActive();
    const legacy = advanceSingleNodeDeploymentJournal(active, 'destroying');
    const fenced = prepareSingleNodeDeploymentDestruction(
      legacy,
      destroyAttempt(legacy, 'server'),
    );
    expect(() => authorizeSingleNodeDeploymentDestroy(fenced)).toThrow(
      '--confirm-data-loss',
    );
    expect(() =>
      authorizeSingleNodeDeploymentDestroy(
        fenced,
        createSingleNodeDeploymentIncarnationId(Buffer.alloc(32, 98)),
      ),
    ).toThrow('--confirm-data-loss');
    const confirmed = authorizeSingleNodeDeploymentDestroy(
      fenced,
      active.incarnationId,
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(fenced, confirmed),
    ).toEqual({
      ...fenced,
      generation: fenced.generation + 1,
      previousJournalId: fenced.journalId,
      journalId: confirmed.journalId,
      rootDiskPolicy: 'purge',
    });
    expect(authorizeSingleNodeDeploymentDestroy(clone(confirmed))).toEqual(
      confirmed,
    );
    expect(() =>
      authorizeSingleNodeDeploymentDestroy(confirmed, 'other'),
    ).toThrow('--confirm-data-loss');
  });

  it('rejects an out-of-phase, invalid, piggybacked or stripped purge policy even on resealed records', () => {
    const active = createActive();
    const legacy = advanceSingleNodeDeploymentJournal(active, 'destroying');
    const fenced = prepareSingleNodeDeploymentDestruction(
      legacy,
      destroyAttempt(legacy, 'server'),
    );
    expect(() =>
      validateSingleNodeDeploymentJournal(
        resealJournal({ ...active, rootDiskPolicy: 'purge' }),
      ),
    ).toThrow(/rootDiskPolicy/u);
    expect(() =>
      validateSingleNodeDeploymentJournal(
        resealJournal({ ...legacy, rootDiskPolicy: true }),
      ),
    ).toThrow(/rootDiskPolicy/u);
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(
        legacy,
        resealJournal({ ...fenced, rootDiskPolicy: 'purge' }),
      ),
    ).toThrow(/one legal transition/u);
    const confirmed = authorizeSingleNodeDeploymentDestroy(
      active,
      active.incarnationId,
    );
    const stripped = resealJournal({
      ...fenced,
      previousJournalId: confirmed.journalId,
    });
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(confirmed, stripped),
    ).toThrow(/one legal transition/u);
  });

  it('retains exact ordered destruction fences and deletion proof', () => {
    let record = advanceSingleNodeDeploymentJournal(
      createProvisioned(),
      'destroying',
    );
    expect(() =>
      prepareSingleNodeDeploymentDestruction(
        record,
        destroyAttempt(record, 'primaryIp'),
      ),
    ).toThrow(/server to be absent first/iu);
    expect(() =>
      recordSingleNodeDeploymentDeletion(
        record,
        deletionRecord(record, 'primaryIp'),
      ),
    ).toThrow(/server to be absent first/iu);

    const serverAttempt = destroyAttempt(record, 'server');
    record = prepareSingleNodeDeploymentDestruction(record, serverAttempt);
    expect(
      prepareSingleNodeDeploymentDestruction(record, serverAttempt),
    ).toEqual(record);
    expect(record.destroyAttempts[0]).toEqual({
      ...serverAttempt,
      attemptId: expect.stringMatching(/^wshda1_[A-Za-z0-9_-]{43}$/u),
    });
    expect(() =>
      prepareSingleNodeDeploymentDestruction(
        record,
        createHetznerDestructionAttempt(
          authority.providerIntent.intent,
          'server',
          999,
        ),
      ),
    ).toThrow(/conflicts/iu);

    const serverDeletion = deletionRecord(record, 'server');
    record = recordSingleNodeDeploymentDeletion(record, serverDeletion);
    expect(recordSingleNodeDeploymentDeletion(record, serverDeletion)).toEqual(
      record,
    );
    expect(record.deletionRecords[0]).toEqual({
      ...serverDeletion,
      deletionId: expect.stringMatching(/^wshdd1_[A-Za-z0-9_-]{43}$/u),
      destroyAttemptId: serverAttempt.attemptId,
    });
    expect(
      record.resources.find(
        (/** @type {Record<string, any>} */ resource) =>
          resource.role === 'server',
      )?.state,
    ).toBe('absent');
    expect(() =>
      recordSingleNodeDeploymentDeletion(
        record,
        createHetznerDeletionRecord(
          authority.providerIntent.intent,
          'server',
          13,
          null,
        ),
      ),
    ).toThrow(/destroy authority/iu);

    record = prepareSingleNodeDeploymentDestruction(
      record,
      destroyAttempt(record, 'primaryIp'),
    );
    record = recordSingleNodeDeploymentDeletion(
      record,
      deletionRecord(record, 'primaryIp'),
    );
    record = prepareSingleNodeDeploymentDestruction(
      record,
      destroyAttempt(record, 'firewall'),
    );
    record = recordSingleNodeDeploymentDeletion(
      record,
      deletionRecord(record, 'firewall'),
    );

    expect(getSingleNodeDeploymentDestructionRecoveryState(record)).toEqual({
      storedResourceIds: {
        server: 13,
        primaryIp: 12,
        firewall: 11,
      },
      storedDestroyAttempts: {
        server: record.destroyAttempts.find(
          (/** @type {Record<string, any>} */ entry) => entry.role === 'server',
        ),
        primaryIp: record.destroyAttempts.find(
          (/** @type {Record<string, any>} */ entry) =>
            entry.role === 'primaryIp',
        ),
        firewall: record.destroyAttempts.find(
          (/** @type {Record<string, any>} */ entry) =>
            entry.role === 'firewall',
        ),
      },
      storedDeletionRecords: {
        server: record.deletionRecords.find(
          (/** @type {Record<string, any>} */ entry) => entry.role === 'server',
        ),
        primaryIp: record.deletionRecords.find(
          (/** @type {Record<string, any>} */ entry) =>
            entry.role === 'primaryIp',
        ),
        firewall: record.deletionRecords.find(
          (/** @type {Record<string, any>} */ entry) =>
            entry.role === 'firewall',
        ),
      },
    });
    record = advanceSingleNodeDeploymentJournal(record, 'destroyed');
    expect(record.phase).toBe('destroyed');
  });

  it('treats never-created roles as absent during partial destruction', () => {
    let record = advanceSingleNodeDeploymentJournal(
      createInitial(),
      'provisioning',
    );
    record = completeRole(record, 'firewall', 11);
    record = completeRole(record, 'primaryIp', 12, PUBLIC_IPV4);
    record = advanceSingleNodeDeploymentJournal(record, 'destroying');
    const primaryDeletion = deletionRecord(record, 'primaryIp');
    expect(primaryDeletion.destroyAttemptId).toBeNull();
    record = recordSingleNodeDeploymentDeletion(record, primaryDeletion);
    expect(() =>
      recordSingleNodeDeploymentDeletion(
        record,
        deletionRecord(record, 'firewall'),
      ),
    ).not.toThrow();
    record = recordSingleNodeDeploymentDeletion(
      record,
      deletionRecord(record, 'firewall'),
    );
    record = advanceSingleNodeDeploymentJournal(record, 'destroyed');

    expect(record.phase).toBe('destroyed');
    expect(
      record.resources.every(
        (/** @type {Record<string, any>} */ resource) =>
          resource.state === 'absent',
      ),
    ).toBe(true);
    expect(
      getSingleNodeDeploymentDestructionRecoveryState(record),
    ).toMatchObject({
      storedResourceIds: {
        server: null,
        primaryIp: 12,
        firewall: 11,
      },
      storedDestroyAttempts: {
        server: null,
        primaryIp: null,
        firewall: null,
      },
    });
    expect(() =>
      recordSingleNodeDeploymentResource(record, {
        provider: 'hetzner',
        role: 'server',
        providerResourceId: 13,
        publicIpv4: PUBLIC_IPV4,
        state: 'present',
      }),
    ).toThrow(/this phase/iu);
  });

  it('rejects tampering, secret-like fields, and non-successor snapshots', () => {
    const initial = createInitial();
    const tampered = /** @type {any} */ (clone(initial));
    tampered.phase = 'active';
    expect(() => validateSingleNodeDeploymentJournal(tampered)).toThrow();

    const credentialBearing = /** @type {any} */ (clone(authority));
    credentialBearing.providerIntent.intent.credentials =
      'hcloud-secret-sentinel';
    expect(() =>
      createSingleNodeDeploymentJournal(credentialBearing),
    ).toThrow();

    const provisioning = advanceSingleNodeDeploymentJournal(
      initial,
      'provisioning',
    );
    const skipped = completeRole(provisioning, 'firewall', 11);
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(initial, skipped),
    ).toThrow(/generation|successor/iu);
  });
});

describe('single-node deployment journal AWS v3 contract', () => {
  it('round-trips exact AWS plan, scope, and incarnation authority while rejecting v2', () => {
    const initial = createSingleNodeDeploymentJournal(awsAuthority);

    expect(initial).toMatchObject({
      schemaVersion: 3,
      journalId: expect.stringMatching(/^wsnj3_[A-Za-z0-9_-]{43}$/u),
      phase: 'planned',
      providerIntent: {
        provider: 'aws',
        intent: {
          provisioningIntentId: expect.stringMatching(
            /^wsapi1_[A-Za-z0-9_-]{43}$/u,
          ),
          plan: {
            planId: awsAuthority.providerIntent.intent.plan.planId,
            providerSpec: {
              providerScope:
                awsAuthority.providerIntent.intent.plan.providerSpec
                  .providerScope,
            },
          },
        },
      },
    });
    expect(validateSingleNodeDeploymentJournal(clone(initial))).toEqual(
      initial,
    );

    const legacy = /** @type {any} */ (clone(initial));
    legacy.schemaVersion = 2;
    expect(() => validateSingleNodeDeploymentJournal(legacy)).toThrow(
      /unsupported schema/iu,
    );

    const wrongScope = /** @type {any} */ (clone(awsAuthority));
    wrongScope.providerIntent.intent.plan.providerSpec.providerScope.accountId =
      '999999999999';
    expect(() => createSingleNodeDeploymentJournal(wrongScope)).toThrow();
  });

  it('enforces AWS provider roles, canonical IDs, and instance-only address authority', () => {
    let record = advanceSingleNodeDeploymentJournal(
      createSingleNodeDeploymentJournal(awsAuthority),
      'provisioning',
    );

    expect(() =>
      completeSingleNodeDeploymentMutation(
        record,
        createAwsProvisionedResourceRecord(
          awsAuthority.providerIntent.intent,
          'securityGroup',
          AWS_SECURITY_GROUP_ID,
        ),
      ),
    ).toThrow(/not durably prepared/iu);
    expect(() =>
      createAwsProvisionedResourceRecord(
        awsAuthority.providerIntent.intent,
        'securityGroup',
        AWS_INSTANCE_ID,
      ),
    ).toThrow(/canonical securityGroup/iu);

    record = completeAwsRole(record, 'securityGroup', AWS_SECURITY_GROUP_ID);
    expect(() =>
      recordSingleNodeDeploymentResource(record, {
        ...record.resources[0],
        provider: 'hetzner',
      }),
    ).toThrow(/provider does not match/iu);
    expect(() =>
      recordSingleNodeDeploymentResource(record, {
        ...record.resources[0],
        publicIpv4: PUBLIC_IPV4,
      }),
    ).toThrow(/unsupported for this provider role/iu);

    record = prepareAwsCompute(record);
    record = completeAwsRole(record, 'instance', AWS_INSTANCE_ID, PUBLIC_IPV4);
    record = completeAwsRole(record, 'rootVolume', AWS_ROOT_VOLUME_ID);
    expect(() =>
      recordSingleNodeDeploymentResource(record, {
        ...record.resources.find(
          (/** @type {Record<string, any>} */ resource) =>
            resource.role === 'rootVolume',
        ),
        publicIpv4: PUBLIC_IPV4,
      }),
    ).toThrow(/unsupported for this provider role/iu);

    record = advanceSingleNodeDeploymentJournal(record, 'provisioned');
    record = recordSingleNodeDeploymentSshHost(record, {
      address: PUBLIC_IPV4,
      algorithm: 'ssh-ed25519',
      fingerprint: SSH_FINGERPRINT,
    });
    expect(record.sshHost.address).toBe(PUBLIC_IPV4);
    expect(getSingleNodeDeploymentProvisioningRecoveryState(record)).toEqual({
      storedResourceIds: {
        securityGroup: AWS_SECURITY_GROUP_ID,
        instance: AWS_INSTANCE_ID,
        rootVolume: AWS_ROOT_VOLUME_ID,
      },
      storedMutationAttempts: {
        securityGroup: createAwsProvisioningMutationAttempt(
          awsAuthority.providerIntent.intent,
          'securityGroup',
        ),
        instance: createAwsProvisioningMutationAttempt(
          awsAuthority.providerIntent.intent,
          'instance',
        ),
        rootVolume: createAwsProvisioningMutationAttempt(
          awsAuthority.providerIntent.intent,
          'rootVolume',
        ),
      },
    });
    expect(validateSingleNodeDeploymentJournal(clone(record))).toEqual(record);
  });

  it('persists the AWS instance and root-volume fences in one CAS generation', () => {
    const provisioning = advanceSingleNodeDeploymentJournal(
      createSingleNodeDeploymentJournal(awsAuthority),
      'provisioning',
    );
    const instance = createAwsProvisioningMutationAttempt(
      awsAuthority.providerIntent.intent,
      'instance',
    );
    const rootVolume = createAwsProvisioningMutationAttempt(
      awsAuthority.providerIntent.intent,
      'rootVolume',
    );
    expect(() =>
      prepareSingleNodeDeploymentMutation(provisioning, instance),
    ).toThrow(/fence the AWS instance and root volume atomically/iu);
    expect(() =>
      prepareSingleNodeDeploymentMutation(provisioning, rootVolume),
    ).toThrow(/fence the AWS instance and root volume atomically/iu);
    const prepared = prepareSingleNodeDeploymentMutations(provisioning, [
      rootVolume,
      instance,
    ]);

    expect(prepared.generation).toBe(provisioning.generation + 1);
    expect(
      prepared.mutationAttempts.map(
        (/** @type {Record<string, any>} */ attempt) => attempt.role,
      ),
    ).toEqual(['instance', 'rootVolume']);
    expect(
      prepareSingleNodeDeploymentMutations(prepared, [instance, rootVolume]),
    ).toEqual(prepared);
    expect(() =>
      prepareSingleNodeDeploymentMutations(provisioning, [instance, instance]),
    ).toThrow(/unique roles/iu);
    expect(() =>
      prepareSingleNodeDeploymentMutations(provisioning, []),
    ).toThrow(/nonempty and bounded/iu);

    const conflictingIntent = createAwsSingleNodeProvisioningIntent({
      plan: awsAuthority.providerIntent.intent.plan,
      incarnationId: createSingleNodeDeploymentIncarnationId(
        Buffer.alloc(32, 31),
      ),
      cloudInitDigest: awsAuthority.providerIntent.intent.cloudInitDigest,
    });
    expect(() =>
      prepareSingleNodeDeploymentMutations(prepared, [
        createAwsProvisioningMutationAttempt(conflictingIntent, 'instance'),
      ]),
    ).toThrow(/immutable authority/iu);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(provisioning, prepared),
    ).toEqual(prepared);
  });

  it('keeps unpaired EC2 IDs monotone without granting create or delete authority', () => {
    const group = completeAwsRole(
      advanceSingleNodeDeploymentJournal(
        createSingleNodeDeploymentJournal(awsAuthority),
        'provisioning',
      ),
      'securityGroup',
      AWS_SECURITY_GROUP_ID,
    );
    const first = recordSingleNodeDeploymentAwsUntrackedIds(group, [
      AWS_ROOT_VOLUME_ID,
    ]);
    const both = recordSingleNodeDeploymentAwsUntrackedIds(first, [
      AWS_INSTANCE_ID,
    ]);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(group, clone(first)),
    ).toEqual(first);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(first, clone(both)),
    ).toEqual(both);
    expect(both.awsUntrackedIds).toEqual([AWS_INSTANCE_ID, AWS_ROOT_VOLUME_ID]);
    expect(both.mutationAttempts).toEqual(group.mutationAttempts);
    expect(both.resources).toEqual(group.resources);
    expect(() => prepareAwsCompute(both)).toThrow();
    const ids = Array.from(
      { length: 129 },
      (_, index) => `i-${index.toString(16).padStart(17, '0')}`,
    );
    expect(() =>
      recordSingleNodeDeploymentAwsUntrackedIds(group, ids),
    ).toThrow();
    const saturated = recordSingleNodeDeploymentAwsUntrackedIds(
      first,
      ids.slice(0, 128),
    );
    expect(saturated.awsUntrackedIds).toHaveLength(128);
    expect(saturated.awsUntrackedIds).toContain(AWS_ROOT_VOLUME_ID);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(first, clone(saturated)),
    ).toEqual(saturated);
    expect(() =>
      recordSingleNodeDeploymentAwsUntrackedIds(
        createSingleNodeDeploymentJournal(awsAuthority),
        [AWS_INSTANCE_ID],
      ),
    ).toThrow();
    expect(
      recordSingleNodeDeploymentAwsUntrackedIds(both, [AWS_ROOT_VOLUME_ID]),
    ).toEqual(both);
    const destroying = advanceSingleNodeDeploymentJournal(both, 'destroying');
    expect(
      getSingleNodeDeploymentDestructionRecoveryState(destroying)
        .storedResourceIds,
    ).toEqual({
      instance: null,
      rootVolume: null,
      securityGroup: AWS_SECURITY_GROUP_ID,
    });
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(
        both,
        resealJournal({ ...destroying, awsUntrackedIds: [AWS_INSTANCE_ID] }),
      ),
    ).toThrow();
    for (const invalid of [
      [],
      [AWS_SECURITY_GROUP_ID],
      [AWS_INSTANCE_ID, AWS_INSTANCE_ID],
      [AWS_ROOT_VOLUME_ID, AWS_INSTANCE_ID],
      ['untrusted'],
      [null],
    ])
      expect(() =>
        recordSingleNodeDeploymentAwsUntrackedIds(group, invalid),
      ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentAwsUntrackedIds(
        advanceSingleNodeDeploymentJournal(
          createSingleNodeDeploymentJournal(authority),
          'provisioning',
        ),
        [AWS_INSTANCE_ID],
      ),
    ).toThrow();
  });

  it('binds verification to the already observed instance and keeps legacy observations unverified', () => {
    const group = completeAwsRole(
      advanceSingleNodeDeploymentJournal(
        createSingleNodeDeploymentJournal(awsAuthority),
        'provisioning',
      ),
      'securityGroup',
      AWS_SECURITY_GROUP_ID,
    );
    const prepared = prepareAwsCompute(group);
    const partial = recordSingleNodeDeploymentAwsComputeObservation(prepared, {
      instanceId: AWS_INSTANCE_ID,
      rootVolumeId: null,
    });
    const legacy = validateSingleNodeDeploymentJournalSuccessor(
      prepared,
      clone(partial),
    );
    expect(
      getSingleNodeDeploymentMutationAttempt(legacy, 'instance'),
    ).not.toHaveProperty('verifiedInstanceId');
    expect(() =>
      recordSingleNodeDeploymentAwsVerifiedInstance(prepared, AWS_INSTANCE_ID),
    ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentAwsVerifiedInstance(
        legacy,
        'i-11111111111111111',
      ),
    ).toThrow();
    const verified = recordSingleNodeDeploymentAwsVerifiedInstance(
      legacy,
      AWS_INSTANCE_ID,
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(legacy, clone(verified)),
    ).toEqual(verified);
    expect(
      recordSingleNodeDeploymentAwsVerifiedInstance(verified, AWS_INSTANCE_ID),
    ).toEqual(verified);
    expect(
      getSingleNodeDeploymentProvisioningRecoveryState(verified)
        .storedResourceIds.instance,
    ).toBeNull();
    expect(() =>
      completeAwsRole(verified, 'instance', 'i-11111111111111111'),
    ).toThrow();
    const destroying = advanceSingleNodeDeploymentJournal(
      verified,
      'destroying',
    );
    expect(() =>
      validateSingleNodeDeploymentJournalSuccessor(
        verified,
        resealJournal({
          ...destroying,
          mutationAttempts: legacy.mutationAttempts,
        }),
      ),
    ).toThrow();
    const known = completeAwsRole(verified, 'instance', AWS_INSTANCE_ID);
    expect(
      getSingleNodeDeploymentMutationAttempt(
        validateSingleNodeDeploymentJournalSuccessor(verified, known),
        'instance',
      ),
    ).not.toHaveProperty('verifiedInstanceId');
    expect(() =>
      recordSingleNodeDeploymentAwsVerifiedInstance(known, AWS_INSTANCE_ID),
    ).toThrow();
  });

  it('only strengthens partial AWS launch evidence without granting resource authority', () => {
    const group = completeAwsRole(
      advanceSingleNodeDeploymentJournal(
        createSingleNodeDeploymentJournal(awsAuthority),
        'provisioning',
      ),
      'securityGroup',
      AWS_SECURITY_GROUP_ID,
    );
    const prepared = prepareAwsCompute(group);
    const disk = { instanceId: null, rootVolumeId: AWS_ROOT_VOLUME_ID };
    const pair = { ...disk, instanceId: AWS_INSTANCE_ID };
    const partial = recordSingleNodeDeploymentAwsComputeObservation(
      prepared,
      disk,
    );
    const both = recordSingleNodeDeploymentAwsComputeObservation(partial, pair);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(prepared, clone(partial)),
    ).toEqual(partial);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(partial, clone(both)),
    ).toEqual(both);
    expect(recordSingleNodeDeploymentAwsComputeObservation(both, pair)).toEqual(
      both,
    );
    expect(
      getSingleNodeDeploymentProvisioningRecoveryState(both).storedResourceIds,
    ).toEqual({
      securityGroup: AWS_SECURITY_GROUP_ID,
      instance: null,
      rootVolume: null,
    });
    expect(() =>
      recordSingleNodeDeploymentAwsComputeObservation(group, pair),
    ).toThrow();
    for (const invalid of [
      disk,
      { ...pair, rootVolumeId: null },
      { ...pair, instanceId: 'i-11111111111111111' },
      { ...pair, rootVolumeId: 'vol-11111111111111111' },
      { ...pair, extra: true },
    ])
      expect(() =>
        recordSingleNodeDeploymentAwsComputeObservation(both, invalid),
      ).toThrow();
    expect(() =>
      rejectSingleNodeDeploymentMutation(
        both,
        getSingleNodeDeploymentMutationAttempt(both, 'instance')?.evidence,
      ),
    ).toThrow();
    expect(() =>
      completeAwsRole(both, 'instance', 'i-11111111111111111'),
    ).toThrow();
    expect(() =>
      completeAwsRole(both, 'rootVolume', AWS_ROOT_VOLUME_ID),
    ).toThrow();
    const known = completeAwsRole(both, 'instance', AWS_INSTANCE_ID);
    expect(() =>
      completeAwsRole(known, 'rootVolume', 'vol-11111111111111111'),
    ).toThrow();
    const completed = completeAwsRole(known, 'rootVolume', AWS_ROOT_VOLUME_ID);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(known, completed),
    ).toEqual(completed);
    expect(
      getSingleNodeDeploymentMutationAttempt(completed, 'rootVolume'),
    ).not.toHaveProperty('observedCompute');
    const destroying = advanceSingleNodeDeploymentJournal(known, 'destroying');
    const absent = recordSingleNodeDeploymentAbsentAwsRootVolume(
      destroying,
      getSingleNodeDeploymentMutationAttempt(destroying, 'rootVolume')
        ?.evidence,
    );
    expect(
      getSingleNodeDeploymentMutationAttempt(
        validateSingleNodeDeploymentJournalSuccessor(destroying, absent),
        'rootVolume',
      ),
    ).toMatchObject({
      state: 'absent',
      providerResourceId: null,
      observedCompute: pair,
    });
  });

  it('can reject only an unresolved AWS launch as one CAS transition', () => {
    const group = completeAwsRole(
      advanceSingleNodeDeploymentJournal(
        createSingleNodeDeploymentJournal(awsAuthority),
        'provisioning',
      ),
      'securityGroup',
      AWS_SECURITY_GROUP_ID,
    );
    const prepared = prepareAwsCompute(group);
    const { instance, rootVolume } =
      getSingleNodeDeploymentProvisioningRecoveryState(
        prepared,
      ).storedMutationAttempts;
    const rejected = rejectSingleNodeDeploymentMutation(prepared, instance);
    expect(
      validateSingleNodeDeploymentJournalSuccessor(prepared, clone(rejected)),
    ).toEqual(rejected);
    expect(rejected.generation).toBe(prepared.generation + 1);
    expect(rejected.mutationAttempts).toEqual(group.mutationAttempts);
    expect(rejected.resources).toEqual(group.resources);
    expect(prepareAwsCompute(rejected).mutationAttempts).toEqual(
      prepared.mutationAttempts,
    );
    expect(() =>
      rejectSingleNodeDeploymentMutation(prepared, rootVolume),
    ).toThrow();
    expect(() =>
      rejectSingleNodeDeploymentMutation(
        completeAwsRole(prepared, 'instance', AWS_INSTANCE_ID),
        instance,
      ),
    ).toThrow();
    expect(() =>
      rejectSingleNodeDeploymentMutation(
        completeAwsRole(prepared, 'rootVolume', AWS_ROOT_VOLUME_ID),
        instance,
      ),
    ).toThrow();
    expect(() =>
      rejectSingleNodeDeploymentMutation(
        advanceSingleNodeDeploymentJournal(prepared, 'destroying'),
        instance,
      ),
    ).toThrow();
  });

  it('permits a missing root only for a known AWS instance during destruction and never grants a volume ID', () => {
    const group = completeAwsRole(
      advanceSingleNodeDeploymentJournal(
        createSingleNodeDeploymentJournal(awsAuthority),
        'provisioning',
      ),
      'securityGroup',
      AWS_SECURITY_GROUP_ID,
    );
    const prepared = prepareAwsCompute(group);
    const { instance, rootVolume } =
      getSingleNodeDeploymentProvisioningRecoveryState(
        prepared,
      ).storedMutationAttempts;
    const known = completeAwsRole(prepared, 'instance', AWS_INSTANCE_ID);
    const destroying = advanceSingleNodeDeploymentJournal(known, 'destroying');
    expect(() =>
      recordSingleNodeDeploymentAbsentAwsRootVolume(known, rootVolume),
    ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentAbsentAwsRootVolume(
        advanceSingleNodeDeploymentJournal(prepared, 'destroying'),
        rootVolume,
      ),
    ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentAbsentAwsRootVolume(destroying, instance),
    ).toThrow();
    const absent = recordSingleNodeDeploymentAbsentAwsRootVolume(
      destroying,
      rootVolume,
    );
    expect(
      validateSingleNodeDeploymentJournalSuccessor(destroying, clone(absent)),
    ).toEqual(absent);
    expect(absent.resources).toEqual(known.resources);
    expect(() =>
      completeAwsRole(absent, 'rootVolume', AWS_ROOT_VOLUME_ID),
    ).toThrow();
    expect(() =>
      recordSingleNodeDeploymentAbsentAwsRootVolume(absent, rootVolume),
    ).toThrow();
    expect(() =>
      advanceSingleNodeDeploymentJournal(absent, 'destroyed'),
    ).toThrow();
  });

  it('orders AWS destruction instance, root volume, then security group', () => {
    let record = advanceSingleNodeDeploymentJournal(
      createAwsProvisioned(),
      'destroying',
    );
    /** @param {string} role @param {string} id */
    const attemptFor = (role, id) =>
      createAwsDestructionAttempt(awsAuthority.providerIntent.intent, role, id);
    /** @param {string} role @param {string} id */
    const deleteFor = (role, id) => {
      const attempt =
        record.destroyAttempts.find(
          (/** @type {Record<string, any>} */ entry) => entry.role === role,
        ) ?? null;
      return createAwsDeletionRecord(
        awsAuthority.providerIntent.intent,
        role,
        id,
        attempt,
      );
    };

    expect(() =>
      prepareSingleNodeDeploymentDestruction(
        record,
        attemptFor('rootVolume', AWS_ROOT_VOLUME_ID),
      ),
    ).toThrow(/instance to be absent first/iu);
    expect(() =>
      prepareSingleNodeDeploymentDestruction(
        record,
        attemptFor('securityGroup', AWS_SECURITY_GROUP_ID),
      ),
    ).toThrow(/instance and root volume/iu);

    record = prepareSingleNodeDeploymentDestruction(
      record,
      attemptFor('instance', AWS_INSTANCE_ID),
    );
    record = recordSingleNodeDeploymentDeletion(
      record,
      deleteFor('instance', AWS_INSTANCE_ID),
    );
    record = prepareSingleNodeDeploymentDestruction(
      record,
      attemptFor('rootVolume', AWS_ROOT_VOLUME_ID),
    );
    record = recordSingleNodeDeploymentDeletion(
      record,
      deleteFor('rootVolume', AWS_ROOT_VOLUME_ID),
    );
    record = prepareSingleNodeDeploymentDestruction(
      record,
      attemptFor('securityGroup', AWS_SECURITY_GROUP_ID),
    );
    record = recordSingleNodeDeploymentDeletion(
      record,
      deleteFor('securityGroup', AWS_SECURITY_GROUP_ID),
    );

    expect(
      record.destroyAttempts.map(
        (/** @type {Record<string, any>} */ attempt) => attempt.role,
      ),
    ).toEqual(['instance', 'rootVolume', 'securityGroup']);
    expect(
      record.deletionRecords.map(
        (/** @type {Record<string, any>} */ deletion) => deletion.role,
      ),
    ).toEqual(['instance', 'rootVolume', 'securityGroup']);
    expect(
      getSingleNodeDeploymentDestructionRecoveryState(record),
    ).toMatchObject({
      storedResourceIds: {
        instance: AWS_INSTANCE_ID,
        rootVolume: AWS_ROOT_VOLUME_ID,
        securityGroup: AWS_SECURITY_GROUP_ID,
      },
    });
    record = advanceSingleNodeDeploymentJournal(record, 'destroyed');
    expect(record.phase).toBe('destroyed');
  });

  it('retains AWS content integrity and rejects stale CAS publication', async () => {
    const { store } = await makeStore(awsAuthority);
    const initial = await store.initialize(awsAuthority);
    const provisioning = advanceSingleNodeDeploymentJournal(
      initial,
      'provisioning',
    );
    await store.commit(commitRequest(initial, provisioning));

    const tampered = /** @type {any} */ (clone(provisioning));
    tampered.providerIntent.intent.incarnationId =
      authority.providerIntent.intent.incarnationId;
    expect(() => validateSingleNodeDeploymentJournal(tampered)).toThrow();
    await expect(
      store.commit(
        commitRequest(
          initial,
          advanceSingleNodeDeploymentJournal(initial, 'destroying'),
        ),
      ),
    ).rejects.toBeInstanceOf(SingleNodeDeploymentJournalConflictError);
  });
});

describe('single-node deployment journal persistence', () => {
  it('prepares private storage without publishing deployment authority', async () => {
    const { store } = await makeStore();

    await store.prepareStorage();
    await store.prepareStorage();

    expect(await store.read()).toBeNull();
    expect(await readdir(store.paths.journalRoot)).toEqual([]);
    for (const directory of store.paths.directories) {
      const stats = await lstat(directory);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.mode & 0o777).toBe(0o700);
    }
  });

  it('accepts a non-writable 0755 shared root while keeping journal-owned paths private', async () => {
    const { store, dataRoot } = await makeStore();
    await mkdir(dataRoot, { mode: 0o755 });
    // The shared-root precondition must also hold under a private 0077 umask.
    await chmod(dataRoot, 0o755);

    await store.prepareStorage();

    expect((await lstat(dataRoot)).mode & 0o777).toBe(0o755);
    for (const directory of store.paths.privateDirectories) {
      expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    }
    expect(await readdir(store.paths.journalRoot)).toEqual([]);
    expect(await store.initialize(authority)).toMatchObject({
      generation: 0,
      phase: 'planned',
    });
  });

  it('uses stable app storage, exact private modes, canonical generations, and durable readback', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const provisioning = advanceSingleNodeDeploymentJournal(
      initial,
      'provisioning',
    );
    const committed = await store.commit(commitRequest(initial, provisioning));

    expect(store.paths.deploymentsRoot).toMatch(
      /single-node-deployments\/v3$/u,
    );
    expect(await store.read()).toEqual(committed);
    expect(await readdir(store.paths.journalRoot)).toEqual([
      'journal-0000000000000000.json',
      'journal-0000000000000001.json',
    ]);
    expect((await lstat(store.paths.dataRoot)).mode & 0o777).toBe(0o700);
    expect((await lstat(store.paths.deploymentRoot)).mode & 0o777).toBe(0o700);
    expect(
      (
        await lstat(
          join(store.paths.journalRoot, 'journal-0000000000000000.json'),
        )
      ).mode & 0o777,
    ).toBe(0o600);
    const encoded = await readFile(
      join(store.paths.journalRoot, 'journal-0000000000000001.json'),
      'utf8',
    );
    expect(encoded.endsWith('\n')).toBe(true);
    expect(JSON.parse(encoded)).toEqual(committed);
    expect(await store.initialize(authority)).toEqual(committed);
  });

  it.each(['read', 'commit'])(
    'rechecks changed on-disk history during %s after a successful read',
    async (operation) => {
      const { store } = await makeStore();
      const initial = await store.initialize(authority);
      await store.commit(
        commitRequest(
          initial,
          advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
        ),
      );
      const current = await store.read();
      const next = advanceSingleNodeDeploymentJournal(current, 'destroying');
      const currentPath = join(
        store.paths.journalRoot,
        'journal-0000000000000001.json',
      );
      const currentBytes = await readFile(currentPath, 'utf8');
      const changedInitial = resealJournal({ ...initial, phase: 'destroying' });
      expect(validateSingleNodeDeploymentJournal(changedInitial)).toEqual(
        changedInitial,
      );
      await writeFile(
        join(store.paths.journalRoot, 'journal-0000000000000000.json'),
        `${JSON.stringify(changedInitial)}\n`,
        { mode: 0o600 },
      );

      await expect(
        operation === 'read'
          ? store.read()
          : store.commit(commitRequest(current, next)),
      ).rejects.toBeInstanceOf(SingleNodeDeploymentJournalInvalidError);
      expect(await readFile(currentPath, 'utf8')).toBe(currentBytes);
      expect(await readdir(store.paths.journalRoot)).toEqual([
        'journal-0000000000000000.json',
        'journal-0000000000000001.json',
      ]);
    },
  );

  it('retains an unresolved pre-POST fence across restart', async () => {
    const { store, dataRoot } = await makeStore();
    const initial = await store.initialize(authority);
    const provisioning = await store.commit(
      commitRequest(
        initial,
        advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
      ),
    );
    const prepared = await store.commit(
      commitRequest(
        provisioning,
        prepareSingleNodeDeploymentMutation(
          provisioning,
          providerAttempt('primaryIp'),
        ),
      ),
    );
    const reopened = createSingleNodeDeploymentJournalStore({
      appId: authority.desired.intent.appId,
      deploymentInstanceId: authority.desired.deploymentInstanceId,
      dataRoot,
    });
    const recovered = await reopened.read();

    expect(recovered).toEqual(prepared);
    expect(
      getSingleNodeDeploymentMutationAttempt(recovered, 'primaryIp'),
    ).toMatchObject({
      state: 'prepared',
      providerResourceId: null,
    });
    expect(
      prepareSingleNodeDeploymentMutation(
        recovered,
        providerAttempt('primaryIp'),
      ),
    ).toEqual(recovered);
  });

  it('serializes and replays atomic destruction evidence across restart', async () => {
    const { store, dataRoot } = await makeStore();
    let record = await store.initialize(authority);
    let next = advanceSingleNodeDeploymentJournal(record, 'provisioning');
    record = await store.commit(commitRequest(record, next));
    next = prepareSingleNodeDeploymentMutation(
      record,
      providerAttempt('server'),
    );
    record = await store.commit(commitRequest(record, next));
    next = completeSingleNodeDeploymentMutation(
      record,
      providerResource('server', 13),
    );
    record = await store.commit(commitRequest(record, next));
    next = authorizeSingleNodeDeploymentDestroy(record, record.incarnationId);
    record = await store.commit(commitRequest(record, next));
    next = prepareSingleNodeDeploymentDestruction(
      record,
      destroyAttempt(record, 'server'),
    );
    record = await store.commit(commitRequest(record, next));
    next = recordSingleNodeDeploymentDeletion(
      record,
      deletionRecord(record, 'server'),
    );
    record = await store.commit(commitRequest(record, next));

    const reopened = createSingleNodeDeploymentJournalStore({
      appId: authority.desired.intent.appId,
      deploymentInstanceId: authority.desired.deploymentInstanceId,
      dataRoot,
    });
    const recovered = await reopened.read();

    expect(recovered).toEqual(record);
    expect(recovered.rootDiskPolicy).toBe('purge');
    expect(authorizeSingleNodeDeploymentDestroy(recovered)).toEqual(recovered);
    expect(getSingleNodeDeploymentDestructionRecoveryState(recovered)).toEqual({
      storedResourceIds: {
        server: 13,
        primaryIp: null,
        firewall: null,
      },
      storedDestroyAttempts: {
        server: recovered.destroyAttempts[0],
        primaryIp: null,
        firewall: null,
      },
      storedDeletionRecords: {
        server: recovered.deletionRecords[0],
        primaryIp: null,
        firewall: null,
      },
    });
    expect(recovered.resources).toEqual([
      {
        provider: 'hetzner',
        role: 'server',
        providerResourceId: 13,
        publicIpv4: null,
        state: 'absent',
      },
    ]);
  }, 15_000);

  it('allows exactly one competing writer to claim a generation', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const provisioning = await store.commit(
      commitRequest(
        initial,
        advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
      ),
    );
    const firewall = prepareSingleNodeDeploymentMutation(
      provisioning,
      providerAttempt('firewall'),
    );
    const primaryIp = prepareSingleNodeDeploymentMutation(
      provisioning,
      providerAttempt('primaryIp'),
    );
    const results = await Promise.allSettled([
      store.commit(commitRequest(provisioning, firewall)),
      store.commit(commitRequest(provisioning, primaryIp)),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejection = results.find((result) => result.status === 'rejected');
    expect(rejection?.reason).toBeInstanceOf(
      SingleNodeDeploymentJournalConflictError,
    );
    expect((await store.read()).generation).toBe(provisioning.generation + 1);
  });

  it.each(['initialize', 'commit'])(
    'protects a paused %s temp until its generation is claimed, then settles it as a conflict',
    async (operation) => {
      const { store, dataRoot } = await makeStore();
      const other = createSingleNodeDeploymentJournalStore({
        appId: authority.desired.intent.appId,
        deploymentInstanceId: authority.desired.deploymentInstanceId,
        dataRoot,
      });
      const initial =
        operation === 'commit' ? await store.initialize(authority) : null;
      const winner = initial
        ? advanceSingleNodeDeploymentJournal(initial, 'provisioning')
        : createSingleNodeDeploymentJournal(authority);
      const competing = await makeAuthority(42);
      jest.spyOn(fs, 'link').mockImplementationOnce(async (source, target) => {
        const pending = await lstat(source, { bigint: true });
        expect(await other.read()).toEqual(initial);
        if (initial) await other.commit(commitRequest(initial, winner));
        else await other.initialize(authority);
        // The winner scanned with cleanup enabled before claiming.
        expect((await lstat(source, { bigint: true })).ino).toBe(pending.ino);
        // The next writer may reap the temp now that it can never publish.
        expect(await other.initialize(authority)).toEqual(winner);
        await expect(lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
        return link(source, target);
      });
      const attempt = initial
        ? store.commit(
            commitRequest(
              initial,
              advanceSingleNodeDeploymentJournal(initial, 'destroying'),
            ),
          )
        : store.initialize(competing);
      await expect(attempt).rejects.toBeInstanceOf(
        SingleNodeDeploymentJournalConflictError,
      );
      expect(await store.read()).toEqual(winner);
      expect(await readdir(store.paths.journalRoot)).toHaveLength(
        winner.generation + 1,
      );
    },
  );

  it('settles a writer reaped before it can inspect its own temp as a conflict', async () => {
    const { store } = await makeStore();
    const competing = await makeAuthority(42);
    const openings = jest.spyOn(fs, 'open');
    openings.mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (!String(args[0]).endsWith('.tmp')) return handle;
      openings.mockImplementation(open);
      await store.initialize(authority);
      await store.initialize(authority);
      expect((await handle.stat()).nlink).toBe(0);
      return handle;
    });
    await expect(store.initialize(competing)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalConflictError,
    );
    expect(await store.read()).toEqual(
      createSingleNodeDeploymentJournal(authority),
    );
  });

  it('publishes once even when another writer reaps the linked temp first', async () => {
    const { store } = await makeStore();
    const initial = createSingleNodeDeploymentJournal(authority);
    const remove = jest
      .spyOn(fs, 'unlink')
      .mockImplementationOnce(async (source) => {
        expect((await lstat(source)).nlink).toBe(2);
        expect(await store.read()).toEqual(initial);
        expect(await store.initialize(authority)).toEqual(initial);
        await unlink(source);
      });
    await expect(store.initialize(authority)).resolves.toEqual(initial);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await readdir(store.paths.journalRoot)).toEqual([
      'journal-0000000000000000.json',
    ]);
  });

  it.each(['read', 'initialize'])(
    'tolerates removal of a listed temp before %s can stat it',
    async (operation) => {
      const { store } = await makeStore();
      const initial = await store.initialize(authority);
      const root = store.paths.journalRoot;
      const temp = join(root, `${TEMP_PREFIX}.tmp`);
      await link(join(root, 'journal-0000000000000000.json'), temp);
      const realLstat = fs.lstat;
      jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
        if (file === temp) await unlink(temp);
        return realLstat(file, options);
      });
      const result =
        operation === 'read'
          ? await store.read()
          : await store.initialize(authority);
      expect(result).toEqual(initial);
      expect(await readdir(root)).toEqual(['journal-0000000000000000.json']);
    },
  );

  it('skips a spent link removed after inspection but before the reaper rechecks it', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const root = store.paths.journalRoot;
    const record = join(root, 'journal-0000000000000000.json');
    const temp = join(root, `${TEMP_PREFIX}.tmp`);
    await link(record, temp);

    let inspections = 0;
    const cleanup = jest.spyOn(fs, 'unlink');
    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      // The first scan authenticates the alias. Its publisher then finishes
      // cleanup just as this writer revalidates the name after reading the chain.
      if (file === temp && ++inspections === 2) await unlink(temp);
      return lstat(file, options);
    });
    await expect(store.initialize(authority)).resolves.toEqual(initial);
    expect(inspections).toBe(2);
    expect(cleanup).not.toHaveBeenCalledWith(temp);
    expect((await lstat(record)).nlink).toBe(1);
  });

  it('treats a temp stat that raced its unlink as gone', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const root = store.paths.journalRoot;
    const temp = join(root, `${TEMP_PREFIX}.tmp`);
    await writeFile(temp, 'partial', { mode: 0o600 });
    const realLstat = fs.lstat;
    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const stats = await realLstat(file, options);
      if (file !== temp) return stats;
      // Kernels can resolve the name, lose the last link, then report zero.
      await unlink(temp);
      return Object.assign(stats, { nlink: 0n });
    });
    expect(await store.read()).toEqual(initial);
  });

  it.each(['before open', 'during read'])(
    'authenticates a publication whose temporary link changes %s',
    async (boundary) => {
      const { store } = await makeStore();
      const initial = await store.initialize(authority);
      const root = store.paths.journalRoot;
      const record = join(root, 'journal-0000000000000000.json');
      const temp = join(root, `${TEMP_PREFIX}.tmp`);
      if (boundary === 'during read') await link(record, temp);
      const opening = jest
        .spyOn(fs, 'open')
        .mockImplementationOnce(async (...args) => {
          expect(args[0]).toBe(record);
          if (boundary === 'before open') await link(record, temp);
          const handle = await open(...args);
          if (boundary === 'during read') {
            const before = await handle.stat({ bigint: true });
            jest.spyOn(handle, 'stat').mockImplementationOnce(async () => {
              await unlink(temp);
              return before;
            });
          }
          return handle;
        });
      expect(await store.read()).toEqual(initial);
      expect(opening).toHaveBeenCalledTimes(1);
      expect((await lstat(record)).nlink).toBe(
        boundary === 'during read' ? 1 : 2,
      );
    },
  );

  it('reaps only spent temps and tolerates competing cleanup', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const root = store.paths.journalRoot;
    const stage = (
      /** @type {number} */ generation,
      /** @type {string} */ id,
    ) =>
      join(
        root,
        `.journal-${String(generation).padStart(16, '0')}-${id}0000000-0000-4000-8000-000000000000.tmp`,
      );
    const superseded = stage(0, '1');
    const raced = stage(0, '2');
    const pending = stage(1, '3');
    for (const temp of [superseded, raced, pending])
      await writeFile(temp, 'partial', { mode: 0o600 });
    expect(await store.read()).toEqual(initial);
    expect(await readdir(root)).toHaveLength(4);
    const realUnlink = fs.unlink;
    jest.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (file === raced) await realUnlink(file);
      await realUnlink(file);
    });
    // An interrupted writer looks like a paused one until someone publishes.
    const provisioning = await store.commit(
      commitRequest(
        initial,
        advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
      ),
    );
    expect(await readFile(pending, 'utf8')).toBe('partial');
    expect(await readdir(root)).toHaveLength(3);
    expect(await store.initialize(authority)).toEqual(provisioning);
    expect(await readdir(root)).toEqual([
      'journal-0000000000000000.json',
      'journal-0000000000000001.json',
    ]);
  });

  it.each(['EIO', 'ENOENT'])(
    'preserves a genuine %s from link without a winner',
    async (code) => {
      const { store } = await makeStore();
      const failure = Object.assign(new Error(), { code });
      jest.spyOn(fs, 'link').mockRejectedValueOnce(failure);
      await expect(store.initialize(authority)).rejects.toBe(failure);
      expect(await readdir(store.paths.journalRoot)).toEqual([]);
    },
  );

  it('reports lost source as conflict only after authenticating the winning generation', async () => {
    const { store } = await makeStore();
    const competing = await makeAuthority(42);
    jest.spyOn(fs, 'link').mockImplementationOnce(async (source) => {
      await store.initialize(authority);
      await unlink(source);
      throw Object.assign(new Error(), { code: 'ENOENT' });
    });
    await expect(store.initialize(competing)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalConflictError,
    );
    expect(await store.read()).toEqual(
      createSingleNodeDeploymentJournal(authority),
    );
  });

  it('keeps a committed publication successful when its temp cannot be removed', async () => {
    const { store } = await makeStore();
    const failure = Object.assign(new Error(), { code: 'EIO' });
    jest.spyOn(fs, 'unlink').mockRejectedValueOnce(failure);
    const initial = createSingleNodeDeploymentJournal(authority);
    expect(await store.initialize(authority)).toEqual(initial);
    expect(await readdir(store.paths.journalRoot)).toHaveLength(2);
    expect(await store.read()).toEqual(initial);
    // The same process can reap its own leftover on the next write.
    expect(await store.initialize(authority)).toEqual(initial);
    expect(await readdir(store.paths.journalRoot)).toEqual([
      'journal-0000000000000000.json',
    ]);
  });

  it('publishes temp names that already packaged controllers accept', async () => {
    const { store } = await makeStore();
    const staged = jest.spyOn(fs, 'link');
    await store.initialize(authority);
    // Older builds refuse the whole journal if any entry has another name.
    expect(staged.mock.calls[0][0]).toMatch(
      /\/\.journal-[0-9]{16}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/u,
    );
  });

  it.each([
    'symlink',
    'mode',
    'oversize',
    'extra link',
    'bad name',
    'too many',
  ])('refuses unsafe temp state without reaping it: %s', async (problem) => {
    const { store, parent } = await makeStore();
    await store.prepareStorage();
    const root = store.paths.journalRoot;
    const temp = join(
      root,
      `${TEMP_PREFIX}${problem === 'bad name' ? '-p1' : ''}.tmp`,
    );
    if (problem === 'symlink') await symlink(parent, temp);
    else {
      const size =
        problem === 'oversize'
          ? SINGLE_NODE_DEPLOYMENT_JOURNAL_MAX_BYTES + 1
          : 1;
      await writeFile(temp, Buffer.alloc(size), { mode: 0o600 });
      if (problem === 'mode') await chmod(temp, 0o644);
      if (problem === 'extra link') {
        await link(temp, join(parent, 'other'));
        await link(temp, join(parent, 'third'));
      }
      if (problem === 'too many') {
        for (let index = 10; index < 26; index++) {
          await writeFile(
            join(root, `${TEMP_PREFIX.slice(0, -2)}${index}.tmp`),
            '',
            { mode: 0o600 },
          );
        }
      }
    }
    const names = await readdir(root);
    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    await expect(store.initialize(authority)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    expect(await readdir(root)).toEqual(names);
  });

  it('rejects stale CAS without writing and safely reaps an interrupted temporary link', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const provisioning = await store.commit(
      commitRequest(
        initial,
        advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
      ),
    );
    await expect(
      store.commit(
        commitRequest(
          initial,
          advanceSingleNodeDeploymentJournal(initial, 'destroying'),
        ),
      ),
    ).rejects.toBeInstanceOf(SingleNodeDeploymentJournalConflictError);

    const generationPath = join(
      store.paths.journalRoot,
      'journal-0000000000000001.json',
    );
    const interruptedPath = join(
      store.paths.journalRoot,
      '.journal-0000000000000002-00000000-0000-4000-8000-000000000000.tmp',
    );
    await link(generationPath, interruptedPath);
    const prepared = prepareSingleNodeDeploymentMutation(
      provisioning,
      providerAttempt('server'),
    );
    await store.commit(commitRequest(provisioning, prepared));

    expect(await readdir(store.paths.journalRoot)).not.toContain(
      '.journal-0000000000000002-00000000-0000-4000-8000-000000000000.tmp',
    );
    expect((await lstat(generationPath)).nlink).toBe(1);
  });

  it('fails closed for unsafe directories, symlinks, and unknown entries', async () => {
    const first = await makeStore();
    await mkdir(first.dataRoot, { mode: 0o755 });
    await chmod(first.dataRoot, 0o770);
    await expect(first.store.initialize(authority)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );

    const second = await makeStore();
    await mkdir(second.dataRoot, { mode: 0o700 });
    const applicationsPath = join(second.dataRoot, 'applications');
    await symlink(second.parent, applicationsPath);
    await expect(second.store.initialize(authority)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );

    const third = await makeStore();
    await third.store.initialize(authority);
    await writeFile(
      join(third.store.paths.journalRoot, 'unexpected'),
      'not journal state',
      { mode: 0o600 },
    );
    await expect(third.store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
  });

  it('fails closed for a noncanonical or corrupted generation', async () => {
    const { store } = await makeStore();
    await store.initialize(authority);
    const recordPath = join(
      store.paths.journalRoot,
      'journal-0000000000000000.json',
    );
    const original = await readFile(recordPath, 'utf8');
    await writeFile(recordPath, ` ${original}`, { mode: 0o600 });

    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
  });

  it('rejects a generation hard-linked outside its authenticated temp namespace', async () => {
    const { store, parent } = await makeStore();
    await store.initialize(authority);
    await link(
      join(store.paths.journalRoot, 'journal-0000000000000000.json'),
      join(parent, 'external-journal-link'),
    );

    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
  });

  it('maintains CAS exclusivity and reader consistency while reaping superseded temps', async () => {
    const { store, dataRoot } = await makeStore();
    let current = await store.initialize(authority);
    current = await store.commit(
      commitRequest(
        current,
        advanceSingleNodeDeploymentJournal(current, 'provisioning'),
      ),
    );
    const root = store.paths.journalRoot;
    const staleTemp = join(root, `${TEMP_PREFIX}.tmp`);
    await writeFile(staleTemp, 'crashed', { mode: 0o600 });

    const stores = Array.from({ length: 3 }, () =>
      createSingleNodeDeploymentJournalStore({
        appId: authority.desired.intent.appId,
        deploymentInstanceId: authority.desired.deploymentInstanceId,
        dataRoot,
      }),
    );
    const roles = /** @type {const} */ (['firewall', 'primaryIp', 'server']);
    /** @type {Set<string>} */
    const completedRoles = new Set();
    for (let round = 0; round < 2; round += 1) {
      const remaining = roles.filter((role) => !completedRoles.has(role));
      const candidates = stores.map((_, index) =>
        round === 1 && index === stores.length - 1
          ? advanceSingleNodeDeploymentJournal(current, 'destroying')
          : prepareSingleNodeDeploymentMutation(
              current,
              providerAttempt(remaining[index % remaining.length]),
            ),
      );
      let stopReading = false;
      const readerLoop = async () => {
        for (let reads = 0; ; reads += 1) {
          const observed = await stores[0].read();
          expect(observed).not.toBeNull();
          expect(observed.generation).toBeGreaterThanOrEqual(
            current.generation,
          );
          expect(observed.generation).toBeLessThanOrEqual(
            current.generation + 1,
          );
          if (stopReading && reads >= 1) break;
        }
      };
      const readers = [readerLoop(), readerLoop()];
      /** @type {PromiseSettledResult<any>[]} */
      let settled;
      try {
        settled = await Promise.allSettled(
          stores.map((writer, index) =>
            writer.commit(commitRequest(current, candidates[index])),
          ),
        );
      } finally {
        stopReading = true;
        await Promise.all(readers);
      }

      const winners = settled.filter((result) => result.status === 'fulfilled');
      const losers = settled.filter((result) => result.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(stores.length - 1);
      for (const loser of losers) {
        expect(loser.reason).toBeInstanceOf(
          SingleNodeDeploymentJournalConflictError,
        );
      }
      current = /** @type {PromiseFulfilledResult<any>} */ (winners[0]).value;
      if (current.phase === 'destroying') break;
      if (round === 0) {
        const committedRole =
          current.mutationAttempts[current.mutationAttempts.length - 1].role;
        completedRoles.add(committedRole);
        const completed = completeSingleNodeDeploymentMutation(
          current,
          providerResource(committedRole, 100 + round),
        );
        current = await store.commit(commitRequest(current, completed));
      }
    }
    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith('.journal-'))).toEqual([]);
    expect(await store.read()).toEqual(current);
  }, 30_000);

  it('authenticates a refreshed double link that vanishes before rescan and rejects an external link added during read', async () => {
    const { store, parent } = await makeStore();
    const initial = await store.initialize(authority);
    const root = store.paths.journalRoot;
    const record = join(root, 'journal-0000000000000000.json');
    const temp = join(root, `${TEMP_PREFIX}.tmp`);

    // Temp is linked right before open (missed by initial scan), then unlinked
    // before the refreshed lstat so readRecordFile must re-stat to nlink === 1.
    const realLstat = fs.lstat;
    jest.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await link(record, temp);
      return open(...args);
    });
    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (file === temp) await unlink(temp);
      return realLstat(file, options);
    });
    expect(await store.read()).toEqual(initial);
    expect((await lstat(record)).nlink).toBe(1);
    jest.restoreAllMocks();

    // An external link added during the read must still fail closed.
    const externalLink = join(parent, 'external-during-read');
    jest.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const before = await handle.stat({ bigint: true });
      jest.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        await link(record, externalLink);
        return before;
      });
      return handle;
    });
    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    await unlink(externalLink);
  });

  it('recovers from a transient non-atomic readdir gap or duplicate while rejecting a genuinely missing generation', async () => {
    const { store } = await makeStore();
    const initial = await store.initialize(authority);
    const provisioning = await store.commit(
      commitRequest(
        initial,
        advanceSingleNodeDeploymentJournal(initial, 'provisioning'),
      ),
    );
    const destroying = await store.commit(
      commitRequest(
        provisioning,
        advanceSingleNodeDeploymentJournal(provisioning, 'destroying'),
      ),
    );
    const root = store.paths.journalRoot;

    jest
      .spyOn(fs, 'readdir')
      .mockResolvedValueOnce(
        /** @type {any} */ ([
          'journal-0000000000000000.json',
          'journal-0000000000000002.json',
        ]),
      );
    expect(await store.read()).toEqual(destroying);

    jest
      .spyOn(fs, 'readdir')
      .mockResolvedValueOnce(
        /** @type {any} */ ([
          'journal-0000000000000000.json',
          'journal-0000000000000000.json',
          'journal-0000000000000001.json',
          'journal-0000000000000002.json',
        ]),
      );
    expect(await store.read()).toEqual(destroying);

    await unlink(join(root, 'journal-0000000000000001.json'));
    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
  });

  it('preserves genuine EIO errors across directory, temp, record read, and reap operations', async () => {
    const { store } = await makeStore();
    await store.initialize(authority);
    const root = store.paths.journalRoot;
    const failure = Object.assign(new Error('disk I/O failure'), {
      code: 'EIO',
    });

    jest.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    await expect(store.read()).rejects.toBe(failure);

    const temp = join(root, `${TEMP_PREFIX}.tmp`);
    await writeFile(temp, 'partial', { mode: 0o600 });
    const realLstat = fs.lstat;
    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (file === temp) throw failure;
      return realLstat(file, options);
    });
    await expect(store.read()).rejects.toBe(failure);
    jest.restoreAllMocks();

    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (file === store.paths.deploymentRoot) throw failure;
      return realLstat(file, options);
    });
    await expect(store.read()).rejects.toBe(failure);
    jest.restoreAllMocks();

    jest.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      jest.spyOn(handle, 'read').mockRejectedValueOnce(failure);
      return handle;
    });
    await expect(store.read()).rejects.toBe(failure);

    jest.spyOn(fs, 'unlink').mockRejectedValueOnce(failure);
    await expect(store.initialize(authority)).rejects.toBe(failure);
    expect(await readdir(root)).toContain(`${TEMP_PREFIX}.tmp`);
  });

  it('rejects symlinked generation files, swapped reap inodes, and foreign journals without reaping', async () => {
    const { store, parent, dataRoot } = await makeStore();
    await store.initialize(authority);
    const root = store.paths.journalRoot;
    const gen0 = join(root, 'journal-0000000000000000.json');

    // Swapped temp inode between initial scan and reap must fail closed.
    const deadTemp = join(root, `${TEMP_PREFIX}.tmp`);
    await writeFile(deadTemp, 'old', { mode: 0o600 });
    let seenTemp = 0;
    const realLstat = fs.lstat;
    jest.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (file === deadTemp) {
        seenTemp += 1;
        if (seenTemp === 2) {
          // Keep the original inode allocated even on filesystems that
          // immediately reuse an unlinked inode.
          await rename(deadTemp, join(parent, 'old-temp'));
          await writeFile(deadTemp, 'replaced', { mode: 0o600 });
        }
      }
      return realLstat(file, options);
    });
    await expect(store.initialize(authority)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    expect(await readFile(deadTemp, 'utf8')).toBe('replaced');
    jest.restoreAllMocks();
    await unlink(deadTemp);

    // Symlinked generation file must report InvalidError, not raw ELOOP.
    await unlink(gen0);
    await symlink(join(parent, 'outside-target'), gen0);
    await expect(store.read()).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    await unlink(gen0);

    // A foreign deployment journal placed into another store's directory must
    // fail closed as InvalidError before reaping temps or mapping ENOENT.
    const foreignStore = createSingleNodeDeploymentJournalStore({
      appId: awsAuthority.desired.intent.appId,
      deploymentInstanceId: awsAuthority.desired.deploymentInstanceId,
      dataRoot,
    });
    await foreignStore.initialize(awsAuthority);
    const foreignBytes = await readFile(
      join(foreignStore.paths.journalRoot, 'journal-0000000000000000.json'),
      'utf8',
    );
    await writeFile(gen0, foreignBytes, { mode: 0o600 });
    await writeFile(deadTemp, 'keep-for-inspection', { mode: 0o600 });
    await expect(store.initialize(authority)).rejects.toBeInstanceOf(
      SingleNodeDeploymentJournalInvalidError,
    );
    expect(await readdir(root)).toContain(`${TEMP_PREFIX}.tmp`);
  });
});
