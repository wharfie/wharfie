/* Cutover-only. Synthetic controller journals behind the packaged command. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import { recordEffect } from './deployment-host.mjs';
import { loadBindings } from './deployment-layout.mjs';
import { describeError, outcome } from './deployment-observe.mjs';

const APP_ID = 'cutover-app';
const OTHER_APP_ID = 'cutover-other';
const MODULES = {
  'src/core/lib/db/tables/local-application-activation.js': [
    'createLocalApplicationActivationTransitionId',
  ],
  'src/core/resources/builds/actor-system-cli/control_cmds/deployment.js': [
    'createPackagedDeploymentCommand',
  ],
  'src/core/runtime/providers/hetzner/single-node-provisioning.js': [
    'createHetznerProvisionedResourceRecord',
    'createHetznerProvisioningMutationAttempt',
  ],
  'src/core/runtime/single-node-deployment-journal.js': [
    'advanceSingleNodeDeploymentJournal',
    'authorizeSingleNodeDeploymentDestroy',
    'completeSingleNodeDeploymentMutation',
    'createSingleNodeDeploymentJournalStore',
    'getSingleNodeDeploymentEffectiveDesired',
    'prepareSingleNodeDeploymentMutation',
    'recordSingleNodeDeploymentActivation',
    'recordSingleNodeDeploymentResource',
    'recordSingleNodeDeploymentSshHost',
    'settleSingleNodeDeploymentReleaseTransition',
  ],
  'src/core/runtime/single-node-deployment-operation-lock.js': [
    'acquireSingleNodeDeploymentOperationLock',
  ],
  'src/core/runtime/single-node-deployment-update.js': [
    'createSingleNodeDeploymentUpdateCoordinator',
  ],
  'test/runtime/fixtures/single-node-status-fixture.js': [
    'activationEvidence',
    'createSingleNodeStatusAuthorityFixture',
    'createSingleNodeStatusUpdateTarget',
  ],
};
const RESOURCE_IDS = { firewall: 101, primaryIp: 102, server: 103 };
const PUBLIC_ROLES = {
  firewall: 'firewall',
  primaryIp: 'primary-ip',
  server: 'server',
};
// Another in-flight or committed target, and another application.
const PENDING = [
  ['update', 'c'],
  ['recover', 'c'],
  ['update', 'other'],
];
const NOT_ACTIVE = [
  ['stale-commit', 'a'],
  ['update', 'b'],
  ['recover', 'b'],
  ['update', 'other'],
];
const BEFORE = { phase: 'active', transition: 'update', release: 'a' };

/**
 * `at` names the last completed local write or remote effect. `generations`
 * counts the journal records that an exact retry still has to write, and
 * `effects` its remote mutations in order.
 */
