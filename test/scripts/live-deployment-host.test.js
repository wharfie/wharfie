import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import {
  LIVE_DEPLOYMENT_HOST_FAULT_CODES,
  LIVE_DEPLOYMENT_HOST_FAULT_STAGES,
  createLiveDeploymentHost,
} from '../../scripts/live-deployment-host.js';
import {
  rebootLiveDeploymentInChild,
  rebootLiveDeploymentProvider,
} from '../../scripts/live-deployment-reboot-child.js';
import { runLiveDeploymentProcess } from '../../scripts/live-deployment-package.js';
import { createDeploymentOpenSshTransport } from '../../src/core/runtime/deployment-openssh-transport.js';
import { SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH } from '../../src/core/runtime/single-node-cloud-init.js';
import { prepareSingleNodeDeploymentReleaseUpdate } from '../../src/core/runtime/single-node-deployment-journal.js';
import { getSingleNodeRemoteArtifactPaths } from '../../src/core/runtime/single-node-remote-activation.js';
import {
  createHealthySingleNodeServiceStatus,
  createProcessOutcome,
  createSingleNodeStatusActiveJournal,
  createSingleNodeStatusAuthorityFixture,
  createSingleNodeStatusUpdateTarget,
} from '../runtime/fixtures/single-node-status-fixture.js';

const ACCEPTANCE_ID = 'a8234df0-0cc3-455f-8d75-afd7b7482903';
const BOOT_ID = 'a8234df0-0cc3-455f-8d75-afd7b7482904';
const DATA_ROOT = '/private/live-acceptance/controller';
const INPUT_PATH = `/home/wharfie/live-acceptance-${ACCEPTANCE_ID}.txt`;
/** @type {Awaited<ReturnType<typeof createSingleNodeStatusAuthorityFixture>>} */
let fixture;
/** @type {ReturnType<typeof createSingleNodeStatusActiveJournal>} */
let journal;
/** @type {Record<string, any>} */
let state;

beforeAll(async () => {
  fixture = await createSingleNodeStatusAuthorityFixture({
    deploymentId: `acceptance-${ACCEPTANCE_ID}`,
  });
  journal = createSingleNodeStatusActiveJournal(fixture);
  state = {
    runId: ACCEPTANCE_ID,
    appId: fixture.desired.intent.appId,
    provider: 'hetzner',
    deploymentId: fixture.desired.intent.deployment.id,
    deploymentInstanceId: journal.deploymentInstanceId,
    desiredRevisionId: fixture.desired.desiredRevisionId,
    guestArtifactId: fixture.artifactRecord.artifactId,
    guestRevisionId: fixture.artifactRecord.revisionId,
  };
});

