/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build as esbuild } from '../../../src/core/lib/esbuild.js';
import {
  boxModuleNamespace,
  importModuleNamespace,
  normalizeRequiredModuleNamespace,
  unwrapModuleNamespace,
} from '../../../src/core/lib/module-namespace.js';
import createVanillaDB from '../../../src/core/lib/db/adapters/vanilla.js';
import { createExecutionLedger } from '../../../src/core/lib/db/tables/execution-ledger.js';
import { createLocalExecutionPayloadStore } from '../../../src/core/lib/payload-store/local.js';
import ActorSystem from '../../../src/core/resources/builds/actor-system.js';
import WharfieFunction from '../../../src/core/resources/builds/function.js';
import FunctionResource from '../../../src/core/resources/builds/function-resource.js';
import SeaBuild from '../../../src/core/resources/builds/sea-build.js';
import {
  ACTIVITY_PROTOCOL_NAME,
  ACTIVITY_PROTOCOL_VERSION,
} from '../../../src/core/runtime/activity-protocol.js';
import { invokeManifestActivity } from '../../../src/core/runtime/app-runs.js';
import { startDurableManifestWorkflow } from '../../../src/core/runtime/durable-workflow-host.js';
import {
  createDurableWorkflowStartCommand,
  projectVerifiedDurableCliInput,
} from '../../../src/core/runtime/operator/durable-workflow-start-command.js';
import {
  loadPreparedDurableCliModule,
  loadPreparedDurableExecution,
} from '../../../src/cli/app/load-durable-execution.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const binPath = path.join(repoRoot, 'bin', 'wharfie');

/** @type {string[]} */
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await fsp.rm(directory, { force: true, recursive: true }).catch(() => {});
    }),
  );
});

/** @param {string} prefix */
async function makeTempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

/**
 * Bound a promise so a thenable module import that never settles fails fast
 * instead of stalling the test runner.
 * @template T
 * @param {Promise<T>} promise - Promise under test.
 * @param {string} label - Diagnostic label.
 * @returns {Promise<T>} - Settled result.
 */
function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} timed out without settling`));
      }, 2_000);
      timer.unref();
    }),
  ]);
}

/**
 * @param {string} activityId
 * @param {any} input
 */
function makeStartFrame(activityId, input) {
  return {
    protocol: ACTIVITY_PROTOCOL_NAME,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'start',
    revisionId: `wrv1_${'A'.repeat(43)}`,
    activityId,
    runId: 'run-then-test',
    invocationId: 'inv-then-test',
    attemptId: 'att-then-test',
    fencingToken: 'fence-then-test',
    input,
    caller: { metadata: {} },
  };
}

/**
 * Bundle the real ActorSystem packaged entryCode with esbuild using the same
 * CJS node target as SeaBuild, and run it in a child Node process so any
 * silent exit-0 or hang reproduces faithfully.
 * @param {{ entrypointPath: string, exportName: string, argv: string[], durableExportName?: string }} options - Bundle options.
 */
async function runBundledPackagedEntry(options) {
  const workDir = await makeTempDir('wharfie-then-bundle-');
  const system = new ActorSystem({
    name: 'then-demo',
    properties: {
      cli: {
        entrypoint: options.entrypointPath,
        export: options.exportName,
      },
      targets: [
        {
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
      ],
    },
  });
  const seaBuild = system
    .getResources()
    .find((resource) => resource instanceof SeaBuild);
  if (!seaBuild) throw new Error('Expected SeaBuild resource');
  const entryCode = String(seaBuild.get('entryCode'));

  // Extract the generated loadDeveloperCliModule binding and bundle it with
  // real packaged-app-entry.js and durable projection code, matching SeaBuild.
  const packagedEntryPath = path.join(
    repoRoot,
    'src',
    'core',
    'resources',
    'builds',
    'packaged-app-entry.js',
  );
  const startCmdPath = path.join(
    repoRoot,
    'src',
    'core',
    'runtime',
    'operator',
    'durable-workflow-start-command.js',
  );
  const loaderMatch = entryCode.match(
    /const loadDeveloperCliModule =[\s\S]*?;/u,
  );
  if (!loaderMatch) {
    throw new Error('Expected loadDeveloperCliModule declaration in entryCode');
  }
  const helperImports = entryCode
    .split('\n')
    .filter((line) => line.includes('module-namespace.js'))
    .join('\n');
  const harnessCode = `
    import { runPackagedApp } from ${JSON.stringify(packagedEntryPath)};
    import { projectVerifiedDurableCliInput } from ${JSON.stringify(startCmdPath)};
    ${helperImports}
    ${loaderMatch[0]}
    const argv = JSON.parse(process.env.TEST_ARGV || '[]');
    (async () => {
      await runPackagedApp({
        loadDeveloperCliModule,
        cliExportName: ${JSON.stringify(options.exportName)},
        argv,
        runtimeModules: {
          operatorCli: async (opArgv, context) => {
            if (opArgv[2] === 'check-lazy') {
              process.stdout.write(JSON.stringify({ lazy: true }) + '\\n');
              return;
            }
            const projected = await projectVerifiedDurableCliInput({
              execution: { kind: 'embedded', manifest: {}, embeddedRevision: {} },
              moduleLike: await context.loadDeveloperCliModule(),
              exportName: ${JSON.stringify(options.durableExportName || 'toDurableInput')},
              appArgs: opArgv.slice(3),
            });
            process.stdout.write(JSON.stringify(projected) + '\\n');
          },
        },
      });
    })().catch((error) => {
      process.stderr.write(
        (error instanceof Error ? error.stack || error.message : String(error)) +
          '\\n',
      );
      process.exitCode = 1;
    });
  `;
  const bundlePath = path.join(workDir, 'packaged-entry.cjs');
  const res = await esbuild({
    stdin: {
      contents: harnessCode,
      resolveDir: String(seaBuild.get('resolveDir')),
      sourcefile: 'index.js',
    },
    outfile: bundlePath,
    write: false,
    bundle: true,
    platform: 'node',
    target: `node${process.versions.node}`,
    logLevel: 'silent',
    external: ['esbuild', 'node-gyp/bin/node-gyp.js', 'lmdb'],
    define: {
      'import.meta.url': '__filename',
      'import.meta.dirname': '__dirname',
      'import.meta.main': 'false',
    },
  });
  expect(res.errors).toEqual([]);
  expect(res.warnings).toEqual([]);
  if (!res.outputFiles || res.outputFiles.length !== 1) {
    throw new Error('Expected one esbuild output file');
  }
  await fsp.writeFile(bundlePath, res.outputFiles[0].text, 'utf8');

  return spawnSync(process.execPath, [bundlePath], {
    cwd: workDir,
    encoding: 'utf8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH,
      HOME: workDir,
      TEST_ARGV: JSON.stringify(options.argv),
    },
  });
}

describe('modules that export then load without hanging or silent exit', () => {
  it.each([
    [
      'ESM entry exporting async function then',
      'cli.js',
      `export function toDurableInput(args) { return { name: args[0] }; }