export const JOURNAL_CASES = {
  'provision-fence': {
    seed: 'server-fence',
    at: 'seeded',
    retry: ['resume', 'a'],
    refuse: [...NOT_ACTIVE, ['changed-fence', 'a']],
    before: { phase: 'provisioning', transition: 'install', release: null },
    after: { release: 'a', generations: 8, effects: [] },
  },
  'apply-activating': {
    seed: 'activating',
    at: 'seeded',
    retry: ['resume', 'a'],
    refuse: NOT_ACTIVE,
    before: { phase: 'activating', transition: 'install', release: null },
    after: { release: 'a', generations: 3, effects: [] },
  },
  'update-prepared': {
    interrupt: ['update', 'b'],
    at: 'activate',
    retry: ['recover', 'b'],
    refuse: PENDING,
    foreign: true,
    before: BEFORE,
    after: { release: 'b', generations: 2, effects: ['activate b'] },
  },
  'update-reply-lost': {
    interrupt: ['update', 'b'],
    at: 'activated',
    refuse: PENDING,
    before: BEFORE,
    after: { release: 'b', generations: 2, effects: ['activate b'] },
  },
  'update-linked': {
    interrupt: ['update', 'b'],
    at: 'linked',
    retry: ['recover', 'b'],
    refuse: PENDING,
    before: { ...BEFORE, temporaries: 1 },
    after: { release: 'b', generations: 2, effects: ['activate b'] },
  },
  'update-recorded': {
    interrupt: ['update', 'b'],
    at: 'recorded',
    refuse: PENDING,
    before: BEFORE,
    after: { release: 'b', generations: 1, effects: ['activate b'] },
  },
  'update-settled': {
    interrupt: ['update', 'b'],
    at: 'settled',
    refuse: [
      ['recover', 'c'],
      ['update', 'other'],
    ],
    before: { phase: 'active', transition: null, release: 'b' },
    after: { release: 'b', generations: 0, effects: ['activate b'] },
  },
  'update-drained': {
    interrupt: ['drain', 'b'],
    at: 'activate',
    retry: ['recover', 'b'],
    refuse: [...PENDING, ['update', 'b']],
    before: BEFORE,
    after: {
      release: 'b',
      generations: 2,
      effects: ['drain-preflight b', 'activate b'],
      replayEffects: ['activate b'],
    },
  },
  'restore-current': {
    interrupt: ['update', 'b'],
    at: 'activate',
    retry: ['recover', 'a'],
    refuse: PENDING,
    before: BEFORE,
    after: { release: 'a', generations: 1, effects: ['activate a'] },
  },
  'rollback-prepared': {
    seed: 'updated',
    interrupt: ['rollback', 'b'],
    at: 'converge',
    retry: ['recover', 'b'],
    refuse: [
      ['rollback', 'b'],
      ['update', 'b'],
      ['update', 'c'],
      ['update', 'other'],
    ],
    before: { phase: 'active', transition: 'rollback', release: 'b' },
    after: { release: 'a', generations: 2, effects: ['converge a'] },
  },
  'rollback-reply-lost': {
    seed: 'updated',
    interrupt: ['rollback', 'b'],
    at: 'converged',
    retry: ['recover', 'a'],
    refuse: [
      ['rollback', 'a'],
      ['update', 'c'],
    ],
    before: { phase: 'active', transition: 'rollback', release: 'b' },
    after: { release: 'a', generations: 2, effects: ['converge a'] },
  },
  destroying: {
    seed: 'destroying',
    at: 'seeded',
    retry: ['authorize', 'a'],
    refuse: [
      ['update', 'b'],
      ['rollback', 'b'],
      ['wrong-purge', 'a'],
      ['update', 'other'],
    ],
    before: { phase: 'destroying', transition: null, release: 'a' },
    after: { release: 'a', generations: 0, effects: [] },
  },
};

/** Applications whose journal the orchestrator copies for the foreign case. */
export const JOURNAL_APPS = Object.freeze({
  app: APP_ID,
  other: OTHER_APP_ID,
});

/**
 * @param {Record<string, any>} options - Child options.
 * @param {(at: string, detail: Record<string, any>) => Promise<never>} interrupted - Report a boundary and wait to be killed.
 * @returns {Promise<Record<string, any>>} - Observations of a closed step.
 */