/** Fixed transport fixture exercising the real host identity validation. */
async function hostFixture() {
  const observed = {
    bootstrap: fixture.bootstrapIdentity,
    bootId: BOOT_ID,
    uid: 60706,
    pid: 1257,
    startTicks: '32931',
    input: '',
    markers: '',
    disappeared: false,
    resourceOutput: /** @type {string|null} */ (null),
    statusLines: [
      'RssAnon:\t    3000 kB',
      'RssFile:\t    1000 kB',
      'RssShmem:\t       0 kB',
    ],
    artifactDigest: fixture.artifactRecord.byteDigest.value,
    service: createHealthySingleNodeServiceStatus(fixture),
  };
  const remote = jest.fn(async (/** @type {Record<string, any>} */ request) => {
    const argv = request.argv;
    let output = '';
    if (argv[0] === '/usr/bin/cat') {
      const selected = argv.at(-1);
      if (selected === SINGLE_NODE_BOOTSTRAP_IDENTITY_PATH)
        output = JSON.stringify(observed.bootstrap);
      else if (selected === '/proc/sys/kernel/random/boot_id')
        output = observed.bootId;
      else if (selected === `/proc/${observed.pid}/stat`) {
        const fields = Array(49).fill('0');
        fields[0] = 'S';
        fields[19] = observed.startTicks;
        output = `${observed.pid} (fixture name) ${fields.join(' ')}\n`;
      } else if (selected === INPUT_PATH) output = observed.input;
      else throw new Error('Unexpected fixture read.');
    } else if (argv[0] === '/usr/bin/id' || argv[0] === '/usr/bin/stat') {
      output = String(observed.uid);
    } else if (argv[0] === '/usr/bin/sha256sum') {
      output = `${Buffer.from(observed.artifactDigest, 'base64url').toString('hex')}  ${argv.at(-1)}\n`;
    } else if (argv[0] === '/bin/sh') {
      if (argv[3] === 'wharfie-live-soak-guest-maintenance') {
        output = [
          'offset +0000',
          'aptHistory absent - - - -',
          'dpkgLog absent - - - -',
          'rebootRequired absent - - - -',
          'rebootRequiredPackages absent - - - -',
          '',
        ].join('\n');
      } else if (argv[3] === 'wharfie-live-soak-marker-audit') {
        output = Array.from(
          { length: Number(argv[5]) },
          (_, index) =>
            `${'a'.repeat(64)}  ${argv[4]}${String(index + 1).padStart(4, '0')}.txt.activities.jsonl\n`,
        ).join('');
      } else if (argv[3] === 'wharfie-live-soak-resources') {
        const fields = Array(49).fill('0');
        fields[0] = 'S';
        fields[11] = '20';
        fields[12] = '10';
        fields[19] = observed.startTicks;
        fields[21] = '1000';
        const root =
          '/home/wharfie/.local/share/wharfie-nodejs/applications/status-app';
        output =
          observed.resourceOutput ??
          [
            `${observed.pid} (fixture name) ${fields.join(' ')}`,
            ...observed.statusLines,
            '4096',
            '100',
            '500000000\t/home/wharfie',
            `400000000\t${root}`,
            `10000000\t${root}/state`,
            `100000\t${root}/state/control/execution-payloads`,
            '1B-blocks       Avail',
            '20000000000 10000000000',
            'Archived and active journals take up 8.0M in the file system.',
          ].join('\n');
      } else if (argv[3] === 'wharfie-live-soak-input') {
        observed.input = observed.input || request.stdin.toString('utf8');
        output = observed.input;
      } else if (argv[2].includes('set -C'))
        observed.input = request.stdin.toString('utf8');
      else if (argv[2].includes('test ! -L')) output = observed.markers;
      else if (argv[2].includes('--signal=KILL')) observed.disappeared = true;
      else if (argv[2].includes("printf 'absent")) {
        const fields = Array(49).fill('0');
        fields[0] = 'S';
        fields[19] = observed.startTicks;
        output = observed.disappeared
          ? 'absent\n'
          : `${observed.uid}\n${observed.pid} (fixture name) ${fields.join(' ')}\n`;
      }
    } else if (argv.includes('service')) {
      output = JSON.stringify({
        ...observed.service,
        systemd: { ...observed.service.systemd, mainPid: observed.pid },
      });
    } else if (argv.includes('inspect')) {
      output = JSON.stringify({ runId: argv[argv.indexOf('--run-id') + 1] });
    } else throw new Error('Unexpected fixture command.');
    return createProcessOutcome({ stdout: output });
  });
  const reboot = jest.fn(async (/** @type {unknown} */ _input) => ({
    action: 'reboot-requested',
  }));
  const createTransport = jest.fn((/** @type {unknown} */ _input) => ({
    runRemoteArgv: remote,
  }));
  const dependencies = {
    readIdentity: async () => fixture.sshIdentity,
    readHostKey: async () => journal.sshHost,
    createTransport,
    reboot,
  };
  const input = {
    state,
    journal,
    dataRoot: DATA_ROOT,
    env: { HCLOUD_TOKEN: 'private-token' },
  };
  const host = await createLiveDeploymentHost(input, dependencies);
  return {
    host,
    observed,
    remote,
    reboot,
    createTransport,
    dependencies,
    input,
  };
}

