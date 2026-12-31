import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { createApplicationRevision } from '../../src/core/runtime/application-revision.js';
import { createArtifactRecord } from '../../src/core/runtime/artifact-record.js';
import { sha256Base64Url } from '../../src/core/runtime/content-id.js';
import {
  drainRelease,
  nextDrainId,
} from '../../src/core/runtime/services/systemd-drain-fence.js';
import {
  createSingleNodeCloudInit,
  SINGLE_NODE_BOOTSTRAP_COMPLETE_PATH,
  SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH,
  SINGLE_NODE_DEPLOYMENT_ROOT,
} from '../../src/core/runtime/single-node-cloud-init.js';
import {
  createSingleNodeDeploymentIncarnationId,
  getSingleNodeDeploymentInstanceId,
} from '../../src/core/runtime/single-node-deployment-identity.js';
import { createSingleNodeDeploymentDesired } from '../../src/core/runtime/single-node-deployment-desired.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../../src/core/runtime/single-node-deployment-intent.js';
import {
  SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS,
  SINGLE_NODE_REMOTE_ACTIVATION_RETRY_DELAY_MILLISECONDS,
  SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES,
  SingleNodeRemoteDrainRefusedError,
  createSingleNodeRemoteActivator,
  validateSingleNodeRemoteActivationEvidence,
} from '../../src/core/runtime/single-node-remote-activation.js';
import { SINGLE_NODE_RUNTIME_ACCOUNT } from '../../src/core/runtime/single-node-runtime-account.js';

/** @type {string[]} */
const roots = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const TARGET = Object.freeze({
  nodeVersion: '24.13.1',
  platform: 'linux',
  architecture: 'x64',
  libc: 'glibc',
});

/** @param {string|Buffer} value */
function digest(value) {
  return { algorithm: 'sha256', value: sha256Base64Url(value) };
}

/** @param {string} label */
function artifactId(label) {
  return `waf1_${sha256Base64Url(label)}`;
}

/** @param {string|Buffer} value */
function wireString(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.byteLength);
  return Buffer.concat([length, bytes]);
}

function publicKey() {
  const blob = Buffer.concat([
    wireString('ssh-ed25519'),
    wireString(Buffer.alloc(32, 7)),
  ]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}

function makeRevision() {
  return createApplicationRevision({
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
        digest: digest('source'),
      },
      dependencies: {
        format: 'wharfie-npm-package-lock-v3-closure-v1',
        digest: digest('dependencies'),
      },
      runtime: {
        format: 'wharfie-runtime-v1',
        digest: digest('runtime'),
      },
    },
  });
}

/** @param {ReturnType<typeof makeRevision>} revision */
function makeProvenance(revision) {
  return {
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
        fileName: 'node-v24.13.1-linux-x64.tar.gz',
        digest: digest('node-archive'),
      },
      binary: { digest: digest('node-binary') },
    },
    dependencies: {
      lock: revision.inputs.dependencies,
      digest: digest('target-dependencies'),
    },
    signing: { mode: 'unsigned' },
  };
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wharfie-remote-activation-test-'));
  roots.push(root);
  const artifactPath = join(root, 'hello-linux-sea');
  const artifactBytes = Buffer.from('exact portable Linux SEA bytes');
  await writeFile(artifactPath, artifactBytes, { mode: 0o700 });
  const revision = makeRevision();
  const artifactRecord = createArtifactRecord({
    bytes: artifactBytes,
    revision,
    target: TARGET,
    provenance: makeProvenance(revision),
  });
  const intent = createSingleNodeDeploymentIntent({
    deployment: { id: 'hello-production' },
    appId: 'hello-app',
    target: TARGET,
    mode: SINGLE_NODE_DEPLOYMENT_MODE,
    machine: SINGLE_NODE_MACHINE,
    access: {
      kind: 'public-ssh',
      allowedIpv4: ['203.0.113.7/32'],
    },
    provider: { kind: 'hetzner', location: 'fsn1' },
  });
  const desired = createSingleNodeDeploymentDesired({
    intent,
    revision,
    artifactRecord,
    observation: {
      artifactId: artifactRecord.artifactId,
      byteDigest: artifactRecord.byteDigest,
      size: artifactRecord.size,
    },
  });
  const incarnationId = createSingleNodeDeploymentIncarnationId(
    Buffer.alloc(32, 8),
  );
  expect(desired.deploymentInstanceId).toBe(
    getSingleNodeDeploymentInstanceId(intent),
  );
  const key = publicKey();
  const bootstrap = createSingleNodeCloudInit({
    deploymentInstanceId: desired.deploymentInstanceId,
    incarnationId,
    publicKey: key,
    publicKeyFingerprint: `SHA256:${createHash('sha256')
      .update(Buffer.from(key.split(' ')[1], 'base64'))
      .digest('base64')
      .replace(/=+$/u, '')}`,
  });
  return {
    root,
    artifactPath,
    artifactBytes,
    desired,
    incarnationId,
    sshIdentity: {
      privateKeyPath: join(root, 'id_ed25519'),
      publicKey: key,
      publicKeyFingerprint: bootstrap.bootstrapIdentity.sshPublicKeyFingerprint,
      knownHostsPath: join(root, 'known_hosts'),
    },
    bootstrapIdentity: bootstrap.bootstrapIdentity,
  };
}

/**
 * @param {{exitCode?: number, stdout?: string|Buffer, stderr?: string|Buffer}} [value]
 */
function outcome({
  exitCode = 0,
  stdout = Buffer.alloc(0),
  stderr = Buffer.alloc(0),
} = {}) {
  return {
    status: /** @type {const} */ ('exited'),
    exitCode,
    signal: null,
    timedOut: false,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr),
  };
}

/**
 * @param {Awaited<ReturnType<typeof makeFixture>>} fixture
 * @param {{guardedStatus?:Record<string,any>,drain?: 'pending'|'closed'|'lost', drainReceipt?: Record<string, any>, readinessFailures?: number, bootstrapIdentity?: unknown, corruptDigest?: boolean, convergeArtifactId?: string, linkAmbiguousExact?: boolean, staleUploadBytes?: Buffer, artifactEntries?: {name: string, type: string}[], cachedArtifactBytes?: Buffer, cachedExecutable?: boolean, cachedType?: string, cachedMode?: string, cachedUid?: number, cachedLinks?: number, artifactInspectionFailure?: boolean, artifactEntryOutput?: string|Buffer}} [options]
 */
