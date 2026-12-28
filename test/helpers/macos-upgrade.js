/* eslint-disable jsdoc/require-jsdoc */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderMacOSLoginAgent } from '../../scripts/macos-login-agent.js';
import { runPreflight } from '../../scripts/macos-upgrade/preflight.js';
import { validatePlan } from '../../scripts/macos-upgrade/plan.js';
import { LMDB_HOLDER_LOCK_FILE } from '../../src/core/lib/db/lmdb-holder-lock.js';
import {
  APPLICATION_REVISION_ASSET_NAME,
  ARTIFACT_RUNTIME_ASSET_NAME,
  ARTIFACT_RUNTIME_KIND,
} from '../../src/core/resources/builds/lib/revision-runtime-assets.js';
import {
  createApplicationRevision,
  DEPENDENCY_LOCK_INPUT_FORMAT,
  RUNTIME_INPUT_FORMAT,
  SOURCE_TREE_INPUT_FORMAT,
} from '../../src/core/runtime/application-revision.js';
import { createArtifactRecord } from '../../src/core/runtime/artifact-record.js';
import { createLocalAppStorageLayout } from '../../src/core/runtime/local-app-storage.js';

/** @typedef {Record<string, any>} Json */

export const APP_ID = 'example';
export const LABEL = 'io.example.worker';
export const OS_BUILD = '99Z999';
export const TARGET = {
  nodeVersion: '24.13.1',
  platform: 'darwin',
  architecture: process.arch,
};
export const DAILY = {
  cron: '30 6 * * *',
  timeZone: 'America/New_York',
  workflow: 'refresh',
  input: { note: 'private-input' },
  missed: 'latest',
  overlap: 'coalesce',
};

/** @param {string} value */
const digest = (value) => ({
  algorithm: 'sha256',
  value: createHash('sha256').update(value).digest('base64url'),
});

/** @param {{source?: string, schedules?: Json, stepId?: string, assets?: Record<string, string>, appId?: string, activities?: 'none'|'unclassified'}} [options] */
export function createRevision(options = {}) {
  const { source = 'one', stepId = 'work', assets, appId = APP_ID } = options;
  const contract = {
    schemaVersion: 4,
    app: { id: appId },
    cli: { entrypoint: { kind: 'node', path: 'cli.js', export: 'main' } },
  };
  return createApplicationRevision({
    contract:
      options.activities === 'none'
        ? contract
        : {
            ...contract,
            activities: {
              work: {
                entrypoint: { kind: 'node', path: 'a.js', export: 'work' },
                ...(options.activities === 'unclassified'
                  ? {}
                  : { uncertainty: 'read-only' }),
              },
            },
            workflows: {
              refresh: {
                steps: [
                  {
                    id: stepId,
                    kind: 'activity',
                    activity: 'work',
                    input: { kind: 'workflow-input' },
                  },
                ],
              },
            },
            schedules: options.schedules ?? { daily: DAILY },
          },
    inputs: {
      source: { format: SOURCE_TREE_INPUT_FORMAT, digest: digest(source) },
      dependencies: {
        format: DEPENDENCY_LOCK_INPUT_FORMAT,
        digest: digest('dependencies'),
      },
      runtime: { format: RUNTIME_INPUT_FORMAT, digest: digest('runtime') },
      ...(assets
        ? {
            assets: Object.entries(assets).map(([name, content]) => ({
              name,
              digest: digest(content),
            })),
          }
        : {}),
    },
  });
}

/** @param {{appId: string, dataRoot: string}} profile */
export function createStoreFiles(profile) {
  const { controlPath, applicationStatePath } =
    createLocalAppStorageLayout(profile);
  const create = (/** @type {string} */ path) => {
    const root = join(path, 'lmdb');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const data = join(root, 'data.mdb');
    const lock = join(root, LMDB_HOLDER_LOCK_FILE);
    for (const file of [data, lock])
      writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    return { root, data, lock };
  };
  return {
    control: create(controlPath),
    application: create(applicationStatePath),
  };
}

