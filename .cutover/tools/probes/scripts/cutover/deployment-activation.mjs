/* Cutover-only. Interrupted activation of a real installed-service store. */

import { promises as fsp, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createHost } from './deployment-host.mjs';
import { loadBindings } from './deployment-layout.mjs';
import { outcome } from './deployment-observe.mjs';

const APP_ID = 'cutover-service';
const OTHER_APP_ID = 'cutover-other';
const MODULES = {
  'src/core/lib/config/db.js': ['createControlDBClient'],
  'src/core/lib/db/tables/local-application-activation.js': [
    'createLocalApplicationActivation',
    'getLocalApplicationRunCreationFence',
    'getLocalApplicationServiceStartFence',
  ],
  'src/core/runtime/services/systemd-user-service-manager.js': [
    'createSystemdUserServiceOperator',
  ],
  'src/core/runtime/services/systemd-user-service.js': [
    'createSystemdUserServiceLayout',
  ],
  'test/runtime/fixtures/single-node-status-fixture.js': [
    'createSingleNodeStatusAuthorityFixture',
    'createSingleNodeStatusUpdateTarget',
  ],
};
// Each process has its own fixed clock, so a rewritten timestamp shows who
// wrote it and does not depend on how often the code reads the time.
const CLOCK = {
  create: 1_000,
  inspect: 2_000,
  refuse: 3_000,
  retry: 4_000,
  replay: 5_000,
};
const PENDING = [
  ['update', 'c'],
  ['rollback', 'c'],
];
const INSTALLED = [['install', 'a']];
const UPDATED = [...INSTALLED, ['update', 'b']];

/**
 * `at` names the last thing that happened before SIGKILL: a committed store
 * method, a completed systemctl effect or a published file. `effects` counts
 * the starts and stops that an exact retry may still issue.
 */
export const ACTIVATION_CASES = {
  'install-begun': {
    setup: [],
    interrupt: ['install', 'a'],
    at: 'beginInstall',
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: null, unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'a', start: 1, stop: 0 },
  },
  'install-activating': {
    setup: [],
    interrupt: ['install', 'a'],
    at: 'markActivating',
    retry: ['recover', 'a'],
    refuse: PENDING,
    before: { phase: 'ACTIVATING', selected: 'a', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'a', start: 1, stop: 0 },
  },
  'update-begun': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'beginChange',
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: 'a', unit: 'active' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 1 },
  },
  'update-stopped': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'stop',
    retry: ['recover', 'a'],
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: 'a', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-quiescent': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'markQuiescent',
    refuse: PENDING,
    before: { phase: 'QUIESCENT', selected: 'a', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-selector': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'selector',
    retry: ['recover', 'b'],
    refuse: PENDING,
    before: { phase: 'QUIESCENT', selected: 'a', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-receipt': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'receipt',
    refuse: PENDING,
    before: { phase: 'QUIESCENT', selected: 'a', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-selected': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'markSelected',
    retry: ['recover', 'b'],
    refuse: PENDING,
    before: { phase: 'SELECTED', selected: 'b', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-activating': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'markActivating',
    refuse: PENDING,
    before: { phase: 'ACTIVATING', selected: 'b', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'b', start: 1, stop: 0 },
  },
  'update-started': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'start',
    refuse: PENDING,
    before: { phase: 'ACTIVATING', selected: 'b', unit: 'active' },
    after: { outcome: 'target-active', selected: 'b', start: 0, stop: 0 },
  },
  'update-completed': {
    setup: INSTALLED,
    interrupt: ['update', 'b'],
    at: 'completeActivation',
    refuse: [['rollback', 'a']],
    before: { phase: 'ACTIVE', selected: 'b', unit: 'active' },
    after: { outcome: 'target-active', selected: 'b', start: 0, stop: 0 },
  },
  'restore-begun': {
    setup: INSTALLED,
    broken: 'b',
    interrupt: ['update', 'b'],
    at: 'beginSourceRestore',
    retry: ['recover', 'a'],
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: 'b', unit: 'failed' },
    after: { outcome: 'source-restored', selected: 'a', start: 1, stop: 1 },
  },
  'rollback-begun': {
    setup: UPDATED,
    interrupt: ['rollback', 'b'],
    at: 'beginChange',
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: 'b', unit: 'active' },
    after: {
      outcome: 'target-active',
      selected: 'a',
      start: 1,
      stop: 1,
      // A second rollback must not toggle back to the release it left.
      replayError: /must be invoked by the exact currently selected release/u,
    },
  },
  'guarded-rollback-begun': {
    setup: UPDATED,
    broken: 'b',
    guarded: true,
    interrupt: ['converge', 'a'],
    at: 'beginChange',
    refuse: PENDING,
    before: { phase: 'QUIESCING', selected: 'b', unit: 'inactive' },
    after: { outcome: 'target-active', selected: 'a', start: 1, stop: 0 },
  },
};