export async function then(input) { return 'Label: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
`,
      'main',
      'toDurableInput',
    ],
    [
      'ESM entry re-exporting a CJS module with exports.then',
      'cli.js',
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with exports.then',
      'cli.cjs',
      `exports.toDurableInput = (args) => ({ name: args[0] });
exports.then = async (input) => 'Label: ' + input.name;
exports.main = (argv = process.argv) => { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); };
`,
      'main',
      'toDurableInput',
    ],
    [
      'CJS entry with module.exports object containing then',
      'cli.cjs',
      `module.exports = {
  toDurableInput(args) { return { name: args[0] }; },
  then(input) { return 'Label: ' + input.name; },
  main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); },
};
`,
      'main',
      'toDurableInput',
    ],
    [
      'ESM entry whose CLI export itself is named then',
      'cli.js',
      `export function then(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
export function toDurableInput(args) { return { name: args[0] }; }
`,
      'then',
      'toDurableInput',
    ],
    [
      'ESM entry whose durable adapter itself is named then',
      'cli.js',
      `export function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
export function then(args) { return { name: args[0] }; }
`,
      'main',
      'then',
    ],
    [
      'CJS entry with default function export and .then property',
      'cli.cjs',
      `function main(argv = process.argv) { process.stdout.write('OUT:' + argv.slice(2).join(' ') + '\\n'); }
main.then = () => {};
main.toDurableInput = (args) => ({ name: args[0] });
module.exports = main;
`,
      'default',
      'toDurableInput',
    ],
  ])(
    'runs packaged CLI and durable projection cleanly for %s',
    async (_label, entryFile, source, exportName, durableExportName) => {
      const appDir = await makeTempDir('wharfie-then-pkg-');
      await fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'then-demo', type: 'module' }),
      );
      await fsp.writeFile(
        path.join(appDir, 'shared.cjs'),
        'exports.then = async () => {};\nexports.other = 1;\n',
      );
      await fsp.writeFile(path.join(appDir, entryFile), source);
      const entrypointPath = path.join(appDir, entryFile);

      const cliResult = await runBundledPackagedEntry({
        entrypointPath,
        exportName,
        durableExportName,
        argv: ['node', 'app', 'Ada'],
      });
      expect(cliResult.status).toBe(0);
      expect(cliResult.stderr).toBe('');
      expect(cliResult.stdout).toBe('OUT:Ada\n');

      const durableResult = await runBundledPackagedEntry({
        entrypointPath,
        exportName,
        durableExportName,
        argv: ['node', 'app', 'wharfie', 'project', 'Ada'],
      });
      expect(durableResult.status).toBe(0);
      expect(durableResult.stderr).toBe('');
      expect(JSON.parse(durableResult.stdout)).toEqual({ name: 'Ada' });
    },
  );

  it('keeps packaged developer CLI loading lazy for operator commands', async () => {
    const appDir = await makeTempDir('wharfie-then-lazy-');
    await fsp.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'lazy-demo', type: 'module' }),
    );
    const entrypointPath = path.join(appDir, 'cli.js');
    await fsp.writeFile(
      entrypointPath,
      `process.stdout.write('EAGER_EVAL\\n');
export async function then() {}
export function main() { process.stdout.write('RAN_MAIN\\n'); }
`,
    );

    const opResult = await runBundledPackagedEntry({
      entrypointPath,
      exportName: 'main',
      argv: ['node', 'app', 'wharfie', 'check-lazy'],
    });
    expect(opResult.status).toBe(0);
    expect(opResult.stderr).toBe('');
    expect(JSON.parse(opResult.stdout)).toEqual({ lazy: true });
  });

  it.each([
    [
      'ESM module exporting async function then',
      'activity.js',
      `export async function then(input) { return 'Label: ' + input.name; }
export async function work(input) { return 'Work: ' + input.name; }
`,
      'then',
      'Label: Ada',
    ],
    [
      'ESM module re-exporting CJS exports.then',
      'activity.js',
      `export * from './shared.cjs';
export async function work(input) { return 'Work: ' + input.name; }
`,
      'work',
      'Work: Ada',
    ],
    [
      'CJS module exporting exports.then',
      'activity.cjs',
      `exports.then = async (input) => 'Label: ' + input.name;
exports.work = async (input) => 'Work: ' + input.name;
`,
      'then',
      'Label: Ada',
    ],
  ])(
    'executes source WharfieFunction activities for %s',
    async (_label, file, source, exportName, expected) => {
      const appDir = await makeTempDir('wharfie-then-fn-');
      await fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'fn-demo', type: 'module' }),
      );
      await fsp.writeFile(
        path.join(appDir, 'shared.cjs'),
        'exports.then = async () => {};\n',
      );
      const entryPath = path.join(appDir, file);
      await fsp.writeFile(entryPath, source);

      const fn = new WharfieFunction({
        name: 'task',
        entrypoint: { path: entryPath, export: exportName },
      });
      const evidence = await withTimeout(
        fn.runActivityAttempt(makeStartFrame('task', { name: 'Ada' })),
        `runActivityAttempt(${file}:${exportName})`,
      );
      expect(evidence.status).toBe('completed');
      expect(evidence.terminal.result).toBe(expected);
    },
  );

  it.each([
    [
      'ESM CLI with async function then and --durable then',
      'cli.js',
      `export function toDurableInput(args) { return { name: args[0] }; }
export async function then(input) { return 'Label: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
      'toDurableInput',
      'then',
      'Label: Ada',
    ],
    [
      'ESM CLI re-exporting CJS exports.then',
      'cli.js',
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export async function work(input) { return 'Work: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
      'toDurableInput',
      'work',
      'Work: Ada',
    ],
    [
      'ESM CLI whose durable adapter is named then',
      'cli.js',
      `export function then(args) { return { name: args[0] }; }
export async function work(input) { return 'Work: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
      'then',
      'work',
      'Work: Ada',
    ],
    [
      'CJS CLI with exports.then',
      'cli.cjs',
      `exports.toDurableInput = (args) => ({ name: args[0] });
exports.then = async (input) => 'Label: ' + input.name;
exports.main = (argv = process.argv) => { process.stdout.write(argv.slice(2).join(' ') + '\\n'); };
`,
      'toDurableInput',
      'then',
      'Label: Ada',
    ],
  ])(
    'loads source durable CLI and invokes source activity for %s',
    async (_label, file, source, durableExport, activityExport, expected) => {
      const appDir = await makeTempDir('wharfie-then-src-');
      await fsp.mkdir(path.join(appDir, 'node_modules', '@wharfie'), {
        recursive: true,
      });
      await fsp.symlink(
        repoRoot,
        path.join(appDir, 'node_modules', '@wharfie', 'wharfie'),
        'dir',
      );
      await fsp.writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'src-demo', type: 'module' }),
      );
      await fsp.writeFile(
        path.join(appDir, 'shared.cjs'),
        'exports.then = async () => {};\n',
      );
      await fsp.writeFile(path.join(appDir, file), source);
      await fsp.writeFile(
        path.join(appDir, 'wharfie.app.js'),
        `import { defineApp } from '@wharfie/wharfie/app';
export async function then() {}
export default {
  schemaVersion: 4,
  app: { id: 'src-demo' },
  cli: {
    entrypoint: { kind: 'node', path: './${file}', export: 'main' },
    durable: { workflow: 'task', export: '${durableExport}' },
  },
  activities: {
    task: { entrypoint: { kind: 'node', path: './${file}', export: '${activityExport}' } },
  },
  workflows: {
    task: {
      steps: [
        { id: 'task', kind: 'activity', activity: 'task', input: { kind: 'workflow-input' } },
      ],
    },
  },
};
`,
      );

      const loaded = await withTimeout(
        loadPreparedDurableExecution({ dir: appDir, workflow: 'task' }),
        `loadPreparedDurableExecution(${file})`,
      );
      try {
        const cliModule = await withTimeout(
          loadPreparedDurableCliModule(loaded.execution),
          `loadPreparedDurableCliModule(${file})`,
        );
        const projected = await withTimeout(
          projectVerifiedDurableCliInput({
            execution: loaded.execution,
            moduleLike: cliModule,
            exportName: durableExport,
            appArgs: ['Ada'],
          }),
          `projectVerifiedDurableCliInput(${file})`,
        );
        expect(projected).toEqual({ name: 'Ada' });

        const result = await withTimeout(
          invokeManifestActivity({
            activityName: 'task',
            input: projected,
            execution: loaded.execution,
          }),
          `invokeManifestActivity(${file})`,
        );
        expect(result).toBe(expected);
      } finally {
        await loaded.cleanup?.();
      }
    },
    30_000,
  );

  it('runs source CLI commands without silent exit 0 when entry or manifest exports then', async () => {
    const root = await makeTempDir('wharfie-then-cli-');
    const appDir = path.join(root, 'app');
    await fsp.mkdir(path.join(appDir, 'node_modules', '@wharfie'), {
      recursive: true,
    });
    await fsp.symlink(
      repoRoot,
      path.join(appDir, 'node_modules', '@wharfie', 'wharfie'),
      'dir',
    );
    await fsp.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'cli-then', type: 'module' }),
    );
    await fsp.writeFile(
      path.join(appDir, 'shared.cjs'),
      'exports.then = async () => {};\n',
    );
    await fsp.writeFile(
      path.join(appDir, 'cli.js'),
      `export * from './shared.cjs';
export function toDurableInput(args) { return { name: args[0] }; }
export async function work(input) { return 'Label: ' + input.name; }
export function main(argv = process.argv) { process.stdout.write(argv.slice(2).join(' ') + '\\n'); }
`,
    );
    await fsp.writeFile(
      path.join(appDir, 'wharfie.app.js'),
      `import { defineApp } from '@wharfie/wharfie/app';
export async function then() {}
export default defineApp({
  id: 'cli-then',
  main: './cli.js',
  durable: 'task',
  activities: { task: { path: './cli.js', export: 'work' } },
  workflows: {
    task: {
      steps: [
        { id: 'task', kind: 'activity', activity: 'task', input: { kind: 'workflow-input' } },
      ],
    },
  },
});
`,
    );

    const env = {
      PATH: process.env.PATH,
      HOME: path.join(root, 'home'),
      CONFIG_DIR: path.join(root, 'config'),
      WHARFIE_DATA_ROOT: path.join(root, 'data'),
      WHARFIE_CONTROL_ADAPTER: 'vanilla',
      WHARFIE_CONTROL_PATH: path.join(root, 'control'),
      WHARFIE_EXECUTION_PAYLOAD_PATH: path.join(root, 'payloads'),
    };
    const manifestRes = spawnSync(
      process.execPath,
      [binPath, 'app', 'manifest', appDir],
      { cwd: appDir, encoding: 'utf8', timeout: 15_000, env },
    );
    expect(manifestRes.status).toBe(0);
    expect(manifestRes.stderr).toBe('');
    expect(JSON.parse(manifestRes.stdout).app.id).toBe('cli-then');

    const runRes = spawnSync(
      process.execPath,
      [
        binPath,
        'app',
        'run',
        'task',
        '--dir',
        appDir,
        '--input',
        '{"name":"Ada"}',
      ],
      { cwd: appDir, encoding: 'utf8', timeout: 15_000, env },
    );
    expect(runRes.status).toBe(0);
    expect(runRes.stderr).toBe('');
    expect(JSON.parse(runRes.stdout)).toBe('Label: Ada');

    const db = createVanillaDB({ path: path.join(root, 'control') });
    try {
      const ledger = createExecutionLedger({
        db,
        tableName: 'then-export-start-test',
        payloadStore: createLocalExecutionPayloadStore({
          path: path.join(root, 'payloads'),
          storeId: 'then-export-start-test',
        }),
      });
      /** @type {any} */
      let capturedInput;
      /** @type {any} */
      let startReceipt;
      const startCommand = createDurableWorkflowStartCommand({
        includeDirOption: true,
        loadExecution: loadPreparedDurableExecution,
        loadCliModule: loadPreparedDurableCliModule,
        startWorkflow: async (request) => {
          capturedInput = request.input;
          return await startDurableManifestWorkflow({
            ledger,
            ...request,
          });
        },
        output: {
          json: (value) => {
            startReceipt = value;
          },
          table: () => {
            throw new Error('Expected JSON start output.');
          },
          success: () => {
            throw new Error('Expected JSON start output.');
          },
          failure: (error) => {
            throw error;
          },
        },
      });
      await startCommand.parseAsync(
        [
          'node',
          'start',
          '--dir',
          appDir,
          '--idempotency-key',
          'key-1',
          '--json',
          '--',
          'Ada',
        ],
        { from: 'node' },
      );
      expect(capturedInput).toEqual({ name: 'Ada' });
      expect(startReceipt).toMatchObject({
        appId: 'cli-then',
        workflowId: 'task',
      });
    } finally {
      await db.close();
    }
  }, 60_000);

  it('executes packaged FunctionResource bundles whose activity export is named then', async () => {
    const appDir = await makeTempDir('wharfie-then-func-res-');
    await fsp.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'func-res-then', type: 'module' }),
    );
    const entryPath = path.join(appDir, 'cli.js');
    await fsp.writeFile(
      entryPath,
      "export async function then(input) { return 'Label: ' + input.name; }\n",
    );
    const resource = new FunctionResource({
      name: 'task-then-bundle',
      properties: {
        functionName: 'task',
        entrypoint: { path: entryPath, export: 'then' },
        buildTarget: {
          nodeVersion: process.versions.node,
          platform: process.platform,
          architecture: process.arch,
          ...(process.platform === 'linux' ? { libc: 'glibc' } : {}),
        },
      },
    });
    const codeString = await resource.esbuild();
    const evidence = await WharfieFunction.runPreparedActivityAttempt(
      'task',
      { codeString },
      makeStartFrame('task', { name: 'Ada' }),
    );
    expect(evidence.status).toBe('completed');
    expect(evidence.terminal.result).toBe('Label: Ada');
  }, 30_000);

  it('handles module-namespace helper edge cases without invoking getters or then', async () => {
    await expect(
      importModuleNamespace('https://example.com/mod.js'),
    ).rejects.toThrow(/requires a file: URL/);

    expect(normalizeRequiredModuleNamespace(null)).toEqual({ default: null });
    expect(normalizeRequiredModuleNamespace(42)).toEqual({ default: 42 });

    const esm = Object.defineProperty({ main: () => 'esm' }, '__esModule', {
      value: true,
    });
    expect(normalizeRequiredModuleNamespace(esm)).toBe(esm);

    let getterCalls = 0;
    const cjs = {};
    Object.defineProperty(cjs, 'then', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return () => {};
      },
    });
    Object.defineProperty(cjs, 'main', {
      enumerable: true,
      value: () => 'cjs',
    });
    const normalized = normalizeRequiredModuleNamespace(cjs);
    expect(getterCalls).toBe(0);
    expect(normalized.default).toBe(cjs);
    expect(normalized.main()).toBe('cjs');

    const boxed = boxModuleNamespace(normalized);
    expect(getterCalls).toBe(0);
    expect(boxed?.then).toBeUndefined();
    expect(boxed?.main()).toBe('cjs');
    const awaited = await Promise.resolve(boxed);
    expect(getterCalls).toBe(0);
    expect(unwrapModuleNamespace(awaited)).toBe(normalized);

    const plain = { main: () => 'plain' };
    expect(boxModuleNamespace(plain)).toBe(plain);
    expect(unwrapModuleNamespace(plain)).toBe(plain);
    expect(boxModuleNamespace(null)).toBeNull();
    expect(unwrapModuleNamespace(null)).toBeNull();
  });
});