/** @param {number} value */
function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

/** @param {string} value */
const field = (value) =>
  Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)]);

/**
 * @param {Record<string, string>} assets
 * @param {string} [banner]
 * @returns {Buffer}
 */
export function encodeSeaBlob(
  assets,
  banner = '// wharfie:volume-supervision:v1\n',
) {
  const entries = Object.entries(assets);
  return Buffer.concat([
    Buffer.from('20da43010900000002', 'hex'),
    field('index.cjs'),
    field(`${banner}throw new Error("The preflight must never run this.");`),
    u64(entries.length),
    ...entries.flatMap(([name, value]) => [field(name), field(value)]),
  ]);
}

/** @param {Buffer} blob @returns {Buffer} */
export function wrapMachO(blob) {
  const start = 32 + 152;
  const header = Buffer.alloc(start);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(process.arch === 'arm64' ? 0x100000c : 0x1000007, 4);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(152, 20);
  const segment = header.subarray(32);
  segment.writeUInt32LE(0x19, 0);
  segment.writeUInt32LE(152, 4);
  segment.write('NODE_SEA', 8, 'latin1');
  segment.writeBigUInt64LE(BigInt(blob.length), 32);
  segment.writeBigUInt64LE(BigInt(start), 40);
  segment.writeBigUInt64LE(BigInt(blob.length), 48);
  segment.writeUInt32LE(1, 64);
  segment.write('__NODE_SEA_BLOB', 72, 'latin1');
  segment.write('NODE_SEA', 88, 'latin1');
  segment.writeBigUInt64LE(BigInt(blob.length), 112);
  segment.writeUInt32LE(start, 120);
  return Buffer.concat([header, blob]);
}

/** @param {ReturnType<typeof createRevision>} revision @returns {Record<string, string>} */
export function embeddedAssets(revision) {
  return {
    // User assets can contain anything, including a lookalike document.
    'user-data': `NODE_SEA\0${APPLICATION_REVISION_ASSET_NAME}{}`,
    [APPLICATION_REVISION_ASSET_NAME]: JSON.stringify(revision),
    [ARTIFACT_RUNTIME_ASSET_NAME]: JSON.stringify({
      schemaVersion: 1,
      kind: ARTIFACT_RUNTIME_KIND,
      appId: revision.contract.app.id,
      revisionId: revision.revisionId,
      target: TARGET,
    }),
  };
}

/** @param {Buffer} bytes @param {ReturnType<typeof createRevision>} revision @param {Json} [signing] */
export function createRecord(bytes, revision, signing = { mode: 'ad-hoc' }) {
  return createArtifactRecord({
    bytes,
    revision,
    target: TARGET,
    provenance: {
      schemaVersion: 1,
      builder: {
        name: '@wharfie/wharfie',
        version: '0.0.18',
        runtimeDigest: revision.inputs.runtime.digest,
        toolchainDigest: digest('toolchain'),
      },
      node: {
        version: TARGET.nodeVersion,
        binary: { digest: digest('node') },
      },
      dependencies: {
        lock: revision.inputs.dependencies,
        digest: digest('closure'),
      },
      signing,
    },
  });
}
/**
 * One prepared profile with two synthetic releases. The files, bytes, records
 * and embedded identities are real; only Apple's tools are replaced, so the
 * same checks run on any platform. On Linux the caller fakes the platform.
 * @param {{installed?: Parameters<typeof createRevision>[0], candidate?: Parameters<typeof createRevision>[0], profile?: Json, plan?: Json, banners?: {installed?: string, candidate?: string}}} [options]
 */