/**
 * @param {string} directory - Private case directory.
 * @returns {string} - Closed LMDB store of the installed application.
 */
export function activationStore(directory) {
  return path.join(
    directory,
    'root/data/applications',
    APP_ID,
    'state/control/lmdb',
  );
}

/**
 * @param {Record<string, any>} options - Child options.
 * @param {(at: string, detail: Record<string, any>) => Promise<never>} interrupted - Report a boundary and wait to be killed.
 * @returns {Promise<Record<string, any>>} - Observations of a closed step.
 */
export async function runActivation(options, interrupted) {
  const { directory, role } = options;
  const definition =
    ACTIVATION_CASES[
      /** @type {keyof typeof ACTIVATION_CASES} */ (options.name)
    ];
  const m = await loadBindings(options.layout, MODULES);
  const root = path.join(directory, 'root');
  const dataRoot = path.join(root, 'data');
  const configRoot = path.join(root, 'config');
  const inputs = path.join(directory, 'inputs');
  const requestFile = path.join(directory, 'request.json');

  const a = await m.createSingleNodeStatusAuthorityFixture({ appId: APP_ID });
  const other = await m.createSingleNodeStatusAuthorityFixture({
    appId: OTHER_APP_ID,
  });
  /** @type {Record<string, any>} */
  const releases = {
    a: { ...a, appId: APP_ID, bytes: 'status Linux SEA payload' },
    other: { ...other, appId: OTHER_APP_ID, bytes: 'status Linux SEA payload' },
  };
  for (const label of ['b', 'c'])
    releases[label] = {
      ...m.createSingleNodeStatusUpdateTarget(a, label),
      appId: APP_ID,
      bytes: `updated Linux SEA payload ${label}`,
    };
  const references = Object.fromEntries(
    Object.entries(releases).map(([label, release]) => [
      label,
      {
        artifactId: release.artifactRecord.artifactId,
        revisionId: release.revision.revisionId,
      },
    ]),
  );
  /**
   * @param {string} appId - Application.
   * @returns {Record<string, string>} - Installed layout.
   */
  const layoutFor = (appId) =>
    m.createSystemdUserServiceLayout({ appId, dataRoot, configRoot });
  const layout = layoutFor(APP_ID);
  const host = createHost({
    stateFile: path.join(directory, 'host.json'),
    effectsFile: path.join(directory, 'effects.jsonl'),
    layout,
  });

  /** @type {string | null} */
  let armed = null;
  /** @param {string} at - Boundary that just completed. */
  const boundary = async (at) => {
    if (at === armed) await interrupted(at, { releases: references });
  };
  let tokens = 0;
  let elapsed = 0;

  /**
   * A real packaged operator. Only systemctl, the resident observation, the
   * embedded identity and fixed inputs are supplied by the proof.
   * @param {string} label - Invoking release.
   * @returns {Record<string, Function>} - Service operator.
   */
  function operator(label) {
    const release = releases[label];
    const target = release.artifactRecord.target;
    const appLayout = layoutFor(release.appId);
    const appHost =
      release.appId === APP_ID
        ? host
        : createHost({
            stateFile: path.join(directory, 'host-other.json'),
            effectsFile: path.join(directory, 'effects.jsonl'),
            layout: appLayout,
          });
    return m.createSystemdUserServiceOperator({
      platform: 'linux',
      architecture: target.architecture,
      nodeVersion: target.nodeVersion,
      artifactPath: path.join(inputs, label),
      configRoot,
      environment: {},
      getLocalAppStorageLayout: () => ({
        ...appLayout,
        appRoot: appLayout.serviceRoot,
      }),
      getUid: () => 1000,
      getEffectiveUid: () => 1000,
      getFilesystemUid: () => process.getuid?.() ?? 1000,
      // The production lock is a Linux abstract socket.
      ...(process.platform === 'linux'
        ? {}
        : { acquireOperationLock: async () => async () => {} }),
      fsOps: {
        ...fsp,
        rename: async (
          /** @type {string} */ from,
          /** @type {string} */ to,
        ) => {
          await fsp.rename(from, to);
          if (to === layout.currentLink) await boundary('selector');
          if (to === layout.installationPath) await boundary('receipt');
        },
      },
      createLocalApplicationActivation: (/** @type {any} */ control) => {
        const store = m.createLocalApplicationActivation(control);
        return Object.fromEntries(
          Object.entries(store).map(([method, work]) => [
            method,
            async (/** @type {any} */ input) => {
              const result = await work(input);
              await boundary(method);
              return result;
            },
          ]),
        );
      },
      createToken: () => `${role}-${(tokens += 1)}`,
      now: () => CLOCK[/** @type {keyof typeof CLOCK} */ (role)],
      monotonicNow: () => elapsed,
      wait: async (/** @type {number} */ duration) => {
        elapsed += duration;
      },
      pollIntervalMs: 1,
      startTimeoutMs: 2,
      stopTimeoutMs: 2,
      execute: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
      ) => {
        const result = await appHost.execute(command, args);
        await boundary(args[1]);
        return result;
      },
      readRuntimeState: appHost.readRuntimeState,
      readEmbeddedRevisionRuntimePair: async () => ({
        revision: release.revision,
        runtime: {
          appId: release.appId,
          revisionId: release.revision.revisionId,
          target,
        },
      }),
    });
  }

  /**
   * @param {string[]} action - Method and invoking release.
   * @returns {Promise<any>} - Receipt.
   */
  const perform = async ([method, label]) => {
    const input =
      method === 'converge' && existsSync(requestFile)
        ? JSON.parse(await fsp.readFile(requestFile, 'utf8'))
        : undefined;
    return await operator(label)[method](input);
  };

  if (role === 'create') {
    mkdirSync(inputs, { mode: 0o700 });
    for (const [label, release] of Object.entries(releases))
      writeFileSync(path.join(inputs, label), release.bytes, { mode: 0o700 });
    for (const action of definition.setup) {
      const receipt = await perform(action);
      if (receipt.requestStatus !== 'fulfilled')
        throw new Error(`Setup did not complete: ${JSON.stringify(receipt)}`);
    }
    if ('broken' in definition)
      host.breakRelease(references[definition.broken].artifactId);
    if ('guarded' in definition) {
      const status = await operator('a').status({ retainedTransition: true });
      writeFileSync(
        requestFile,
        JSON.stringify({ retainedTransition: status.retainedTransition.next }),
        { mode: 0o600 },
      );
    }
    armed = definition.at;
    await perform(definition.interrupt);
    throw new Error(`The writer never reached ${definition.at}.`);
  }

  if (role === 'inspect') {
    /** @type {Record<string, any>} */
    const views = {};
    for (const label of ['a', 'b', 'c', 'other'])
      views[`status ${label}`] = await outcome(() =>
        operator(label).status({ retainedTransition: true }),
      );
    const db = await m.createControlDBClient('lmdb', {
      path: layout.controlPath,
      readOnly: true,
    });
    try {
      const control = { db, tableName: layout.executionLedgerTable };
      const store = m.createLocalApplicationActivation(control);
      for (const appId of [APP_ID, OTHER_APP_ID])
        views[`activation ${appId}`] = await outcome(() =>
          store.get({ appId }),
        );
      // Dispatch under any revision but the admitted one must be refused.
      for (const label of ['a', 'b', 'c']) {
        const input = { ...control, appId: APP_ID, ...references[label] };
        views[`run ${label}`] = await outcome(() =>
          m.getLocalApplicationRunCreationFence(input),
        );
        views[`resident ${label}`] = await outcome(() =>
          m.getLocalApplicationServiceStartFence(input),
        );
      }
    } finally {
      await db.close();
    }
    return views;
  }

  if (role === 'refuse') {
    /** @type {Record<string, any>} */
    const refusals = {};
    for (const action of definition.refuse)
      refusals[action.join(' ')] = await outcome(() => perform(action));
    return refusals;
  }

  const retry = 'retry' in definition ? definition.retry : definition.interrupt;
  return { [retry.join(' ')]: await outcome(() => perform(retry)) };
}