describe('live acceptance pinned host operations', () => {
  it('stages resumable bounded soak paths and refuses other paths before remote access', async () => {
    const { host, remote, observed } = await hostFixture();
    const selected = `/home/wharfie/live-acceptance-${ACCEPTANCE_ID}-soak-0001.txt`;
    await expect(
      host.stageSoakInput(selected, 'fixed bytes'),
    ).resolves.toMatchObject({ staged: true });
    await expect(
      host.stageSoakInput(selected, 'fixed bytes'),
    ).resolves.toMatchObject({ staged: true });
    await expect(
      host.stageSoakInput(selected, 'different bytes'),
    ).rejects.toThrow('host-stage-soak-input');
    observed.markers = JSON.stringify({ activity: 'capture' });
    await expect(host.readSoakMarkers(selected)).resolves.toEqual([
      { activity: 'capture' },
    ]);
    for (const invalid of [
      INPUT_PATH,
      '/etc/passwd',
      selected.replace('0001', '0000'),
      selected.replace('0001', '0301'),
      selected.replace('0001', '../1'),
      selected.replace(ACCEPTANCE_ID, BOOT_ID),
    ]) {
      remote.mockClear();
      await expect(host.stageSoakInput(invalid, 'bytes')).rejects.toThrow();
      await expect(host.readSoakMarkers(invalid)).rejects.toThrow();
      expect(remote).not.toHaveBeenCalled();
    }
  });

  it('observes bounded resident, allocated storage, free disk and approximate user-journal bytes', async () => {
    const { host, remote } = await hostFixture();
    const value = await host.observeResources();
    expect(value).toMatchObject({
      schemaVersion: 2,
      kind: 'wharfie.live-deployment.resources',
      bootId: BOOT_ID,
      pid: 1257,
      startTicks: '32931',
      residentRssBytes: 4096000,
      residentRssAnonBytes: 3000 * 1024,
      residentRssFileBytes: 1000 * 1024,
      residentRssShmemBytes: 0,
      residentCpuTicks: 30,
      clockTicksPerSecond: 100,
      homeBytes: 500000000,
      appBytes: 400000000,
      stateBytes: 10000000,
      payloadBytes: 100000,
      diskAvailableBytes: 10000000000,
      userJournalBytesApprox: 8 * 1024 * 1024,
    });
    const command = remote.mock.calls.find(
      ([request]) => request.argv[3] === 'wharfie-live-soak-resources',
    )?.[0];
    expect(command?.timeoutMilliseconds).toBe(30_000);
    expect(command?.argv[2]).toContain('/usr/bin/du -sx -B1');
    expect(command?.argv[2]).toContain('export LC_ALL=C');
    expect(command?.argv[2]).toContain('test ! -L "$root"');
    expect(command?.argv[2]).toContain('test "${21}" = "$1"');
    expect(command?.argv[2]).toContain(
      `/usr/bin/grep -E '^Rss(Anon|File|Shmem):' /proc/"$2"/status`,
    );
    expect(JSON.stringify(value)).not.toContain('private-token');
  });

  it.each([
    ['a missing part', ['RssAnon:\t3000 kB', 'RssFile:\t1000 kB']],
    [
      'parts out of order',
      ['RssFile:\t1000 kB', 'RssAnon:\t3000 kB', 'RssShmem:\t0 kB'],
    ],
    [
      'a unit other than kB',
      ['RssAnon:\t3000 MB', 'RssFile:\t1000 kB', 'RssShmem:\t0 kB'],
    ],
  ])('refuses a resident RSS split with %s', async (_label, lines) => {
    const { host, observed } = await hostFixture();
    observed.statusLines = lines;
    const error = await host.observeResources().catch((failure) => failure);
    expect(error.diagnostic.phase).toBe('host-observe-resources');
  });

  it('refuses malformed resource probes without retaining raw output', async () => {
    const { host, observed } = await hostFixture();
    observed.resourceOutput = 'private malformed probe';
    const error = await host.observeResources().catch((failure) => failure);
    expect(error.diagnostic.phase).toBe('host-observe-resources');
    expect(JSON.stringify(error)).not.toContain('private malformed probe');
  });

  it.each(['service-status', 'resource-probe'])(
    'stops resource observation immediately when cancellation follows %s',
    async (boundary) => {
      const { input, dependencies, remote } = await hostFixture();
      const controller = new AbortController();
      const original = remote.getMockImplementation();
      if (!original) throw new Error('Missing fixture transport.');
      remote.mockImplementation(async (request) => {
        const result = await original(request);
        const selected =
          boundary === 'service-status'
            ? request.argv.includes('service')
            : request.argv[3] === 'wharfie-live-soak-resources';
        if (selected) controller.abort(new Error('private abort reason'));
        return result;
      });
      const host = await createLiveDeploymentHost(
        { ...input, signal: controller.signal },
        dependencies,
      );
      const failure = await host.observeResources().catch((error) => error);
      expect(failure.diagnostic).toMatchObject({
        phase: 'host-observe-resources',
        aborted: true,
        hostFaultCode: 'aborted',
      });
      expect(JSON.stringify(failure)).not.toContain('private abort reason');
      const last = remote.mock.calls.at(-1)?.[0].argv;
      if (boundary === 'service-status') expect(last).toContain('service');
      else expect(last?.[3]).toBe('wharfie-live-soak-resources');
      const commands = remote.mock.calls.length;
      await expect(host.observe()).rejects.toMatchObject({
        diagnostic: { aborted: true, hostFaultCode: 'aborted' },
      });
      expect(remote).toHaveBeenCalledTimes(commands);
    },
  );

  it('does not read host authority after cancellation before or during identity initialization', async () => {
    const { input, dependencies } = await hostFixture();
    for (const preAborted of [true, false]) {
      const controller = new AbortController();
      if (preAborted) controller.abort();
      const readIdentity = jest.fn(async () => {
        controller.abort();
        return fixture.sshIdentity;
      });
      const readHostKey = jest.fn(async () => journal.sshHost);
      const createTransport = jest.fn();
      await expect(
        createLiveDeploymentHost(
          { ...input, signal: controller.signal },
          { ...dependencies, readIdentity, readHostKey, createTransport },
        ),
      ).rejects.toMatchObject({
        diagnostic: {
          phase: 'host-initialize',
          aborted: true,
          hostFaultCode: 'aborted',
        },
      });
      expect(readIdentity).toHaveBeenCalledTimes(preAborted ? 0 : 1);
      expect(readHostKey).not.toHaveBeenCalled();
      expect(createTransport).not.toHaveBeenCalled();
    }
  });

  it('forwards cancellation through the SSH adapter and reaps an active command before rejecting', async () => {
    const { input, dependencies } = await hostFixture();
    const controller = new AbortController();
    const run = jest.fn(async (/** @type {Record<string, any>} */ request) => {
      expect(request.file).toBe('/usr/bin/ssh');
      expect(request.signal).toBe(controller.signal);
      const timer = setTimeout(() => controller.abort(), 100);
      try {
        // Keep the real transport and process lifecycle, replacing only the
        // executable so this regression test never connects to a host.
        return await runLiveDeploymentProcess({
          ...request,
          file: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          cwd: process.cwd(),
          env: {},
          timeoutMs: request.timeoutMs,
        });
      } finally {
        clearTimeout(timer);
      }
    });
    const host = await createLiveDeploymentHost(
      { ...input, signal: controller.signal },
      {
        ...dependencies,
        createTransport: createDeploymentOpenSshTransport,
        run,
      },
    );
    await expect(host.observeResources()).rejects.toMatchObject({
      diagnostic: {
        phase: 'host-observe-resources',
        aborted: true,
        signal: 'SIGKILL',
        hostFaultCode: 'aborted',
      },
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('audits all final physical markers through one bounded pinned command', async () => {
    const { host, remote } = await hostFixture();
    await expect(host.readSoakMarkerAudit(288)).resolves.toEqual(
      Array.from({ length: 288 }, (_, index) => ({
        sequence: index + 1,
        digest: 'a'.repeat(64),
      })),
    );
    const command = remote.mock.calls.find(
      ([request]) => request.argv[3] === 'wharfie-live-soak-marker-audit',
    )?.[0];
    expect(command?.argv.slice(4)).toEqual([
      `/home/wharfie/live-acceptance-${ACCEPTANCE_ID}-soak-`,
      '288',
      '60706',
    ]);
    expect(command?.argv[2]).toContain('test ! -L "$file"');
    expect(command?.argv[2]).toContain('-le 16384');
    expect(command?.timeoutMilliseconds).toBe(30000);
    remote.mockClear();
    for (const count of [0, 300, 1.5])
      await expect(host.readSoakMarkerAudit(count)).rejects.toThrow();
    expect(remote).not.toHaveBeenCalled();
  });

  it('reads guest maintenance through one bounded unprivileged pinned command', async () => {
    const { host, remote, observed } = await hostFixture();
    const value = await host.readGuestMaintenance(1_800_000_000_000);
    expect(value.files.rebootRequired).toEqual({
      path: '/run/reboot-required',
      status: 'absent',
    });
    const commands = remote.mock.calls
      .map(([request]) => request)
      .filter((request) => request.argv[0] === '/bin/sh');
    expect(commands).toHaveLength(1);
    expect(commands[0].argv.slice(4)).toEqual([
      'aptHistory',
      '/var/log/apt/history.log',
      '49152',
      'dpkgLog',
      '/var/log/dpkg.log',
      '90112',
      'rebootRequired',
      '/run/reboot-required',
      '1024',
      'rebootRequiredPackages',
      '/run/reboot-required.pkgs',
      '4096',
    ]);
    expect(commands[0].timeoutMilliseconds).toBe(30_000);
    expect(commands[0].argv[2]).not.toMatch(/sudo|journalctl|term\.log/);
    remote.mockClear();
    observed.bootstrap = { ...observed.bootstrap, incarnationId: 'other' };
    await expect(
      host.readGuestMaintenance(1_800_000_000_000),
    ).rejects.toMatchObject({
      diagnostic: { phase: 'host-guest-maintenance' },
    });
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it('observes exact uploaded target bytes before the local journal settles them', async () => {
    const { input, dependencies, observed, remote } = await hostFixture();
    const target = createSingleNodeStatusUpdateTarget(
      fixture,
      'target-observation',
    );
    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      journal,
      target.desired,
    );
    observed.service = createHealthySingleNodeServiceStatus({
      ...fixture,
      desired: target.desired,
    });
    observed.artifactDigest = target.artifactRecord.byteDigest.value;
    const host = await createLiveDeploymentHost(
      {
        ...input,
        journal: pending,
        release: 'target',
        state: {
          ...state,
          desiredRevisionId: target.desired.desiredRevisionId,
          guestArtifactId: target.artifactRecord.artifactId,
          guestRevisionId: target.artifactRecord.revisionId,
        },
      },
      dependencies,
    );
    const observation = await host.observe();
    expect(observation.artifactId).toBe(target.artifactRecord.artifactId);
    expect(observation.service.health).toBe('healthy');
    expect(pending.release.current.desired.artifact.artifactId).toBe(
      fixture.artifactRecord.artifactId,
    );
    expect(pending.release.transition.target.activation).toBeNull();
    const expectedPath = getSingleNodeRemoteArtifactPaths(
      target.desired,
      journal.incarnationId,
    ).remoteArtifactPath;
    expect(remote).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ['/usr/bin/sha256sum', '--', expectedPath],
      }),
    );
    expect(remote).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [expectedPath, 'wharfie', 'service', 'status', '--json'],
      }),
    );
    remote.mockClear();
    await expect(host.killResident(observation)).rejects.toThrow(
      'host-kill-resident',
    );
    await expect(host.reboot(observation)).rejects.toThrow('host-reboot');
    await expect(host.stageInput(INPUT_PATH, 'bytes')).rejects.toThrow(
      'host-stage-input',
    );
    expect(remote).not.toHaveBeenCalled();
    observed.artifactDigest = fixture.artifactRecord.byteDigest.value;
    await expect(host.observe()).rejects.toMatchObject({
      diagnostic: {
        hostFaultStage: 'observe-artifact-digest',
        hostFaultCode: 'assertion',
      },
    });
    expect(
      remote.mock.calls.some(([request]) => request.argv[0] === expectedPath),
    ).toBe(false);
  });

  it('requires a prepared matching target and keeps current-only behavior unchanged', async () => {
    const { input, dependencies, createTransport } = await hostFixture();
    createTransport.mockClear();
    await expect(
      createLiveDeploymentHost({ ...input, release: 'target' }, dependencies),
    ).rejects.toThrow('host-initialize');
    const target = createSingleNodeStatusUpdateTarget(
      fixture,
      'target-selection',
    );
    const pending = prepareSingleNodeDeploymentReleaseUpdate(
      journal,
      target.desired,
    );
    await expect(
      createLiveDeploymentHost({ ...input, journal: pending }, dependencies),
    ).rejects.toThrow('host-initialize');
    await expect(
      createLiveDeploymentHost(
        { ...input, journal: pending, release: 'target' },
        dependencies,
      ),
    ).rejects.toThrow('host-initialize');
    await expect(
      createLiveDeploymentHost({ ...input, release: 'rollback' }, dependencies),
    ).rejects.toThrow('host-initialize');
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('observes installed release and exact boot/process identity through pinned SSH', async () => {
    const { host, remote, createTransport } = await hostFixture();
    const observed = await host.observe();
    expect(observed).toMatchObject({
      deploymentInstanceId: journal.deploymentInstanceId,
      incarnationId: journal.incarnationId,
      bootId: BOOT_ID,
      uid: 60706,
      artifactId: fixture.artifactRecord.artifactId,
      process: { pid: 1257, startTicks: '32931' },
      service: { health: 'healthy', systemd: { mainPid: 1257 } },
    });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        address: fixture.publicIpv4,
        privateKeyPath: fixture.sshIdentity.privateKeyPath,
        knownHostsPath: fixture.sshIdentity.knownHostsPath,
      }),
    );
    for (const [request] of remote.mock.calls) {
      expect(request.timeoutMilliseconds).toBe(30_000);
      expect(request.maximumStdoutBytes).toBe(256 * 1024);
    }
    expect(JSON.stringify(observed)).not.toContain('private-token');
    expect(JSON.stringify(observed)).not.toContain('known_hosts');
  });

  it('permits read-only inspection while the resident is failed', async () => {
    const { host, observed } = await hostFixture();
    observed.pid = 0;
    observed.service.health = 'failed';
    expect((await host.observe()).process).toBeNull();
    const runId = `wfr_${Buffer.alloc(32, 17).toString('base64url')}`;
    expect(await host.inspectRun(runId)).toEqual({ runId });
  });

  it('marks independently disappeared processes retryable and identity failures terminal', async () => {
    const { host, observed } = await hostFixture();
    observed.disappeared = true;
    await expect(host.observe()).rejects.toMatchObject({
      diagnostic: { retryable: true, hostFaultStage: 'observe-process' },
    });
    observed.disappeared = false;
    observed.uid = 0;
    await expect(host.observe()).rejects.toMatchObject({
      diagnostic: {
        retryable: false,
        hostFaultStage: 'observe-runtime-uid',
        hostFaultCode: 'assertion',
      },
    });
  });

  it('retains the failed initialization boundary without exposing identity errors', async () => {
    const { input, dependencies, createTransport } = await hostFixture();
    createTransport.mockClear();
    const cases = [
      {
        stage: 'initialize-scope',
        selected: { ...input, state: { ...state, guestArtifactId: 'secret' } },
        ports: dependencies,
      },
      {
        stage: 'initialize-ssh-identity',
        selected: input,
        ports: {
          ...dependencies,
          readIdentity: async () => {
            throw new Error('secret identity contents');
          },
        },
      },
      {
        stage: 'initialize-bootstrap-binding',
        selected: input,
        ports: {
          ...dependencies,
          readIdentity: async () => ({
            ...fixture.sshIdentity,
            publicKeyFingerprint: 'secret fingerprint',
          }),
        },
      },
      {
        stage: 'initialize-host-pin',
        selected: input,
        ports: {
          ...dependencies,
          readHostKey: async () => ({
            ...journal.sshHost,
            fingerprint: 'secret',
          }),
        },
      },
    ];
    for (const entry of cases) {
      const error = await createLiveDeploymentHost(
        entry.selected,
        entry.ports,
      ).catch((failure) => failure);
      expect(error.diagnostic.hostFaultStage).toBe(entry.stage);
      expect(LIVE_DEPLOYMENT_HOST_FAULT_CODES).toContain(
        error.diagnostic.hostFaultCode,
      );
      expect(JSON.stringify(error)).not.toContain('secret');
    }
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('distinguishes failed SSH from malformed guest data and installed-release mismatch', async () => {
    const { host, remote, observed } = await hostFixture();
    remote.mockImplementationOnce(async () => {
      throw Object.assign(new Error('secret SSH stderr'), {
        diagnostic: { status: 255, stderr: 'secret' },
      });
    });
    const commandFailure = await host.observe().catch((failure) => failure);
    expect(commandFailure.diagnostic).toMatchObject({
      hostFaultStage: 'observe-bootstrap',
      hostFaultCode: 'command-failed',
      status: 255,
    });
    expect(JSON.stringify(commandFailure)).not.toContain('secret');
    remote.mockImplementationOnce(async () =>
      createProcessOutcome({ stdout: 'secret malformed JSON' }),
    );
    const malformed = await host.observe().catch((failure) => failure);
    expect(malformed.diagnostic).toMatchObject({
      hostFaultStage: 'observe-bootstrap',
      hostFaultCode: 'invalid-json',
    });
    expect(JSON.stringify(malformed)).not.toContain('secret');
    observed.service.installation.activeArtifactId = 'secret';
    const mismatch = await host.observe().catch((failure) => failure);
    expect(mismatch.diagnostic.hostFaultStage).toBe('observe-service-identity');
    expect(LIVE_DEPLOYMENT_HOST_FAULT_STAGES).toContain(
      mismatch.diagnostic.hostFaultStage,
    );
    expect(JSON.stringify(mismatch)).not.toContain('secret');
  });

  it('refuses changed bootstrap or installed artifact before any fault', async () => {
    const { host, observed, remote, reboot } = await hostFixture();
    const before = await host.observe();
    observed.bootstrap = {
      ...observed.bootstrap,
      incarnationId: 'secret-value',
    };
    await expect(host.killResident(before)).rejects.toThrow(
      'host-kill-resident',
    );
    await expect(host.reboot(before)).rejects.toThrow('host-reboot');
    expect(reboot).not.toHaveBeenCalled();
    expect(
      remote.mock.calls.some(([request]) =>
        request.argv[2]?.includes('--signal=KILL'),
      ),
    ).toBe(false);
    observed.bootstrap = fixture.bootstrapIdentity;
    observed.service.installation.activeArtifactId = 'secret-value';
    await expect(host.observe()).rejects.toThrow('host-observe');
  });

  it.each(['bootId', 'pid', 'startTicks', 'uid'])(
    'refuses a changed %s before SIGKILL',
    async (field) => {
      const { host, observed, remote } = await hostFixture();
      const before = await host.observe();
      if (field === 'bootId')
        observed.bootId = 'a8234df0-0cc3-455f-8d75-afd7b7482910';
      if (field === 'pid') observed.pid += 1;
      if (field === 'uid') observed.uid += 1;
      if (field === 'startTicks') observed.startTicks = '32932';
      await expect(host.killResident(before)).rejects.toThrow(
        'host-kill-resident',
      );
      expect(
        remote.mock.calls.some(([request]) =>
          request.argv[2]?.includes('--signal=KILL'),
        ),
      ).toBe(false);
    },
  );

  it('kills only the verified unit and requests reboot only after a fresh matching observation', async () => {
    const { host, remote, reboot, input, observed } = await hostFixture();
    const before = await host.observe();
    await expect(host.killResident(before)).resolves.toMatchObject({
      action: 'resident-killed',
      bootId: BOOT_ID,
      predecessorExited: true,
    });
    const faultIndex = remote.mock.calls.findIndex(([request]) =>
      request.argv[2]?.includes('--signal=KILL'),
    );
    const fault = remote.mock.calls[faultIndex]?.[0];
    expect(fault?.argv.slice(4)).toEqual([
      BOOT_ID,
      '1257',
      '32931',
      'wharfie-status-app.service',
      '60706',
    ]);
    expect(fault?.argv[2]).toContain(
      '/usr/bin/systemctl --user kill --kill-whom=main --signal=KILL "$4"',
    );
    expect(fault?.argv[2]).toContain('test "${25}" = "$3"');
    expect(
      remote.mock.calls
        .slice(faultIndex + 1)
        .map(([request]) => request.argv.at(-1)),
    ).toEqual(['/proc/sys/kernel/random/boot_id', '1257']);
    observed.disappeared = false;
    await host.reboot(before);
    expect(reboot).toHaveBeenCalledTimes(1);
    expect(reboot).toHaveBeenCalledWith(
      expect.objectContaining({ journal, dataRoot: DATA_ROOT, env: input.env }),
    );
  });

  it('stages only the unique exclusive path and preserves literal input bytes', async () => {
    const { host, observed, remote } = await hostFixture();
    const bytes = '`touch should-not-run` $(printf no)\n';
    await expect(host.stageInput(INPUT_PATH, bytes)).resolves.toEqual({
      staged: true,
      bytes: Buffer.byteLength(bytes),
    });
    expect(observed.input).toBe(bytes);
    const stage = remote.mock.calls.find(
      ([request]) => request.argv[0] === '/bin/sh',
    )?.[0];
    expect(stage?.argv).not.toContain(bytes);
    expect(stage?.stdin.toString('utf8')).toBe(bytes);
    expect(stage?.argv[2]).toContain('set -C');
    await expect(
      host.stageInput('/home/wharfie/another.txt', bytes),
    ).rejects.toThrow('host-stage-input');
    await expect(host.stageInput(INPUT_PATH, 'x'.repeat(4097))).rejects.toThrow(
      'host-stage-input',
    );
  });

  it('reads no markers before execution and bounded entries afterward', async () => {
    const { host, observed } = await hostFixture();
    await expect(host.readMarkers(INPUT_PATH)).resolves.toEqual([]);
    observed.markers = '{"activity":"capture"}\n{"activity":"verify"}\n';
    await expect(host.readMarkers(INPUT_PATH)).resolves.toEqual([
      { activity: 'capture' },
      { activity: 'verify' },
    ]);
    observed.markers = '{}\n'.repeat(17);
    await expect(host.readMarkers(INPUT_PATH)).rejects.toThrow(
      'host-read-markers',
    );
  });

  it('rejects foreign state and host pins before connecting, with bounded secret-free failure', async () => {
    const { input, dependencies, createTransport } = await hostFixture();
    createTransport.mockClear();
    await expect(
      createLiveDeploymentHost(
        { ...input, state: { ...state, deploymentId: 'production' } },
        dependencies,
      ),
    ).rejects.toThrow('host-initialize');
    const error = await createLiveDeploymentHost(input, {
      ...dependencies,
      readHostKey: async () => ({
        ...journal.sshHost,
        fingerprint: 'private-secret',
      }),
    }).catch((failure) => failure);
    expect(error.message).toBe(
      'Live deployment failed during host-initialize.',
    );
    expect(JSON.stringify(error)).not.toContain('private-secret');
    expect(createTransport).not.toHaveBeenCalled();
  });
});