export async function runJournal(options, interrupted) {
  const { directory, role } = options;
  const definition =
    JOURNAL_CASES[/** @type {keyof typeof JOURNAL_CASES} */ (options.name)];
  const m = await loadBindings(options.layout, MODULES);
  const root = path.join(directory, 'root');
  const dataRoot = path.join(root, 'data');
  const effectsFile = path.join(directory, 'effects.jsonl');
  const guestFile = path.join(directory, 'guest.json');

  // The real operation lock covers one instance on the whole host, so cases
  // and proofs that run side by side need distinct instances.
  const deploymentId = `cutover-${options.name}-${options.run}`;
  const a = await m.createSingleNodeStatusAuthorityFixture({
    appId: APP_ID,
    deploymentId,
  });
  const other = await m.createSingleNodeStatusAuthorityFixture({
    appId: OTHER_APP_ID,
    deploymentId,
  });
  /** @type {Record<string, any>} */
  const releases = {
    a: { ...a, appId: APP_ID },
    other: { ...other, appId: OTHER_APP_ID },
  };
  for (const label of ['b', 'c', 'older'])
    releases[label] = {
      ...m.createSingleNodeStatusUpdateTarget(a, label),
      appId: APP_ID,
    };
  /**
   * @param {string} artifactId - Release artifact.
   * @returns {string} - Case label.
   */
  const labelOf = (artifactId) =>
    Object.keys(releases).find(
      (label) => releases[label].artifactRecord.artifactId === artifactId,
    ) ?? artifactId;
  /**
   * @param {any} artifact - Desired or recorded artifact.
   * @returns {any} - Exact release reference.
   */
  const reference = (artifact) => ({
    artifactId: artifact.artifactId,
    revisionId: artifact.revisionId,
  });
  /** @param {any} desired - Release now running on the synthetic guest. */
  const setGuest = (desired) => {
    writeFileSync(guestFile, JSON.stringify(reference(desired.artifact)), {
      mode: 0o600,
    });
  };

  /** @type {string | null} */
  let armed = null;
  /** @param {string} at - Boundary that just completed. */
  const boundary = async (at) => {
    if (at === armed) await interrupted(at, {});
  };
  // The journal store unlinks its temporary name only after publishing.
  const { unlink } = fsPromises;
  fsPromises.unlink = async (file) => {
    if (/\/\.journal-\d+-[^/]+\.tmp$/u.test(String(file)))
      await boundary('linked');
    return await unlink(file);
  };

  /**
   * @param {any} input - Store identity.
   * @returns {any} - Real store with write boundaries.
   */
  const createJournalStore = (input) => {
    const store = m.createSingleNodeDeploymentJournalStore(input);
    return Object.freeze({
      ...store,
      commit: async (/** @type {any} */ request) => {
        const result = await store.commit(request);
        const { transition } = result.release;
        if (!transition) await boundary('settled');
        else if (transition.target.activation) await boundary('recorded');
        return result;
      },
    });
  };
  const store = createJournalStore({
    appId: APP_ID,
    deploymentInstanceId: a.desired.deploymentInstanceId,
    dataRoot,
  });

  /**
   * @param {string} port - Production capability.
   * @returns {() => never} - Refusal.
   */
  const forbidden = (port) => () => {
    throw new Error(`The offline proof reached ${port}.`);
  };
  /**
   * @param {any} target - New release.
   * @returns {string} - Guest transition identity.
   */
  const transitionId = (target) =>
    m.createLocalApplicationActivationTransitionId({
      appId: APP_ID,
      action: 'update',
      source: reference(
        (target.artifactId === a.desired.artifact.artifactId ? releases.b : a)
          .desired.artifact,
      ),
      target: reference(target),
      sourceRecordVersion: 5,
      sourceSelectionGeneration: 1,
    });

  /**
   * Run one leaf of the real packaged command. Only the embedded identity and
   * payload, the provider and the SSH ports are synthetic.
   * @param {string} operation - Deployment leaf, or `drain`.
   * @param {string} label - Embedded release of the invoking SEA.
   * @param {string} [selectedRoot] - Local authority root.
   * @returns {Promise<Record<string, any>>} - Exit status, output and reads.
   */
  async function invoke(operation, label, selectedRoot = dataRoot) {
    const release = releases[label];
    const reads = { provider: 0, guest: 0 };
    /** @type {any[]} */
    const output = [];
    /** @type {any[]} */
    const failures = [];
    /** @type {{exitCode: number | undefined}} */
    const processRef = { exitCode: undefined };
    const command = m.createPackagedDeploymentCommand({
      readRevisionRuntimePair: async () => ({
        revision: release.revision,
        runtime: {
          appId: release.appId,
          revisionId: release.revision.revisionId,
        },
      }),
      readDeploymentPayload: async () => ({
        artifactRecord: release.artifactRecord,
        source: {
          observation: {
            artifactId: release.artifactRecord.artifactId,
            byteDigest: release.artifactRecord.byteDigest,
            size: release.artifactRecord.size,
          },
          createReadStream: forbidden('an artifact upload'),
          verifyUnchanged: async () => {},
          close: async () => {},
        },
      }),
      createJournalStore,
      createUpdateCoordinator: () =>
        m.createSingleNodeDeploymentUpdateCoordinator({
          acquireOperationLock: m.acquireSingleNodeDeploymentOperationLock,
          createJournalStore,
          readSshIdentity: async () => a.sshIdentity,
          prepareDrain: async (/** @type {any} */ { target }) => {
            recordEffect(effectsFile, {
              effect: 'drain-preflight',
              release: labelOf(target.artifactId),
            });
            return { transitionId: transitionId(target), admissionVersion: 0 };
          },
          activate: async (/** @type {any} */ request) => {
            recordEffect(effectsFile, {
              effect: 'activate',
              release: labelOf(request.desired.artifact.artifactId),
              desiredRevisionId: request.desired.desiredRevisionId,
              incarnationId: request.incarnationId,
              retainedArtifactIds: request.retainedArtifactIds,
              drainFromArtifactId: request.drainFromArtifactId ?? null,
              drainGuard: request.drainGuard ?? null,
            });
            await boundary('activate');
            setGuest(request.desired);
            await boundary('activated');
            return m.activationEvidence({ ...a, desired: request.desired });
          },
        }),
      prepareRemoteRollback: async (/** @type {any} */ { journal }) => {
        const target =
          journal.release.transition?.target.desired ??
          (journal.release.rollbackRequestId
            ? journal.release.current.desired
            : journal.release.rollback.desired);
        const requestId = transitionId(target.artifact);
        return {
          requestId,
          converge: async () => {
            recordEffect(effectsFile, {
              effect: 'converge',
              release: labelOf(target.artifact.artifactId),
              requestId,
            });
            await boundary('converge');
            setGuest(target);
            await boundary('converged');
            return 'active';
          },
        };
      },
      inspectStatusByProvider: {
        aws: forbidden('AWS'),
        hetzner: async (/** @type {any} */ { journal }) => {
          reads.provider += 1;
          /**
           * @param {any[]} entries - Evidence.
           * @param {string} name - Role.
           * @returns {any} - Entry.
           */
          const find = (entries, name) =>
            entries.find((entry) => entry.role === name);
          const resources = Object.entries(PUBLIC_ROLES).map(([name, role]) => {
            const known = find(journal.resources, name);
            return {
              role,
              id: known ? String(known.providerResourceId) : null,
              state: known
                ? 'exact'
                : find(journal.mutationAttempts, name)
                  ? 'settling'
                  : 'absent',
              publicIpv4: known?.publicIpv4 ?? null,
            };
          });
          return {
            status: resources.every(({ state }) => state === 'exact')
              ? 'exact'
              : 'converging',
            resources,
          };
        },
      },
      inspectRemoteStatus: async (/** @type {any} */ { journal }) => {
        reads.guest += 1;
        if (journal.phase === 'destroying')
          return {
            state: 'not-applicable',
            address: null,
            hostKeyFingerprint: null,
            service: null,
          };
        const active = existsSync(guestFile)
          ? JSON.parse(readFileSync(guestFile, 'utf8'))
          : { artifactId: null, revisionId: null };
        const desired = reference(
          m.getSingleNodeDeploymentEffectiveDesired(journal).artifact,
        );
        return {
          state: 'observed',
          address: journal.sshHost.address,
          hostKeyFingerprint: journal.sshHost.fingerprint,
          service: {
            health: active.artifactId ? 'healthy' : 'absent',
            activeArtifactId: active.artifactId,
            activeRevisionId: active.revisionId,
            desiredMatches:
              active.artifactId === desired.artifactId &&
              active.revisionId === desired.revisionId,
          },
        };
      },
      createPreviewByProvider: {
        aws: forbidden('AWS'),
        hetzner: forbidden('Hetzner'),
      },
      createApplyCoordinatorByProvider: {
        aws: forbidden('AWS'),
        hetzner: forbidden('Hetzner'),
      },
      createDestroyCoordinatorByProvider: {
        aws: forbidden('AWS'),
        hetzner: forbidden('Hetzner'),
      },
      executeRemote: forbidden('SSH'),
      inspectRemoteCoordinator: forbidden('SSH'),
      takeoverRemoteCoordinator: forbidden('SSH'),
      requireAwsProvider: forbidden('AWS'),
      resolveDataRoot: forbidden('the default data root'),
      processRef,
      output: {
        json: (/** @type {any} */ value) => output.push(value),
        failure: (/** @type {unknown} */ error) =>
          failures.push(describeError(error)),
      },
    });
    await command.parseAsync(
      [
        operation === 'drain' ? 'update' : operation,
        ...(operation === 'drain' ? ['--drain'] : []),
        '--deployment-instance',
        a.desired.deploymentInstanceId,
        '--data-root',
        selectedRoot,
        '--json',
      ],
      { from: 'user' },
    );
    return { exitCode: processRef.exitCode ?? 0, output, failures, reads };
  }

  const { intent } = a.providerIntent;
  /**
   * @param {string} name - Resource role.
   * @returns {any[]} - Journal transitions.
   */
  const provision = (name) => [
    (/** @type {any} */ journal) =>
      m.prepareSingleNodeDeploymentMutation(
        journal,
        m.createHetznerProvisioningMutationAttempt(intent, name),
      ),
    (/** @type {any} */ journal) =>
      m.completeSingleNodeDeploymentMutation(
        journal,
        m.createHetznerProvisionedResourceRecord(
          intent,
          name,
          RESOURCE_IDS[/** @type {keyof typeof RESOURCE_IDS} */ (name)],
        ),
      ),
    ...(name === 'firewall'
      ? []
      : [
          (/** @type {any} */ journal) =>
            m.recordSingleNodeDeploymentResource(journal, {
              ...journal.resources.find(
                (/** @type {any} */ entry) => entry.role === name,
              ),
              publicIpv4: a.publicIpv4,
            }),
        ]),
  ];
  /**
   * @param {string} phase - Next lifecycle phase.
   * @returns {any} - Journal transition.
   */
  const advance = (phase) => (/** @type {any} */ journal) =>
    m.advanceSingleNodeDeploymentJournal(journal, phase);
  // One transition per generation, so a reader can resume from any of them.
  const installation = [
    advance('provisioning'),
    ...provision('firewall'),
    ...provision('primaryIp'),
    ...provision('server'),
    advance('provisioned'),
    (/** @type {any} */ journal) =>
      m.recordSingleNodeDeploymentSshHost(journal, {
        address: a.publicIpv4,
        algorithm: 'ssh-ed25519',
        fingerprint: a.hostKeyFingerprint,
      }),
    advance('activating'),
    (/** @type {any} */ journal) =>
      m.recordSingleNodeDeploymentActivation(journal, m.activationEvidence(a)),
    m.settleSingleNodeDeploymentReleaseTransition,
    advance('active'),
  ];

  /**
   * @param {any} journal - Current record.
   * @param {any} next - Successor.
   * @returns {Promise<any>} - Published record.
   */
  const commit = async (journal, next) =>
    await store.commit({
      expectedGeneration: journal.generation,
      expectedJournalId: journal.journalId,
      next,
    });
  /**
   * @param {number} generations - Stop after this many transitions.
   * @returns {Promise<any>} - Latest record.
   */
  async function resume(generations) {
    let journal = await store.read();
    while (journal.generation < generations)
      journal = await commit(
        journal,
        installation[journal.generation](journal),
      );
    if (journal.release.current) setGuest(journal.release.current.desired);
    return journal;
  }

  /**
   * @param {string[]} action - Operation and invoking release.
   * @returns {Promise<any>} - Exact result.
   */
  async function perform([operation, label]) {
    const journal = await store.read();
    if (operation === 'resume') {
      // The same fence is a replay, never a second provider create.
      const attempt = journal.mutationAttempts.at(-1);
      const replay =
        journal.phase === 'provisioning'
          ? await commit(
              journal,
              m.prepareSingleNodeDeploymentMutation(journal, attempt.evidence),
            )
          : journal;
      const settled = await resume(installation.length);
      return {
        replayed: replay.journalId === journal.journalId,
        journalId: settled.journalId,
        generation: settled.generation,
        phase: settled.phase,
      };
    }
    if (operation === 'authorize') {
      const next = m.authorizeSingleNodeDeploymentDestroy(journal);
      return (await commit(journal, next)).journalId;
    }
    if (operation === 'wrong-purge')
      return m.authorizeSingleNodeDeploymentDestroy(
        journal,
        releases.c.desired.desiredRevisionId,
      );
    if (operation === 'stale-commit')
      return await store.commit({
        expectedGeneration: journal.generation - 1,
        expectedJournalId: journal.journalId,
        next: journal,
      });
    if (operation === 'changed-fence')
      return m.prepareSingleNodeDeploymentMutation(
        journal,
        m.createHetznerProvisioningMutationAttempt(
          other.providerIntent.intent,
          'server',
        ),
      );
    return await invoke(operation, label);
  }

  if (role === 'create') {
    const seed = 'seed' in definition ? definition.seed : 'active';
    await store.initialize({
      desired: a.desired,
      providerIntent: a.providerIntent,
    });
    await resume(
      seed === 'server-fence'
        ? 7
        : seed === 'activating'
          ? installation.length - 3
          : installation.length,
    );
    if (seed === 'updated') {
      const updated = await invoke('update', 'b');
      if (updated.exitCode)
        throw new Error(`Setup did not complete: ${JSON.stringify(updated)}`);
    }
    if (seed === 'destroying') {
      const journal = await store.read();
      await commit(
        journal,
        m.authorizeSingleNodeDeploymentDestroy(journal, journal.incarnationId),
      );
    }
    armed = definition.at;
    if ('interrupt' in definition) {
      const result = await perform(definition.interrupt);
      throw new Error(
        `The writer never reached ${definition.at}: ${JSON.stringify(result)}`,
      );
    }
    await boundary('seeded');
  }

  if (role === 'inspect') {
    /** @type {Record<string, any>} */
    const views = { journal: await outcome(() => store.read()) };
    for (const label of ['a', 'b', 'older', 'other'])
      views[`status ${label}`] = await invoke('status', label);
    views['status absent root'] = await invoke(
      'status',
      'a',
      path.join(root, 'absent'),
    );
    return views;
  }

  // The same instance ID, with the journal misfiled under the wrong app.
  if (role === 'foreign')
    return {
      'status misfiled': await invoke(
        'status',
        'other',
        path.join(root, 'misfiled'),
      ),
    };

  if (role === 'refuse') {
    /** @type {Record<string, any>} */
    const refusals = {};
    for (const action of definition.refuse)
      refusals[action.join(' ')] = await outcome(() => perform(action));
    return refusals;
  }

  const retry =
    'retry' in definition
      ? definition.retry
      : /** @type {any} */ (definition).interrupt;
  return { [retry.join(' ')]: await outcome(() => perform(retry)) };
}