export function createDeployment(options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wharfie-upgrade-')));
  const at = (/** @type {string[]} */ ...names) => join(root, ...names);
  for (const name of [
    'deploy',
    'home',
    'data',
    'app-data',
    'releases',
    'output',
    'LaunchAgents',
  ])
    mkdirSync(at(name), { mode: 0o700 });
  const write = (
    /** @type {string} */ path,
    /** @type {string | Buffer | Json} */ value,
    mode = 0o600,
  ) => {
    writeFileSync(
      path,
      typeof value === 'string' || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value),
      { mode },
    );
    chmodSync(path, mode);
    return path;
  };
  const release = (
    /** @type {'installed'|'candidate'} */ side,
    /** @type {Parameters<typeof createRevision>[0]} */ revisionOptions,
  ) => {
    const revision = createRevision(revisionOptions);
    const bytes = wrapMachO(
      encodeSeaBlob(embeddedAssets(revision), options.banners?.[side]),
    );
    const record = createRecord(bytes, revision);
    return {
      revision,
      record,
      executable: write(at('releases', side), bytes, 0o700),
      recordPath: write(at('releases', `${side}.artifact.json`), record),
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const installed = release('installed', options.installed);
  const candidate = release('candidate', {
    source: 'two',
    ...options.candidate,
  });
  /** @type {import('../../scripts/macos-login-agent.js').LoginProfile} */
  const profile = {
    directory: at('deploy'),
    appId: APP_ID,
    label: LABEL,
    home: at('home'),
    dataRoot: at('data'),
    appRoot: at('app-data'),
    appRootVariable: 'EXAMPLE_HOME',
    artifactIds: [installed.record.artifactId, candidate.record.artifactId],
    accessCheck: ['check-access'],
    ...options.profile,
  };
  if (profile.accessCheck === undefined) delete profile.accessCheck;
  const stores = createStoreFiles(profile);
  const rendered = renderMacOSLoginAgent(profile, (path) =>
    mkdirSync(path, { mode: 0o700 }),
  );
  write(rendered.files.launcher, rendered.script, 0o700);
  write(rendered.supervisor, rendered.supervisorBytes);
  for (const [path, job] of rendered.jobs) write(path, job);
  /** @param {{executable: string}} source */
  const select = ({ executable }) => {
    copyFileSync(executable, at('deploy', 'staged'));
    renameSync(at('deploy', 'staged'), rendered.files.binary);
  };
  select(installed);

  /** @type {Json} */
  const plan = {
    schemaVersion: 1,
    kind: 'wharfie.macos-upgrade-plan',
    profile,
    installed: {
      executable: installed.executable,
      record: installed.recordPath,
      permissions: ['calendar'],
    },
    candidate: {
      executable: candidate.executable,
      record: candidate.recordPath,
      permissions: ['calendar'],
    },
    helpers: [],
    otherJobs: [],
    acceptedResets: [],
    ...options.plan,
  };
  /** @type {{now: number, osBuild: string, signatures: Map<string, Partial<import('../../scripts/macos-upgrade/tools.js').Signature> | null>, refuse: Set<string>, onRead?: () => void}} */
  const system = {
    now: 1_799_999_988_000,
    osBuild: OS_BUILD,
    signatures: new Map(),
    refuse: new Set(),
  };
  /** @type {import('../../scripts/macos-upgrade/tools.js').SystemTools} */
  const tools = {
    verifySignature: (path, requirement) =>
      !system.refuse.has(requirement === undefined ? path : `pin:${path}`),
    readSignature: (path) => {
      const override = system.signatures.get(path);
      return override === null
        ? null
        : {
            requirement: `cdhash of ${path}`,
            identifier: 'io.wharfie.example',
            adHoc: true,
            entitlements: { 'com.apple.security.cs.allow-jit': true },
            ...override,
          };
    },
    readPropertyList: (bytes) => JSON.parse(bytes.toString()),
    osBuild: () => {
      system.onRead?.();
      return system.osBuild;
    },
  };

  /** @param {'stopped'|'ready'} state @param {{resets?: string[], version?: number, doctor?: Json, admission?: Json}} [changes] */
  const observe = (state, changes = {}) => {
    const stopped = state === 'stopped';
    const { revision } = stopped ? installed : candidate;
    const { revisionId } = revision;
    const paused = installed.revision.revisionId;
    const { resets = [], version = 5 } = changes;
    const lifecycle = {
      revisionId,
      status: stopped ? 'STOPPED' : 'READY',
      updatedAt: system.now - 2000,
    };
    const rows = Object.keys(revision.contract.schedules ?? {}).map((id) => ({
      scheduleId: id,
      binding: stopped
        ? 'current'
        : resets.includes(id)
          ? 'different'
          : 'transferable',
      cursorRevisionId: paused,
      overLimit: false,
    }));
    const doctor = {
      schemaVersion: 1,
      kind: 'wharfie.resident-health',
      authority: 'none',
      appId: APP_ID,
      revisionId,
      observedAt: system.now - 1000,
      controlStore: 'present',
      readiness: stopped ? 'UNKNOWN' : 'READY',
      serving: stopped
        ? null
        : {
            revisionId,
            supervision: 'attached',
            foregroundRunId: null,
            activeWork: null,
          },
      ownerProbe: stopped ? 'none' : 'responding',
      recorded: {
        lifecycle,
        coordinatorStatus: stopped ? 'RELEASED' : 'ACTIVE',
        activation: null,
      },
      admission: {
        state: 'CLOSED',
        version,
        selectedRevisionId: null,
        pausedRevisionId: paused,
      },
      work: { scanned: 3, nonterminal: 0, blocked: 0 },
      schedules: rows,
      healthy: false,
      issues: ['admission-closed'],
      ...changes.doctor,
    };
    const admission = {
      appId: APP_ID,
      revisionId,
      state: 'CLOSED',
      version,
      pausedRevisionId: paused,
      selectedRevisionId: null,
      resetSchedules: resets,
      lifecycle: { revisionId, status: lifecycle.status },
      quiescence: {
        quiescent: true,
        scannedRunCount: 3,
        nonterminalRunCount: 0,
      },
      schedules: rows.map(({ scheduleId, binding }) => ({
        scheduleId,
        binding,
      })),
      ...changes.admission,
    };
    const capture = (/** @type {string} */ name, /** @type {Json} */ report) =>
      write(at('output', `${state}-${name}.json`), {
        storeBindingId: rendered.storeBindingId,
        capturedAt: system.now - 1000,
        report,
      });
    return {
      doctorPath: capture('doctor', doctor),
      admissionPath: capture('admission', admission),
    };
  };
  /** @param {{digest: string}} release @param {Json | string} permissions @param {Json} [changes] */
  const answerAccess = ({ digest: hex }, permissions, changes = {}) =>
    write(at('deploy', `access.${hex}.json`), {
      schemaVersion: 1,
      kind: 'wharfie.macos-access-check',
      job: `${LABEL}.access`,
      artifactDigest: hex,
      storeBindingId: rendered.storeBindingId,
      accessCommandId: rendered.accessCommandId,
      osBuild: OS_BUILD,
      observedAt: system.now - 1000,
      exitCode: 0,
      permissions,
      ...changes,
    });
  /** @param {import('../../scripts/macos-upgrade/preflight.js').Step} step @param {Json} [input] */
  const check = async (step, input = {}) =>
    await runPreflight(
      { step, plan: validatePlan(plan), ...input },
      { tools, now: () => system.now },
    );
  const replace = async () => {
    const report = await check('replace', observe('stopped'));
    // Leave time for candidate startup and a new whole-second access answer.
    system.now += 12_000;
    return {
      report,
      previousPath: write(at('output', 'replace.json'), report),
    };
  };
  return {
    root,
    at,
    write,
    plan,
    profile,
    rendered,
    stores,
    installed,
    candidate,
    select,
    system,
    observe,
    answerAccess,
    check,
    replace,
    /** @param {Parameters<typeof observe>[1]} [changes] @param {() => void} [answer] */
    handoff: async (changes, answer) => {
      const { previousPath, report } = await replace();
      select(candidate);
      if (answer) answer();
      else if (plan.candidate.permissions.length)
        answerAccess(candidate, { calendar: 'granted' });
      return {
        cleared: report,
        previousPath,
        report: await check('handoff', {
          ...observe('ready', changes),
          previousPath,
        }),
      };
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