/** Canonical exact Hetzner provider observation and injectable mutation ports. */
function rebootFixture() {
  const ownership = journal.providerIntent.intent.resources.server.ownership;
  const server = /** @type {Record<string, any>} */ ({
    id: 103,
    status: 'running',
    name: ownership.name,
    labels: ownership.labels,
    publicIpv4: { ip: fixture.publicIpv4 },
  });
  const reboot = jest.fn(
    async (
      /** @type {string} */ _token,
      /** @type {number} */ _id,
      /** @type {AbortSignal} */ _signal,
    ) => {},
  );
  const binding = jest.fn(
    async (/** @type {Record<string, any>} */ _input) => ({
      deploymentInstanceId: journal.deploymentInstanceId,
    }),
  );
  const read = jest.fn(async (/** @type {number} */ _id) => server);
  const dependencies = {
    readHetznerToken: () => 'private-token',
    requireHetznerBinding: binding,
    hetznerReadClient: () => ({ getServer: read }),
    hetznerReboot: reboot,
  };
  return { server, reboot, binding, read, dependencies };
}

describe('live provider reboot authority', () => {
  it('rechecks credential binding and exact complete ownership before one reboot', async () => {
    const { dependencies, reboot, binding, read } = rebootFixture();
    const report = await rebootLiveDeploymentProvider(
      { journal, dataRoot: DATA_ROOT },
      dependencies,
    );
    expect(binding).toHaveBeenCalledWith({
      dataRoot: DATA_ROOT,
      deploymentInstanceId: journal.deploymentInstanceId,
      token: 'private-token',
    });
    expect(read).toHaveBeenCalledWith(103);
    expect(reboot).toHaveBeenCalledTimes(1);
    expect(reboot).toHaveBeenCalledWith(
      'private-token',
      103,
      expect.any(AbortSignal),
    );
    expect(report).toEqual({
      schemaVersion: 1,
      kind: 'wharfie.live-deployment.reboot',
      provider: 'hetzner',
      deploymentInstanceId: journal.deploymentInstanceId,
      resourceId: 103,
      action: 'reboot-requested',
    });
    expect(JSON.stringify(report)).not.toContain('private-token');
  });

  it.each(['id', 'name', 'labels', 'address', 'status'])(
    'refuses changed provider %s with no reboot',
    async (field) => {
      const { server, dependencies, reboot } = rebootFixture();
      if (field === 'id') server.id = 104;
      if (field === 'name') server.name = 'other-host';
      if (field === 'labels') server.labels = {};
      if (field === 'address') server.publicIpv4.ip = '192.0.2.55';
      if (field === 'status') server.status = 'off';
      await expect(
        rebootLiveDeploymentProvider(
          { journal, dataRoot: DATA_ROOT },
          dependencies,
        ),
      ).rejects.toThrow();
      expect(reboot).not.toHaveBeenCalled();
    },
  );

  it('refuses unbound credentials before provider reads', async () => {
    const { dependencies, read, reboot } = rebootFixture();
    dependencies.requireHetznerBinding = jest.fn(async () => {
      throw new Error('private-token');
    });
    await expect(
      rebootLiveDeploymentProvider(
        { journal, dataRoot: DATA_ROOT },
        dependencies,
      ),
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(reboot).not.toHaveBeenCalled();
  });

  it('isolates credentials behind bounded stdin and validates child receipt identity', async () => {
    const report = {
      schemaVersion: 1,
      kind: 'wharfie.live-deployment.reboot',
      provider: 'hetzner',
      deploymentInstanceId: journal.deploymentInstanceId,
      resourceId: 103,
      action: 'reboot-requested',
    };
    const run = jest.fn(async (/** @type {Record<string, any>} */ _input) => ({
      stdout: JSON.stringify(report),
    }));
    const input = {
      journal,
      dataRoot: DATA_ROOT,
      env: { HCLOUD_TOKEN: 'private-token' },
    };
    await expect(rebootLiveDeploymentInChild(input, { run })).resolves.toEqual(
      report,
    );
    const call = /** @type {Record<string, any>} */ (run.mock.calls[0]?.[0]);
    expect(call.timeoutMs).toBe(120_000);
    expect(call.args.at(-1)).toBe('--internal-provider-reboot');
    expect(call.stdin).not.toContain('private-token');
    expect(JSON.parse(call.stdin)).toEqual({ journal, dataRoot: DATA_ROOT });
    report.resourceId = 104;
    await expect(rebootLiveDeploymentInChild(input, { run })).rejects.toThrow();
  });
});