function makeRemote(fixture, options = {}) {
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {Map<string, {type: string, mode: string, uid: number}>} */
  const fileMetadata = new Map();
  /** @type {Set<string>} */
  const executable = new Set();
  /** @type {Map<string, string>} */
  const artifactEntries = new Map(
    (options.artifactEntries || []).map(({ name, type }) => [name, type]),
  );
  /** @type {Record<string, any>[]} */
  const calls = [];
  let readinessFailures = options.readinessFailures || 0;
  let installedPath = '';
  const deterministicTemporaryPath = join(
    SINGLE_NODE_DEPLOYMENT_ROOT,
    fixture.desired.deploymentInstanceId,
    'artifacts',
    fixture.desired.artifact.artifactId,
    `.app-sea.upload-${fixture.incarnationId}`,
  );
  const artifactRoot = join(
    SINGLE_NODE_DEPLOYMENT_ROOT,
    fixture.desired.deploymentInstanceId,
    'artifacts',
  );
  const artifactDirectory = join(
    artifactRoot,
    fixture.desired.artifact.artifactId,
  );
  const remoteArtifactPath = join(artifactDirectory, 'app-sea');
  if (Object.hasOwn(options, 'cachedArtifactBytes')) {
    files.set(
      remoteArtifactPath,
      Buffer.from(/** @type {Buffer} */ (options.cachedArtifactBytes)),
    );
    fileMetadata.set(remoteArtifactPath, {
      type: options.cachedType || 'f',
      mode: options.cachedMode || '500',
      uid: options.cachedUid ?? SINGLE_NODE_RUNTIME_ACCOUNT.uid,
    });
    artifactEntries.set(fixture.desired.artifact.artifactId, 'd');
    if (options.cachedExecutable !== false) {
      executable.add(remoteArtifactPath);
    }
    installedPath = remoteArtifactPath;
  }
  if (options.staleUploadBytes) {
    files.set(deterministicTemporaryPath, options.staleUploadBytes);
    fileMetadata.set(deterministicTemporaryPath, {
      type: 'f',
      mode: '600',
      uid: SINGLE_NODE_RUNTIME_ACCOUNT.uid,
    });
  }

  /** @param {string} path */
  function shaOutput(path) {
    const bytes = files.get(path);
    if (!bytes) return outcome({ exitCode: 1 });
    const value = options.corruptDigest
      ? '0'.repeat(64)
      : createHash('sha256').update(bytes).digest('hex');
    return outcome({ stdout: `${value}  ${path}\n` });
  }

  const runRemoteArgv = jest.fn(
    async (/** @type {Record<string, any>} */ request) => {
      calls.push(request);
      const { argv } = request;
      if (
        argv[0] === '/usr/bin/test' &&
        argv[1] === '-f' &&
        argv[2] === SINGLE_NODE_BOOTSTRAP_COMPLETE_PATH
      ) {
        if (readinessFailures > 0) {
          readinessFailures -= 1;
          return outcome({ exitCode: 1 });
        }
        return outcome();
      }
      if (
        argv[0] === '/usr/bin/cat' &&
        argv[2] === SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH
      ) {
        return outcome({
          stdout: JSON.stringify(
            options.bootstrapIdentity || fixture.bootstrapIdentity,
          ),
        });
      }
      if (argv[0] === '/usr/bin/install') {
        artifactEntries.set(fixture.desired.artifact.artifactId, 'd');
        return outcome();
      }
      if (argv[0] === '/usr/bin/dd') {
        const path = argv[1].slice('of='.length);
        /** @type {Buffer[]} */
        const chunks = [];
        for await (const chunk of request.stdin) {
          chunks.push(Buffer.from(chunk));
        }
        files.set(path, Buffer.concat(chunks));
        fileMetadata.set(path, {
          type: 'f',
          mode: '600',
          uid: SINGLE_NODE_RUNTIME_ACCOUNT.uid,
        });
        return outcome();
      }
      if (argv[0] === '/usr/bin/sha256sum') {
        return shaOutput(argv[2]);
      }
      if (argv[0] === '/usr/bin/chmod') {
        executable.add(argv[2]);
        const metadata = fileMetadata.get(argv[2]);
        if (metadata) {
          fileMetadata.set(argv[2], {
            ...metadata,
            mode: Number.parseInt(argv[1], 8).toString(8),
          });
        }
        return outcome();
      }
      if (argv[0] === '/usr/bin/ln') {
        const source = argv[2];
        const destination = argv[3];
        installedPath = destination;
        const sourceBytes = files.get(source);
        if (!sourceBytes) return outcome({ exitCode: 1 });
        if (options.linkAmbiguousExact) {
          files.set(destination, Buffer.from(sourceBytes));
          fileMetadata.set(destination, {
            .../** @type {{type: string, mode: string, uid: number}} */ (
              fileMetadata.get(source)
            ),
          });
          executable.add(destination);
          return outcome({ exitCode: 1 });
        }
        if (files.has(destination)) return outcome({ exitCode: 1 });
        files.set(destination, Buffer.from(sourceBytes));
        fileMetadata.set(destination, {
          .../** @type {{type: string, mode: string, uid: number}} */ (
            fileMetadata.get(source)
          ),
        });
        if (executable.has(source)) executable.add(destination);
        return outcome();
      }
      if (argv[0] === '/usr/bin/rm') {
        const path = argv[3];
        if (argv[1] === '-rf') {
          const artifactId = path.slice(`${artifactRoot}/`.length);
          artifactEntries.delete(artifactId);
          for (const filePath of files.keys()) {
            if (filePath.startsWith(`${path}/`)) files.delete(filePath);
          }
          for (const filePath of fileMetadata.keys()) {
            if (filePath.startsWith(`${path}/`)) {
              fileMetadata.delete(filePath);
            }
          }
          for (const executablePath of executable) {
            if (executablePath.startsWith(`${path}/`)) {
              executable.delete(executablePath);
            }
          }
          return outcome();
        }
        files.delete(path);
        fileMetadata.delete(path);
        executable.delete(path);
        return outcome();
      }
      if (argv[0] === '/usr/bin/find') {
        if (argv[1] === artifactDirectory) {
          if (options.artifactInspectionFailure) {
            return outcome({ exitCode: 1 });
          }
          if (options.artifactEntryOutput !== undefined) {
            return outcome({ stdout: options.artifactEntryOutput });
          }
          const metadata = fileMetadata.get(remoteArtifactPath);
          if (!metadata) return outcome();
          return outcome({
            stdout: `app-sea\0${metadata.type}\0${files.get(remoteArtifactPath)?.length ?? 0}\0${metadata.mode}\0${metadata.uid}\0${options.cachedLinks ?? 1}\0`,
          });
        }
        return outcome({
          stdout: [...artifactEntries]
            .map(([name, type]) => `${name}\0${type}\0`)
            .join(''),
        });
      }
      if (argv[0] === '/usr/bin/test' && argv[1] === '-x') {
        return outcome({ exitCode: executable.has(argv[2]) ? 0 : 1 });
      }
      if (
        argv[0] === installedPath &&
        ['converge', 'update'].includes(argv[3])
      ) {
        if (options.drain === 'lost')
          throw new Error('private SSH failure detail');
        if (options.drainReceipt) {
          return outcome({
            exitCode: 1,
            stdout: JSON.stringify({
              schemaVersion: 1,
              kind: 'wharfie.service.result',
              action: argv[3],
              appId: fixture.desired.intent.appId,
              requestStatus: 'refused',
              outcome: 'source-retained',
              health: 'healthy',
              activeArtifactId: argv[6],
              ...options.drainReceipt,
            }),
          });
        }
        const pending = options.drain === 'pending';
        return outcome({
          exitCode: pending ? 1 : 0,
          stdout: JSON.stringify({
            schemaVersion: 1,
            kind: 'wharfie.service.result',
            action: argv[3],
            ...(options.guardedStatus
              ? { drainTransitionId: JSON.parse(argv[8]).transitionId }
              : {}),
            ...(argv[3] === 'update'
              ? {
                  admission: {
                    state: options.drain ? 'CLOSED' : 'OPEN',
                    version: 3,
                  },
                }
              : {}),
            appId: fixture.desired.intent.appId,
            requestStatus: pending ? 'pending' : 'fulfilled',
            outcome: pending ? 'in-flight' : 'target-active',
            ...(pending
              ? {
                  reason: 'drain-blocked',
                  blockingWork: {
                    blockerCount: 2,
                    blockers: ['private-output'],
                  },
                }
              : {}),
            health: 'healthy',
            activeArtifactId: pending
              ? argv[6]
              : options.convergeArtifactId ||
                fixture.desired.artifact.artifactId,
            activeRevisionId: fixture.desired.artifact.revisionId,
          }),
        });
      }
      if (argv[0] === installedPath && argv[3] === 'status') {
        const invocation = {
          artifactId: fixture.desired.artifact.artifactId,
          revisionId: fixture.desired.artifact.revisionId,
        };
        const release =
          options.guardedStatus?.activation?.selected ?? invocation;
        const unit = `wharfie-${fixture.desired.intent.appId}.service`;
        return outcome({
          stdout: JSON.stringify({
            schemaVersion: 3,
            kind: 'wharfie.service.status',
            appId: fixture.desired.intent.appId,
            unit,
            health: 'healthy',
            wiring: {
              state: 'managed',
              unitFile: 'managed',
              selection: 'managed',
              effectiveUnit: 'managed',
              cleanupPending: false,
            },
            installation: {
              state: 'installed',
              activeArtifactId: release.artifactId,
              activeRevisionId: release.revisionId,
            },
            systemd: {
              loadState: 'loaded',
              unitFileState: 'enabled',
              activeState: 'active',
              subState: 'running',
              result: 'success',
            },
            runtime: {
              status: 'READY',
              session: 'active',
              currentOwner: true,
              ...release,
            },
            activation: {
              phase: 'ACTIVE',
              action: null,
              lastOutcome: 'target-active',
              desired: release,
              selected: release,
            },
            ...options.guardedStatus,
            integrity: { status: 'verified', ...release },
            persistence: {
              linger: true,
              unitEnabled: true,
              bootEnabled: true,
            },
            desiredConvergence: {
              schemaVersion: 1,
              kind: 'wharfie.service.desired-convergence',
              appId: fixture.desired.intent.appId,
              unit,
              desired: invocation,
              disposition: 'authorized',
              basis: 'durable-active',
              ...options.guardedStatus?.desiredConvergence,
            },
          }),
        });
      }
      throw new Error(`unexpected test command: ${argv[0]}`);
    },
  );
  return {
    calls,
    files,
    executable,
    artifactEntries,
    runRemoteArgv,
    createTransport: jest.fn(() => ({ runRemoteArgv })),
  };
}

