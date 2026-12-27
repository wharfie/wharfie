/* eslint-disable jsdoc/require-param, jsdoc/require-returns, jsdoc/require-param-description -- Disposable integration proof uses bounded procedural helpers. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBoundedProcessRunner } from '../src/core/runtime/bounded-process.js';
import { sha256Base64Url } from '../src/core/runtime/content-id.js';
import { createDeploymentOpenSshTransport } from '../src/core/runtime/deployment-openssh-transport.js';
import { createDeploymentSshIdentityStore } from '../src/core/runtime/deployment-ssh-identity.js';
import {
  createHetznerProvisionedResourceRecord,
  createHetznerProvisioningMutationAttempt,
  createHetznerSingleNodeProvisioningIntent,
} from '../src/core/runtime/providers/hetzner/single-node-provisioning.js';
import { resolveHetznerSingleNodePlan } from '../src/core/runtime/providers/hetzner/single-node-plan.js';
import { createSingleNodeCloudInit } from '../src/core/runtime/single-node-cloud-init.js';
import { createSingleNodeDeploymentDesired } from '../src/core/runtime/single-node-deployment-desired.js';
import { createSingleNodeDeploymentIncarnationId } from '../src/core/runtime/single-node-deployment-identity.js';
import {
  SINGLE_NODE_DEPLOYMENT_MODE,
  SINGLE_NODE_MACHINE,
  createSingleNodeDeploymentIntent,
} from '../src/core/runtime/single-node-deployment-intent.js';
import {
  advanceSingleNodeDeploymentJournal,
  completeSingleNodeDeploymentMutation,
  createSingleNodeDeploymentJournalStore,
  prepareSingleNodeDeploymentMutation,
  prepareSingleNodeDeploymentReleaseUpdate,
  recordSingleNodeDeploymentActivation,
  recordSingleNodeDeploymentResource,
  recordSingleNodeDeploymentSshHost,
  settleSingleNodeDeploymentReleaseTransition,
} from '../src/core/runtime/single-node-deployment-journal.js';
import {
  createSingleNodeRemoteActivator,
  getSingleNodeRemoteArtifactPaths,
  prepareRemoteDrainFence,
} from '../src/core/runtime/single-node-remote-activation.js';
import { drainRelease } from '../src/core/runtime/services/systemd-drain-fence.js';
import { createPackageTarball } from './package-verification.js';
import { remoteRecoveryServiceFailureContext } from './remote-recovery-diagnostics.js';
// Keep the independent builder in the proof's checked import graph. Importing
// it performs no work; only the separate process invokes its entrypoint.
import { assertMatchingRemoteRecoveryPayloadRecords } from './remote-recovery-package-child.js';

const ROOT = '/var/tmp/wharfie-systemd-proof';
const APP_ID = 'remote-recovery-proof';
const UNIT = `wharfie-${APP_ID}.service`;
const MARKERS = '/home/wharfie/remote-recovery-markers.jsonl';
const BOOTSTRAP = '/etc/wharfie/bootstrap-v1.json';
const DATA_ROOT = `${ROOT}/controller`;
const ADDRESS = '127.0.0.1';
let currentPhase = 'preflight';
let lastProcess = null;
let failedProcess = null;
let failedRemoteService = null;
let recoveryUnit = null;
let ownsProofRoot = false;
const LOCATION = Object.freeze({
  id: 1,
  name: 'fsn1',
  city: 'Falkenstein',
  country: 'DE',
  networkZone: 'eu-central',
});

/** Execute one bounded process without a shell. */
function run(file, args, options = /** @type {Record<string, any>} */ ({})) {
  const result = spawnSync(file, args, {
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeout || 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  lastProcess = {
    executable: path.basename(file),
    status: result.status,
    signal: result.signal,
  };
  if (result.error || (!options.allowFailure && result.status !== 0)) {
    failedProcess = lastProcess;
  }
  if (result.error) throw result.error;
  if (!options.allowFailure) {
    assert.equal(
      result.status,
      0,
      `${path.basename(file)} failed (exit ${result.status}, signal ${result.signal}): ${result.stderr || result.stdout}`,
    );
  }
  return result;
}

/** Parse the complete single-document public command output. */
function json(result) {
  return JSON.parse(result.stdout.trim());
}

/** Write one private proof receipt without overwriting previous evidence. */
function receipt(name, value) {
  const bytes = `${JSON.stringify(value, null, 2)}\n`;
  assert.ok(
    Buffer.byteLength(bytes) <= 256 * 1024,
    'proof receipt exceeds 256 KiB',
  );
  writeFileSync(path.join(ROOT, name), bytes, {
    mode: 0o600,
    flag: 'wx',
  });
}

/** Expose phases without retaining child logs or sensitive key material. */
function announce(phase) {
  currentPhase = phase;
  process.stdout.write(
    `${JSON.stringify({ phase, at: new Date().toISOString() })}\n`,
  );
}

/** Read only the finite package phase protocol after a builder process fails. */
function readPackageProgress() {
  try {
    const selected = path.join(ROOT, 'package-progress.json');
    assert.ok(statSync(selected).size <= 4096);
    const progress = JSON.parse(readFileSync(selected, 'utf8'));
    assert.ok(['guest', 'controller'].includes(progress.pass));
    assert.ok(
      ['resolve', 'prepare', 'build', 'download', 'publish'].includes(
        progress.phase,
      ),
    );
    assert.ok(Number.isSafeInteger(progress.rssBytes) && progress.rssBytes > 0);
    return {
      pass: progress.pass,
      phase: progress.phase,
      rssBytes: progress.rssBytes,
    };
  } catch {
    return null;
  }
}

/** Poll one finite observation under an overall monotonic deadline. */
async function waitFor(observe, predicate, label, timeout = 120_000) {
  const end = performance.now() + timeout;
  let observed;
  while (performance.now() < end) {
    observed = observe();
    if (predicate(observed)) return observed;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} timed out: ${JSON.stringify(observed)}`);
}

/** Synthetic provider inventory only; this helper never calls a provider. */
function syntheticProviderApi() {
  return {
    listLocations: async () => [LOCATION],
    listServerTypes: async () =>
      ['cx23', 'cpx12', 'cpx22'].map((name, index) => ({
        id: 100 + index,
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
            recommended: index === 0,
            deprecation: null,
          },
        ],
      })),
    listImages: async () => [
      {
        id: 300001,
        name: 'ubuntu-24.04',
        description: 'Synthetic Ubuntu selection for disposable SSH proof',
        type: 'system',
        status: 'available',
        architecture: 'x86',
        osFlavor: 'ubuntu',
        osVersion: '24.04',
        rapidDeploy: true,
        deprecation: null,
      },
    ],
    listFirewalls: async () => [],
    listPrimaryIps: async () => [],
    listServers: async () => [],
  };
}

/** Build through the installed candidate, retaining a real x64 guest artifact. */
async function buildArtifacts(repoRoot, drain, timerDelayMs) {
  const consumer = path.join(ROOT, 'consumer');
  mkdirSync(consumer, { mode: 0o700 });
  writeFileSync(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      name: 'wharfie-remote-recovery-consumer',
      version: '0.0.0',
      private: true,
      type: 'module',
    }),
  );
  const packed = createPackageTarball();
  try {
    run(
      path.join(path.dirname(process.execPath), 'npm'),
      ['install', '--no-audit', '--no-fund', packed.tarballPath],
      {
        cwd: consumer,
        timeout: 600_000,
        env: { ...process.env, npm_config_cache: path.join(ROOT, 'npm-cache') },
      },
    );
  } finally {
    packed.cleanup();
  }
  const installed = path.join(consumer, 'node_modules/@wharfie/wharfie');
  const fixture = path.join(consumer, 'app');
  cpSync(path.join(repoRoot, 'test/fixtures/apps/systemd-service'), fixture, {
    recursive: true,
  });
  const manifestPath = path.join(fixture, 'wharfie.app.js');
  let manifest = readFileSync(manifestPath, 'utf8')
    .replace('../../../../src/app.js', '@wharfie/wharfie/app')
    .replace('systemd-service-proof', APP_ID)
    .replace('delayMs: 180_000', `delayMs: ${timerDelayMs}`);
  manifest = manifest
    .replace(
      "        {\n          id: 'resume-after-reboot',\n          kind: 'signal',\n        },\n",
      '',
    )
    .replace("step: 'resume-after-reboot'", "step: 'before-reboot'");
  assert.ok(!manifest.includes("kind: 'signal'"));
  writeFileSync(manifestPath, manifest);
  const activityPath = path.join(fixture, 'activity.js');
  writeFileSync(
    activityPath,
    readFileSync(activityPath, 'utf8').replace(
      '__WHARFIE_SYSTEMD_PROOF_RELEASE__',
      'remote-recovery',
    ),
  );
  const packagePass = (pass, name = pass) => {
    const resultPath = path.join(ROOT, `${name}-package-result.json`);
    announce(`${name}-package-started`);
    const child = run(
      process.execPath,
      [
        fileURLToPath(
          new URL('./remote-recovery-package-child.js', import.meta.url),
        ),
        pass,
        installed,
        fixture,
        path.join(ROOT, `${name}-build`),
        resultPath,
      ],
      { timeout: 600_000 },
    );
    // Child output is limited to progress emitted by the bounded package port;
    // do not forward arbitrary builder stdout into retained proof receipts.
    for (const line of child.stdout.split('\n')) {
      try {
        const progress = JSON.parse(line);
        if (
          progress.pass === pass &&
          ['resolve', 'prepare', 'build', 'download', 'publish'].includes(
            progress.phase,
          )
        ) {
          process.stdout.write(
            `${JSON.stringify({ pass, phase: progress.phase, rssBytes: progress.rssBytes })}\n`,
          );
        }
      } catch {
        // Only our finite progress protocol is relayed.
      }
    }
    assert.ok(statSync(resultPath).size <= 1024 * 1024);
    return JSON.parse(readFileSync(resultPath, 'utf8'));
  };
  const guest = packagePass('guest');
  announce('guest-x64-sea-packaged');
  const outer = packagePass('controller');
  assert.equal(guest.artifacts.length, 1);
  assert.equal(outer.artifacts.length, 1);
  assertMatchingRemoteRecoveryPayloadRecords(
    outer.deploymentPayload.artifactRecord,
    guest.artifacts[0].record,
  );
  assert.equal(guest.revision.revisionId, outer.revision.revisionId);
  assert.equal(guest.artifacts[0].record.target.architecture, 'x64');
  announce('self-deployable-controller-sea-packaged');
  if (!drain) return { guest, outer, next: null };
  writeFileSync(
    activityPath,
    readFileSync(activityPath, 'utf8').replace(
      "'remote-recovery'",
      "'remote-recovery-next'",
    ),
  );
  const next = packagePass('controller', 'next-controller');
  assert.notEqual(next.revision.revisionId, guest.revision.revisionId);
  assert.notEqual(
    next.deploymentPayload.artifactRecord.artifactId,
    guest.artifacts[0].record.artifactId,
  );
  return { guest, outer, next };
}

/** Run the real packaged remote crash/recovery journey in an owned Linux VM. */
export async function verifySingleNodeRemoteRecovery(repoRoot) {
  assert.equal(process.platform, 'linux');
  assert.equal(process.versions.node, '24.13.1');
  assert.ok((process.getuid?.() || 0) > 0);
  const disposableMode = process.env.WHARFIE_SYSTEMD_PROOF_DISPOSABLE;
  const action = process.env.WHARFIE_REMOTE_RECOVERY_ACTION ?? 'repair';
  assert.ok(['repair', 'restore', 'update'].includes(action));
  assert.ok(['lima', 'owned-linux', 'github-actions'].includes(disposableMode));
  if (disposableMode === 'github-actions') {
    assert.equal(process.env.GITHUB_ACTIONS, 'true');
    assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
    assert.equal(process.arch, 'x64');
  }
  assert.match(
    process.env.WHARFIE_SYSTEMD_PROOF_COMMIT || '',
    /^[0-9a-f]{40}$/,
  );
  assert.equal(
    existsSync(ROOT),
    false,
    'remote proof requires its exact fresh owned root',
  );
  mkdirSync(ROOT, { mode: 0o700 });
  ownsProofRoot = true;
  receipt('.remote-recovery-owned.json', { uid: process.getuid(), root: ROOT });
  assert.equal(existsSync(BOOTSTRAP), false);
  assert.equal(existsSync(MARKERS), false);
  const uid = Number(run('/usr/bin/id', ['-u', 'wharfie']).stdout.trim());
  assert.equal(uid, 60706, 'the proof requires the production runtime account');
  const guestEnvironment = [
    'HOME=/home/wharfie',
    'USER=wharfie',
    'LOGNAME=wharfie',
    'PATH=/usr/bin:/bin',
    `XDG_RUNTIME_DIR=/run/user/${uid}`,
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`,
  ];
  const guestPrefix = [
    '-n',
    '-u',
    'wharfie',
    '/usr/bin/env',
    '-i',
    ...guestEnvironment,
  ];
  const asGuest = (
    file,
    args,
    options = /** @type {Record<string, any>} */ ({}),
  ) => run('/usr/bin/sudo', [...guestPrefix, file, ...args], options);
  // The packaged controller owns its SSH transport, so the initial activation
  // observer cannot see its failures. Sample systemd without opening a store
  // or replacing the failed command in the receipt. Never collect unit logs.
  const observeRecoveryUnit = () => {
    const { status, stdout, error } = spawnSync(
      '/usr/bin/sudo',
      [
        ...guestPrefix,
        '/usr/bin/systemctl',
        '--user',
        'show',
        UNIT,
        '--no-pager',
        '--property=ActiveState,SubState,MainPID,Result,ExecMainStatus,NRestarts',
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 1024,
      },
    );
    return !error && status === 0 ? stdout.trim() : null;
  };
  let remotePath;
  try {
    const x64ProbePath =
      process.arch === 'x64'
        ? process.execPath
        : '/opt/wharfie-proof-x64-node/bin/node';
    const guestExecutionProbe = asGuest(x64ProbePath, [
      '-p',
      'process.arch + ":" + process.version',
    ]).stdout.trim();
    assert.equal(guestExecutionProbe, 'x64:v24.13.1');
    announce('real-x64-node-execution-ready');
    // Staging two x64 artifacts and observing the full drain timeout can
    // take over three minutes under emulation. Keep the timer pending until
    // SIGKILL, then allow it to fire as soon as the source restarts.
    const drain = action !== 'repair';
    const drainTimerMs = process.arch === 'x64' ? 240_000 : 420_000;
    const { guest, outer, next } = await buildArtifacts(
      repoRoot,
      drain,
      drain ? drainTimerMs : 60_000,
    );
    const artifact = guest.artifacts[0];
    let outerPath = outer.artifacts[0].path;
    const environment = {
      PATH: '/usr/bin:/bin',
      HOME: process.env.HOME,
      LANG: 'C',
      WHARFIE_DATA_ROOT: path.join(ROOT, 'outer-runtime'),
    };
    const app = (
      args,
      options = /** @type {Record<string, any>} */ ({}),
      controller = outerPath,
    ) =>
      run(controller, ['wharfie', ...args], {
        ...options,
        env: environment,
      });
    const intent = createSingleNodeDeploymentIntent({
      // Keep the proof's lock port (62386) outside Linux's default ephemeral SSH client range.
      deployment: { id: 'recovery-proof' },
      appId: APP_ID,
      target: artifact.record.target,
      mode: SINGLE_NODE_DEPLOYMENT_MODE,
      machine: SINGLE_NODE_MACHINE,
      access: { kind: 'public-ssh', allowedIpv4: ['127.0.0.1/32'] },
      provider: { kind: 'hetzner', location: LOCATION.name },
    });
    const desired = createSingleNodeDeploymentDesired({
      intent,
      revision: guest.revision,
      artifactRecord: artifact.record,
      observation: {
        artifactId: artifact.record.artifactId,
        byteDigest: artifact.record.byteDigest,
        size: artifact.record.size,
      },
    });
    const instance = desired.deploymentInstanceId;
    const incarnationId = createSingleNodeDeploymentIncarnationId(
      randomBytes(32),
    );
    const store = createSingleNodeDeploymentJournalStore({
      appId: APP_ID,
      deploymentInstanceId: instance,
      dataRoot: DATA_ROOT,
    });
    await store.prepareStorage();
    const identityStore = createDeploymentSshIdentityStore({
      root: path.join(DATA_ROOT, 'single-node-deployment-ssh/v1'),
      runProcess: createBoundedProcessRunner(),
    });
    const identity = await identityStore.ensureIdentity({
      deploymentInstanceId: instance,
      incarnationId,
    });
    const bootstrap = createSingleNodeCloudInit({
      deploymentInstanceId: instance,
      incarnationId,
      publicKey: identity.publicKey,
      publicKeyFingerprint: identity.publicKeyFingerprint,
    });
    const bootstrapSource = path.join(ROOT, 'bootstrap.json');
    receipt('bootstrap.json', bootstrap.bootstrapIdentity);
    run('/usr/bin/sudo', [
      '-n',
      '/usr/bin/install',
      '-m',
      '0644',
      bootstrapSource,
      BOOTSTRAP,
    ]);
    run('/usr/bin/sudo', [
      '-n',
      '/usr/bin/touch',
      '/var/lib/wharfie-bootstrap-v1.complete',
    ]);
    const publicKeyPath = path.join(ROOT, 'authorized_keys');
    writeFileSync(publicKeyPath, `${identity.publicKey}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    run('/usr/bin/sudo', [
      '-n',
      '/usr/bin/install',
      '-m',
      '0600',
      '-o',
      'wharfie',
      '-g',
      'wharfie',
      publicKeyPath,
      '/home/wharfie/.ssh/authorized_keys',
    ]);

    const plan = await resolveHetznerSingleNodePlan({
      desired,
      api: syntheticProviderApi(),
    });
    const providerIntent = {
      provider: 'hetzner',
      intent: createHetznerSingleNodeProvisioningIntent({
        plan,
        incarnationId,
        ownershipNonces: {
          firewall: sha256Base64Url(randomBytes(32)),
          primaryIp: sha256Base64Url(randomBytes(32)),
          server: sha256Base64Url(randomBytes(32)),
        },
        cloudInitDigest: bootstrap.digest,
      }),
    };
    let journal = await store.initialize({ desired, providerIntent });
    const commit = async (next) => {
      journal = await store.commit({
        expectedGeneration: journal.generation,
        expectedJournalId: journal.journalId,
        next,
      });
    };
    await commit(advanceSingleNodeDeploymentJournal(journal, 'provisioning'));
    for (const [index, role] of ['firewall', 'primaryIp', 'server'].entries()) {
      await commit(
        prepareSingleNodeDeploymentMutation(
          journal,
          createHetznerProvisioningMutationAttempt(providerIntent.intent, role),
        ),
      );
      await commit(
        completeSingleNodeDeploymentMutation(
          journal,
          createHetznerProvisionedResourceRecord(
            providerIntent.intent,
            role,
            101 + index,
          ),
        ),
      );
      if (role !== 'firewall') {
        await commit(
          recordSingleNodeDeploymentResource(journal, {
            ...journal.resources.find((entry) => entry.role === role),
            publicIpv4: ADDRESS,
          }),
        );
      }
    }
    await commit(advanceSingleNodeDeploymentJournal(journal, 'provisioned'));
    remotePath = getSingleNodeRemoteArtifactPaths(
      desired,
      incarnationId,
    ).remoteArtifactPath;
    announce('initial-real-ssh-service-activation');
    const activation = await createSingleNodeRemoteActivator({
      runProcess: createBoundedProcessRunner(),
      createTransport(options) {
        const transport = createDeploymentOpenSshTransport(options);
        return {
          async runRemoteArgv(request) {
            const outcome = await transport.runRemoteArgv(request);
            const context = remoteRecoveryServiceFailureContext(
              remotePath,
              request,
              outcome,
            );
            if (context) {
              // These two proof-owned public commands receive no secrets. Keep
              // only their bounded result, never SSH argv, input or environment.
              failedRemoteService = context;
              process.stderr.write(`${JSON.stringify(failedRemoteService)}\n`);
            }
            return outcome;
          },
        };
      },
    }).activate({
      desired,
      incarnationId,
      providerAddress: ADDRESS,
      retainedArtifactIds: [artifact.record.artifactId],
      sshIdentity: identity,
      artifactPath: artifact.path,
    });
    remotePath = activation.artifact.remotePath;
    await commit(
      recordSingleNodeDeploymentSshHost(journal, {
        address: ADDRESS,
        ...activation.sshHostKey,
      }),
    );
    await commit(advanceSingleNodeDeploymentJournal(journal, 'activating'));
    await commit(recordSingleNodeDeploymentActivation(journal, activation));
    await commit(settleSingleNodeDeploymentReleaseTransition(journal));
    await commit(advanceSingleNodeDeploymentJournal(journal, 'active'));
    announce('synthetic-journal-real-ssh-activation');

    const selectors = [
      '--deployment-instance',
      instance,
      '--data-root',
      DATA_ROOT,
    ];
    const exec = (argv, options = /** @type {Record<string, any>} */ ({})) =>
      app(['deployment', 'exec', ...selectors, '--', ...argv], options);
    const inspectArgs = [
      'deployment',
      'coordinator',
      'inspect',
      ...selectors,
      '--json',
    ];
    const inspectCoordinator = () => json(app(inspectArgs));
    // systemd retries every five seconds. A controller observation may catch
    // the failed start rather than the gap between attempts. Repeat only an
    // explicit preflight refusal, always with the exact same request.
    const afterKill = async (args) => {
      if (!next) return json(app(args));
      const result = await waitFor(
        () => app(args, { allowFailure: true }),
        (attempt) => {
          if (attempt.status === 0) return true;
          assert.equal(attempt.status, 1);
          assert.match(
            attempt.stderr,
            /was not attempted: .*running or starting/,
          );
          return false;
        },
        'coordinator command between automatic restarts',
        60_000,
      );
      return json(result);
    };
    const takeoverRequest = (inspectionFile) => [
      'deployment',
      'coordinator',
      'takeover',
      ...selectors,
      '--inspection-file',
      inspectionFile,
      '--coordinator-id',
      `remote-proof-${randomUUID()}`,
      '--request-id',
      `remote-proof-${randomUUID()}`,
      '--confirm-authority-replacement',
      '--json',
    ];
    const service = () =>
      json(
        asGuest(remotePath, [
          'wharfie',
          'service',
          'status',
          ...(next ? ['--retained-transition'] : []),
          '--json',
        ]),
      );
    const inspectRun = (runId) =>
      json(
        asGuest(remotePath, [
          'wharfie',
          'inspect',
          '--run-id',
          runId,
          '--json',
        ]),
      );
    const markers = () => {
      const bytes = run('/usr/bin/sudo', [
        '-n',
        '/usr/bin/cat',
        '--',
        MARKERS,
      ]).stdout.trim();
      return bytes ? bytes.split('\n').map((line) => JSON.parse(line)) : [];
    };
    const before = service();
    assert.equal(before.health, 'healthy');
    const started = json(exec(['wharfie', 'start', '--json', '--', MARKERS]));
    const waiting = await waitFor(
      () => inspectRun(started.runId),
      (view) => view.workflowCursor?.disposition === 'TIMER_WAITING',
      'durable timer admission',
    );
    announce('durable-timer-waiting');
    const beforeMarkers = markers();
    assert.deepEqual(
      beforeMarkers.map((entry) => entry.stepIndex),
      [0],
    );
    const outputArgs = [
      'wharfie',
      'output',
      '--run-id',
      started.runId,
      '--confirm-sensitive-output',
      '--json',
    ];
    const firstOutput = json(asGuest(remotePath, outputArgs)).outputs[0];
    assert.equal(firstOutput.stepId, 'before-reboot');
    assert.equal(firstOutput.value.stepIndex, 1);
    let predecessor = inspectCoordinator();
    assert.equal(predecessor.observedAuthority.status, 'ACTIVE');
    let pid = service().systemd.mainPid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    asGuest('/usr/bin/test', ['-d', `/proc/${pid}`]);
    let pending = null;
    let openInterruption = null;
    let drainedInterruption = null;
    // Inject at the two controller commit boundaries without modifying the
    // guest executable. The timer and its first physical write must survive
    // both this additional interruption and the original CLOSED crash.
    const interruptOpen = async (phase) => {
      const { journalId, release } = await store.read();
      const beforeKill = service();
      const processId = beforeKill.systemd.mainPid;
      assert.ok(processId > 0);
      assert.equal(beforeKill.health, 'healthy');
      assert.equal(beforeKill.admission.state, 'OPEN');
      assert.equal(beforeKill.retainedTransition.pending, null);
      assert.deepEqual(
        beforeKill.activation.selected,
        before.activation.selected,
      );
      const id = release.transition.drainFence.transitionId;
      if (phase === 'before-pause') {
        assert.equal(
          beforeKill.admission.version,
          release.transition.drainFence.admissionVersion,
        );
        assert.notEqual(beforeKill.retainedTransition.last, id);
      } else {
        assert.equal(beforeKill.retainedTransition.last, id);
        assert.equal(beforeKill.drainGeneration.managedClose.transitionId, id);
        assert.equal(beforeKill.activation.lastOutcome, 'source-retained');
      }
      const prior = json(
        asGuest(remotePath, ['wharfie', 'coordinator', 'inspect', '--json']),
      );
      assert.equal(prior.observedAuthority.status, 'ACTIVE');
      asGuest('/usr/bin/kill', ['-KILL', String(processId)]);
      await waitFor(
        () =>
          asGuest('/usr/bin/test', ['-d', `/proc/${processId}`], {
            allowFailure: true,
          }),
        (r) => r.status === 1,
        'open source process disappearance',
      );
      await waitFor(
        service,
        (s) => s.systemd.mainPid === 0 && s.runtime.session === 'absent',
        'open source death',
      );
      const interrupted = inspectRun(started.runId);
      assert.equal(interrupted.workflowCursor?.disposition, 'TIMER_WAITING');
      assert.equal(interrupted.timers[0].timerId, waiting.timers[0].timerId);
      assert.equal(interrupted.timers[0].dueAt, waiting.timers[0].dueAt);
      assert.deepEqual(markers(), beforeMarkers);
      const inspection = await afterKill(inspectArgs);
      assert.deepEqual(inspection.observedAuthority, prior.observedAuthority);
      receipt('open-inspection.json', inspection);
      const args = takeoverRequest(path.join(ROOT, 'open-inspection.json'));
      const fenced = await afterKill(args);
      const replay = await afterKill(args);
      assert.equal(fenced.resultAuthority.status, 'RELEASED');
      assert.equal(replay.applied, false);
      assert.deepEqual(replay.resultAuthority, fenced.resultAuthority);
      assert.equal((await store.read()).journalId, journalId);
      assert.deepEqual(service().admission, beforeKill.admission);
      openInterruption = {
        phase,
        journalId,
        processId,
        admission: beforeKill.admission,
        inspection,
        fenced,
        replay,
        interrupted,
      };
      announce(`open-source-${phase}-takeover-replayed`);
    };
    if (next) {
      const target = next.deploymentPayload.artifactRecord;
      if (action === 'update') {
        // Stop the controller immediately after its read-only preflight and
        // intent commit. No update command has reached the guest.
        const desiredB = createSingleNodeDeploymentDesired({
          intent,
          revision: next.revision,
          artifactRecord: target,
          observation: {
            artifactId: target.artifactId,
            byteDigest: target.byteDigest,
            size: target.size,
          },
        });
        const fence = prepareRemoteDrainFence(
          service(),
          desired,
          drainRelease(target),
        );
        await commit(
          prepareSingleNodeDeploymentReleaseUpdate(
            journal,
            desiredB,
            true,
            fence,
          ),
        );
        await interruptOpen('before-pause');
      }
      announce('start-managed-drain');
      const timeout = app(
        ['deployment', 'update', '--drain', ...selectors, '--json'],
        { allowFailure: true, timeout: 180_000 },
        next.artifacts[0].path,
      );
      assert.equal(timeout.status, 1);
      assert.match(timeout.stderr, /Remote drain-timeout: 1 nonterminal run/);
      const { release, journalId } = await store.read();
      assert.equal(
        release.current.desired.artifact.artifactId,
        artifact.record.artifactId,
      );
      assert.equal(release.transition.kind, 'update');
      assert.equal(release.transition.drain, true);
      assert.equal(
        release.transition.target.desired.artifact.artifactId,
        target.artifactId,
      );
      const paused = service();
      if (action === 'update') {
        assert.notEqual(paused.systemd.mainPid, pid);
        pid = paused.systemd.mainPid;
        predecessor = json(
          asGuest(remotePath, ['wharfie', 'coordinator', 'inspect', '--json']),
        );
        assert.equal(predecessor.observedAuthority.status, 'ACTIVE');
      }
      assert.equal(paused.systemd.mainPid, pid);
      assert.equal(paused.runtime.currentOwner, true);
      assert.equal(paused.runtime.session, 'active');
      assert.equal(paused.activation.phase, 'QUIESCING');
      assert.deepEqual(paused.activation.selected, before.activation.selected);
      assert.deepEqual(paused.activation.desired, {
        artifactId: target.artifactId,
        revisionId: next.revision.revisionId,
      });
      assert.equal(paused.admission.state, 'CLOSED');
      assert.equal(paused.admission.revisionId, guest.revision.revisionId);
      assert.ok(paused.retainedTransition.pending);
      assert.equal(
        paused.admission.drain.transitionId,
        paused.retainedTransition.pending,
      );
      assert.equal(paused.admission.drain.target.artifactId, target.artifactId);
      assert.equal(
        paused.admission.drain.target.revisionId,
        next.revision.revisionId,
      );
      pending = {
        journalId,
        admission: paused.admission,
        activation: paused.activation,
      };
      // Even a valid observation of the predecessor and explicit confirmation
      // must not evict the live source just because its drain timed out.
      receipt('live-inspection.json', predecessor);
      const live = app(
        takeoverRequest(path.join(ROOT, 'live-inspection.json')),
        {
          allowFailure: true,
        },
      );
      assert.equal(live.status, 1);
      assert.match(live.stderr, /running or starting/);
      assert.equal(service().systemd.mainPid, pid);
      assert.equal(
        exec(['wharfie', 'service', 'status', '--json'], { allowFailure: true })
          .status,
        1,
      );
      assert.equal(
        inspectRun(started.runId).workflowCursor.disposition,
        'TIMER_WAITING',
      );
      announce('source-alive-admission-closed-target-pending');
    }
    receipt('remote-recovery-prepare.json', {
      schemaVersion: 1,
      kind: 'wharfie.remote-recovery.prepare',
      sourceCommit: process.env.WHARFIE_SYSTEMD_PROOF_COMMIT,
      providerAuthority: 'synthetic-hetzner-journal-no-provider-calls',
      transport: 'real-loopback-openssh',
      kernelArchitecture: run('/usr/bin/uname', ['-m']).stdout.trim(),
      controllerArchitecture: process.arch,
      disposableMode,
      guestTarget: artifact.record.target,
      deploymentInstanceId: instance,
      artifactId: artifact.record.artifactId,
      runId: started.runId,
      timer: waiting.timers[0],
      predecessor,
      processId: pid,
      initialActivation: activation,
      action,
      pending,
    });
    asGuest('/usr/bin/kill', ['-KILL', String(pid)]);
    announce('resident-killed');
    await waitFor(
      () =>
        asGuest('/usr/bin/test', ['-d', `/proc/${pid}`], {
          allowFailure: true,
        }),
      (result) => result.status === 1,
      'independent killed process disappearance',
    );
    const failed = await waitFor(
      service,
      (status) =>
        status.health !== 'healthy' &&
        status.systemd.mainPid === 0 &&
        status.runtime.session === 'absent',
      'killed resident failure',
    );
    announce('resident-unhealthy-after-kill');
    const failedExec = exec(['wharfie', 'service', 'status', '--json'], {
      allowFailure: true,
    });
    assert.notEqual(
      failedExec.status,
      0,
      'ordinary remote exec must refuse unhealthy service',
    );
    // Prove unfinished work actually crossed the crash. If the timer finished
    // during earlier SSH observations, a final completed run alone would be a
    // false positive for recovery. No takeover has happened at this boundary.
    const interrupted = inspectRun(started.runId);
    assert.equal(interrupted.workflowCursor?.disposition, 'TIMER_WAITING');
    assert.equal(interrupted.timers.length, 1);
    assert.equal(interrupted.timers[0].timerId, waiting.timers[0].timerId);
    assert.equal(interrupted.timers[0].dueAt, waiting.timers[0].dueAt);
    assert.equal(interrupted.timers[0].status, waiting.timers[0].status);
    assert.deepEqual(markers(), beforeMarkers);
    const inspection = await afterKill(inspectArgs);
    announce('retained-predecessor-inspected');
    assert.deepEqual(
      inspection.observedAuthority,
      predecessor.observedAuthority,
    );
    const inspectionFile = path.join(ROOT, 'controller-inspection.json');
    receipt('controller-inspection.json', inspection);
    assert.equal(
      asGuest('/usr/bin/test', ['-r', inspectionFile], { allowFailure: true })
        .status,
      1,
      'guest must not be able to read controller-local inspection file',
    );
    const takeoverArgs = takeoverRequest(inspectionFile);
    const takeover = await afterKill(takeoverArgs);
    announce('predecessor-taken-over-and-released');
    assert.equal(takeover.resultAuthority.status, 'RELEASED');
    assert.equal(
      takeover.takeoverAuthority.epoch,
      predecessor.observedAuthority.epoch + 1,
    );
    let replayMarkers = beforeMarkers;
    if (pending) {
      // Retry as if the SSH reply was lost, before repairing either release.
      const repeated = await afterKill(takeoverArgs);
      assert.equal(repeated.applied, false);
      assert.deepEqual(repeated.resultAuthority, takeover.resultAuthority);
      assert.equal((await store.read()).journalId, pending.journalId);
      assert.deepEqual(service().admission, pending.admission);
      // Admission is still closed, but systemd can already have restarted A
      // and completed the accepted run. Check this append-only prefix against
      // the exact final [0, 1] sequence rather than assuming the timer is idle.
      replayMarkers = markers();
      assert.deepEqual(replayMarkers[0], beforeMarkers[0]);
      announce('takeover-replayed-drain-still-closed');
      if (action === 'restore') {
        // Run only the guest leg of A's recovery: lose the response before
        // the controller can abandon B, then kill the reopened source.
        const { release } = await store.read();
        const guard = {
          ...release.transition.drainFence,
          source: drainRelease(release.current.desired.artifact),
          target: drainRelease(release.transition.target.desired.artifact),
        };
        const retained = json(
          asGuest(remotePath, [
            'wharfie',
            'service',
            'update',
            '--drain',
            '--drain-from',
            guard.target.artifactId,
            '--drain-guard',
            JSON.stringify(guard),
            '--json',
          ]),
        );
        assert.equal(retained.drainTransitionId, guard.transitionId);
        assert.equal(retained.health, 'healthy');
        assert.equal((await store.read()).journalId, pending.journalId);
        await interruptOpen('after-reopen');
      }
    }
    recoveryUnit = {
      beforeRecover: observeRecoveryUnit(),
      afterRecover: null,
      afterFailure: null,
    };
    let recovered;
    try {
      const recover = ['deployment', 'recover', ...selectors, '--json'];
      if (action === 'update') {
        outerPath = next.artifacts[0].path;
        // Let systemd restart A after the confirmed takeover. Do not give B a
        // chance to commit before the post-completion fault is injected.
        await waitFor(
          () => inspectRun(started.runId),
          (view) => view.workflowCursor?.disposition === 'COMPLETED',
          'original timer completion on the recovering source',
          drainTimerMs,
        );
        // The last run finished, but killing its writer must still prevent
        // quiescence. Attempt B recovery before explicitly replacing A.
        const finished = service();
        const finishedPid = finished.systemd.mainPid;
        assert.ok(finishedPid > 0);
        assert.deepEqual(finished.activation, pending.activation);
        assert.deepEqual(finished.admission, pending.admission);
        const held = json(
          asGuest(remotePath, ['wharfie', 'coordinator', 'inspect', '--json']),
        );
        assert.equal(held.observedAuthority.status, 'ACTIVE');
        assert.ok(
          held.observedAuthority.epoch > takeover.resultAuthority.epoch,
        );
        asGuest('/usr/bin/kill', ['-KILL', String(finishedPid)]);
        await waitFor(
          () =>
            asGuest('/usr/bin/test', ['-d', `/proc/${finishedPid}`], {
              allowFailure: true,
            }),
          (r) => r.status === 1,
          'drained writer disappearance',
        );
        const refused = app(recover, { timeout: 180_000, allowFailure: true });
        assert.equal(refused.status, 1);
        const stillPaused = service();
        assert.deepEqual(stillPaused.activation, finished.activation);
        assert.deepEqual(stillPaused.admission, pending.admission);
        assert.equal((await store.read()).journalId, pending.journalId);
        const drained = await afterKill(inspectArgs);
        assert.deepEqual(drained.observedAuthority, held.observedAuthority);
        receipt('drained-inspection.json', drained);
        const args = takeoverRequest(
          path.join(ROOT, 'drained-inspection.json'),
        );
        const replacement = await afterKill(args);
        assert.equal(replacement.resultAuthority.status, 'RELEASED');
        assert.equal((await afterKill(args)).applied, false);
        drainedInterruption = {
          processId: finishedPid,
          activation: stillPaused.activation,
          inspection: drained,
          replacement,
        };
        announce('drained-source-held-before-selection');
      }
      recovered = json(app(recover, { timeout: 180_000 }));
      assert.equal(recovered.action, action);
      if (pending) {
        const settled = await store.read();
        const selected =
          action === 'update'
            ? pending.activation.desired
            : pending.activation.selected;
        assert.equal(settled.release.transition, null);
        assert.equal(
          settled.release.current.desired.artifact.artifactId,
          selected.artifactId,
        );
        remotePath = settled.release.current.activation.artifact.remotePath;
        const reopened = service();
        assert.deepEqual(reopened.activation.selected, selected);
        assert.equal(reopened.activation.phase, 'ACTIVE');
        assert.equal(reopened.admission.state, 'OPEN');
        assert.equal(reopened.admission.revisionId, selected.revisionId);
        assert.equal(reopened.admission.drain, null);
        assert.equal(
          reopened.retainedTransition.last,
          pending.admission.drain.transitionId,
        );
        assert.equal(json(app(recover, { timeout: 180_000 })).action, 'repair');
        assert.equal((await store.read()).journalId, settled.journalId);
        assert.deepEqual(service().admission, reopened.admission);
      }
      recoveryUnit.afterRecover = observeRecoveryUnit();
    } catch (error) {
      recoveryUnit.afterFailure = observeRecoveryUnit();
      throw error;
    }
    announce('deployment-repaired');
    const healthy = await waitFor(
      service,
      (status) => status.health === 'healthy',
      'recovered resident',
    );
    assert.notEqual(healthy.systemd.mainPid, pid);
    assert.equal(healthy.runtime.currentOwner, true);
    assert.equal(healthy.runtime.session, 'active');
    const successor = inspectCoordinator();
    assert.equal(successor.observedAuthority.status, 'ACTIVE');
    assert.ok(
      successor.observedAuthority.epoch > takeover.resultAuthority.epoch,
    );
    // After a handoff the inspection names A, not B. Only replay against A.
    const replay = action === 'update' ? null : json(app(takeoverArgs));
    if (replay) assert.equal(replay.applied, false);
    assert.deepEqual(inspectCoordinator(), successor);
    assert.equal(
      service().systemd.mainPid,
      healthy.systemd.mainPid,
      'exact replay must not stop the recovered healthy resident',
    );
    announce('remote-inspect-takeover-recover-and-live-replay');
    const completed = await waitFor(
      () => inspectRun(started.runId),
      (view) => view.workflowCursor?.disposition === 'COMPLETED',
      'workflow completion',
      drainTimerMs + 30_000,
    );
    assert.equal(completed.run.status, 'COMPLETED');
    assert.equal(completed.timers.length, 1);
    assert.equal(completed.timers[0].timerId, waiting.timers[0].timerId);
    assert.equal(completed.timers[0].dueAt, waiting.timers[0].dueAt);
    assert.equal(completed.timers[0].status, 'FIRED');
    const afterMarkers = markers();
    assert.deepEqual(
      afterMarkers.map((entry) => entry.stepIndex),
      [0, 1],
    );
    assert.deepEqual(
      afterMarkers.slice(0, replayMarkers.length),
      replayMarkers,
    );
    assert.equal(afterMarkers[1].release, 'remote-recovery');
    const output = json(exec(outputArgs));
    assert.equal(output.scope.revisionId, guest.revision.revisionId);
    assert.deepEqual(output.outputs[0], firstOutput);
    assert.deepEqual(output.terminal, {
      type: 'completed',
      result: {
        markerPath: MARKERS,
        stepIndex: 2,
        bootId: beforeMarkers[0].bootId,
        release: 'remote-recovery',
      },
    });
    const uninstall = json(
      asGuest(remotePath, ['wharfie', 'service', 'uninstall', '--json']),
    );
    const stopped = service();
    assert.equal(stopped.systemd.mainPid, 0);
    assert.equal(stopped.installation.state, 'uninstalled');
    receipt('remote-recovery-final.json', {
      schemaVersion: 1,
      kind: 'wharfie.remote-recovery.final',
      guestExecutionProbe,
      sourceCommit: process.env.WHARFIE_SYSTEMD_PROOF_COMMIT,
      providerAuthority: 'synthetic-hetzner-journal-no-provider-calls',
      transport: 'real-loopback-openssh',
      deploymentInstanceId: instance,
      artifactId: artifact.record.artifactId,
      runId: started.runId,
      failedService: failed,
      openInterruption,
      drainedInterruption,
      action,
      pending,
      interrupted,
      inspection,
      takeover,
      recoveryUnit,
      recovered,
      successor,
      replay,
      healthyService: healthy,
      completed,
      output,
      physicalActivityEntries: afterMarkers,
      processLoss: {
        signal: 'SIGKILL',
        processId: pid,
        predecessorExited: true,
      },
      uninstall,
      cleanup: {
        serviceUninstalled: true,
        machineDeletion:
          disposableMode === 'github-actions'
            ? 'github-hosted-runner-disposal'
            : 'host-driver-required',
      },
    });
    announce('workflow-continued-once-service-uninstalled');
  } finally {
    // Every artifact, account, bootstrap file and identity belongs to the
    // disposable machine. The host driver independently deletes that machine.
    if (remotePath) {
      asGuest('/usr/bin/systemctl', ['--user', 'stop', UNIT], {
        allowFailure: true,
      });
    }
    assert.equal(statSync(ROOT).uid, process.getuid());
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await verifySingleNodeRemoteRecovery(path.resolve(process.argv[2] || '.'));
  } catch (error) {
    // Upload bounded context and only failed public service-command output.
    // SSH argv/input, journal state, environment and keys remain excluded.
    if (ownsProofRoot) {
      receipt('remote-recovery-failure.json', {
        schemaVersion: 1,
        kind: 'wharfie.remote-recovery.failure',
        sourceCommit: process.env.WHARFIE_SYSTEMD_PROOF_COMMIT,
        phase: currentPhase,
        packageProgress: readPackageProgress(),
        process: failedProcess || lastProcess,
        remoteService: failedRemoteService,
        recoveryUnit,
        errorName: error instanceof Error ? error.name : 'UnknownFailure',
      });
    }
    throw error;
  }
}