/**
 * @param {Awaited<ReturnType<typeof makeFixture>>} fixture
 * @param {ReturnType<typeof makeRemote>} remote
 * @param {{ensureHostKey?: (value: unknown) => Promise<Readonly<{address: string, algorithm: 'ssh-ed25519', fingerprint: string}>>, sleep?: (milliseconds: number) => Promise<unknown>, openArtifactSource?: (path: string) => Promise<any>}} [options]
 */
function makeActivator(fixture, remote, options = {}) {
  const ensureHostKey =
    options.ensureHostKey ||
    jest.fn(async () => ({
      address: '203.0.113.10',
      algorithm: /** @type {const} */ ('ssh-ed25519'),
      fingerprint: `SHA256:${'A'.repeat(43)}`,
    }));
  const sleep = options.sleep || jest.fn(async () => {});
  return {
    ensureHostKey,
    sleep,
    activator: createSingleNodeRemoteActivator({
      runProcess: { run: jest.fn(async () => outcome()) },
      ensureHostKey,
      createTransport: remote.createTransport,
      ...(options.openArtifactSource
        ? { openArtifactSource: options.openArtifactSource }
        : {}),
      sleep,
    }),
    input: {
      desired: fixture.desired,
      incarnationId: fixture.incarnationId,
      providerAddress: '203.0.113.10',
      retainedArtifactIds: [fixture.desired.artifact.artifactId],
      sshIdentity: fixture.sshIdentity,
      artifactPath: fixture.artifactPath,
    },
  };
}

/**
 * @param {Awaited<ReturnType<typeof makeFixture>>} fixture
 * @param {Readonly<Record<string, any>>} evidence
 * @param {Record<string, any>} [overrides]
 */
function evidenceContext(fixture, evidence, overrides = {}) {
  return {
    desired: fixture.desired,
    incarnationId: fixture.incarnationId,
    providerAddress: '203.0.113.10',
    sshHostKeyFingerprint: evidence.sshHostKey.fingerprint,
    sshPublicKeyFingerprint: fixture.sshIdentity.publicKeyFingerprint,
    ...overrides,
  };
}

describe('single-node remote activation', () => {
  it.each([
    'manual-pause',
    'resumed',
    'resumed-wrong-pid',
    'lost-reopen',
    'not-retired',
    'dead',
    'stale',
    'wrong-source',
  ])(
    'settles independent admission only with a verified healthy retired source (%s)',
    async (fault) => {
      const fixture = await makeFixture();
      const source = {
        artifactId: artifactId('source'),
        revisionId: `wrv1_${sha256Base64Url('source')}`,
      };
      const target = drainRelease(fixture.desired.artifact);
      const transitionId = nextDrainId(
        fixture.desired.intent.appId,
        { recordVersion: 5, selectionGeneration: 1 },
        source,
        target,
      );
      const open = fault.startsWith('resumed');
      const state = open ? 'OPEN' : 'CLOSED';
      const version = open ? 2 : fault === 'lost-reopen' ? 3 : 1;
      const remote = makeRemote(fixture, {
        drainReceipt: {
          reason: open ? 'admission-changed' : 'independent-pause',
          admission: { state, version },
          drainTransitionId: transitionId,
          activeRevisionId: source.revisionId,
        },
        guardedStatus: {
          health: open ? 'healthy' : 'degraded',
          activation: {
            phase: 'ACTIVE',
            action: null,
            desired: source,
            selected: fault === 'wrong-source' ? target : source,
            lastOutcome: 'source-retained',
          },
          admission: {
            state,
            version: fault === 'stale' ? 3 : version,
            revisionId: source.revisionId,
            drain: null,
          },
          retainedTransition: { last: transitionId, pending: null },
          drainGeneration: {
            recordVersion:
              fault === 'not-retired' ? 5 : fault === 'lost-reopen' ? 7 : 6,
            selectionGeneration: 1,
            managedClose: null,
            residentHealth: fault === 'dead' ? 'failed' : 'healthy',
          },
          runtime: {
            ...source,
            ownerKind: 'resident',
            status: 'READY',
            session: 'active',
            processId: fault === 'resumed-wrong-pid' ? 43 : 42,
            currentOwner: true,
          },
          systemd: {
            loadState: 'loaded',
            unitFileState: 'enabled',
            activeState: 'active',
            subState: 'running',
            mainPid: 42,
            result: 'success',
          },
          ...(!open
            ? { desiredConvergence: { disposition: 'conflict', basis: null } }
            : {}),
        },
      });
      const { activator, input } = makeActivator(fixture, remote);
      const error = await activator
        .activate({
          ...input,
          drainFromArtifactId: source.artifactId,
          drainGuard: { source, target, transitionId, admissionVersion: 0 },
        })
        .catch((/** @type {unknown} */ error) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof SingleNodeRemoteDrainRefusedError).toBe(
        ['manual-pause', 'resumed', 'lost-reopen'].includes(fault),
      );
    },
  );

  it.each([
    'retired',
    'unstarted',
    'unhealthy',
    'later-generation',
    'wrong-receipt',
  ])(
    'clears a guarded refusal only after an independent retirement proof (%s)',
    async (fault) => {
      const fixture = await makeFixture();
      const source = {
        artifactId: artifactId('source'),
        revisionId: `wrv1_${sha256Base64Url('source')}`,
      };
      const target = drainRelease(fixture.desired.artifact);
      const transitionId = nextDrainId(
        fixture.desired.intent.appId,
        { recordVersion: 5, selectionGeneration: 1 },
        source,
        target,
      );
      const remote = makeRemote(fixture, {
        drainReceipt: {
          reason: 'source-rejected-drain',
          admission: { state: 'OPEN', version: 0 },
          drainTransitionId: fault === 'wrong-receipt' ? null : transitionId,
          activeRevisionId: source.revisionId,
        },
        guardedStatus: {
          health: fault === 'unhealthy' ? 'stopped' : 'healthy',
          activation: {
            phase: 'ACTIVE',
            action: null,
            desired: source,
            selected: source,
            lastOutcome: 'source-retained',
          },
          admission: {
            state: 'OPEN',
            version: fault === 'later-generation' ? 2 : 0,
            revisionId: fault === 'later-generation' ? source.revisionId : null,
            drain: null,
          },
          retainedTransition: {
            last:
              fault === 'unstarted'
                ? `wlat_${sha256Base64Url('previous')}`
                : transitionId,
            pending: null,
          },
          drainGeneration: {
            recordVersion: fault === 'unstarted' ? 5 : 6,
            selectionGeneration: 1,
            managedClose: null,
          },
        },
      });
      const { activator, input } = makeActivator(fixture, remote);
      const error = await activator
        .activate({
          ...input,
          drainFromArtifactId: source.artifactId,
          drainGuard: { source, target, transitionId, admissionVersion: 0 },
        })
        .catch((/** @type {unknown} */ failure) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof SingleNodeRemoteDrainRefusedError).toBe(
        fault === 'retired',
      );
      expect(remote.calls.some((c) => c.argv[3] === 'status')).toBe(
        fault !== 'wrong-receipt',
      );
    },
  );

  it.each(['confirmed', 'later-resume', 'different-activation', 'wrong-pause'])(
    'requires a matching independent generation after a guarded guest response (%s)',
    async (fault) => {
      const fixture = await makeFixture();
      const source = {
        artifactId: artifactId('source'),
        revisionId: `wrv1_${sha256Base64Url('source')}`,
      };
      const target = drainRelease(fixture.desired.artifact);
      const transitionId = nextDrainId(
        fixture.desired.intent.appId,
        { recordVersion: 5, selectionGeneration: 1 },
        source,
        target,
      );
      const drainGuard = { source, target, transitionId, admissionVersion: 0 };
      const remote = makeRemote(fixture, {
        guardedStatus: {
          admission: {
            state: 'OPEN',
            version: fault === 'later-resume' ? 5 : 3,
            revisionId: target.revisionId,
            drain: null,
          },
          retainedTransition: { last: transitionId, pending: null },
          drainGeneration: {
            recordVersion: fault === 'different-activation' ? 11 : 10,
            selectionGeneration: 2,
            managedClose: {
              transitionId,
              target,
              revisionId: source.revisionId,
              admissionVersion: fault === 'wrong-pause' ? 1 : 0,
            },
          },
        },
      });
      const { activator, input } = makeActivator(fixture, remote);
      const result = activator.activate({
        ...input,
        drainFromArtifactId: source.artifactId,
        drainGuard,
      });
      if (fault === 'confirmed')
        await expect(result).resolves.toMatchObject({
          artifact: { artifactId: target.artifactId },
        });
      else await expect(result).rejects.toThrow(/generation|guarded/);
      const commands = remote.calls
        .filter((c) => c.argv[2] === 'service')
        .map((c) => c.argv.slice(3));
      expect(commands[0].slice(0, 5)).toEqual([
        'update',
        '--drain',
        '--drain-from',
        source.artifactId,
        '--drain-guard',
      ]);
      expect(JSON.parse(commands[0][5])).toEqual(drainGuard);
      expect(commands[1]).toEqual([
        'status',
        '--retained-transition',
        '--json',
      ]);
    },
  );

  it('uses the authenticated guest update, then independently verifies healthy status', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const { activator, input } = makeActivator(fixture, remote);
    const source = artifactId('source');
    const evidence = await activator.activate({
      ...input,
      drainFromArtifactId: source,
    });
    expect(
      remote.calls
        .filter((c) => c.argv[0] === evidence.artifact.remotePath)
        .map((c) => c.argv.slice(1)),
    ).toEqual([
      [
        'wharfie',
        'service',
        'update',
        '--drain',
        '--drain-from',
        source,
        '--json',
      ],
      ['wharfie', 'service', 'status', '--json'],
    ]);
  });

  it.each(/** @type {const} */ (['pending', 'closed', 'lost']))(
    'rejects a %s drain before status and retention',
    async (drain) => {
      const fixture = await makeFixture();
      const remote = makeRemote(fixture, { drain });
      const { activator, input } = makeActivator(fixture, remote);
      await expect(
        activator.activate({
          ...input,
          drainFromArtifactId: artifactId('source'),
        }),
      ).rejects.toThrow(
        drain === 'pending'
          ? /^Remote drain-blocked: 2 nonterminal run\(s\); admission paused\. Retry deployment update --drain from the same target or use deployment recover\.$/
          : drain === 'lost'
            ? /^Remote drain outcome unconfirmed\. Retry deployment update --drain from the same target or use deployment recover\.$/
            : /did not prove/,
      );
      expect(remote.calls.some((c) => c.argv[3] === 'status')).toBe(false);
    },
  );

  it.each([
    ['source-rejected-drain', 'OPEN', {}, true],
    ['durable-work', 'OPEN', {}, true],
    ['durable-work', 'CLOSED', {}, false],
    ['schedule-reset-required', 'OPEN', {}, true],
    ['independent-pause', 'CLOSED', {}, true],
    ['source-rejected-drain', 'CLOSED', {}, false],
    [
      'source-rejected-drain',
      'OPEN',
      { activeArtifactId: artifactId('other') },
      false,
    ],
    ['source-rejected-drain', 'OPEN', { health: 'degraded' }, false],
    ['private-reason', 'OPEN', {}, false],
  ])(
    'classifies a %s refusal with %s admission and %j as definitive: %s',
    async (reason, state, overrides, definitive) => {
      const fixture = await makeFixture();
      const remote = makeRemote(fixture, {
        drainReceipt: {
          reason,
          admission: { state, version: 0 },
          ...overrides,
        },
      });
      const { activator, input } = makeActivator(fixture, remote);
      const failure = await activator
        .activate({ ...input, drainFromArtifactId: artifactId('source') })
        .catch((/** @type {any} */ error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure instanceof SingleNodeRemoteDrainRefusedError).toBe(
        definitive,
      );
      expect(failure.message).toMatch(
        definitive ? /source retained/ : /outcome unconfirmed/,
      );
      expect(failure.message).not.toMatch(/private-reason/);
      expect(remote.calls.some((c) => c.argv[3] === 'status')).toBe(false);
    },
  );

  it('proves bootstrap identity, atomically installs exact bytes, and returns public evidence', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, {
      readinessFailures: 1,
      linkAmbiguousExact: true,
    });
    let hostAttempts = 0;
    const ensureHostKey = jest.fn(async () => {
      hostAttempts += 1;
      if (hostAttempts === 1) throw new Error('sshd not listening yet');
      return {
        address: '203.0.113.10',
        algorithm: /** @type {const} */ ('ssh-ed25519'),
        fingerprint: `SHA256:${'E'.repeat(43)}`,
      };
    });
    const harness = makeActivator(fixture, remote, { ensureHostKey });

    const evidence = await harness.activator.activate(harness.input);

    expect(evidence).toMatchObject({
      schemaVersion: 1,
      kind: 'singleNodeRemoteActivationEvidence',
      activationEvidenceId: expect.stringMatching(/^wsne1_[A-Za-z0-9_-]{43}$/u),
      deploymentInstanceId: fixture.desired.deploymentInstanceId,
      incarnationId: fixture.incarnationId,
      desiredRevisionId: fixture.desired.desiredRevisionId,
      address: '203.0.113.10',
      sshHostKey: {
        algorithm: 'ssh-ed25519',
        fingerprint: `SHA256:${'E'.repeat(43)}`,
      },
      artifact: {
        artifactId: fixture.desired.artifact.artifactId,
        revisionId: fixture.desired.artifact.revisionId,
        byteDigest: fixture.desired.artifact.byteDigest,
        size: fixture.desired.artifact.size,
        remotePath: expect.stringContaining(
          `/${fixture.desired.artifact.artifactId}/app-sea`,
        ),
      },
      service: {
        appId: 'hello-app',
        unit: 'wharfie-hello-app.service',
        health: 'healthy',
        activeArtifactId: fixture.desired.artifact.artifactId,
        activeRevisionId: fixture.desired.artifact.revisionId,
      },
    });
    expect(Object.isFrozen(evidence)).toBe(true);
    expect(ensureHostKey).toHaveBeenCalledTimes(2);
    expect(harness.sleep).toHaveBeenCalledTimes(2);
    expect(harness.sleep).toHaveBeenCalledWith(
      SINGLE_NODE_REMOTE_ACTIVATION_RETRY_DELAY_MILLISECONDS,
    );
    expect(
      remote.calls.some(
        (call) =>
          call.argv[0] === '/usr/bin/ln' &&
          call.argv[3] === evidence.artifact.remotePath,
      ),
    ).toBe(true);
    expect(remote.files.get(evidence.artifact.remotePath)).toEqual(
      fixture.artifactBytes,
    );
    expect(remote.executable.has(evidence.artifact.remotePath)).toBe(true);
    expect(
      remote.calls
        .filter((call) => call.argv[0] === evidence.artifact.remotePath)
        .map((call) => call.argv.slice(1)),
    ).toEqual([
      ['wharfie', 'service', 'converge', '--json'],
      ['wharfie', 'service', 'status', '--json'],
    ]);
    expect(
      remote.calls
        .filter(
          (call) =>
            call.argv[0] === '/usr/bin/find' &&
            call.argv[1] ===
              join(
                SINGLE_NODE_DEPLOYMENT_ROOT,
                fixture.desired.deploymentInstanceId,
                'artifacts',
              ),
        )
        .map((call) => ({
          argv: call.argv,
          maximumStdoutBytes: call.maximumStdoutBytes,
        })),
    ).toEqual([
      {
        argv: [
          '/usr/bin/find',
          join(
            SINGLE_NODE_DEPLOYMENT_ROOT,
            fixture.desired.deploymentInstanceId,
            'artifacts',
          ),
          '-mindepth',
          '1',
          '-maxdepth',
          '1',
          '-printf',
          '%f\\0%y\\0',
        ],
        maximumStdoutBytes: SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES,
      },
      {
        argv: [
          '/usr/bin/find',
          join(
            SINGLE_NODE_DEPLOYMENT_ROOT,
            fixture.desired.deploymentInstanceId,
            'artifacts',
          ),
          '-mindepth',
          '1',
          '-maxdepth',
          '1',
          '-printf',
          '%f\\0%y\\0',
        ],
        maximumStdoutBytes: SINGLE_NODE_REMOTE_ARTIFACT_ROOT_MAX_BYTES,
      },
    ]);
    expect(JSON.stringify(evidence)).not.toContain(fixture.root);
  });

  it('transfers one artifact once and reuses its independently verified content address', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const harness = makeActivator(fixture, remote);
    const first = await harness.activator.activate(harness.input);
    const observation = Object.freeze({
      artifactId: fixture.desired.artifact.artifactId,
      byteDigest: fixture.desired.artifact.byteDigest,
      size: fixture.desired.artifact.size,
    });
    const createReadStream = jest.fn(() => {
      throw new Error('cache hit must not open an upload stream');
    });
    const verifyUnchanged = jest.fn(async () => {
      throw new Error('cache hit has no consumed stream to verify');
    });
    const close = jest.fn(async () => {});
    const secondInput = /** @type {Record<string, any>} */ ({
      ...harness.input,
      artifactSource: Object.freeze({
        observation,
        createReadStream,
        verifyUnchanged,
        close,
      }),
    });
    delete secondInput.artifactPath;

    const second = await harness.activator.activate(secondInput);

    expect(second).toEqual(first);
    expect(
      remote.calls.filter((call) => call.argv[0] === '/usr/bin/dd'),
    ).toHaveLength(1);
    expect(
      remote.calls.filter((call) => call.argv[0] === '/usr/bin/ln'),
    ).toHaveLength(1);
    expect(
      remote.calls.filter((call) => call.argv[0] === '/usr/bin/chmod'),
    ).toHaveLength(1);
    expect(createReadStream).not.toHaveBeenCalled();
    expect(verifyUnchanged).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(
      remote.calls.filter(
        (call) =>
          call.argv[0] === first.artifact.remotePath &&
          call.argv[3] === 'converge',
      ),
    ).toHaveLength(2);
  });

  it('reuses an exact published artifact after pre-cleaning its interrupted upload link', async () => {
    const fixture = await makeFixture();
    const staleUploadBytes = Buffer.from('stale hard-link source');
    const remote = makeRemote(fixture, {
      cachedArtifactBytes: fixture.artifactBytes,
      staleUploadBytes,
    });
    const harness = makeActivator(fixture, remote);

    const evidence = await harness.activator.activate(harness.input);
    const temporaryPath = join(
      SINGLE_NODE_DEPLOYMENT_ROOT,
      fixture.desired.deploymentInstanceId,
      'artifacts',
      fixture.desired.artifact.artifactId,
      `.app-sea.upload-${fixture.incarnationId}`,
    );

    expect(remote.files.has(temporaryPath)).toBe(false);
    expect(remote.files.get(evidence.artifact.remotePath)).toEqual(
      fixture.artifactBytes,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
      false,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/ln')).toBe(
      false,
    );
  });

  it('preserves cache-hit activation and held-source close failures together', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, {
      cachedArtifactBytes: fixture.artifactBytes,
      convergeArtifactId: `waf1_${'A'.repeat(43)}`,
    });
    const harness = makeActivator(fixture, remote);
    const closeError = new Error('held source close failed');
    const close = jest.fn(async () => {
      throw closeError;
    });
    const input = /** @type {Record<string, any>} */ ({
      ...harness.input,
      artifactSource: Object.freeze({
        observation: Object.freeze({
          artifactId: fixture.desired.artifact.artifactId,
          byteDigest: fixture.desired.artifact.byteDigest,
          size: fixture.desired.artifact.size,
        }),
        createReadStream: jest.fn(() => {
          throw new Error('cache hit must not open an upload stream');
        }),
        verifyUnchanged: jest.fn(),
        close,
      }),
    });
    delete input.artifactPath;

    const error = await harness.activator
      .activate(input)
      .catch((value) => value);

    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toHaveLength(2);
    expect(error.errors[0]).toEqual(
      expect.objectContaining({
        message: expect.stringMatching(/exact desired artifact active/iu),
      }),
    );
    expect(error.errors[1]).toBe(closeError);
    expect(close).toHaveBeenCalledTimes(1);
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
      false,
    );
  });

  it('fails closed on corrupt or unsafe content-addressed cache entries', async () => {
    const fixture = await makeFixture();
    const wrongBytes = Buffer.alloc(fixture.artifactBytes.length, 0x78);
    const variants = [
      {
        options: { cachedArtifactBytes: wrongBytes },
        message: /SHA-256 does not match/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedExecutable: false,
        },
        message: /not executable/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedType: 'l',
        },
        message: /entry conflicts/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedType: 'p',
        },
        message: /entry conflicts/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedMode: '700',
        },
        message: /entry conflicts/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedUid: SINGLE_NODE_RUNTIME_ACCOUNT.uid + 1,
        },
        message: /entry conflicts/iu,
      },
      {
        options: {
          cachedArtifactBytes: fixture.artifactBytes,
          cachedLinks: 2,
        },
        message: /entry conflicts/iu,
      },
      {
        options: { artifactEntryOutput: 'not-canonical-framing' },
        message: /entry conflicts/iu,
      },
      {
        options: { artifactInspectionFailure: true },
        message: /could not be inspected safely/iu,
      },
    ];

    for (const variant of variants) {
      const remote = makeRemote(fixture, variant.options);
      const harness = makeActivator(fixture, remote);
      await expect(harness.activator.activate(harness.input)).rejects.toThrow(
        variant.message,
      );
      expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
        false,
      );
      expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/ln')).toBe(
        false,
      );
      expect(remote.calls.some((call) => call.argv[1] === 'wharfie')).toBe(
        false,
      );
    }
  });

  it('prunes only stale content-addressed wrapper directories across A/B/C/D releases', async () => {
    const fixture = await makeFixture();
    const releaseA = artifactId('release-a');
    const releaseB = artifactId('release-b');
    const releaseC = artifactId('release-c');
    const releaseD = fixture.desired.artifact.artifactId;
    const remote = makeRemote(fixture, {
      artifactEntries: [releaseA, releaseB, releaseC].map((name) => ({
        name,
        type: 'd',
      })),
    });
    const harness = makeActivator(fixture, remote);
    const retainedArtifactIds = [releaseB, releaseC, releaseD].sort();

    const request = {
      ...harness.input,
      retainedArtifactIds,
    };

    const first = await harness.activator.activate(request);
    const retried = await harness.activator.activate(request);

    expect(retried).toEqual(first);
    expect([...remote.artifactEntries.keys()].sort()).toEqual(
      retainedArtifactIds,
    );
    expect(
      remote.calls
        .filter(
          (call) => call.argv[0] === '/usr/bin/rm' && call.argv[1] === '-rf',
        )
        .map((call) => call.argv),
    ).toEqual([
      [
        '/usr/bin/rm',
        '-rf',
        '--',
        join(
          SINGLE_NODE_DEPLOYMENT_ROOT,
          fixture.desired.deploymentInstanceId,
          'artifacts',
          releaseA,
        ),
      ],
    ]);
  });

  it.each([
    {
      entry: { name: 'loose-wrapper', type: 'f' },
      message: /unexpected entry name/iu,
    },
    {
      entry: { name: artifactId('symlink-wrapper'), type: 'l' },
      message: /unexpected entry type/iu,
    },
  ])(
    'fails closed on unexpected artifact-root names or types',
    async ({ entry, message }) => {
      const fixture = await makeFixture();
      const remote = makeRemote(fixture, { artifactEntries: [entry] });
      const harness = makeActivator(fixture, remote);

      await expect(harness.activator.activate(harness.input)).rejects.toThrow(
        message,
      );

      expect(
        remote.calls.some(
          (call) => call.argv[0] === '/usr/bin/rm' && call.argv[1] === '-rf',
        ),
      ).toBe(false);
    },
  );

  it('requires bounded canonical retention authority containing the target', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const harness = makeActivator(fixture, remote);
    const other = artifactId('other-release');

    await expect(
      harness.activator.activate({
        ...harness.input,
        retainedArtifactIds: [other],
      }),
    ).rejects.toThrow(/must include the activation target/iu);
    await expect(
      harness.activator.activate({
        ...harness.input,
        retainedArtifactIds: [
          fixture.desired.artifact.artifactId,
          fixture.desired.artifact.artifactId,
        ],
      }),
    ).rejects.toThrow(/unique and lexicographically sorted/iu);
    await expect(
      harness.activator.activate({
        ...harness.input,
        retainedArtifactIds: [
          artifactId('one'),
          artifactId('two'),
          artifactId('three'),
          fixture.desired.artifact.artifactId,
        ].sort(),
      }),
    ).rejects.toThrow(/must contain 1-3 canonical artifact IDs/iu);
    expect(remote.calls).toHaveLength(0);
  });

  it('refuses a bootstrap marker from another incarnation before upload', async () => {
    const fixture = await makeFixture();
    const bootstrapIdentity = JSON.parse(
      JSON.stringify(fixture.bootstrapIdentity),
    );
    bootstrapIdentity.incarnationId = createSingleNodeDeploymentIncarnationId(
      Buffer.alloc(32, 9),
    );
    const remote = makeRemote(fixture, { bootstrapIdentity });
    const harness = makeActivator(fixture, remote);

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /bootstrap identity does not match/iu,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
      false,
    );
  });

  it('refuses a remote SHA-256 mismatch before publishing or executing bytes', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, { corruptDigest: true });
    const harness = makeActivator(fixture, remote);

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /SHA-256 does not match/iu,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/ln')).toBe(
      false,
    );
    expect(remote.calls.some((call) => call.argv[1] === 'wharfie')).toBe(false);
  });

  it('refuses a convergence receipt for another artifact without trusting stderr', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, {
      convergeArtifactId: `waf1_${'A'.repeat(43)}`,
    });
    const harness = makeActivator(fixture, remote);

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /exact desired artifact active/iu,
    );
    expect(
      remote.calls.filter((call) => call.argv[3] === 'status'),
    ).toHaveLength(0);
  });

  it('bounds readiness polling and never uploads to an unready host', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, {
      readinessFailures:
        SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS + 1,
    });
    const harness = makeActivator(fixture, remote);

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /bounded deadline/iu,
    );
    expect(
      remote.calls.filter(
        (call) =>
          call.argv[0] === '/usr/bin/test' &&
          call.argv[2] === SINGLE_NODE_BOOTSTRAP_COMPLETE_PATH,
      ),
    ).toHaveLength(SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS);
    expect(harness.sleep).toHaveBeenCalledTimes(
      SINGLE_NODE_REMOTE_ACTIVATION_MAX_READINESS_ATTEMPTS - 1,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
      false,
    );
  });

  it('cross-checks held local bytes against desired state before upload', async () => {
    const fixture = await makeFixture();
    await writeFile(fixture.artifactPath, 'different artifact bytes');
    const remote = makeRemote(fixture);
    const harness = makeActivator(fixture, remote);

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /local artifact source does not match/iu,
    );
    expect(remote.calls.some((call) => call.argv[0] === '/usr/bin/dd')).toBe(
      false,
    );
  });

  it('validates an independent frozen evidence document and refuses tampering or authority drift', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const harness = makeActivator(fixture, remote);
    const evidence = await harness.activator.activate(harness.input);
    const serialized = JSON.parse(JSON.stringify(evidence));

    const validated = validateSingleNodeRemoteActivationEvidence(
      serialized,
      evidenceContext(fixture, evidence),
    );

    expect(validated).toEqual(evidence);
    expect(validated).not.toBe(serialized);
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.artifact)).toBe(true);
    serialized.artifact.remotePath = `${serialized.artifact.remotePath}-other`;
    expect(validated.artifact.remotePath).toBe(evidence.artifact.remotePath);
    expect(() =>
      validateSingleNodeRemoteActivationEvidence(
        serialized,
        evidenceContext(fixture, evidence),
      ),
    ).toThrow(/artifact does not match/iu);

    const wrongId = JSON.parse(JSON.stringify(evidence));
    wrongId.activationEvidenceId = `wsne1_${'A'.repeat(43)}`;
    expect(() =>
      validateSingleNodeRemoteActivationEvidence(
        wrongId,
        evidenceContext(fixture, evidence),
      ),
    ).toThrow(/activationEvidenceId does not match/iu);
    expect(() =>
      validateSingleNodeRemoteActivationEvidence(evidence, {
        ...evidenceContext(fixture, evidence),
        incarnationId: createSingleNodeDeploymentIncarnationId(
          Buffer.alloc(32, 10),
        ),
      }),
    ).toThrow(/exact deployment authority/iu);
    expect(() =>
      validateSingleNodeRemoteActivationEvidence(evidence, {
        ...evidenceContext(fixture, evidence),
        sshHostKeyFingerprint: `SHA256:${'I'.repeat(43)}`,
      }),
    ).toThrow(/host key does not match/iu);
    expect(() =>
      validateSingleNodeRemoteActivationEvidence(evidence, {
        ...evidenceContext(fixture, evidence),
        sshPublicKeyFingerprint: `SHA256:${'M'.repeat(43)}`,
      }),
    ).toThrow(/bootstrap key does not match/iu);
  });

  it('pre-cleans and reuses one deterministic incarnation-owned upload path', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture, {
      staleUploadBytes: Buffer.from('stale interrupted upload'),
    });
    const harness = makeActivator(fixture, remote);

    const evidence = await harness.activator.activate(harness.input);
    const expectedTemporaryPath = join(
      SINGLE_NODE_DEPLOYMENT_ROOT,
      fixture.desired.deploymentInstanceId,
      'artifacts',
      fixture.desired.artifact.artifactId,
      `.app-sea.upload-${fixture.incarnationId}`,
    );
    const staleRemovalIndex = remote.calls.findIndex(
      (call) =>
        call.argv[0] === '/usr/bin/rm' &&
        call.argv[3] === expectedTemporaryPath,
    );
    const uploadIndex = remote.calls.findIndex(
      (call) =>
        call.argv[0] === '/usr/bin/dd' &&
        call.argv[1] === `of=${expectedTemporaryPath}`,
    );

    expect(staleRemovalIndex).toBeGreaterThanOrEqual(0);
    expect(uploadIndex).toBeGreaterThan(staleRemovalIndex);
    const uploadCalls = remote.calls.filter(
      (call) => call.argv[0] === '/usr/bin/dd',
    );
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].argv).toEqual([
      '/usr/bin/dd',
      `of=${expectedTemporaryPath}`,
      'bs=65536',
      'status=none',
      'conv=excl,fsync',
    ]);
    expect(new Set(uploadCalls.map((call) => call.argv[1]))).toEqual(
      new Set([`of=${expectedTemporaryPath}`]),
    );
    expect(remote.files.has(expectedTemporaryPath)).toBe(false);
    expect(remote.files.get(evidence.artifact.remotePath)).toEqual(
      fixture.artifactBytes,
    );
  });

  it('closes the held source when post-open source setup fails', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const close = jest.fn(async () => {});
    const openArtifactSource = jest.fn(
      async (/** @type {string} */ _artifactPath) => ({
        observation: {
          artifactId: fixture.desired.artifact.artifactId,
          byteDigest: fixture.desired.artifact.byteDigest,
          size: fixture.desired.artifact.size + 1,
        },
        createReadStream: jest.fn(),
        verifyUnchanged: jest.fn(),
        close,
      }),
    );
    const harness = makeActivator(fixture, remote, {
      openArtifactSource,
    });

    await expect(harness.activator.activate(harness.input)).rejects.toThrow(
      /local artifact source does not match/iu,
    );
    expect(openArtifactSource).toHaveBeenCalledWith(fixture.artifactPath);
    expect(close).toHaveBeenCalledTimes(1);
    expect(
      remote.calls.some((call) => call.argv[0] === '/usr/bin/install'),
    ).toBe(false);
  });

  it('streams an already-authenticated embedded source without reopening a path', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const close = jest.fn(async () => {});
    const openArtifactSource = jest.fn(async () => {
      throw new Error('artifact path must not be opened');
    });
    const observation = Object.freeze({
      artifactId: fixture.desired.artifact.artifactId,
      byteDigest: fixture.desired.artifact.byteDigest,
      size: fixture.desired.artifact.size,
    });
    const artifactSource = Object.freeze({
      observation,
      createReadStream: () => Readable.from([fixture.artifactBytes]),
      verifyUnchanged: async () => observation,
      close,
    });
    const harness = makeActivator(fixture, remote, { openArtifactSource });
    const input = /** @type {Record<string, any>} */ ({
      ...harness.input,
      artifactSource,
    });
    delete input.artifactPath;

    const evidence = await harness.activator.activate(input);

    expect(evidence.artifact.artifactId).toBe(
      fixture.desired.artifact.artifactId,
    );
    expect(openArtifactSource).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(remote.files.get(evidence.artifact.remotePath)).toEqual(
      fixture.artifactBytes,
    );
  });

  it('requires exactly one filesystem path or held artifact source', async () => {
    const fixture = await makeFixture();
    const remote = makeRemote(fixture);
    const harness = makeActivator(fixture, remote);

    await expect(
      harness.activator.activate({
        ...harness.input,
        artifactSource: {},
      }),
    ).rejects.toThrow(/exactly one artifactPath or artifactSource/iu);
    const neither = /** @type {Record<string, any>} */ ({
      ...harness.input,
    });
    delete neither.artifactPath;
    await expect(harness.activator.activate(neither)).rejects.toThrow(
      /exactly one artifactPath or artifactSource/iu,
    );
    expect(remote.calls).toHaveLength(0);
  });
});
